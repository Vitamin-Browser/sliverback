import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  closeAllPersistentSessions,
  discoverBrowserBinaries,
  getPersistentSession,
  listPersistentSessions,
  openPersistentBrowserSession,
  parseKeySpec,
  recordSiteTrace,
  replaySiteTrace,
  runHeadlessAgentSession,
} from '../src/browser_driver.mjs';

const bins = discoverBrowserBinaries();
const ENGINES = [
  ...(bins.chromium ? ['chromium'] : []),
  ...(bins.firefox ? ['firefox'] : []),
];

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startServer(handler, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, host, () => {
      const { port } = server.address();
      resolve({
        port,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 50 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await fn());
}

/** Route browser temp profiles into a private dir so tests can assert nothing leaks. */
function usePrivateTmp(t) {
  const prev = process.env.TMPDIR;
  const dir = makeTempDir('sd-');
  process.env.TMPDIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** List Sliverback profile dirs in `tmp`, ignoring Chrome's own internal `.com.google.Chrome.*` shm/crashpad dotfiles. */
function listLeakedProfiles(dir) {
  return fs.readdirSync(dir).filter((name) => !name.startsWith('.com.google.Chrome.'));
}

test('parseKeySpec understands named keys, characters and modifier chords', () => {
  assert.equal(parseKeySpec('Enter').main.keyCode, 13);
  assert.equal(parseKeySpec('enter').main.key, 'Enter');
  assert.equal(parseKeySpec('Esc').main.key, 'Escape');
  assert.equal(parseKeySpec('a').main.code, 'KeyA');
  assert.equal(parseKeySpec('7').main.code, 'Digit7');
  const chord = parseKeySpec('Control+Shift+a');
  assert.deepEqual(chord.mods.map((m) => m.key), ['Control', 'Shift']);
  assert.equal(chord.main.key, 'a');
  assert.equal(parseKeySpec('Control++').main.key, '+');
  assert.throws(() => parseKeySpec('NotAKey'), (err) => err.code === 'unsupported_key');
});

test('discoverBrowserBinaries honours FIREFOX_BIN/CHROME_BIN (PATH + relative) and reports invalid overrides', (t) => {
  const dir = makeTempDir('sliverback-bin-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'myfox');
  fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  // bare name resolved through PATH
  assert.equal(discoverBrowserBinaries({ PATH: dir, FIREFOX_BIN: 'myfox' }).firefox, fake);
  // relative path resolved against cwd
  assert.equal(discoverBrowserBinaries({ PATH: '', CHROME_BIN: path.relative(process.cwd(), fake) }).chromium, fake);
  // set-but-invalid: no silent fallback, reason reported
  const bad = discoverBrowserBinaries({ PATH: '', FIREFOX_BIN: '/definitely/not/here/firefox' });
  assert.equal(bad.firefox, null);
  assert.match(bad.envErrors.firefox, /FIREFOX_BIN=/);
  const badChrome = discoverBrowserBinaries({ PATH: '', CHROME_BIN: 'nope-chrome' });
  assert.equal(badChrome.chromium, null);
  assert.match(badChrome.envErrors.chromium, /CHROME_BIN=/);
});

test('launch failures carry a code and name the env var + install hint', async (t) => {
  const prevChrome = process.env.CHROME_BIN;
  const prevFirefox = process.env.FIREFOX_BIN;
  t.after(() => {
    if (prevChrome === undefined) delete process.env.CHROME_BIN; else process.env.CHROME_BIN = prevChrome;
    if (prevFirefox === undefined) delete process.env.FIREFOX_BIN; else process.env.FIREFOX_BIN = prevFirefox;
  });
  process.env.CHROME_BIN = '/definitely/not/here/chrome';
  process.env.FIREFOX_BIN = '/definitely/not/here/firefox';
  await assert.rejects(
    runHeadlessAgentSession({ url: 'http://127.0.0.1:9/', engine: 'chromium' }),
    (err) => err.code === 'chromium_binary_not_found' && /CHROME_BIN/.test(err.message) && /install/i.test(err.message)
  );
  await assert.rejects(
    runHeadlessAgentSession({ url: 'http://127.0.0.1:9/', engine: 'firefox' }),
    (err) => err.code === 'firefox_binary_not_found' && /FIREFOX_BIN/.test(err.message)
  );
  // auto with both overrides invalid: nothing to launch
  await assert.rejects(
    runHeadlessAgentSession({ url: 'http://127.0.0.1:9/', engine: 'auto' }),
    (err) => err.code === 'no_headless_browser_found' && /CHROME_BIN/.test(err.message)
  );
});

for (const engine of ENGINES) {
  test(`[${engine}] unreachable URL reports ok:false navigation_failed (ephemeral + persistent) and leaks nothing`, async (t) => {
    const tmp = usePrivateTmp(t);
    const closedPort = await freePort();
    const url = `http://127.0.0.1:${closedPort}/nothing`;

    const res = await runHeadlessAgentSession({ url, engine });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'navigation_failed');
    assert.match(res.error, /^navigation_failed: .*127\.0\.0\.1/);
    assert.equal(res.stepsPassed, true, 'no steps ran, none failed');

    await assert.rejects(
      openPersistentBrowserSession({ url, engine }),
      (err) => err.code === 'navigation_failed'
    );
    assert.equal(listPersistentSessions().length, 0);

    // Browser process + temp profile released even though navigation threw
    assert.ok(await waitFor(() => listLeakedProfiles(tmp).length === 0), `temp profiles leaked: ${listLeakedProfiles(tmp)}`);
  });

  test(`[${engine}] step exceptions and alert() do not kill the session; ok reflects stepsPassed`, async () => {
    const site = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>start</title><body>
        <button id="b" onclick="alert('hello'); confirm('sure?'); document.title='clicked'">go</button>
        <form onsubmit="document.title='submitted'; return false"><input id="f"></form>
      </body>`);
    });
    try {
      const failing = await runHeadlessAgentSession({
        url: `${site.origin}/`,
        engine,
        steps: [
          { action: 'click', selector: '#b' },
          { action: 'eval', script: 'document.title' },
          { action: 'eval', script: 'throw new Error("boom")' },
          { action: 'click', selector: '#does-not-exist' },
          { action: 'press', selector: '#f', key: 'Enter' },
          { action: 'eval', script: 'const t = document.title; t' },
        ],
      });
      assert.equal(failing.stepResults.length, 6, 'every step has a result entry');
      assert.equal(failing.stepResults[0].ok, true, 'click that raises alert/confirm completes');
      assert.equal(failing.stepResults[1].result, 'clicked', 'dialogs were auto-accepted and handler finished');
      assert.equal(failing.stepResults[2].ok, false);
      assert.match(failing.stepResults[2].error, /boom/);
      assert.equal(failing.stepResults[3].ok, false);
      assert.equal(failing.stepResults[3].error, 'selector_not_found');
      assert.equal(failing.stepResults[4].ok, true, 'real Enter key press');
      assert.equal(failing.stepResults[5].result, 'submitted', 'Enter triggered the form submit default action; statement-style eval works');
      assert.equal(failing.stepsPassed, false);
      assert.equal(failing.ok, false, 'ok reflects stepsPassed');
      assert.ok(failing.screenshotBase64 && failing.screenshotBase64.length > 100, 'session survived to the final screenshot');
      assert.deepEqual(failing.dialogs.map((d) => d.type), ['alert', 'confirm']);

      const passing = await runHeadlessAgentSession({
        url: `${site.origin}/`,
        engine,
        steps: [{ action: 'eval', script: 'document.title' }],
      });
      assert.equal(passing.ok, true);
      assert.equal(passing.stepsPassed, true);
    } finally {
      await site.close();
    }
  });

  test(`[${engine}] flat width/height, and screenshotBase64 omitted when screenshotPath is given`, async (t) => {
    const site = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>t</title><body>hi</body>');
    });
    const outDir = makeTempDir('sliverback-shot-');
    t.after(async () => {
      await site.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    });

    const shotPath = path.join(outDir, 'a.png');
    const withPath = await runHeadlessAgentSession({ url: `${site.origin}/`, engine, width: 700, height: 500, screenshotPath: shotPath });
    assert.equal(withPath.ok, true);
    assert.deepEqual(withPath.metrics.viewport, { width: 700, height: 500 });
    assert.equal('screenshotBase64' in withPath, false);
    assert.ok(fs.statSync(shotPath).size > 100);
    assert.equal(withPath.screenshotPath, shotPath);

    const forced = await runHeadlessAgentSession({ url: `${site.origin}/`, engine, screenshotPath: shotPath, includeBase64: true });
    assert.ok(forced.screenshotBase64.length > 100);

    const noPath = await runHeadlessAgentSession({ url: `${site.origin}/`, engine, viewport: { width: 640, height: 480 } });
    assert.deepEqual(noPath.metrics.viewport, { width: 640, height: 480 });
    assert.ok(noPath.screenshotBase64.length > 100);
  });
}

test('preview server: no SSRF via //host paths, forwards method+body, never follows redirects server-side, hides .git/.sliverback', { skip: !bins.chromium }, async (t) => {
  let evilHits = 0;
  const evil = await startServer((req, res) => {
    evilHits++;
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    res.end('EVIL-SECRET');
  });
  const upstream = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>up</title><body>upstream</body>');
      } else if (req.url === '/post') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, body, ct: req.headers['content-type'] || '' }));
      } else if (req.url === '/redir-same') {
        res.writeHead(302, { Location: '/final' });
        res.end();
      } else if (req.url === '/final') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('final-ok');
      } else if (req.url === '/redir-cross') {
        res.writeHead(302, { Location: `${evil.origin}/secret` });
        res.end();
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end(`upstream-404:${req.url}`);
      }
    });
  });
  const ws = makeTempDir('sliverback-ws-');
  t.after(async () => {
    await evil.close();
    await upstream.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(ws, '.git'));
  fs.mkdirSync(path.join(ws, '.sliverback'));
  fs.writeFileSync(path.join(ws, '.git', 'config'), 'WS-GIT-SECRET');
  fs.writeFileSync(path.join(ws, '.sliverback', 'token'), 'WS-TOKEN-SECRET');
  fs.writeFileSync(path.join(ws, 'a b.txt'), 'spaced-ok');

  const res = await runHeadlessAgentSession({
    url: `${upstream.origin}/`,
    engine: 'chromium',
    workspaceDir: ws,
    steps: [
      // 0: `GET //127.0.0.1:<evilport>/secret` must NOT reach the other host
      { action: 'eval', script: `fetch(location.origin + '//127.0.0.1:${evil.port}/secret').then((r) => r.text())` },
      // 1: method + body forwarded
      { action: 'eval', script: `fetch('/post', { method: 'POST', body: 'hello=world', headers: { 'content-type': 'text/plain' } }).then((r) => r.json())` },
      // 2: same-origin redirect resolved inside the preview
      { action: 'eval', script: `fetch('/redir-same').then((r) => r.text())` },
      // 3: cross-origin redirect handed to the browser untouched (manual => opaque redirect), never fetched by the server
      { action: 'eval', script: `fetch('/redir-cross', { redirect: 'manual' }).then((r) => r.type)` },
      // 4/5: git internals and Sliverback state are never served from the workspace
      { action: 'eval', script: `fetch('/.git/config').then((r) => r.text())` },
      { action: 'eval', script: `fetch('/.sliverback/token').then((r) => r.text())` },
      // 6: percent-decoded workspace file lookup
      { action: 'eval', script: `fetch('/a%20b.txt').then((r) => r.text())` },
    ],
  });

  assert.equal(res.previewMode, 'workspace');
  const [ssrf, post, redirSame, redirCross, git, token, spaced] = res.stepResults.map((s) => s.result);
  assert.ok(!String(ssrf).includes('EVIL-SECRET'), `SSRF leaked: ${ssrf}`);
  assert.match(String(ssrf), /upstream-404:/);
  assert.equal(evilHits, 0, 'the other host was never contacted');
  assert.deepEqual(post, { method: 'POST', body: 'hello=world', ct: 'text/plain' });
  assert.equal(redirSame, 'final-ok');
  assert.equal(redirCross, 'opaqueredirect');
  assert.ok(!String(git).includes('WS-GIT-SECRET'));
  assert.ok(!String(token).includes('WS-TOKEN-SECRET'));
  assert.equal(spaced, 'spaced-ok');
});

test('preview of an unreachable upstream reports navigation_failed instead of ok:true', { skip: !bins.chromium }, async (t) => {
  const ws = makeTempDir('sliverback-ws-');
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const closedPort = await freePort();
  const res = await runHeadlessAgentSession({ url: `http://127.0.0.1:${closedPort}/page`, engine: 'chromium', workspaceDir: ws });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'navigation_failed');
});

test('daemon override preview: honours the daemon reply shape ({ hit, body, contentType })', { skip: !bins.chromium }, async (t) => {
  const upstream = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>upstream</title><body><script src="/app.js"></script></body>');
  });
  // Minimal fake daemon: /v1/override replies {ok, hit:true, body, contentType} (404 when none)
  const daemon = await startServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/v1/override' && new URL(u.searchParams.get('url')).pathname === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hit: true, body: 'document.title = "from-daemon-override";', contentType: 'application/javascript' }));
    } else if (u.pathname === '/v1/override-manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sites: [{ siteKey: 's', url: `${upstream.origin}/`, origin: upstream.origin, enabled: true, overrideUrls: [`${upstream.origin}/app.js`] }] }));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, hit: false, error: 'no_override' }));
    }
  });
  t.after(async () => {
    await daemon.close();
    await upstream.close();
  });

  const res = await runHeadlessAgentSession({
    url: `${upstream.origin}/`,
    engine: 'chromium',
    daemonUrl: daemon.origin,
    steps: [{ action: 'wait', ms: 200 }, { action: 'eval', script: 'document.title' }],
  });
  assert.equal(res.previewMode, 'daemon-override');
  assert.equal(res.stepResults[1].result, 'from-daemon-override');
});

for (const engine of ENGINES) {
  test(`[${engine}] record -> replay: bodies stay byte-exact, resources keyed by pathname+search, replay blocks the live network`, async (t) => {
    const appJs = 'var e="k",t="v";document.cookie=e+"="+t;document.title="replayed-"+location.search;';
    const site = await startServer((req, res) => {
      if (req.url.startsWith('/app.js?v=1')) {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(appJs);
      } else if (req.url.startsWith('/app.js?v=2')) {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end('window.v2 = true;');
      } else if (req.url.startsWith('/page')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>live</title><body><script src="/app.js?v=1"></script><script src="/app.js?v=2"></script>x</body>');
      } else {
        res.writeHead(404);
        res.end('nf');
      }
    });
    const outDir = makeTempDir('sliverback-trace-');
    let siteClosed = false;
    t.after(async () => {
      if (!siteClosed) await site.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    });

    const tracePath = path.join(outDir, 'trace.json');
    const rec = await recordSiteTrace({ url: `${site.origin}/page?q=1`, outPath: tracePath, engine, includeScreenshot: false });
    assert.equal(rec.ok, true);
    const trace = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
    assert.equal(trace.pathname, '/page');
    assert.equal(trace.search, '?q=1');
    assert.equal(trace.resources['/app.js?v=1'].body, appJs, 'asset body not rewritten by secret scrubbing');
    assert.equal(trace.resources['/app.js?v=2'].body, 'window.v2 = true;');
    assert.ok(trace.resources['/page?q=1'], 'main document keyed by pathname+search');

    // The origin goes away: replay must work purely from the trace
    await site.close();
    siteClosed = true;

    // A LAN-reachable listener proves the replay browser cannot reach non-loopback hosts
    const lanIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    let lan = null;
    let lanHits = 0;
    if (lanIp) {
      lan = await startServer((req, res) => { lanHits++; res.writeHead(200, { 'Access-Control-Allow-Origin': '*' }); res.end('lan'); }, '0.0.0.0');
      t.after(() => lan.close());
    }

    const shot = path.join(outDir, 'replay.png');
    const res = await replaySiteTrace({
      tracePath,
      engine,
      screenshotPath: shot,
      steps: [
        { action: 'eval', script: 'document.title' },
        ...(lanIp ? [{ action: 'eval', script: `fetch('http://${lanIp}:${lan.port}/x', { mode: 'no-cors' }).then(() => 'reached', () => 'blocked')` }] : []),
      ],
    });
    assert.equal(res.ok, true, JSON.stringify(res.stepResults));
    assert.equal(res.offlineReplay, true);
    assert.equal(res.stepResults[0].result, 'replayed-?q=1');
    assert.ok(fs.statSync(shot).size > 100, 'screenshotPath alias honoured');
    assert.equal(res.screenshotPath, shot);
    assert.equal('screenshotBase64' in res, false);
    if (lanIp) {
      assert.equal(res.stepResults[1].result, 'blocked');
      assert.equal(lanHits, 0, 'replay never touched a non-loopback host');
    }
  });
}

test('persistent session: crashed browser is detected (session_closed), reclaimed and cleaned up', { skip: !bins.chromium || process.platform !== 'linux' }, async (t) => {
  const tmp = usePrivateTmp(t);
  const site = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>alive</title><body><p id="x">x</p><script>console.error("once-only-error"); </script></body>');
  });
  t.after(async () => {
    await closeAllPersistentSessions();
    await site.close();
  });

  const session = await openPersistentBrowserSession({ url: `${site.origin}/`, engine: 'chromium' });
  const act1 = await session.act({ action: 'eval', script: '1 + 1' });
  assert.equal(act1.ok, true);
  assert.equal(act1.result, 2);
  assert.ok(act1.consoleErrors.some((e) => e.includes('once-only-error')));
  const act2 = await session.act({ action: 'eval', script: '2 + 2' });
  assert.deepEqual(act2.consoleErrors, [], 'errors are reported once, not on every response');
  const snap = await session.snapshot();
  assert.deepEqual(snap.consoleErrors, []);

  // a failing step is reported, not thrown
  const bad = await session.act({ action: 'click', selector: '#nope' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'selector_not_found');
  assert.equal((await session.act({ action: 'eval', script: '3' })).result, 3, 'session still usable');

  // Kill every browser process that uses our private profile dir
  const killed = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8');
      if (cmd.includes(tmp)) {
        process.kill(Number(entry), 'SIGKILL');
        killed.push(entry);
      }
    } catch {}
  }
  assert.ok(killed.length > 0, 'found the browser process to kill');

  assert.ok(await waitFor(() => session.closed, { timeoutMs: 8000 }), 'crash detected via ws close / process exit');
  const t0 = Date.now();
  await assert.rejects(session.act({ action: 'eval', script: '1' }), (err) => err.code === 'session_closed');
  assert.ok(Date.now() - t0 < 2000, 'rejects immediately instead of waiting for a command timeout');
  assert.equal(getPersistentSession(session.sessionId), null);
  assert.equal(listPersistentSessions().some((s) => s.sessionId === session.sessionId), false);
  assert.ok(await waitFor(() => listLeakedProfiles(tmp).length === 0, { timeoutMs: 10000 }), `temp profile leaked: ${listLeakedProfiles(tmp)}`);
});

test('closing a persistent session removes the browser temp profile', { skip: !bins.chromium }, async (t) => {
  const tmp = usePrivateTmp(t);
  const site = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>ok</title>');
  });
  t.after(() => site.close());
  const session = await openPersistentBrowserSession({ url: `${site.origin}/`, engine: 'chromium' });
  assert.ok(listLeakedProfiles(tmp).length > 0, 'profile exists while the session is open');
  await session.close();
  assert.equal(listLeakedProfiles(tmp).length, 0, 'profile removed once close() resolves');
});

test('recordSiteTrace never stores credentials (HTML, JS, JSON bodies, observation) and the scrubbed trace still replays', { skip: ENGINES.length === 0 }, async (t) => {
  const engine = ENGINES[0];
  const secrets = ['super_secret_token_999999', 'abc123secret', 'secret_query_leak', 'xoxb-111122223333444455', 'sig_part_secret0', 'json_pw_secret'];
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig_part_secret0';
  const appJs = [
    'var e="k",t="v";document.cookie=e+"="+t;',
    `var hdrs={Authorization:"Bearer super_secret_token_999999"};var j="${jwt}";var slack="xoxb-111122223333444455";`,
    'document.title="ok-"+typeof hdrs+"-"+j.split(".").length;',
  ].join('\n');
  const site = await startServer((req, res) => {
    if (req.url.startsWith('/app.js')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(appJs);
    } else if (req.url.startsWith('/cfg.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"password":"json_pw_secret","name":"keep-me"}');
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><title>t</title><body>
<!-- Authorization: Bearer super_secret_token_999999 -->
<!-- Cookie: session_id=abc123secret; theme=dark -->
<p id="p">visible Bearer super_secret_token_999999</p>
<a href="/next?token=secret_query_leak&page=2">n</a>
<script src="/app.js"></script><script>fetch('/cfg.json')</script></body>`);
    }
  });
  const outDir = makeTempDir('sliverback-trace-secret-');
  let siteClosed = false;
  t.after(async () => {
    if (!siteClosed) await site.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  const tracePath = path.join(outDir, 'trace.json');
  const rec = await recordSiteTrace({ url: `${site.origin}/?token=secret_query_leak`, outPath: tracePath, engine, includeScreenshot: false });
  assert.equal(rec.ok, true);
  const raw = fs.readFileSync(tracePath, 'utf8');
  for (const secret of secrets) assert.ok(!raw.includes(secret), `trace leaks ${secret}`);
  const trace = JSON.parse(raw);
  const js = trace.resources['/app.js'].body;
  assert.ok(js.startsWith('var e="k",t="v";document.cookie=e+"="+t;\n'), 'non-secret script bytes untouched');
  assert.match(js, /Authorization:"Bearer REDACTED"/);
  assert.match(trace.html, /Cookie: session_id=REDACTED; theme=REDACTED -->/);
  assert.match(trace.resources['/cfg.json'].body, /"name":"keep-me"/);

  await site.close();
  siteClosed = true;
  const res = await replaySiteTrace({ tracePath, engine, steps: [{ action: 'eval', script: 'document.title' }] });
  assert.equal(res.ok, true, JSON.stringify(res.stepResults));
  assert.equal(res.stepResults[0].result, 'ok-object-1', 'scrubbed script still runs on replay');
});

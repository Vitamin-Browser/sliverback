import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  buildBrowserLaunchArgs,
  deserializeBidiValue,
  discoverBrowserBinaries,
  firefoxUserJs,
  launchBrowser,
  normalizeEngineName,
  openChromiumSession,
  openFirefoxSession,
  withChromiumSession,
  withFirefoxSession,
} from '../src/browser_protocol.mjs';

const bins = discoverBrowserBinaries();
const ENGINES = [
  ...(bins.chromium ? ['chromium'] : []),
  ...(bins.firefox ? ['firefox'] : []),
];
const WITH_SESSION = { chromium: withChromiumSession, firefox: withFirefoxSession };
const OPEN_SESSION = { chromium: openChromiumSession, firefox: openFirefoxSession };

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Route browser temp profiles into a private dir so tests can assert nothing leaks. */
function usePrivateTmp(t) {
  const prev = process.env.TMPDIR;
  const dir = makeTempDir('sp-');
  process.env.TMPDIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 50 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await fn());
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}

test('normalizeEngineName and deserializeBidiValue', () => {
  assert.equal(normalizeEngineName('Gecko'), 'firefox');
  assert.equal(normalizeEngineName('chrome'), 'chromium');
  assert.equal(normalizeEngineName('', 'chromium'), 'chromium');
  assert.equal(normalizeEngineName('both'), 'both');
  assert.deepEqual(
    deserializeBidiValue({
      type: 'object',
      value: [
        ['a', { type: 'number', value: 1 }],
        ['b', { type: 'array', value: [{ type: 'string', value: 'x' }, { type: 'null' }, { type: 'number', value: 'NaN' }] }],
        ['c', { type: 'undefined' }],
      ],
    }),
    { a: 1, b: ['x', null, NaN], c: null }
  );
});

test('buildBrowserLaunchArgs: headed/headless, test chrome, extra args and prefs', () => {
  const ffHeadless = buildBrowserLaunchArgs({ engine: 'firefox', profileDir: '/p', args: ['--foo'] });
  assert.ok(ffHeadless.includes('--headless'));
  assert.ok(!ffHeadless.includes('--remote-allow-system-access'));
  assert.deepEqual(ffHeadless.slice(-2), ['--foo', 'about:blank']);
  const ffHeaded = buildBrowserLaunchArgs({ engine: 'gecko', profileDir: '/p', headless: false, testBrowserChrome: true });
  assert.ok(!ffHeaded.includes('--headless'));
  assert.ok(ffHeaded.includes('--remote-allow-system-access'));
  assert.ok(ffHeaded.includes('/p'));

  const chHeadless = buildBrowserLaunchArgs({ engine: 'chromium', profileDir: '/p', windowSize: { width: 800, height: 600 }, noSandbox: true });
  assert.ok(chHeadless.includes('--headless=new'));
  assert.ok(chHeadless.includes('--no-sandbox'));
  assert.ok(chHeadless.includes('--window-size=800,600'));
  assert.ok(chHeadless.includes('--user-data-dir=/p'));
  const chHeaded = buildBrowserLaunchArgs({ engine: 'chrome', profileDir: '/p', headless: false, blockExternalNetwork: true });
  assert.ok(!chHeaded.some((a) => a.startsWith('--headless')));
  assert.ok(chHeaded.some((a) => a.startsWith('--proxy-server=')));

  const userJs = firefoxUserJs({ prefs: { 'my.pref': 'v', 'app.update.enabled': true } });
  assert.match(userJs, /user_pref\("my\.pref", "v"\);/);
  assert.match(userJs, /user_pref\("app\.update\.enabled", true\);/, 'caller prefs override defaults');
  assert.match(firefoxUserJs({ blockExternalNetwork: true }), /network\.proxy\.http_port", 9\)/);
});

test('launchBrowser rejects unknown engines and missing executables with a code', async () => {
  await assert.rejects(launchBrowser({ engine: 'netscape' }), (err) => err.code === 'unsupported_engine');
  await assert.rejects(
    launchBrowser({ engine: 'firefox', executable: '/definitely/not/here/firefox' }),
    (err) => err.code === 'firefox_binary_not_found'
  );
  await assert.rejects(
    launchBrowser({ engine: 'chromium', env: { PATH: '', CHROME_BIN: '/definitely/not/here/chrome' } }),
    (err) => err.code === 'chromium_binary_not_found' && /CHROME_BIN/.test(err.message)
  );
});

test('a browser that relaunches itself during startup leaves no process behind', { skip: process.platform === 'win32' }, async (t) => {
  // Firefox relaunches as a new process to apply a staged update: the child we spawned exits 0 and the new
  // browser (same --profile) is no longer our child. It must not outlive the launch.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaunch-fake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'firefox');
  const marker = path.join(dir, 'relaunched.pid');
  fs.writeFileSync(fake, `#!${process.execPath}
const { spawn } = require('node:child_process');
const at = process.argv.findIndex((a) => a === '--profile' || a === '-profile');
const profile = process.argv[at + 1];
const relaunched = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--profile', profile], { detached: true, stdio: 'ignore' });
require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(relaunched.pid));
relaunched.unref();
process.exit(0);
`, { mode: 0o755 });
  await assert.rejects(launchBrowser({ engine: 'firefox', executable: fake, startupTimeoutMs: 15000 }),
    (err) => err.code === 'firefox_exited_early');
  const pid = Number(fs.readFileSync(marker, 'utf8'));
  let alive = true;
  for (let i = 0; i < 20 && alive; i++) {
    try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 100)); } catch { alive = false; }
  }
  if (alive) process.kill(pid, 'SIGKILL');
  assert.equal(alive, false, 'the relaunched browser was stopped with its temporary profile');
});

for (const engine of ENGINES) {
  test(`[${engine}] a startup budget that is too small times out (coded) and leaks nothing`, async (t) => {
    const tmp = usePrivateTmp(t);
    await assert.rejects(
      WITH_SESSION[engine](async () => assert.fail('must not run'), { timeoutMs: 1 }),
      (err) => /start_timeout|session_closed/.test(String(err.code)) && /timeout|closed/.test(err.message)
    );
    assert.ok(await waitFor(() => fs.readdirSync(tmp).length === 0, { timeoutMs: 10000 }), `temp profile leaked: ${fs.readdirSync(tmp)}`);
  });

  test(`[${engine}] with*Session: launch, navigate, evaluate, screenshot, errors; profile removed afterwards`, async (t) => {
    const tmp = usePrivateTmp(t);
    const site = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>proto</title><body><p id="x">hello</p><script>console.error("proto-console-error")</script></body>');
    });
    t.after(() => site.close());

    const out = await WITH_SESSION[engine](async (session) => {
      assert.equal(session.engine, engine);
      assert.ok(fs.readdirSync(tmp).length > 0, 'temp profile exists while open');
      await session.navigate(`${site.origin}/`);
      const value = await session.evaluate('({ title: document.title, text: document.getElementById("x").textContent, n: 1 + 1 })');
      assert.deepEqual(value, { title: 'proto', text: 'hello', n: 2 });
      assert.equal(await session.evaluate('Promise.resolve(41).then((v) => v + 1)'), 42);
      await assert.rejects(session.evaluate('throw new Error("boom")'), (err) => err.code === 'eval_exception' && /boom/.test(err.message));
      // preScript ran before the page's own scripts
      assert.equal(await session.evaluate('window.__protoPre'), 'yes');
      const png = Buffer.from(await session.captureScreenshot(), 'base64');
      assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG');
      assert.ok(await waitFor(() => session.getEngineErrors().consoleErrors.some((e) => e.includes('proto-console-error'))));
      // raw protocol access
      if (engine === 'chromium') {
        const { result } = await session.send('Runtime.evaluate', { expression: '6 * 7', returnByValue: true });
        assert.equal(result.value, 42);
        const version = await session.cdp.send('Browser.getVersion');
        assert.ok(version.product);
      } else {
        const r = await session.send('script.evaluate', { expression: '6 * 7', target: { context: session.context }, awaitPromise: false });
        assert.equal(deserializeBidiValue(r.result), 42);
        assert.deepEqual(await session.evaluate('[1, "a"]', { json: false }), [1, 'a']);
      }
      return 'done';
    }, { viewport: { width: 640, height: 480 }, preScript: 'window.__protoPre = "yes";' });
    assert.equal(out, 'done');
    assert.equal(fs.readdirSync(tmp).length, 0, `temp profile leaked: ${fs.readdirSync(tmp)}`);
  });

  test(`[${engine}] with*Session closes the browser when the callback throws`, async (t) => {
    const tmp = usePrivateTmp(t);
    let pid = 0;
    await assert.rejects(
      WITH_SESSION[engine](async (session) => {
        pid = session.browser.pid;
        throw new Error('callback failed');
      }),
      /callback failed/
    );
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), 'browser process is gone');
    assert.equal(fs.readdirSync(tmp).length, 0);
  });

  test(`[${engine}] crash -> pending and later commands reject with session_closed; temp profile reclaimed`, { skip: process.platform === 'win32' }, async (t) => {
    const tmp = usePrivateTmp(t);
    const session = await OPEN_SESSION[engine]({});
    t.after(() => session.close());
    const pending = session.evaluate('new Promise(() => {})');
    pending.catch(() => {});
    process.kill(session.browser.pid, 'SIGKILL');
    await assert.rejects(pending, (err) => err.code === 'session_closed');
    assert.ok(await waitFor(() => session.isClosed()));
    const t0 = Date.now();
    await assert.rejects(session.evaluate('1'), (err) => err.code === 'session_closed');
    assert.ok(Date.now() - t0 < 1000, 'fails fast instead of waiting for a timeout');
    const leaked = () => fs.readdirSync(tmp).filter((n) => !n.startsWith('.com.google.Chrome.') && !n.startsWith('remote-settings-startup-bundle'));
    assert.ok(await waitFor(() => leaked().length === 0, { timeoutMs: 10000 }), `temp profile leaked: ${leaked()}`);
    await session.close(); // idempotent after a crash
  });

  test(`[${engine}] launchBrowser with a persistent profile keeps it; raw connection events`, async (t) => {
    const profileDir = makeTempDir(`sp-persist-${engine}-`);
    t.after(() => fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const browser = await launchBrowser({
      engine,
      profileDir,
      disposableProfile: true,
      prefs: { 'never.written': true },
      startupTimeoutMs: 20000,
    });
    const t0 = Date.now();
    try {
      assert.equal(browser.temporaryProfile, false);
      assert.equal(browser.profileDir, profileDir);
      if (engine === 'chromium') {
        const seen = [];
        const off = browser.connection.on('Target.targetCreated', (p) => seen.push(p.targetInfo?.type));
        await browser.connection.send('Target.setDiscoverTargets', { discover: true });
        await browser.connection.send('Target.createTarget', { url: 'about:blank' });
        assert.ok(await waitFor(() => seen.includes('page')));
        off();
      } else {
        assert.equal(fs.existsSync(path.join(profileDir, 'user.js')), false, 'persistent profiles are never modified');
        await browser.connection.send('session.new', { capabilities: {} });
        assert.ok(browser.connection.sessionId);
        const tree = await browser.connection.send('browsingContext.getTree', {});
        assert.ok(tree.contexts.length > 0);
      }
    } finally {
      const closeStart = Date.now();
      await browser.close();
      assert.ok(Date.now() - closeStart < 4500, `protocol close is honoured (took ${Date.now() - closeStart}ms, started ${closeStart - t0}ms in)`);
    }
    assert.equal(browser.isAlive(), false);
    assert.ok(fs.existsSync(profileDir), 'persistent profile kept');
  });
}

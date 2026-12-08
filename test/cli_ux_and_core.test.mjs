import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { defaultCloneDir } from '../bin/sliverback.mjs';
import { parseSliverbackUrl } from '../src/sliverback_store.mjs';
import {
  inlineSlotToOrdinal,
  isAllowedHostHeader,
  spliceInlineScriptsIntoLiveHtml,
} from '../src/sliverback_daemon.mjs';
import { resolveDaemonUrl } from '../src/daemon_client.mjs';

// Detached daemons started by this file's CLI runs stop when the test process dies (even if killed).
process.env.SLIVERBACK_EXIT_WITH_PID = String(process.pid);

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'sliverback.mjs');
const BIN_DIR = path.join(ROOT, 'bin');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function run(cmd, args, opts) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { ...opts, maxBuffer: 32 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('CLI basics: --version, per-command --help, symlinked bin, friendly errors', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-cli-basics-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { ...process.env, SLIVERBACK_HOME: path.join(tmp, 'home'), SLIVERBACK_PORT: String(await freePort()) };
  delete env.SLIVERBACK_DAEMON_URL;

  const ver = await run(process.execPath, [CLI, '--version'], { env });
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout.trim(), PKG_VERSION);

  // `open --help` must print usage, NOT launch a browser.
  const help = await run(process.execPath, [CLI, 'open', '--help'], { env });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /sliverback open \[url\]/);

  // npm installs bins as symlinks; the entry-point guard must follow them.
  const link = path.join(tmp, 'sb-link');
  fs.symlinkSync(CLI, link);
  const viaLink = await run(process.execPath, [link, '--version'], { env });
  assert.equal(viaLink.stdout.trim(), PKG_VERSION, 'symlinked CLI must run main()');

  // Errors are concise with a hint, never a stack trace.
  const outside = await run(process.execPath, [CLI, 'push'], { env, cwd: tmp });
  assert.equal(outside.code, 2);
  assert.match(outside.stderr, /must run inside a cloned workspace/);
  assert.doesNotMatch(outside.stderr, /\n\s+at /, 'no stack trace');

  const badUrl = await run(process.execPath, [CLI, 'clone', 'ftp://example.com', '--no-auto-start'], { env, cwd: tmp });
  assert.equal(badUrl.code, 2);
  assert.match(badUrl.stderr, /Unsupported URL scheme/);

  const badLimit = await run(process.execPath, [CLI, 'logs', '--limit=abc'], { env, cwd: tmp });
  assert.equal(badLimit.code, 2);
  assert.match(badLimit.stderr, /--limit expects a non-negative integer/);
});

test('URL parsing, default clone dirs and daemon discovery', () => {
  assert.throws(() => parseSliverbackUrl('ftp://x.com'), /Unsupported URL scheme/);
  assert.throws(() => parseSliverbackUrl('ht!tp://bad url'), /Not a valid host name/);
  assert.equal(parseSliverbackUrl('localhost:3000').targetUrl, 'http://localhost:3000/');
  assert.equal(parseSliverbackUrl('example.com').targetUrl, 'https://example.com/');
  assert.equal(parseSliverbackUrl('sliverback://https/app.example.com/dash').targetUrl, 'https://app.example.com/dash');

  assert.equal(defaultCloneDir('https://example.com/'), 'example.com');
  assert.equal(defaultCloneDir('http://127.0.0.1:8080/'), '127.0.0.1-8080');
  assert.equal(defaultCloneDir('https://app.example.com/dash/home'), 'app.example.com-dash-home');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-discovery-'));
  try {
    assert.equal(resolveDaemonUrl({ SLIVERBACK_HOME: home }), 'http://127.0.0.1:47821');
    assert.equal(resolveDaemonUrl({ SLIVERBACK_HOME: home, SLIVERBACK_PORT: '5000' }), 'http://127.0.0.1:5000');
    fs.writeFileSync(path.join(home, 'daemon.json'), JSON.stringify({ port: 4321, host: '127.0.0.1', pid: 1 }));
    assert.equal(resolveDaemonUrl({ SLIVERBACK_HOME: home, SLIVERBACK_PORT: '5000' }), 'http://127.0.0.1:4321');
    assert.equal(resolveDaemonUrl({ SLIVERBACK_HOME: home, SLIVERBACK_DAEMON_URL: 'http://x:1/' }), 'http://x:1');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('inline script splicing uses the inline ordinal and prefers the original body', () => {
  const base = '<html><body><script src="/app.js"></script><script type="application/json">{"a":1}</script>'
    + '<script>window.first = 1;</script><script nonce="BASE">window.second = 2;</script></body></html>';
  // Slot 3 in getHtmlAssets order (external app.js, inline, inline; JSON is not JavaScript)
  const wire = inlineSlotToOrdinal(base, 2);
  assert.deepEqual(wire, { ordinal: 1, originalBody: 'window.second = 2;' });

  // Fresh SSR HTML has a new nonce AND an extra inline script injected first.
  const live = '<html><body><script>window.injected = 0;</script><script src="/app.js"></script>'
    + '<script>window.first = 1;</script><script nonce="FRESH">window.second = 2;</script></body></html>';
  const out = spliceInlineScriptsIntoLiveHtml(live, [{ index: wire.ordinal, body: 'window.second = 42;</script>', originalBody: wire.originalBody }]);
  assert.match(out, /<script nonce="FRESH">window\.second = 42;<\\\/script><\/script>/, 'matched by body, nonce preserved, </script escaped');
  assert.match(out, /window\.first = 1;/);
  assert.match(out, /window\.injected = 0;/);

  // Without originalBody the ordinal applies.
  const byOrdinal = spliceInlineScriptsIntoLiveHtml(base, [{ index: 0, body: 'window.first = 9;' }]);
  assert.match(byOrdinal, /window\.first = 9;/);
  assert.match(byOrdinal, /\{"a":1\}/, 'JSON script untouched');
});

test('daemon Host-header guard', () => {
  assert.equal(isAllowedHostHeader('127.0.0.1:47821'), true);
  assert.equal(isAllowedHostHeader('localhost:47821'), true);
  assert.equal(isAllowedHostHeader('[::1]:47821'), true);
  assert.equal(isAllowedHostHeader(undefined), true);
  assert.equal(isAllowedHostHeader('evil.example:47821'), false);
  assert.equal(isAllowedHostHeader('127.0.0.1.evil.example'), false);
});

test('core workflow: clone -> local excludes -> push via daemon.json port -> inline edit -> changes -> multi-step rollback -> preview filter -> pull re-captures upstream', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-core-flow-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  let title = 'Hello';
  const site = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><h1>${title}</h1>`
        + '<script src="/app.js"></script><script>window.__inline = 1;</script></body></html>');
    } else if (req.url === '/app.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      res.end('h1{color:red}\n');
    } else if (req.url === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('(function(){function a(b){return b*2}window.__v=a(21);})();\n');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  t.after(() => { site.closeAllConnections?.(); site.close(); });
  const siteUrl = `http://127.0.0.1:${site.address().port}/`;

  const home = path.join(tmp, 'home');
  const daemonPort = await freePort();
  // The helper must find the daemon through daemon.json, not env vars or the default port.
  const env = {
    ...process.env,
    SLIVERBACK_HOME: home,
    GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com',
  };
  delete env.SLIVERBACK_DAEMON_URL;
  delete env.SLIVERBACK_PORT;
  const cli = (args, cwd = tmp) => run(process.execPath, [CLI, ...args], { env, cwd });
  const gitEnv = { ...env, PATH: `${BIN_DIR}${path.delimiter}${env.PATH}` };
  const git = (args, cwd) => run('git', args, { env: gitEnv, cwd });

  const started = await cli(['start', '-d', '--port', String(daemonPort), '--json']);
  assert.equal(started.code, 0, started.stderr);
  t.after(async () => { await cli(['stop']); });
  const token = fs.readFileSync(path.join(home, 'daemon.token'), 'utf8').trim();
  const daemon = `http://127.0.0.1:${daemonPort}`;
  const authed = (p, init = {}) => fetch(`${daemon}${p}`, { ...init, headers: { 'X-Sliverback-Token': token, 'Content-Type': 'application/json', ...(init.headers || {}) } });

  // Unauthenticated status is liveness-only; mounted sites stay private.
  const pub = await (await fetch(`${daemon}/v1/status`)).json();
  assert.equal(pub.service, 'sliverback-daemon');
  assert.equal(pub.authenticated, false);
  assert.equal(pub.sites, undefined);
  assert.equal((await fetch(`${daemon}/v1/status?readiness=1`)).status, 401);

  const ws = path.join(tmp, 'ws');
  const cloned = await cli(['clone', siteUrl, ws]);
  assert.equal(cloned.code, 0, cloned.stderr);
  const exclude = fs.readFileSync(path.join(ws, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /^CLAUDE\.md$/m);
  assert.match(exclude, /^\*\.png$/m);

  // A forced-in binary file must be skipped, not fail the push.
  fs.writeFileSync(path.join(ws, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]));
  fs.writeFileSync(path.join(ws, 'styles', 'app.css'), 'h1{color:green}\n');
  assert.equal((await git(['add', '-A'], ws)).code, 0);
  assert.equal((await git(['add', '-f', 'shot.png'], ws)).code, 0);
  assert.equal((await git(['commit', '-qm', 'Make heading green'], ws)).code, 0);
  const push1 = await git(['push', 'origin', 'main'], ws);
  assert.equal(push1.code, 0, push1.stderr);
  assert.match(push1.stderr, /Ignoring shot\.png/);
  assert.match(push1.stderr, /No browser is connected/, 'daemon discovered via daemon.json and notified');

  // Inline script edit is delivered as an ordinal patch with the original body.
  const inlineFile = fs.readdirSync(path.join(ws, 'src'), { recursive: true }).map(String).find((f) => /inline/.test(f) && f.endsWith('.js'));
  assert.ok(inlineFile, 'inline script extracted');
  const inlinePath = path.join(ws, 'src', inlineFile);
  fs.writeFileSync(inlinePath, fs.readFileSync(inlinePath, 'utf8').replace('__inline = 1', '__inline = 77'));
  const push2 = await cli(['push', '-m', 'Bump inline flag'], ws);
  assert.equal(push2.code, 0, push2.stderr);
  const htmlOv = await (await authed(`/v1/override?url=${encodeURIComponent(siteUrl)}`)).json();
  assert.equal(htmlOv.hit, false);
  assert.equal(htmlOv.inlinePatches.length, 1);
  assert.equal(htmlOv.inlinePatches[0].index, 0, 'ordinal among inline scripts, not among all scripts');
  assert.equal(htmlOv.inlinePatches[0].originalBody, 'window.__inline = 1;');
  const liveHtml = await (await fetch(siteUrl)).text();
  assert.match(spliceInlineScriptsIntoLiveHtml(liveHtml, htmlOv.inlinePatches), /__inline = 77/);

  // Change history records commit messages.
  const changes = JSON.parse((await cli(['changes', '--json'], ws)).stdout);
  assert.deepEqual(changes.changes.map((c) => c.summary).slice(-2).sort(), ['Bump inline flag', 'Make heading green']);

  // Rollback walks back through every publication, then reports clearly.
  const rb1 = JSON.parse((await cli(['rollback-publication', '--json'], ws)).stdout);
  assert.equal(rb1.ok, true);
  assert.equal(rb1.remaining_rollbacks, 1);
  const cssOv1 = await (await authed(`/v1/override?url=${encodeURIComponent(`${siteUrl}app.css`)}`)).json();
  assert.match(cssOv1.body, /green/, 'first rollback restores the first publication');
  const rb2 = JSON.parse((await cli(['rollback-publication', '--json'], ws)).stdout);
  assert.equal(rb2.restored, 'upstream');
  assert.equal((await authed(`/v1/override?url=${encodeURIComponent(`${siteUrl}app.css`)}`)).status, 404);
  const rb3 = await cli(['rollback-publication', '--json'], ws);
  assert.equal(rb3.code, 1);
  assert.equal(JSON.parse(rb3.stdout).error, 'previous_publication_unavailable');

  // Preview only overrides files that differ from what is live.
  const allFiles = {};
  for (const rel of ['index.html', 'styles/app.css', 'src/app.js']) {
    if (fs.existsSync(path.join(ws, rel))) allFiles[rel] = fs.readFileSync(path.join(ws, rel), 'utf8');
  }
  const siteKey = JSON.parse(fs.readFileSync(path.join(ws, '.sliverback', 'origin.json'), 'utf8')).siteKey;
  await git(['checkout', '-q', 'HEAD~2', '--', 'styles/app.css'], ws); // back to upstream content
  allFiles['styles/app.css'] = fs.readFileSync(path.join(ws, 'styles', 'app.css'), 'utf8');
  allFiles['index.html'] = allFiles['index.html'].replace('</body>', '<p>preview</p></body>');
  const prev = await (await authed('/v1/preview', { method: 'POST', body: JSON.stringify({ siteKey, files: allFiles }) })).json();
  assert.equal(prev.ok, true);
  assert.deepEqual(prev.paths, ['index.html'], `only the edited file is previewed, got ${JSON.stringify(prev)}`);
  await authed(`/v1/preview?siteKey=${encodeURIComponent(siteKey)}`, { method: 'DELETE' });
  await git(['checkout', '-q', 'HEAD', '--', 'styles/app.css'], ws);

  // Upstream deploys a change: `sliverback pull` re-captures and rebases local commits on top.
  title = 'Howdy';
  const pulled = await cli(['pull'], ws);
  assert.equal(pulled.code, 0, pulled.stderr);
  assert.match(pulled.stderr, /Upstream changed/);
  assert.match(fs.readFileSync(path.join(ws, 'index.html'), 'utf8'), /Howdy/);
  assert.match(fs.readFileSync(path.join(ws, 'styles', 'app.css'), 'utf8'), /green/, 'local commits survive the rebase');

  // Cloning into a non-empty directory fails fast with a hint.
  const again = await cli(['clone', siteUrl, ws]);
  assert.equal(again.code, 2);
  assert.match(again.stderr, /already exists/);
});

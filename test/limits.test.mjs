/**
 * Limits only stop catastrophically large input, and nothing is dropped silently: big bundles are
 * normalized, whole working trees preview, a heal that cannot send the whole page says so, and a body
 * over a limit gets a 413 that names the limit, the size and the remedy.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeCapturedScript } from '../src/capture_normalizer.mjs';
import { DEFAULT_MAX_BODY_BYTES } from '../src/daemon_plugins.mjs';
import { fetchRemoteSliverbackPatch } from '../src/patch_share.mjs';
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import { captureSiteSnapshot } from '../src/sliverback_store.mjs';
import { healMountedSite, loadSourceMedic } from '../src/sourcemedic_bridge.mjs';
import { collectWorkspacePreviewFiles } from '../src/workspace_watcher.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceMedicMissing = await loadSourceMedic().then(() => null, (e) => e.message);

function tempDir(t, prefix = 'sb-limits-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function serve(t, routes) {
  const server = http.createServer((req, res) => {
    const route = routes[req.url.split('?')[0]];
    if (!route) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': route.type });
    res.end(route.body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

/** A minified-style bundle of about `bytes` bytes: one line of many small functions. */
const bundle = (bytes) => {
  const parts = [];
  for (let i = 0, n = 0; n < bytes; i++) {
    const p = `function f${i}(a,b){return a+b*${i}}`;
    parts.push(p);
    n += p.length + 1;
  }
  return parts.join(';');
};

test('a bundle far over the old 750 KiB limit is normalized at capture, not kept raw', async (t) => {
  const big = bundle(1.5 * 1024 * 1024);
  const site = await serve(t, {
    '/': { type: 'text/html', body: '<!doctype html><html><head><script src="/big.js"></script></head><body></body></html>' },
    '/big.js': { type: 'application/javascript', body: big },
  });
  const snap = await captureSiteSnapshot(`${site}/`, { storeDir: tempDir(t), useChrome: false });
  const file = snap.files['src/big.js'];
  assert.ok(file, Object.keys(snap.files).join(', '));
  assert.notEqual(file, big, 'normalized, not the shipped one-liner');
  assert.ok(file.split('\n').length > 1000, 'formatted one statement per line');
  assert.deepEqual(snap.liveMeta.capture_warnings || [], []);
  const symbols = JSON.parse(snap.files['.sliverback/symbol_table.json']);
  assert.doesNotMatch(JSON.stringify(symbols), /raw_large_bundle|shipped-not-normalized/);
});

test('normalizing in a worker: running out of memory fails that script, never the process', async () => {
  // A tiny heap makes a 2 MB bundle exhaust it; the main thread survives and goes on.
  const script = `
    import { normalizeCapturedScript } from ${JSON.stringify(path.join(ROOT, 'src/capture_normalizer.mjs'))};
    const big = Array.from({ length: 60000 }, (_, i) => 'function f' + i + '(a,b){return a+b*' + i + '}').join(';');
    const out = {};
    try { await normalizeCapturedScript({ code: big, filename: 'src/big.js' }); out.big = 'ok'; } catch (e) { out.big = e.code; }
    out.next = (await normalizeCapturedScript({ code: 'var a=1', filename: 'src/a.js' })).code.trim();
    console.log(JSON.stringify(out));
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', script], { encoding: 'utf8' }).trim());
  assert.deepEqual(out, { big: 'normalize_out_of_memory', next: 'var a = 1;' });
  // At the default heap the same bundle normalizes.
  const ok = await normalizeCapturedScript({ code: bundle(200 * 1024), filename: 'src/x.js' });
  assert.ok(ok.code.includes('\n'));
});

test('a capture reports a script it could not normalize instead of silently keeping it raw', async (t) => {
  const big = bundle(2 * 1024 * 1024);
  const site = await serve(t, {
    '/': { type: 'text/html', body: '<!doctype html><html><head><script src="/huge.js"></script><script src="/small.js"></script></head></html>' },
    '/huge.js': { type: 'application/javascript', body: big },
    '/small.js': { type: 'application/javascript', body: 'function s(a){return a}' },
  });
  const storeDir = tempDir(t);
  const script = `
    import { captureSiteSnapshot } from ${JSON.stringify(path.join(ROOT, 'src/sliverback_store.mjs'))};
    const snap = await captureSiteSnapshot(${JSON.stringify(`${site}/`)}, { storeDir: ${JSON.stringify(storeDir)}, useChrome: false });
    console.log(JSON.stringify({ warnings: snap.liveMeta.capture_warnings || [], huge: snap.files['src/huge.js'] === snap.rawByPath['src/huge.js'],
      small: snap.files['src/small.js'].includes('\\n') }));
  `;
  // The capture itself runs in a child, so its server (this process) keeps answering.
  const { execFile } = await import('node:child_process');
  const stdout = await new Promise((resolve, reject) => execFile(process.execPath, ['--max-old-space-size=96', '--input-type=module', '-e', script],
    { encoding: 'utf8', maxBuffer: 1 << 26 }, (err, out, errOut) => (err ? reject(new Error(errOut || err.message)) : resolve(out))));
  const out = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(out.huge, true, `kept as shipped: ${JSON.stringify(out)}`);
  assert.equal(out.small, true, `the other script is still normalized: ${JSON.stringify(out)}`);
  const warning = out.warnings.find((w) => w.path === 'src/huge.js');
  assert.ok(warning, JSON.stringify(out.warnings));
  assert.equal(warning.kind, 'not_normalized');
  assert.match(warning.reason, /kept as shipped.*out of memory/);
});

async function startDaemon(t, opts = {}) {
  const daemon = createSliverbackDaemon({ port: 0, requireToken: true, storeDir: tempDir(t, 'sb-limits-daemon-'), ...opts });
  const info = await daemon.start();
  t.after(() => daemon.stop());
  const base = `http://127.0.0.1:${info.port}`;
  const call = async (p, body) => {
    const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'X-Sliverback-Token': info.token, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { daemon, call };
}

test('a preview takes the whole working tree: hundreds of files and multi-MB bundles', async (t) => {
  const site = await serve(t, {
    '/': { type: 'text/html', body: '<!doctype html><html><head><script src="/app.js"></script></head></html>' },
    '/app.js': { type: 'application/javascript', body: 'window.a=1;' },
  });
  const d = await startDaemon(t);
  const cap = await d.call('/v1/capture', { url: `${site}/`, useChrome: false });
  assert.equal(cap.status, 200, JSON.stringify(cap.json));

  const ws = tempDir(t, 'sb-limits-ws-');
  for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(ws, `page-${i}.html`), `<p>${i}</p>`);
  fs.mkdirSync(path.join(ws, 'src'));
  fs.writeFileSync(path.join(ws, 'src', 'app.js'), `window.a=2;/*${'x'.repeat(6 * 1024 * 1024)}*/`);
  const files = collectWorkspacePreviewFiles(ws);
  assert.equal(Object.keys(files).length, 151, 'no file of the tree is dropped');

  const res = await d.call('/v1/preview', { siteKey: cap.json.siteKey, files });
  assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 300));
});

test('a body over the daemon limit gets a 413 naming the limit, the size and the remedy', async (t) => {
  assert.ok(DEFAULT_MAX_BODY_BYTES >= 256 * 1024 * 1024);
  const d = await startDaemon(t, { maxBodyBytes: 4096 });
  const body = JSON.stringify({ siteKey: 'x', files: { 'a.js': 'y'.repeat(10000) } });
  const res = await d.call('/v1/preview', body);
  assert.equal(res.status, 413);
  assert.equal(res.json.error, 'payload_too_large');
  assert.equal(res.json.limitBytes, 4096);
  assert.equal(res.json.actualBytes, Buffer.byteLength(body));
  assert.match(res.json.remedy, /SLIVERBACK_MAX_BODY_BYTES/);
  assert.match(res.json.detail, /exceeds this route's limit of 4096 bytes/);
});

test('remote patches: a multi-MB patch is accepted, and one over the limit is refused with its size', async () => {
  const patch = `diff --git a/src/app.js b/src/app.js\n--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-a\n+${'b'.repeat(5 * 1024 * 1024)}\n`;
  const fetchPatch = async () => new Response(patch);
  const ok = await fetchRemoteSliverbackPatch('https://example.test/p.diff', { fetch: fetchPatch });
  assert.equal(ok.ok, true, JSON.stringify(ok).slice(0, 200));
  assert.equal(ok.text.length, patch.length);
  const refused = await fetchRemoteSliverbackPatch('https://example.test/p.diff', { fetch: fetchPatch, maxBytes: 1024 });
  assert.equal(refused.error, 'patch_too_large');
  assert.equal(refused.limitBytes, 1024);
  assert.ok(refused.actualBytes > 1024 || refused.actualBytesAtLeast > 1024);
});

test('heal says when SourceMedic could not take the whole page in one request', { skip: sourceMedicMissing ? `SourceMedic unavailable: ${sourceMedicMissing}` : false }, async (t) => {
  const site = await serve(t, {
    '/': { type: 'text/html', body: '<!doctype html><html><head><script src="/a.js"></script><script src="/b.js"></script></head></html>' },
    '/a.js': { type: 'application/javascript', body: 'function a(n){return n+1}' },
    '/b.js': { type: 'application/javascript', body: 'function b(n){return n+2}' },
  });
  const storeDir = tempDir(t);
  const snap = await captureSiteSnapshot(`${site}/`, { storeDir, useChrome: false });
  const mapped = (filename) => ({ ok: true, origin: 'recovered', filename,
    source_map: { version: 3, file: filename, sources: [filename], sourcesContent: [`// readable ${filename}\n`], names: [], mappings: '' } });

  for (const [whole, expect] of [[413, { wholePage: false, fallbackReason: 'payload_too_large' }], [200, { wholePage: true }]]) {
    const requests = [];
    const fetchSm = async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body.assets ? 'page' : 'file');
      if (body.assets) {
        return whole === 200
          ? Response.json({ ok: true, results: body.assets.map((a) => mapped(a.filename)) })
          : Response.json({ ok: false, error: 'payload_too_large: Request body of 9 bytes exceeds the server limit of 1 bytes' }, { status: 413 });
      }
      return Response.json(mapped(body.filename));
    };
    const res = await healMountedSite(snap.siteKey, { storeDir, baseUrl: 'http://sourcemedic.test', fetch: fetchSm });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.wholePage, expect.wholePage);
    assert.equal(res.fallbackReason, expect.fallbackReason);
    if (whole === 413) {
      assert.deepEqual(requests, ['page', 'file', 'file']);
      assert.match(res.fallbackDetail, /HTTP 413/);
    } else {
      assert.deepEqual(requests, ['page']);
    }
  }
});

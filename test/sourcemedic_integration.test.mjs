import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import { loadSnapshotFiles } from '../src/sliverback_store.mjs';
import { loadSourceMedic } from '../src/sourcemedic_bridge.mjs';

// The installed SourceMedic may predate extractSources/mapAssets (registry 0.1.0-alpha.1). Run the
// heal path against a capable copy (npm run dev:link, or a newer release); otherwise skip loudly.
const sourceMedicMissing = await loadSourceMedic().then(() => false, (error) => error.message);
if (sourceMedicMissing && process.env.SLIVERBACK_REQUIRE_SOURCEMEDIC === '1') {
  throw new Error(`SLIVERBACK_REQUIRE_SOURCEMEDIC=1 but ${sourceMedicMissing}`);
}

test('heal reports sourcemedic_unavailable instead of crashing when SourceMedic is missing or too old', { skip: !sourceMedicMissing && 'a capable SourceMedic is installed' }, async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-sm-missing-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const { healMountedSite } = await import('../src/sourcemedic_bridge.mjs');
  const { captureSiteSnapshot } = await import('../src/sliverback_store.mjs');
  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': req.url === '/' ? 'text/html' : 'application/javascript' });
    res.end(req.url === '/' ? '<script src="/a.js"></script>' : 'function a(b){return b}');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  t.after(() => site.close());
  const storeDir = path.join(tmpRoot, 'store');
  const cap = await captureSiteSnapshot(`http://127.0.0.1:${site.address().port}/`, { storeDir, useChrome: false });
  const res = await healMountedSite(cap.siteKey, { storeDir, baseUrl: 'http://127.0.0.1:9' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'sourcemedic_unavailable');
});

test('heals mounted site via @vitamin-browser/sourcemedic and reuses prior on subsequent deploy', { skip: sourceMedicMissing && `SourceMedic unavailable: ${sourceMedicMissing}` }, async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-sm-test-'));
  const storeDir = path.join(tmpRoot, 'store');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  let deployVersion = 1;
  const site = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><script src="/bundle.js"></script><script src="/utils.js"></script></body></html>');
    } else if (req.url === '/bundle.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(`function a(x){return x+${deployVersion};}`);
    } else if (req.url === '/utils.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('function b(y){return y*2;}');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => { site.closeAllConnections?.(); site.close(); });
  const siteUrl = `http://127.0.0.1:${site.address().port}/`;

  // Mock SourceMedic HTTP service validating `@vitamin-browser/sourcemedic` app-map wire contract
  const seenRequests = [];
  const smServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    seenRequests.push({ url: req.url, auth: req.headers.authorization, body });

    if (Array.isArray(body.assets)) {
      const results = body.assets.map((asset) => ({
        ok: true,
        schema_version: 'sourcemedic.map.v1',
        filename: asset.filename,
        origin: 'recovered',
        provenance: { model: 'athelas-26b' },
        source_map: {
          version: 3,
          sources: [`recovered/${asset.filename}`],
          sourcesContent: [asset.code.replace('function a(', 'function incrementCounter(').replace('function b(', 'function doubleValue(')],
          names: ['incrementCounter', 'doubleValue'],
          mappings: 'AAAA',
        },
        report: { ok: true, coverage: 1, identifier_coverage: 1 },
        attempts: [],
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, results }));
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'expected_assets' }));
  });
  await new Promise((resolve) => smServer.listen(0, '127.0.0.1', resolve));
  t.after(() => smServer.close());
  const smUrl = `http://127.0.0.1:${smServer.address().port}`;

  const daemon = createSliverbackDaemon({
    port: 0,
    storeDir,
    sourcemedicUrl: smUrl,
    sourcemedicApiKey: 'sm_test_key',
  });
  const info = await daemon.start();
  t.after(() => daemon.stop());

  // 1. Capture + heal in one shot
  const capRes = await (await fetch(`http://127.0.0.1:${info.port}/v1/capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sliverback-Token': info.token },
    body: JSON.stringify({ url: siteUrl, heal: true }),
  })).json();
  assert.equal(capRes.ok, true);
  assert.equal(capRes.heal.ok, true);
  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0].auth, 'Bearer sm_test_key');
  assert.equal(seenRequests[0].body.assets.length, 2, 'whole-page multi-file mapApp request');

  const healedSnap = loadSnapshotFiles(capRes.siteKey, capRes.rev, storeDir);
  assert.ok(healedSnap['src/bundle.js'].includes('incrementCounter'));
  assert.ok(healedSnap['src/utils.js'].includes('doubleValue'));
  assert.ok(healedSnap['.sliverback/sourcemaps/src/bundle.js.map'], 'verified Source Map v3 persisted');

  // 2. Second deploy -> capture + heal should automatically pass prior from first healed revision!
  deployVersion = 2;
  const capRes2 = await (await fetch(`http://127.0.0.1:${info.port}/v1/capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sliverback-Token': info.token },
    body: JSON.stringify({ url: siteUrl, heal: true }),
  })).json();
  assert.equal(capRes2.ok, true);
  assert.equal(seenRequests.length, 2);
  assert.ok(seenRequests[1].body.assets.some((a) => a.prior?.source_map?.version === 3), 'prior map automatically forwarded across deploys');
});

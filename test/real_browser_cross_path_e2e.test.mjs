import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import {
  captureSiteSnapshot,
  loadSnapshotFiles,
  materializeAndPublishPush,
} from '../src/sliverback_store.mjs';
import { discoverBrowserBinaries } from '../src/browser_protocol.mjs';
import { openManagedBrowser } from '../src/managed_session.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(fn, timeoutMs = 10_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}

test('Real-browser cross-path E2E (Chromium CDP): CDN bundle + site-wide CSS travel across MPA reload and SPA pushState with zero duplication', async (t) => {
  const bins = discoverBrowserBinaries();
  if (!bins.chromium) {
    t.skip('No Chromium/Chrome binary available');
    return;
  }

  // Distinct CDN origin (127.0.0.1) vs App origin (localhost) to exercise real cross-origin CDN interception!
  const cdnServer = http.createServer((req, res) => {
    const u = req.url || '/';
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (u.startsWith('/styles/shared.css')) {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end('body { background-color: rgb(255, 255, 255); }\n');
      return;
    }
    if (u.startsWith('/js/app.a1b2c3d4.js')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('window.__CDN_PATCHED = "upstream";\n');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => cdnServer.listen(0, '127.0.0.1', r));
  t.after(() => { cdnServer.closeAllConnections?.(); cdnServer.close(); });
  const cdnOrigin = `http://127.0.0.1:${cdnServer.address().port}`;

  const appServer = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u.startsWith('/assets/about.css')) {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end('body { background-color: rgb(240, 240, 240); }\n');
      return;
    }
    if (u.startsWith('/b')) {
      // Different stylesheet (/assets/about.css, NOT shared.css!), same CDN JS
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><link rel="stylesheet" href="/assets/about.css"></head><body><h1>Route B</h1><script src="${cdnOrigin}/js/app.a1b2c3d4.js"></script></body></html>`);
      return;
    }
    if (u.startsWith('/c')) {
      // Loads the shared CDN stylesheet -> must NOT duplicate <style data-sliverback-site-css>
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><link rel="stylesheet" href="${cdnOrigin}/styles/shared.css"></head><body><h1>Route C</h1><script src="${cdnOrigin}/js/app.a1b2c3d4.js"></script></body></html>`);
      return;
    }
    // /a (primary captured route)
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><link rel="stylesheet" href="${cdnOrigin}/styles/shared.css"></head><body><h1>Route A</h1><script src="${cdnOrigin}/js/app.a1b2c3d4.js"></script></body></html>`);
  });
  await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
  t.after(() => { appServer.closeAllConnections?.(); appServer.close(); });
  const appOrigin = `http://localhost:${appServer.address().port}`;

  const storeDir = makeTempDir('sb-real-e2e-store-');
  const profileDir = makeTempDir('sb-real-e2e-prof-');
  t.after(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  // Capture /a including the cross-origin CDN host (127.0.0.1)
  const capA = await captureSiteSnapshot(`${appOrigin}/a`, {
    storeDir,
    useChrome: false,
    includeHosts: ['127.0.0.1'],
  });
  const files = loadSnapshotFiles(capA.siteKey, capA.rev, storeDir);
  const jsKey = Object.keys(files).find((k) => !k.startsWith('.sliverback/') && k.includes('app.a1b2c3d4') && k.endsWith('.js'));
  assert.ok(jsKey, `Expected CDN js bundle in snapshot, got: ${Object.keys(files).join(', ')}`);
  files[jsKey] = 'window.__CDN_PATCHED = "custom-across-paths";\n';
  files['src/styles/site_theme.css'] = 'body { background-color: rgb(18, 52, 86) !important; }\n';
  const pub = await materializeAndPublishPush(capA.siteKey, files, { storeDir, daemonUrl: null });
  assert.equal(pub.ok, true);

  const daemon = createSliverbackDaemon({ port: 0, storeDir, requireToken: true, overridePageScope: 'origin' });
  const addr = await daemon.start();
  t.after(() => daemon.stop());
  const daemonUrl = `http://127.0.0.1:${addr.port}`;

  const session = await openManagedBrowser({
    url: `${appOrigin}/a`,
    engine: 'chromium',
    headless: true,
    showPill: false,
    daemonUrl,
    daemonToken: daemon.token,
    profileDir,
  });
  t.after(() => session.close?.().catch?.(() => {}));

  const evalInPage = async (expr) => session.evaluate(expr);

  // 1. Primary route /a receives edited CDN JS + site_theme.css
  const stateA = await waitFor(async () => {
    const s = await evalInPage('({ bg: getComputedStyle(document.body).backgroundColor, cdn: window.__CDN_PATCHED })');
    return s?.bg === 'rgb(18, 52, 86)' && s?.cdn === 'custom-across-paths' ? s : null;
  });
  assert.deepEqual(stateA, { bg: 'rgb(18, 52, 86)', cdn: 'custom-across-paths' });

  // 2. SPA history.pushState transition keeps both look-and-feel and CDN JS behavior active
  await evalInPage('history.pushState({}, "", "/spa-child"); true');
  const stateSpa = await evalInPage('({ path: location.pathname, bg: getComputedStyle(document.body).backgroundColor, cdn: window.__CDN_PATCHED })');
  assert.deepEqual(stateSpa, { path: '/spa-child', bg: 'rgb(18, 52, 86)', cdn: 'custom-across-paths' });

  // 3. Full MPA navigation to /b (which loads /assets/about.css, NOT shared.css!)
  await evalInPage(`location.href = ${JSON.stringify(`${appOrigin}/b`)}; true`);
  const stateB = await waitFor(async () => {
    const s = await evalInPage('({ path: location.pathname, bg: getComputedStyle(document.body).backgroundColor, cdn: window.__CDN_PATCHED, injectedCount: document.querySelectorAll("style[data-sliverback-site-css]").length })').catch(() => null);
    return s?.path === '/b' && s?.bg === 'rgb(18, 52, 86)' && s?.cdn === 'custom-across-paths' ? s : null;
  });
  assert.deepEqual(stateB, {
    path: '/b',
    bg: 'rgb(18, 52, 86)',
    cdn: 'custom-across-paths',
    injectedCount: 1,
  }, 'Sibling route /b with a different stylesheet must receive site_injections + CDN JS override');

  // 4. Full MPA navigation to /c (which loads shared.css!) -> ZERO duplication of <style data-sliverback-site-css>
  await evalInPage(`location.href = ${JSON.stringify(`${appOrigin}/c`)}; true`);
  const stateC = await waitFor(async () => {
    const s = await evalInPage('({ path: location.pathname, bg: getComputedStyle(document.body).backgroundColor, cdn: window.__CDN_PATCHED, injectedCount: document.querySelectorAll("style[data-sliverback-site-css]").length })').catch(() => null);
    return s?.path === '/c' && s?.bg === 'rgb(18, 52, 86)' && s?.cdn === 'custom-across-paths' ? s : null;
  });
  assert.deepEqual(stateC, {
    path: '/c',
    bg: 'rgb(18, 52, 86)',
    cdn: 'custom-across-paths',
    injectedCount: 0,
  }, 'Sibling route /c that already loads shared.css must not duplicate <style data-sliverback-site-css>');
});

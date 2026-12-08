import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import { captureSiteSnapshot, loadSnapshotFiles, materializeAndPublishPush, parseSliverbackUrl } from '../src/sliverback_store.mjs';
import { openManagedBrowser } from '../src/managed_session.mjs';
import { attachToRunningChrome, discoverRunningChromeEndpoints } from '../src/chrome_attach.mjs';
import { discoverBrowserBinaries } from '../src/browser_driver.mjs';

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

test('managed Chromium session (sliverback open) & Path 1 attach (DevToolsActivePort) apply live overrides and strip SRI', async (t) => {
  const bins = discoverBrowserBinaries();
  if (!bins.chromium) {
    t.skip('No Chromium/Chrome binary installed');
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-cdp-test-'));
  const storeDir = path.join(tmpRoot, 'store');
  // Teardown runs LIFO (like `defer`): browsers, sessions and the daemon stop before their
  // profile dirs are removed, and one failing step cannot skip the rest. The tmp removal retries
  // while straggling browser helpers release their files.
  const cleanups = [];
  const defer = (fn) => cleanups.push(fn);
  t.after(async () => {
    const errors = [];
    for (const fn of cleanups.reverse()) {
      try { await fn(); } catch (e) { errors.push(e); }
    }
    const end = Date.now() + 8000;
    for (;;) {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); break; }
      catch (e) { if (Date.now() > end) { errors.push(e); break; } await new Promise((r) => setTimeout(r, 200)); }
    }
    if (errors.length) throw errors[0];
  });

  const site = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'",
      });
      res.end('<!doctype html><html><body><div id="status">original</div><script src="/app.js" integrity="sha384-INVALIDHASHSHOULDBESTRIPPED"></script></body></html>');
    } else if (req.url === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('document.getElementById("status").textContent = "from-upstream";\n');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  defer(() => { site.closeAllConnections?.(); site.close(); });
  const siteUrl = `http://127.0.0.1:${site.address().port}/`;

  // Capture & publish a live override
  const parsed = parseSliverbackUrl(siteUrl, { storeDir });
  const snap = await captureSiteSnapshot(siteUrl, { storeDir });
  const files = loadSnapshotFiles(parsed.siteKey, snap.rev, storeDir);
  files['src/app.js'] = 'document.getElementById("status").textContent = "from-sliverback-live";\n';
  const pub = await materializeAndPublishPush(parsed.siteKey, files, { storeDir, message: 'Live test override' });
  assert.equal(pub.ok, true);

  const daemon = createSliverbackDaemon({ port: 0, storeDir });
  const info = await daemon.start();
  defer(() => daemon.stop());

  // --- 1. Test `sliverback open` (managed persistent Chromium session) ---
  const managed = await openManagedBrowser({
    url: siteUrl,
    engine: 'chromium',
    headless: true,
    storeDir,
    daemonUrl: `http://127.0.0.1:${info.port}`,
    daemonToken: info.token,
  });
  defer(() => managed.close());

  const pageTarget = managed.controller.listTargets().find((x) => x.type === 'page');
  assert.ok(pageTarget, 'managed session armed page target');

  let domText = '';
  for (let i = 0; i < 30; i++) {
    try {
      const ev = await managed.controller.cdp.send('Runtime.evaluate', {
        expression: 'document.getElementById("status")?.textContent || ""',
        returnByValue: true,
      }, pageTarget.sessionId);
      domText = ev?.result?.value || '';
      if (domText === 'from-sliverback-live') break;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(domText, 'from-sliverback-live', 'managed Chrome executed overridden JS despite SRI attribute');

  // --- 2. Test Path 1 (`sliverback attach` via DevToolsActivePort discovery) ---
  const attachProfile = path.join(tmpRoot, 'existing-chrome-profile');
  fs.mkdirSync(attachProfile, { recursive: true });
  const chromeChild = spawn(bins.chromium, [
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${attachProfile}`,
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    'about:blank',
  ], { stdio: 'ignore' });
  defer(() => { try { chromeChild.kill('SIGKILL'); } catch {} });

  // Wait for Chrome to write DevToolsActivePort (same file Chrome 144+ writes on chrome://inspect/#remote-debugging)
  let discovered = [];
  for (let i = 0; i < 40; i++) {
    discovered = discoverRunningChromeEndpoints({ userDataDir: attachProfile });
    if (discovered.length > 0) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(discovered.length, 1, 'discovered DevToolsActivePort');

  const attached = await attachToRunningChrome({
    userDataDir: attachProfile,
    daemonUrl: `http://127.0.0.1:${info.port}`,
    daemonToken: info.token,
  });
  defer(() => attached.close());
  assert.equal(attached.source, 'devtools_active_port');

  const tab = await attached.controller.openTab(siteUrl);
  let attachedText = '';
  for (let i = 0; i < 30; i++) {
    try {
      const ev = await attached.controller.cdp.send('Runtime.evaluate', {
        expression: 'document.getElementById("status")?.textContent || ""',
        returnByValue: true,
      }, tab.sessionId);
      attachedText = ev?.result?.value || '';
      if (attachedText === 'from-sliverback-live') break;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(attachedText, 'from-sliverback-live', 'Path 1 attached Chrome executed overridden JS');

  // Prove origin scoping: opening an UNMOUNTED origin does NOT pause any Fetch requests!
  const otherSite = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>unmounted-site</body></html>');
  });
  await new Promise((resolve) => otherSite.listen(0, '127.0.0.1', resolve));
  defer(() => { otherSite.closeAllConnections?.(); otherSite.close(); });
  const pausedBefore = attached.controller.stats.pausedRequests;
  const otherTab = await attached.controller.openTab(`http://127.0.0.1:${otherSite.address().port}/`);
  let otherBody = '';
  for (let i = 0; i < 20; i++) {
    try {
      const ev = await attached.controller.cdp.send('Runtime.evaluate', {
        expression: 'document.body?.textContent || ""',
        returnByValue: true,
      }, otherTab.sessionId);
      otherBody = ev?.result?.value || '';
      if (otherBody.includes('unmounted-site')) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(otherBody.includes('unmounted-site'));
  assert.equal(attached.controller.stats.pausedRequests, pausedBefore, 'unmounted origin must incur ZERO CDP Fetch pauses');
});

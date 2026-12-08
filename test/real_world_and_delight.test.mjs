import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { generateRootCa, generateHostLeafCert } from '../src/x509_certs.mjs';
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import { openManagedBrowser } from '../src/managed_session.mjs';
import { captureSiteSnapshot, loadSnapshotFiles, materializeAndPublishPush, parseSliverbackUrl } from '../src/sliverback_store.mjs';
import { exportSliverbackPatch, importSliverbackPatch } from '../src/patch_share.mjs';
import { discoverBrowserBinaries } from '../src/browser_driver.mjs';
import { removeWithRetry, useLifoTeardown } from './teardown_helpers.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_DIR = path.resolve(__dirname, '..', 'bin');

async function pollUntil(fn, predicate, { attempts = 40, intervalMs = 150 } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      last = await fn();
      if (predicate(last)) return last;
    } catch {}
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}

test('pure-Node X.509 v3 Root CA and DNS/IP SAN leaf certificates verify cleanly without openssl', () => {
  const ca = generateRootCa();
  const caCert = new crypto.X509Certificate(ca.cert);
  assert.equal(caCert.ca, true);

  const dnsLeaf = generateHostLeafCert('app.example.com', { caKeyPem: ca.key, caCertPem: ca.cert });
  const dnsX509 = new crypto.X509Certificate(dnsLeaf.cert);
  assert.equal(dnsX509.ca, false);
  assert.equal(dnsX509.verify(caCert.publicKey), true);
  assert.equal(dnsX509.checkHost('app.example.com'), 'app.example.com');
  assert.equal(dnsX509.checkHost('other.example.com'), undefined);

  const ipLeaf = generateHostLeafCert('127.0.0.1', { caKeyPem: ca.key, caCertPem: ca.cert });
  const ipX509 = new crypto.X509Certificate(ipLeaf.cert);
  assert.equal(ipX509.verify(caCert.publicKey), true);
  assert.equal(ipX509.checkIP('127.0.0.1'), '127.0.0.1');
});

test('content-hash-resilient override matching survives upstream bundler hash rotations', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-hash-test-'));
  const storeDir = path.join(tmpRoot, 'store');
  useLifoTeardown(t); // browser/daemon stop before tmpRoot is removed
  t.after(() => removeWithRetry(tmpRoot));

  const site = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><script src="/assets/main.3f9a1c2e.js"></script></html>');
    } else if (req.url === '/assets/main.3f9a1c2e.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('window.__ver = "upstream";\n');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => { site.closeAllConnections?.(); site.close(); });
  const sitePort = site.address().port;
  const siteUrl = `http://127.0.0.1:${sitePort}/`;

  const snap = await captureSiteSnapshot(siteUrl, { storeDir, useChrome: false });
  const files = loadSnapshotFiles(snap.siteKey, snap.rev, storeDir);
  const jsKey = Object.keys(files).find((k) => k.startsWith('src/') && k.endsWith('.js'));
  files[jsKey] = 'window.__ver = "overridden-across-hash";\n';
  const pub = await materializeAndPublishPush(snap.siteKey, files, { storeDir, daemonUrl: '' });
  assert.equal(pub.ok, true);

  const daemon = createSliverbackDaemon({ port: 0, storeDir });
  const info = await daemon.start();
  t.after(() => daemon.stop());

  // Upstream rotated main.3f9a1c2e.js -> main.9b8c7d6e.js!
  const resp = await fetch(
    `http://127.0.0.1:${info.port}/v1/override?url=${encodeURIComponent(`http://127.0.0.1:${sitePort}/assets/main.9b8c7d6e.js`)}`,
    { headers: { 'X-Sliverback-Token': info.token } },
  );
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.equal(data.hit, true);
  assert.equal(data.hashFallback, true);
  assert.ok(data.body.includes('overridden-across-hash'));
});

test('auth-gated & lazy-loaded chunk live capture, nonce-preserving inline splice, live logs, corner pill, and shareable patches', async (t) => {
  const bins = discoverBrowserBinaries();
  if (!bins.chromium) {
    t.skip('No Chromium/Chrome binary installed');
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-delight-test-'));
  const storeDir = path.join(tmpRoot, 'store');
  useLifoTeardown(t); // browser/daemon stop before tmpRoot is removed
  t.after(() => removeWithRetry(tmpRoot));

  // 1. Auth-gated SSR app with HttpOnly cookie, dynamic lazy chunk, fresh per-request nonces, & fresh __NEXT_DATA__
  let reqCounter = 0;
  const site = http.createServer((req, res) => {
    const cookie = String(req.headers.cookie || '');
    const authed = cookie.includes('sb_session=secret42');
    if (req.url === '/login') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': 'sb_session=secret42; HttpOnly; Path=/',
      });
      res.end('<html><body>Logged in</body></html>');
      return;
    }
    if (!authed && req.url !== '/ssr') {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Unauthorized');
      return;
    }
    if (req.url === '/dashboard') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end([
        '<!doctype html><html><head><link rel="stylesheet" href="/private.css"></head><body>',
        '<h1 id="dash">Secret Dashboard</h1>',
        '<button id="load-lazy" onclick="import(\'/chunks/lazy-chart.js\').then(m => m.renderChart())">Load</button>',
        '<div id="chart"></div>',
        '</body></html>',
      ].join(''));
    } else if (req.url === '/private.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      res.end('h1 { color: green; }\n');
    } else if (req.url === '/chunks/lazy-chart.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('export function renderChart() { document.getElementById("chart").textContent = "LAZY-CHART-OK"; }\n');
    } else if (req.url === '/ssr') {
      reqCounter++;
      const nonce = `nonce_${reqCounter}`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end([
        '<!doctype html><html><body>',
        `<script id="__NEXT_DATA__" type="application/json">{"reqId":${reqCounter}}</script>`,
        `<script id="boot-script" nonce="${nonce}">window.__boot = "upstream-inline";</script>`,
        '</body></html>',
      ].join(''));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => { site.closeAllConnections?.(); site.close(); });
  const sitePort = site.address().port;
  const baseUrl = `http://127.0.0.1:${sitePort}`;

  const daemon = createSliverbackDaemon({ port: 0, storeDir });
  const info = await daemon.start();
  t.after(() => daemon.stop());
  const daemonUrl = `http://127.0.0.1:${info.port}`;

  // --- Test A: Auth-gated & dynamically loaded chunk capture from open browser ---
  const session = await openManagedBrowser({
    url: `${baseUrl}/login`,
    engine: 'chromium',
    headless: true,
    showPill: true,
    storeDir,
    daemonUrl,
    daemonToken: info.token,
  });
  t.after(() => session.close());

  await pollUntil(() => session.evaluate('document.body?.textContent'), (v) => String(v || '').includes('Logged in'));
  const target = session.controller.listTargets().find((x) => x.type === 'page');
  await session.controller.cdp.send('Page.navigate', { url: `${baseUrl}/dashboard` }, target.sessionId);
  await pollUntil(() => session.evaluate('document.getElementById("dash")?.textContent'), (v) => v === 'Secret Dashboard');

  // Trigger dynamic `import('/chunks/lazy-chart.js')` in the logged-in tab
  await session.evaluate('document.getElementById("load-lazy").click()');
  await pollUntil(() => session.evaluate('document.getElementById("chart")?.textContent'), (v) => v === 'LAZY-CHART-OK');

  const captured = await session.controller.captureActivePage({ urlFilter: '/dashboard' });
  assert.equal(captured.ok, true);
  assert.ok(captured.html.includes('Secret Dashboard'), 'captured authenticated HTML');
  assert.ok(captured.styles.some((s) => s.url.endsWith('/private.css') && s.code.includes('green')), 'captured HttpOnly-gated stylesheet');
  assert.ok(captured.scripts.some((s) => s.src.endsWith('/chunks/lazy-chart.js') && s.code.includes('LAZY-CHART-OK')), 'captured dynamically imported lazy chunk');
  assert.ok(captured.dynamicChunksCount >= 1);

  const capResp = await (await fetch(`${daemonUrl}/v1/capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sliverback-Token': info.token },
    body: JSON.stringify({ url: captured.url, privilegedSnapshot: captured, mergeDynamic: true }),
  })).json();
  assert.equal(capResp.ok, true);
  assert.ok(capResp.files.some((f) => f.includes('lazy-chart.js')), 'dynamic chunk persisted in snapshot');
  assert.ok(capResp.files.some((f) => f.includes('private.css')), 'authenticated stylesheet persisted in snapshot');

  // --- Test B: Nonce-preserving & SSR-hydration-safe inline <script> splicing + Corner Pill + Live Error Logs ---
  const ssrUrl = `${baseUrl}/ssr`;
  const ssrSnap = await captureSiteSnapshot(ssrUrl, { storeDir, useChrome: false });
  const ssrFiles = loadSnapshotFiles(ssrSnap.siteKey, ssrSnap.rev, storeDir);
  const inlineFile = Object.keys(ssrFiles).find((k) => k.startsWith('src/inline'));
  assert.ok(inlineFile, `expected extracted inline script file, got ${Object.keys(ssrFiles)}`);
  ssrFiles[inlineFile] = 'window.__boot = "nonce-safe-inline-edit";';
  const ssrPub = await materializeAndPublishPush(ssrSnap.siteKey, ssrFiles, { storeDir, daemonUrl, daemonToken: info.token });
  assert.equal(ssrPub.ok, true);

  await session.controller.syncMountedOrigins();
  const ssrTab = await session.controller.openTab(ssrUrl);
  const bootVal = await pollUntil(
    async () => (await session.controller.cdp.send('Runtime.evaluate', { expression: 'window.__boot', returnByValue: true }, ssrTab.sessionId))?.result?.value,
    (v) => v === 'nonce-safe-inline-edit',
  );
  assert.equal(bootVal, 'nonce-safe-inline-edit', 'edited inline script ran on live SSR page');

  const liveNonce = (await session.controller.cdp.send('Runtime.evaluate', {
    expression: 'document.getElementById("boot-script")?.getAttribute("nonce")',
    returnByValue: true,
  }, ssrTab.sessionId))?.result?.value;
  const liveNextData = JSON.parse((await session.controller.cdp.send('Runtime.evaluate', {
    expression: 'document.getElementById("__NEXT_DATA__")?.textContent',
    returnByValue: true,
  }, ssrTab.sessionId))?.result?.value || '{}');
  assert.ok(liveNonce && liveNonce !== 'nonce_1', `expected fresh per-request nonce (not frozen nonce_1), got ${liveNonce}`);
  assert.ok(liveNextData.reqId > 1, `expected fresh live __NEXT_DATA__.reqId > 1, got ${liveNextData.reqId}`);

  // Verify closed Shadow DOM corner pill is mounted without exposing shadowRoot to page JS
  const pillCheck = await pollUntil(
    async () => (await session.controller.cdp.send('Runtime.evaluate', {
      expression: '(() => { const h = document.getElementById("__sliverback_pill_host"); return h ? { exists: true, shadowHidden: h.shadowRoot === null } : null; })()',
      returnByValue: true,
    }, ssrTab.sessionId))?.result?.value,
    (v) => Boolean(v?.exists),
  );
  assert.equal(pillCheck?.exists, true, 'Sliverback corner pill mounted');
  assert.equal(pillCheck?.shadowHidden, true, 'Corner pill uses closed Shadow DOM');

  // Trigger a hydration warning & JS error inside the tab -> verify daemon /v1/logs records it with SSR hint!
  await session.controller.cdp.send('Runtime.evaluate', {
    expression: 'console.error("Hydration failed because the initial UI does not match what was rendered on the server");',
  }, ssrTab.sessionId);
  const logs = await pollUntil(
    async () => {
      const r = await (await fetch(`${daemonUrl}/v1/logs?siteKey=${encodeURIComponent(ssrSnap.siteKey)}`, {
        headers: { 'X-Sliverback-Token': info.token },
      })).json();
      return r.logs || [];
    },
    (arr) => arr.some((e) => e.kind === 'hydration_mismatch'),
  );
  const hyd = logs.find((e) => e.kind === 'hydration_mismatch');
  assert.ok(hyd, 'daemon recorded live hydration_mismatch log from open browser');
  assert.ok(hyd.hint.includes('index.html'), 'hydration error includes actionable SSR hint');

  // --- Test C: Shareable patches (`export-patch` -> `import-patch --push`) ---
  const gitEnv = {
    ...process.env,
    PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
    SLIVERBACK_HOME: storeDir,
    SLIVERBACK_DAEMON_URL: daemonUrl,
    SLIVERBACK_AUTH_TOKEN: info.token,
    GIT_AUTHOR_NAME: 'Author A',
    GIT_AUTHOR_EMAIL: 'a@sliverback.dev',
    GIT_COMMITTER_NAME: 'Author A',
    GIT_COMMITTER_EMAIL: 'a@sliverback.dev',
  };
  const wsA = path.join(tmpRoot, 'ws-a');
  const wsB = path.join(tmpRoot, 'ws-b');
  const patchFile = path.join(tmpRoot, 'share.sliverback.patch');
  await execFileAsync('git', ['clone', `sliverback://http/127.0.0.1:${sitePort}/ssr`, wsA], { env: gitEnv });
  await execFileAsync('git', ['clone', `sliverback://http/127.0.0.1:${sitePort}/ssr`, wsB], { env: gitEnv });

  fs.writeFileSync(path.join(wsA, inlineFile), 'window.__boot = "shared-patch-works";\n', 'utf8');
  await execFileAsync('git', ['-C', wsA, 'add', '-A'], { env: gitEnv });
  await execFileAsync('git', ['-C', wsA, 'commit', '-m', 'Shareable inline improvement'], { env: gitEnv });

  const exported = exportSliverbackPatch({ workspaceDir: wsA, outPath: patchFile, range: 'HEAD~1..HEAD' });
  assert.equal(exported.ok, true);
  assert.equal(exported.commits, 1);
  assert.ok(fs.existsSync(patchFile));

  const imported = importSliverbackPatch({ patchPath: patchFile, workspaceDir: wsB, push: false, env: gitEnv });
  assert.equal(imported.ok, true);
  assert.equal(imported.applied, true);
  assert.ok(fs.readFileSync(path.join(wsB, inlineFile), 'utf8').includes('shared-patch-works'));
});

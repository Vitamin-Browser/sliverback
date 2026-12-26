/**
 * Real-browser end-to-end test for the built standalone Chrome MV3 extension (`extensions/dist/chrome`).
 *
 * Launches real headless Chromium with `--load-extension=extensions/dist/chrome` wired to a real
 * `createSliverbackDaemon` and a local fixture HTTP server (no mock bridge), then drives the real
 * `sliverback` CLI through:
 *   tabs -> tab snapshot -> tab summary -> tab console (document_start error capture) ->
 *   edit -> preview (live override delivered by the extension) -> push
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { discoverBrowserBinaries, launchBrowser } from '../src/browser_protocol.mjs';
import { resolveExtensionPaths } from '../src/extensions_installer.mjs';
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import { removeWithRetry } from './teardown_helpers.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'sliverback.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 15000, stepMs = 100) {
  const end = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(stepMs);
  }
  if (lastErr) throw lastErr;
  return null;
}

async function runCli(args, { env, cwd }) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env,
      cwd,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr, json: stdout.trim().startsWith('{') ? JSON.parse(stdout) : null };
  } catch (err) {
    const stdout = String(err.stdout || '');
    const stderr = String(err.stderr || '');
    let json = null;
    try { if (stdout.trim().startsWith('{')) json = JSON.parse(stdout); } catch {}
    return { code: err.code ?? 1, stdout, stderr, json };
  }
}

test('real Chromium loads extensions/dist/chrome and executes full CLI tabs -> snapshot -> edit -> preview -> push loop', async (t) => {
  const bins = discoverBrowserBinaries();
  if (!bins.chromium) {
    t.skip('No Chromium/Chrome binary installed');
    return;
  }

  const extPaths = resolveExtensionPaths({ buildIfMissing: true });
  assert.equal(extPaths.built, true, 'extensions/dist/chrome must be built');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-live-ext-e2e-'));
  const storeDir = path.join(tmp, 'store');
  const workRoot = path.join(tmp, 'work');
  fs.mkdirSync(workRoot, { recursive: true });

  // 1. Local fixture site with HTML, CSS, JS, and an early uncaught error for document_start capture
  const fixtureServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end([
        '<!doctype html>',
        '<html><head><meta charset="utf-8"><title>Live Ext Fixture</title>',
        '<link rel="stylesheet" href="/style.css">',
        '</head><body>',
        '<main><h1 id="hero">Original Headline</h1><p id="note">Fixture body copy.</p></main>',
        '<script src="/app.js"></script>',
        '</body></html>',
      ].join('\n'));
      return;
    }
    if (pathname === '/style.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('#hero { color: rgb(10, 20, 30); font-size: 28px; }\n');
      return;
    }
    if (pathname === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('document.documentElement.dataset.appVersion = "original"; setTimeout(() => { throw new Error("early_fixture_boom"); }, 10);\n');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => fixtureServer.listen(0, '127.0.0.1', r));
  const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/`;

  // 2. Real Sliverback daemon (no mock bridge; the real Chrome MV3 extension connects over SSE)
  const token = 'sb_live_ext_e2e_token_abcdef0123456789';
  const daemon = createSliverbackDaemon({
    port: 0,
    storeDir,
    token,
    requireToken: true,
    allowLegacyQueryToken: false,
  });
  const daemonInfo = await daemon.start();

  let browser = null;
  t.after(async () => {
    try { await browser?.close(); } catch {}
    try { await daemon.stop(); } catch {}
    try { fixtureServer.closeAllConnections?.(); fixtureServer.close(); } catch {}
    await removeWithRetry(tmp);
  });

  // 3. Launch real headless Chromium with the built unpacked Chrome MV3 extension.
  // Branded Google Chrome 137+ ignores `--load-extension` unless loaded via CDP
  // `Extensions.loadUnpacked` with `--enable-unsafe-extension-debugging`; pass both so both
  // branded Chrome 137+ and Chromium work seamlessly.
  const browserHome = path.join(tmp, 'browser-home');
  fs.mkdirSync(browserHome, { recursive: true });
  browser = await launchBrowser({
    engine: 'chromium',
    executable: bins.chromium,
    headless: true,
    noSandbox: true,
    env: { ...process.env, HOME: browserHome, USERPROFILE: browserHome },
    args: [
      '--disable-background-networking',
      '--enable-unsafe-extension-debugging',
      `--load-extension=${extPaths.chrome}`,
    ],
    startupTimeoutMs: 20_000,
    commandTimeoutMs: 20_000,
  });

  const cdp = browser.connection;

  // Prefer CDP Extensions.loadUnpacked (required on branded Chrome 137+); fall back to inspecting
  // targets loaded via `--load-extension` on older Chromium builds.
  let extId = '';
  try {
    const loaded = await cdp.send('Extensions.loadUnpacked', { path: extPaths.chrome });
    if (loaded?.id) extId = String(loaded.id);
  } catch {}

  if (!extId) {
    const swTarget = await waitFor(async () => {
      const { targetInfos = [] } = await cdp.send('Target.getTargets');
      for (const ti of targetInfos) {
        if (!String(ti.url || '').startsWith('chrome-extension://') || !String(ti.url || '').endsWith('/background.js')) continue;
        try {
          const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: ti.targetId, flatten: true });
          const check = await cdp.send('Runtime.evaluate', {
            expression: 'typeof SliverbackExtCore !== "undefined"',
            returnByValue: true,
          }, sessionId);
          await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
          if (check?.result?.value === true) return ti;
        } catch {}
      }
      return null;
    }, 15_000, 200);
    assert.ok(swTarget, 'Sliverback Chrome extension service worker loaded in headless Chromium');
    extId = new URL(swTarget.url).host;
  }

  // Wait for our extension's MV3 service worker target to be live
  const ourSw = await waitFor(async () => {
    const { targetInfos = [] } = await cdp.send('Target.getTargets');
    return targetInfos.find((ti) => String(ti.url || '').startsWith(`chrome-extension://${extId}/`));
  }, 10_000, 100);
  assert.ok(ourSw, `Sliverback extension ${extId} service worker started`);

  // Open the real extension popup.html to pair it via SAVE_CONFIG (just like a user)
  const { targetId: popupTargetId } = await cdp.send('Target.createTarget', {
    url: `chrome-extension://${extId}/popup.html`,
  });
  const { sessionId: popupSession } = await cdp.send('Target.attachToTarget', {
    targetId: popupTargetId,
    flatten: true,
  });
  let lastSaveEval = null;
  const saveRes = await waitFor(async () => {
    const evalRes = await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return { waiting: true, href: location.href };
        return await new Promise((resolve) => chrome.runtime.sendMessage({
          type: 'SAVE_CONFIG',
          daemonBase: ${JSON.stringify(daemonInfo.url)},
          daemonToken: ${JSON.stringify(token)},
          deliveryMode: 'debugger',
          killSwitch: false,
        }, (resp) => resolve(resp || { ok: false, lastError: chrome.runtime.lastError?.message || 'no_response' })));
      })()`,
      awaitPromise: true,
      returnByValue: true,
    }, popupSession);
    lastSaveEval = evalRes;
    return evalRes?.result?.value?.ok ? evalRes.result.value : null;
  }, 15_000, 200);
  assert.equal(saveRes?.ok, true, `extension accepted SAVE_CONFIG (last=${JSON.stringify(lastSaveEval)})`);

  // Close popup tab so the active tab is the fixture web page
  await cdp.send('Target.closeTarget', { targetId: popupTargetId }).catch(() => {});

  // Wait until the real extension connects its SSE event stream to the daemon
  assert.ok(
    await waitFor(() => daemon.api.sseClientCount() > 0, 10_000, 100),
    'real Chrome extension connected to daemon SSE stream',
  );

  // Open the fixture page in Chromium (do NOT attach CDP to it so chrome.debugger has exclusive control)
  await cdp.send('Target.createTarget', { url: fixtureUrl });

  const agentHome = path.join(tmp, 'agent-home');
  fs.mkdirSync(agentHome, { recursive: true });
  const env = {
    ...process.env,
    HOME: agentHome,
    USERPROFILE: agentHome,
    SLIVERBACK_HOME: storeDir,
    SLIVERBACK_DAEMON_URL: daemonInfo.url,
    SLIVERBACK_AUTH_TOKEN: token,
    GIT_AUTHOR_NAME: 'Sliverback E2E',
    GIT_AUTHOR_EMAIL: 'e2e@sliverback.dev',
    GIT_COMMITTER_NAME: 'Sliverback E2E',
    GIT_COMMITTER_EMAIL: 'e2e@sliverback.dev',
  };

  // 4. `sliverback tabs` sees the real Chromium tab over the live extension SSE bridge
  let lastTabsRes = null;
  const tabEntry = await waitFor(async () => {
    const res = await runCli(['tabs', '--json'], { env, cwd: workRoot });
    lastTabsRes = res;
    if (res.code !== 0 || !res.json?.ok) return null;
    return (res.json.tabs || []).find((tab) => String(tab.url || '').startsWith(fixtureUrl));
  }, 15_000, 200);
  assert.ok(tabEntry, `sliverback tabs returned real Chromium fixture tab (last=${JSON.stringify(lastTabsRes)})`);
  const tabId = String(tabEntry.id);

  // 5. `sliverback tab snapshot`, `summary`, and `console` (proves early document_start error capture!)
  const snap = await runCli(['tab', 'snapshot', '--tab', tabId, '--json'], { env, cwd: workRoot });
  assert.equal(snap.code, 0, snap.stderr || snap.stdout);
  assert.equal(snap.json.ok, true);
  assert.match(JSON.stringify(snap.json), /Original Headline/);

  const summary = await runCli(['tab', 'summary', '--tab', tabId, '--json'], { env, cwd: workRoot });
  assert.equal(summary.code, 0, summary.stderr || summary.stdout);
  assert.equal(summary.json.ok, true);
  assert.match(JSON.stringify(summary.json), /Original Headline/);

  let lastConsoleRes = null;
  const consoleData = await waitFor(async () => {
    const res = await runCli(['tab', 'console', '--tab', tabId, '--json'], { env, cwd: workRoot });
    lastConsoleRes = res;
    if (res.code !== 0 || !res.json?.ok) return null;
    const errs = res.json.data?.consoleErrors || res.json.consoleErrors || res.json.errors || [];
    return errs.some((e) => String(e).includes('early_fixture_boom')) ? res.json : null;
  }, 8_000, 200);
  assert.ok(consoleData, `sliverback_page_errors.js captured early_fixture_boom at document_start (last=${JSON.stringify(lastConsoleRes)})`);

  // 6. `sliverback edit` clones the fixture site from the live browser tab
  const edit = await runCli(['edit', tabId, '--json'], { env, cwd: workRoot });
  assert.equal(edit.code, 0, edit.stderr || edit.stdout);
  assert.equal(edit.json.ok, true);
  const editDir = edit.json.workspaceDir;
  const cssPath = path.join(editDir, 'styles', 'style.css');
  assert.ok(editDir && fs.existsSync(path.join(editDir, 'index.html')), `index.html cloned into ${editDir}`);
  assert.ok(fs.existsSync(cssPath), `styles/style.css cloned into ${editDir}`);

  // 7. Modify styles/style.css + index.html and run `sliverback preview` -> extension live-delivers override in real Chromium!
  fs.writeFileSync(cssPath, '#hero { color: rgb(220, 38, 38); font-size: 36px; }\n');
  fs.writeFileSync(
    path.join(editDir, 'index.html'),
    fs.readFileSync(path.join(editDir, 'index.html'), 'utf8').replace('Original Headline', 'Preview Headline'),
  );
  const preview = await runCli(['preview', '--json'], { env, cwd: editDir });
  assert.equal(preview.code, 0, preview.stderr || preview.stdout);
  assert.equal(preview.json.ok, true);

  // Wait for the real Chrome MV3 extension to reload the mounted tab and apply the live override!
  let lastPreviewInspect = null;
  const previewInspected = await waitFor(async () => {
    const res = await runCli(['tab', 'inspect', '#hero', '--tab', tabId, '--json'], { env, cwd: editDir });
    lastPreviewInspect = res;
    if (res.code !== 0 || !res.json?.ok) return null;
    const el = (res.json.data?.elements || res.json.elements)?.[0];
    if (el?.text === 'Preview Headline' && el?.styles?.color === 'rgb(220, 38, 38)') return el;
    return null;
  }, 15_000, 250);
  assert.ok(previewInspected, `real Chrome MV3 extension applied preview HTML + CSS override to live tab (last=${JSON.stringify(lastPreviewInspect)})`);

  // 8. Modify index.html again and run `sliverback push -m "..."` -> committed override active in real Chromium!
  fs.writeFileSync(
    path.join(editDir, 'index.html'),
    fs.readFileSync(path.join(editDir, 'index.html'), 'utf8').replace('Preview Headline', 'Published Headline'),
  );
  const push = await runCli(['push', '-m', 'Live extension E2E publish'], { env, cwd: editDir });
  assert.equal(push.code, 0, push.stderr || push.stdout);

  let lastPublishInspect = null;
  const publishedInspected = await waitFor(async () => {
    const res = await runCli(['tab', 'inspect', '#hero', '--tab', tabId, '--json'], { env, cwd: editDir });
    lastPublishInspect = res;
    if (res.code !== 0 || !res.json?.ok) return null;
    const el = (res.json.data?.elements || res.json.elements)?.[0];
    if (el?.text === 'Published Headline' && el?.styles?.color === 'rgb(220, 38, 38)') return el;
    return null;
  }, 15_000, 250);
  assert.ok(publishedInspected, `real Chrome MV3 extension applied published git push override to live tab (last=${JSON.stringify(lastPublishInspect)})`);
});

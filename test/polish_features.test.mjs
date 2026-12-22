import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isAllowedAssetOrigin, extractOriginsFromAssetMap } from '../src/html_assets.mjs';
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import { openManagedBrowser } from '../src/managed_session.mjs';
import { createScopedMitmProxy } from '../src/scoped_mitm_proxy.mjs';
import { runSliverbackSetup } from '../src/setup_onboarding.mjs';
import { discoverBrowserBinaries } from '../src/browser_driver.mjs';
import { createTempDirTracker } from './teardown_helpers.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(PKG_ROOT, 'bin');
const CLI_PATH = path.join(BIN_DIR, 'sliverback.mjs');

const makeTempDir = createTempDirTracker();

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}

async function runGit(args, { cwd, env }) {
  return await execFileAsync('git', args, { cwd, env, timeout: 30_000 });
}

async function waitForCondition(fn, { timeoutMs = 25_000, intervalMs = 120 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    try {
      lastVal = await fn();
      if (lastVal) return lastVal;
    } catch {}
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return lastVal;
}

test('1. Cross-origin CDN asset subdomain matching, capture, live Chrome override & MITM PAC', async (t) => {
  // Unit assertions for isAllowedAssetOrigin
  assert.equal(isAllowedAssetOrigin('https://app.example.com/a.js', 'https://app.example.com/'), true);
  assert.equal(isAllowedAssetOrigin('https://cdn.example.com/bundle.js', 'https://app.example.com/'), true);
  assert.equal(isAllowedAssetOrigin('https://static.example.co.uk/app.css', 'https://shop.example.co.uk/'), true);
  assert.equal(isAllowedAssetOrigin('https://www.googletagmanager.com/gtag/js', 'https://app.example.com/'), false);
  assert.equal(isAllowedAssetOrigin('https://www.tiktok.com/app.js', 'https://shop.tiktok.com/'), true);
  assert.equal(isAllowedAssetOrigin('https://js.hubspot.com/forms.js', 'https://app.hubspot.com/'), true);
  assert.equal(isAllowedAssetOrigin('https://www.tiktok.com/analytics.js', 'https://app.example.com/'), false);
  assert.equal(isAllowedAssetOrigin('https://evil.attacker.org/x.js', 'https://app.example.com/'), false);
  assert.equal(isAllowedAssetOrigin('https://d123.cloudfront.net/main.js', 'https://app.example.com/', {
    includeHosts: ['*.cloudfront.net'],
  }), true);
  assert.equal(isAllowedAssetOrigin('http://127.0.0.1:9002/cdn.js', 'http://127.0.0.1:9001/'), false);
  assert.equal(isAllowedAssetOrigin('http://127.0.0.1:9002/cdn.js', 'http://127.0.0.1:9001/', {
    includeHosts: ['127.0.0.1:9002'],
  }), true);
  assert.deepEqual(
    extractOriginsFromAssetMap({ 'https://app.example.com/': 'index.html', 'https://cdn.example.com/a.js': 'src/a.js' }),
    ['https://app.example.com', 'https://cdn.example.com'],
  );

  // Live E2E: App server (port A) loads script with SRI from CDN server (port B)
  let cdnScriptBody = 'function renderCdn() { document.getElementById("cdn-msg").textContent = "ORIGINAL CDN"; }\nrenderCdn();\n';
  const cdnServer = await startHttpServer((req, res) => {
    if (req.url?.startsWith('/cdn-app.js')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(cdnScriptBody);
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  const appServer = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body><div id="cdn-msg">pending</div><script src="${cdnServer.origin}/cdn-app.js" integrity="sha384-invalid-hash-must-be-stripped" crossorigin="anonymous"></script></body></html>`);
  });

  const storeDir = makeTempDir('sb-polish-cdn-store-');
  const workRoot = makeTempDir('sb-polish-cdn-work-');
  const daemon = createSliverbackDaemon({ port: 0, storeDir });
  const dInfo = await daemon.start();
  const daemonUrl = `http://127.0.0.1:${dInfo.port}`;
  const proxy = createScopedMitmProxy({ port: 0, storeDir, daemonUrl, daemonToken: dInfo.token, enableHttpsMitm: false });
  const pInfo = await proxy.start();

  try {
    // Capture with --include-hosts for CDN port
    const capResp = await fetch(`${daemonUrl}/v1/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sliverback-Token': dInfo.token },
      body: JSON.stringify({ url: `${appServer.origin}/`, includeHosts: [`127.0.0.1:${cdnServer.port}`] }),
    });
    assert.equal(capResp.status, 200);
    const capData = await capResp.json();
    assert.equal(capData.ok, true);

    // Verify /v1/status reports BOTH app & CDN origins in assetOrigins
    const stResp = await fetch(`${daemonUrl}/v1/status`, { headers: { 'X-Sliverback-Token': dInfo.token } });
    const stData = await stResp.json();
    assert.equal(stData.sites.length, 1);
    assert.ok(stData.sites[0].assetOrigins.includes(appServer.origin));
    assert.ok(stData.sites[0].assetOrigins.includes(cdnServer.origin));

    // Verify MITM proxy PAC includes the mounted host
    const pacText = await (await fetch(pInfo.pacUrl)).text();
    assert.ok(pacText.includes('127.0.0.1'));

    // Clone, edit the cross-origin CDN script, commit, and push!
    const gitEnv = {
      ...process.env,
      PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
      SLIVERBACK_HOME: storeDir,
      SLIVERBACK_DAEMON_URL: daemonUrl,
      SLIVERBACK_AUTH_TOKEN: dInfo.token,
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
    };
    const wsDir = path.join(workRoot, 'cdn-site');
    await runGit(['clone', capData.cloneUrl, wsDir], { cwd: workRoot, env: gitEnv });
    const assetMap = JSON.parse(fs.readFileSync(path.join(wsDir, '.sliverback', 'asset_map.json'), 'utf8'));
    const cdnRel = assetMap[`${cdnServer.origin}/cdn-app.js`];
    assert.ok(cdnRel, 'CDN script must be in .sliverback/asset_map.json');
    const cdnFile = path.join(wsDir, cdnRel);
    fs.writeFileSync(cdnFile, fs.readFileSync(cdnFile, 'utf8').replace('ORIGINAL CDN', 'CDN OVERRIDDEN!'), 'utf8');
    await runGit(['add', '-A'], { cwd: wsDir, env: gitEnv });
    await runGit(['commit', '-m', 'Override cross-origin CDN script'], { cwd: wsDir, env: gitEnv });
    await runGit(['push', 'origin', 'main'], { cwd: wsDir, env: gitEnv });

    if (!discoverBrowserBinaries().chromium) {
      t.skip('Chrome binary not available');
      return;
    }

    const session = await openManagedBrowser({
      url: `${appServer.origin}/`,
      engine: 'chromium',
      headless: true,
      showPill: false,
      daemonUrl,
      daemonToken: dInfo.token,
      profileDir: makeTempDir('sb-polish-cdn-prof-'),
    });
    try {
      const rendered = await waitForCondition(async () => {
        const val = await session.evaluate('document.getElementById("cdn-msg")?.textContent || ""');
        return val === 'CDN OVERRIDDEN!' ? val : '';
      });
      assert.equal(rendered, 'CDN OVERRIDDEN!', 'Cross-origin CDN script must be overridden and its SRI stripped');
      assert.ok(session.controller.mountedOrigins.includes(cdnServer.origin));
    } finally {
      await session.close();
    }

    // Verify persisted include_hosts survives an out-of-process `git fetch origin` recapture!
    cdnScriptBody = 'function renderCdn() { document.getElementById("cdn-msg").textContent = "CDN UPSTREAM V2"; }\nrenderCdn();\n';
    await runGit(['fetch', 'origin'], { cwd: wsDir, env: gitEnv });
    const { stdout: fetchedCdn } = await runGit(['show', `origin/upstream:${cdnRel}`], { cwd: wsDir, env: gitEnv });
    assert.match(fetchedCdn, /CDN UPSTREAM V2/, 'git fetch must preserve persisted include_hosts when recapturing CDN scripts');
  } finally {
    await proxy.stop();
    await daemon.stop();
    await appServer.close();
    await cdnServer.close();
  }
});

test('2. CSS-only HMR-lite hot swap updates styles WITHOUT reloading SPA state', async (t) => {
  if (!discoverBrowserBinaries().chromium) {
    t.skip('Chrome binary not available');
    return;
  }

  const server = await startHttpServer((req, res) => {
    if (req.url?.startsWith('/theme.css')) {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end('#hero { color: rgb(255, 0, 0); }\n');
      return;
    }
    if (req.url?.startsWith('/app.js')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('window.__appLabel = "v1"; document.getElementById("hero").textContent = window.__appLabel;\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/theme.css"></head><body><h1 id="hero">init</h1><script src="/app.js"></script></body></html>');
  });

  const storeDir = makeTempDir('sb-polish-hmr-store-');
  const workRoot = makeTempDir('sb-polish-hmr-work-');
  const daemon = createSliverbackDaemon({ port: 0, storeDir });
  const dInfo = await daemon.start();
  const daemonUrl = `http://127.0.0.1:${dInfo.port}`;

  const gitEnv = {
    ...process.env,
    PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
    SLIVERBACK_HOME: storeDir,
    SLIVERBACK_DAEMON_URL: daemonUrl,
    SLIVERBACK_AUTH_TOKEN: dInfo.token,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
  };

  let session;
  try {
    const capResp = await fetch(`${daemonUrl}/v1/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sliverback-Token': dInfo.token },
      body: JSON.stringify({ url: `${server.origin}/` }),
    });
    const capData = await capResp.json();
    const wsDir = path.join(workRoot, 'hmr-site');
    await runGit(['clone', capData.cloneUrl, wsDir], { cwd: workRoot, env: gitEnv });

    session = await openManagedBrowser({
      url: `${server.origin}/`,
      engine: 'chromium',
      headless: true,
      showPill: true,
      daemonUrl,
      daemonToken: dInfo.token,
      profileDir: makeTempDir('sb-polish-hmr-prof-'),
    });
    const evalPage = (expression) => session.evaluate(expression);

    const initColor = await waitForCondition(async () => {
      const c = await evalPage('getComputedStyle(document.getElementById("hero")).color');
      return c === 'rgb(255, 0, 0)' ? c : '';
    });
    assert.equal(initColor, 'rgb(255, 0, 0)');

    // Plant in-memory SPA state that would be wiped by a full page reload
    await evalPage('window.__spaState = "SURVIVED_CSS_HMR"');

    // Edit ONLY styles/theme.css and git push!
    const cssPath = path.join(wsDir, 'styles', 'theme.css');
    fs.writeFileSync(cssPath, '#hero { color: rgb(0, 128, 0); }\n', 'utf8');
    await runGit(['add', '-A'], { cwd: wsDir, env: gitEnv });
    await runGit(['commit', '-m', 'CSS-only color tweak'], { cwd: wsDir, env: gitEnv });
    const cssPush = await runGit(['push', 'origin', 'main'], { cwd: wsDir, env: gitEnv });
    assert.match(cssPush.stderr, /hot-swapped CSS in place/i, 'git push output should confirm CSS HMR hot-swap');

    const newColor = await waitForCondition(async () => {
      const c = await evalPage('getComputedStyle(document.getElementById("hero")).color');
      return c === 'rgb(0, 128, 0)' ? c : '';
    });
    assert.equal(newColor, 'rgb(0, 128, 0)', 'New CSS color must apply via HMR hot-swap');
    const spaState = await evalPage('window.__spaState');
    assert.equal(spaState, 'SURVIVED_CSS_HMR', 'In-memory SPA state must survive CSS-only push without full reload!');
    assert.ok(session.controller.stats.cssHotSwaps >= 1, 'Expected cssHotSwaps >= 1');
    assert.equal(session.controller.stats.reloads, 0, 'Expected zero full reloads on CSS-only push');

    // Now edit JS -> MUST trigger full reload
    const jsPath = path.join(wsDir, 'src', 'app.js');
    fs.writeFileSync(jsPath, fs.readFileSync(jsPath, 'utf8').replace('v1', 'v2-reloaded'), 'utf8');
    await runGit(['add', '-A'], { cwd: wsDir, env: gitEnv });
    await runGit(['commit', '-m', 'JS edit triggers full reload'], { cwd: wsDir, env: gitEnv });
    await runGit(['push', 'origin', 'main'], { cwd: wsDir, env: gitEnv });

    const updatedLabel = await waitForCondition(async () => {
      const t = await evalPage('document.getElementById("hero")?.textContent');
      return t === 'v2-reloaded' ? t : '';
    });
    assert.equal(updatedLabel, 'v2-reloaded');
    assert.ok(session.controller.stats.reloads >= 1, 'JS edit must trigger full tab reload');
  } finally {
    if (session) await session.close();
    await daemon.stop();
    await server.close();
  }
});

test('3. Upstream redeploy drift nudges + Corner pill live error dot, reset on push & auto-clear on git fetch', async (t) => {
  let upstreamScript = 'window.__ver = "1111";\n';
  const server = await startHttpServer((req, res) => {
    if (req.url?.startsWith('/app.1111aaaa.js')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(upstreamScript);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><div id="ok">hi</div><script src="/app.1111aaaa.js"></script></body></html>');
  });

  const storeDir = makeTempDir('sb-polish-drift-store-');
  const workRoot = makeTempDir('sb-polish-drift-work-');
  const daemon = createSliverbackDaemon({ port: 0, storeDir });
  const dInfo = await daemon.start();
  const daemonUrl = `http://127.0.0.1:${dInfo.port}`;

  const gitEnv = {
    ...process.env,
    PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
    SLIVERBACK_HOME: storeDir,
    SLIVERBACK_DAEMON_URL: daemonUrl,
    SLIVERBACK_AUTH_TOKEN: dInfo.token,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
  };

  let session;
  try {
    const capResp = await fetch(`${daemonUrl}/v1/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sliverback-Token': dInfo.token },
      body: JSON.stringify({ url: `${server.origin}/` }),
    });
    const capData = await capResp.json();
    const wsDir = path.join(workRoot, 'drift-site');
    await runGit(['clone', capData.cloneUrl, wsDir], { cwd: workRoot, env: gitEnv });
    const jsPath = path.join(wsDir, 'src', 'app.1111aaaa.js');
    fs.writeFileSync(jsPath, 'window.__ver = "patched";\n', 'utf8');
    await runGit(['add', '-A'], { cwd: wsDir, env: gitEnv });
    await runGit(['commit', '-m', 'Patch hashed bundle'], { cwd: wsDir, env: gitEnv });
    await runGit(['push', 'origin', 'main'], { cwd: wsDir, env: gitEnv });

    // Trigger Tier-3 hash-stem fallback (simulating upstream redeploy to app.9999zzzz.js)
    const rotatedUrl = `${server.origin}/app.9999zzzz.js`;
    const ovResp = await fetch(`${daemonUrl}/v1/override?url=${encodeURIComponent(rotatedUrl)}`, {
      headers: { 'X-Sliverback-Token': dInfo.token },
    });
    assert.equal(ovResp.status, 200);
    const ovData = await ovResp.json();
    assert.equal(ovData.hit, true);
    assert.equal(ovData.hashFallback, true);

    // /v1/status must surface drift nudge
    const st1 = await (await fetch(`${daemonUrl}/v1/status`, { headers: { 'X-Sliverback-Token': dInfo.token } })).json();
    assert.equal(st1.sites[0].drift?.detected, true);
    assert.equal(st1.sites[0].drift?.newUrl, rotatedUrl);
    assert.match(st1.sites[0].drift?.hint || '', /rebase/i);

    if (discoverBrowserBinaries().chromium) {
      session = await openManagedBrowser({
        url: `${server.origin}/`,
        engine: 'chromium',
        headless: true,
        showPill: true,
        daemonUrl,
        daemonToken: dInfo.token,
        profileDir: makeTempDir('sb-polish-drift-prof-'),
      });
      const evalPage = (expression) => session.evaluate(expression);

      // Verify closed Shadow DOM pill mounts with drift badge active
      const pillMeta = await waitForCondition(async () => {
        const raw = await evalPage(`(() => {
          const h = document.getElementById('__sliverback_pill_host');
          if (!h) return '';
          return JSON.stringify({ closed: h.shadowRoot === null, drift: h.dataset.sbDrift || '', errs: h.dataset.sbErrors || '0' });
        })()`);
        return raw ? JSON.parse(raw) : null;
      });
      assert.equal(pillMeta.closed, true, 'Corner pill must use closed Shadow DOM');
      assert.equal(pillMeta.drift, '1', 'Corner pill must display redeployed drift badge');

      // Trigger a runtime console.error and verify pill error badge updates live!
      await evalPage('console.error("SLIVERBACK_LIVE_ERR_TEST")');
      const liveErrCount = await waitForCondition(async () => {
        const v = await evalPage('document.getElementById("__sliverback_pill_host")?.dataset?.sbErrors || "0"');
        return Number(v) >= 1 ? Number(v) : 0;
      });
      assert.ok(liveErrCount >= 1, 'Corner pill error badge must update live on console.error');

      // Push a fix commit -> pill error badge & daemon errorCount must reset cleanly to 0!
      fs.writeFileSync(jsPath, 'window.__ver = "patched-v2";\n', 'utf8');
      await runGit(['add', '-A'], { cwd: wsDir, env: gitEnv });
      await runGit(['commit', '-m', 'Fix runtime error'], { cwd: wsDir, env: gitEnv });
      await runGit(['push', 'origin', 'main'], { cwd: wsDir, env: gitEnv });
      const resetErrCount = await waitForCondition(async () => {
        const v = await evalPage('document.getElementById("__sliverback_pill_host")?.dataset?.sbErrors');
        return v === '0' ? '0' : '';
      });
      assert.equal(resetErrCount, '0', 'Corner pill error badge must reset to 0 after pushing a new revision');
      const stAfterPush = await (await fetch(`${daemonUrl}/v1/status`, { headers: { 'X-Sliverback-Token': dInfo.token } })).json();
      assert.equal(stAfterPush.sites[0].errorCount, 0, 'Daemon errorCount must reset after a clean push');
    }

    // Out-of-process `git fetch` capturing a new upstream revision must auto-clear drift!
    upstreamScript = 'window.__ver = "2222-redeployed";\n';
    await runGit(['fetch', 'origin'], { cwd: wsDir, env: gitEnv });
    const st2 = await (await fetch(`${daemonUrl}/v1/status`, { headers: { 'X-Sliverback-Token': dInfo.token } })).json();
    assert.equal(st2.sites[0].drift, null, 'Out-of-process git fetch capturing newer upstream must auto-clear drift warning');
  } finally {
    if (session) await session.close();
    await daemon.stop();
    await server.close();
  }
});

test('4. sliverback setup --install-skill + store-ready extension icons, PRIVACY.md & .xpi/.zip archives', async () => {
  const tmpSkills = makeTempDir('sb-polish-skills-');
  const setupRes = await runSliverbackSetup({
    installSkill: true,
    skillDir: tmpSkills,
    env: { ...process.env, PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}` },
  });
  assert.equal(setupRes.ok, true);
  assert.equal(setupRes.gitHelper.ok, true);
  assert.equal(setupRes.installedSkills.length, 1);
  const installedSkillPath = path.join(tmpSkills, 'sliverback', 'SKILL.md');
  assert.ok(fs.existsSync(installedSkillPath));
  assert.match(fs.readFileSync(installedSkillPath, 'utf8'), /sliverback clone/i);

  // CLI smoke check for `sliverback setup --json`
  const tmpSkills2 = makeTempDir('sb-polish-skills-cli-');
  const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, 'setup', '--install-skill', '--skill-dir', tmpSkills2, '--json'], {
    env: { ...process.env, PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}` },
  });
  const cliReport = JSON.parse(stdout);
  assert.equal(cliReport.ok, true);
  assert.ok(fs.existsSync(path.join(tmpSkills2, 'sliverback', 'SKILL.md')));

  // Rebuild extensions and verify icons, PRIVACY.md, and .xpi/.zip PKZIP archives
  const { stdout: buildOut } = await execFileAsync(process.execPath, [path.join(PKG_ROOT, 'extensions', 'build.mjs')]);
  const buildInfo = JSON.parse(buildOut);
  assert.equal(buildInfo.ok, true);
  assert.equal(buildInfo.built.length, 2);

  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ZIP_SIG = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

  for (const target of ['firefox', 'chrome']) {
    const mf = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'extensions', target, 'manifest.json'), 'utf8'));
    assert.equal(mf.icons['128'], 'icons/128.png');
    assert.ok(mf.permissions.includes('scripting'), `${target} MV3 manifest must declare scripting permission for CSS HMR`);
    const popupSrc = fs.readFileSync(path.join(PKG_ROOT, 'extensions', target, 'popup.js'), 'utf8');
    assert.match(popupSrc, /redeployed/);
    assert.match(popupSrc, /errorCount/);
    for (const sz of [16, 32, 48, 128]) {
      const p = path.join(PKG_ROOT, 'extensions', target, 'icons', `${sz}.png`);
      assert.ok(fs.existsSync(p), `Missing ${target} icon ${sz}.png`);
      assert.ok(fs.readFileSync(p).subarray(0, 8).equals(PNG_SIG), `Invalid PNG signature in ${p}`);
    }
  }
  const ffBg = fs.readFileSync(path.join(PKG_ROOT, 'extensions', 'firefox', 'background.js'), 'utf8');
  assert.match(ffBg, /browser\.scripting\?\.executeScript/);

  for (const b of buildInfo.built) {
    assert.ok(fs.existsSync(b.archivePath), `Missing packaged archive ${b.archivePath}`);
    const raw = fs.readFileSync(b.archivePath);
    assert.ok(raw.subarray(0, 4).equals(ZIP_SIG), `Invalid ZIP signature in ${b.archivePath}`);
    assert.ok(raw.includes(Buffer.from('manifest.json')), `Archive ${b.archivePath} missing manifest.json`);
    assert.ok(raw.includes(Buffer.from('icons/128.png')), `Archive ${b.archivePath} missing icons/128.png`);
  }

  const privacyText = fs.readFileSync(path.join(PKG_ROOT, 'extensions', 'PRIVACY.md'), 'utf8');
  assert.match(privacyText, /127\.0\.0\.1/);
  assert.doesNotMatch(privacyText, /vitamin-wolf|vitamin-chromagnon|smeagol|vitamin\.surf/i);
});

test('5. Firefox BiDi parity: closed Shadow DOM corner pill, live error badge & CSS-only HMR-lite', async (t) => {
  if (!discoverBrowserBinaries().firefox) {
    t.skip('Firefox binary not available');
    return;
  }

  const server = await startHttpServer((req, res) => {
    if (req.url?.startsWith('/theme.css')) {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end('#box { color: rgb(255, 0, 0); }\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/theme.css"></head><body><div id="box">firefox</div></body></html>');
  });

  const storeDir = makeTempDir('sb-polish-ff-store-');
  const workRoot = makeTempDir('sb-polish-ff-work-');
  const daemon = createSliverbackDaemon({ port: 0, storeDir });
  const dInfo = await daemon.start();
  const daemonUrl = `http://127.0.0.1:${dInfo.port}`;

  const gitEnv = {
    ...process.env,
    PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
    SLIVERBACK_HOME: storeDir,
    SLIVERBACK_DAEMON_URL: daemonUrl,
    SLIVERBACK_AUTH_TOKEN: dInfo.token,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
  };

  let session;
  try {
    const capResp = await fetch(`${daemonUrl}/v1/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sliverback-Token': dInfo.token },
      body: JSON.stringify({ url: `${server.origin}/` }),
    });
    const capData = await capResp.json();
    const wsDir = path.join(workRoot, 'ff-site');
    await runGit(['clone', capData.cloneUrl, wsDir], { cwd: workRoot, env: gitEnv });

    session = await openManagedBrowser({
      url: `${server.origin}/`,
      engine: 'firefox',
      headless: true,
      showPill: true,
      daemonUrl,
      daemonToken: dInfo.token,
      profileDir: makeTempDir('sb-polish-ff-prof-'),
    });

    // Verify closed Shadow DOM pill mounted on Firefox BiDi
    const pillClosed = await waitForCondition(async () => {
      const raw = await session.evaluate(`(() => {
        const h = document.getElementById('__sliverback_pill_host');
        return h ? (h.shadowRoot === null ? 'closed' : 'open') : '';
      })()`);
      return raw === 'closed' ? raw : '';
    });
    assert.equal(pillClosed, 'closed', 'Firefox BiDi must render closed Shadow DOM corner pill');

    // Trigger console.error and verify live error badge updates on Firefox BiDi
    await session.evaluate('console.error("FF_BIDI_ERR_TEST")');
    const errBadge = await waitForCondition(async () => {
      const v = await session.evaluate('document.getElementById("__sliverback_pill_host")?.dataset?.sbErrors || "0"');
      return Number(v) >= 1 ? Number(v) : 0;
    });
    assert.ok(errBadge >= 1, 'Firefox BiDi corner pill must increment error badge on console.error');

    // Plant in-memory SPA state, edit ONLY styles/theme.css, push -> CSS HMR preserves state & resets err badge!
    await session.evaluate('window.__ffSpaState = "FF_ALIVE"');
    fs.writeFileSync(path.join(wsDir, 'styles', 'theme.css'), '#box { color: rgb(0, 0, 255); }\n', 'utf8');
    await runGit(['add', '-A'], { cwd: wsDir, env: gitEnv });
    await runGit(['commit', '-m', 'Firefox CSS HMR edit'], { cwd: wsDir, env: gitEnv });
    await runGit(['push', 'origin', 'main'], { cwd: wsDir, env: gitEnv });

    const newColor = await waitForCondition(async () => {
      const c = await session.evaluate('getComputedStyle(document.getElementById("box")).color');
      return c === 'rgb(0, 0, 255)' ? c : '';
    });
    assert.equal(newColor, 'rgb(0, 0, 255)');
    assert.equal(await session.evaluate('window.__ffSpaState'), 'FF_ALIVE', 'Firefox BiDi CSS HMR must preserve SPA state');
    assert.ok(session.controller.stats.cssHotSwaps >= 1);
    assert.equal(session.controller.stats.reloads, 0);
  } finally {
    if (session) await session.close();
    await daemon.stop();
    await server.close();
  }
});

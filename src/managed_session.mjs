/**
 * Managed Persistent Cross-Browser Session (`sliverback open`).
 *
 * Default zero-setup developer loop for Chrome/Chromium and Firefox:
 *   - Launches a persistent profile under `~/.sliverback/profiles/<engine>` so logins stay saved
 *   - Zero extension install, zero local CA cert, zero debugger banner
 *   - Intercepts live responses from the Sliverback daemon/store & reloads on `git push`
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { discoverBrowserBinaries } from './browser_driver.mjs';
import { attachSliverbackCdp } from './cdp_interceptor.mjs';
import { ensurePrivateDirectory, getSliverbackHome } from './sliverback_store.mjs';

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForJsonVersion(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (resp.ok) {
        const data = await resp.json();
        if (data?.webSocketDebuggerUrl) return data;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for Chromium CDP on 127.0.0.1:${port}`);
}

/**
 * Launch a persistent managed browser window wired to Sliverback's live overrides.
 */
export async function openManagedBrowser({
  url = 'about:blank',
  engine = 'auto', // 'auto' | 'chromium' | 'firefox'
  headless = false,
  profileDir = '',
  storeDir = null,
  daemonUrl = 'http://127.0.0.1:47821',
  daemonToken = '',
  lookupOverride = null,
  autoReload = true,
  onLog = () => {},
} = {}) {
  const binaries = discoverBrowserBinaries();
  const chosenEngine = engine === 'auto'
    ? (binaries.chromium ? 'chromium' : (binaries.firefox ? 'firefox' : null))
    : engine;

  if (!chosenEngine) {
    throw new Error('No Chromium/Chrome or Firefox binary found on this machine.');
  }

  const baseHome = getSliverbackHome(storeDir);
  const resolvedProfile = path.resolve(profileDir || path.join(baseHome, 'profiles', chosenEngine));
  ensurePrivateDirectory(resolvedProfile);

  if (chosenEngine === 'chromium') {
    const bin = binaries.chromium;
    if (!bin) throw new Error('Chromium/Google Chrome binary not found. Set CHROME_BIN or install Chrome/Chromium.');

    const debugPort = await allocateLoopbackPort();
    const args = [
      `--remote-debugging-port=${debugPort}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${resolvedProfile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      ...(headless ? ['--headless=new', '--disable-gpu', '--no-sandbox'] : []),
      'about:blank',
    ];

    const child = spawn(bin, args, { stdio: 'ignore' });
    let exited = false;
    child.once('exit', () => { exited = true; });

    try {
      const versionInfo = await waitForJsonVersion(debugPort);
      const controller = await attachSliverbackCdp({
        wsUrl: versionInfo.webSocketDebuggerUrl,
        daemonUrl,
        daemonToken,
        lookupOverride,
        autoReload,
        onLog,
      });

      // Navigate initial page AFTER Fetch interception is armed so first load gets overrides!
      if (url && url !== 'about:blank') {
        const targets = controller.listTargets();
        const firstPage = targets.find((t) => t.type === 'page');
        if (firstPage) {
          await controller.cdp.send('Page.navigate', { url }, firstPage.sessionId);
        } else {
          await controller.openTab(url);
        }
      }

      return {
        ok: true,
        engine: 'chromium',
        pid: child.pid,
        debugPort,
        wsUrl: versionInfo.webSocketDebuggerUrl,
        profileDir: resolvedProfile,
        controller,
        child,
        get exited() { return exited; },
        async close() {
          await controller.close();
          if (!exited) {
            try { child.kill('SIGTERM'); } catch {}
            await new Promise((r) => setTimeout(r, 300));
            if (!exited) { try { child.kill('SIGKILL'); } catch {} }
          }
        },
      };
    } catch (err) {
      if (!exited) { try { child.kill('SIGKILL'); } catch {} }
      throw err;
    }
  }

  if (chosenEngine === 'firefox') {
    const bin = binaries.firefox;
    if (!bin) throw new Error('Firefox binary not found. Set FIREFOX_BIN or install Firefox.');

    // Configure Firefox profile to talk cleanly to local loopback daemon / optional proxy
    const userJs = path.join(resolvedProfile, 'user.js');
    if (!fs.existsSync(userJs)) {
      fs.writeFileSync(userJs, [
        'user_pref("browser.shell.checkDefaultBrowser", false);',
        'user_pref("toolkit.telemetry.enabled", false);',
        'user_pref("xpinstall.signatures.required", false);',
      ].join('\n') + '\n', 'utf8');
    }

    const args = [
      '-profile', resolvedProfile,
      '-no-remote',
      ...(headless ? ['-headless'] : []),
      url || 'about:blank',
    ];
    const child = spawn(bin, args, { stdio: 'ignore' });
    let exited = false;
    child.once('exit', () => { exited = true; });

    return {
      ok: true,
      engine: 'firefox',
      pid: child.pid,
      profileDir: resolvedProfile,
      child,
      get exited() { return exited; },
      note: 'Load extensions/firefox (about:debugging -> This Firefox -> Load Temporary Add-on) in this profile for live webRequest.filterResponseData interception.',
      async close() {
        if (!exited) {
          try { child.kill('SIGTERM'); } catch {}
        }
      },
    };
  }

  throw new Error(`Unsupported browser engine: ${chosenEngine}`);
}

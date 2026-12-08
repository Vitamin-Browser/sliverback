/**
 * Managed Persistent Cross-Browser Session (`sliverback open`).
 *
 * Default zero-setup developer loop for BOTH Chromium/Chrome (CDP) and Firefox (WebDriver BiDi):
 *   - Launches a persistent profile under `~/.sliverback/profiles/<engine>` so logins stay saved
 *   - Zero extension install, zero local CA cert, zero debugger banner
 *   - Intercepts live responses from the Sliverback daemon/store, strips SRI + <meta CSP>,
 *     disables cache/Service Workers, and live-reloads tabs on `git push` with real browser ack
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { discoverBrowserBinaries } from './browser_driver.mjs';
import { attachSliverbackCdp } from './cdp_interceptor.mjs';
import { attachSliverbackFirefoxBidi } from './firefox_bidi_interceptor.mjs';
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

const PROFILE_IN_USE_HINT = 'The browser profile may be in use by another browser window; close it or pass --profile <dir>.';

const BROWSER_INSTALL_HINT = {
  chromium: 'Set CHROME_BIN (or CHROMIUM_BIN) to your Chrome/Chromium executable, or install Google Chrome (https://www.google.com/chrome/) or Chromium (https://www.chromium.org/getting-involved/download-chromium/).',
  firefox: 'Set FIREFOX_BIN to your Firefox executable, or install Firefox (https://www.mozilla.org/firefox/new/).',
};

const ENGINE_ALIASES = new Map([
  ['auto', 'auto'],
  ['chromium', 'chromium'], ['chrome', 'chromium'], ['google-chrome', 'chromium'], ['chromium-browser', 'chromium'],
  ['edge', 'chromium'], ['msedge', 'chromium'], ['brave', 'chromium'],
  ['firefox', 'firefox'], ['ff', 'firefox'], ['gecko', 'firefox'], ['mozilla', 'firefox'],
]);

/** `chrome`/`Chrome`/`google-chrome` -> `chromium`, `ff` -> `firefox`; throws on unknown names (before any profile dir is created). */
export function normalizeEngineName(engine = 'auto') {
  const key = String(engine || 'auto').trim().toLowerCase() || 'auto';
  const norm = ENGINE_ALIASES.get(key);
  if (!norm) throw new Error(`Unsupported browser engine: ${engine}. Use chromium (alias: chrome), firefox (alias: ff), or auto.`);
  return norm;
}

/**
 * Track a spawned browser so wait loops can fail fast: an immediate exit (typically "profile already in use",
 * where the new process hands off to the running instance and quits) or a spawn error (ENOENT/EACCES) must not
 * leave the user staring at a generic 15s timeout.
 */
function watchChild(child, label) {
  const state = { exited: false, code: null, signal: null, spawnError: null };
  child.once('exit', (code, signal) => { state.exited = true; state.code = code; state.signal = signal; });
  child.once('error', (err) => { state.spawnError = err; state.exited = true; });
  state.failure = (extra = '') => {
    if (state.spawnError) {
      return new Error(`Failed to launch ${label} (${state.spawnError.code || 'spawn error'}: ${state.spawnError.message}). ${BROWSER_INSTALL_HINT[label === 'Firefox' ? 'firefox' : 'chromium']}`);
    }
    const how = state.signal ? `signal ${state.signal}` : `code ${state.code}`;
    return new Error(`${label} exited before it was ready (${how}). ${PROFILE_IN_USE_HINT}${extra ? ` ${extra}` : ''}`);
  };
  return state;
}

async function waitForJsonVersion(port, timeoutMs = 15_000, childState = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childState?.exited) throw childState.failure();
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (resp.ok) {
        const data = await resp.json();
        if (data?.webSocketDebuggerUrl) return data;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  if (childState?.exited) throw childState.failure();
  throw new Error(`Timed out waiting for Chromium CDP on 127.0.0.1:${port}`);
}

async function waitForFirefoxBidiWs(stderrCollector, timeoutMs = 15_000, childState = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const m = stderrCollector.text.match(/WebDriver BiDi listening on (ws:\/\/[^\s]+)/i);
    if (m) return `${m[1].replace(/\/+$/, '')}/session`;
    if (childState?.exited) throw childState.failure(`stderr=${stderrCollector.text.slice(-300)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  if (childState?.exited) throw childState.failure(`stderr=${stderrCollector.text.slice(-300)}`);
  throw new Error(`Timed out waiting for Firefox WebDriver BiDi endpoint. stderr=${stderrCollector.text.slice(-300)}`);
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
  showPill = true,
  onLog = () => {},
} = {}) {
  const requestedEngine = normalizeEngineName(engine);
  const binaries = discoverBrowserBinaries();
  const chosenEngine = requestedEngine === 'auto'
    ? (binaries.chromium ? 'chromium' : (binaries.firefox ? 'firefox' : null))
    : requestedEngine;

  const envNote = (name) => (binaries.envErrors?.[name] ? ` [${binaries.envErrors[name]}]` : '');
  if (!chosenEngine) {
    throw new Error(`No Chromium/Chrome or Firefox binary found on this machine. ${BROWSER_INSTALL_HINT.chromium} ${BROWSER_INSTALL_HINT.firefox}${envNote('chromium')}${envNote('firefox')}`);
  }
  if (!binaries[chosenEngine]) {
    throw new Error(`${chosenEngine === 'chromium' ? 'Chromium/Google Chrome' : 'Firefox'} binary not found. ${BROWSER_INSTALL_HINT[chosenEngine]}${envNote(chosenEngine)}`);
  }

  const baseHome = getSliverbackHome(storeDir);
  const resolvedProfile = path.resolve(profileDir || path.join(baseHome, 'profiles', chosenEngine));
  ensurePrivateDirectory(resolvedProfile);

  if (chosenEngine === 'chromium') {
    const bin = binaries.chromium;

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
    const childState = watchChild(child, 'Chromium');
    let exited = false;
    child.once('exit', () => { exited = true; });

    try {
      const versionInfo = await waitForJsonVersion(debugPort, 15_000, childState);
      const controller = await attachSliverbackCdp({
        wsUrl: versionInfo.webSocketDebuggerUrl,
        daemonUrl,
        daemonToken,
        lookupOverride,
        autoReload,
        showPill,
        armOnlyMounted: false,
        onLog,
      });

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
        async evaluate(expression) {
          const target = controller.listTargets().find((t) => t.type === 'page');
          if (!target) throw new Error('No active page target');
          const res = await controller.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, target.sessionId);
          return res?.result?.value;
        },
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

    const userJs = path.join(resolvedProfile, 'user.js');
    if (!fs.existsSync(userJs)) {
      fs.writeFileSync(userJs, [
        'user_pref("browser.shell.checkDefaultBrowser", false);',
        'user_pref("toolkit.telemetry.enabled", false);',
        'user_pref("browser.cache.disk.enable", false);',
        'user_pref("browser.cache.memory.enable", false);',
        'user_pref("dom.serviceWorkers.enabled", false);',
      ].join('\n') + '\n', 'utf8');
    }

    const args = [
      '--profile', resolvedProfile,
      '--no-remote',
      '--remote-debugging-port=0',
      ...(headless ? ['--headless'] : []),
      'about:blank',
    ];
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const stderrCollector = { text: '' };
    child.stderr?.on('data', (chunk) => {
      stderrCollector.text += chunk.toString('utf8');
      if (stderrCollector.text.length > 8192) stderrCollector.text = stderrCollector.text.slice(-8192);
    });
    const childState = watchChild(child, 'Firefox');
    let exited = false;
    child.once('exit', () => { exited = true; });

    try {
      const wsUrl = await waitForFirefoxBidiWs(stderrCollector, 15_000, childState);
      const controller = await attachSliverbackFirefoxBidi({
        wsUrl,
        daemonUrl,
        daemonToken,
        lookupOverride,
        autoReload,
        showPill,
        onLog,
      });

      if (url && url !== 'about:blank') {
        await controller.navigate(url);
      }

      return {
        ok: true,
        engine: 'firefox',
        pid: child.pid,
        wsUrl,
        profileDir: resolvedProfile,
        controller,
        child,
        get exited() { return exited; },
        evaluate: (expr) => controller.evaluate(expr),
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

  throw new Error(`Unsupported browser engine: ${chosenEngine}`);
}

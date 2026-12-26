/**
 * Managed Persistent Cross-Browser Session (`sliverback open`).
 *
 * Default zero-setup developer loop for BOTH Chromium/Chrome (CDP) and Firefox (WebDriver BiDi):
 *   - Launches a persistent profile under `~/.sliverback/profiles/<engine>` so logins stay saved
 *   - Zero extension install, zero local CA cert, zero debugger banner
 *   - Intercepts live responses from the Sliverback daemon/store, strips SRI + <meta CSP>,
 *     disables cache/Service Workers, and live-reloads tabs on `git push` with real browser ack
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  browserNotFoundError,
  discoverBrowserBinaries,
  launchBrowser,
  noBrowserFoundError,
  normalizeEngineName,
} from './browser_protocol.mjs';
import { attachSliverbackCdp } from './cdp_interceptor.mjs';
import { attachSliverbackFirefoxBidi } from './firefox_bidi_interceptor.mjs';
import { resolveExtensionPaths } from './extensions_installer.mjs';
import { ensurePrivateDirectory, getSliverbackHome } from './sliverback_store.mjs';

const PROFILE_IN_USE_HINT = 'The browser profile may be in use by another browser window; close it or pass --profile <dir>.';

// Process launch, readiness detection (DevTools / BiDi endpoint parsing), graceful close -> SIGTERM -> SIGKILL escalation
// and engine-name normalisation all come from `src/browser_protocol.mjs` (`sliverback/browser-protocol`).
const MANAGED_ENGINES = new Set(['auto', 'chromium', 'firefox']);

/** `chrome`/`Chrome`/`google-chrome` -> `chromium`, `ff` -> `firefox`; throws on unknown names (before any profile dir is created). */
function resolveRequestedEngine(engine) {
  const norm = normalizeEngineName(engine, 'auto');
  if (!MANAGED_ENGINES.has(norm)) {
    throw new Error(`Unsupported browser engine: ${engine}. Use chromium (alias: chrome), firefox (alias: ff), or auto.`);
  }
  return norm;
}

/**
 * Re-word launch failures for `sliverback open`: an immediate exit (typically "profile already in use", where the new
 * process hands off to the running instance and quits) must not leave the user with a bare `chrome_exit_0`.
 */
function explainLaunchError(err, engine) {
  const label = engine === 'firefox' ? 'Firefox' : 'Chromium';
  const code = String(err?.code || '');
  if (code.endsWith('_exited_early')) {
    const m = String(err?.message || '').match(/_exit_([^:\s]+):?\s*([\s\S]*)$/);
    const how = m ? `code ${m[1]}` : 'unexpected exit';
    const tail = m?.[2]?.trim();
    const wrapped = new Error(`${label} exited before it was ready (${how}). ${PROFILE_IN_USE_HINT}${tail ? ` Output: ${tail}` : ''}`);
    wrapped.code = code;
    wrapped.cause = err;
    return wrapped;
  }
  return err;
}

const childHasExited = (child) => child.exitCode !== null || child.signalCode !== null;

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
  withExtension = false,
  onLog = () => {},
} = {}) {
  const requestedEngine = resolveRequestedEngine(engine);
  const binaries = discoverBrowserBinaries();
  const chosenEngine = requestedEngine === 'auto'
    ? (binaries.chromium ? 'chromium' : (binaries.firefox ? 'firefox' : null))
    : requestedEngine;

  if (!chosenEngine) throw noBrowserFoundError(binaries);
  if (!binaries[chosenEngine]) throw browserNotFoundError(chosenEngine, binaries);

  const baseHome = getSliverbackHome(storeDir);
  const resolvedProfile = path.resolve(profileDir || path.join(baseHome, 'profiles', chosenEngine));
  ensurePrivateDirectory(resolvedProfile);

  if (chosenEngine === 'firefox') {
    // Persistent profiles are never modified by the launcher; the managed session owns its dedicated profile's prefs.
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
  }

  let extensionPath = null;
  const chromiumArgs = ['--disable-background-networking'];
  if (withExtension) {
    if (chosenEngine === 'chromium') {
      const extPaths = resolveExtensionPaths({ buildIfMissing: true });
      if (!extPaths.built || !fs.existsSync(extPaths.chromeManifest)) {
        throw new Error(`Bundled Chrome extension not found at ${extPaths.chrome}. Run \`sliverback extensions build\` first.`);
      }
      extensionPath = extPaths.chrome;
      chromiumArgs.push('--enable-unsafe-extension-debugging', `--load-extension=${extensionPath}`);
    } else {
      onLog({
        event: 'warning',
        detail: '--with-extension loads unpacked extensions in Chromium only; for Firefox load extensions/dist/firefox/manifest.json in about:debugging.',
      });
    }
  }

  let browser;
  try {
    browser = await launchBrowser({
      engine: chosenEngine,
      executable: binaries[chosenEngine],
      headless,
      profileDir: resolvedProfile,
      // Headless managed sessions (CI / containers) have always run Chromium with --no-sandbox.
      noSandbox: chosenEngine === 'chromium' && headless ? true : undefined,
      args: chosenEngine === 'chromium' ? chromiumArgs : [],
      startupTimeoutMs: 15_000,
      commandTimeoutMs: 15_000,
    });
  } catch (err) {
    throw explainLaunchError(err, chosenEngine);
  }

  try {
    if (withExtension && chosenEngine === 'chromium' && extensionPath) {
      // Branded Google Chrome 137+ ignores `--load-extension`; load unpacked via CDP when supported.
      await browser.connection.send('Extensions.loadUnpacked', { path: extensionPath }).catch(() => {});
    }
    // Run the interceptors on the launcher's own (already connected) protocol connection: one socket per browser,
    // and `browser.close()` can still ask the browser to quit over it.
    const controller = chosenEngine === 'chromium'
      ? await attachSliverbackCdp({
        connection: browser.connection,
        daemonUrl,
        daemonToken,
        lookupOverride,
        autoReload,
        showPill,
        armOnlyMounted: false,
        onLog,
      })
      : await attachSliverbackFirefoxBidi({
        connection: browser.connection,
        daemonUrl,
        daemonToken,
        lookupOverride,
        autoReload,
        showPill,
        onLog,
      });

    if (url && url !== 'about:blank') {
      if (chosenEngine === 'firefox') {
        await controller.navigate(url);
      } else {
        const firstPage = controller.listTargets().find((t) => t.type === 'page');
        if (firstPage) {
          await controller.cdp.send('Page.navigate', { url }, firstPage.sessionId);
        } else {
          await controller.openTab(url);
        }
      }
    }

    const session = {
      ok: true,
      engine: chosenEngine,
      pid: browser.pid,
      wsUrl: browser.wsUrl,
      profileDir: resolvedProfile,
      ...(extensionPath ? { extensionPath } : {}),
      controller,
      browser,
      child: browser.child,
      get exited() { return childHasExited(browser.child); },
      async close() {
        await controller.close();
        await browser.close();
      },
    };
    if (chosenEngine === 'chromium') {
      session.debugPort = Number(new URL(browser.wsUrl).port) || 0;
      session.evaluate = async (expression) => {
        const target = controller.listTargets().find((t) => t.type === 'page');
        if (!target) throw new Error('No active page target');
        const res = await controller.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, target.sessionId);
        return res?.result?.value;
      };
    } else {
      session.evaluate = (expr) => controller.evaluate(expr);
    }
    return session;
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }
}

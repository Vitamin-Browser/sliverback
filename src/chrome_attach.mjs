/**
 * Path 1: Attach to User's Running Chrome 144+ (`sliverback attach`).
 *
 * Discovers Chrome's native `DevToolsActivePort` created when the user enables
 * `chrome://inspect/#remote-debugging` (or launches Chrome with `--remote-debugging-port`),
 * connects over loopback CDP (triggering Chrome's native user-consent dialog), and wires
 * Sliverback live overrides + SSE auto-reload straight into their existing logged-in profile!
 *
 * Zero profile copying, zero cookie decryption, zero writeback risk.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachSliverbackCdp } from './cdp_interceptor.mjs';

export function candidateChromeUserDataDirs({ platform = process.platform, env = process.env, homeDir = os.homedir() } = {}) {
  const dirs = [];
  if (env.CHROME_USER_DATA_DIR) dirs.push(env.CHROME_USER_DATA_DIR);

  if (platform === 'darwin') {
    const base = path.join(homeDir, 'Library', 'Application Support');
    dirs.push(
      path.join(base, 'Google', 'Chrome'),
      path.join(base, 'Google', 'Chrome Beta'),
      path.join(base, 'Google', 'Chrome Canary'),
      path.join(base, 'Chromium'),
      path.join(base, 'BraveSoftware', 'Brave-Browser'),
      path.join(base, 'Microsoft Edge'),
    );
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    dirs.push(
      path.join(local, 'Google', 'Chrome', 'User Data'),
      path.join(local, 'Google', 'Chrome Beta', 'User Data'),
      path.join(local, 'Chromium', 'User Data'),
      path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      path.join(local, 'Microsoft', 'Edge', 'User Data'),
    );
  } else {
    const cfg = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
    dirs.push(
      path.join(cfg, 'google-chrome'),
      path.join(cfg, 'google-chrome-beta'),
      path.join(cfg, 'google-chrome-unstable'),
      path.join(cfg, 'chromium'),
      path.join(cfg, 'BraveSoftware', 'Brave-Browser'),
      path.join(cfg, 'microsoft-edge'),
    );
  }
  return [...new Set(dirs)];
}

/**
 * Parse a Chrome `DevToolsActivePort` file (2 lines: port number, then WebSocket path).
 */
export function parseDevToolsActivePort(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const port = Number(lines[0]);
  const wsPath = lines[1];
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null;
  if (!wsPath.startsWith('/devtools/')) return null;
  return {
    port,
    wsPath,
    wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
    filePath,
  };
}

/**
 * Discover active Chrome remote-debugging endpoints via `DevToolsActivePort` files.
 */
export function discoverRunningChromeEndpoints({ userDataDir = '', platform = process.platform, env = process.env } = {}) {
  const dirs = userDataDir
    ? [path.resolve(userDataDir)]
    : candidateChromeUserDataDirs({ platform, env });

  const found = [];
  for (const dir of dirs) {
    const portFile = path.join(dir, 'DevToolsActivePort');
    const parsed = parseDevToolsActivePort(portFile);
    if (parsed) {
      found.push({ ...parsed, userDataDir: dir });
    }
  }
  return found;
}

/**
 * Resolve a loopback-only CDP WebSocket URL from explicit `--ws-url`, `--port`, or `DevToolsActivePort`.
 */
export async function resolveChromeWsUrl({ wsUrl = '', port = 0, userDataDir = '' } = {}) {
  if (wsUrl) {
    const parsed = new URL(wsUrl);
    if (!['ws:', 'wss:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) {
      throw new Error(`Refusing non-loopback CDP endpoint: ${wsUrl}`);
    }
    return { wsUrl, source: 'explicit_ws_url' };
  }

  if (port > 0) {
    const resp = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) throw new Error(`Chrome CDP HTTP ${resp.status} on 127.0.0.1:${port}`);
    const data = await resp.json();
    if (!data?.webSocketDebuggerUrl) throw new Error(`Missing webSocketDebuggerUrl on 127.0.0.1:${port}`);
    return { wsUrl: data.webSocketDebuggerUrl, port, source: 'explicit_port', browser: data.Browser || '' };
  }

  const discovered = discoverRunningChromeEndpoints({ userDataDir });
  if (discovered.length > 0) {
    return { ...discovered[0], source: 'devtools_active_port' };
  }

  // Fallback check on default port 9222
  try {
    const resp = await fetch('http://127.0.0.1:9222/json/version', { signal: AbortSignal.timeout(1000) });
    if (resp.ok) {
      const data = await resp.json();
      if (data?.webSocketDebuggerUrl) {
        return { wsUrl: data.webSocketDebuggerUrl, port: 9222, source: 'default_port_9222', browser: data.Browser || '' };
      }
    }
  } catch {}

  const err = new Error(
    'No running Chrome remote-debugging session found. ' +
    'In Chrome 144+, open chrome://inspect/#remote-debugging and toggle remote debugging on, ' +
    'or pass --port <port> / --ws-url <ws://127.0.0.1:...>.'
  );
  err.code = 'chrome_not_discoverable';
  throw err;
}

/**
 * Attach Sliverback live overrides + SSE reload to an existing running Chrome browser.
 */
export async function attachToRunningChrome({
  wsUrl = '',
  port = 0,
  userDataDir = '',
  daemonUrl = 'http://127.0.0.1:47821',
  daemonToken = '',
  lookupOverride = null,
  autoReload = true,
  onLog = () => {},
} = {}) {
  const endpoint = await resolveChromeWsUrl({ wsUrl, port, userDataDir });
  const controller = await attachSliverbackCdp({
    wsUrl: endpoint.wsUrl,
    daemonUrl,
    daemonToken,
    lookupOverride,
    autoReload,
    onLog,
  });
  return {
    ok: true,
    ...endpoint,
    controller,
    async close() {
      await controller.close();
    },
  };
}

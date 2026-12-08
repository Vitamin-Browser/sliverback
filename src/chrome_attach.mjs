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
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { attachSliverbackCdp } from './cdp_interceptor.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** WHATWG URL keeps IPv6 literals bracketed (`[::1]`); normalise before comparing. */
function normalizeHostname(hostname) {
  return String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
}

function assertLoopbackWsUrl(wsUrl, what = 'CDP endpoint') {
  let parsed;
  try { parsed = new URL(wsUrl); } catch { throw new Error(`Invalid ${what}: ${wsUrl}`); }
  if (!['ws:', 'wss:'].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(normalizeHostname(parsed.hostname))) {
    throw new Error(`Refusing non-loopback ${what}: ${wsUrl}`);
  }
  return parsed;
}

/** TCP-probe 127.0.0.1 then ::1; resolves to the host that accepts connections, or `''` (stale port file / Chrome gone). */
function probeLoopbackPort(port, timeoutMs = 800) {
  const tryHost = (host) => new Promise((resolve) => {
    const sock = net.connect({ port, host });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
  return (async () => {
    for (const host of ['127.0.0.1', '::1']) {
      if (await tryHost(host)) return host;
    }
    return '';
  })();
}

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
 * Like `discoverRunningChromeEndpoints`, but drops stale `DevToolsActivePort` files left behind by a crashed
 * or killed Chrome by probing that something still listens on the recorded port.
 */
export async function discoverLiveChromeEndpoints(opts = {}) {
  const live = [];
  for (const ep of discoverRunningChromeEndpoints(opts)) {
    const host = await probeLoopbackPort(ep.port);
    if (!host) continue;
    live.push(host === '::1' ? { ...ep, wsUrl: `ws://[::1]:${ep.port}${ep.wsPath}` } : ep);
  }
  return live;
}

/**
 * Resolve a loopback-only CDP WebSocket URL from explicit `--ws-url`, `--port`, or `DevToolsActivePort`.
 */
export async function resolveChromeWsUrl({ wsUrl = '', port = 0, userDataDir = '' } = {}) {
  if (wsUrl) {
    assertLoopbackWsUrl(wsUrl, 'CDP endpoint');
    return { wsUrl, source: 'explicit_ws_url' };
  }

  if (port > 0) {
    const resp = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) throw new Error(`Chrome CDP HTTP ${resp.status} on 127.0.0.1:${port}`);
    const data = await resp.json();
    if (!data?.webSocketDebuggerUrl) throw new Error(`Missing webSocketDebuggerUrl on 127.0.0.1:${port}`);
    // The URL comes from whatever answered on that port: refuse to be redirected to a non-loopback socket.
    assertLoopbackWsUrl(data.webSocketDebuggerUrl, 'webSocketDebuggerUrl');
    return { wsUrl: data.webSocketDebuggerUrl, port, source: 'explicit_port', browser: data.Browser || '' };
  }

  const discovered = await discoverLiveChromeEndpoints({ userDataDir });
  if (discovered.length > 0) {
    return { ...discovered[0], source: 'devtools_active_port' };
  }

  // Fallback check on default port 9222
  try {
    const resp = await fetch('http://127.0.0.1:9222/json/version', { signal: AbortSignal.timeout(1000) });
    if (resp.ok) {
      const data = await resp.json();
      if (data?.webSocketDebuggerUrl) {
        assertLoopbackWsUrl(data.webSocketDebuggerUrl, 'webSocketDebuggerUrl');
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
  connectTimeoutMs = 90_000,
  onLog = () => {},
} = {}) {
  const endpoint = await resolveChromeWsUrl({ wsUrl, port, userDataDir });
  // Chrome 144+ shows a native "Allow remote debugging?" prompt on the first CDP connection and holds the
  // WebSocket open until the user answers, so allow a human-scale wait (default 90s) instead of 10s.
  onLog({ event: 'connecting', url: endpoint.wsUrl, hint: 'If Chrome shows a remote-debugging consent dialog, approve it.' });
  let controller;
  try {
    controller = await attachSliverbackCdp({
      wsUrl: endpoint.wsUrl,
      daemonUrl,
      daemonToken,
      lookupOverride,
      autoReload,
      connectTimeoutMs,
      onLog,
    });
  } catch (err) {
    const hint = ' Chrome 144+ asks for permission the first time something attaches: switch to Chrome and approve the ' +
      'remote-debugging consent dialog (chrome://inspect/#remote-debugging must be enabled), then re-run `sliverback attach`.';
    const wrapped = new Error(`Could not attach to Chrome at ${endpoint.wsUrl}: ${String(err?.message || err)}.${hint}`);
    wrapped.code = 'chrome_attach_failed';
    wrapped.cause = err;
    throw wrapped;
  }
  return {
    ok: true,
    ...endpoint,
    controller,
    async close() {
      await controller.close();
    },
  };
}

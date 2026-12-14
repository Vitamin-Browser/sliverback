/**
 * Low-level browser launch + raw protocol primitives (`sliverback/browser-protocol`).
 *
 * This is the layer `src/browser_driver.mjs` (screenshot / verify / record / replay / persistent sessions) is built
 * on, exported so harnesses and tools never need their own launcher or WebSocket client:
 *
 *   discoverBrowserBinaries(env?)        -> { firefox, chromium, envErrors? }  (FIREFOX_BIN / CHROME_BIN / CHROMIUM_BIN)
 *   normalizeEngineName(engine, fallback) -> 'chromium' | 'firefox' | fallback | <lower-cased input>
 *   buildBrowserLaunchArgs(opts)          -> argv for a launch (pure; handy for tests)
 *   launchBrowser(opts)                   -> BrowserProcess: spawned browser + connected raw protocol connection
 *   CdpConnection / BidiConnection        -> raw `send()` + events over a DevTools / WebDriver BiDi WebSocket
 *   deserializeBidiValue(remoteValue)     -> plain JS value from a BiDi `script.RemoteValue`
 *   openChromiumSession(opts) / openFirefoxSession(opts) -> one page, ready to navigate / evaluate
 *   withChromiumSession(fn, opts) / withFirefoxSession(fn, opts) -> same, always closed when `fn` settles
 *
 * Lifecycle guarantees (every entry point): a browser that fails to start, crashes, or is closed is reaped
 * (protocol close -> SIGTERM -> SIGKILL, each bounded) and its temporary profile is removed; a crash or socket drop
 * rejects every pending and future command with `err.code === 'session_closed'` instead of waiting for a timeout;
 * still-running browsers are killed when the Node process exits.
 *
 * Error codes: `session_closed`, `cdp_timeout`, `bidi_timeout`, `cdp_error`, `bidi_error`, `eval_exception`,
 * `navigation_failed`, `navigation_timeout`, `chromium_binary_not_found`, `firefox_binary_not_found`,
 * `chrome_launch_failed`, `chrome_exited_early`, `chrome_start_timeout`, `firefox_launch_failed`,
 * `firefox_exited_early`, `firefox_bidi_start_timeout`, `ws_connect_timeout`, `ws_connect_failed`.
 *
 * Environment: `FIREFOX_BIN`, `CHROME_BIN` (alias `CHROMIUM_BIN`) override discovery; `SLIVERBACK_NO_SANDBOX=1`
 * forces Chromium `--no-sandbox` (also added automatically for root / containers).
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_NAVIGATION_TIMEOUT_MS = 20000;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ----------------------------------------------------------------------------
// Errors
// ----------------------------------------------------------------------------

export function codedError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

export function sessionClosedError(detail = 'session_closed') {
  return codedError('session_closed', detail === 'session_closed' ? 'session_closed' : `session_closed: ${detail}`);
}

// ----------------------------------------------------------------------------
// Binary discovery
// ----------------------------------------------------------------------------

export function isExecutableFile(cand) {
  try {
    if (!cand || !fs.existsSync(cand)) return false;
    const st = fs.statSync(cand);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(cand, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function firstExecutable(candidates, accept = null) {
  for (const cand of candidates) {
    if (!cand) continue;
    if (!isExecutableFile(cand)) continue;
    if (accept && !accept(cand)) continue;
    return cand;
  }
  return null;
}

function findOnPath(names, env = process.env) {
  const rawPath = String(env.PATH || env.Path || '');
  if (!rawPath) return [];
  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = rawPath.split(sep).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const out = [];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        out.push(path.join(dir, `${name}${ext}`));
      }
    }
  }
  return out;
}

// Distro "stub" launchers (e.g. Debian/Ubuntu `/usr/bin/chromium-browser`, `/usr/bin/firefox` when the snap is
// not installed) exist and are executable but just print an install hint and exit non-zero. Probe those once.
const STUB_PRONE_BINARIES = new Set(['/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/firefox']);
const binaryProbeCache = new Map();

function binaryRuns(binPath) {
  if (process.platform !== 'linux' || !STUB_PRONE_BINARIES.has(binPath)) return true;
  if (binaryProbeCache.has(binPath)) return binaryProbeCache.get(binPath);
  let ok = true;
  try {
    const r = spawnSync(binPath, ['--version'], { stdio: 'ignore', timeout: 8000 });
    // A timeout (r.error) means "slow but real"; only a clean non-zero exit marks a stub.
    ok = r.error ? true : r.status === 0;
  } catch {
    ok = false;
  }
  binaryProbeCache.set(binPath, ok);
  return ok;
}

/**
 * Resolve an explicit `FIREFOX_BIN` / `CHROME_BIN` style override. Bare names are looked up on PATH,
 * anything containing a path separator is resolved relative to cwd. Returns `{ path }` or `{ error }`.
 */
function resolveEnvBinary(rawValue, env) {
  const value = String(rawValue || '').trim();
  if (!value) return null;
  const hasSep = value.includes('/') || value.includes('\\');
  const candidates = hasSep ? [path.resolve(value)] : findOnPath([value], env);
  const hit = firstExecutable(candidates);
  if (hit) return { path: hit };
  return { error: `${value} (not an executable file${hasSep ? '' : ' on PATH'})` };
}

function windowsBrowserCandidates(env) {
  const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.ProgramW6432, 'C:\\Program Files', 'C:\\Program Files (x86)']
    .filter(Boolean);
  const local = env.LOCALAPPDATA || (env.USERPROFILE ? path.win32.join(env.USERPROFILE, 'AppData', 'Local') : '');
  const chrome = [];
  const edge = [];
  const firefox = [];
  for (const root of roots) {
    chrome.push(path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    edge.push(path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    firefox.push(path.win32.join(root, 'Mozilla Firefox', 'firefox.exe'));
  }
  if (local) {
    chrome.push(path.win32.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    edge.push(path.win32.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  }
  return { chrome: [...new Set(chrome)], edge: [...new Set(edge)], firefox: [...new Set(firefox)] };
}

/**
 * Discover installed browsers. Returns `{ firefox, chromium }` (absolute paths or `null`).
 * `FIREFOX_BIN` / `CHROME_BIN` (alias `CHROMIUM_BIN`) win when set; when one is set but does not resolve to an
 * executable, that engine is reported as `null` (no silent fallback) and the reason is listed in `envErrors`.
 */
export function discoverBrowserBinaries(env = process.env) {
  const envErrors = {};
  const win = process.platform === 'win32' ? windowsBrowserCandidates(env) : { chrome: [], edge: [], firefox: [] };

  let firefox = null;
  const ffEnv = resolveEnvBinary(env.FIREFOX_BIN, env);
  if (ffEnv?.path) firefox = ffEnv.path;
  else if (ffEnv?.error) envErrors.firefox = `FIREFOX_BIN=${ffEnv.error}`;
  else {
    firefox = firstExecutable([
      '/usr/bin/firefox',
      '/usr/bin/firefox-esr',
      '/snap/bin/firefox',
      '/Applications/Firefox.app/Contents/MacOS/firefox',
      ...win.firefox,
      'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
      ...findOnPath(['firefox', 'firefox-esr'], env),
    ], binaryRuns);
  }

  let chromium = null;
  const chEnvRaw = env.CHROME_BIN || env.CHROMIUM_BIN;
  const chEnv = resolveEnvBinary(chEnvRaw, env);
  if (chEnv?.path) chromium = chEnv.path;
  else if (chEnv?.error) envErrors.chromium = `${env.CHROME_BIN ? 'CHROME_BIN' : 'CHROMIUM_BIN'}=${chEnv.error}`;
  else {
    chromium = firstExecutable([
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/snap/bin/chromium',
      // Debian/Ubuntu transitional stub: only trusted when it actually runs (see binaryRuns)
      '/usr/bin/chromium-browser',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ...win.chrome,
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      ...findOnPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'], env),
      '/usr/bin/microsoft-edge',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ...win.edge,
      ...findOnPath(['microsoft-edge', 'msedge'], env),
    ], binaryRuns);
  }
  return { firefox, chromium, ...(Object.keys(envErrors).length ? { envErrors } : {}) };
}

export const BROWSER_INSTALL_HINT = {
  firefox: 'set FIREFOX_BIN=/path/to/firefox or install Firefox (Debian/Ubuntu: `sudo apt install firefox` or `sudo snap install firefox`; macOS: `brew install --cask firefox`; Windows: https://www.mozilla.org/firefox)',
  chromium: 'set CHROME_BIN=/path/to/chrome or install Chrome/Chromium (Debian/Ubuntu: `sudo apt install chromium` or `sudo snap install chromium`; macOS: `brew install --cask google-chrome`; Windows: https://www.google.com/chrome)',
};

export function browserNotFoundError(engine, bins) {
  const envNote = bins?.envErrors?.[engine] ? ` [${bins.envErrors[engine]}]` : '';
  const code = engine === 'firefox' ? 'firefox_binary_not_found' : 'chromium_binary_not_found';
  return codedError(code, `${code}: ${BROWSER_INSTALL_HINT[engine]}${envNote}`);
}

export function noBrowserFoundError(bins) {
  const notes = Object.values(bins?.envErrors || {});
  return codedError(
    'no_headless_browser_found',
    `no_headless_browser_found: install Firefox or Chromium/Chrome. ${BROWSER_INSTALL_HINT.firefox}. ${BROWSER_INSTALL_HINT.chromium}${notes.length ? ` [${notes.join('; ')}]` : ''}`
  );
}

const FIREFOX_ENGINE_ALIASES = new Set(['firefox', 'gecko', 'ff', 'mozilla']);
// Chromium-family browsers are all driven over CDP (discoverBrowserBinaries also finds Edge).
const CHROMIUM_ENGINE_ALIASES = new Set([
  'chromium', 'chrome', 'google-chrome', 'google-chrome-stable', 'chromium-browser', 'edge', 'msedge', 'brave',
]);

/**
 * Canonical engine name: `firefox`/`gecko`/`ff` -> 'firefox', `chromium`/`chrome` (and Chromium-family aliases such
 * as `google-chrome`, `edge`) -> 'chromium', empty -> `fallback`;
 * anything else is returned lower-cased (so callers can handle their own values such as 'auto' or 'both').
 */
export function normalizeEngineName(engine, fallback = 'auto') {
  const norm = String(engine ?? '').trim().toLowerCase();
  if (!norm) return fallback;
  if (FIREFOX_ENGINE_ALIASES.has(norm)) return 'firefox';
  if (CHROMIUM_ENGINE_ALIASES.has(norm)) return 'chromium';
  return norm;
}

// ----------------------------------------------------------------------------
// Sandbox detection
// ----------------------------------------------------------------------------

function envFlagOn(v) {
  return /^(1|true|yes|on)$/i.test(String(v || '').trim());
}

let containerDetectionCache = null;
function runningInContainer() {
  if (containerDetectionCache !== null) return containerDetectionCache;
  let inContainer = false;
  if (process.platform === 'linux') {
    try {
      if (fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) inContainer = true;
      else if (/(docker|kubepods|containerd|libpod|lxc)/i.test(fs.readFileSync('/proc/1/cgroup', 'utf8'))) inContainer = true;
    } catch {}
  }
  containerDetectionCache = inContainer;
  return inContainer;
}

/** Chromium's setuid/user-namespace sandbox cannot start as root or in most containers. */
export function chromiumNeedsNoSandbox(env = process.env) {
  if (envFlagOn(env.SLIVERBACK_NO_SANDBOX)) return true;
  if (typeof process.getuid === 'function' && process.getuid() === 0) return true;
  return runningInContainer();
}

// ----------------------------------------------------------------------------
// Child-process lifecycle: never leak a browser or its temp profile
// ----------------------------------------------------------------------------

const liveBrowserProcs = new Set();
let exitHookInstalled = false;

/**
 * Kill any process still running with a temporary profile directory on its command line. The browser we
 * spawned is not always the browser that runs: Firefox relaunches itself as a new process (for example to
 * apply a staged update) and Chromium can hand off to helpers, and those survive killing the original child.
 * A temporary profile directory is unique to one launch, so matching on it only finds that launch's processes.
 */
function killProfileStragglers(profileDir) {
  if (!profileDir || process.platform === 'win32') return 0;
  let listing = '';
  try {
    listing = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 3000 }).stdout || '';
  } catch {
    return 0;
  }
  let killed = 0;
  for (const line of listing.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || !match[2].includes(profileDir)) continue;
    try { process.kill(pid, 'SIGKILL'); killed++; } catch {}
  }
  return killed;
}

function trackBrowserProcess(rec) {
  liveBrowserProcs.add(rec);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', () => {
      for (const r of liveBrowserProcs) {
        try { r.child.kill(r.forceKill ? 'SIGKILL' : 'SIGTERM'); } catch {}
        if (r.temporaryProfile) {
          killProfileStragglers(r.profileDir);
          try { fs.rmSync(r.profileDir, { recursive: true, force: true }); } catch {}
        }
      }
      liveBrowserProcs.clear();
    });
  }
  return rec;
}

function childRunning(child) {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

function waitForChildExit(child, timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (!childRunning(child)) {
      resolve(true);
      return;
    }
    const onExit = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { child.off('exit', onExit); resolve(false); }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.once('exit', onExit);
  });
}

/**
 * Remove a directory a browser may still be writing into: a SIGKILLed browser's helper processes (zygote / GPU /
 * utility) can keep creating files for a moment (seconds on a loaded machine), which makes `rmSync` fail with
 * ENOTEMPTY. Retry on a fixed budget with real (non-blocking) sleeps instead of leaking the directory.
 * (`fs.rmSync`'s own `maxRetries` backs off linearly and blocks the event loop, so it is deliberately not used.)
 */
async function removeDirWithRetries(dir, budgetMs = 6000, settleMs = 250) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      // A straggling helper can recreate the directory right after a successful delete (it writes a
      // file into a path whose parent no longer exists by recreating it). Only count the removal once the
      // directory stays gone for a moment.
      await sleep(settleMs);
      if (!fs.existsSync(dir)) return true;
    } catch {}
    if (Date.now() >= deadline) return false;
    await sleep(150);
  }
}

/**
 * Chromium/Firefox helper processes inherit the browser's stdout/stderr pipes and can outlive the main process
 * (or never exit at all if their profile directory vanishes). Drop our end of those pipes so a straggler can never
 * keep the embedding Node process alive.
 */
function releaseChildStdio(child) {
  for (const stream of [child.stdout, child.stderr]) {
    try { stream?.destroy(); } catch {}
  }
}

/**
 * Stop a browser and remove its temp profile. Escalates politely so the browser can clean up its own files
 * (e.g. Chromium's `.com.google.Chrome.*` singleton dirs, a persistent profile's session store): optional
 * protocol-level `graceful()` close, then SIGTERM, then SIGKILL (skipped when `rec.forceKill` is false).
 * Always waits for the process to exit (bounded) before deleting a temporary profile directory.
 */
async function terminateBrowserProcess(rec, { graceful = null, gracefulMs = 1500, termMs = 1500 } = {}) {
  const { child } = rec;
  if (childRunning(child) && graceful) {
    try { graceful(); } catch {}
    await waitForChildExit(child, gracefulMs);
  }
  if (childRunning(child)) {
    try { child.kill('SIGTERM'); } catch {}
    await waitForChildExit(child, termMs);
  }
  if (childRunning(child) && rec.forceKill) {
    try { child.kill('SIGKILL'); } catch {}
    await waitForChildExit(child, 3000);
  }
  releaseChildStdio(child);
  if (rec.temporaryProfile) {
    killProfileStragglers(rec.profileDir);
    await removeDirWithRetries(rec.profileDir);
  }
  liveBrowserProcs.delete(rec);
}

/** Append to a rolling text buffer capped at `max` chars (startup stdio never grows unbounded). */
function appendCapped(buf, chunk, max = 16384) {
  const next = buf + chunk.toString('utf8');
  return next.length > max ? next.slice(next.length - max) : next;
}

// ----------------------------------------------------------------------------
// Raw protocol connections (CDP + WebDriver BiDi over the built-in WebSocket)
// ----------------------------------------------------------------------------

function resolveTimeout(value, fallback) {
  const v = typeof value === 'function' ? value() : value;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

class ProtocolConnection {
  /**
   * @param {string} wsUrl
   * @param {{ commandTimeoutMs?: number | (() => number), label?: string }} [opts]
   *   `commandTimeoutMs` is the default per-command timeout (a function is re-evaluated per command, e.g. to
   *   enforce an overall deadline).
   */
  constructor(wsUrl, { commandTimeoutMs = 30000, label = 'protocol' } = {}) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.closeListeners = new Set();
    this.closed = false;
    this.closeReason = '';
    this.commandTimeoutMs = commandTimeoutMs;
    this.label = label;
  }

  /** Open the WebSocket (rejects with `ws_connect_timeout` / `ws_connect_failed`). Resolves to `this`. */
  async connect(timeoutMs = 10000) {
    if (typeof globalThis.WebSocket !== 'function') {
      throw codedError('ws_connect_failed', 'ws_connect_failed: Node 22+ built-in WebSocket is required');
    }
    let ws;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch (err) {
      // A malformed URL (e.g. a half-written DevToolsActivePort) throws synchronously; keep the
      // documented error code so callers' retry/fallback logic still applies.
      throw codedError('ws_connect_failed', `ws_connect_failed: ${err?.message || err} ${this.wsUrl}`);
    }
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(codedError('ws_connect_timeout', `ws_connect_timeout: ${this.label} ${this.wsUrl}`));
      }, Math.max(250, timeoutMs));
      if (typeof timer.unref === 'function') timer.unref();
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(codedError('ws_connect_failed', `ws_connect_failed: ${ev?.message || this.label} ${this.wsUrl}`));
      }, { once: true });
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      this._dispatch(msg);
    });
    ws.addEventListener('close', () => this.markDead(`${this.label}_ws_closed`));
    return this;
  }

  /** True while commands can be sent. */
  isOpen() {
    return !this.closed && !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  /** Listen to every protocol event (`fn(rawMessage)`); returns an unsubscribe function. */
  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  /** Listen to one event method (`fn(params, rawMessage)`); returns an unsubscribe function. */
  on(method, fn) {
    return this.onEvent((msg) => { if (msg.method === method) fn(msg.params || {}, msg); });
  }

  /** Called once when the connection dies or is closed (`fn(reason)`); returns an unsubscribe function. */
  onClose(fn) {
    if (this.closed) {
      queueMicrotask(() => fn(this.closeReason));
      return () => {};
    }
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  /** Mark the connection unusable: every pending and future command rejects with `session_closed`. */
  markDead(reason = 'session_closed') {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    const err = sessionClosedError(reason);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
    for (const fn of this.closeListeners) { try { fn(reason); } catch {} }
    this.closeListeners.clear();
  }

  close(reason = `${this.label}_session_closed`) {
    this.markDead(reason);
    try { this.ws?.close(); } catch {}
  }

  /** Fire-and-forget a raw message (no reply tracking); used for best-effort shutdown commands. */
  sendNoReply(method, params = {}) {
    if (!this.isOpen()) return false;
    try {
      this.ws.send(JSON.stringify({ id: this.nextId++, method, params }));
      return true;
    } catch {
      return false;
    }
  }

  _send(payload, method, timeoutMs, timeoutCode) {
    return new Promise((resolve, reject) => {
      if (!this.isOpen()) {
        reject(sessionClosedError(this.closeReason || `${this.label}_session_closed`));
        return;
      }
      const id = this.nextId++;
      const ms = Math.max(250, resolveTimeout(timeoutMs, resolveTimeout(this.commandTimeoutMs, 30000)));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(codedError(timeoutCode, `${timeoutCode}: ${method} (${Math.round(ms)}ms)`));
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ id, ...payload }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _settle(msg, error) {
    const entry = this.pending.get(msg.id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(msg.id);
    if (error) entry.reject(error);
    else entry.resolve(msg.result ?? {});
    return true;
  }

  _emit(msg) {
    for (const fn of this.eventListeners) {
      try { fn(msg); } catch {}
    }
  }
}

/**
 * Chrome DevTools Protocol connection (flattened multi-session).
 * `send(method, params?, sessionId?, timeoutMs?)`; protocol errors reject with `code: 'cdp_error'` and `cdpError`.
 */
export class CdpConnection extends ProtocolConnection {
  constructor(wsUrl, opts = {}) {
    super(wsUrl, { label: 'cdp', ...opts });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = undefined) {
    const payload = sessionId ? { method, params, sessionId } : { method, params };
    return this._send(payload, method, timeoutMs, 'cdp_timeout');
  }

  _dispatch(msg) {
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      let error = null;
      if (msg.error) {
        error = codedError('cdp_error', msg.error.message || 'cdp_error');
        error.cdpError = msg.error;
      }
      this._settle(msg, error);
    } else if (msg.method) {
      this._emit(msg);
    }
  }
}

/**
 * WebDriver BiDi connection. `send(method, params?, timeoutMs?)`; protocol errors reject with
 * `code: 'bidi_error'`, message `<error>: <message>` and `bidiError`. `sessionId` is set once `session.new` succeeds.
 */
export class BidiConnection extends ProtocolConnection {
  constructor(wsUrl, opts = {}) {
    super(wsUrl, { label: 'bidi', ...opts });
    this.sessionId = null;
  }

  async send(method, params = {}, timeoutMs = undefined) {
    const result = await this._send({ method, params }, method, timeoutMs, 'bidi_timeout');
    if (method === 'session.new') this.sessionId = result?.sessionId || this.sessionId || 'active';
    else if (method === 'session.end') this.sessionId = null;
    return result;
  }

  _dispatch(msg) {
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      let error = null;
      if (msg.type === 'error') {
        error = codedError('bidi_error', `${msg.error}: ${msg.message}`);
        error.bidiError = msg.error;
      }
      this._settle(msg, error);
    } else if (msg.type === 'event') {
      this._emit(msg);
    }
  }
}

export async function connectCdp(wsUrl, { connectTimeoutMs = 10000, ...opts } = {}) {
  return await new CdpConnection(wsUrl, opts).connect(connectTimeoutMs);
}

export async function connectBidi(wsUrl, { connectTimeoutMs = 10000, ...opts } = {}) {
  return await new BidiConnection(wsUrl, opts).connect(connectTimeoutMs);
}

/** Convert a WebDriver BiDi `script.RemoteValue` into a plain value (`undefined`/`null` -> null). */
export function deserializeBidiValue(node) {
  if (!node || typeof node !== 'object') return node;
  if (node.type === 'undefined' || node.type === 'null') return null;
  if (node.type === 'number') return bidiNumber(node.value);
  if (node.type === 'string' || node.type === 'boolean') return node.value;
  if (node.type === 'array' && Array.isArray(node.value)) return node.value.map(deserializeBidiValue);
  if (node.type === 'object' && Array.isArray(node.value)) {
    const out = {};
    for (const [k, v] of node.value) out[String(typeof k === 'object' ? deserializeBidiValue(k) : k)] = deserializeBidiValue(v);
    return out;
  }
  return node.value;
}

/** BiDi encodes special numbers as strings. */
export function bidiNumber(v) {
  if (v === 'NaN') return NaN;
  if (v === 'Infinity') return Infinity;
  if (v === '-Infinity') return -Infinity;
  if (v === '-0') return -0;
  return v;
}

// ----------------------------------------------------------------------------
// Launch
// ----------------------------------------------------------------------------

/** A proxy nothing listens on: makes a browser unable to reach anything but loopback (offline trace replay). */
const BLACKHOLE_PROXY_HOST = '127.0.0.1';
const BLACKHOLE_PROXY_PORT = 9; // discard port: connections are refused immediately

const BASE_FIREFOX_PREFS = {
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'dom.security.https_only_mode': false,
  'network.captive-portal-service.enabled': false,
  'app.update.enabled': false,
  'toolkit.telemetry.enabled': false,
  'remote.active-protocols': 1,
};

/** `user.js` contents for a temporary Firefox profile (`prefs` override the defaults). */
export function firefoxUserJs({ prefs = {}, blockExternalNetwork = false } = {}) {
  const all = { ...BASE_FIREFOX_PREFS };
  if (blockExternalNetwork) {
    Object.assign(all, {
      'network.proxy.type': 1,
      'network.proxy.http': BLACKHOLE_PROXY_HOST,
      'network.proxy.http_port': BLACKHOLE_PROXY_PORT,
      'network.proxy.ssl': BLACKHOLE_PROXY_HOST,
      'network.proxy.ssl_port': BLACKHOLE_PROXY_PORT,
      'network.proxy.socks': BLACKHOLE_PROXY_HOST,
      'network.proxy.socks_port': BLACKHOLE_PROXY_PORT,
      'network.proxy.no_proxies_on': 'localhost, 127.0.0.1, [::1]',
      'network.proxy.allow_hijacking_localhost': false,
    });
  } else {
    all['network.proxy.allow_hijacking_localhost'] = true;
  }
  Object.assign(all, prefs || {});
  return Object.entries(all).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n';
}

function normalizeWindowSize(size) {
  if (!size) return null;
  const width = Math.round(Number(size.width));
  const height = Math.round(Number(size.height));
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * Pure argv builder used by `launchBrowser` (exported for tests / diagnostics).
 * @param {{ engine: 'chromium'|'firefox', profileDir: string, headless?: boolean, args?: string[],
 *   windowSize?: {width:number,height:number}|null, noSandbox?: boolean, blockExternalNetwork?: boolean,
 *   testBrowserChrome?: boolean, startUrl?: string }} opts
 */
export function buildBrowserLaunchArgs({
  engine,
  profileDir,
  headless = true,
  args = [],
  windowSize = null,
  noSandbox = false,
  blockExternalNetwork = false,
  testBrowserChrome = false,
  startUrl = 'about:blank',
}) {
  const extra = Array.isArray(args) ? args.map(String) : [];
  if (normalizeEngineName(engine) === 'firefox') {
    return [
      ...(headless ? ['--headless'] : []),
      // Firefox 138+: lets a test-only BiDi client evaluate in privileged (chrome) contexts
      ...(testBrowserChrome ? ['--remote-allow-system-access'] : []),
      '--no-remote',
      '--profile', profileDir,
      '--remote-debugging-port=0',
      ...extra,
      startUrl,
    ];
  }
  const size = normalizeWindowSize(windowSize);
  return [
    ...(headless ? ['--headless=new'] : []),
    ...(noSandbox ? ['--no-sandbox'] : []),
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    // Automation profiles are throwaway: never ask the system keychain (macOS) or keyring (Linux) for
    // a "Safe Storage" key, which pops up a dialog for the person.
    '--use-mock-keychain',
    '--password-store=basic',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    ...(size ? [`--window-size=${size.width},${size.height}`] : []),
    ...(blockExternalNetwork ? [`--proxy-server=http://${BLACKHOLE_PROXY_HOST}:${BLACKHOLE_PROXY_PORT}`] : []),
    ...extra,
    startUrl,
  ];
}

/**
 * Launch Chromium (CDP) or Firefox (WebDriver BiDi) and connect a raw protocol connection.
 *
 * @param {object} opts
 * @param {'chromium'|'chrome'|'firefox'|'gecko'} opts.engine
 * @param {string} [opts.executable]          explicit binary (default: `discoverBrowserBinaries(env)`)
 * @param {boolean} [opts.headless=true]      false launches a headed window (needs a display)
 * @param {string} [opts.profileDir]          persistent profile: used as-is and never deleted. Default: a fresh
 *                                            temporary profile, removed when the browser exits.
 * @param {boolean} [opts.disposableProfile]  with `profileDir`: the profile is throwaway, so a browser that ignores
 *                                            protocol close + SIGTERM may be SIGKILLed (temporary profiles always are).
 * @param {Record<string, any>} [opts.prefs]  Firefox prefs written to a temporary profile's `user.js`
 *                                            (persistent profiles are never modified)
 * @param {string[]} [opts.args]              extra command-line arguments (before the start URL)
 * @param {object} [opts.env]                 environment for the browser process (default `process.env`)
 * @param {boolean} [opts.testBrowserChrome]  Firefox: `--remote-allow-system-access` (privileged test access)
 * @param {{width:number,height:number}} [opts.windowSize]  Chromium `--window-size`
 * @param {boolean} [opts.noSandbox]          Chromium `--no-sandbox` (default: auto for root / containers)
 * @param {boolean} [opts.blockExternalNetwork]  route all non-loopback traffic to a dead proxy
 * @param {number} [opts.startupTimeoutMs=30000]
 * @param {number|(() => number)} [opts.commandTimeoutMs=30000]  default per-command timeout of the connection
 * @param {number} [opts.gracefulCloseMs]     how long `close()` waits after the protocol close command
 *                                            (default 1500, 5000 for persistent profiles)
 * @returns {Promise<BrowserProcess>} `{ engine, executable, child, pid, profileDir, temporaryProfile, wsUrl,
 *   connection, exited, isAlive(), output(), close() }` where `connection` is a `CdpConnection` (browser
 *   endpoint) or a `BidiConnection` (`/session` endpoint, no BiDi session created yet).
 */
export async function launchBrowser({
  engine,
  executable = '',
  headless = true,
  profileDir = '',
  disposableProfile = false,
  prefs = {},
  args = [],
  env = process.env,
  testBrowserChrome = false,
  windowSize = null,
  noSandbox = undefined,
  blockExternalNetwork = false,
  startupTimeoutMs = 30000,
  commandTimeoutMs = 30000,
  gracefulCloseMs = undefined,
} = {}) {
  const eng = normalizeEngineName(engine, '');
  if (eng !== 'firefox' && eng !== 'chromium') {
    throw codedError('unsupported_engine', `unsupported_engine: ${engine} (expected chromium or firefox)`);
  }
  const isFirefox = eng === 'firefox';
  let bin = String(executable || '').trim();
  if (bin) {
    if (!isExecutableFile(bin)) {
      const hit = bin.includes('/') || bin.includes('\\') ? null : firstExecutable(findOnPath([bin], env));
      if (!hit) throw codedError(`${eng}_binary_not_found`, `${eng}_binary_not_found: ${bin} is not an executable file`);
      bin = hit;
    }
  } else {
    const bins = discoverBrowserBinaries(env);
    bin = bins[eng];
    if (!bin) throw browserNotFoundError(eng, bins);
  }

  const deadline = Date.now() + (Number(startupTimeoutMs) > 0 ? Number(startupTimeoutMs) : 30000);
  const remaining = () => Math.max(1, deadline - Date.now());
  const temporaryProfile = !profileDir;
  const dir = temporaryProfile
    ? fs.mkdtempSync(path.join(os.tmpdir(), isFirefox ? 'sliverback-bidi-ff-' : 'sliverback-cdp-chrome-'))
    : path.resolve(profileDir);
  if (!temporaryProfile) fs.mkdirSync(dir, { recursive: true });
  if (isFirefox && temporaryProfile) {
    fs.writeFileSync(path.join(dir, 'user.js'), firefoxUserJs({ prefs, blockExternalNetwork }), 'utf8');
  }
  const sandboxOff = !isFirefox && (noSandbox ?? chromiumNeedsNoSandbox(env));
  // Chromium drops `.com.google.Chrome.*` singleton-socket dirs into $TMPDIR and leaves them behind if it is not
  // shut down cleanly. On Linux, point its TMPDIR at a temporary profile so removing the profile removes those too
  // (guarded so `<profile>/.com.google.Chrome.XXXXXX/SingletonSocket` stays under the 108-byte unix socket limit).
  const containChromeTmp = !isFirefox && temporaryProfile && process.platform === 'linux' && dir.length + 1 + 26 + 16 <= 100;
  const argv = buildBrowserLaunchArgs({
    engine: eng,
    profileDir: dir,
    headless,
    args,
    windowSize,
    noSandbox: sandboxOff,
    blockExternalNetwork,
    testBrowserChrome,
  });
  const child = spawn(bin, argv, {
    stdio: ['ignore', isFirefox ? 'pipe' : 'ignore', 'pipe'],
    env: containChromeTmp ? { ...env, TMPDIR: dir } : env,
  });
  const rec = trackBrowserProcess({
    child,
    profileDir: dir,
    temporaryProfile,
    forceKill: temporaryProfile || !!disposableProfile,
  });

  let output = '';
  const onOutput = (chunk) => { output = appendCapped(output, chunk); };
  child.stdout?.on('data', onOutput);
  child.stderr?.on('data', onOutput);
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', () => resolve({ code: null, signal: null }));
  });
  let closing = false;
  let connection = null;
  // A crashed browser: fail fast and reclaim its temp profile even if nobody calls close()
  child.once('exit', () => {
    connection?.markDead(isFirefox ? 'firefox_exited' : 'chrome_exited');
    if (!closing) {
      closing = true;
      terminateBrowserProcess(rec).catch(() => {});
    }
  });

  const graceMs = Number(gracefulCloseMs) > 0 ? Number(gracefulCloseMs) : (temporaryProfile ? 1500 : 5000);
  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      // Ask the browser to quit over the protocol first (lets it flush the profile), then fail every pending command
      let askedToQuit = false;
      if (connection?.isOpen() && childRunning(child)) {
        if (!isFirefox) askedToQuit = connection.sendNoReply('Browser.close');
        else if (connection.sessionId) askedToQuit = connection.sendNoReply('browser.close');
      }
      connection?.markDead(isFirefox ? 'firefox_bidi_session_closed' : 'chrome_session_closed');
      await terminateBrowserProcess(rec, {
        graceful: askedToQuit ? () => {} : null,
        gracefulMs: graceMs,
        termMs: temporaryProfile ? 1500 : 3000,
      });
      try { connection?.ws?.close(); } catch {}
    })();
    return closePromise;
  };

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const startCode = isFirefox ? 'firefox_bidi_start_timeout' : 'chrome_start_timeout';
      const timer = setTimeout(
        () => reject(codedError(startCode, `${startCode}: ${output.slice(-260)}`)),
        // The caller's startup budget is the limit: cold starts (first run, fresh font/profile
        // caches, small CI machines) routinely take longer than a warm launch.
        remaining()
      );
      const re = isFirefox ? /WebDriver BiDi listening on (ws:\/\/[^\s]+)/i : /DevTools listening on (ws:\/\/[^\s]+)/;
      const check = () => {
        const m = output.match(re);
        if (!m) return;
        clearTimeout(timer);
        resolve(isFirefox ? `${m[1].replace(/\/$/, '')}/session` : m[1]);
      };
      child.stdout?.on('data', check);
      child.stderr?.on('data', check);
      child.once('error', (err) => {
        clearTimeout(timer);
        const code = isFirefox ? 'firefox_launch_failed' : 'chrome_launch_failed';
        reject(codedError(code, `${code}: ${err?.message || err} (${bin}); ${BROWSER_INSTALL_HINT[eng]}`));
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        const sandboxHint = !isFirefox && /sandbox/i.test(output) && !sandboxOff
          ? ' [Chromium sandbox failed to start; set SLIVERBACK_NO_SANDBOX=1 to launch with --no-sandbox]'
          : '';
        const errCode = isFirefox ? 'firefox_exited_early' : 'chrome_exited_early';
        reject(codedError(errCode, `${isFirefox ? 'firefox' : 'chrome'}_exit_${code}: ${output.slice(-260)}${sandboxHint}`));
      });
    });

    connection = isFirefox
      ? new BidiConnection(wsUrl, { commandTimeoutMs, label: 'firefox_bidi' })
      : new CdpConnection(wsUrl, { commandTimeoutMs, label: 'chrome' });
    if (!childRunning(child)) throw sessionClosedError(isFirefox ? 'firefox_exited' : 'chrome_exited');
    await connection.connect(remaining());
    // Startup output has been parsed; keep draining the pipes (so the browser never blocks on a full pipe) but
    // never let them keep this process alive.
    for (const stream of [child.stdout, child.stderr]) { try { stream?.unref?.(); } catch {} }

    return {
      engine: eng,
      executable: bin,
      child,
      pid: child.pid,
      profileDir: dir,
      temporaryProfile,
      wsUrl,
      connection,
      exited,
      isAlive: () => childRunning(child) && connection.isOpen(),
      output: () => output,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

// ----------------------------------------------------------------------------
// Page sessions: one tab, ready to navigate / evaluate, hardened lifecycle
// ----------------------------------------------------------------------------

function sessionTimeouts({ timeoutMs, commandTimeoutMs, navigationTimeoutMs }) {
  // The startup budget is honoured as given (a 1ms budget really times out); commands default to <= 30s.
  const startupTimeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 25000;
  const startupDeadline = Date.now() + startupTimeoutMs;
  return {
    startupTimeoutMs,
    remainingStartupMs: () => Math.max(1, startupDeadline - Date.now()),
    commandTimeoutMs: commandTimeoutMs ?? Math.max(5000, Math.min(startupTimeoutMs, 30000)),
    navTimeoutMs: Math.max(1000, Number(navigationTimeoutMs) || DEFAULT_NAVIGATION_TIMEOUT_MS),
  };
}

function createErrorCollector(maxLen = 240) {
  const consoleErrors = [];
  const pageErrors = [];
  return {
    console: (text) => { const t = String(text || '').trim().slice(0, maxLen); if (t) consoleErrors.push(t); },
    page: (text) => { const t = String(text || '').trim().slice(0, maxLen); if (t) pageErrors.push(t); },
    get: ({ drain = false } = {}) => {
      const out = { consoleErrors: [...consoleErrors], pageErrors: [...pageErrors] };
      if (drain) {
        consoleErrors.length = 0;
        pageErrors.length = 0;
      }
      return out;
    },
  };
}

/**
 * Launch Chromium and open one page target over CDP.
 *
 * Options: everything `launchBrowser` accepts (except `engine`), plus
 *   `timeoutMs` (startup budget, default 25000), `viewport` ({width,height}; sets window size + device metrics),
 *   `preScript` (source evaluated before every document), `navigationTimeoutMs` (default 20000),
 *   `autoAcceptDialogs` (default true: alert/confirm/prompt/beforeunload never block the page),
 *   `commandTimeoutMs` (number or function; default min(timeoutMs, 30000)).
 *
 * The session: `{ engine: 'chromium', browser, cdp, targetId, sessionId, send(method, params?, timeoutMs?)
 * (page-scoped), evaluate(expression), navigate(url, { settleMs?, timeoutMs? }), captureScreenshot({ fullPage? }),
 * getEngineErrors({ drain? }), getDialogs(), isClosed(), close() }`.
 */
export async function openChromiumSession({
  viewport = null,
  timeoutMs = 25000,
  preScript = '',
  navigationTimeoutMs = DEFAULT_NAVIGATION_TIMEOUT_MS,
  autoAcceptDialogs = true,
  commandTimeoutMs = undefined,
  ...launchOpts
} = {}) {
  const t = sessionTimeouts({ timeoutMs, commandTimeoutMs, navigationTimeoutMs });
  const browser = await launchBrowser({
    ...launchOpts,
    engine: 'chromium',
    windowSize: launchOpts.windowSize || viewport,
    startupTimeoutMs: t.remainingStartupMs(),
    commandTimeoutMs: t.commandTimeoutMs,
  });
  const cdp = browser.connection;
  const errors = createErrorCollector();
  const dialogs = [];
  const loadedLoaders = new Set(); // loaderIds whose `load` lifecycle event has fired
  const loaderWaiters = new Map(); // loaderId -> Set<() => void>
  let sessionId;

  const wakeLoadWaiters = () => {
    for (const set of loaderWaiters.values()) for (const fn of set) fn();
    loaderWaiters.clear();
  };
  cdp.onClose(wakeLoadWaiters);

  const send = (method, params = {}, callTimeout = undefined) => cdp.send(method, params, sessionId, callTimeout);

  cdp.onEvent((d) => {
    if (sessionId && d.sessionId && d.sessionId !== sessionId) return;
    const p = d.params || {};
    if (d.method === 'Runtime.exceptionThrown') {
      errors.page(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'uncaught_exception');
    } else if (d.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
      errors.console((p.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
    } else if (d.method === 'Page.javascriptDialogOpening') {
      dialogs.push({ type: String(p.type || ''), message: String(p.message || '').slice(0, 200) });
      if (autoAcceptDialogs) {
        send('Page.handleJavaScriptDialog', {
          accept: true,
          ...(p.type === 'prompt' ? { promptText: String(p.defaultPrompt || '') } : {}),
        }).catch(() => {});
      }
    } else if (d.method === 'Page.lifecycleEvent' && p.name === 'load') {
      const lid = p.loaderId;
      if (lid) {
        loadedLoaders.add(lid);
        if (loadedLoaders.size > 500) loadedLoaders.delete(loadedLoaders.values().next().value);
        const set = loaderWaiters.get(lid);
        if (set) {
          for (const fn of set) fn();
          loaderWaiters.delete(lid);
        }
      }
    } else if (d.method === 'Inspector.targetCrashed') {
      cdp.markDead('chrome_target_crashed');
    }
  });

  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' }, undefined, t.remainingStartupMs());
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }, undefined, t.remainingStartupMs()));
    await send('Page.enable', {}, t.remainingStartupMs());
    try { await send('Page.setLifecycleEventsEnabled', { enabled: true }, t.remainingStartupMs()); } catch {}
    try { await send('Inspector.enable', {}, t.remainingStartupMs()); } catch {}
    await send('Runtime.enable', {}, t.remainingStartupMs());
    const size = normalizeWindowSize(viewport);
    if (size) {
      await send('Emulation.setDeviceMetricsOverride', {
        width: size.width,
        height: size.height,
        deviceScaleFactor: 1,
        mobile: false,
      }, t.remainingStartupMs());
    }
    if (preScript) {
      await send('Page.addScriptToEvaluateOnNewDocument', { source: String(preScript) }, t.remainingStartupMs());
    }

    /** `Runtime.evaluate` (classic script, promises awaited, value returned by JSON-compatible copy). */
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression: String(expression), awaitPromise: true, returnByValue: true });
      if (r?.exceptionDetails) {
        const ex = r.exceptionDetails;
        throw codedError('eval_exception', `chrome_eval_exception: ${ex.exception?.description || ex.exception?.value || ex.text || 'unknown'}`);
      }
      return r?.result?.value;
    };

    /**
     * Navigate and wait for `load` (falls back to "interactive" after `timeoutMs` for slow subresources).
     * Rejects with `navigation_failed` (network error / chrome-error page) or `navigation_timeout`.
     */
    const navigate = async (url, { settleMs = 100, timeoutMs: navMs = t.navTimeoutMs } = {}) => {
      const nav = await send('Page.navigate', { url }, navMs);
      if (nav?.errorText) {
        throw codedError('navigation_failed', `navigation_failed: ${nav.errorText} ${url}`);
      }
      const loaderId = nav?.loaderId; // absent for same-document (fragment) navigations
      if (loaderId && !loadedLoaders.has(loaderId)) {
        const loaded = await new Promise((resolve) => {
          const set = loaderWaiters.get(loaderId) || new Set();
          loaderWaiters.set(loaderId, set);
          const done = () => { clearTimeout(timer); resolve(true); };
          const timer = setTimeout(() => { set.delete(done); resolve(false); }, navMs);
          if (typeof timer.unref === 'function') timer.unref();
          set.add(done);
        });
        if (!loaded && cdp.isOpen()) {
          let rs = '';
          try { rs = await evaluate('document.readyState'); } catch {}
          if (rs !== 'interactive' && rs !== 'complete') {
            throw codedError('navigation_timeout', `navigation_timeout: ${url}`);
          }
        }
      }
      if (!cdp.isOpen()) throw sessionClosedError(cdp.closeReason || 'chrome_session_closed');
      let href = '';
      try { href = String(await evaluate('location.href')); } catch (err) {
        if (err?.code === 'session_closed') throw err;
      }
      if (href.startsWith('chrome-error://')) {
        throw codedError('navigation_failed', `navigation_failed: chrome_error_page ${url}`);
      }
      if (settleMs > 0) await sleep(settleMs);
    };

    /** Base64 PNG of the viewport (or the full page). */
    const captureScreenshot = async ({ fullPage = false } = {}) => {
      const params = fullPage ? { format: 'png', captureBeyondViewport: true } : { format: 'png' };
      const shot = await send('Page.captureScreenshot', params);
      return shot?.data || '';
    };

    return {
      engine: 'chromium',
      browser,
      cdp,
      targetId,
      sessionId,
      send,
      evaluate,
      navigate,
      captureScreenshot,
      getEngineErrors: errors.get,
      getDialogs: () => [...dialogs],
      isClosed: () => !browser.isAlive(),
      close: browser.close,
    };
  } catch (err) {
    await browser.close();
    throw err;
  }
}

/**
 * Launch Firefox, create a WebDriver BiDi session and pick its first tab.
 *
 * Options: everything `launchBrowser` accepts (except `engine`), plus
 *   `timeoutMs` (startup budget, default 25000), `viewport` ({width,height} via `browsingContext.setViewport`),
 *   `preScript` (source run before every document via `script.addPreloadScript`), `navigationTimeoutMs`,
 *   `autoAcceptDialogs` (default true; when false the session is created with `capabilities` as given and prompts
 *   follow Firefox's default handling), `collectErrors` (default true: subscribe to `log.entryAdded`),
 *   `capabilities` (extra `session.new` capabilities), `commandTimeoutMs` (number or function).
 *
 * The session: `{ engine: 'firefox', browser, bidi, context, send(method, params?, timeoutMs?), subscribe(events),
 * evaluate(expression, { target?, awaitPromise?, json? }), navigate(url, { settleMs?, timeoutMs?, context? }),
 * captureScreenshot({ fullPage? }), getEngineErrors({ drain? }), getDialogs(), isClosed(), close() }`.
 */
export async function openFirefoxSession({
  viewport = null,
  timeoutMs = 25000,
  preScript = '',
  navigationTimeoutMs = DEFAULT_NAVIGATION_TIMEOUT_MS,
  autoAcceptDialogs = true,
  collectErrors = true,
  capabilities = undefined,
  commandTimeoutMs = undefined,
  ...launchOpts
} = {}) {
  const t = sessionTimeouts({ timeoutMs, commandTimeoutMs, navigationTimeoutMs });
  const browser = await launchBrowser({
    ...launchOpts,
    engine: 'firefox',
    startupTimeoutMs: t.remainingStartupMs(),
    commandTimeoutMs: t.commandTimeoutMs,
  });
  const bidi = browser.connection;
  const errors = createErrorCollector();
  const dialogs = [];
  let context = '';
  const send = (method, params = {}, callTimeout = undefined) => bidi.send(method, params, callTimeout);

  bidi.onEvent((d) => {
    const p = d.params || {};
    if (d.method === 'log.entryAdded') {
      if (p.level !== 'error') return;
      if (p.type === 'javascript') errors.page(p.text);
      else if (p.type === 'console') errors.console(p.text);
    } else if (d.method === 'browsingContext.userPromptOpened') {
      dialogs.push({ type: String(p.type || ''), message: String(p.message || '').slice(0, 200) });
      if (autoAcceptDialogs) {
        send('browsingContext.handleUserPrompt', {
          context: p.context || context,
          accept: true,
          ...(p.type === 'prompt' ? { userText: String(p.defaultValue || '') } : {}),
        }).catch(() => {});
      }
    }
  });

  /** Subscribe to events one by one so partial support never drops the other subscriptions. */
  const subscribe = async (events, { contexts = context ? [context] : undefined, timeoutMs: subMs } = {}) => {
    const ok = [];
    for (const evName of events) {
      try {
        await send('session.subscribe', { events: [evName], ...(contexts ? { contexts } : {}) }, subMs);
        ok.push(evName);
      } catch (err) {
        if (err?.code === 'session_closed') throw err;
      }
    }
    return ok;
  };

  try {
    const caps = autoAcceptDialogs
      ? { ...(capabilities || {}), alwaysMatch: { ...(capabilities?.alwaysMatch || {}), unhandledPromptBehavior: { default: 'ignore' } } }
      : (capabilities || {});
    await send('session.new', { capabilities: caps }, t.remainingStartupMs());
    const tree = await send('browsingContext.getTree', {}, t.remainingStartupMs());
    context = tree?.contexts?.[0]?.context;
    if (!context) {
      const created = await send('browsingContext.create', { type: 'tab' }, t.remainingStartupMs());
      context = created.context;
    }
    const events = [
      ...(collectErrors ? ['log.entryAdded'] : []),
      ...(autoAcceptDialogs ? ['browsingContext.userPromptOpened'] : []),
    ];
    if (events.length) await subscribe(events, { timeoutMs: t.remainingStartupMs() });
    const size = normalizeWindowSize(viewport);
    if (size) {
      try { await send('browsingContext.setViewport', { context, viewport: size }, t.remainingStartupMs()); } catch {}
    }
    if (preScript) {
      try {
        await send('script.addPreloadScript', {
          functionDeclaration: `() => { ${preScript} }`,
          contexts: [context],
        }, t.remainingStartupMs());
      } catch {}
    }

    /**
     * Evaluate with Chromium `Runtime.evaluate` semantics: `expression` is a classic script and the value of its
     * last expression statement is returned (promises awaited when `awaitPromise`). With `json` (default) objects
     * are materialised with `JSON.stringify` in-page; with `json: false` the BiDi RemoteValue is deserialized
     * (`deserializeBidiValue`). `target` defaults to `{ context }` (pass `{ context, sandbox }` for a sandbox).
     */
    const evaluate = async (expression, { target = { context }, awaitPromise = true, json = true } = {}) => {
      const r = await send('script.evaluate', {
        expression: String(expression),
        target,
        awaitPromise,
        resultOwnership: json ? 'root' : 'none',
      });
      if (r.type === 'exception') {
        throw codedError('eval_exception', `gecko_eval_exception: ${r.exceptionDetails?.text || r.exceptionDetails?.exception?.value || 'unknown'}`);
      }
      const rv = r.result;
      if (!json) return deserializeBidiValue(rv);
      if (!rv || rv.type === 'undefined') return undefined;
      if (rv.type === 'null') return null;
      if (rv.type === 'number') return bidiNumber(rv.value);
      if (rv.type === 'string' || rv.type === 'boolean') return rv.value;
      if (rv.handle) {
        try {
          const j = await send('script.callFunction', {
            functionDeclaration: 'function (v) { try { return JSON.stringify(v); } catch (e) { return null; } }',
            arguments: [{ handle: rv.handle }],
            awaitPromise: false,
            target,
            resultOwnership: 'none',
          });
          const jv = j?.result;
          if (jv?.type === 'string') return JSON.parse(jv.value);
          if (jv?.type === 'undefined') return undefined;
        } catch (err) {
          if (err?.code === 'session_closed') throw err;
        } finally {
          send('script.disown', { handles: [rv.handle], target }).catch(() => {});
        }
      }
      return deserializeBidiValue(rv);
    };

    /**
     * `browsingContext.navigate` with `wait: 'complete'` (falls back to "interactive" on timeout).
     * Rejects with `navigation_failed` or `navigation_timeout`.
     */
    const navigate = async (url, { settleMs = 150, timeoutMs: navMs = t.navTimeoutMs, context: navContext = context } = {}) => {
      try {
        await send('browsingContext.navigate', { context: navContext, url, wait: 'complete' }, navMs);
      } catch (err) {
        if (err?.code === 'session_closed') throw err;
        if (err?.code === 'bidi_timeout') {
          let rs = '';
          try { rs = await evaluate('document.readyState', { target: { context: navContext } }); } catch {}
          if (rs === 'interactive' || rs === 'complete') {
            if (settleMs > 0) await sleep(settleMs);
            return;
          }
          throw codedError('navigation_timeout', `navigation_timeout: ${url}`);
        }
        throw codedError('navigation_failed', `navigation_failed: ${String(err?.message || err).slice(0, 300)} ${url}`);
      }
      if (settleMs > 0) await sleep(settleMs);
    };

    /** Base64 PNG of the viewport (or the full document). */
    const captureScreenshot = async ({ fullPage = false } = {}) => {
      if (fullPage) {
        try {
          const shot = await send('browsingContext.captureScreenshot', { context, origin: 'document' });
          if (shot?.data) return shot.data;
        } catch {}
      }
      const shot = await send('browsingContext.captureScreenshot', { context });
      return shot?.data || '';
    };

    return {
      engine: 'firefox',
      browser,
      bidi,
      context,
      send,
      subscribe,
      evaluate,
      navigate,
      captureScreenshot,
      getEngineErrors: errors.get,
      getDialogs: () => [...dialogs],
      isClosed: () => !browser.isAlive(),
      close: browser.close,
    };
  } catch (err) {
    await browser.close();
    throw err;
  }
}

/** `openChromiumSession(opts)`, run `fn(session)`, and always close the browser (even if `fn` throws). */
export async function withChromiumSession(fn, opts = {}) {
  const session = await openChromiumSession(opts);
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

/** `openFirefoxSession(opts)`, run `fn(session)`, and always close the browser (even if `fn` throws). */
export async function withFirefoxSession(fn, opts = {}) {
  const session = await openFirefoxSession(opts);
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

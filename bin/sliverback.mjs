#!/usr/bin/env node
/**
 * Sliverback CLI — Treat any live website as a Git remote.
 *
 * Designed to be equally ergonomic for humans and coding agents (Claude Code, Codex,
 * Antigravity, Cursor, Aider) via zero-arg workspace auto-detection, background daemon
 * management (`start -d` / `stop`), and structured `--json` output.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import packageJson from '../package.json' with { type: 'json' };
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import {
  ensurePrivateDirectory,
  getSliverbackHome,
  parseSliverbackUrl,
  resolveSliverbackAuthToken,
} from '../src/sliverback_store.mjs';
import { daemonUrlFromInfo, readDaemonInfo, resolveDaemonUrl, sliverbackOwnerHeaders } from '../src/daemon_client.mjs';
import {
  detectInstalledAgents,
  launchAgentHandoff,
  runSliverbackDoctor,
} from '../src/agent_handoff.mjs';
import {
  recordSiteTrace,
  replaySiteTrace,
  runHeadlessAgentSession,
  runVisualDiffCheck,
} from '../src/browser_driver.mjs';
import { openManagedBrowser } from '../src/managed_session.mjs';
import { attachToRunningChrome, discoverRunningChromeEndpoints } from '../src/chrome_attach.mjs';
import { createScopedMitmProxy, ensureLocalCa, getCaTrustInstructions } from '../src/scoped_mitm_proxy.mjs';
import { startWorkspaceWatch } from '../src/workspace_watcher.mjs';
import {
  exportSliverbackPatch,
  importSliverbackPatch,
  importSliverbackPatchFromUrl,
  isRemotePatchUrl,
} from '../src/patch_share.mjs';
import { runSliverbackSetup } from '../src/setup_onboarding.mjs';
import { configureBrain, getBrainStatus, testBrainConnection } from '../src/brain_config.mjs';
import { installExtensions, resolveExtensionPaths } from '../src/extensions_installer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(PKG_ROOT, 'bin');

/**
 * Walk up from `startDir` to detect if we're inside a cloned `sliverback://` workspace.
 * Reads `.sliverback/origin.json` or falls back to `.git/config` `url = sliverback://...`.
 */
export function detectWorkspaceContext(startDir = process.cwd()) {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 12; depth++) {
    const originFile = path.join(dir, '.sliverback', 'origin.json');
    if (fs.existsSync(originFile)) {
      try {
        const meta = JSON.parse(fs.readFileSync(originFile, 'utf8'));
        const url = String(meta.url || '').trim();
        const siteKey = String(meta.siteKey || '').trim() || (url ? parseSliverbackUrl(url).siteKey : '');
        if (siteKey || url) {
          return {
            root: dir,
            siteKey,
            url,
            cloneUrl: url ? `sliverback://${url.replace('://', '/')}` : '',
          };
        }
      } catch {}
    }
    const gitConfig = path.join(dir, '.git', 'config');
    if (fs.existsSync(gitConfig)) {
      try {
        const raw = fs.readFileSync(gitConfig, 'utf8');
        const m = raw.match(/^\s*url\s*=\s*(sliverback:\/\/\S+)/m);
        if (m) {
          const parsed = parseSliverbackUrl(m[1]);
          return {
            root: dir,
            siteKey: parsed.siteKey,
            url: parsed.targetUrl,
            cloneUrl: m[1],
          };
        }
      } catch {}
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveDaemonBase() {
  return resolveDaemonUrl();
}

export function readPackageVersion() {
  // A JSON import (not a runtime file read) so bundlers such as esbuild/Node SEA keep the version.
  return packageJson.version || '0.0.0';
}

/** A CLI error with a user-facing message, exit code and optional fix hint (no stack trace). */
class CliError extends Error {
  constructor(message, { exitCode = 1, hint = '' } = {}) {
    super(message);
    this.exitCode = exitCode;
    this.hint = hint;
  }
}

/** Supports `--flag value` and `--flag=value`. */
function getFlag(args, name, fallback = '') {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === name) return i + 1 < args.length ? args[i + 1] : fallback;
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return fallback;
}

function hasFlag(args, ...names) {
  return names.some((n) => args.includes(n));
}

function parseIntFlag(args, name, fallback) {
  const raw = getFlag(args, name, '');
  if (raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new CliError(`${name} expects a non-negative integer, got ${JSON.stringify(raw)}`, { exitCode: 2 });
  return n;
}

/**
 * Machine-readable output when asked (`--json`) or when stdout is not a terminal (coding
 * agents, pipes, scripts); concise human summaries in an interactive terminal.
 */
function wantsJson(args) {
  if (hasFlag(args, '--json')) return true;
  if (hasFlag(args, '--human') || process.env.SLIVERBACK_HUMAN === '1') return false;
  return !process.stdout.isTTY;
}

const DAEMON_ERROR_HINTS = {
  daemon_unreachable: 'Start the daemon with: sliverback start -d',
  unauthorized: 'The daemon rejected the auth token. Restart it so both sides share ~/.sliverback/daemon.token: sliverback stop && sliverback start -d',
  site_not_found: 'Clone or mount the site first: sliverback clone <url>',
  invalid_site_key: 'Run this inside a cloned workspace, or pass the siteKey shown by: sliverback status',
  previous_publication_unavailable: 'There is no earlier publication to restore. Use: git revert HEAD && git push origin main',
  site_update_in_progress: 'Another push or capture is running for this site. Retry in a moment.',
};

function hintForError(data) {
  return DAEMON_ERROR_HINTS[data?.error] || data?.hint || '';
}

/** Print a daemon/library result: raw JSON for machines, a short summary for humans. */
function emitResult(res, { json, summary }) {
  const data = res?.data ?? res;
  if (json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (data?.ok === false || res?.ok === false) {
    console.error(`Error: ${data?.error || 'failed'}${data?.detail ? ` — ${data.detail}` : ''}`);
    for (const w of healWarnings(data)) console.error(`  ${w}`);
    const hint = hintForError(data);
    if (hint) console.error(`  hint: ${brandCommands(hint)}`);
    if (res?.requestId && res?.reachable) console.error(`  request id: ${res.requestId} (search daemon.log for it)`);
    return;
  }
  const lines = typeof summary === 'function' ? summary(data) : null;
  if (lines === null || lines === undefined) console.log(JSON.stringify(data, null, 2));
  else for (const line of [].concat(lines)) if (line !== null && line !== undefined && line !== false) console.log(line);
}

/** Drop multi-hundred-KB base64 blobs from printed results unless explicitly requested. */
function stripBase64(value, keep = false) {
  if (keep || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => stripBase64(v));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/base64$/i.test(k) && typeof v === 'string' && v.length > 256) continue;
    out[k] = stripBase64(v);
  }
  return out;
}

function errorCountLine(d) {
  const ce = (d.consoleErrors || []).length;
  const pe = (d.pageErrors || []).length;
  return `  console errors: ${ce}, page errors: ${pe}`;
}

function formatLogEntry(e) {
  return `[${e.timestamp}] [${e.kind}] ${e.message}${e.hint ? `\n  hint: ${e.hint}` : ''}`;
}

function rollbackSummary(d) {
  return [
    d.restored === 'upstream' || d.publication_id === 'upstream'
      ? 'Rolled back: the browser now shows the untouched upstream site.'
      : `Rolled back to publication ${d.publication_id} (rev ${d.rev}).`,
    Number.isInteger(d.remaining_rollbacks) ? `  ${d.remaining_rollbacks} earlier publication(s) remain available.` : null,
    '  Note: your Git history is unchanged; `git revert` + push to record the rollback in Git.',
  ];
}

/** What a heal did not do as asked: a page not mapped whole, and files SourceMedic could not map. */
function healWarnings(heal) {
  if (!heal) return [];
  const out = [];
  if (heal.wholePage === false && heal.fallbackReason) {
    out.push(`SourceMedic mapped the scripts one request each, without whole-page context (${heal.fallbackReason}): ${heal.fallbackDetail || ''}`.trim());
  }
  for (const w of [...(heal.warnings || []), ...(heal.errors || [])]) {
    if (w && typeof w === 'object' && w.file) out.push(`${w.file} not healed: ${w.error || 'unknown error'}`);
  }
  return out;
}

function captureSummary(d) {
  const lines = [`Captured ${d.url} (rev ${d.rev}, ${(d.files || []).length} files via ${d.captureMethod || 'http'})`, `  siteKey: ${d.siteKey}`];
  if (d.dynamicChunksCount) lines.push(`  dynamic chunks: ${d.dynamicChunksCount}`);
  if (d.heal) lines.push(`  SourceMedic: ${d.heal.ok ? `healed ${(d.heal.healedFiles || []).length} files` : `heal failed (${d.heal.error || 'unknown'})`}`);
  for (const w of [...(d.warnings || []), ...healWarnings(d.heal)]) lines.push(`  warning: ${w}`);
  return lines;
}

/** Friendly default clone directory: `example.com`, `127.0.0.1-8080`, `app.example.com-dash`. */
export function defaultCloneDir(targetUrl) {
  try {
    const u = new URL(targetUrl);
    const host = u.port ? `${u.hostname}-${u.port}` : u.hostname;
    const slug = u.pathname.replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40);
    return (slug ? `${host}-${slug}` : host).replace(/[^A-Za-z0-9._-]+/g, '-');
  } catch {
    return 'site';
  }
}

function positionalArgs(args, extraValueFlags = []) {
  const valueFlags = new Set([...extraValueFlags,
    '--port', '--host', '--sourcemedic-url', '--sourcemedic-api-key', '--engine',
    '--profile', '--ws-url', '--user-data-dir', '--out', '--out-dir', '--workspace',
    '--width', '--height', '--steps-json', '--agent', '--task', '--dir', '--site',
    '--daemon', '--allow', '--ca-dir', '--mode', '--cluster-mode', '--change',
    '--url-filter', '--limit', '--range', '--include-hosts', '--skill-dir', '-m', '--message',
    '--browser', '--extension-id', '--manifest-dir', '--provider', '--url', '--model',
    '--model-url', '--smeagol-checkpoint', '--athelas-checkpoint', '--api-key-env',
  ]);
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      if (valueFlags.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

async function reqJson(pathname, { method = 'GET', body = null, daemonUrl = resolveDaemonBase() } = {}) {
  const token = resolveSliverbackAuthToken();
  const requestId = `sb_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Request-Id': requestId,
    ...sliverbackOwnerHeaders(),
  };
  if (token) {
    headers['X-Sliverback-Token'] = token;
    headers['Authorization'] = `Bearer ${token}`;
  }
  try {
    const resp = await fetch(`${daemonUrl}${pathname}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    const text = await resp.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { ok: resp.ok, status: resp.status, reachable: true, requestId: resp.headers.get('x-request-id') || requestId, data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      reachable: false,
      requestId,
      data: { ok: false, error: 'daemon_unreachable', detail: String(err?.cause?.message || err?.message || err) },
    };
  }
}

async function startBackgroundDaemon({ port, host = '127.0.0.1', sourcemedicUrl = '', sourcemedicApiKey = '' } = {}) {
  const home = getSliverbackHome();
  ensurePrivateDirectory(home);
  const logPath = path.join(home, 'daemon.log');
  const logFd = fs.openSync(logPath, 'a', 0o600);
  const daemonScript = activePlugin?.daemonScript || path.join(PKG_ROOT, 'src', 'sliverback_daemon.mjs');
  const env = {
    ...process.env,
    SLIVERBACK_HOME: home,
    ...(port !== undefined ? { SLIVERBACK_PORT: String(port) } : {}),
    ...(sourcemedicUrl ? { SOURCEMEDIC_URL: sourcemedicUrl } : {}),
    ...(sourcemedicApiKey ? { SOURCEMEDIC_API_KEY: sourcemedicApiKey } : {}),
  };
  const logStart = fs.fstatSync(logFd).size;
  const child = spawn(process.execPath, [daemonScript], {
    env,
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  let exited = null;
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  child.unref();
  fs.closeSync(logFd);

  const logTail = () => {
    try {
      const fd = fs.openSync(logPath, 'r');
      const size = fs.fstatSync(fd).size;
      const len = Math.min(4000, Math.max(0, size - logStart));
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      return buf.toString('utf8').trim();
    } catch {
      return '';
    }
  };

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (exited) {
      const tail = logTail();
      const inUse = /EADDRINUSE/.test(tail);
      throw new CliError(
        inUse
          ? `Port ${port ?? DEFAULT_PORT} is already in use, so the daemon could not start.`
          : `The background daemon exited during startup (code ${exited.code ?? exited.signal}).${tail ? `\n${tail}` : ''}`,
        { hint: inUse ? 'Another daemon may already be running (sliverback status), or pick another port: sliverback start -d --port 47822' : `See ${logPath}` },
      );
    }
    try {
      const info = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
      if (info?.pid === child.pid && info?.port) {
        const base = `http://${info.host || host}:${info.port}`;
        const st = await reqJson('/v1/status', { daemonUrl: base });
        if (st.ok) {
          return {
            ok: true,
            pid: child.pid,
            port: info.port,
            host: info.host || host,
            daemonUrl: base,
            logPath,
            tokenPath: path.join(home, 'daemon.token'),
          };
        }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new CliError('The background daemon did not become ready within 10s.', { hint: `See ${logPath}` });
}

const DEFAULT_PORT = 47821;

async function ensureDaemonRunning({ autoStart = true, sourcemedicUrl = '', sourcemedicApiKey = '' } = {}) {
  const base = resolveDaemonBase();
  const check = await reqJson('/v1/status', { daemonUrl: base });
  if (check.ok && check.data?.service === 'sliverback-daemon') return { daemonUrl: base, started: false, status: check.data };
  if (check.reachable) {
    throw new CliError(`Something other than the Sliverback daemon is answering at ${base} (HTTP ${check.status}).`, {
      hint: 'Free the port, or run the daemon elsewhere: sliverback start -d --port 47822 (or set SLIVERBACK_PORT)',
    });
  }
  if (!autoStart) {
    throw new CliError(`The Sliverback daemon is not running at ${base}.`, { hint: 'Start it with: sliverback start -d' });
  }
  if (!process.env.SLIVERBACK_QUIET) process.stderr.write(`Starting the Sliverback daemon in the background (${base}) ...\n`);
  const started = await startBackgroundDaemon({
    port: process.env.SLIVERBACK_PORT ? Number(process.env.SLIVERBACK_PORT) : 47821,
    sourcemedicUrl,
    sourcemedicApiKey,
  });
  return { daemonUrl: started.daemonUrl, started: true, pid: started.pid };
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function stopBackgroundDaemon() {
  const home = getSliverbackHome();
  const infoPath = path.join(home, 'daemon.json');
  if (!fs.existsSync(infoPath)) return { ok: false, error: 'daemon_not_running', detail: 'No daemon.json found; nothing to stop.' };
  let info;
  try { info = JSON.parse(fs.readFileSync(infoPath, 'utf8')); } catch {
    fs.rmSync(infoPath, { force: true });
    return { ok: false, error: 'invalid_daemon_json' };
  }
  const pid = Number(info?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, error: 'invalid_pid' };
  if (!isProcessAlive(pid)) {
    fs.rmSync(infoPath, { force: true });
    return { ok: true, stopped: false, staleCleaned: true, pid };
  }
  // daemon.json can outlive its daemon (crash, reboot) and its pid can be reused by an unrelated process:
  // only signal the pid once the daemon on the recorded port (or OS cmdline if temporarily wedged) confirms it.
  let status = null;
  let fetchErr = null;
  try {
    const resp = await fetch(`${daemonUrlFromInfo(info)}/v1/status`, { signal: AbortSignal.timeout(3000) });
    status = await resp.json().catch(() => null);
  } catch (err) {
    fetchErr = err;
  }
  const sameInstance = !info.instance || !status?.instance || String(status.instance) === String(info.instance);
  let verifiedByCmdline = false;
  if (!status && fetchErr && process.platform === 'linux') {
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (cmdline.includes('sliverback')) verifiedByCmdline = true;
    } catch {}
  }
  if ((status?.service !== 'sliverback-daemon' || !sameInstance) && !verifiedByCmdline) {
    const timedOut = fetchErr && (fetchErr.name === 'TimeoutError' || fetchErr.name === 'AbortError');
    if (timedOut) {
      // Do not delete daemon.json if the daemon may just be slow/busy; leave it intact so the user can retry.
      return {
        ok: false,
        error: 'daemon_unresponsive',
        pid,
        detail: `Daemon on port ${info.port} timed out answering /v1/status; daemon.json kept intact and pid ${pid} was not signalled.`,
      };
    }
    if (status?.service === 'sliverback-daemon' || !status) {
      // A different daemon answers on that port, or nothing is listening: daemon.json is stale either way.
      fs.rmSync(infoPath, { force: true });
      return {
        ok: true,
        stopped: false,
        staleCleaned: true,
        pid,
        detail: `daemon.json was stale (the Sliverback daemon it describes is not on port ${info.port}); pid ${pid} was left alone.`,
      };
    }
    return { ok: false, error: 'daemon_unverified', pid, detail: `Port ${info.port} is not answering as a Sliverback daemon; pid ${pid} was not signalled.` };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH') {
      fs.rmSync(infoPath, { force: true });
      return { ok: true, stopped: false, staleCleaned: true, pid };
    }
    return { ok: false, error: String(err?.message || err), pid };
  }
  // Wait for a clean shutdown so an immediate `sliverback start` can rebind the port.
  const deadline = Date.now() + 5000;
  while (isProcessAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  const forced = isProcessAlive(pid);
  if (forced) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  fs.rmSync(infoPath, { force: true });
  return { ok: true, stopped: true, pid, port: info.port, ...(forced ? { forced: true } : {}) };
}

/** Is `git-remote-sliverback` resolvable by a plain `git push` from the user's shell? */
function gitHelperOnPath(envPath = process.env.PATH || '') {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, `git-remote-sliverback${ext}`);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return '';
}

/** Environment for git subprocesses that must find `git-remote-sliverback`. */
function gitEnv(extra = {}) {
  return { ...process.env, PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}`, ...extra };
}

function gitOutput(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', () => resolve({ code: 127, out: '' }));
    child.on('exit', (code) => resolve({ code: code ?? 1, out }));
  });
}

function requireWorkspace(wsCtx, cmd) {
  if (!wsCtx) {
    throw new CliError(`\`sliverback ${cmd}\` must run inside a cloned workspace.`, { exitCode: 2, hint: 'Clone one first: sliverback clone <url> && cd <dir>' });
  }
  return wsCtx.root;
}

function runPassthrough(cmd, args, { env = process.env, cwd = process.cwd() } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit', env, cwd });
    child.on('error', (err) => {
      if (err?.code === 'ENOENT') {
        console.error(`Error: \`${cmd}\` was not found on your PATH.${cmd === 'git' ? ' Install Git (https://git-scm.com/downloads) and try again.' : ''}`);
        resolve(127);
      } else {
        console.error(`Error: could not run \`${cmd}\`: ${err?.message || err}`);
        resolve(1);
      }
    });
    child.on('exit', (code) => resolve(code ?? 0));
  });
}

function usageText() {
  return `Sliverback — Treat any live website as a Git remote

Daemon lifecycle:
  sliverback start [-d|--bg] [--port 47821] [--sourcemedic-url <url>]
  sliverback stop
  sliverback status [--json]

Capture, clone & heal (auto-starts daemon if needed):
  sliverback mount <url> [--heal] [--chrome] [--include-hosts h1,h2] [--sourcemedic-url <url>]
  sliverback clone <url> [dir] [--heal] [--chrome] [--include-hosts h1,h2]
  sliverback clone --from-browser [dir] [--url-filter <str>] [--include-hosts h1,h2] [--port <n>] [--ws-url <ws://...>] [--heal]
  sliverback capture-live [--merge] [--url-filter <str>] [--include-hosts h1,h2] [--port <n>] [--ws-url <ws://...>] [--heal]
  sliverback route add <url-or-path> [--include-hosts h1,h2]   (capture an extra route into routes/*.html)
  sliverback route list [siteKey]
  sliverback heal [siteKey] [--sourcemedic-url <url>] [--mode auto|recovered|normalized]

Browser delivery modes:
  sliverback open [url] [--engine auto|chromium|firefox] [--headless] [--no-pill] [--with-extension] [--profile <dir>]
  sliverback attach [list] [--port <n>] [--ws-url <ws://...>] [--user-data-dir <dir>]
  sliverback proxy [start|trust-ca|pac] [--port 18777] [--allow host1,host2]

Verification, live logs & shareable patches (auto-detects site & workspace from cwd):
  sliverback logs [siteKey] [--follow|-f] [--limit 50] [--json]
  sliverback export-patch [--out <file.patch>] [--range <git-range>]
  sliverback import-patch <file-or-https-url> [--dry-run] [--push] [--allow-unsafe]
  sliverback screenshot [url] [--out <png>] [--workspace <dir>] [--engine auto|firefox|chromium]
  sliverback verify [url] [--steps-json '[...]'] [--workspace <dir>] [--out <png>]
  sliverback diff [url] [--workspace <dir>] [--out-dir <dir>]
  sliverback record [url] --out <trace.json>
  sliverback replay <trace.json> [--workspace <dir>] [--out <shot.png>]
  sliverback watch [--workspace <dir>] [--site <siteKey>]

Publishing (inside a workspace; plain git push/pull work too when git-remote-sliverback is on PATH):
  sliverback push [-m "message"]   (commit all changes with -m, then publish live)
  sliverback pull                  (fetch the latest live deploy and rebase your edits onto it)

Site lifecycle & coding-agent handoff:
  sliverback toggle [siteKey] [--on|--off]
  sliverback changes [siteKey] [--json]
  sliverback rollback [siteKey] [--change <id>]
  sliverback rollback-publication [siteKey]
  sliverback purge [siteKey] --yes
  sliverback handoff [siteKey-or-url] [--agent claude-code|codex|antigravity|auto] [--task "..."] [--dir <path>] [--dry-run|--prepare-only]
  sliverback agents [--json]
  sliverback token                 (print the daemon token for the browser extensions)
  sliverback brain [status|configure|test] [--provider tinker|openai|local] [--url <http://...>] [--model <name>] [--smeagol-checkpoint <uri>] [--athelas-checkpoint <uri>] [--json]
  sliverback setup [--install-skill] [--skill-dir <dir>] [--tinker] [--model-url <url>] [--sourcemedic-url <url>] [--json]
  sliverback doctor [--json]
  sliverback extensions [paths|install|build] [--browser chrome|firefox|all] [--extension-id <32-char-id>] [--json]
`;
}

/**
 * Downstream CLIs compose on this one instead of forking it (see `runCli`). The active plugin
 * contributes commands (which may wrap or replace core ones), extra usage lines, and the daemon
 * that `start` launches. `null` when running plain `sliverback`.
 */
let activePlugin = null;

function pluginUsageText() {
  const commands = Object.entries(activePlugin?.commands || {});
  if (!commands.length) return '';
  const width = Math.max(...commands.map(([name, c]) => (c.usage || name).length)) + 2;
  const lines = commands.map(([name, c]) => `  sliverback ${(c.usage || name).padEnd(width)}${c.summary || ''}`.replace(/\s+$/, ''));
  return `\n${activePlugin.title || activePlugin.name || 'Plugin'} commands:\n${lines.join('\n')}\n`;
}

/** In hints/errors, suggest commands under the running program's name (e.g. `vitamin start -d`). */
function brandCommands(text) {
  const prog = activePlugin?.bin;
  if (!prog || typeof text !== 'string') return text;
  return text.replace(/\bsliverback(?= (?:[a-z][a-z-]*)(?:\b|$))(?! daemon\b)(?!:)/g, prog);
}

/** Show usage under the running program's name (a plugin's `bin`, e.g. `vitamin`). */
function brandUsage(text) {
  const prog = activePlugin?.bin;
  return prog ? text.replace(/^(\s*)sliverback(?= |$)/gm, `$1${prog}`) : text;
}

function printUsage() {
  console.log(brandUsage(usageText() + pluginUsageText()));
  console.log(brandUsage('Run `sliverback <command> --help` for one command. Add --json for machine-readable output.').replace('`sliverback ', `\`${activePlugin?.bin || 'sliverback'} `));
}

/** Usage lines for one command, extracted from the global (and plugin) usage text. */
function commandUsage(cmd) {
  // A plugin command that replaces a core one documents itself; don't show both usages.
  const overridden = Boolean(activePlugin?.commands?.[cmd]?.usage);
  const lines = ((overridden ? '' : usageText()) + pluginUsageText()).split('\n').filter((l) => l.trim().startsWith(`sliverback ${cmd} `) || l.trim() === `sliverback ${cmd}`);
  return lines.length ? brandUsage(`Usage:\n${lines.join('\n')}`) : '';
}

/**
 * Helpers handed to plugin commands so they behave exactly like core ones (same daemon discovery,
 * auth, JSON/TTY output, friendly errors) without copying this file.
 */
export const cliKit = Object.freeze({
  CliError,
  getFlag,
  hasFlag,
  parseIntFlag,
  positionalArgs,
  wantsJson,
  emitResult,
  reqJson: (...args) => reqJson(...args),
  ensureDaemonRunning: (...args) => ensureDaemonRunning(...args),
  resolveDaemonBase: () => resolveDaemonBase(),
  resolveAuthToken: () => resolveSliverbackAuthToken(),
  detectWorkspaceContext,
  readPackageVersion,
});

/**
 * Run the CLI with an optional plugin and set `process.exitCode`, printing friendly errors.
 *
 *   plugin = {
 *     name, title?, version?,                 // `--version` prints `<version> (sliverback <x>)`
 *     bin?,                                   // program name shown in usage (default `sliverback`)
 *     daemonScript?,                          // absolute path started by `start -d` / auto-start
 *     createDaemon?(options),                 // used by foreground `start` (defaults to core)
 *     commands?: { [name]: { summary?, usage?, run(args, { kit, core }) -> exitCode } },
 *   }
 *
 * A plugin command with a core command's name replaces it; call `core(argv)` to delegate.
 */
export async function runCli(argv = process.argv.slice(2), plugin = null) {
  try {
    process.exitCode = await main(argv, { plugin });
  } catch (err) {
    if (err instanceof CliError) {
      console.error(`Error: ${brandCommands(err.message)}`);
      if (err.hint) console.error(`  hint: ${brandCommands(err.hint)}`);
      process.exitCode = err.exitCode;
      return;
    }
    if (process.env.SLIVERBACK_DEBUG) console.error(String(err?.stack || err));
    else {
      console.error(`Error: ${brandCommands(String(err?.message || err))}`);
      console.error('  (set SLIVERBACK_DEBUG=1 for a stack trace)');
    }
    process.exitCode = 1;
  }
}

export async function main(argv = process.argv.slice(2), { plugin = activePlugin } = {}) {
  activePlugin = plugin || null;
  const [cmd, ...rest] = argv;
  const pluginCommand = cmd && Object.hasOwn(activePlugin?.commands || {}, cmd) ? activePlugin.commands[cmd] : null;
  if (pluginCommand && !hasFlag(rest, '-h', '--help')) {
    const restore = activePlugin;
    const core = (coreArgv) => main(coreArgv, { plugin: { ...restore, commands: {} } }).finally(() => { activePlugin = restore; });
    return (await pluginCommand.run(rest, { kit: cliKit, core })) ?? 0;
  }
  const asJson = hasFlag(rest, '--json');
  const json = wantsJson(rest);
  const noAutoStart = hasFlag(rest, '--no-auto-start');
  const pos = positionalArgs(rest);
  const wsCtx = detectWorkspaceContext();

  if (!cmd || cmd === '-h' || cmd === '--help') {
    printUsage();
    return 0;
  }
  if (cmd === 'help') {
    const usage = pos[0] ? commandUsage(pos[0]) : '';
    if (usage) console.log(usage);
    else printUsage();
    return 0;
  }
  if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
    const core = readPackageVersion();
    if (activePlugin?.version) {
      console.log(asJson
        ? JSON.stringify({ name: activePlugin.name, version: activePlugin.version, sliverback: core, node: process.version })
        : `${activePlugin.version} (sliverback ${core})`);
    } else {
      console.log(asJson ? JSON.stringify({ name: 'sliverback', version: core, node: process.version }) : core);
    }
    return 0;
  }
  if (hasFlag(rest, '-h', '--help')) {
    const usage = commandUsage(cmd);
    if (!usage) {
      console.error(`Unknown command: ${cmd}\n`);
      printUsage();
      return 2;
    }
    console.log(usage);
    return 0;
  }

  if (cmd === 'start') {
    const port = Number(getFlag(rest, '--port', process.env.SLIVERBACK_PORT || '47821'));
    const host = getFlag(rest, '--host', '127.0.0.1');
    const sourcemedicUrl = getFlag(rest, '--sourcemedic-url', process.env.SOURCEMEDIC_URL || '');
    const sourcemedicApiKey = getFlag(rest, '--sourcemedic-api-key', process.env.SOURCEMEDIC_API_KEY || '');

    if (hasFlag(rest, '-d', '--bg', '--detach')) {
      const bg = await startBackgroundDaemon({ port, host, sourcemedicUrl, sourcemedicApiKey });
      if (asJson) console.log(JSON.stringify(bg, null, 2));
      else console.log(`Sliverback daemon started in background (pid ${bg.pid}) at ${bg.daemonUrl}`);
      return 0;
    }

    const daemon = (activePlugin?.createDaemon || createSliverbackDaemon)({
      port,
      host,
      sourcemedicUrl,
      sourcemedicApiKey,
      requireToken: process.env.SLIVERBACK_INSECURE_NO_AUTH !== '1',
      strictCors: process.env.SLIVERBACK_INSECURE_NO_AUTH !== '1',
    });
    const info = await daemon.start();
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...info }, null, 2));
    } else {
      console.log(`Sliverback daemon listening on http://${info.host}:${info.port}`);
      console.log(`  Store:       ${daemon.storeDir}`);
      console.log(`  Auth token:  ${info.tokenPath || (info.token ? "provided via SLIVERBACK_AUTH_TOKEN / token option" : "disabled (SLIVERBACK_INSECURE_NO_AUTH=1)")}`);
      if (sourcemedicUrl) console.log(`  SourceMedic: ${sourcemedicUrl}`);
    }
    await new Promise((resolve) => {
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.once(sig, () => daemon.stop().then(resolve));
      }
    });
    return 0;
  }

  if (cmd === 'stop') {
    const out = await stopBackgroundDaemon();
    if (asJson || !process.stdout.isTTY) console.log(JSON.stringify(out, null, 2));
    else if (out.ok) console.log(out.stopped ? `Stopped the Sliverback daemon (pid ${out.pid}).` : 'The daemon was not running (cleaned up a stale daemon.json).');
    else console.error(`Could not stop the daemon: ${out.detail || out.error}`);
    return out.ok ? 0 : 1;
  }

  if (cmd === 'status') {
    const res = await reqJson('/v1/status');
    if (asJson) {
      console.log(JSON.stringify({ ...res.data, workspace: wsCtx }, null, 2));
      return res.ok ? 0 : 1;
    }
    if (!res.reachable) {
      console.error(`Sliverback daemon is not running (${res.data.detail}). Start it with: sliverback start -d`);
      return 1;
    }
    if (!res.ok) {
      // e.g. a rejected token: print the error and its hint rather than a half-empty status line.
      emitResult(res, { json: false });
      return 1;
    }
    const d = res.data;
    console.log(`Sliverback daemon: ${resolveDaemonBase()} (${d.sites?.length || 0} mounted sites, ${d.sseClients || 0} live clients)`);
    if (wsCtx) console.log(`Current workspace: ${wsCtx.siteKey} (${wsCtx.url}) in ${wsCtx.root}`);
    console.log(`SourceMedic: ${d.sourcemedic?.configured ? d.sourcemedic.baseUrl : 'not configured (using built-in normalizer; set SOURCEMEDIC_URL to enable)'}`);
    for (const s of d.sites || []) {
      const extras = [];
      if (s.assetOrigins?.length > 1) extras.push(`${s.assetOrigins.length} origins`);
      if (s.errorCount > 0) extras.push(`${s.errorCount} err`);
      if (s.drift?.detected) extras.push('REDEPLOYED');
      const extraStr = extras.length ? ` [${extras.join(', ')}]` : '';
      console.log(`  - ${s.siteKey} [${s.enabled ? 'active' : 'paused'}] (${s.overrideCount} overrides)${extraStr} -> ${s.cloneUrl}`);
      if (s.drift?.detected) {
        console.log(`    ! Drift detected (${s.drift.oldUrl} -> ${s.drift.newUrl}): ${s.drift.hint}`);
      }
    }
    return 0;
  }

  if (cmd === 'mount') {
    const url = pos[0] || wsCtx?.url;
    if (!url) { console.error('Usage: sliverback mount <url> [--heal] [--chrome]'); return 2; }
    const smUrl = getFlag(rest, '--sourcemedic-url', process.env.SOURCEMEDIC_URL || '');
    const smKey = getFlag(rest, '--sourcemedic-api-key', process.env.SOURCEMEDIC_API_KEY || '');
    const { daemonUrl } = await ensureDaemonRunning({ autoStart: !noAutoStart, sourcemedicUrl: smUrl, sourcemedicApiKey: smKey });
    const includeHosts = getFlag(rest, '--include-hosts', '').split(',').map((s) => s.trim()).filter(Boolean);
    const res = await reqJson('/v1/capture', {
      method: 'POST',
      daemonUrl,
      body: {
        url,
        useChrome: hasFlag(rest, '--chrome'),
        heal: hasFlag(rest, '--heal'),
        includeHosts,
        sourcemedicUrl: smUrl,
        sourcemedicApiKey: smKey,
      },
    });
    emitResult(res, { json, summary: captureSummary });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'capture-live') {
    const smUrl = getFlag(rest, '--sourcemedic-url', process.env.SOURCEMEDIC_URL || '');
    const smKey = getFlag(rest, '--sourcemedic-api-key', process.env.SOURCEMEDIC_API_KEY || '');
    const ensured = await ensureDaemonRunning({ autoStart: !noAutoStart, sourcemedicUrl: smUrl, sourcemedicApiKey: smKey });
    const daemonToken = resolveSliverbackAuthToken();
    const attached = await attachToRunningChrome({
      wsUrl: getFlag(rest, '--ws-url', ''),
      port: Number(getFlag(rest, '--port', '0')),
      userDataDir: getFlag(rest, '--user-data-dir', ''),
      daemonUrl: ensured.daemonUrl,
      daemonToken,
      autoReload: false,
    });
    const includeHosts = getFlag(rest, '--include-hosts', '').split(',').map((s) => s.trim()).filter(Boolean);
    try {
      const snap = await attached.controller.captureActivePage({
        urlFilter: getFlag(rest, '--url-filter', ''),
        includeHosts,
      });
      const capRes = await reqJson('/v1/capture', {
        method: 'POST',
        daemonUrl: ensured.daemonUrl,
        body: {
          url: snap.url,
          privilegedSnapshot: snap,
          includeHosts,
          mergeDynamic: hasFlag(rest, '--merge'),
          heal: hasFlag(rest, '--heal'),
          sourcemedicUrl: smUrl,
          sourcemedicApiKey: smKey,
        },
      });
      emitResult({ ...capRes, data: { ...capRes.data, dynamicChunksCount: snap.dynamicChunksCount } }, {
        json,
        summary: (d) => [...captureSummary(d), hasFlag(rest, '--merge') ? 'Merged into the existing site. Run `sliverback pull` in your workspace to fetch the new chunks.' : null],
      });
      return capRes.ok ? 0 : 1;
    } finally {
      await attached.close();
    }
  }

  if (cmd === 'clone') {
    const fromBrowser = hasFlag(rest, '--from-browser');
    if (!fromBrowser && pos[0]) {
      try {
        parseSliverbackUrl(pos[0]);
      } catch (error) {
        throw new CliError(`Not a valid site URL: ${pos[0]} (${error.message})`, { exitCode: 2, hint: 'Example: sliverback clone https://example.com ./example' });
      }
    }
    const smUrl = getFlag(rest, '--sourcemedic-url', process.env.SOURCEMEDIC_URL || '');
    const smKey = getFlag(rest, '--sourcemedic-api-key', process.env.SOURCEMEDIC_API_KEY || '');
    const ensured = await ensureDaemonRunning({ autoStart: !noAutoStart, sourcemedicUrl: smUrl, sourcemedicApiKey: smKey });
    let targetUrl = '';
    let targetDir = '';
    let siteKey = '';

    if (fromBrowser) {
      const daemonToken = resolveSliverbackAuthToken();
      const attached = await attachToRunningChrome({
        wsUrl: getFlag(rest, '--ws-url', ''),
        port: Number(getFlag(rest, '--port', '0')),
        userDataDir: getFlag(rest, '--user-data-dir', ''),
        daemonUrl: ensured.daemonUrl,
        daemonToken,
        autoReload: false,
      });
      const includeHosts = getFlag(rest, '--include-hosts', '').split(',').map((s) => s.trim()).filter(Boolean);
      try {
        const snap = await attached.controller.captureActivePage({
          urlFilter: getFlag(rest, '--url-filter', ''),
          includeHosts,
        });
        const capRes = await reqJson('/v1/capture', {
          method: 'POST',
          daemonUrl: ensured.daemonUrl,
          body: {
            url: snap.url,
            privilegedSnapshot: snap,
            includeHosts,
            heal: hasFlag(rest, '--heal'),
            sourcemedicUrl: smUrl,
            sourcemedicApiKey: smKey,
          },
        });
        if (!capRes.ok) { emitResult(capRes, { json }); return 1; }
        targetUrl = capRes.data.url || snap.url;
        siteKey = capRes.data.siteKey;
        targetDir = pos[0] || defaultCloneDir(targetUrl);
        for (const w of capRes.data.warnings || []) process.stderr.write(`warning: ${w}\n`);
      } finally {
        await attached.close();
      }
    } else {
      const rawUrl = pos[0];
      if (!rawUrl) { console.error('Usage: sliverback clone <url> [dir] [--heal] [--chrome] | sliverback clone --from-browser [dir]'); return 2; }
      let parsed;
      try {
        parsed = parseSliverbackUrl(rawUrl);
      } catch (error) {
        throw new CliError(`Not a valid site URL: ${rawUrl} (${error.message})`, { exitCode: 2, hint: 'Example: sliverback clone https://example.com ./example' });
      }
      targetUrl = parsed.targetUrl;
      siteKey = parsed.siteKey;
      targetDir = pos[1] || defaultCloneDir(targetUrl);
      if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
        throw new CliError(`Destination ${targetDir} already exists and is not empty.`, {
          exitCode: 2,
          hint: fs.existsSync(path.join(targetDir, '.git')) ? `To refresh an existing clone run: cd ${targetDir} && sliverback pull` : 'Pass another directory: sliverback clone <url> <dir>',
        });
      }
      if (!json) process.stderr.write(`Capturing ${targetUrl} ...\n`);
      const includeHosts = getFlag(rest, '--include-hosts', '').split(',').map((s) => s.trim()).filter(Boolean);
      const daemonRes = await reqJson('/v1/capture', {
        method: 'POST',
        daemonUrl: ensured.daemonUrl,
        body: {
          url: targetUrl,
          useChrome: hasFlag(rest, '--chrome'),
          heal: hasFlag(rest, '--heal'),
          includeHosts,
          sourcemedicUrl: smUrl,
          sourcemedicApiKey: smKey,
        },
      });
      if (!daemonRes.ok) {
        emitResult(daemonRes, { json });
        return 1;
      }
      for (const w of daemonRes.data.warnings || []) process.stderr.write(`warning: ${w}\n`);
    }

    const cloneUrl = `sliverback://${targetUrl.replace('://', '/')}`;
    const env = {
      ...process.env,
      PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
      SLIVERBACK_DAEMON_URL: ensured.daemonUrl,
    };
    const code = await runPassthrough('git', ['clone', cloneUrl, targetDir], { env });
    if (code === 0 && !gitHelperOnPath()) {
      process.stderr.write(`\nNote: git-remote-sliverback is not on your PATH, so plain \`git push\` / \`git pull\` will fail with\n` +
        `"'remote-sliverback' is not a git command". Either use \`sliverback push\` / \`sliverback pull\`, or add it:\n` +
        `  export PATH="${BIN_DIR}${path.delimiter}$PATH"   (or install globally: npm install -g @vitamin-browser/sliverback)\n`);
    }
    if (code === 0 && json && asJson) {
      console.log(JSON.stringify({ ok: true, siteKey, url: targetUrl, cloneUrl, dir: path.resolve(targetDir) }, null, 2));
    } else if (code === 0) {
      console.error(`\nNext steps:\n  cd ${targetDir}\n  sliverback open                 # view the live site with your overrides + auto-reload\n  # edit index.html, src/, styles/ (see AGENTS.md)\n  git commit -am "..." && git push origin main\n`);
    }
    return code;
  }

  if (cmd === 'push') {
    const root = requireWorkspace(wsCtx, 'push');
    const message = getFlag(rest, '-m', '') || getFlag(rest, '--message', '');
    const status = await gitOutput(['status', '--porcelain'], root);
    if (message) {
      if (status.out.trim()) {
        const add = await runPassthrough('git', ['add', '-A'], { cwd: root, env: gitEnv() });
        if (add !== 0) return add;
        const commit = await runPassthrough('git', ['commit', '-q', '-m', message], { cwd: root, env: gitEnv() });
        if (commit !== 0) return commit;
      } else if (!json) {
        process.stderr.write('Nothing to commit; pushing the current HEAD.\n');
      }
    } else if (status.out.trim() && !json) {
      process.stderr.write('Note: you have uncommitted changes; only committed work is published. Use `sliverback push -m "message"` to commit everything first (or `sliverback watch` for live previews).\n');
    }
    return runPassthrough('git', ['push', 'origin', 'HEAD:refs/heads/main'], { cwd: root, env: gitEnv() });
  }

  if (cmd === 'pull' || cmd === 'sync') {
    const root = requireWorkspace(wsCtx, cmd);
    const fetched = await runPassthrough('git', ['fetch', 'origin'], { cwd: root, env: gitEnv() });
    if (fetched !== 0) return fetched;
    const code = await runPassthrough('git', ['rebase', 'origin/upstream'], { cwd: root, env: gitEnv() });
    if (code !== 0 && !json) {
      process.stderr.write('\nRebase stopped on a conflict. Resolve the files, `git add` them, then `git rebase --continue` (or `git rebase --abort`).\n');
    }
    return code;
  }

  if (cmd === 'heal') {
    const siteKey = pos[0] || wsCtx?.siteKey;
    if (!siteKey) { console.error('Usage: sliverback heal [siteKey] [--sourcemedic-url <url>]'); return 2; }
    const res = await reqJson('/v1/heal-site', {
      method: 'POST',
      body: {
        siteKey,
        sourcemedicUrl: getFlag(rest, '--sourcemedic-url', process.env.SOURCEMEDIC_URL || ''),
        sourcemedicApiKey: getFlag(rest, '--sourcemedic-api-key', process.env.SOURCEMEDIC_API_KEY || ''),
        mode: getFlag(rest, '--mode', 'auto'),
        clusterMode: getFlag(rest, '--cluster-mode', ''),
      },
    });
    emitResult(res, {
      json,
      summary: (d) => [
        `Healed ${(d.healedFiles || []).length} file(s) with SourceMedic (rev ${d.rev}).`,
        ...healWarnings(d).map((w) => `  warning: ${w}`),
        'Run `sliverback pull` in your workspace to fetch the recovered names.',
      ],
    });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'open') {
    const url = pos[0] || wsCtx?.url || 'about:blank';
    const engine = getFlag(rest, '--engine', 'auto');
    const headless = hasFlag(rest, '--headless');
    const profileDir = getFlag(rest, '--profile', '');
    const explicitDaemon = getFlag(rest, '--daemon', '');
    const ensured = explicitDaemon
      ? { daemonUrl: explicitDaemon }
      : await ensureDaemonRunning({ autoStart: !noAutoStart });
    const daemonToken = resolveSliverbackAuthToken();
    const session = await openManagedBrowser({
      url,
      engine,
      headless,
      showPill: !hasFlag(rest, '--no-pill'),
      withExtension: hasFlag(rest, '--with-extension'),
      profileDir,
      daemonUrl: ensured.daemonUrl,
      daemonToken,
      onLog: (ev) => {
        if (!asJson) process.stderr.write(`[sliverback:${ev.event}] ${ev.url || ev.siteKey || ev.detail || ''}\n`);
      },
    });
    if (asJson) {
      console.log(JSON.stringify({
        ok: true,
        engine: session.engine,
        pid: session.pid,
        profileDir: session.profileDir,
        extensionPath: session.extensionPath || null,
        wsUrl: session.wsUrl || null,
        url,
      }, null, 2));
    } else {
      console.log(`Opened managed ${session.engine} session (pid ${session.pid}) -> ${url}`);
      console.log(`  Profile: ${session.profileDir}`);
      if (session.extensionPath) console.log(`  Extension: ${session.extensionPath}`);
      if (session.wsUrl) console.log(`  Endpoint: ${session.wsUrl}`);
      console.log('Live overrides and SSE auto-reload active. Press Ctrl+C to close.');
    }
    await new Promise((resolve) => {
      session.child.once('exit', resolve);
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.once(sig, () => session.close().then(resolve));
      }
    });
    return 0;
  }

  if (cmd === 'attach') {
    if (pos[0] === 'list') {
      const found = discoverRunningChromeEndpoints({ userDataDir: getFlag(rest, '--user-data-dir', '') });
      console.log(JSON.stringify({ ok: true, endpoints: found }, null, 2));
      return 0;
    }
    const wsUrl = getFlag(rest, '--ws-url', '');
    const port = Number(getFlag(rest, '--port', '0'));
    const userDataDir = getFlag(rest, '--user-data-dir', '');
    const explicitDaemon = getFlag(rest, '--daemon', '');
    const ensured = explicitDaemon
      ? { daemonUrl: explicitDaemon }
      : await ensureDaemonRunning({ autoStart: !noAutoStart });
    const daemonToken = resolveSliverbackAuthToken();
    try {
      const attached = await attachToRunningChrome({
        wsUrl,
        port,
        userDataDir,
        daemonUrl: ensured.daemonUrl,
        daemonToken,
        onLog: (ev) => {
          if (!asJson) process.stderr.write(`[sliverback:attach:${ev.event}] ${ev.url || ev.siteKey || ''}\n`);
        },
      });
      if (asJson) {
        console.log(JSON.stringify({
          ok: true,
          wsUrl: attached.wsUrl,
          source: attached.source,
          mountedOrigins: attached.controller.mountedOrigins,
          targets: attached.controller.listTargets(),
        }, null, 2));
      } else {
        console.log(`Attached to running Chrome via ${attached.source} (${attached.wsUrl})`);
        console.log(`  Armed targets:   ${attached.controller.attachedCount}`);
        console.log(`  Mounted origins: ${attached.controller.mountedOrigins.join(', ') || '(none mounted yet)'}`);
        console.log('Scoped overrides & SSE auto-reload active. Press Ctrl+C to detach.');
      }
      await new Promise((resolve) => {
        attached.controller.cdp.onClose(resolve);
        for (const sig of ['SIGINT', 'SIGTERM']) {
          process.once(sig, () => attached.close().then(resolve));
        }
      });
      return 0;
    } catch (err) {
      console.error(String(err?.message || err));
      return 1;
    }
  }

  if (cmd === 'proxy') {
    const sub = pos[0] || 'start';
    const caDir = getFlag(rest, '--ca-dir', path.join(getSliverbackHome(), 'ca'));
    if (sub === 'trust-ca') {
      const ca = ensureLocalCa(caDir);
      const instructions = getCaTrustInstructions(ca.certPath);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, certPath: ca.certPath, created: ca.created, instructions }, null, 2));
      } else {
        console.log(`Local Root CA: ${ca.certPath} (${ca.created ? 'newly generated' : 'existing'})`);
        console.log('\nTrust instructions:\n' + instructions);
      }
      return 0;
    }
    const port = Number(getFlag(rest, '--port', process.env.SLIVERBACK_PROXY_PORT || '18777'));
    const allow = getFlag(rest, '--allow', '').split(',').map((s) => s.trim()).filter(Boolean);
    const daemonUrl = getFlag(rest, '--daemon', resolveDaemonBase());
    const daemonToken = resolveSliverbackAuthToken();
    if (sub !== 'pac' && !allow.length) {
      const probe = await reqJson('/v1/status?readiness=1', { daemonUrl });
      if (!probe.ok) {
        process.stderr.write(`Warning: the daemon at ${daemonUrl} is ${probe.reachable ? 'rejecting our token' : 'not running'}; ` +
          'the proxy has no mounted hosts to intercept until it is (start it with: sliverback start -d, or pass --allow host1,host2).\n');
      }
    }
    const proxy = createScopedMitmProxy({
      port,
      caDir,
      allowlist: allow,
      daemonUrl,
      daemonToken,
    });
    const info = await proxy.start();
    if (sub === 'pac') {
      const resp = await fetch(info.pacUrl);
      console.log(await resp.text());
      await proxy.stop();
      return 0;
    }
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...info, trustInstructions: getCaTrustInstructions(info.caCertPath) }, null, 2));
    } else {
      console.log(`Sliverback scoped HTTPS MITM proxy listening on http://${info.host}:${info.port}`);
      console.log(`  PAC script: ${info.pacUrl}`);
      console.log(`  Local CA:   ${info.caCertPath} (run 'sliverback proxy trust-ca' for trust commands)`);
      console.log(`  Allowlist:  ${allow.length ? allow.join(', ') : '(synced dynamically from mounted Sliverback sites)'}`);
      console.log('Non-allowlisted hosts are routed DIRECT in PAC and refused (403) directly. Press Ctrl+C to stop.');
    }
    await new Promise((resolve) => {
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.once(sig, () => proxy.stop().then(resolve));
      }
    });
    return 0;
  }

  if (cmd === 'logs') {
    const siteKey = pos[0] || wsCtx?.siteKey || '';
    const limit = parseIntFlag(rest, '--limit', 50);
    const daemonUrl = getFlag(rest, '--daemon', resolveDaemonBase());
    const qs = new URLSearchParams({ limit: String(limit) });
    if (siteKey) qs.set('siteKey', siteKey);
    const res = await reqJson(`/v1/logs?${qs.toString()}`, { daemonUrl });
    if (!res.ok) {
      emitResult(res, { json: asJson });
      return 1;
    }
    if (!hasFlag(rest, '-f', '--follow')) {
      if (asJson) {
        console.log(JSON.stringify(res.data, null, 2));
      } else {
        for (const e of res.data.logs || []) console.log(formatLogEntry(e));
        if (!(res.data.logs || []).length) console.log('(no browser errors or warnings recorded yet)');
      }
      return 0;
    }
    // Live-follow the SSE `browser_log` stream, reconnecting if the daemon restarts.
    const token = resolveSliverbackAuthToken();
    const ctrl = new AbortController();
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => ctrl.abort());
    if (!asJson) process.stderr.write(`Following browser logs${siteKey ? ` for ${siteKey}` : ''} (Ctrl+C to stop) ...\n`);
    let backoff = 500;
    while (!ctrl.signal.aborted) {
    try {
      const resp = await fetch(`${daemonUrl}/v1/events`, {
        headers: token ? { 'X-Sliverback-Token': token } : {},
        signal: ctrl.signal,
      });
      if (!resp.ok) throw new CliError(`The daemon refused the log stream (HTTP ${resp.status}).`, { hint: hintForError({ error: resp.status === 401 ? 'unauthorized' : '' }) });
      backoff = 500;
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let evName = '';
          let dataStr = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
          }
          if (evName === 'browser_log') {
            let e;
            try { e = JSON.parse(dataStr); } catch { continue; }
            if (siteKey && e.siteKey && e.siteKey !== siteKey) continue;
            if (asJson) console.log(JSON.stringify(e));
            else console.log(formatLogEntry(e));
          }
        }
      }
    } catch (err) {
      if (ctrl.signal.aborted) break;
      if (err instanceof CliError) throw err;
    }
    if (ctrl.signal.aborted) break;
    if (!asJson) process.stderr.write(`(daemon connection lost; reconnecting in ${backoff}ms)\n`);
    await new Promise((r) => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, 10_000);
    }
    return 0;
  }

  if (cmd === 'export-patch') {
    const workspaceDir = getFlag(rest, '--workspace', wsCtx?.root || process.cwd());
    const outPath = getFlag(rest, '--out', '');
    const range = getFlag(rest, '--range', '');
    const res = exportSliverbackPatch({ workspaceDir, outPath, range });
    if (res.ok && !outPath && !asJson) {
      process.stdout.write(res.patch);
      return 0;
    }
    const { patch: _p, ...summary } = res;
    emitResult(summary, {
      json,
      summary: (d) => [`Exported ${d.commits} commit(s) to ${d.outPath}`, `Share it; others apply it with: sliverback import-patch ${path.basename(d.outPath || 'fix.sliverback.patch')} --push`],
    });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'route') {
    const sub = pos[0] || 'list';
    if (sub === 'add') {
      const routeTarget = pos[1];
      const siteKey = getFlag(rest, '--site', wsCtx?.siteKey || '');
      if (!routeTarget || !siteKey) {
        console.error('Usage: sliverback route add <url-or-path> [--site <siteKey>] [--include-hosts h1,h2]');
        return 2;
      }
      const { daemonUrl } = await ensureDaemonRunning({ autoStart: !noAutoStart });
      const includeHosts = rest.includes('--include-hosts')
        ? getFlag(rest, '--include-hosts', '').split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const res = await reqJson('/v1/routes/add', {
        method: 'POST',
        daemonUrl,
        body: { siteKey, url: routeTarget, ...(includeHosts !== undefined ? { includeHosts } : {}) },
      });
      emitResult(res, {
        json,
        summary: (d) => [
          `Added route ${d.routeUrl} -> ${d.virtualPath} (${(d.addedFiles || []).length} file(s), rev ${d.rev})`,
          'Sync it into your workspace with: sliverback pull',
        ],
      });
      return res.ok ? 0 : 1;
    }
    const siteKey = (sub === 'list' ? pos[1] : sub) || wsCtx?.siteKey;
    if (!siteKey) { console.error('Usage: sliverback route list [siteKey]'); return 2; }
    const res = await reqJson(`/v1/routes?siteKey=${encodeURIComponent(siteKey)}`);
    emitResult(res, {
      json,
      summary: (d) => (d.routes || []).length
        ? (d.routes || []).map((r) => `  - ${r.virtualPath}  ->  ${r.url}`)
        : ['No HTML routes recorded for this site.'],
    });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'import-patch') {
    const patchSource = pos[0];
    if (!patchSource) { console.error('Usage: sliverback import-patch <file-or-https-url> [--workspace <dir>] [--dry-run] [--push] [--allow-unsafe]'); return 2; }
    const workspaceDir = getFlag(rest, '--workspace', wsCtx?.root || process.cwd());
    const push = hasFlag(rest, '--push');
    const dryRun = hasFlag(rest, '--dry-run');
    const allowUnsafe = hasFlag(rest, '--allow-unsafe');
    const env = { ...process.env, PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}` };
    const res = isRemotePatchUrl(patchSource)
      ? await importSliverbackPatchFromUrl({ url: patchSource, workspaceDir, push, dryRun, allowUnsafe, env, expectedSiteKey: wsCtx?.siteKey || '' })
      : importSliverbackPatch({ patchPath: patchSource, workspaceDir, push, dryRun, allowUnsafe, env, expectedSiteKey: wsCtx?.siteKey || '' });
    emitResult(res, {
      json,
      summary: (d) => {
        const prev = d.preview ? `${d.preview.commits} commit(s), ${d.preview.files.length} file(s) (+${d.preview.insertions}/-${d.preview.deletions})` : '';
        if (d.dryRun) {
          return [
            `Dry-run preview for ${patchSource}: ${prev}`,
            ...(d.preview?.files || []).map((f) => `  • ${f}`),
            d.securityBlocked ? `  BLOCKED by Mode C security scan (${(d.securityViolations || []).length} issue(s))` : '  Mode C security scan: clean',
          ];
        }
        return [
          `Applied ${patchSource}${d.meta?.url ? ` (made for ${d.meta.url})` : ''}${prev ? ` — ${prev}` : ''}.`,
          ...(d.warnings || []).map((w) => `  warning: ${w}`),
          d.pushed ? 'Pushed live.' : 'Review with `git log -p`, then publish with: sliverback push',
        ];
      },
    });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'screenshot' || cmd === 'verify') {
    const url = pos[0] || wsCtx?.url;
    if (!url) { console.error(`Usage: sliverback ${cmd} [url] [--workspace <dir>] [--out <png>]`); return 2; }
    let steps = [];
    const stepsRaw = getFlag(rest, '--steps-json', '');
    if (stepsRaw) {
      try {
        steps = JSON.parse(stepsRaw.startsWith('@') ? fs.readFileSync(stepsRaw.slice(1), 'utf8') : stepsRaw);
      } catch (error) {
        throw new CliError(`--steps-json is not valid JSON: ${error.message}`, {
          exitCode: 2,
          hint: `Example: --steps-json '[{"action":"click","selector":"#buy"},{"action":"wait","ms":250}]' (or --steps-json @steps.json)`,
        });
      }
      if (!Array.isArray(steps)) throw new CliError('--steps-json must be a JSON array of steps.', { exitCode: 2 });
    }
    const workspaceDir = getFlag(rest, '--workspace', wsCtx?.root || '') || undefined;
    const outPath = getFlag(rest, '--out', '');
    const width = parseIntFlag(rest, '--width', 1280);
    const height = parseIntFlag(rest, '--height', 800);
    const res = await runHeadlessAgentSession({
      url,
      engine: getFlag(rest, '--engine', 'auto'),
      workspaceDir,
      screenshotPath: outPath ? path.resolve(outPath) : undefined,
      width,
      height,
      viewport: { width, height },
      steps,
    });
    const printable = stripBase64(res, hasFlag(rest, '--include-base64') || (!outPath && cmd === 'screenshot' && json));
    emitResult(printable, {
      json,
      summary: (d) => [
        `${d.ok ? 'OK' : 'FAILED'}: rendered ${d.url || url}${workspaceDir ? ' with workspace edits' : ''} (${d.engineUsed || 'browser'}, ${d.metrics?.elapsedMs ?? '?'}ms)`,
        errorCountLine(d),
        ...(d.consoleErrors || []).slice(0, 5).map((e) => `    console: ${typeof e === 'string' ? e : (e.text || e.message || JSON.stringify(e))}`),
        ...(d.pageErrors || []).slice(0, 5).map((e) => `    page: ${typeof e === 'string' ? e : (e.message || JSON.stringify(e))}`),
        (d.stepResults || []).length ? `  steps: ${(d.stepResults || []).filter((r) => r.ok).length}/${d.stepResults.length} passed` : null,
        ...(d.stepResults || []).filter((r) => !r.ok).map((r) => `    failed step ${r.action || ''}: ${r.error || ''}`),
        d.screenshotPath ? `  screenshot: ${d.screenshotPath}` : null,
      ],
    });
    return res.ok && res.stepsPassed !== false ? 0 : 1;
  }

  if (cmd === 'diff') {
    const url = pos[0] || wsCtx?.url;
    // Outside a workspace there is no "after" overlay: never default to serving the current directory
    // (e.g. $HOME) same-origin to the page under test.
    const workspaceDir = getFlag(rest, '--workspace', wsCtx?.root || '') || undefined;
    if (!url) { console.error('Usage: sliverback diff [url] [--workspace <dir>] [--out-dir <dir>]'); return 2; }
    const res = await runVisualDiffCheck({
      url,
      workspaceDir,
      outDir: path.resolve(getFlag(rest, '--out-dir', path.join(os.tmpdir(), `sliverback-diff-${wsCtx?.siteKey || 'site'}`))),
      engine: getFlag(rest, '--engine', 'auto'),
    });
    emitResult(stripBase64(res, hasFlag(rest, '--include-base64')), {
      json,
      summary: (d) => [
        `${d.changedPixels} pixels changed (${d.pixelDiffPercent}%) between upstream and your workspace.`,
        d.diffPath ? `  before: ${d.before?.pngPath}\n  after:  ${d.after?.pngPath}\n  diff:   ${d.diffPath}` : null,
        `  new console errors: ${Math.max(0, (d.after?.consoleErrors || []).length - (d.before?.consoleErrors || []).length)}`,
        (d.newFailedRequests || []).length ? `  new failed requests: ${d.newFailedRequests.length}` : null,
      ],
    });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'record') {
    const url = pos[0] || wsCtx?.url;
    const outPath = getFlag(rest, '--out', 'trace.json');
    if (!url) { console.error('Usage: sliverback record [url] --out <trace.json>'); return 2; }
    const res = await recordSiteTrace({ url, outPath, engine: getFlag(rest, '--engine', 'auto') });
    emitResult(stripBase64(res), { json, summary: (d) => [`Recorded ${url} to ${d.outPath || outPath}`] });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'replay') {
    const tracePath = pos[0];
    if (!tracePath) { console.error('Usage: sliverback replay <trace.json> [--workspace <dir>] [--out <png>]'); return 2; }
    const replayOut = getFlag(rest, '--out', '') || undefined;
    const res = await replaySiteTrace({
      tracePath,
      workspaceDir: getFlag(rest, '--workspace', wsCtx?.root || '') || undefined,
      screenshotPath: replayOut,
      outPath: replayOut,
      engine: getFlag(rest, '--engine', 'auto'),
    });
    emitResult(stripBase64(res), { json, summary: (d) => [`Replayed ${tracePath}`, errorCountLine(d), d.screenshotPath || d.outPath ? `  screenshot: ${d.screenshotPath || d.outPath}` : null] });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'watch') {
    const workspaceDir = getFlag(rest, '--workspace', wsCtx?.root || process.cwd());
    const siteKey = getFlag(rest, '--site', wsCtx?.siteKey || '');
    const explicitDaemon = getFlag(rest, '--daemon', '');
    const daemonUrl = explicitDaemon || (await ensureDaemonRunning({ autoStart: !noAutoStart })).daemonUrl;
    const watcher = await startWorkspaceWatch({
      workspaceDir,
      siteKey,
      daemonUrl,
      onSync: (r) => {
        if (asJson) { console.log(JSON.stringify(r)); return; }
        const t = new Date().toLocaleTimeString();
        if (!r.ok) console.error(`[${t}] preview sync failed: ${r.error}${r.error === 'HTTP_401' ? ' (token mismatch: restart the daemon)' : ''}`);
        else if (!r.queued) console.log(`[${t}] previewing ${r.paths.length ? r.paths.join(', ') : 'no changes (matches live)'} (${r.elapsedMs}ms)`);
      },
    });
    console.log(`Watching ${watcher.workspaceDir} -> live preview via ${daemonUrl} (uncommitted edits appear in \`sliverback open\` tabs; Ctrl+C to stop and restore)`);
    await watcher.syncNow();
    await new Promise((resolve) => {
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.once(sig, () => watcher.stop().then(resolve));
      }
    });
    return 0;
  }

  if (cmd === 'toggle') {
    const siteKey = pos[0] || wsCtx?.siteKey;
    if (!siteKey) { console.error('Usage: sliverback toggle [siteKey] [--on|--off]'); return 2; }
    const enabled = hasFlag(rest, '--on') ? true : (hasFlag(rest, '--off') ? false : undefined);
    const res = await reqJson('/v1/toggle', { method: 'POST', body: { siteKey, ...(enabled !== undefined ? { enabled } : {}) } });
    emitResult(res, { json, summary: (d) => [`Overrides for ${d.siteKey} are now ${d.enabled ? 'ON (active)' : 'OFF (paused; the browser shows the untouched live site)'}.`] });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'changes') {
    const siteKey = pos[0] || wsCtx?.siteKey;
    if (!siteKey) { console.error('Usage: sliverback changes [siteKey] [--json]'); return 2; }
    const res = await reqJson(`/v1/changes?siteKey=${encodeURIComponent(siteKey)}&limit=${parseIntFlag(rest, '--limit', 50)}`);
    emitResult(res, {
      json,
      summary: (d) => (d.changes || []).length
        ? d.changes.map((c) => `${c.changeId || c.id}  ${c.ts || ''}  [${c.kind}]  ${c.summary || c.proposedSummary || ''}`)
        : ['No recorded pushes or rollbacks yet.'],
    });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'rollback') {
    const siteKey = pos[0] || wsCtx?.siteKey;
    if (!siteKey) { console.error('Usage: sliverback rollback [siteKey] [--change <id>]'); return 2; }
    const res = await reqJson('/v1/changes/rollback', {
      method: 'POST',
      body: { siteKey, changeId: getFlag(rest, '--change', '') || undefined },
    });
    emitResult(res, { json, summary: rollbackSummary });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'rollback-publication') {
    const siteKey = pos[0] || wsCtx?.siteKey;
    if (!siteKey) { console.error('Usage: sliverback rollback-publication [siteKey]'); return 2; }
    const res = await reqJson('/v1/sites/rollback-publication', { method: 'POST', body: { siteKey } });
    emitResult(res, { json, summary: rollbackSummary });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'purge') {
    const siteKey = pos[0] || wsCtx?.siteKey;
    if (!siteKey || !hasFlag(rest, '--yes')) {
      console.error('Usage: sliverback purge [siteKey] --yes');
      return 2;
    }
    const res = await reqJson('/v1/sites/purge', { method: 'POST', body: { siteKey, confirmSiteKey: siteKey } });
    emitResult(res, { json, summary: (d) => [`Purged ${d.siteKey}: snapshots, publications and overrides deleted. Local Git clones are untouched.`] });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'token') {
    const token = resolveSliverbackAuthToken();
    if (!token) {
      throw new CliError('No daemon token exists yet.', { hint: 'Start the daemon once (sliverback start -d); it creates ~/.sliverback/daemon.token' });
    }
    if (json && asJson) console.log(JSON.stringify({ ok: true, token, tokenPath: path.join(getSliverbackHome(), 'daemon.token') }));
    else console.log(token);
    if (process.stdout.isTTY) console.error('Paste this into the Sliverback browser extension popup (keep it private: it controls your overrides).');
    return 0;
  }

  if (cmd === 'agents') {
    emitResult(detectInstalledAgents(), {
      json,
      summary: (d) => d.installed.length
        ? [...d.installed.map((a) => `${a.id === d.recommended ? '*' : ' '} ${a.name} (${a.cliPath || a.desktopPath})`), '', 'Hand a workspace to one with: sliverback handoff --agent <id>']
        : ['No supported coding agents found on PATH (claude, codex, agy, cursor, windsurf, aider).'],
    });
    return 0;
  }

  if (cmd === 'brain') {
    const sub = pos[0] || 'status';
    if (sub === 'status') {
      const status = getBrainStatus();
      emitResult(status, {
        json,
        summary: (d) => [
          `Sliverback Brain Config (${d.configured ? d.configPath : 'not configured yet — showing defaults'}):`,
          `  Provider:            ${d.config.provider}`,
          `  Model:               ${d.config.model} (base: ${d.config.base_model})`,
          d.config.base_url ? `  Base URL:            ${d.config.base_url}` : null,
          `  API key env:         ${d.env.apiKeyEnv} (${d.env.apiKeySet ? 'set' : 'not set'})`,
          `  Smeagol-26B Tinker:  ${d.config.smeagol_checkpoint}`,
          `  Athelas-26B Tinker:  ${d.config.athelas_checkpoint}`,
          `  HuggingFace LoRAs:   ${d.config.smeagol_hf_repo}, ${d.config.athelas_hf_repo}`,
          `  Quick test/start:    ${d.startCommand}`,
        ],
      });
      return 0;
    }
    if (sub === 'configure') {
      let configured;
      try {
        configured = configureBrain({
          provider: getFlag(rest, '--provider', ''),
          url: getFlag(rest, '--url', '') || getFlag(rest, '--model-url', ''),
          model: getFlag(rest, '--model', ''),
          smeagolCheckpoint: getFlag(rest, '--smeagol-checkpoint', ''),
          athelasCheckpoint: getFlag(rest, '--athelas-checkpoint', ''),
          apiKeyEnv: getFlag(rest, '--api-key-env', ''),
        });
      } catch (err) {
        throw new CliError(String(err?.message || err), {
          exitCode: 2,
          hint: 'Example: sliverback brain configure --provider tinker  |  sliverback brain configure --provider openai --url http://127.0.0.1:8000/v1',
        });
      }
      emitResult(configured, {
        json,
        summary: (d) => [
          `Saved brain config to ${d.configPath} (0600, no raw API keys stored):`,
          `  Provider:    ${d.config.provider}`,
          `  Model:       ${d.config.model}`,
          d.config.base_url ? `  Base URL:    ${d.config.base_url}` : null,
          `  API key env: ${d.env.apiKeyEnv} (${d.env.apiKeySet ? 'set' : 'not set'})`,
          `  Next:        sliverback brain test`,
        ],
      });
      return 0;
    }
    if (sub === 'test') {
      const tested = await testBrainConnection();
      emitResult(tested, {
        json,
        summary: (d) => [
          `${d.ok ? 'OK' : 'NOT READY'} (${d.provider}): ${d.detail}`,
          d.endpoint ? `  Endpoint: ${d.endpoint}` : null,
          Array.isArray(d.models) && d.models.length ? `  Models:   ${d.models.slice(0, 8).join(', ')}` : null,
          d.startCommand ? `  Command:  ${d.startCommand}` : null,
        ],
      });
      return tested.ok ? 0 : 1;
    }
    throw new CliError(`Unknown brain subcommand: ${sub}`, {
      exitCode: 2,
      hint: 'Use: sliverback brain status | sliverback brain configure | sliverback brain test',
    });
  }

  if (cmd === 'setup') {
    let report;
    try {
      report = await runSliverbackSetup({
        installSkill: hasFlag(rest, '--install-skill'),
        skillDir: getFlag(rest, '--skill-dir', ''),
        sourcemedicUrl: getFlag(rest, '--sourcemedic-url', process.env.SOURCEMEDIC_URL || ''),
        sourcemedicApiKey: getFlag(rest, '--sourcemedic-api-key', process.env.SOURCEMEDIC_API_KEY || ''),
        tinker: hasFlag(rest, '--tinker'),
        modelUrl: getFlag(rest, '--model-url', ''),
        model: getFlag(rest, '--model', ''),
        smeagolCheckpoint: getFlag(rest, '--smeagol-checkpoint', ''),
        athelasCheckpoint: getFlag(rest, '--athelas-checkpoint', ''),
        apiKeyEnv: getFlag(rest, '--api-key-env', ''),
      });
    } catch (err) {
      throw new CliError(String(err?.message || err), { exitCode: 2 });
    }
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('Sliverback Setup Check:');
      console.log(`  git-remote-sliverback: ${report.gitHelper.ok ? `OK (${report.gitHelper.path})` : 'NOT ON PATH'}`);
      console.log(`  SourceMedic backend:   ${report.sourcemedic.configured ? (report.sourcemedic.healthy ? `OK (${report.sourcemedic.baseUrl})` : `UNREACHABLE (${report.sourcemedic.detail})`) : 'not configured (built-in AST normalizer active)'}`);
      console.log(`  Brain / models:        ${report.brain.configured ? `${report.brain.provider} (${report.brain.healthy ? 'ready' : report.brain.detail}) [${report.brain.configPath}]` : 'not configured (run `sliverback setup --tinker` or `--model-url <url>`)'}`);
      console.log(`  Chromium:              ${report.browsers.chromium || 'not found'}`);
      console.log(`  Firefox:               ${report.browsers.firefox || 'not found'}`);
      console.log(`  Detected agents:       ${report.agents.length ? report.agents.map((a) => a.id).join(', ') : 'none'}`);
      console.log(`  Extensions (unpacked): Chrome=${report.extensions.chrome} | Firefox=${report.extensions.firefoxManifest}`);
      console.log(`  Health summary:        ${report.health.summary}`);
      if (report.installedSkills.length) {
        console.log('  Installed SKILL.md:');
        for (const s of report.installedSkills) console.log(`    - [${s.agent}] ${s.path}`);
      }
      if (report.recommendations.length) {
        console.log('\nNext steps:');
        for (const rec of report.recommendations) console.log(`  • ${rec}`);
      }
    }
    return report.ok ? 0 : 1;
  }

  if (cmd === 'doctor') {
    const report = await runSliverbackDoctor();
    const daemonCheck = await reqJson('/v1/status?readiness=1');
    report.daemon = {
      url: resolveDaemonBase(),
      running: daemonCheck.reachable,
      authenticated: daemonCheck.ok,
      ...(readDaemonInfo() ? { pid: readDaemonInfo().pid } : {}),
    };
    emitResult(report, {
      json,
      summary: (d) => [
        `${d.ok ? 'OK' : 'PROBLEMS FOUND'}  Sliverback ${readPackageVersion()} on Node ${d.node}`,
        `  git:            ${d.git || 'NOT FOUND (install git)'}`,
        `  remote helper:  ${d.gitRemoteHelper?.exists ? d.gitRemoteHelper.path : 'missing'}`,
        `  chromium:       ${d.browsers?.chromium || 'not found (set CHROME_BIN)'}`,
        `  firefox:        ${d.browsers?.firefox || 'not found (set FIREFOX_BIN)'}`,
        `  daemon:         ${d.daemon.running ? `${d.daemon.authenticated ? 'running' : 'running, but the token is rejected'} at ${d.daemon.url}` : `not running (starts automatically; or: sliverback start -d)`}`,
        `  SourceMedic:    ${d.sourcemedicUrl || 'not configured (built-in normalizer)'}`,
        `  agents:         ${(d.agents || []).map((a) => a.id).join(', ') || 'none detected'}`,
        ...(d.checks || [])
          .filter((c) => c && c.status && c.status !== 'pass' && c.status !== 'ok')
          .map((c) => `  ${String(c.status).toUpperCase()} ${c.id || c.name}: ${c.detail || ''}${c.hint ? `\n      hint: ${c.hint}` : ''}`),
      ],
    });
    return report.ok ? 0 : 1;
  }

  if (cmd === 'handoff') {
    const target = pos[0] || wsCtx?.url || wsCtx?.siteKey;
    if (!target) { console.error('Usage: sliverback handoff [siteKey-or-url] [--agent auto] [--dir <path>]'); return 2; }
    const parsed = /^https?:\/\/|^sliverback:\/\//i.test(target) ? parseSliverbackUrl(target) : { siteKey: target, targetUrl: wsCtx?.url || '' };
    const workspaceDir = getFlag(rest, '--dir', wsCtx?.root || path.resolve(parsed.siteKey));
    const res = await launchAgentHandoff({
      agent: getFlag(rest, '--agent', 'auto'),
      workspaceDir,
      siteKey: parsed.siteKey,
      url: parsed.targetUrl,
      cloneUrl: parsed.targetUrl ? `sliverback://${parsed.targetUrl.replace('://', '/')}` : '',
      task: getFlag(rest, '--task', ''),
      daemonUrl: resolveDaemonBase(),
      dryRun: hasFlag(rest, '--dry-run'),
      prepareOnly: hasFlag(rest, '--prepare-only'),
      interactive: !json && Boolean(process.stdin.isTTY && process.stdout.isTTY),
    });
    if (res.launched && res.exitCode !== undefined) return res.exitCode;
    emitResult(res, {
      json,
      summary: (d) => [
        `Prepared ${d.staged?.workspaceDir || workspaceDir} (${(d.staged?.plannedFiles || []).join(', ')}).`,
        d.launched ? `Launched ${d.name} (pid ${d.pid}).` : null,
        !d.launched && d.shellCommand ? `Start ${d.name || 'the agent'} with:\n  ${d.shellCommand}` : null,
        !d.agent || d.agent === 'auto' ? `No coding agent detected${(d.installedAgents || []).length ? '' : ' (install Claude Code, Codex, Cursor, ...)'}.` : null,
      ],
    });
    return res.ok ? 0 : 1;
  }

  if (cmd === 'extensions') {
    const sub = pos[0] || 'paths';
    if (sub === 'build') {
      return await runPassthrough(process.execPath, [path.join(PKG_ROOT, 'extensions', 'build.mjs')]);
    }
    if (sub === 'install') {
      let res;
      try {
        res = installExtensions({
          browser: getFlag(rest, '--browser', 'all'),
          extensionId: getFlag(rest, '--extension-id', ''),
          manifestDir: getFlag(rest, '--manifest-dir', ''),
          buildIfMissing: true,
        });
      } catch (err) {
        throw new CliError(String(err?.message || err), {
          exitCode: 2,
          hint: 'Usage: sliverback extensions install [--browser chrome|firefox|all] [--extension-id <32-char-id>] [--json]',
        });
      }
      emitResult(res, {
        json,
        summary: (d) => {
          const lines = [];
          if (d.chrome) {
            lines.push('Chrome / Chromium / Brave / Edge (pure Node.js native host — no Python required):');
            lines.push(`  Unpacked path:       ${d.chrome.unpackedDir}`);
            lines.push(`  Native host wrapper: ${d.chrome.wrapperPath}`);
            if (d.chrome.manifestRegistered) {
              for (const m of d.chrome.installedManifests) {
                lines.push(`  Registered [${m.browser}]: ${m.manifestPath}`);
              }
            }
            for (const step of d.chrome.steps) lines.push(`  ${step}`);
          }
          if (d.firefox) {
            if (lines.length) lines.push('');
            lines.push('Firefox:');
            lines.push(`  Manifest path:       ${d.firefox.manifestPath}`);
            for (const step of d.firefox.steps) lines.push(`  ${step}`);
          }
          return lines;
        },
      });
      return 0;
    }
    if (sub !== 'paths') {
      throw new CliError(`Unknown extensions subcommand: ${sub}`, {
        exitCode: 2,
        hint: 'Use: sliverback extensions paths | sliverback extensions install | sliverback extensions build',
      });
    }
    const info = {
      ...resolveExtensionPaths({ buildIfMissing: false }),
    };
    if (!info.built) info.hint = 'Run `sliverback extensions build` first.';
    emitResult({ ok: true, data: info }, {
      json,
      summary: (d) => [
        d.built ? 'Load unpacked:' : 'Extensions are not built yet. Run: sliverback extensions build',
        `  Chrome/Edge/Brave:  ${d.chrome}   (chrome://extensions -> Developer mode -> Load unpacked)`,
        `  Firefox:            ${d.firefoxManifest}   (about:debugging -> Load Temporary Add-on)`,
        `Packages: ${d.chromeZip}, ${d.firefoxXpi}`,
        `Zero-copy-paste pairing (pure Node, no Python): sliverback extensions install`,
        `Or run managed Chromium with the extension preloaded: sliverback open --with-extension`,
      ],
    });
    return 0;
  }

  console.error(`Unknown command: ${cmd}\n`);
  printUsage();
  return 2;
}

/** True when this file is the process entry point, including via npm's `bin` symlinks. */
function isDirectRun() {
  // Bundled into a downstream single binary (esbuild/SEA), the bundle's own entry decides what runs.
  if (process.env.SLIVERBACK_EMBEDDED_ENTRY === '1') return false;
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectRun()) {
  runCli();
}

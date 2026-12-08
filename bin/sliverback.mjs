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
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import {
  ensurePrivateDirectory,
  getSliverbackHome,
  parseSliverbackUrl,
  resolveSliverbackAuthToken,
} from '../src/sliverback_store.mjs';
import { sliverbackOwnerHeaders } from '../src/daemon_client.mjs';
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
import { exportSliverbackPatch, importSliverbackPatch } from '../src/patch_share.mjs';
import { runSliverbackSetup } from '../src/setup_onboarding.mjs';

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
  if (process.env.SLIVERBACK_DAEMON_URL) {
    return process.env.SLIVERBACK_DAEMON_URL.replace(/\/+$/, '');
  }
  const home = getSliverbackHome();
  try {
    const info = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
    if (info?.port) return `http://${info.host || '127.0.0.1'}:${info.port}`;
  } catch {}
  return `http://127.0.0.1:${process.env.SLIVERBACK_PORT || 47821}`;
}

function getFlag(args, name, fallback = '') {
  const idx = args.indexOf(name);
  if (idx < 0 || idx + 1 >= args.length) return fallback;
  return args[idx + 1];
}

function hasFlag(args, ...names) {
  return names.some((n) => args.includes(n));
}

function positionalArgs(args) {
  const valueFlags = new Set([
    '--port', '--host', '--sourcemedic-url', '--sourcemedic-api-key', '--engine',
    '--profile', '--ws-url', '--user-data-dir', '--out', '--out-dir', '--workspace',
    '--width', '--height', '--steps-json', '--agent', '--task', '--dir', '--site',
    '--daemon', '--allow', '--ca-dir', '--mode', '--cluster-mode', '--change',
    '--url-filter', '--limit', '--range', '--include-hosts', '--skill-dir',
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
    return { ok: resp.ok, status: resp.status, reachable: true, data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      reachable: false,
      data: { ok: false, error: 'daemon_unreachable', detail: String(err?.cause?.message || err?.message || err) },
    };
  }
}

async function startBackgroundDaemon({ port, host = '127.0.0.1', sourcemedicUrl = '', sourcemedicApiKey = '' } = {}) {
  const home = getSliverbackHome();
  ensurePrivateDirectory(home);
  const logPath = path.join(home, 'daemon.log');
  const logFd = fs.openSync(logPath, 'a', 0o600);
  const daemonScript = path.join(PKG_ROOT, 'src', 'sliverback_daemon.mjs');
  const env = {
    ...process.env,
    SLIVERBACK_HOME: home,
    ...(port !== undefined ? { SLIVERBACK_PORT: String(port) } : {}),
    ...(sourcemedicUrl ? { SOURCEMEDIC_URL: sourcemedicUrl } : {}),
    ...(sourcemedicApiKey ? { SOURCEMEDIC_API_KEY: sourcemedicApiKey } : {}),
  };
  const child = spawn(process.execPath, [daemonScript], {
    env,
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  child.unref();
  fs.closeSync(logFd);

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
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
  throw new Error(`Background daemon failed to become ready. Inspect ${logPath}`);
}

async function ensureDaemonRunning({ autoStart = true, sourcemedicUrl = '', sourcemedicApiKey = '' } = {}) {
  const base = resolveDaemonBase();
  const check = await reqJson('/v1/status', { daemonUrl: base });
  if (check.ok) return { daemonUrl: base, started: false, status: check.data };
  if (!autoStart) return { daemonUrl: base, started: false, status: null };
  const started = await startBackgroundDaemon({
    port: process.env.SLIVERBACK_PORT ? Number(process.env.SLIVERBACK_PORT) : 47821,
    sourcemedicUrl,
    sourcemedicApiKey,
  });
  return { daemonUrl: started.daemonUrl, started: true, pid: started.pid };
}

function stopBackgroundDaemon() {
  const home = getSliverbackHome();
  const infoPath = path.join(home, 'daemon.json');
  if (!fs.existsSync(infoPath)) return { ok: false, error: 'daemon_not_running' };
  let info;
  try { info = JSON.parse(fs.readFileSync(infoPath, 'utf8')); } catch {
    return { ok: false, error: 'invalid_daemon_json' };
  }
  const pid = Number(info?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, error: 'invalid_pid' };
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH') {
      fs.rmSync(infoPath, { force: true });
      return { ok: true, stopped: false, staleCleaned: true, pid };
    }
    return { ok: false, error: String(err?.message || err), pid };
  }
  fs.rmSync(infoPath, { force: true });
  return { ok: true, stopped: true, pid, port: info.port };
}

function runPassthrough(cmd, args, { env = process.env, cwd = process.cwd() } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit', env, cwd });
    child.on('exit', (code) => resolve(code ?? 0));
  });
}

function printUsage() {
  console.log(`Sliverback — Treat any live website as a Git remote

Daemon lifecycle:
  sliverback start [-d|--bg] [--port 47821] [--sourcemedic-url <url>]
  sliverback stop
  sliverback status [--json]

Capture, clone & heal (auto-starts daemon if needed):
  sliverback mount <url> [--heal] [--chrome] [--include-hosts h1,h2] [--sourcemedic-url <url>]
  sliverback clone <url> [dir] [--heal] [--chrome] [--include-hosts h1,h2]
  sliverback clone --from-browser [dir] [--url-filter <str>] [--include-hosts h1,h2] [--port <n>] [--ws-url <ws://...>] [--heal]
  sliverback capture-live [--merge] [--url-filter <str>] [--include-hosts h1,h2] [--port <n>] [--ws-url <ws://...>] [--heal]
  sliverback heal [siteKey] [--sourcemedic-url <url>] [--mode auto|recovered|normalized]

Browser delivery modes:
  sliverback open [url] [--engine auto|chromium|firefox] [--headless] [--no-pill] [--profile <dir>]
  sliverback attach [list] [--port <n>] [--ws-url <ws://...>] [--user-data-dir <dir>]
  sliverback proxy [start|trust-ca|pac] [--port 18777] [--allow host1,host2]

Verification, live logs & shareable patches (auto-detects site & workspace from cwd):
  sliverback logs [siteKey] [--follow|-f] [--limit 50] [--json]
  sliverback export-patch [--out <file.patch>] [--range <git-range>]
  sliverback import-patch <file.patch> [--push]
  sliverback screenshot [url] [--out <png>] [--workspace <dir>] [--engine auto|firefox|chromium]
  sliverback verify [url] [--steps-json '[...]'] [--workspace <dir>] [--out <png>]
  sliverback diff [url] [--workspace <dir>] [--out-dir <dir>]
  sliverback record [url] --out <trace.json>
  sliverback replay <trace.json> [--workspace <dir>] [--out <shot.png>]
  sliverback watch [--workspace <dir>] [--site <siteKey>]

Site lifecycle & coding-agent handoff:
  sliverback toggle [siteKey] [--on|--off]
  sliverback changes [siteKey] [--json]
  sliverback rollback [siteKey] [--change <id>]
  sliverback rollback-publication [siteKey]
  sliverback purge [siteKey] --yes
  sliverback handoff [siteKey-or-url] [--agent claude-code|codex|antigravity|auto] [--task "..."] [--dir <path>] [--dry-run|--prepare-only]
  sliverback agents [--json]
  sliverback setup [--install-skill] [--skill-dir <dir>] [--sourcemedic-url <url>] [--json]
  sliverback doctor [--json]
  sliverback extensions [paths|build]
`);
}

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  const asJson = hasFlag(rest, '--json');
  const noAutoStart = hasFlag(rest, '--no-auto-start');
  const pos = positionalArgs(rest);
  const wsCtx = detectWorkspaceContext();

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printUsage();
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

    const daemon = createSliverbackDaemon({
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
      console.log(`  Auth token:  ${info.tokenPath}`);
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
    const out = stopBackgroundDaemon();
    console.log(JSON.stringify(out, null, 2));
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
    const d = res.data;
    console.log(`Sliverback daemon: http://127.0.0.1:${d.port} (${d.sites?.length || 0} mounted sites, ${d.sseClients || 0} live clients)`);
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
    console.log(JSON.stringify(res.data, null, 2));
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
      console.log(JSON.stringify({ ...capRes.data, dynamicChunksCount: snap.dynamicChunksCount }, null, 2));
      return capRes.ok ? 0 : 1;
    } finally {
      await attached.close();
    }
  }

  if (cmd === 'clone') {
    const fromBrowser = hasFlag(rest, '--from-browser');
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
        if (!capRes.ok) { console.error(JSON.stringify(capRes.data, null, 2)); return 1; }
        targetUrl = capRes.data.url || snap.url;
        siteKey = capRes.data.siteKey;
        targetDir = pos[0] || siteKey;
      } finally {
        await attached.close();
      }
    } else {
      const rawUrl = pos[0];
      if (!rawUrl) { console.error('Usage: sliverback clone <url> [dir] [--heal] [--chrome] | sliverback clone --from-browser [dir]'); return 2; }
      const parsed = parseSliverbackUrl(rawUrl);
      targetUrl = parsed.targetUrl;
      siteKey = parsed.siteKey;
      targetDir = pos[1] || siteKey;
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
      if (daemonRes.reachable && !daemonRes.ok) {
        console.error(JSON.stringify(daemonRes.data, null, 2));
        return 1;
      }
    }

    const cloneUrl = `sliverback://${targetUrl.replace('://', '/')}`;
    const env = {
      ...process.env,
      PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
      SLIVERBACK_DAEMON_URL: ensured.daemonUrl,
    };
    const code = await runPassthrough('git', ['clone', cloneUrl, targetDir], { env });
    if (code === 0 && !asJson) {
      console.error(`\nNext steps:\n  cd ${targetDir}\n  sliverback open       # view live site with auto-reload\n  git commit -am "..." && git push origin main\n`);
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
    console.log(JSON.stringify(res.data, null, 2));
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
      profileDir,
      daemonUrl: ensured.daemonUrl,
      daemonToken,
      onLog: (ev) => {
        if (!asJson) process.stderr.write(`[sliverback:${ev.event}] ${ev.url || ev.siteKey || ''}\n`);
      },
    });
    if (asJson) {
      console.log(JSON.stringify({
        ok: true,
        engine: session.engine,
        pid: session.pid,
        profileDir: session.profileDir,
        wsUrl: session.wsUrl || null,
        url,
      }, null, 2));
    } else {
      console.log(`Opened managed ${session.engine} session (pid ${session.pid}) -> ${url}`);
      console.log(`  Profile: ${session.profileDir}`);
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
    const limit = Number(getFlag(rest, '--limit', '50'));
    const daemonUrl = getFlag(rest, '--daemon', resolveDaemonBase());
    const qs = new URLSearchParams({ limit: String(limit) });
    if (siteKey) qs.set('siteKey', siteKey);
    const res = await reqJson(`/v1/logs?${qs.toString()}`, { daemonUrl });
    if (!res.ok) {
      console.error(JSON.stringify(res.data, null, 2));
      return 1;
    }
    if (!hasFlag(rest, '-f', '--follow')) {
      if (asJson) {
        console.log(JSON.stringify(res.data, null, 2));
      } else {
        for (const e of res.data.logs || []) {
          console.log(`[${e.timestamp}] [${e.kind}] ${e.message}${e.hint ? `\n  hint: ${e.hint}` : ''}`);
        }
        if (!(res.data.logs || []).length) console.log('(no browser errors or warnings recorded yet)');
      }
      return 0;
    }
    // Live-follow SSE `browser_log` stream
    const token = resolveSliverbackAuthToken();
    const ctrl = new AbortController();
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => ctrl.abort());
    try {
      const resp = await fetch(`${daemonUrl}/v1/events`, {
        headers: token ? { 'X-Sliverback-Token': token } : {},
        signal: ctrl.signal,
      });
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
            const e = JSON.parse(dataStr);
            if (siteKey && e.siteKey && e.siteKey !== siteKey) continue;
            if (asJson) console.log(JSON.stringify(e));
            else console.log(`[${e.timestamp}] [${e.kind}] ${e.message}${e.hint ? `\n  hint: ${e.hint}` : ''}`);
          }
        }
      }
    } catch {}
    return 0;
  }

  if (cmd === 'export-patch') {
    const workspaceDir = getFlag(rest, '--workspace', wsCtx?.root || process.cwd());
    const outPath = getFlag(rest, '--out', '');
    const range = getFlag(rest, '--range', '');
    const res = exportSliverbackPatch({ workspaceDir, outPath, range });
    if (asJson || outPath) {
      const { patch: _p, ...summary } = res;
      console.log(JSON.stringify(summary, null, 2));
    } else if (res.ok) {
      process.stdout.write(res.patch);
    } else {
      console.error(JSON.stringify(res, null, 2));
    }
    return res.ok ? 0 : 1;
  }

  if (cmd === 'import-patch') {
    const patchPath = pos[0];
    if (!patchPath) { console.error('Usage: sliverback import-patch <file.patch> [--workspace <dir>] [--push]'); return 2; }
    const workspaceDir = getFlag(rest, '--workspace', wsCtx?.root || process.cwd());
    const push = hasFlag(rest, '--push');
    const env = { ...process.env, PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}` };
    const res = importSliverbackPatch({ patchPath, workspaceDir, push, env });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'screenshot' || cmd === 'verify') {
    const url = pos[0] || wsCtx?.url;
    if (!url) { console.error(`Usage: sliverback ${cmd} [url] [--workspace <dir>] [--out <png>]`); return 2; }
    let steps = [];
    const stepsRaw = getFlag(rest, '--steps-json', '');
    if (stepsRaw) steps = JSON.parse(stepsRaw);
    const workspaceDir = getFlag(rest, '--workspace', wsCtx?.root || '') || undefined;
    const res = await runHeadlessAgentSession({
      url,
      engine: getFlag(rest, '--engine', 'auto'),
      workspaceDir,
      screenshotPath: getFlag(rest, '--out', '') || undefined,
      width: Number(getFlag(rest, '--width', '1280')),
      height: Number(getFlag(rest, '--height', '800')),
      steps,
    });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'diff') {
    const url = pos[0] || wsCtx?.url;
    const workspaceDir = getFlag(rest, '--workspace', wsCtx?.root || '.');
    if (!url) { console.error('Usage: sliverback diff [url] [--workspace <dir>] [--out-dir <dir>]'); return 2; }
    const res = await runVisualDiffCheck({
      url,
      workspaceDir,
      outDir: getFlag(rest, '--out-dir', path.join(os.tmpdir(), 'sliverback-diff')),
      engine: getFlag(rest, '--engine', 'auto'),
    });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'record') {
    const url = pos[0] || wsCtx?.url;
    const outPath = getFlag(rest, '--out', 'trace.json');
    if (!url) { console.error('Usage: sliverback record [url] --out <trace.json>'); return 2; }
    const res = await recordSiteTrace({ url, outPath, engine: getFlag(rest, '--engine', 'auto') });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'replay') {
    const tracePath = pos[0];
    if (!tracePath) { console.error('Usage: sliverback replay <trace.json> [--workspace <dir>] [--out <png>]'); return 2; }
    const res = await replaySiteTrace({
      tracePath,
      workspaceDir: getFlag(rest, '--workspace', wsCtx?.root || '') || undefined,
      screenshotPath: getFlag(rest, '--out', '') || undefined,
      engine: getFlag(rest, '--engine', 'auto'),
    });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'watch') {
    const workspaceDir = getFlag(rest, '--workspace', wsCtx?.root || process.cwd());
    const siteKey = getFlag(rest, '--site', wsCtx?.siteKey || '');
    const daemonUrl = getFlag(rest, '--daemon', resolveDaemonBase());
    const watcher = await startWorkspaceWatch({ workspaceDir, siteKey, daemonUrl });
    console.log(`Watching ${workspaceDir} -> live preview on ${daemonUrl} (Ctrl+C to stop)`);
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
    console.log(JSON.stringify(res.data, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'changes') {
    const siteKey = pos[0] || wsCtx?.siteKey;
    if (!siteKey) { console.error('Usage: sliverback changes [siteKey] [--json]'); return 2; }
    const res = await reqJson(`/v1/changes?siteKey=${encodeURIComponent(siteKey)}`);
    console.log(JSON.stringify(res.data, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'rollback') {
    const siteKey = pos[0] || wsCtx?.siteKey;
    if (!siteKey) { console.error('Usage: sliverback rollback [siteKey] [--change <id>]'); return 2; }
    const res = await reqJson('/v1/changes/rollback', {
      method: 'POST',
      body: { siteKey, changeId: getFlag(rest, '--change', '') || undefined },
    });
    console.log(JSON.stringify(res.data, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'rollback-publication') {
    const siteKey = pos[0] || wsCtx?.siteKey;
    if (!siteKey) { console.error('Usage: sliverback rollback-publication [siteKey]'); return 2; }
    const res = await reqJson('/v1/sites/rollback-publication', { method: 'POST', body: { siteKey } });
    console.log(JSON.stringify(res.data, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'purge') {
    const siteKey = pos[0] || wsCtx?.siteKey;
    if (!siteKey || !hasFlag(rest, '--yes')) {
      console.error('Usage: sliverback purge [siteKey] --yes');
      return 2;
    }
    const res = await reqJson('/v1/sites/purge', { method: 'POST', body: { siteKey } });
    console.log(JSON.stringify(res.data, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'agents') {
    console.log(JSON.stringify(detectInstalledAgents(), null, 2));
    return 0;
  }

  if (cmd === 'setup') {
    const report = await runSliverbackSetup({
      installSkill: hasFlag(rest, '--install-skill'),
      skillDir: getFlag(rest, '--skill-dir', ''),
      sourcemedicUrl: getFlag(rest, '--sourcemedic-url', process.env.SOURCEMEDIC_URL || ''),
      sourcemedicApiKey: getFlag(rest, '--sourcemedic-api-key', process.env.SOURCEMEDIC_API_KEY || ''),
    });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('Sliverback Setup Check:');
      console.log(`  git-remote-sliverback: ${report.gitHelper.ok ? `OK (${report.gitHelper.path})` : 'NOT ON PATH'}`);
      console.log(`  SourceMedic backend:   ${report.sourcemedic.configured ? (report.sourcemedic.healthy ? `OK (${report.sourcemedic.baseUrl})` : `UNREACHABLE (${report.sourcemedic.detail})`) : 'not configured (built-in AST normalizer active)'}`);
      console.log(`  Chromium:              ${report.browsers.chromium || 'not found'}`);
      console.log(`  Firefox:               ${report.browsers.firefox || 'not found'}`);
      console.log(`  Detected agents:       ${report.agents.length ? report.agents.map((a) => a.id).join(', ') : 'none'}`);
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
    console.log(JSON.stringify(report, null, 2));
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
    });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'extensions') {
    const sub = pos[0] || 'paths';
    if (sub === 'build') {
      return await runPassthrough(process.execPath, [path.join(PKG_ROOT, 'extensions', 'build.mjs')]);
    }
    const info = {
      firefox: path.join(PKG_ROOT, 'extensions', 'firefox'),
      chrome: path.join(PKG_ROOT, 'extensions', 'chrome'),
      privacyPolicy: path.join(PKG_ROOT, 'extensions', 'PRIVACY.md'),
      chromeNativeHostInstaller: path.join(PKG_ROOT, 'extensions', 'chrome', 'native-host', 'install_native_host.py'),
      distFirefox: path.join(PKG_ROOT, 'extensions', 'dist', 'firefox'),
      distChrome: path.join(PKG_ROOT, 'extensions', 'dist', 'chrome'),
      firefoxXpi: path.join(PKG_ROOT, 'extensions', 'dist', 'sliverback-firefox.xpi'),
      chromeZip: path.join(PKG_ROOT, 'extensions', 'dist', 'sliverback-chrome.zip'),
    };
    console.log(JSON.stringify(info, null, 2));
    return 0;
  }

  console.error(`Unknown command: ${cmd}\n`);
  printUsage();
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(String(err?.stack || err));
    process.exitCode = 1;
  });
}

#!/usr/bin/env node
/**
 * Sliverback CLI — Treat any live website as a Git remote.
 *
 * Designed to be equally ergonomic for humans and coding agents (Claude Code, Codex,
 * Antigravity, Cursor, Aider) via crisp subcommands and `--json` output.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import {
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
import { startWorkspaceWatcher } from '../src/workspace_watcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(PKG_ROOT, 'bin');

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

function hasFlag(args, name) {
  return args.includes(name);
}

function positionalArgs(args) {
  const valueFlags = new Set([
    '--port', '--host', '--sourcemedic-url', '--sourcemedic-api-key', '--engine',
    '--profile', '--ws-url', '--user-data-dir', '--out', '--out-dir', '--workspace',
    '--width', '--height', '--steps-json', '--agent', '--task', '--dir', '--site',
    '--daemon', '--allow', '--ca-dir', '--mode', '--cluster-mode', '--change',
  ]);
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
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

function runPassthrough(cmd, args, { env = process.env, cwd = process.cwd() } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit', env, cwd });
    child.on('exit', (code) => resolve(code ?? 0));
  });
}

function printUsage() {
  console.log(`Sliverback — Treat any live website as a Git remote

Usage:
  sliverback start [--port 47821] [--sourcemedic-url <url>]
  sliverback status [--json]
  sliverback mount <url> [--heal] [--chrome] [--sourcemedic-url <url>]
  sliverback clone <url> [dir] [--heal] [--chrome]
  sliverback heal <siteKey> [--sourcemedic-url <url>] [--mode auto|recovered|normalized]

Browser delivery modes:
  sliverback open [url] [--engine auto|chromium|firefox] [--headless] [--profile <dir>]
  sliverback attach [--port <n>] [--ws-url <ws://...>] [--user-data-dir <dir>]
  sliverback proxy [start|trust-ca|pac] [--port 18777] [--allow host1,host2]

Verification & workspace tools (CLI-first for humans & coding agents):
  sliverback screenshot <url> [--out <png>] [--workspace <dir>] [--engine auto|firefox|chromium]
  sliverback verify <url> [--steps-json '[...]'] [--workspace <dir>] [--out <png>]
  sliverback diff <url> --workspace <dir> [--out-dir <dir>]
  sliverback record <url> --out <trace.json>
  sliverback replay <trace.json> [--workspace <dir>] [--out <shot.png>]
  sliverback watch [--workspace <dir>] [--site <siteKey>]

Site lifecycle & coding-agent handoff:
  sliverback toggle <siteKey> [--on|--off]
  sliverback changes <siteKey> [--json]
  sliverback rollback <siteKey> [--change <id>]
  sliverback rollback-publication <siteKey>
  sliverback purge <siteKey> --yes
  sliverback handoff <siteKey-or-url> [--agent claude-code|codex|antigravity|auto] [--task "..."] [--dir <path>] [--dry-run|--prepare-only]
  sliverback agents [--json]
  sliverback doctor [--json]
  sliverback extensions [paths|build]
`);
}

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  const asJson = hasFlag(rest, '--json');
  const pos = positionalArgs(rest);

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printUsage();
    return 0;
  }

  if (cmd === 'start') {
    const port = Number(getFlag(rest, '--port', process.env.SLIVERBACK_PORT || '47821'));
    const host = getFlag(rest, '--host', '127.0.0.1');
    const sourcemedicUrl = getFlag(rest, '--sourcemedic-url', process.env.SOURCEMEDIC_URL || '');
    const sourcemedicApiKey = getFlag(rest, '--sourcemedic-api-key', process.env.SOURCEMEDIC_API_KEY || '');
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
      console.log(`  Store:      ${daemon.storeDir}`);
      console.log(`  Auth token: ${info.tokenPath}`);
      if (sourcemedicUrl) console.log(`  SourceMedic: ${sourcemedicUrl}`);
    }
    await new Promise((resolve) => {
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.once(sig, () => daemon.stop().then(resolve));
      }
    });
    return 0;
  }

  if (cmd === 'status') {
    const res = await reqJson('/v1/status');
    if (asJson) {
      console.log(JSON.stringify(res.data, null, 2));
      return res.ok ? 0 : 1;
    }
    if (!res.reachable) {
      console.error(`Sliverback daemon is not running (${res.data.detail}). Start it with: sliverback start`);
      return 1;
    }
    const d = res.data;
    console.log(`Sliverback daemon: http://127.0.0.1:${d.port} (${d.sites?.length || 0} mounted sites, ${d.sseClients || 0} live clients)`);
    console.log(`SourceMedic: ${d.sourcemedic?.configured ? d.sourcemedic.baseUrl : 'not configured (using built-in normalizer; set SOURCEMEDIC_URL to enable)'}`);
    for (const s of d.sites || []) {
      console.log(`  - ${s.siteKey} [${s.enabled ? 'active' : 'paused'}] (${s.overrideCount} overrides) -> ${s.cloneUrl}`);
    }
    return 0;
  }

  if (cmd === 'mount') {
    const url = pos[0];
    if (!url) { console.error('Usage: sliverback mount <url> [--heal] [--chrome]'); return 2; }
    const res = await reqJson('/v1/capture', {
      method: 'POST',
      body: {
        url,
        useChrome: hasFlag(rest, '--chrome'),
        heal: hasFlag(rest, '--heal'),
        sourcemedicUrl: getFlag(rest, '--sourcemedic-url', ''),
        sourcemedicApiKey: getFlag(rest, '--sourcemedic-api-key', ''),
      },
    });
    console.log(JSON.stringify(res.data, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'clone') {
    const rawUrl = pos[0];
    if (!rawUrl) { console.error('Usage: sliverback clone <url> [dir] [--heal] [--chrome]'); return 2; }
    const parsed = parseSliverbackUrl(rawUrl);
    const targetDir = pos[1] || parsed.siteKey;
    const daemonRes = await reqJson('/v1/capture', {
      method: 'POST',
      body: {
        url: parsed.targetUrl,
        useChrome: hasFlag(rest, '--chrome'),
        heal: hasFlag(rest, '--heal'),
        sourcemedicUrl: getFlag(rest, '--sourcemedic-url', ''),
        sourcemedicApiKey: getFlag(rest, '--sourcemedic-api-key', ''),
      },
    });
    if (!daemonRes.reachable) {
      // Allow offline direct git clone without daemon running
    } else if (!daemonRes.ok) {
      console.error(JSON.stringify(daemonRes.data, null, 2));
      return 1;
    }
    const cloneUrl = `sliverback://${parsed.targetUrl.replace('://', '/')}`;
    const env = {
      ...process.env,
      PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
    };
    return await runPassthrough('git', ['clone', cloneUrl, targetDir], { env });
  }

  if (cmd === 'heal') {
    const siteKey = pos[0];
    if (!siteKey) { console.error('Usage: sliverback heal <siteKey> [--sourcemedic-url <url>]'); return 2; }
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
    const url = pos[0] || 'about:blank';
    const engine = getFlag(rest, '--engine', 'auto');
    const headless = hasFlag(rest, '--headless');
    const profileDir = getFlag(rest, '--profile', '');
    const daemonUrl = getFlag(rest, '--daemon', resolveDaemonBase());
    const daemonToken = resolveSliverbackAuthToken();
    const session = await openManagedBrowser({
      url,
      engine,
      headless,
      profileDir,
      daemonUrl,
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
        note: session.note || null,
      }, null, 2));
    } else {
      console.log(`Opened managed ${session.engine} session (pid ${session.pid})`);
      console.log(`  Profile: ${session.profileDir}`);
      if (session.wsUrl) console.log(`  CDP:     ${session.wsUrl}`);
      if (session.note) console.log(`  Note:    ${session.note}`);
      console.log('Watching for git push live reloads. Press Ctrl+C to close.');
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
    const daemonUrl = getFlag(rest, '--daemon', resolveDaemonBase());
    const daemonToken = resolveSliverbackAuthToken();
    try {
      const attached = await attachToRunningChrome({
        wsUrl,
        port,
        userDataDir,
        daemonUrl,
        daemonToken,
        onLog: (ev) => {
          if (!asJson) process.stderr.write(`[sliverback:attach:${ev.event}] ${ev.url || ev.siteKey || ''}\n`);
        },
      });
      if (asJson) {
        console.log(JSON.stringify({ ok: true, wsUrl: attached.wsUrl, source: attached.source, targets: attached.controller.listTargets() }, null, 2));
      } else {
        console.log(`Attached to running Chrome via ${attached.source} (${attached.wsUrl})`);
        console.log(`  Armed targets: ${attached.controller.attachedCount}`);
        console.log('Live overrides and SSE auto-reload active. Press Ctrl+C to detach.');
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

  if (cmd === 'screenshot' || cmd === 'verify') {
    const url = pos[0];
    if (!url) { console.error(`Usage: sliverback ${cmd} <url> [--workspace <dir>] [--out <png>]`); return 2; }
    let steps = [];
    const stepsRaw = getFlag(rest, '--steps-json', '');
    if (stepsRaw) steps = JSON.parse(stepsRaw);
    const res = await runHeadlessAgentSession({
      url,
      engine: getFlag(rest, '--engine', 'auto'),
      workspaceDir: getFlag(rest, '--workspace', '') || undefined,
      screenshotOut: getFlag(rest, '--out', '') || undefined,
      width: Number(getFlag(rest, '--width', '1280')),
      height: Number(getFlag(rest, '--height', '800')),
      steps,
    });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'diff') {
    const url = pos[0];
    const workspaceDir = getFlag(rest, '--workspace', '.');
    if (!url) { console.error('Usage: sliverback diff <url> --workspace <dir> [--out-dir <dir>]'); return 2; }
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
    const url = pos[0];
    const outPath = getFlag(rest, '--out', 'trace.json');
    if (!url) { console.error('Usage: sliverback record <url> --out <trace.json>'); return 2; }
    const res = await recordSiteTrace({ url, outPath, engine: getFlag(rest, '--engine', 'auto') });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'replay') {
    const tracePath = pos[0];
    if (!tracePath) { console.error('Usage: sliverback replay <trace.json> [--workspace <dir>] [--out <png>]'); return 2; }
    const res = await replaySiteTrace({
      tracePath,
      workspaceDir: getFlag(rest, '--workspace', '') || undefined,
      screenshotOut: getFlag(rest, '--out', '') || undefined,
      engine: getFlag(rest, '--engine', 'auto'),
    });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'watch') {
    const workspaceDir = getFlag(rest, '--workspace', process.cwd());
    const siteKey = getFlag(rest, '--site', '');
    const daemonUrl = getFlag(rest, '--daemon', resolveDaemonBase());
    const watcher = await startWorkspaceWatcher({ workspaceDir, siteKey, daemonUrl });
    console.log(`Watching ${workspaceDir} -> live preview on ${daemonUrl} (Ctrl+C to stop)`);
    await new Promise((resolve) => {
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.once(sig, () => watcher.stop().then(resolve));
      }
    });
    return 0;
  }

  if (cmd === 'toggle') {
    const siteKey = pos[0];
    if (!siteKey) { console.error('Usage: sliverback toggle <siteKey> [--on|--off]'); return 2; }
    const enabled = hasFlag(rest, '--on') ? true : (hasFlag(rest, '--off') ? false : undefined);
    const res = await reqJson('/v1/toggle', { method: 'POST', body: { siteKey, ...(enabled !== undefined ? { enabled } : {}) } });
    console.log(JSON.stringify(res.data, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'changes') {
    const siteKey = pos[0];
    if (!siteKey) { console.error('Usage: sliverback changes <siteKey> [--json]'); return 2; }
    const res = await reqJson(`/v1/changes?siteKey=${encodeURIComponent(siteKey)}`);
    console.log(JSON.stringify(res.data, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'rollback') {
    const siteKey = pos[0];
    if (!siteKey) { console.error('Usage: sliverback rollback <siteKey> [--change <id>]'); return 2; }
    const res = await reqJson('/v1/changes/rollback', {
      method: 'POST',
      body: { siteKey, changeId: getFlag(rest, '--change', '') || undefined },
    });
    console.log(JSON.stringify(res.data, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'rollback-publication') {
    const siteKey = pos[0];
    if (!siteKey) { console.error('Usage: sliverback rollback-publication <siteKey>'); return 2; }
    const res = await reqJson('/v1/sites/rollback-publication', { method: 'POST', body: { siteKey } });
    console.log(JSON.stringify(res.data, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'purge') {
    const siteKey = pos[0];
    if (!siteKey || !hasFlag(rest, '--yes')) {
      console.error('Usage: sliverback purge <siteKey> --yes');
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

  if (cmd === 'doctor') {
    const report = await runSliverbackDoctor();
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  if (cmd === 'handoff') {
    const target = pos[0];
    if (!target) { console.error('Usage: sliverback handoff <siteKey-or-url> [--agent auto] [--dir <path>]'); return 2; }
    const parsed = /^https?:\/\/|^sliverback:\/\//i.test(target) ? parseSliverbackUrl(target) : { siteKey: target, targetUrl: '' };
    const workspaceDir = getFlag(rest, '--dir', path.resolve(parsed.siteKey));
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
      chromeNativeHostInstaller: path.join(PKG_ROOT, 'extensions', 'chrome', 'native-host', 'install_native_host.py'),
      distFirefox: path.join(PKG_ROOT, 'extensions', 'dist', 'firefox'),
      distChrome: path.join(PKG_ROOT, 'extensions', 'dist', 'chrome'),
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

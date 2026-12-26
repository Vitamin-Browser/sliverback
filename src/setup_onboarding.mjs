/**
 * First-Run Onboarding & Agent Skill Installer (`sliverback setup`).
 *
 * Verifies:
 *   1. `git-remote-sliverback` availability on `PATH` (with exact fix command if missing).
 *   2. `@vitamin-browser/sourcemedic` backend reachability (if `SOURCEMEDIC_URL` is configured).
 *   3. Installed browsers (Chromium/Chrome + Firefox) and coding agents.
 *   4. Optional installation of Sliverback's `SKILL.md` into coding-agent skill directories.
 *
 * Also hosts `runSliverbackDoctor` (`sliverback doctor`): a list of pass/warn/fail checks that
 * embedders extend with `extraChecks` instead of writing their own doctor.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectInstalledAgents, findBinaryInPath } from './agent_handoff.mjs';
import { agentConnection, connectAgents } from './agent_kit.mjs';
import { discoverBrowserBinaries } from './browser_driver.mjs';
import { resolveExtensionPaths } from './extensions_installer.mjs';
import { getSliverbackHome, resolveSliverbackAuthToken } from './sliverback_store.mjs';
import { loadSourceMedic, resolveSourceMedicConfig } from './sourcemedic_bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(PKG_ROOT, 'bin');
const SKILL_SRC = path.join(PKG_ROOT, 'skills', 'sliverback', 'SKILL.md');

function defaultSkillTargetsForAgents(detectedIds = [], homeDir = os.homedir()) {
  const map = {
    'claude-code': path.join(homeDir, '.claude', 'skills', 'sliverback', 'SKILL.md'),
    codex: path.join(homeDir, '.codex', 'skills', 'sliverback', 'SKILL.md'),
    antigravity: path.join(homeDir, '.agents', 'skills', 'sliverback', 'SKILL.md'),
    cursor: path.join(homeDir, '.cursor', 'skills', 'sliverback', 'SKILL.md'),
  };
  const targets = [];
  for (const id of detectedIds) {
    if (map[id]) targets.push({ agent: id, path: map[id] });
  }
  if (!targets.length) {
    targets.push({ agent: 'agents', path: path.join(homeDir, '.agents', 'skills', 'sliverback', 'SKILL.md') });
  }
  return targets;
}

export async function runSliverbackSetup({
  installSkill = false,
  skillDir = '',
  sourcemedicUrl = '',
  sourcemedicApiKey = '',
  env = process.env,
  homeDir = os.homedir(),
  storeDir = null,
} = {}) {
  const resolvedHomeDir = path.resolve(homeDir || env.HOME || env.USERPROFILE || os.homedir());
  const home = storeDir
    ? path.resolve(storeDir)
    : (env.SLIVERBACK_HOME ? path.resolve(env.SLIVERBACK_HOME) : path.join(resolvedHomeDir, '.sliverback'));
  const gitHelperPath = findBinaryInPath(['git-remote-sliverback'], { env }) || '';
  const gitHelperOk = Boolean(gitHelperPath);

  const smCfg = resolveSourceMedicConfig({
    baseUrl: sourcemedicUrl || env.SOURCEMEDIC_URL || '',
    apiKey: sourcemedicApiKey || env.SOURCEMEDIC_API_KEY || '',
  });
  const sourcemedic = {
    configured: Boolean(smCfg.baseUrl),
    baseUrl: smCfg.baseUrl || null,
    healthy: false,
    detail: smCfg.baseUrl ? '' : 'Not configured (using built-in AST normalizer). Set SOURCEMEDIC_URL to enable AI deobfuscation.',
  };
  if (smCfg.baseUrl) {
    try {
      const { createClient } = await loadSourceMedic();
      const client = createClient({
        baseUrl: smCfg.baseUrl,
        apiKey: smCfg.apiKey || undefined,
        timeoutMs: 5000,
      });
      const health = await client.health();
      sourcemedic.healthy = Boolean(health && (health.ok !== false));
      sourcemedic.health = health;
      sourcemedic.detail = 'Reachable';
    } catch (err) {
      sourcemedic.healthy = false;
      sourcemedic.detail = `Configured at ${smCfg.baseUrl} but unreachable: ${String(err?.message || err)}`;
    }
  }

  const { chromium: chromeBin, firefox: firefoxBin } = discoverBrowserBinaries(env);
  const agents = detectInstalledAgents({ env, homeDir: resolvedHomeDir });
  const detectedIds = (agents.installed || []).map((a) => a.id);


  const extPaths = resolveExtensionPaths({ buildIfMissing: false });
  const extensions = {
    built: extPaths.built,
    chrome: extPaths.chrome,
    firefox: extPaths.firefox,
    firefoxManifest: extPaths.firefoxManifest,
    chromeZip: extPaths.chromeZip,
    firefoxXpi: extPaths.firefoxXpi,
    releasesUrl: extPaths.releasesUrl,
  };

  const installedSkills = [];
  let agentConn = agentConnection({ homeDir: resolvedHomeDir, env });
  if (skillDir) {
    if (!fs.existsSync(SKILL_SRC)) {
      throw new Error(`Bundled SKILL.md not found at ${SKILL_SRC}`);
    }
    const content = fs.readFileSync(SKILL_SRC, 'utf8');
    const target = { agent: 'custom', path: path.join(path.resolve(skillDir), 'sliverback', 'SKILL.md') };
    fs.mkdirSync(path.dirname(target.path), { recursive: true });
    fs.writeFileSync(target.path, content, 'utf8');
    installedSkills.push(target);
  } else if (installSkill) {
    agentConn = connectAgents({ homeDir: resolvedHomeDir, env });
    for (const f of agentConn.files || []) {
      if (f.kind === 'skill' && ['current', 'outdated'].includes(f.state)) {
        installedSkills.push({ agent: (f.agents || ['agents'])[0], path: f.file });
      }
    }
  }

  const caCertPath = path.join(home, 'ca', 'ca.crt');
  const recommendations = [];
  if (!gitHelperOk) {
    recommendations.push(`Add git-remote-sliverback to PATH: export PATH="${BIN_DIR}:$PATH" (or run \`npm link\` in ${PKG_ROOT})`);
  }
  if (!sourcemedic.configured) {
    recommendations.push('Optional: set SOURCEMEDIC_URL=https://... to enable SourceMedic AI identifier recovery.');
  } else if (!sourcemedic.healthy) {
    recommendations.push(`Check your SourceMedic backend at ${sourcemedic.baseUrl}: ${sourcemedic.detail}`);
  }
  if (!chromeBin && !firefoxBin) {
    recommendations.push('Install Google Chrome/Chromium or Firefox 145+ to use `sliverback open`.');
  }
  if (!installSkill && !skillDir && !agentConn.connected) {
    recommendations.push('Run `sliverback connect` (or `sliverback setup --install-skill`) to install the Sliverback skill & CLI launchers for your coding agents.');
  }

  const healthChecks = [
    { id: 'git_helper', ok: gitHelperOk, detail: gitHelperOk ? gitHelperPath : 'not on PATH' },
    { id: 'browsers', ok: Boolean(chromeBin || firefoxBin), detail: [chromeBin ? 'chromium' : null, firefoxBin ? 'firefox' : null].filter(Boolean).join(', ') || 'none' },
    { id: 'extensions', ok: extensions.built, detail: extensions.built ? 'bundled dist ready' : 'not built' },
  ];
  const passCount = healthChecks.filter((c) => c.ok).length;

  return {
    ok: gitHelperOk || Boolean(chromeBin || firefoxBin),
    gitHelper: {
      ok: gitHelperOk,
      path: gitHelperPath || null,
      bundledBinDir: BIN_DIR,
    },
    sourcemedic,
    extensions,
    browsers: {
      chromium: chromeBin || null,
      firefox: firefoxBin || null,
    },
    agents: agents.installed || [],
    agentConnection: agentConn,
    installedSkills,
    storeDir: home,
    localCaExists: fs.existsSync(caCertPath),
    health: {
      ok: passCount === healthChecks.length,
      passed: passCount,
      total: healthChecks.length,
      checks: healthChecks,
      summary: `${passCount}/${healthChecks.length} checks ready`,
    },
    recommendations,
  };
}

function readOwnNodeEngines() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'))?.engines?.node || '';
  } catch {
    return '';
  }
}

function parseVersion(raw) {
  const parts = String(raw || '').replace(/^v/, '').split('.');
  return [0, 1, 2].map((i) => (parts[i] === undefined || /^[x*]$/i.test(parts[i]) ? null : Number.parseInt(parts[i], 10) || 0));
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/**
 * Minimal semver range check for `engines.node`-style ranges: `||` alternatives of
 * space-separated comparators (`^`, `~`, `>=`, `>`, `<=`, `<`, `=`, bare or `x`-wildcard versions).
 */
export function satisfiesNodeRange(version, range) {
  const v = parseVersion(version);
  const text = String(range || '').trim();
  if (!text || text === '*') return true;
  return text.split('||').some((alt) => alt.trim().split(/\s+/).filter(Boolean).every((cmp) => {
    const m = cmp.match(/^(\^|~|>=|<=|>|<|=)?v?(.+)$/);
    if (!m) return false;
    const op = m[1] || '';
    const want = parseVersion(m[2]);
    const lower = want.map((n) => n ?? 0);
    if (op === '>=') return compareVersions(v, lower) >= 0;
    if (op === '>') return compareVersions(v, lower) > 0;
    if (op === '<=') return compareVersions(v, lower) <= 0;
    if (op === '<') return compareVersions(v, lower) < 0;
    if (compareVersions(v, lower) < 0) return false;
    // Upper bound: `^` locks the first non-zero part, `~` and bare/`=` lock what was specified.
    let lockLen;
    if (op === '^') lockLen = lower[0] > 0 || want[1] === null ? 1 : lower[1] > 0 || want[2] === null ? 2 : 3;
    else if (op === '~') lockLen = want[1] === null ? 1 : 2;
    else lockLen = want.filter((n) => n !== null).length;
    for (let i = 0; i < lockLen; i++) if (v[i] !== lower[i]) return false;
    return true;
  }));
}

function normalizeCheck(raw, fallbackId) {
  const status = ['pass', 'warn', 'fail'].includes(raw?.status)
    ? raw.status
    : raw?.ok === false ? (raw.level === 'warn' || raw.severity === 'warn' ? 'warn' : 'fail') : 'pass';
  return { ...raw, id: String(raw?.id || fallbackId), status, ok: status === 'pass', detail: String(raw?.detail ?? '') };
}

async function probeDaemon(daemonUrl, token, startCommand) {
  const headers = token ? { 'X-Sliverback-Token': token } : {};
  try {
    const res = await fetch(`${daemonUrl}/v1/status`, { headers, signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      let sites = 0;
      try { const data = await res.json(); sites = Array.isArray(data?.sites) ? data.sites.length : 0; } catch {}
      return { id: 'sliverback_daemon', status: 'pass', detail: `Daemon reachable at ${daemonUrl} (${sites} mounted site(s), auth=${token ? 'token' : 'open'})` };
    }
    const authProblem = res.status === 401 || res.status === 403;
    return {
      id: 'sliverback_daemon',
      status: 'warn',
      detail: `Daemon at ${daemonUrl} returned HTTP ${res.status}`,
      hint: authProblem ? 'Check SLIVERBACK_AUTH_TOKEN or ~/.sliverback/daemon.token (`sliverback token`).' : `Restart it (${startCommand}).`,
    };
  } catch (err) {
    return {
      id: 'sliverback_daemon',
      status: 'warn',
      detail: `Daemon not reachable at ${daemonUrl} (${String(err?.message || err).slice(0, 120)})`,
      hint: `Start it: ${startCommand}`,
    };
  }
}

/**
 * Environment diagnostics. Returns the summary fields older callers read (`node`, `git`,
 * `gitRemoteHelper`, `browsers`, `agents`, ...) plus `checks: [{ id, status, ok, detail, hint }]`,
 * `counts` and `summary`. `ok` is false only when a check has `status: 'fail'` (git missing, no
 * browser at all, or a failing extra check); an unsupported Node version is a warning.
 *
 * Options:
 *   - `engines`: Node range to check against (default: this package's `engines.node`).
 *   - `daemonUrl` / `daemonToken`: also probe a running daemon (`sliverback_daemon`, warn-level);
 *     `startCommand` is the command its hint suggests (default `sliverback start -d`).
 *   - `extraChecks`: `[async (ctx) => ({ id, ok, status?, detail, hint }) | Array]`, run in order
 *     with `ctx = { env, homeDir, platform, browsers, agents, checks }`. Return `ok: false` with
 *     `status: 'warn'` (or `level: 'warn'`) for a non-fatal problem; a thrown error is a `fail`.
 */
/** Check whether external coding agents have the skill & launchers installed. */
export function checkAgentConnection({
  homeDir = os.homedir(),
  env = process.env,
  bin = 'sliverback',
  connectionFn = agentConnection,
} = {}) {
  const conn = connectionFn({ homeDir, env });
  if (!conn.connected) {
    return {
      id: 'agent_connection',
      ok: true,
      status: 'pass',
      detail: `External agents not connected yet (run \`${bin} connect\` to add the ${bin} skill & CLI)`,
    };
  }
  return {
    id: 'agent_connection',
    ok: true,
    status: conn.onPath ? 'pass' : 'warn',
    detail: conn.onPath
      ? `Connected; ${conn.binDir} is on PATH`
      : `Connected, but ${conn.binDir} is not on PATH`,
    ...(conn.onPath ? {} : { hint: `Add \`export PATH="${conn.binDir}:$PATH"\` to your shell profile` }),
  };
}

export async function runSliverbackDoctor({
  env = process.env,
  homeDir = '',
  platform = process.platform,
  engines = null,
  daemonUrl = '',
  daemonToken = '',
  startCommand = 'sliverback start -d',
  extraChecks = [],
} = {}) {
  const browsers = discoverBrowserBinaries(env);
  const agents = detectInstalledAgents({ env, platform, homeDir });
  let gitVersion = null;
  try {
    gitVersion = execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 3000 }).trim();
  } catch {}
  const helperPath = path.join(BIN_DIR, 'git-remote-sliverback');
  const helperExists = fs.existsSync(helperPath);
  const helperOnPath = findBinaryInPath(['git-remote-sliverback'], { env, platform });

  const nodeRange = engines ?? readOwnNodeEngines();
  const nodeOk = satisfiesNodeRange(process.versions.node, nodeRange);
  const checks = [
    {
      id: 'node_version',
      status: nodeOk ? 'pass' : 'warn',
      detail: `Node.js ${process.version}${nodeRange ? ` (engines: ${nodeRange})` : ''}`,
      ...(nodeOk ? {} : { hint: `Node ${process.version} is outside the supported range "${nodeRange}". Most commands still work; upgrade Node (e.g. \`nvm install 22\`) if something misbehaves.` }),
    },
    {
      id: 'git',
      status: gitVersion ? 'pass' : 'fail',
      detail: gitVersion || 'git not found on PATH',
      ...(gitVersion ? {} : { hint: 'Install git: workspaces are git repositories.' }),
    },
    {
      id: 'git_remote_sliverback',
      status: helperOnPath || helperExists ? 'pass' : 'warn',
      detail: helperOnPath ? `On PATH (${helperOnPath})` : helperExists ? `Bundled at ${helperPath} (not on PATH)` : `Missing at ${helperPath}`,
      ...(helperOnPath ? {} : { hint: `export PATH="${BIN_DIR}:$PATH" (or \`npm link\` in ${PKG_ROOT}) so plain \`git clone sliverback://...\` works.` }),
    },
    {
      id: 'firefox_bidi',
      status: browsers.firefox ? 'pass' : browsers.chromium ? 'warn' : 'fail',
      detail: browsers.firefox ? `Firefox at ${browsers.firefox}` : 'Firefox not found',
      ...(browsers.firefox ? {} : { hint: 'Install Firefox 145+ or set FIREFOX_BIN.' }),
    },
    {
      id: 'chromium_cdp',
      status: browsers.chromium ? 'pass' : browsers.firefox ? 'warn' : 'fail',
      detail: browsers.chromium ? `Chromium at ${browsers.chromium}` : 'Chrome/Chromium not found',
      ...(browsers.chromium ? {} : { hint: 'Install Chrome/Chromium or set CHROME_BIN.' }),
    },
  ].map((c) => normalizeCheck(c, c.id));

  if (daemonUrl) {
    const url = String(daemonUrl).replace(/\/+$/, '');
    const token = String(daemonToken || env.SLIVERBACK_AUTH_TOKEN || env.SLIVERBACK_DAEMON_TOKEN || '').trim()
      || resolveSliverbackAuthToken(env.SLIVERBACK_AUTH_HOME || env.SLIVERBACK_HOME || null);
    checks.push(normalizeCheck(await probeDaemon(url, token, startCommand), 'sliverback_daemon'));
  }

  const ctx = { env, homeDir: homeDir || env.HOME || env.USERPROFILE || os.homedir(), platform, browsers, agents, checks };
  for (const [i, fn] of (extraChecks || []).entries()) {
    const fallbackId = fn?.name || `extra_check_${i + 1}`;
    try {
      const out = await fn(ctx);
      for (const c of [].concat(out || [])) checks.push(normalizeCheck(c, fallbackId));
    } catch (err) {
      checks.push(normalizeCheck({ id: fallbackId, status: 'fail', detail: `Check threw: ${String(err?.message || err)}` }, fallbackId));
    }
  }

  const counts = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
    total: checks.length,
  };
  return {
    ok: counts.fail === 0,
    node: process.version,
    git: gitVersion,
    certs: 'pure-node-x509 (zero openssl binary required)',
    gitRemoteHelper: { path: helperPath, exists: helperExists, onPath: helperOnPath || null },
    browsers,
    sourcemedicUrl: env.SOURCEMEDIC_URL || env.SLIVERBACK_SOURCEMEDIC_URL || null,
    agents: agents.installed.map((a) => ({ id: a.id, name: a.name, cliPath: a.cliPath })),
    checks,
    counts,
    summary: `${counts.pass} pass, ${counts.warn} warn, ${counts.fail} fail (${counts.total} checks)`,
  };
}

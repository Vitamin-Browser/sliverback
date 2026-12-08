#!/usr/bin/env node
/**
 * Cross-Platform Coding Agent Detection & CLI-First Workspace Handoff (`agent_handoff.mjs`).
 *
 * Detects installed CLI & Desktop installations of:
 *   - Claude Code (`claude`)
 *   - OpenAI Codex (`codex`)
 *   - Antigravity (`agy` / `antigravity`)
 *   - Cursor, Windsurf, Aider
 *
 * Stages cloned `sliverback://` workspaces with a crisp CLI-first `CLAUDE.md` and
 * `HANDOFF_TASK.md` (zero MCP schema overhead or `.mcp.json` fragility).
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverBrowserBinaries } from './browser_driver.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(PKG_ROOT, 'bin');

const AGENT_ALIASES = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  claudecode: 'claude-code',
  claude_code: 'claude-code',
  agy: 'antigravity',
  antigravity: 'antigravity',
  codex: 'codex',
  'openai-codex': 'codex',
  openai_codex: 'codex',
  cursor: 'cursor',
  windsurf: 'windsurf',
  aider: 'aider',
};

export function normalizeAgentId(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (!key || key === 'auto') return 'auto';
  return AGENT_ALIASES[key] || key;
}

function isExecutableFile(filePath, platform) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinaryInPath(binNames, { env = process.env, platform = process.platform } = {}) {
  const pathVar = String(env.PATH ?? env.Path ?? '');
  if (!pathVar) return null;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = pathVar.split(sep).filter(Boolean);
  const exts = platform === 'win32'
    ? String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).concat([''])
    : [''];

  for (const dir of dirs) {
    for (const name of binNames) {
      for (const ext of exts) {
        const candidate = path.join(dir, ext ? `${name}${ext}` : name);
        if (isExecutableFile(candidate, platform)) return candidate;
        if (platform === 'win32' && ext) {
          const lower = path.join(dir, `${name}${ext.toLowerCase()}`);
          if (isExecutableFile(lower, platform)) return lower;
        }
      }
    }
  }
  return null;
}

function firstExistingPath(paths) {
  for (const p of paths) {
    if (!p) continue;
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

function getAgentSpecs({ homeDir, env, platform }) {
  const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const desktopCandidates = {
    'claude-code': platform === 'darwin'
      ? ['/Applications/Claude.app', path.join(homeDir, 'Applications', 'Claude.app')]
      : platform === 'win32'
        ? [path.join(localAppData, 'AnthropicClaude', 'claude.exe'), path.join(localAppData, 'Programs', 'Claude', 'Claude.exe')]
        : ['/opt/Claude/claude-desktop', '/usr/bin/claude-desktop'],
    antigravity: platform === 'darwin'
      ? ['/Applications/Antigravity.app', path.join(homeDir, 'Applications', 'Antigravity.app')]
      : platform === 'win32'
        ? [path.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'), path.join(programFiles, 'Antigravity', 'Antigravity.exe')]
        : ['/usr/bin/antigravity', '/opt/Antigravity/antigravity'],
    codex: platform === 'darwin'
      ? ['/Applications/Codex.app', path.join(homeDir, 'Applications', 'Codex.app')]
      : platform === 'win32'
        ? [path.join(localAppData, 'Programs', 'Codex', 'Codex.exe')]
        : ['/opt/Codex/codex-desktop', '/usr/bin/codex-desktop'],
    cursor: platform === 'darwin'
      ? ['/Applications/Cursor.app']
      : ['/usr/bin/cursor', '/opt/Cursor/cursor'],
    windsurf: platform === 'darwin'
      ? ['/Applications/Windsurf.app']
      : ['/usr/bin/windsurf'],
    aider: [],
  };

  return [
    { id: 'claude-code', name: 'Claude Code', cliNames: ['claude'], desktopPaths: desktopCandidates['claude-code'], priority: 1 },
    { id: 'codex', name: 'OpenAI Codex', cliNames: ['codex'], desktopPaths: desktopCandidates.codex, priority: 2 },
    { id: 'antigravity', name: 'Antigravity', cliNames: ['agy', 'antigravity'], desktopPaths: desktopCandidates.antigravity, priority: 3 },
    { id: 'cursor', name: 'Cursor', cliNames: ['cursor'], desktopPaths: desktopCandidates.cursor, priority: 4 },
    { id: 'windsurf', name: 'Windsurf', cliNames: ['windsurf'], desktopPaths: desktopCandidates.windsurf, priority: 5 },
    { id: 'aider', name: 'Aider', cliNames: ['aider'], desktopPaths: desktopCandidates.aider, priority: 6 },
  ];
}

export function detectInstalledAgents({ env = process.env, platform = process.platform } = {}) {
  const homeDir = env.HOME || env.USERPROFILE || os.homedir();
  const specs = getAgentSpecs({ homeDir, env, platform });
  const agents = specs.map((spec) => {
    const cliPath = findBinaryInPath(spec.cliNames, { env, platform });
    const desktopPath = firstExistingPath(spec.desktopPaths);
    return {
      id: spec.id,
      name: spec.name,
      priority: spec.priority,
      installed: Boolean(cliPath || desktopPath),
      cliInstalled: Boolean(cliPath),
      desktopInstalled: Boolean(desktopPath),
      cliPath: cliPath || null,
      desktopPath: desktopPath || null,
    };
  });
  const installed = agents.filter((a) => a.installed);
  return {
    ok: true,
    platform,
    agents,
    installed,
    recommended: installed[0]?.id || null,
  };
}

export function buildClaudeMd({ siteKey, url, cloneUrl, daemonUrl, task = '' }) {
  return [
    `# CLAUDE.md — Sliverback Live Website Workspace (\`${siteKey}\`)`,
    '',
    `You are editing a **live website** (\`${url || cloneUrl}\`) cloned as a local Git remote via **Sliverback**.`,
    'Any commit you push to `origin main` is reverse-mapped into the production bundle and live-reloaded straight into the browser.',
    '',
    ...(task ? ['## Current Task', '', task.trim(), ''] : []),
    '## Workflow (CLI-First)',
    '',
    '1. Read `AGENTS.md` to inspect the site architecture map, asset URLs, and symbol table provenance.',
    '2. Edit files under `src/`, `styles/`, or `index.html`. Do **not** manually edit `.sliverback/symbol_table.json`.',
    '3. Publish live overrides to the browser:',
    '   ```bash',
    '   git add -A && git commit -m "Describe your change" && git push origin main',
    '   ```',
    '4. Visually verify or inspect your changes from the CLI:',
    '   ```bash',
    `   sliverback screenshot ${url || '<url>'} --workspace . --out ./after.png`,
    `   sliverback diff ${url || '<url>'} --workspace . --out-dir ./diff`,
    `   sliverback verify ${url || '<url>'} --workspace .`,
    `   sliverback status --json`,
    '   ```',
    '5. Instant revert if needed:',
    '   ```bash',
    `   git revert HEAD && git push origin main`,
    `   # or: sliverback rollback-publication ${siteKey}`,
    '   ```',
    '',
    `Daemon endpoint: \`${daemonUrl || 'http://127.0.0.1:47821'}\``,
    '',
  ].join('\n');
}

export function prepareAgentHandoffWorkspace({
  workspaceDir,
  siteKey = '',
  url = '',
  cloneUrl = '',
  task = '',
  daemonUrl = 'http://127.0.0.1:47821',
  dryRun = false,
} = {}) {
  const dir = path.resolve(workspaceDir);
  const claudeMdPath = path.join(dir, 'CLAUDE.md');
  const taskPath = path.join(dir, 'HANDOFF_TASK.md');
  const plannedFiles = ['CLAUDE.md', ...(task ? ['HANDOFF_TASK.md'] : [])];

  if (!dryRun) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(claudeMdPath, buildClaudeMd({ siteKey, url, cloneUrl, daemonUrl, task }), 'utf8');
    if (task) {
      fs.writeFileSync(taskPath, `# Task\n\n${task.trim()}\n`, 'utf8');
    }
  }

  return {
    ok: true,
    workspaceDir: dir,
    plannedFiles,
    claudeMdPath,
    taskPath: task ? taskPath : null,
  };
}

export async function launchAgentHandoff({
  agent = 'auto',
  workspaceDir,
  siteKey = '',
  url = '',
  cloneUrl = '',
  task = '',
  daemonUrl = 'http://127.0.0.1:47821',
  dryRun = false,
  prepareOnly = false,
  env = process.env,
} = {}) {
  const detected = detectInstalledAgents({ env });
  const wanted = normalizeAgentId(agent);
  const chosen = wanted === 'auto'
    ? detected.installed[0]
    : detected.agents.find((a) => a.id === wanted && a.installed);

  const staged = prepareAgentHandoffWorkspace({
    workspaceDir,
    siteKey,
    url,
    cloneUrl,
    task,
    daemonUrl,
    dryRun,
  });

  if (!chosen) {
    return {
      ok: Boolean(prepareOnly || dryRun),
      agent: wanted,
      staged,
      launched: false,
      error: prepareOnly || dryRun ? undefined : `agent_not_installed:${wanted}`,
      installedAgents: detected.installed.map((a) => a.id),
    };
  }

  const promptText = task
    ? `Read CLAUDE.md and AGENTS.md, then complete this task on ${url || siteKey}: ${task}`
    : `Read CLAUDE.md and AGENTS.md. This is a live Sliverback workspace for ${url || siteKey}.`;

  let cmd = chosen.cliPath || chosen.desktopPath;
  let args = [];
  if (chosen.id === 'claude-code' && chosen.cliPath) {
    args = [promptText];
  } else if (chosen.id === 'codex' && chosen.cliPath) {
    args = [promptText];
  } else if (chosen.id === 'antigravity' && chosen.cliPath) {
    args = [staged.workspaceDir];
  } else if (chosen.cliPath) {
    args = [staged.workspaceDir];
  }

  if (dryRun || prepareOnly) {
    return {
      ok: true,
      agent: chosen.id,
      name: chosen.name,
      staged,
      launched: false,
      command: [cmd, ...args],
      workspaceDir: staged.workspaceDir,
    };
  }

  const childEnv = {
    ...env,
    PATH: `${BIN_DIR}${path.delimiter}${env.PATH || ''}`,
    SLIVERBACK_DAEMON_URL: daemonUrl,
  };
  const child = spawn(cmd, args, {
    cwd: staged.workspaceDir,
    env: childEnv,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  return {
    ok: true,
    agent: chosen.id,
    name: chosen.name,
    pid: child.pid,
    staged,
    launched: true,
    command: [cmd, ...args],
    workspaceDir: staged.workspaceDir,
  };
}

export async function runSliverbackDoctor({ env = process.env } = {}) {
  const browsers = discoverBrowserBinaries(env);
  const agents = detectInstalledAgents({ env });
  let gitVersion = null;
  try {
    gitVersion = execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 3000 }).trim();
  } catch {}
  let opensslVersion = null;
  try {
    opensslVersion = execFileSync('openssl', ['version'], { encoding: 'utf8', timeout: 3000 }).trim();
  } catch {}
  const helperPath = path.join(BIN_DIR, 'git-remote-sliverback');
  return {
    ok: Boolean(gitVersion && (browsers.chromium || browsers.firefox)),
    node: process.version,
    git: gitVersion,
    openssl: opensslVersion,
    gitRemoteHelper: { path: helperPath, exists: fs.existsSync(helperPath) },
    browsers,
    sourcemedicUrl: env.SOURCEMEDIC_URL || env.SLIVERBACK_SOURCEMEDIC_URL || null,
    agents: agents.installed.map((a) => ({ id: a.id, name: a.name, cliPath: a.cliPath })),
  };
}

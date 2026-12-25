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
 * `HANDOFF_TASK.md` (zero MCP schema overhead or `.mcp.json` fragility), then launches the
 * agent with a plain argv (`spawn(command, args)`, never a shell).
 *
 * Embedders (e.g. a browser with its own CLI and agent instructions) extend the handoff without forking
 * it: `extraFiles` writes additional workspace files atomically, `claudeMdSections` /
 * `extraSections` append to the generated Markdown, `stagingDir` keeps the generated files out
 * of the workspace root, and `extraArgs` / `env` customise the launched process.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSliverbackHome } from './sliverback_store.mjs';

// Doctor lives with the other setup diagnostics; re-exported here for older importers.
export { runSliverbackDoctor } from './setup_onboarding.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(PKG_ROOT, 'bin');

export const DEFAULT_DAEMON_URL = 'http://127.0.0.1:47821';
export const DEFAULT_STAGING_DIR_NAME = '.sliverback-handoff';

const AGENT_ALIASES = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  'claude-desktop': 'claude-code',
  claudecode: 'claude-code',
  claude_code: 'claude-code',
  agy: 'antigravity',
  antigravity: 'antigravity',
  codex: 'codex',
  'codex-desktop': 'codex',
  'openai-codex': 'codex',
  openai_codex: 'codex',
  gemini: 'gemini-cli',
  'gemini-cli': 'gemini-cli',
  opencode: 'opencode',
  pi: 'pi',
  'pi-agent': 'pi',
  cursor: 'cursor',
  windsurf: 'windsurf',
  code: 'vscode',
  vscode: 'vscode',
  'vs-code': 'vscode',
  zed: 'zed',
  aider: 'aider',
};

export function normalizeAgentId(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (!key || key === 'auto') return 'auto';
  return AGENT_ALIASES[key] || key;
}

export function isExecutableFile(filePath, platform = process.platform) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findBinaryInPath(binNames, { env = process.env, platform = process.platform } = {}) {
  const pathVar = String(env.PATH ?? env.Path ?? '');
  if (!pathVar) return null;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = pathVar.split(sep).filter(Boolean);
  const exts = platform === 'win32'
    ? String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).concat([''])
    : [''];

  for (const dir of dirs) {
    for (const name of [].concat(binNames)) {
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
  for (const p of paths || []) {
    if (!p) continue;
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

function resolveHomeDir(env, homeDir) {
  return String(homeDir || env.HOME || env.USERPROFILE || os.homedir());
}

/**
 * Static description of every supported agent: CLI names, desktop install locations,
 * config directories and the command to suggest when nothing is installed.
 */
export function getAgentSpecs({ homeDir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const xdgApps = (file) => [`/usr/share/applications/${file}`, path.join(homeDir, '.local', 'share', 'applications', file)];
  const macApp = (name) => [`/Applications/${name}.app`, path.join(homeDir, 'Applications', `${name}.app`)];
  const byPlatform = ({ darwin, win32, linux }) => (platform === 'darwin' ? darwin : platform === 'win32' ? win32 : linux);

  const desktopCandidates = {
    'claude-code': byPlatform({
      darwin: macApp('Claude'),
      win32: [
        path.join(localAppData, 'AnthropicClaude', 'claude.exe'),
        path.join(localAppData, 'Programs', 'Claude', 'Claude.exe'),
        path.join(programFiles, 'Claude', 'Claude.exe'),
      ],
      linux: ['/opt/Claude/claude-desktop', '/usr/bin/claude-desktop', ...xdgApps('claude-desktop.desktop')],
    }),
    antigravity: byPlatform({
      darwin: [...macApp('Antigravity'), ...macApp('Google Antigravity')],
      win32: [
        path.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
        path.join(programFiles, 'Antigravity', 'Antigravity.exe'),
      ],
      linux: ['/opt/Antigravity/antigravity', '/usr/bin/antigravity-desktop', ...xdgApps('antigravity.desktop')],
    }),
    codex: byPlatform({
      darwin: [...macApp('Codex'), ...macApp('ChatGPT')],
      win32: [path.join(localAppData, 'Programs', 'Codex', 'Codex.exe'), path.join(programFiles, 'Codex', 'Codex.exe')],
      linux: ['/opt/Codex/codex-desktop', '/usr/bin/codex-desktop', ...xdgApps('codex.desktop')],
    }),
    'gemini-cli': [],
    opencode: byPlatform({
      darwin: macApp('OpenCode'),
      win32: [path.join(localAppData, 'Programs', 'OpenCode', 'OpenCode.exe')],
      linux: ['/opt/OpenCode/opencode', ...xdgApps('opencode.desktop')],
    }),
    pi: [],
    cursor: byPlatform({
      darwin: macApp('Cursor'),
      win32: [path.join(localAppData, 'Programs', 'cursor', 'Cursor.exe')],
      linux: ['/opt/Cursor/cursor', ...xdgApps('cursor.desktop')],
    }),
    windsurf: byPlatform({
      darwin: macApp('Windsurf'),
      win32: [path.join(localAppData, 'Programs', 'Windsurf', 'Windsurf.exe')],
      linux: ['/opt/Windsurf/windsurf', ...xdgApps('windsurf.desktop')],
    }),
    vscode: byPlatform({
      darwin: macApp('Visual Studio Code'),
      win32: [
        path.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'),
        path.join(programFiles, 'Microsoft VS Code', 'Code.exe'),
      ],
      linux: ['/usr/share/code/code', '/usr/bin/code', ...xdgApps('code.desktop')],
    }),
    zed: byPlatform({
      darwin: macApp('Zed'),
      win32: [path.join(localAppData, 'Programs', 'Zed', 'Zed.exe')],
      linux: ['/usr/bin/zed', ...xdgApps('dev.zed.Zed.desktop')],
    }),
    aider: [],
  };

  return [
    {
      id: 'claude-code',
      name: 'Claude Code',
      cliLabel: 'Claude Code CLI',
      desktopLabel: 'Claude Desktop',
      installUrl: 'https://claude.ai/download',
      cliNames: ['claude'],
      configDirs: [path.join(homeDir, '.claude')],
      defaultCommand: 'claude',
      priority: 1,
    },
    {
      id: 'codex',
      name: 'OpenAI Codex',
      cliLabel: 'Codex CLI',
      desktopLabel: 'Codex App',
      installUrl: 'https://openai.com/codex',
      cliNames: ['codex'],
      configDirs: [path.join(homeDir, '.codex')],
      defaultCommand: 'codex',
      priority: 2,
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      cliLabel: 'Antigravity CLI (agy)',
      desktopLabel: 'Antigravity App',
      installUrl: 'https://antigravity.google',
      cliNames: ['agy', 'antigravity'],
      configDirs: [path.join(homeDir, '.gemini', 'antigravity-cli'), path.join(homeDir, '.gemini', 'antigravity')],
      defaultCommand: 'agy',
      priority: 3,
    },
    {
      id: 'gemini-cli',
      name: 'Gemini CLI',
      cliLabel: 'Gemini CLI',
      desktopLabel: null,
      installUrl: 'https://github.com/google-gemini/gemini-cli',
      cliNames: ['gemini'],
      configDirs: [path.join(homeDir, '.gemini')],
      defaultCommand: 'gemini',
      priority: 4,
    },
    {
      id: 'cursor',
      name: 'Cursor',
      cliLabel: 'Cursor CLI',
      desktopLabel: 'Cursor App',
      installUrl: 'https://cursor.com',
      cliNames: ['cursor', 'cursor-agent'],
      configDirs: [path.join(homeDir, '.cursor')],
      defaultCommand: 'cursor',
      priority: 5,
    },
    {
      id: 'windsurf',
      name: 'Windsurf',
      cliLabel: 'Windsurf CLI',
      desktopLabel: 'Windsurf App',
      installUrl: 'https://windsurf.com',
      cliNames: ['windsurf'],
      configDirs: [path.join(homeDir, '.codeium', 'windsurf')],
      defaultCommand: 'windsurf',
      priority: 6,
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      cliLabel: 'OpenCode CLI',
      desktopLabel: 'OpenCode App',
      installUrl: 'https://opencode.ai',
      cliNames: ['opencode'],
      configDirs: [path.join(homeDir, '.config', 'opencode')],
      defaultCommand: 'opencode',
      priority: 7,
    },
    {
      id: 'pi',
      name: 'Pi',
      cliLabel: 'Pi CLI',
      desktopLabel: null,
      installUrl: 'https://github.com/earendil-works/pi',
      cliNames: ['pi'],
      configDirs: [path.join(homeDir, '.pi')],
      defaultCommand: 'pi',
      priority: 8,
    },
    {
      id: 'vscode',
      name: 'VS Code',
      cliLabel: 'VS Code CLI',
      desktopLabel: 'VS Code App',
      installUrl: 'https://code.visualstudio.com',
      cliNames: ['code'],
      configDirs: [path.join(homeDir, '.vscode')],
      defaultCommand: 'code',
      priority: 9,
    },
    {
      id: 'zed',
      name: 'Zed',
      cliLabel: 'Zed CLI',
      desktopLabel: 'Zed App',
      installUrl: 'https://zed.dev',
      cliNames: ['zed'],
      configDirs: [path.join(homeDir, '.config', 'zed')],
      defaultCommand: 'zed',
      priority: 10,
    },
    {
      id: 'aider',
      name: 'Aider',
      cliLabel: 'Aider CLI',
      desktopLabel: null,
      installUrl: 'https://aider.chat',
      cliNames: ['aider'],
      configDirs: [path.join(homeDir, '.aider')],
      defaultCommand: 'aider',
      priority: 11,
    },
  ].map((spec) => ({ ...spec, desktopPaths: desktopCandidates[spec.id] || [] }));
}

/**
 * Returns `{ ok, platform, agents, installed, recommended }`. `agents` lists every supported
 * agent (installed or not); `installed` is the subset found on this machine, in priority order.
 */
export function detectInstalledAgents({ env = process.env, platform = process.platform, homeDir = '' } = {}) {
  const home = resolveHomeDir(env, homeDir);
  const agents = getAgentSpecs({ homeDir: home, env, platform }).map((spec) => {
    const cliPath = findBinaryInPath(spec.cliNames, { env, platform });
    const desktopPath = firstExistingPath(spec.desktopPaths);
    const installed = Boolean(cliPath || desktopPath);
    const modes = [...(cliPath ? ['cli'] : []), ...(desktopPath ? ['desktop'] : [])];
    return {
      id: spec.id,
      name: spec.name,
      cliLabel: spec.cliLabel || `${spec.name} CLI`,
      desktopLabel: spec.desktopLabel || null,
      installUrl: spec.installUrl || null,
      priority: spec.priority,
      installed,
      cliInstalled: Boolean(cliPath),
      desktopInstalled: Boolean(desktopPath),
      cliPath: cliPath || null,
      desktopPath: desktopPath || null,
      configPath: firstExistingPath(spec.configDirs),
      kind: cliPath && desktopPath ? 'both' : cliPath ? 'cli' : desktopPath ? 'desktop' : null,
      modes,
      supportsTerminalLaunch: platform === 'darwin' || (platform === 'linux' && Boolean(findLinuxTerminal(env))),
      recommendedCommand: cliPath ? path.basename(cliPath) : desktopPath || spec.defaultCommand,
      launchSupported: installed,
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

function renderSections(sections) {
  const out = [];
  for (const section of [].concat(sections || [])) {
    if (!section) continue;
    if (typeof section === 'string') {
      out.push(section.trimEnd(), '');
      continue;
    }
    const body = Array.isArray(section.body) ? section.body.join('\n') : String(section.body ?? '');
    if (section.title) out.push(`## ${section.title}`, '');
    if (body.trim()) out.push(body.trimEnd(), '');
  }
  return out;
}

/**
 * `sections`: extra Markdown appended after the standard workflow, as raw strings or
 * `{ title, body }` (body: string or array of lines).
 */
export function buildClaudeMd({ siteKey, url, cloneUrl, daemonUrl, task = '', sections = [] }) {
  return [
    `${CLAUDE_MD_TITLE} (\`${siteKey}\`)`,
    '',
    `You are editing a **live website** (\`${url || cloneUrl}\`) cloned as a local Git repository via **Sliverback**.`,
    'Every commit pushed to `origin main` is reverse-mapped into the production bundle and live-reloaded in the user\'s browser.',
    '',
    ...(task ? ['## Current Task', '', task.trim(), ''] : []),
    '## Workflow',
    '',
    '1. Read `AGENTS.md` first: it maps every file to its live URL and lists names you must not rename.',
    '2. Edit `index.html`, `src/`, or `styles/`. Never hand-edit `.sliverback/` metadata.',
    '3. Verify before publishing (commands auto-detect this workspace; output is JSON when piped):',
    '   ```bash',
    '   sliverback verify --out ./after.png      # renders your uncommitted edits; check consoleErrors/pageErrors',
    '   sliverback diff                          # before/after/diff PNG paths + pixel change count',
    '   ```',
    '4. Publish live (commits everything, pushes, reports whether the browser reloaded and any new errors):',
    '   ```bash',
    '   sliverback push -m "Describe your change"   # or: git add -A && git commit -m "..." && git push origin main',
    '   sliverback logs                             # browser console errors after the reload',
    '   ```',
    '5. If the push is rejected, read the `file:line:col` diagnostics, fix, and push again.',
    '6. Undo: `sliverback rollback-publication` (instant) or `git revert HEAD && sliverback push`.',
    '7. The live site changed upstream? `sliverback pull` re-captures it and rebases your commits.',
    '',
    'Screenshots (`*.png`), `CLAUDE.md` and `HANDOFF_TASK.md` are git-ignored locally and never published.',
    '',
    ...renderSections(sections),
    `Daemon endpoint: \`${daemonUrl || DEFAULT_DAEMON_URL}\``,
    '',
  ].join('\n');
}

/**
 * The per-handoff brief: goal, site coordinates, an optional reference screenshot, then any
 * `extraSections` (raw strings or `{ title, body }`).
 */
export function buildHandoffTaskMd({
  siteKey = '',
  url = '',
  cloneUrl = '',
  task = '',
  daemonUrl = DEFAULT_DAEMON_URL,
  screenshotPath = '',
  extraSections = [],
} = {}) {
  return [
    '# Handoff Task',
    '',
    '## Goal',
    '',
    task ? String(task).trim() : 'Inspect this live website workspace, understand it via `AGENTS.md`, and help the user with targeted improvements.',
    '',
    '## Site',
    '',
    ...(siteKey ? [`- **Site key**: \`${siteKey}\``] : []),
    `- **URL**: ${url || '(see AGENTS.md)'}`,
    `- **Clone URL**: \`${cloneUrl || (siteKey ? `sliverback://${siteKey}` : '(this repository)')}\``,
    `- **Daemon**: \`${daemonUrl || DEFAULT_DAEMON_URL}\``,
    ...(screenshotPath ? [`- **Reference screenshot**: \`${screenshotPath}\` (how the page looked when the task was handed off)`] : []),
    '',
    ...renderSections(extraSections),
    '## Workflow',
    '',
    '1. Read `CLAUDE.md` and `AGENTS.md`.',
    '2. Make clean, surgical edits in this workspace.',
    '3. Check them with `sliverback verify` / `sliverback diff` before publishing.',
    '4. Publish with `sliverback push -m "..."` (or `git push origin main`).',
    '',
  ].join('\n');
}

function resolveStagingName(stagingDir) {
  if (!stagingDir) return '';
  const name = stagingDir === true ? DEFAULT_STAGING_DIR_NAME : String(stagingDir);
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..' || name === '.git') {
    throw new Error(`Invalid stagingDir name: ${name}`);
  }
  return name;
}

function resolveWorkspaceRelative(workspaceDir, relPath) {
  const rel = String(relPath || '');
  const abs = path.resolve(workspaceDir, rel);
  const back = path.relative(workspaceDir, abs);
  if (!rel || path.isAbsolute(rel) || !back || back.startsWith('..') || path.isAbsolute(back) || back.split(path.sep)[0] === '.git') {
    throw Object.assign(new Error(`extraFiles path must stay inside the workspace: ${rel}`), { code: 'invalid_extra_file_path' });
  }
  return abs;
}

const CLAUDE_MD_TITLE = '# CLAUDE.md — Sliverback Live Website Workspace';
function hasOwnClaudeMd(dir) {
  try { return !fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8').startsWith(CLAUDE_MD_TITLE); } catch { return false; }
}

function addGitExclude(workspaceDir, pattern) {
  try {
    const gitDir = path.join(workspaceDir, '.git');
    if (!fs.statSync(gitDir).isDirectory()) return;
    const excludePath = path.join(gitDir, 'info', 'exclude');
    const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    if (current.split(/\r?\n/).includes(pattern)) return;
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    fs.appendFileSync(excludePath, `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`, 'utf8');
  } catch {}
}

/** Replace `target` with `content` only if it still holds `expected` (null = must not exist). */
function writeFileIfUnchanged(target, content, expected) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.sliverback-${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
  try {
    if (expected === null) {
      fs.linkSync(tmp, target); // fails with EEXIST if someone created it meanwhile
    } else {
      if (fs.readFileSync(target, 'utf8') !== expected) {
        throw Object.assign(new Error(`${path.basename(target)} changed during preparation. Retry the handoff.`), { code: 'extra_file_changed' });
      }
      fs.renameSync(tmp, target);
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function cloneWorkspace({ cloneUrl, workspaceDir, gitHelperDir, daemonUrl, env, timeoutMs }) {
  fs.mkdirSync(path.dirname(workspaceDir), { recursive: true });
  const helperDirs = [gitHelperDir, BIN_DIR].filter(Boolean);
  const cloneEnv = { ...env, PATH: [...helperDirs, env.PATH || ''].join(path.delimiter) };
  if (daemonUrl) cloneEnv.SLIVERBACK_DAEMON_URL = daemonUrl;
  execFileSync('git', ['clone', '--', cloneUrl, workspaceDir], { env: cloneEnv, stdio: 'pipe', timeout: timeoutMs });
}

/**
 * Stage `CLAUDE.md` (+ `HANDOFF_TASK.md` when there is a task, screenshot or extra section)
 * in a workspace, optionally `git clone`-ing `cloneUrl` into it first.
 *
 * Options (aliases from older embedders in parentheses):
 *   - `workspaceDir` (`targetDir`): defaults to `<workspaceRoot>/<siteKey>`, where `workspaceRoot`
 *     defaults to `<SLIVERBACK_HOME>/workspaces`.
 *   - `url` (`siteUrl`), `siteKey`, `cloneUrl`, `task`, `daemonUrl`.
 *   - `screenshotPath`, `extraSections` (HANDOFF_TASK.md), `claudeMdSections` (CLAUDE.md).
 *   - `stagingDir`: `true` or a directory name. Writes the generated files to
 *     `<workspace>/<name>/<uuid>/` (fresh, `0600`, git-excluded) instead of the workspace root.
 *   - `extraFiles`: `{ relPath: content | ({ workspaceDir, path, existing, dryRun }) => content|null }`.
 *     Written atomically after the clone; a function sees the current contents (`existing`,
 *     null if absent), returns null to skip, or throws (its `err.code` becomes `error`).
 *   - `autoClone` + `gitHelperDir` (prepended to PATH for `git clone`), `cloneTimeoutMs`.
 *
 * Returns `{ ok, workspaceDir, plannedFiles, filesPlanned, filesWritten, claudeMdPath, taskPath,
 * handoffTaskPath, handoffDir, extraFiles, wouldClone, cloned, ... }`; on failure
 * `ok: false` with `error` (`missing_workspace_dir`, `clone_destination_not_empty`,
 * `workspace_clone_failed`, `workspace_preparation_failed` or an `extraFiles` error code).
 */
export function prepareAgentHandoffWorkspace({
  workspaceDir = '',
  targetDir = '',
  workspaceRoot = '',
  siteKey = '',
  url = '',
  siteUrl = '',
  cloneUrl = '',
  task = '',
  daemonUrl = DEFAULT_DAEMON_URL,
  screenshotPath = '',
  extraSections = [],
  claudeMdSections = [],
  extraFiles = {},
  stagingDir = false,
  autoClone = false,
  gitHelperDir = '',
  cloneTimeoutMs = 120000,
  env = process.env,
  dryRun = false,
} = {}) {
  const pageUrl = url || siteUrl;
  const safeKey = String(siteKey || '').replace(/[^a-zA-Z0-9._-]+/g, '_');
  const explicitDir = workspaceDir || targetDir;
  if (!explicitDir && !safeKey) {
    return { ok: false, error: 'missing_workspace_dir', detail: 'Pass workspaceDir (or siteKey to use the default workspace root).' };
  }
  const dir = path.resolve(explicitDir || path.join(workspaceRoot || path.join(getSliverbackHome(env.SLIVERBACK_HOME || null), 'workspaces'), safeKey));
  // Someone's own CLAUDE.md in the workspace stays as it is: the notes go to a staging directory instead.
  const stagingName = resolveStagingName(stagingDir || hasOwnClaudeMd(dir));
  const handoffDir = stagingName ? path.join(dir, stagingName, randomUUID()) : null;
  const outDir = handoffDir || dir;
  const claudeMdPath = path.join(outDir, 'CLAUDE.md');
  const taskPath = path.join(outDir, 'HANDOFF_TASK.md');
  const writeTask = Boolean(task || screenshotPath || [].concat(extraSections || []).some(Boolean) || stagingName);
  const rel = (p) => path.relative(dir, p);
  const plannedFiles = [rel(claudeMdPath), ...(writeTask ? [rel(taskPath)] : [])];

  const result = {
    ok: true,
    siteKey,
    workspaceDir: dir,
    cloneUrl,
    handoffDir,
    claudeMdPath,
    taskPath: writeTask ? taskPath : null,
    handoffTaskPath: writeTask ? taskPath : null,
    gitHelperDir: gitHelperDir || null,
    plannedFiles,
    filesPlanned: plannedFiles,
    filesWritten: [],
    extraFiles: {},
    dryRun: Boolean(dryRun),
  };

  const shouldClone = Boolean(autoClone && cloneUrl && !fs.existsSync(path.join(dir, '.git')));
  result.wouldClone = shouldClone;
  result.cloned = false;
  if (shouldClone && fs.existsSync(dir) && (!fs.statSync(dir).isDirectory() || fs.readdirSync(dir).length > 0)) {
    return { ...result, ok: false, error: 'clone_destination_not_empty' };
  }
  if (shouldClone && !dryRun) {
    try {
      cloneWorkspace({ cloneUrl, workspaceDir: dir, gitHelperDir, daemonUrl, env, timeoutMs: cloneTimeoutMs });
      result.cloned = true;
    } catch (err) {
      const detail = String(err?.stderr?.toString?.('utf8') || err?.message || err).trim().slice(0, 300);
      return { ...result, ok: false, error: 'workspace_clone_failed', detail };
    }
  }

  // Resolve extra files after the clone so content functions see the cloned repository.
  const extraWrites = [];
  for (const [relPath, spec] of Object.entries(extraFiles || {})) {
    try {
      const target = resolveWorkspaceRelative(dir, relPath);
      const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
      const content = typeof spec === 'function' ? spec({ workspaceDir: dir, path: target, existing, dryRun: Boolean(dryRun) }) : spec;
      if (content === null || content === undefined) continue;
      extraWrites.push({ target, content: String(content), existing });
      result.extraFiles[relPath] = target;
      plannedFiles.push(rel(target));
    } catch (err) {
      return { ...result, ok: false, error: err?.code || 'extra_file_invalid', detail: String(err?.message || err), file: relPath };
    }
  }

  if (dryRun) return result;

  const sharedArgs = { siteKey: siteKey || safeKey, url: pageUrl, cloneUrl, daemonUrl };
  try {
    if (handoffDir) {
      fs.mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
      addGitExclude(dir, `/${stagingName}/`);
    } else {
      fs.mkdirSync(dir, { recursive: true });
    }
    const writeOpts = handoffDir ? { flag: 'wx', mode: 0o600 } : 'utf8';
    fs.writeFileSync(claudeMdPath, buildClaudeMd({ ...sharedArgs, task, sections: claudeMdSections }), writeOpts);
    result.filesWritten.push(rel(claudeMdPath));
    if (writeTask) {
      fs.writeFileSync(taskPath, buildHandoffTaskMd({ ...sharedArgs, task, screenshotPath, extraSections }), writeOpts);
      result.filesWritten.push(rel(taskPath));
    }
    for (const w of extraWrites) {
      writeFileIfUnchanged(w.target, w.content, w.existing);
      result.filesWritten.push(rel(w.target));
    }
  } catch (err) {
    if (handoffDir) {
      try { fs.rmSync(handoffDir, { recursive: true, force: true }); } catch {}
      result.filesWritten = result.filesWritten.filter((f) => !f.startsWith(`${stagingName}${path.sep}`));
    }
    return { ...result, ok: false, error: err?.code === 'extra_file_changed' ? err.code : 'workspace_preparation_failed', detail: String(err?.message || err) };
  }
  return result;
}

function parseDesktopEntryExec(desktopFile) {
  try {
    const m = fs.readFileSync(desktopFile, 'utf8').match(/^Exec=(.+)$/m);
    const tokens = (m?.[1].match(/"[^"]*"|\S+/g) || []).map((t) => t.replace(/^"|"$/g, '')).filter((t) => !/^%[a-zA-Z]$/.test(t));
    return tokens.length ? tokens : null;
  } catch {
    return null;
  }
}

const isAgyCommand = (command) => /^agy(?:\.exe)?$/i.test(path.basename(String(command || '')));

/**
 * The documented link that opens an agent's desktop app on `workspaceDir` with `prompt` waiting in the
 * composer (never sent by itself), or '' for apps without one.
 *   Claude: https://support.claude.com/en/articles/14729294-open-claude-desktop-with-a-link
 *   Codex:  https://learn.chatgpt.com/docs/reference/commands (Deep links)
 */
export function buildAgentDeepLink({ agentId, workspaceDir, prompt = '' }) {
  const query = (params) => Object.entries(params).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const dir = path.resolve(workspaceDir);
  const id = normalizeAgentId(agentId);
  if (id === 'claude-code') return `claude://code/new?${query({ q: String(prompt).slice(0, 14_000), folder: dir })}`;
  if (id === 'codex') return `codex://threads/new?${query({ prompt: String(prompt), path: dir })}`;
  return '';
}

/**
 * Build the argv used to launch `agent` (a `detectInstalledAgents()` entry) in `workspaceDir`.
 * Always `{ command, args, cwd, launchMode }` for `spawn(command, args)`: never a shell string.
 */
export function buildSafeLaunchSpec({ agent, workspaceDir, prompt = '', platform = process.platform, extraArgs = [], prefer = 'auto' }) {
  const id = agent.id;
  const cwd = path.resolve(workspaceDir);
  const extra = (extraArgs || []).map(String);
  const wantDesktop = prefer === 'desktop' && Boolean(agent.desktopPath);
  const useCli = !wantDesktop && (Boolean(agent.cliPath) || !agent.desktopPath);

  if (useCli) {
    const command = agent.cliPath || agent.recommendedCommand || id;
    const withPrompt = (args) => (prompt ? [...args, ...extra, prompt] : [...args, ...extra]);
    // No `--add-dir`: cwd already is the workspace, and that flag takes every following argument, prompt included.
    if (id === 'claude-code') return { command, args: withPrompt([]), cwd, launchMode: 'cli' };
    if (id === 'codex') return { command, args: withPrompt(['--cd', cwd]), cwd, launchMode: 'cli' };
    // `agy --prompt` is `--print`: it answers once and exits. `--prompt-interactive` keeps the session.
    if (id === 'antigravity' && isAgyCommand(command)) {
      return { command, args: ['--add-dir', cwd, ...extra, ...(prompt ? ['--prompt-interactive', prompt] : [])], cwd, launchMode: 'cli' };
    }
    if (id === 'gemini-cli') return { command, args: [...extra, ...(prompt ? ['-i', prompt] : [])], cwd, launchMode: 'cli' };
    if (id === 'opencode') return { command, args: [cwd, ...(prompt ? ['--prompt', prompt] : []), ...extra], cwd, launchMode: 'cli' };
    if (id === 'pi') return { command, args: withPrompt([]), cwd, launchMode: 'cli' };
    if (id === 'aider') return { command, args: [...extra, ...(prompt ? ['--message', prompt] : [])], cwd, launchMode: 'cli' };
    return { command, args: [cwd, ...extra], cwd, launchMode: 'cli' }; // cursor / windsurf / vscode / zed CLIs
  }

  const deepLink = buildAgentDeepLink({ agentId: id, workspaceDir: cwd, prompt });
  if (deepLink) {
    const link = { cwd, launchMode: 'desktop', deepLink };
    if (platform === 'darwin') return { command: 'open', args: ['-a', agent.desktopPath, deepLink], ...link };
    if (platform === 'win32') return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', deepLink], ...link };
    return { command: 'xdg-open', args: [deepLink], ...link };
  }
  if (platform === 'darwin') {
    return { command: 'open', args: ['-a', agent.desktopPath, cwd, ...(extra.length ? ['--args', ...extra] : [])], cwd, launchMode: 'desktop' };
  }
  if (platform !== 'win32' && agent.desktopPath.endsWith('.desktop')) {
    const exec = parseDesktopEntryExec(agent.desktopPath);
    if (exec) return { command: exec[0], args: [...exec.slice(1), cwd, ...extra], cwd, launchMode: 'desktop' };
    return { command: 'xdg-open', args: [cwd], cwd, launchMode: 'desktop' };
  }
  return { command: agent.desktopPath, args: [cwd, ...extra], cwd, launchMode: 'desktop' };
}

const TERMINAL_AGENTS = new Set(['claude-code', 'codex', 'gemini-cli', 'opencode', 'pi', 'aider']);
// Terminals that can run a command, and what goes before it. The person's own choice comes first.
const LINUX_TERMINALS = [
  ['xdg-terminal-exec', []], ['x-terminal-emulator', ['-e']], ['ptyxis', ['--']], ['gnome-terminal', ['--']],
  ['konsole', ['-e']], ['xfce4-terminal', ['-x']], ['mate-terminal', ['-x']], ['kitty', []], ['ghostty', ['-e']],
  ['alacritty', ['-e']], ['wezterm', ['start', '--']], ['foot', []], ['xterm', ['-e']],
];

const MACOS_TERMINALS = [
  { id: 'terminal', name: 'Terminal', app: 'Terminal', style: 'command' },
  { id: 'iterm', name: 'iTerm2', app: 'iTerm', style: 'command', bundles: ['/Applications/iTerm.app', '~/Applications/iTerm.app'] },
  { id: 'ghostty', name: 'Ghostty', app: 'Ghostty', style: 'open-exec', execArgs: ['-e', '/bin/sh'], bundles: ['/Applications/Ghostty.app', '~/Applications/Ghostty.app'] },
  { id: 'warp', name: 'Warp', app: 'Warp', style: 'command', bundles: ['/Applications/Warp.app', '~/Applications/Warp.app'] },
  { id: 'kitty', name: 'Kitty', app: 'kitty', style: 'open-exec', execArgs: ['/bin/sh'], bundles: ['/Applications/kitty.app', '~/Applications/kitty.app'] },
  { id: 'wezterm', name: 'WezTerm', app: 'WezTerm', style: 'open-exec', execArgs: ['start', '--', '/bin/sh'], bundles: ['/Applications/WezTerm.app', '~/Applications/WezTerm.app'] },
  { id: 'alacritty', name: 'Alacritty', app: 'Alacritty', style: 'open-exec', execArgs: ['-e', '/bin/sh'], bundles: ['/Applications/Alacritty.app', '~/Applications/Alacritty.app'] },
];

function macAppPath(entry, env) {
  if (!entry.bundles) return entry.app;
  const home = env?.HOME || os.homedir();
  for (const raw of entry.bundles) {
    const p = raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw;
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** Installed terminal emulators on this platform (`[{ id, name, app }]`). */
export function detectTerminals({ env = process.env, platform = process.platform } = {}) {
  if (platform === 'darwin') {
    const out = [];
    for (const entry of MACOS_TERMINALS) {
      const found = macAppPath(entry, env);
      if (found) out.push({ id: entry.id, name: entry.name, app: entry.app, path: found });
    }
    return out;
  }
  if (platform === 'win32') {
    const out = [];
    if (findBinaryInPath('wt', { env, platform })) out.push({ id: 'wt', name: 'Windows Terminal', app: 'wt' });
    out.push({ id: 'cmd', name: 'Command Prompt', app: 'cmd' });
    return out;
  }
  const out = [];
  for (const [name] of LINUX_TERMINALS) {
    const found = findBinaryInPath(name, { env, platform: 'linux' });
    if (found) out.push({ id: name, name, app: found });
  }
  return out;
}

function findLinuxTerminal(env, preferred = '') {
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
  const candidates = [preferred, String(env.VITAMIN_TERMINAL || env.SLIVERBACK_TERMINAL || '').trim(), String(env.TERMINAL || '').trim()].filter(Boolean);
  for (const own of candidates) {
    const command = path.isAbsolute(own) ? (isExecutableFile(own, 'linux') ? own : null) : findBinaryInPath(own, { env, platform: 'linux' });
    const known = LINUX_TERMINALS.find(([name]) => name === path.basename(own));
    if (command) return { command, args: known ? known[1] : ['-e'], app: path.basename(command) };
  }
  for (const [name, args] of LINUX_TERMINALS) {
    const command = findBinaryInPath(name, { env, platform: 'linux' });
    if (command) return { command, args, app: name };
  }
  return null;
}

function resolveMacTerminal(env, preferred = '') {
  const wanted = String(preferred || env.VITAMIN_TERMINAL || env.SLIVERBACK_TERMINAL || '').trim().toLowerCase();
  if (wanted && wanted !== 'auto') {
    const match = MACOS_TERMINALS.find((t) => t.id === wanted || t.name.toLowerCase() === wanted || t.app.toLowerCase() === wanted);
    if (match && macAppPath(match, env)) return match;
  }
  return MACOS_TERMINALS[0]; // Terminal.app: reliable default unless the person chose another.
}

/** Run the handoff's script in a new terminal window. Returns the terminal app name; rejects if launch fails. */
async function runInTerminal(scriptPath, { cwd, env, platform, terminal = '' }) {
  let command = 'open';
  let args = ['-a', 'Terminal', scriptPath];
  let appName = 'Terminal';
  if (platform === 'darwin') {
    // macOS labels files written by a browser's processes as downloads and won't open them. This one
    // is ours, written just now for the person's click. Without a label xattr fails, which is fine.
    await new Promise((resolve) => execFile('xattr', ['-d', 'com.apple.quarantine', scriptPath], { env }, () => resolve()));
    const chosen = resolveMacTerminal(env, terminal);
    appName = chosen.app;
    if (chosen.style === 'open-exec') {
      args = ['-na', chosen.app, '--args', ...chosen.execArgs, scriptPath];
    } else {
      args = ['-a', chosen.app, scriptPath];
    }
  } else if (platform === 'win32') {
    const wt = findBinaryInPath('wt', { env, platform });
    if (wt && String(terminal || '').toLowerCase() !== 'cmd') {
      command = wt;
      args = ['new-tab', '-d', cwd, 'cmd.exe', '/k', scriptPath];
      appName = 'Windows Terminal';
    } else {
      command = 'cmd.exe';
      args = ['/c', 'start', '""', 'cmd.exe', '/k', scriptPath];
      appName = 'Command Prompt';
    }
  } else {
    const found = findLinuxTerminal(env, terminal);
    if (!found) throw new Error('no_terminal_found');
    command = found.command;
    args = [...found.args, '/bin/sh', scriptPath];
    appName = found.app;
  }
  const child = spawn(command, args, { cwd, env, detached: true, stdio: 'ignore', shell: false });
  // Some terminals return at once, others stay until the window closes: only an early failure counts.
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 1500);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('exit', (code) => { clearTimeout(timer); if (code) reject(new Error(`terminal_exit_${code}`)); else resolve(); });
  });
  child.unref();
  return appName;
}

function isTerminalCliLaunch(agent, spec) {
  if (spec.launchMode !== 'cli') return false;
  if (TERMINAL_AGENTS.has(agent.id)) return true;
  if (agent.id === 'antigravity' && isAgyCommand(spec.command)) return true;
  return false;
}

function shellQuote(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_\/.:=@%+-]+$/.test(s)) return s;
  return process.platform === 'win32' ? `"${s.replace(/"/g, '""')}"` : `'${s.replace(/'/g, `'\\''`)}'`;
}

function defaultPrompt({ staged, task, url, siteKey }) {
  const ws = staged.workspaceDir;
  const quoteIfNested = (p) => {
    const r = path.relative(ws, p);
    return r.includes(path.sep) ? `"${r}"` : r;
  };
  const files = [
    ...(staged.taskPath && staged.handoffDir ? [quoteIfNested(staged.taskPath)] : []),
    quoteIfNested(staged.claudeMdPath || path.join(ws, 'CLAUDE.md')),
    'AGENTS.md',
  ];
  const readList = files.length > 2 ? `${files.slice(0, -1).join(', ')} and ${files.at(-1)}` : files.join(' and ');
  const target = url || siteKey || 'this site';
  return task
    ? `Read ${readList}, then complete this task on ${target}: ${String(task).trim()}`
    : `Read ${readList}. This is a live Sliverback workspace for ${target}.`;
}

/**
 * Stage the workspace (see `prepareAgentHandoffWorkspace`; pass `staged` to reuse an earlier
 * result) and launch the chosen agent.
 *
 * Extra options: `agentId` (alias of `agent`), `prompt` (overrides the generated one),
 * `extraArgs` (array, or `{ [agentId]: array }`), `env` (base environment for detection and the
 * child), `platform`. Terminal agents (Claude Code, Codex, Aider) only run with
 * `interactive: true`; otherwise the result carries the exact command to run (`shellCommand`).
 */
export async function launchAgentHandoff(options = {}) {
  const {
    agent = 'auto',
    agentId = '',
    siteKey = '',
    url = '',
    siteUrl = '',
    task = '',
    daemonUrl = DEFAULT_DAEMON_URL,
    dryRun = false,
    prepareOnly = false,
    interactive = false,
    prefer = 'auto',
    openTerminal = false,
    terminal = '',
    prompt = '',
    extraArgs = [],
    staged: preStaged = null,
    env = process.env,
    platform = process.platform,
  } = options;
  const detected = detectInstalledAgents({ env, platform });
  const wanted = normalizeAgentId(agentId || agent);
  const chosen = wanted === 'auto'
    ? detected.installed[0]
    : detected.agents.find((a) => a.id === wanted && a.installed);

  const staged = preStaged || prepareAgentHandoffWorkspace({ ...options, env, dryRun });
  if (!staged.ok) {
    return { ok: false, agent: wanted, agentId: wanted, staged, launched: false, dryRun: Boolean(dryRun), error: staged.error, detail: staged.detail };
  }
  const workspaceDir = staged.workspaceDir;

  if (!chosen) {
    return {
      ok: Boolean(prepareOnly || dryRun),
      agent: wanted,
      agentId: wanted,
      staged,
      launched: false,
      dryRun: Boolean(dryRun),
      installed: false,
      error: prepareOnly || dryRun ? undefined : `agent_not_installed:${wanted}`,
      installedAgents: detected.installed.map((a) => a.id),
      workspaceDir,
    };
  }

  const pageUrl = url || siteUrl;
  const agentPrompt = prompt || defaultPrompt({ staged, task, url: pageUrl, siteKey });
  const spec = buildSafeLaunchSpec({
    agent: chosen,
    workspaceDir,
    prompt: agentPrompt,
    platform,
    prefer,
    extraArgs: Array.isArray(extraArgs) ? extraArgs : (extraArgs?.[chosen.id] || []),
  });
  const shellCommand = `cd ${shellQuote(spec.cwd)} && ${[spec.command, ...spec.args].map(shellQuote).join(' ')}`;
  const base = {
    agent: chosen.id,
    agentId: chosen.id,
    name: chosen.name,
    agentName: chosen.name,
    cliLabel: chosen.cliLabel,
    desktopLabel: chosen.desktopLabel,
    cliInstalled: chosen.cliInstalled,
    desktopInstalled: chosen.desktopInstalled,
    modes: chosen.modes,
    installed: true,
    staged,
    command: [spec.command, ...spec.args],
    executable: spec.command,
    args: spec.args,
    cwd: spec.cwd,
    launchMode: spec.launchMode,
    shellCommand,
    prompt: agentPrompt,
    deepLink: spec.deepLink || null,
    // 'sent': the agent starts on it. 'composer': waiting for the person to press Enter. 'none': they paste it.
    promptDelivery: spec.deepLink ? 'composer' : isTerminalCliLaunch(chosen, spec) ? 'sent' : 'none',
    workspaceDir,
    dryRun: Boolean(dryRun),
  };
  if (dryRun || prepareOnly) return { ok: true, ...base, launched: false };

  const helperDirs = [staged.gitHelperDir, BIN_DIR].filter(Boolean);
  const childEnv = {
    ...env,
    PATH: [...helperDirs, env.PATH || ''].join(path.delimiter),
    SLIVERBACK_DAEMON_URL: env.SLIVERBACK_DAEMON_URL || daemonUrl,
  };

  // Terminal agents (Claude Code, Codex, Antigravity `agy`, Gemini CLI, OpenCode, Pi, Aider) are
  // interactive TUIs. When requested from a desktop UI on macOS or Linux (`openTerminal: true`), a terminal runs a
  // self-contained script; otherwise run interactively or return `shellCommand`.
  if (isTerminalCliLaunch(chosen, spec)) {
    if (openTerminal && !interactive) {
      try {
        const scriptDir = staged.handoffDir || workspaceDir;
        fs.mkdirSync(scriptDir, { recursive: true, mode: 0o700 });
        const win = platform === 'win32';
        const scriptPath = path.join(scriptDir, win ? 'launch.cmd' : 'launch.command');
        if (!staged.handoffDir) addGitExclude(workspaceDir, win ? '/launch.cmd' : '/launch.command');
        const envVars = ['DAEMON_URL', 'HOME', 'AUTH_HOME', 'CONTAINER', 'PROFILE'].map((name) => `SLIVERBACK_${name}`).filter((name) => childEnv[name]);
        const script = win
          ? [
              '@echo off',
              helperDirs.length ? `set "PATH=${helperDirs.join(';')};%PATH%"` : '',
              ...envVars.map((name) => `set "${name}=${String(childEnv[name]).replace(/"/g, '')}"`),
              `cd /d "${spec.cwd}" || exit /b 1`,
              `${[spec.command, ...spec.args].map((a) => `"${String(a).replace(/"/g, '""')}"`).join(' ')}`,
              '',
            ].filter(Boolean).join('\r\n')
          : [
              '#!/bin/sh',
              helperDirs.length ? `export PATH=${shellQuote(helperDirs.join(path.delimiter))}:"$PATH"` : '',
              // Terminal starts with the person's own environment: carry over the daemon, store and owner.
              ...envVars.map((name) => `export ${name}=${shellQuote(childEnv[name])}`),
              `cd ${shellQuote(spec.cwd)} || exit 1`,
              `exec ${[spec.command, ...spec.args].map(shellQuote).join(' ')}`,
              '',
            ].filter(Boolean).join('\n');
        fs.writeFileSync(scriptPath, script, { mode: 0o700 });
        const terminalApp = await runInTerminal(scriptPath, { cwd: spec.cwd, env: childEnv, platform, terminal });
        return { ok: true, ...base, launched: true, terminalLaunched: true, terminalApp, scriptPath };
      } catch (err) {
        return {
          ok: true,
          ...base,
          launched: false,
          terminalLaunched: false,
          hint: `${chosen.cliLabel || chosen.name} runs in your terminal. Start it with: ${shellCommand}`,
          detail: String(err?.message || err),
        };
      }
    }
    if (!interactive) {
      return { ok: true, ...base, launched: false, hint: `${chosen.cliLabel || chosen.name} runs in your terminal. Start it with: ${shellCommand}` };
    }
    const exitCode = await new Promise((resolve) => {
      const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: childEnv, stdio: 'inherit', shell: false });
      child.once('error', () => resolve(127));
      child.once('exit', (code) => resolve(code ?? 0));
    });
    return { ok: exitCode === 0, ...base, launched: true, exitCode };
  }

  let child;
  try {
    child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: childEnv, detached: true, stdio: 'ignore', shell: false });
    await once(child, 'spawn');
    child.unref();
  } catch (err) {
    return { ok: false, ...base, launched: false, error: 'agent_launch_failed', detail: String(err?.message || err) };
  }
  return { ok: true, ...base, launched: true, pid: child.pid };
}

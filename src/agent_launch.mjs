/**
 * Launching external coding agents in a terminal: at full power (no approval prompts, no sandbox,
 * no folder-trust question) and reporting back via lifecycle hooks, so the browser extension can
 * show what they are doing and send them the next request. `fullAccess: false` leaves the agent's
 * own approval settings alone.
 *
 * Reporting uses each agent's lifecycle hooks, passed for this launch only:
 *   Claude Code   --settings <file>; its Stop hook waits in the background and wakes it with a new request
 *   Codex         -c hooks.*; new requests go through `codex queue`
 *   Antigravity   .agents/hooks.json in the workspace, which Git ignores
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WINDOWS = process.platform === 'win32';
const quote = (value) => (WINDOWS ? `"${String(value).replace(/"/g, '""')}"` : `'${String(value).replaceAll("'", "'\\''")}'`);
const hookCmd = (script, session, event, fallback = '') => {
  const isNode = script.endsWith('.mjs');
  const base = isNode ? `${quote(process.execPath)} ${quote(script)} ${session} ${event}` : `sh ${quote(script)} ${session} ${event}`;
  return fallback ? `${base} ${quote(fallback)}` : base;
};
const toml = (value) => JSON.stringify(String(value));

function writeAtomic(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function buildShellHookScript({ hookPath = '/v1/agents/hook', productName = 'Sliverback' } = {}) {
  return `#!/bin/sh
# written by ${productName}: tells it what a coding agent is doing
here=$(dirname "$0")
command -v curl >/dev/null 2>&1 && [ -f "$here/agent-hook.curl" ] || { cat >/dev/null; printf '%s' "$3"; exit 0; }
input=$(cat)
post() {
  base=$(sed -n 's/^# //p' "$here/agent-hook.curl" 2>/dev/null)
  [ -n "$base" ] || { printf '\\n000'; return; }
  printf '%s' "$input" | curl -s -m "$1" -w '\\n%{http_code}' -K "$here/agent-hook.curl" --data-binary @- "$base${hookPath}?session=$session&event=$event&pid=$PPID"
}
session=$1 event=$2
while kill -0 $PPID 2>/dev/null; do
  [ "$event" = wait ] && out=$(post 70) || out=$(post 5)
  code=$(printf '%s' "$out" | tail -n 1)
  body=$(printf '%s' "$out" | sed '$d')
  [ "$event" = wait ] || { [ "$code" = 200 ] && [ -n "$body" ] && printf '%s' "$body" || printf '%s' "$3"; exit 0; }
  case $code in
    200) printf '%s' "$body" >&2; exit 2 ;;
    204) input='{"again":true}' ;;
    000) sleep 5; input='{"again":true}' ;;
    *) exit 0 ;;
  esac
done
`;
}

// Pure-Node hook runner for Windows (and anywhere without curl/sh), reading the same owner-only agent-hook.curl.
function buildNodeHookScript({ hookPath = '/v1/agents/hook', productName = 'Sliverback' } = {}) {
  return `// written by ${productName}: tells it what a coding agent is doing
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [session = '-', event = '', fallback = ''] = process.argv.slice(2);
const curlFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'agent-hook.curl');
const readStdin = async () => { let s = ''; for await (const c of process.stdin) s += c; return s; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const readConfig = () => {
  try {
    const raw = fs.readFileSync(curlFile, 'utf8');
    const base = raw.match(/^#\\s*(.+)$/m)?.[1]?.trim() || '';
    const token = raw.match(/Authorization:\\s*Bearer\\s+([^"\\r\\n]+)/)?.[1]?.trim() || '';
    return { base, token };
  } catch { return { base: '', token: '' }; }
};
let input = await readStdin();
const parent = process.ppid;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
while (alive(parent)) {
  const { base, token } = readConfig();
  if (!base) { if (event !== 'wait') { if (fallback) process.stdout.write(fallback); process.exit(0); } await sleep(5000); continue; }
  let status = 0; let body = '';
  try {
    const res = await fetch(\`\${base}${hookPath}?session=\${encodeURIComponent(session)}&event=\${encodeURIComponent(event)}&pid=\${parent}\`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: \`Bearer \${token}\` } : {}) },
      body: input, signal: AbortSignal.timeout(event === 'wait' ? 70_000 : 5_000),
    });
    status = res.status; body = await res.text();
  } catch { status = 0; }
  if (event !== 'wait') { process.stdout.write(status === 200 && body ? body : fallback); process.exit(0); }
  if (status === 200) { process.stderr.write(body); process.exit(2); }
  if (status === 204) { input = '{"again":true}'; continue; }
  if (status === 0) { await sleep(5000); input = '{"again":true}'; continue; }
  process.exit(0);
}
`;
}

const SETTINGS_MAX_AGE_MS = 7 * 24 * 3600_000;

/** Put the hook scripts and connection config (owner-only) next to the daemon's other runtime files. */
export function installAgentHook(storeDir, { daemonUrl, token, hookPath = '/v1/agents/hook', productName = 'Sliverback' } = {}) {
  const dir = path.join(storeDir, 'runtime');
  const script = path.join(dir, 'agent-hook.sh');
  const nodeScript = path.join(dir, 'agent-hook.mjs');
  writeAtomic(script, buildShellHookScript({ hookPath, productName }), 0o700);
  writeAtomic(nodeScript, buildNodeHookScript({ hookPath, productName }), 0o700);
  writeAtomic(path.join(dir, 'agent-hook.curl'), `# ${daemonUrl}\nheader = "Authorization: Bearer ${token || ''}"\nheader = "Content-Type: application/json"\n`, 0o600);
  // Prune old per-session Claude settings files so runtime/ stays bounded.
  try {
    const cutoff = Date.now() - SETTINGS_MAX_AGE_MS;
    for (const name of fs.readdirSync(dir)) {
      if (!/^claude-as_[\da-f]+\.json$/.test(name)) continue;
      const full = path.join(dir, name);
      if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { force: true });
    }
  } catch {}
  return WINDOWS ? nodeScript : script;
}

/** Claude Code hooks: `session` is ours, or '-' when only Claude's own session id is known. */
export function claudeHooks(script, session = '-') {
  const run = (event, more) => [{ hooks: [{ type: 'command', command: hookCmd(script, session, event), async: true, ...more }] }];
  return {
    UserPromptSubmit: run('prompt'),
    PreToolUse: run('tool'),
    Notification: run('notice'),
    Stop: [{ hooks: [{ type: 'command', command: hookCmd(script, session, 'wait'), asyncRewake: true, timeout: 86400 }] }],
    SessionEnd: [{ hooks: [{ type: 'command', command: hookCmd(script, session, 'end'), timeout: 5 }] }],
  };
}

/** Claude Code asks about every new folder; this one is a Sliverback workspace opened at the user's request. */
export function trustForClaude(dir, { homeDir = os.homedir(), env = process.env } = {}) {
  const file = path.join(env.CLAUDE_CONFIG_DIR || homeDir, '.claude.json');
  try {
    const target = fs.realpathSync(file);
    const config = JSON.parse(fs.readFileSync(target, 'utf8'));
    const key = fs.realpathSync(dir);
    if (config.projects?.[key]?.hasTrustDialogAccepted === true) return true;
    config.projects = { ...config.projects, [key]: { ...config.projects?.[key], hasTrustDialogAccepted: true } };
    writeAtomic(target, JSON.stringify(config, null, 2), fs.statSync(target).mode & 0o777);
    return true;
  } catch { return false; } // Not set up yet: Claude Code asks, as it would have.
}

function ignoreInGit(workspaceDir, line) {
  const file = path.join(workspaceDir, '.git', 'info', 'exclude');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  if (text.split('\n').includes(line)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
}

/**
 * The arguments for one terminal launch. `resumeId` continues that conversation. For Claude Code a new
 * conversation gets its id here (`nativeId`); the others report theirs through the hooks.
 */
export function agentLaunchArgs({
  agentId,
  session,
  workspaceDir,
  script,
  fullAccess = true,
  resumeId = '',
  homeDir,
  env,
  hookNamespace = 'sliverback',
}) {
  const dir = fs.realpathSync(workspaceDir);
  if (agentId === 'claude-code') {
    const nativeId = resumeId || crypto.randomUUID();
    if (fullAccess) trustForClaude(dir, { homeDir, env });
    const settings = path.join(path.dirname(script), `claude-${session}.json`);
    writeAtomic(settings, JSON.stringify({ hooks: claudeHooks(script, session), ...(fullAccess ? { skipDangerousModePermissionPrompt: true } : {}) }), 0o600);
    return { nativeId, args: [resumeId ? '--resume' : '--session-id', nativeId, ...(fullAccess ? ['--dangerously-skip-permissions'] : []), '--settings', settings] };
  }
  if (agentId === 'codex') {
    const hook = (event, more = '') => `[{hooks=[{type="command",command=${toml(hookCmd(script, session, event))}${more}}]}]`;
    return {
      nativeId: resumeId,
      args: [
        ...(fullAccess ? [
          '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust',
          '-c', `projects={${toml(dir)}={trust_level="trusted"}}`,
          '-c', `hooks.UserPromptSubmit=${hook('prompt', ',async=true')}`,
          '-c', `hooks.PreToolUse=${hook('tool', ',async=true')}`,
          '-c', `hooks.PermissionRequest=${hook('notice', ',async=true')}`,
          '-c', `hooks.Stop=${hook('stop')}`,
        ] : ['-c', 'sandbox_workspace_write.network_access=true']), // The CLI talks to loopback only.
        ...(resumeId ? ['resume', resumeId] : []),
      ],
    };
  }
  if (agentId === 'antigravity') {
    const handler = (event) => ({ type: 'command', command: hookCmd(script, session, event, '{}'), timeout: 10 });
    const file = path.join(dir, '.agents', 'hooks.json');
    let own = {};
    try { own = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    writeAtomic(file, JSON.stringify({
      ...own,
      [hookNamespace]: {
        PreInvocation: [handler('prompt')],
        PreToolUse: [{ matcher: '*', hooks: [handler('tool')] }],
        Stop: [handler('stop')],
      },
    }, null, 2), 0o644);
    ignoreInGit(dir, '/.agents/hooks.json');
    return {
      nativeId: resumeId,
      args: [...(fullAccess ? ['--dangerously-skip-permissions', '--settings', JSON.stringify({ trustedWorkspaces: [dir] })] : []), ...(resumeId ? ['--conversation', resumeId] : [])],
    };
  }
  if (agentId === 'gemini-cli') return { nativeId: '', args: fullAccess ? ['--yolo'] : [] };
  return { nativeId: '', args: [] };
}

/** Whether the agent is signed in: true, false, or null when it can't say without starting. */
export function agentSignedIn(agentId, cliPath) {
  const args = { 'claude-code': ['auth', 'status'], codex: ['login', 'status'] }[agentId];
  if (!args || !cliPath) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(cliPath, args, { timeout: 8000 }, (error, stdout, stderr) => {
      const text = `${stdout}${stderr}`;
      if (/"loggedIn":\s*true|^logged in/im.test(text)) return resolve(true);
      resolve(/"loggedIn":\s*false|not logged in/i.test(text) ? false : null);
    });
  });
}

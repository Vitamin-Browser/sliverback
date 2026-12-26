/**
 * External coding agents at work: one session per conversation, whoever started it.
 * The browser extension shows them (popup, sidebar, or chrome notices), and requests made in
 * the browser reach the agent already working on the page.
 *
 * What a session knows comes from the agent's lifecycle hooks (`agent_launch.mjs`) and from the
 * CLI commands (`sliverback` / `vitamin`) it runs.
 * States: starting, working, waiting (needs the user), idle (done with its turn), ended.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './sliverback_store.mjs';

const MAX_SESSIONS = 40;
const LOG_LINES = 40;
const QUIET_MS = 120_000; // An agent without hooks that ran no command for this long is done with its turn.
const WAIT_MS = 55_000;
const NAMES = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  'gemini-cli': 'Gemini CLI',
  opencode: 'OpenCode',
  pi: 'Pi',
  cursor: 'Cursor',
  aider: 'Aider',
};
const PROCESS = {
  'claude-code': /(?:^|\/)claude$|\/claude\/versions\//i,
  codex: /(?:^|\/)codex[^/]*$/i,
  antigravity: /(?:^|\/)(?:agy|antigravity)[^/]*$/i,
  opencode: /(?:^|\/)opencode$/i,
};

const clean = (text, max = 140) => {
  const line = String(text || '').replace(/[`*_#>]+/g, '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

/** A few words for a tool call, from any agent's hook; '' for the ones not worth showing. */
export function toolLabel(input) {
  const name = String(input.tool_name || input.toolName || input.toolCall?.name || '');
  let args = input.tool_input || input.toolInput || input.toolArgs || input.toolCall?.args || {};
  if (typeof args === 'string') args = { command: args };
  const file = args.file_path || args.path || args.filePath || args.Path || args.AbsolutePath || args.TargetFile || args.notebook_path || '';
  const base = file ? path.basename(String(file)) : '';
  const command = Array.isArray(args.command) ? args.command.join(' ') : String(args.command || args.CommandLine || args.cmd || '');
  if (/patch|edit|write|replace|create/i.test(name)) {
    const patched = command.match(/\*\*\* (?:Update|Add) File: (.+)/)?.[1];
    return base || patched ? `Editing ${base || path.basename(patched.trim())}` : 'Editing files';
  }
  if (command) return /(?:^|[/\s'"])(?:vitamin|sliverback)['"]?\s/.test(command) ? '' : clean(args.description || `Running ${command}`, 70);
  if (/read|view/i.test(name)) return base ? `Reading ${base}` : 'Reading files';
  if (/grep|glob|search|find|list/i.test(name)) return 'Searching the code';
  if (/task|agent/i.test(name)) return 'Working with a helper agent';
  return '';
}

const originOf = (url) => { try { const u = new URL(String(url || '')); return /^https?:$/.test(u.protocol) ? u.origin : ''; } catch { return ''; } };
const realDir = (dir) => { if (!dir) return ''; try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };

export function createAgentSessions({ homeDir, productName = 'Sliverback', defaultActivityLabel = '' } = {}) {
  const file = path.join(homeDir, 'agent_sessions.json');
  const sessions = new Map();
  const waiters = new Map(); // session id -> { finish }
  const activityFallback = defaultActivityLabel || `Using ${productName}`;
  let broadcast = () => {};
  let announceTimer = null;
  let watchTimer = null;
  let dirty = false;

  const ps = (args, done) => execFile('ps', args, { maxBuffer: 4 << 20 }, (error, out) => done(error ? '' : out));

  try {
    for (const s of JSON.parse(fs.readFileSync(file, 'utf8')).sessions) {
      const restored = { ...s, queue: s.queue || [], state: s.pid && alive(s.pid) ? s.state : 'ended' };
      if (restored.state === 'ended') { restored.pid = null; restored.hooked = false; }
      sessions.set(s.id, restored);
      // Verify restored PIDs still belong to the same agent, not a recycled process.
      if (restored.pid && process.platform !== 'win32') {
        const pid = restored.pid;
        ps(['-o', 'comm=', '-p', String(pid)], (comm) => {
          if (restored.pid === pid && !PROCESS[restored.agent]?.test(comm.trim())) set(restored, 'ended', 'Closed');
        });
      }
    }
  } catch {}

  /** What the browser and the CLI see. */
  const show = (s) => ({
    id: s.id,
    agent: s.agent,
    name: s.name,
    mode: s.mode,
    state: s.state,
    label: s.label,
    task: s.task,
    siteKey: s.siteKey,
    url: s.url,
    tabId: s.tabId,
    host: (() => { try { return new URL(s.url).host; } catch { return ''; } })(),
    log: s.log.slice(-LOG_LINES),
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    workspaceDir: s.workspaceDir,
    canResume: Boolean(s.workspaceDir && s.siteKey),
    queued: s.queue.length,
    previewActive: Boolean(s.previewActive),
    published: Boolean(s.published),
    terminal: s.terminal || '',
  });
  const list = () => [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(show);

  function changed(s) {
    s.updatedAt = Date.now();
    dirty = true;
    if (!announceTimer) {
      announceTimer = setTimeout(() => {
        announceTimer = null;
        dirty = false;
        broadcast('agent_sessions', { sessions: list().slice(0, 12) });
        for (const old of [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(MAX_SESSIONS)) sessions.delete(old.id);
        try { writeJsonAtomic(file, { sessions: [...sessions.values()] }); } catch {}
      }, 120);
      announceTimer.unref?.();
    }
    if (!watchTimer) {
      watchTimer = setInterval(watch, 4000);
      watchTimer.unref?.();
    }
  }

  /** Notice agents that were closed, and quiet ones that can't say they are done. */
  function watch() {
    let open = 0;
    for (const s of sessions.values()) {
      if (s.state === 'ended') continue;
      open += 1;
      if (s.pid && !alive(s.pid)) set(s, 'ended', 'Closed');
      else if (!s.hooked && s.state === 'working' && Date.now() - s.updatedAt > QUIET_MS) {
        if (s.queue.length) set(s, 'waiting', 'Hasn’t seen your request yet. Resume to send it');
        else set(s, 'idle');
      } else if (!s.pid && Date.now() - s.updatedAt > 6 * 3600_000) set(s, 'ended');
    }
    if (!open) { clearInterval(watchTimer); watchTimer = null; }
  }

  function note(s, text) {
    if (!text || s.log.at(-1)?.text === text) return;
    s.log.push({ at: Date.now(), text });
    if (s.log.length > LOG_LINES) s.log.splice(0, s.log.length - LOG_LINES);
  }
  function set(s, state, label = '') {
    if (s.state === state && (!label || s.label === label)) return;
    s.state = state;
    if (label) { s.label = label; note(s, label); }
    if (state !== 'idle') release(s.id);
    if (state === 'ended') { s.pid = null; s.hooked = false; }
    changed(s);
  }

  function create({
    agent,
    siteKey = '',
    url = '',
    tabId = null,
    task = '',
    mode = 'cli',
    workspaceDir = '',
    nativeId = '',
    fullAccess = true,
    terminal = '',
    state = 'starting',
    label = 'Starting',
  }) {
    const s = {
      id: `as_${crypto.randomBytes(6).toString('hex')}`,
      agent,
      name: NAMES[agent] || agent,
      siteKey,
      url,
      tabId,
      task: clean(task, 200),
      mode,
      workspaceDir,
      nativeId,
      fullAccess,
      terminal,
      state,
      label,
      log: [],
      queue: [],
      pid: null,
      hooked: false,
      stopped: false,
      previewActive: false,
      published: false,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    note(s, label);
    sessions.set(s.id, s);
    changed(s);
    return s;
  }

  const byNative = (nativeId) => nativeId && [...sessions.values()].find((s) => s.nativeId === nativeId);
  const newest = (test) => [...sessions.values()].filter(test).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  /** The agent already on this site (or page/tab, before a siteKey is saved): the one a new request should go to. */
  const forSite = ({ siteKey = '', url = '', tabId = null, agent = '' }) => {
    const origin = originOf(url);
    if (!siteKey && !origin && !Number.isInteger(tabId)) return null;
    const sameAgent = (s) => s.state !== 'ended' && (!agent || s.agent === agent);
    return (siteKey && newest((s) => sameAgent(s) && s.siteKey === siteKey))
      || (origin && newest((s) => sameAgent(s) && originOf(s.url) === origin))
      || (Number.isInteger(tabId) && newest((s) => sameAgent(s) && s.tabId === tabId))
      || null;
  };
  /** The agent among the ancestors of `pid`: hooks and commands run a few shells below it. */
  function findProcess(s, pid) {
    if (s.pid || !Number.isInteger(pid) || pid < 2 || process.platform === 'win32') return;
    ps(['-axo', 'pid=,ppid=,comm='], (out) => {
      if (s.pid) return;
      const table = new Map(out.split('\n').map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map((m) => [Number(m[1]), { parent: Number(m[2]), command: m[3].trim() }]));
      for (let at = pid, steps = 0; at > 1 && steps < 12; steps += 1) {
        const entry = table.get(at);
        if (!entry) return;
        if (PROCESS[s.agent]?.test(entry.command)) {
          // A desktop app runs all its conversations in one process: that one isn't ours to follow or end.
          const found = at;
          ps(['-o', 'args=', '-p', String(found)], (args) => { if (args && !/app-server|language_server/.test(args)) s.pid = found; });
          return;
        }
        at = entry.parent;
      }
    });
  }
  /** End the agent's process, if that is still what the number means. */
  function endProcess(s) {
    const { pid } = s;
    s.pid = null;
    if (pid) ps(['-o', 'comm=', '-p', String(pid)], (command) => { if (PROCESS[s.agent]?.test(command.trim())) try { process.kill(pid, 'SIGTERM'); } catch {} });
    return Boolean(pid);
  }

  // ---- Requests for the agent ------------------------------------------------------------------

  function release(id, answer = null) {
    const waiter = waiters.get(id);
    if (!waiter) return false;
    waiters.delete(id);
    waiter.finish(answer);
    return true;
  }
  /** Wait for a request: `{ text }`, `{ again: true }` after a while, or null when somebody else took over. */
  function wait(s, waitMs, gone) {
    release(s.id);
    const text = takeQueue(s);
    if (text) { taken(s, text); return Promise.resolve({ text }); }
    return new Promise((resolve) => {
      const timer = setTimeout(() => { waiters.delete(s.id); resolve({ again: true }); }, waitMs);
      timer.unref?.();
      const finish = (answer) => { clearTimeout(timer); resolve(answer); };
      waiters.set(s.id, { finish });
      gone?.(() => { if (waiters.get(s.id)?.finish === finish) waiters.delete(s.id); clearTimeout(timer); resolve(null); });
    });
  }
  function taken(s, text) {
    s.stopped = false;
    s.task = clean(text.split('\n')[0], 200);
    s.state = 'working';
    s.label = 'On it';
    note(s, `You: ${s.task}`);
    changed(s);
  }
  /** Hand `text` to a waiting agent, or leave it for the end of its turn. False: it must be sent another way. */
  function deliver(s, text) {
    if (waiters.has(s.id)) { taken(s, text); return release(s.id, { text }); }
    if (s.state === 'working' && s.hooked) return enqueue(s, text);
    return false;
  }
  /** For the end of its turn, or its next CLI command. */
  function enqueue(s, text) {
    s.queue.push(text);
    note(s, `You: ${clean(text.split('\n')[0], 120)}`);
    s.label = 'Your next request is queued';
    changed(s);
    return true;
  }
  const takeQueue = (s) => (s.queue.length ? s.queue.splice(0).join('\n\n---\n\n') : '');

  /** One CLI command, reported by the CLI. */
  function activity({ agent, nativeId = '', siteKey = '', url = '', tabId = null, text = '', failed = false, pid = null, workspaceDir = '' }) {
    const dir = realDir(workspaceDir);
    const matchSite = (x) => (!siteKey || !x.siteKey || x.siteKey === siteKey) && (!dir || !x.workspaceDir || realDir(x.workspaceDir) === dir);
    let s = byNative(nativeId)
      || newest((x) => x.agent === agent && x.state !== 'ended' && !x.nativeId && matchSite(x))
      || newest((x) => x.agent === agent && x.stopped && !x.nativeId && matchSite(x) && Date.now() - x.updatedAt < QUIET_MS);
    if (!s) s = create({ agent, nativeId, siteKey, url, tabId, workspaceDir, mode: 'own', state: 'working', label: text || activityFallback });
    if (nativeId && !s.nativeId) s.nativeId = nativeId;
    if (siteKey) s.siteKey = siteKey;
    if (url) s.url = url;
    if (Number.isInteger(tabId)) s.tabId = tabId;
    if (workspaceDir) s.workspaceDir = workspaceDir;
    findProcess(s, pid);
    if (s.stopped) return { session: s.id, stopped: true };
    if (text) { s.state = 'working'; s.label = failed ? `${text}: didn’t work` : text; note(s, s.label); }
    // An agent without hooks hears about a new request here.
    const request = s.hooked || !text ? '' : takeQueue(s);
    changed(s);
    return { session: s.id, stopped: false, ...(request ? { request } : {}) };
  }

  /** Record hook metadata (`hooked`, `nativeId`, `pid`) without changing state. */
  function touchHook(s, input, pid) {
    s.hooked = true;
    const nativeId = String(input.session_id || input.conversationId || '');
    if (nativeId) s.nativeId = nativeId;
    findProcess(s, pid);
  }

  /** One hook call. Returns what the hook prints (Codex and Antigravity continue with a queued request that way). */
  function hook(s, event, input, pid) {
    touchHook(s, input, pid);
    if (event === 'prompt') {
      // Antigravity's PreInvocation runs before every model call (invocationNum > 0), not only new user turns.
      if (s.stopped && Number(input.invocationNum) > 0) {
        return s.agent === 'antigravity'
          ? JSON.stringify({ terminationBehavior: 'terminate', injectSteps: [{ errorMessage: { userMessage: `Stopped from ${productName}.` } }] })
          : '';
      }
      s.stopped = false;
      set(s, 'working', s.state === 'working' ? '' : 'Thinking');
      return '';
    }
    if (s.stopped) return '';
    if (event === 'tool') set(s, 'working', toolLabel(input));
    else if (event === 'notice') {
      const kind = String(input.notification_type || input.hook_event_name || '');
      if (/permission|elicitation_(?:url_)?dialog|needs_input/i.test(kind)) set(s, 'waiting', clean(input.message, 120) || `${s.name} has a question`);
    } else if (event === 'end') set(s, 'ended', 'Closed');
    else if (event === 'stop') {
      if (input.fullyIdle === false) return '';
      const reason = takeQueue(s);
      if (reason) {
        taken(s, reason);
        return JSON.stringify({ decision: s.agent === 'antigravity' ? 'continue' : 'block', reason });
      }
      const ended = input.terminationReason === 'USER_CANCELED' ? 'Stopped' : input.error ? clean(input.error) || 'Could not finish' : '';
      set(s, 'idle', ended || clean(input.last_assistant_message) || 'Done');
    }
    return '';
  }

  /** Reflect preview / publish / rollback events for sessions working on `siteKey`. */
  function siteChanged(siteKey, kind) {
    if (!siteKey) return;
    for (const s of sessions.values()) {
      if (siteKey !== '*' && s.siteKey !== siteKey) continue;
      if (kind === 'preview') {
        if (s.state === 'ended' && Date.now() - s.updatedAt > QUIET_MS) continue;
        s.previewActive = true;
        s.published = false;
        note(s, 'Preview on page');
        changed(s);
      } else if (kind === 'preview_cleared') {
        if (!s.previewActive) continue;
        s.previewActive = false;
        changed(s);
      } else if (kind === 'published') {
        if (s.state === 'ended' && !s.previewActive && Date.now() - s.updatedAt > QUIET_MS) continue;
        s.previewActive = false;
        s.published = true;
        note(s, 'Published');
        changed(s);
      } else if (kind === 'rolled_back') {
        if (!s.published && !s.previewActive) continue;
        s.previewActive = false;
        s.published = false;
        note(s, 'Undid last publish');
        changed(s);
      }
    }
  }

  return {
    list,
    show,
    create,
    set,
    note,
    changed,
    wait,
    deliver,
    enqueue,
    takeQueue,
    endProcess,
    activity,
    hook,
    touchHook,
    forSite,
    taken,
    byNative,
    siteChanged,
    get: (id) => sessions.get(id),
    /** A hook that only knows the agent's own id: a session the user started themselves. */
    adopt: ({ agent, nativeId, workspaceDir }) => {
      const existing = byNative(nativeId);
      if (existing) return existing;
      const target = realDir(workspaceDir);
      const unbound = target && newest((x) => x.agent === agent && x.state !== 'ended' && !x.nativeId && x.workspaceDir && realDir(x.workspaceDir) === target);
      if (unbound) { unbound.nativeId = nativeId; return unbound; }
      return create({ agent, nativeId, workspaceDir, mode: 'own', state: 'working', label: activityFallback });
    },
    remove(id) { release(id); const s = sessions.get(id); sessions.delete(id); if (s) changed({ ...s }); },
    /** End the agent's process; one without a known process is refused at its next CLI command. */
    stop(s) {
      s.stopped = true;
      s.queue = [];
      const ended = endProcess(s);
      set(s, 'ended', 'Stopped');
      return ended;
    },
    attach(fn) { broadcast = fn; if ([...sessions.values()].some((s) => s.state !== 'ended')) changed([...sessions.values()][0]); },
    waitMs: WAIT_MS,
    close() {
      clearTimeout(announceTimer);
      clearInterval(watchTimer);
      for (const id of [...waiters.keys()]) release(id);
      try { if (dirty || sessions.size) writeJsonAtomic(file, { sessions: [...sessions.values()] }); } catch {}
    },
  };
}

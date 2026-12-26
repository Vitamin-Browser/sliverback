/**
 * External coding-agent daemon routes (`/v1/agents/*` in core, or `/v1/<embedder>/agents/*`):
 *   POST <prefix>/handoff     stage the site workspace, optionally connect/heal, and launch an external agent
 *   POST <prefix>/open        `edit`: resolve open tab or URL, capture/heal/clone/sync, return editIn & topFiles
 *   POST <prefix>/send        point-and-send request from the browser to an active session or a new agent
 *   GET|POST <prefix>/sessions  list sessions; message, resume, stop, dismiss, show, preview-clear, publish, undo
 *   POST <prefix>/activity    CLI command activity reporting, queued request delivery, stop enforcement
 *   POST <prefix>/hook        agent lifecycle hook callback (Claude Code, Codex, Antigravity)
 *   POST <prefix>/next        long-poll wait for the next request from the browser
 *   GET  <prefix>/setup       installed agents (+ signedIn), detected terminals, connection status
 *   POST <prefix>/heal        heal site with SourceMedic (or embedder healer) and sync into workspace
 *   GET|POST <prefix>/connection  inspect, connect, or disconnect agent skills & CLI launchers
 *   GET  <prefix>/prompts     ready-made starter tasks
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSiteKey, loadSiteHistory, rollbackPublication } from './sliverback_store.mjs';
import { detectInstalledAgents, detectTerminals, launchAgentHandoff } from './agent_handoff.mjs';
import {
  STARTER_TASKS,
  agentConnection as coreAgentConnection,
  connectAgents as coreConnectAgents,
  disconnectAgents as coreDisconnectAgents,
  handoffPrompt as coreHandoffPrompt,
} from './agent_kit.mjs';
import { agentLaunchArgs, agentSignedIn, installAgentHook } from './agent_launch.mjs';
import { requestText } from './agent_requests.mjs';
import {
  listTopEditableFiles,
  resolveAgentSite,
  stageSiteWorkspace,
  syncWorkspace,
  workspaceGitEnv,
} from './agent_workspaces.mjs';

const clampWait = (value, fallback) => (
  Number.isFinite(Number(value)) && value !== undefined && value !== null
    ? Math.max(0, Math.min(110_000, Number(value)))
    : fallback
);

export const defaultAgentHome = () => process.env.SLIVERBACK_AGENT_HOME || process.env.VITAMIN_AGENT_HOME || os.homedir();

/** Default core healer: triggers `/v1/heal-site` when SourceMedic is configured on the daemon. */
async function defaultWaitForHealing(ctx, { siteKey, waitMs = 0 }) {
  if (!waitMs || !siteKey) return { state: 'off', reason: 'sourcemedic_not_configured', healed: 0, waiting: 0 };
  const statusRes = await fetch(`${ctx.api.url}/v1/status`, {
    headers: ctx.api.token ? { Authorization: `Bearer ${ctx.api.token}` } : {},
  }).then((r) => r.json()).catch(() => null);
  if (!statusRes?.sourcemedic?.configured) {
    return {
      state: 'off',
      reason: 'sourcemedic_not_configured',
      message: 'SourceMedic is not configured (set SOURCEMEDIC_URL to enable AI identifier recovery).',
      healed: 0,
      waiting: 0,
    };
  }
  try {
    const res = await fetch(`${ctx.api.url}/v1/heal-site`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(ctx.api.token ? { Authorization: `Bearer ${ctx.api.token}` } : {}) },
      body: JSON.stringify({ siteKey }),
      signal: AbortSignal.timeout(Math.max(1000, waitMs)),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.ok) {
      const healed = Array.isArray(data.healedFiles) ? data.healedFiles.length : 0;
      return { state: healed > 0 ? 'healed' : 'off', healed, waiting: 0, ...(healed ? {} : { reason: 'nothing_to_heal' }) };
    }
    return { state: 'off', reason: data?.error || `http_${res.status}`, healed: 0, waiting: 0 };
  } catch (err) {
    return { state: err?.name === 'TimeoutError' ? 'healing' : 'off', reason: String(err?.message || err), healed: 0, waiting: 0 };
  }
}

export function createAgentRoutes({
  sessions: fixedSessions = null,
  tabBridge: fixedTabBridge = null,
  routePrefix = '/v1/agents',
  productName = 'Sliverback',
  bin = 'sliverback',
  stagingDir = '.sliverback-handoff',
  hookNamespace = 'sliverback',
  hookPath = '/v1/agents/hook',
  agentHome = defaultAgentHome,
  stageWorkspace = null,
  waitForHealing = defaultWaitForHealing,
  toolLaunchers = () => '',
  handoffPrompt = null,
  agentConnection = null,
  connectAgents = null,
  disconnectAgents = null,
  starterTasks = STARTER_TASKS,
  authorName = 'Sliverback',
  authorEmail = 'sliverback@localhost',
  extraRoutes = [],
} = {}) {
  const prefix = String(routePrefix || '/v1/agents').replace(/\/+$/, '');
  const sessionsOf = (ctx) => fixedSessions || ctx?.api?.agentSessions;
  const tabBridgeOf = (ctx) => fixedTabBridge || ctx?.api?.tabBridge;
  const promptBuilder = handoffPrompt || ((opts) => coreHandoffPrompt({ ...opts, bin, productName }));
  const getConn = agentConnection || ((opts) => coreAgentConnection({ ...opts, bin, productName }));
  const doConnect = connectAgents || ((opts) => coreConnectAgents({ ...opts, bin, productName }));
  const doDisconnect = disconnectAgents || ((opts) => coreDisconnectAgents({ ...opts, bin, productName }));
  const doStage = stageWorkspace || ((ctx, body, opts) => stageSiteWorkspace(ctx, body, { ...opts, stagingDir }));
  const extraBinDirs = (ctx) => {
    const t = toolLaunchers(ctx.api.baseStoreDir);
    return t ? [t] : [];
  };

  /**
   * Stage the site's workspace and start an agent in it. `session` continues that one's conversation.
   * Returns `{ status, ...answer }` or `{ response }` when staging wrote an error response directly.
   */
  async function startAgent(ctx, body, { session: known = null, promptFor = null } = {}) {
    const sessions = sessionsOf(ctx);
    const dryRun = body.dryRun === true;
    const knownSite = String(body.siteKey || '');
    const healing = !dryRun && isSiteKey(knownSite) && loadSiteHistory(knownSite, ctx.ownerDir)?.latest_upstream
      ? await waitForHealing(ctx, { siteKey: knownSite, url: '', waitMs: clampWait(body.waitMs, 30_000) })
      : null;
    const staged = await doStage(ctx, body, { dryRun });
    if (staged.error) return { response: staged.error };
    if (!dryRun && staged.prepared.ok) {
      await syncWorkspace(ctx, staged.siteKey, staged.prepared.workspaceDir, {
        bin,
        authorName,
        authorEmail,
        extraBinDirs: extraBinDirs(ctx),
      });
    }
    const homeDir = agentHome();
    const connection = !dryRun && body.connect === true ? doConnect({ homeDir }) : getConn({ homeDir });
    const { siteKey, siteUrl, cloneUrl, daemonUrl, task, env, prepared } = staged;
    const installed = detectInstalledAgents({ env }).installed;
    const wanted = String(body.agentId || body.agent || 'auto').trim();
    const agentId = wanted === 'auto' ? installed[0]?.id || 'auto' : wanted;
    const prefer = ['cli', 'desktop'].includes(String(body.prefer || body.launchMode || '').toLowerCase())
      ? String(body.prefer || body.launchMode).toLowerCase()
      : 'auto';
    const openTerminal = body.openTerminal === true;
    const preferredTerminal = String(body.terminal || known?.terminal || '').trim();
    const tools = toolLaunchers(ctx.api.baseStoreDir);
    if (tools && !dryRun) prepared.gitHelperDir = tools;
    const pageUrl = String(body.url || '') || siteUrl;
    const prompt = promptFor?.(prepared) ?? promptBuilder({ url: pageUrl, task, workspaceDir: prepared.workspaceDir, notesPath: prepared.claudeMdPath });
    const launches = prepared.ok && (body.prepareOnly !== true || dryRun);
    const terminal = openTerminal && prefer !== 'desktop' && !dryRun && launches;
    let session = known;
    let extraArgs = [];
    if (launches && !dryRun && sessions) {
      const fullAccess = known ? known.fullAccess : body.fullAccess !== false;
      const details = {
        siteKey,
        url: pageUrl,
        tabId: Number.isInteger(body.tabId) ? body.tabId : null,
        workspaceDir: prepared.workspaceDir,
        mode: terminal ? 'cli' : 'desktop',
        ...(preferredTerminal ? { terminal: preferredTerminal } : {}),
      };
      if (session) Object.assign(session, details);
      else session = sessions.create({ agent: agentId, task: task || prompt, fullAccess, ...details, label: 'Opening' });
      if (terminal) {
        const script = installAgentHook(ctx.api.baseStoreDir, { daemonUrl, token: ctx.api.token, hookPath, productName });
        const extra = agentLaunchArgs({
          agentId,
          session: session.id,
          workspaceDir: prepared.workspaceDir,
          script,
          fullAccess,
          resumeId: known?.nativeId || '',
          homeDir,
          env: process.env,
          hookNamespace,
        });
        extraArgs = extra.args;
        if (extra.nativeId) session.nativeId = extra.nativeId;
      }
    }
    const launch = launches
      ? await launchAgentHandoff({ agentId, prefer, openTerminal, terminal: preferredTerminal, staged: prepared, siteKey, url: siteUrl, task, prompt, daemonUrl, env, dryRun, extraArgs })
      : null;
    const ok = prepared.ok && (launch?.ok ?? true);
    if (session && !dryRun && sessions) {
      session.stopped = false;
      if (launch?.terminalApp) session.terminal = launch.terminalApp;
      if (!ok || !launch?.launched) {
        sessions.set(session, 'ended', launch?.hint ? 'Ready: start it with the copied command' : `Could not open: ${prepared.error || launch?.error || 'no answer'}`);
      } else if (launch.promptDelivery === 'sent') {
        sessions.set(session, 'working', 'Getting started');
      } else {
        sessions.set(session, 'waiting', launch.promptDelivery === 'composer'
          ? `Press Enter in ${launch.desktopLabel || session.name}`
          : `Paste the request into ${launch.desktopLabel || session.name}`);
      }
    }
    if (!dryRun && prepared.ok) {
      ctx.broadcast('agent_handoff_prepared', { siteKey, agentId: launch?.agentId || agentId, workspaceDir: prepared.workspaceDir });
    }
    return {
      status: ok ? 200 : 422,
      ok,
      ...(ok ? {} : { error: prepared.error || launch?.error || 'agent_handoff_failed' }),
      session: session?.id || null,
      siteKey,
      cloneUrl,
      workspaceDir: prepared.workspaceDir,
      filesWritten: prepared.filesWritten,
      claudeMdPath: prepared.claudeMdPath,
      handoffTaskPath: prepared.handoffTaskPath,
      prepared,
      launch,
      prompt,
      healing,
      connection,
    };
  }

  async function handoff(ctx) {
    const { response, status, ...out } = await startAgent(ctx, await ctx.readJsonBody());
    return response || ctx.json(status, out);
  }

  // ---- Agents at work ----------------------------------------------------------------------------

  const cliOf = (agentId) => detectInstalledAgents({}).agents.find((a) => a.id === agentId)?.cliPath || '';

  /** Get `text` to an agent: waiting, busy (queued), reachable via `codex queue`, or reopened with it. */
  async function sendTo(ctx, session, text) {
    const sessions = sessionsOf(ctx);
    if (sessions.deliver(session, text)) return { delivered: session.state === 'working' && session.queue.length ? 'queued' : 'sent' };
    if (session.agent === 'codex' && session.nativeId && session.state !== 'ended') {
      const cli = cliOf('codex');
      const tryQueue = (flags) => new Promise((resolve) => {
        execFile(cli, ['queue', ...flags, '--thread', session.nativeId, '--message', text], { timeout: 15_000 }, (error) => resolve(!error));
      });
      // `--resume` wakes an idle Codex thread in place instead of spawning a new terminal.
      const queued = cli && (await tryQueue(['--resume']) || await tryQueue([]));
      if (queued) { sessions.taken(session, text); return { delivered: 'sent' }; }
    }
    if (session.state === 'working' || session.state === 'starting') { sessions.enqueue(session, text); return { delivered: 'queued' }; }
    // Reopen its conversation with the request as the first message.
    if (session.mode === 'cli') sessions.endProcess(session);
    else session.pid = null;
    const terminal = session.mode !== 'desktop' && Boolean(cliOf(session.agent));
    const { response, status, launch, error } = await startAgent(ctx, {
      siteKey: session.siteKey,
      url: session.url,
      tabId: session.tabId,
      agent: session.agent,
      task: text,
      prefer: terminal ? 'cli' : 'desktop',
      openTerminal: terminal,
      waitMs: 0,
    }, { session, promptFor: () => text });
    if (response || status !== 200 || !launch?.launched) return { error: error || 'agent_not_reopened' };
    return { delivered: launch.promptDelivery === 'sent' ? 'sent' : 'open', hint: session.label };
  }

  /**
   * A request made on the page. Answers as soon as the agent is known; opening it continues in the
   * background and the session broadcasts progress over SSE.
   */
  async function send(ctx) {
    const sessions = sessionsOf(ctx);
    const tabBridge = tabBridgeOf(ctx);
    const body = await ctx.readJsonBody();
    const tabId = Number.isInteger(body.tabId) ? body.tabId : null;
    const url = String(body.url || '');
    const agent = String(body.agent || 'auto');
    const site = ctx.api.listSites(ctx.ownerDir).find((s) => s.url === url)
      || ctx.api.listSites(ctx.ownerDir).find((s) => { try { return new URL(s.url).origin === new URL(url).origin; } catch { return false; } });
    const current = body.fresh === true
      ? null
      : sessions.get(String(body.session || '')) || sessions.forSite({ siteKey: site?.siteKey, url, tabId, agent: agent === 'auto' ? '' : agent });
    const installed = detectInstalledAgents({}).installed;
    const agentId = current?.agent || (agent === 'auto' ? installed[0]?.id : installed.some((a) => a.id === agent) ? agent : '');
    if (!agentId) {
      const notInstalled = agent !== 'auto' && installed.length > 0;
      return ctx.json(404, {
        ok: false,
        error: notInstalled ? 'agent_not_installed' : 'no_agent_installed',
        message: notInstalled ? `${agent} isn’t installed.` : 'Install Claude Code, Codex or Antigravity first.',
      });
    }
    const session = current || sessions.create({
      agent: agentId,
      siteKey: site?.siteKey || '',
      url,
      tabId,
      task: String(body.text || ''),
      fullAccess: body.fullAccess !== false,
      terminal: String(body.terminal || ''),
      label: site ? 'Opening' : 'Saving this page’s code',
    });
    if (tabId !== null) session.tabId = tabId;
    if (url) session.url = url;
    void (async () => {
      if (current) {
        const text = requestText(body, { workspaceDir: current.workspaceDir, stagingDir });
        const sent = await sendTo(ctx, current, text);
        if (sent.error) sessions.set(current, 'ended', `Could not reach it: ${sent.error}`);
        return;
      }
      const found = await resolveAgentSite(ctx, { tabBridge, url, tabId, productName });
      if (found.failure) { sessions.set(session, 'ended', `Could not save this page: ${found.failure.body.message || found.failure.body.error}`); return; }
      session.siteKey = found.siteKey;
      const cli = Boolean(cliOf(agentId)) && body.prefer !== 'desktop';
      await startAgent(ctx, {
        siteKey: found.siteKey,
        url,
        tabId,
        agent: agentId,
        task: String(body.text || ''),
        prefer: cli ? 'cli' : 'desktop',
        openTerminal: cli,
        terminal: String(body.terminal || ''),
        waitMs: 10_000,
      }, {
        session,
        promptFor: (prepared) => promptBuilder({
          url,
          task: requestText(body, { workspaceDir: prepared.workspaceDir, stagingDir }),
          workspaceDir: prepared.workspaceDir,
          notesPath: prepared.claudeMdPath,
        }),
      });
    })().catch((error) => sessions.set(session, 'ended', `Could not open: ${error.message}`));
    return { ok: true, session: sessions.show(session), existing: Boolean(current) };
  }

  async function sessionAction(ctx) {
    const sessions = sessionsOf(ctx);
    if (ctx.method === 'GET') return { ok: true, sessions: sessions.list() };
    const body = await ctx.readJsonBody();
    const session = sessions.get(String(body.id || ''));
    if (!session) return ctx.json(404, { ok: false, error: 'session_not_found' });
    if (body.action === 'stop') sessions.stop(session);
    else if (body.action === 'dismiss') sessions.remove(session.id);
    else if (body.action === 'message' || body.action === 'resume') {
      const explicit = String(body.text || '').trim();
      const queued = !explicit && session.state !== 'working' ? sessions.takeQueue(session) : '';
      const text = explicit || queued || 'Continue where you left off.';
      const sent = await sendTo(ctx, session, text);
      if (sent.error) {
        if (queued) session.queue.unshift(queued);
        return ctx.json(502, { ok: false, ...sent });
      }
      return { ok: true, ...sent, session: sessions.show(session) };
    } else if (body.action === 'show') {
      const agent = detectInstalledAgents({}).agents.find((a) => a.id === session.agent);
      const link = session.mode === 'desktop' && session.agent === 'codex' && session.nativeId ? `codex://threads/${session.nativeId}` : '';
      const mac = process.platform === 'darwin';
      const win = process.platform === 'win32';
      const app = session.mode === 'desktop' ? (agent?.desktopPath || agent?.name) : (session.terminal || (mac ? 'Terminal' : win ? 'Windows Terminal' : ''));
      if (link) {
        if (mac) execFile('open', [link], () => {});
        else if (win) execFile('rundll32.exe', ['url.dll,FileProtocolHandler', link], () => {});
        else execFile('xdg-open', [link], () => {});
      } else if (mac && app) {
        execFile('open', ['-a', app], () => {});
      } else if (win && app) {
        const safe = String(app).replace(/'/g, "''");
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject WScript.Shell).AppActivate('${safe}')`], () => {});
      } else if (!mac && !win && app) {
        const title = path.basename(String(app));
        const focused = await new Promise((resolve) => {
          execFile('wmctrl', ['-a', title], (err) => {
            if (!err) return resolve(true);
            execFile('xdotool', ['search', '--name', title, 'windowactivate'], (err2) => resolve(!err2));
          });
        });
        if (!focused) return { ok: false, error: 'window_unknown' };
      } else {
        return { ok: false, error: 'window_unknown' };
      }
    } else if (body.action === 'preview-clear') {
      if (!session.siteKey) return ctx.json(400, { ok: false, error: 'no_site_for_session' });
      const cleared = typeof ctx.api.clearPreview === 'function' ? ctx.api.clearPreview(ctx.ownerDir, session.siteKey, { owner: ctx.owner }) : false;
      sessions.siteChanged(session.siteKey, 'preview_cleared');
      return { ok: true, cleared, session: sessions.show(session) };
    } else if (body.action === 'publish') {
      if (!session.siteKey || !session.workspaceDir || !fs.existsSync(path.join(session.workspaceDir, '.git'))) {
        return ctx.json(400, { ok: false, error: 'workspace_unavailable' });
      }
      const gitEnv = workspaceGitEnv(ctx, { extraBinDirs: extraBinDirs(ctx), noRecapture: false });
      const runGit = (args) => new Promise((resolve) => {
        execFile('git', ['-C', session.workspaceDir, ...args], { env: gitEnv, timeout: 25_000 }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }));
      });
      const statusOut = await runGit(['status', '--porcelain']);
      if (statusOut.ok && statusOut.stdout.trim()) {
        await runGit(['add', '-A']);
        const msg = String(body.text || '').trim() || session.task || `Publish changes from ${session.name}`;
        const commitOut = await runGit(['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '-m', msg.slice(0, 120)]);
        if (!commitOut.ok) return ctx.json(422, { ok: false, error: 'commit_failed', detail: (commitOut.stderr || commitOut.stdout).trim() });
      }
      const pushOut = await runGit(['push', 'origin', 'HEAD:refs/heads/main']);
      if (!pushOut.ok) return ctx.json(422, { ok: false, error: 'publish_failed', detail: (pushOut.stderr || pushOut.stdout).trim() });
      if (typeof ctx.api.clearPreview === 'function') ctx.api.clearPreview(ctx.ownerDir, session.siteKey, { owner: ctx.owner });
      sessions.siteChanged(session.siteKey, 'published');
      return { ok: true, published: true, session: sessions.show(session) };
    } else if (body.action === 'undo') {
      if (!session.siteKey) return ctx.json(400, { ok: false, error: 'no_site_for_session' });
      if (session.previewActive && typeof ctx.api.clearPreview === 'function') {
        ctx.api.clearPreview(ctx.ownerDir, session.siteKey, { owner: ctx.owner });
        sessions.siteChanged(session.siteKey, 'preview_cleared');
        return { ok: true, undone: 'preview', session: sessions.show(session) };
      }
      const rb = rollbackPublication(session.siteKey, { storeDir: ctx.ownerDir });
      if (!rb.ok) return ctx.json(rb.error === 'site_not_found' ? 404 : 409, rb);
      await ctx.api.notifyPublication(session.siteKey, ctx.ownerDir, { rollback: true, rolledBack: true }, { owner: ctx.owner });
      sessions.siteChanged(session.siteKey, 'rolled_back');
      return { ok: true, undone: 'publication', publication_id: rb.publication_id, session: sessions.show(session) };
    } else return ctx.json(400, { ok: false, error: 'invalid_action' });
    return { ok: true, session: sessions.get(session.id) ? sessions.show(session) : null };
  }

  const siteOf = (body) => (isSiteKey(String(body.siteKey || '')) ? String(body.siteKey) : '');
  async function activity(ctx) {
    const sessions = sessionsOf(ctx);
    const body = await ctx.readJsonBody();
    if (!body.agent) return ctx.json(400, { ok: false, error: 'agent_required' });
    return {
      ok: true,
      ...sessions.activity({
        agent: String(body.agent),
        nativeId: String(body.nativeId || ''),
        siteKey: siteOf(body),
        url: String(body.url || ''),
        tabId: body.tabId,
        text: String(body.text || '').slice(0, 140),
        failed: body.failed === true,
        pid: Number(body.pid) || null,
        workspaceDir: String(body.workspaceDir || ''),
      }),
    };
  }

  async function hook(ctx) {
    const sessions = sessionsOf(ctx);
    const query = ctx.url.searchParams;
    const event = query.get('event') || '';
    const input = await ctx.readJsonBody().catch(() => ({}));
    const nativeId = String(input.session_id || input.conversationId || '');
    const known = sessions.get(query.get('session') || '');
    const session = known || (nativeId ? (event === 'end' ? sessions.byNative(nativeId) : sessions.adopt({ agent: 'claude-code', nativeId, workspaceDir: String(input.cwd || '') })) : null);
    const text = (status, body = '') => ctx.send(status, body, { 'Content-Type': 'text/plain; charset=utf-8' });
    if (!session) return text(410);
    const pid = Number(query.get('pid')) || null;
    if (event !== 'wait') return text(200, sessions.hook(session, event, input, pid));
    sessions.touchHook(session, input, pid);
    if (session.stopped) return text(410);
    if (!input.again && !session.queue.length) sessions.hook(session, 'stop', input, pid);
    // The user went on in the terminal, or closed it.
    if (!session.queue.length && session.state !== 'idle') return text(410);
    const answer = await sessions.wait(session, sessions.waitMs, (gone) => ctx.res.once('close', gone));
    return !answer ? text(410) : answer.again ? text(204) : text(200, `The person sent a new request from ${productName}:\n\n${answer.text}`);
  }

  /** `next`: for an agent that would rather wait for the person's next request than end its turn. */
  async function next(ctx) {
    const sessions = sessionsOf(ctx);
    const body = await ctx.readJsonBody();
    const { session: id, stopped } = sessions.activity({
      agent: String(body.agent || 'agent'),
      nativeId: String(body.nativeId || ''),
      siteKey: siteOf(body),
      pid: Number(body.pid) || null,
      workspaceDir: String(body.workspaceDir || ''),
    });
    if (stopped) return ctx.json(409, { ok: false, stopped: true, error: 'session_stopped', message: `The person stopped this work in ${productName}.` });
    const session = sessions.get(id);
    sessions.set(session, 'idle', 'Waiting for your next request');
    const answer = await sessions.wait(session, Math.max(0, Math.min(570_000, Number(body.waitMs) || 0)), (gone) => ctx.res.once('close', gone));
    return { ok: true, request: answer?.text || null };
  }

  /** Whether the installed agents are signed in, installed terminals, and connection state. */
  async function setup() {
    const { installed } = detectInstalledAgents({});
    const agents = await Promise.all(installed.map(async (a) => ({
      id: a.id,
      name: a.name,
      modes: a.modes,
      cliInstalled: a.cliInstalled,
      desktopInstalled: a.desktopInstalled,
      desktopLabel: a.desktopLabel,
      signedIn: await agentSignedIn(a.id, a.cliPath),
      signIn: { 'claude-code': 'claude auth login', codex: 'codex login', antigravity: 'agy login' }[a.id] || '',
    })));
    return {
      ok: true,
      agents,
      terminals: detectTerminals({ env: process.env }),
      connection: getConn({ homeDir: agentHome() }),
    };
  }

  async function open(ctx) {
    const tabBridge = tabBridgeOf(ctx);
    const body = await ctx.readJsonBody();
    const site = await resolveAgentSite(ctx, {
      tabBridge,
      url: String(body.url || '').trim(),
      tabId: Number.isInteger(body.tabId) ? body.tabId : null,
      separatePage: Boolean(body.separatePage),
      productName,
    });
    if (site.failure) return ctx.json(site.failure.status, site.failure.body);
    const healing = await waitForHealing(ctx, { siteKey: site.siteKey, waitMs: clampWait(body.waitMs, 60_000) });
    const staged = await doStage(ctx, { siteKey: site.siteKey, url: site.url, task: String(body.task || '') });
    if (staged.error) return staged.error;
    const { prepared } = staged;
    if (!prepared.ok) return ctx.json(422, { ok: false, error: prepared.error, message: prepared.detail });
    const sync = await syncWorkspace(ctx, site.siteKey, prepared.workspaceDir, {
      bin,
      authorName,
      authorEmail,
      extraBinDirs: extraBinDirs(ctx),
    });
    const editIn = ['src', 'dist'].find((dir) => fs.existsSync(path.join(prepared.workspaceDir, dir))) || '.';
    const topFiles = listTopEditableFiles(prepared.workspaceDir, editIn);
    return {
      ok: true,
      siteKey: site.siteKey,
      url: site.tab?.url || site.url,
      tabId: site.tab?.id ?? null,
      workspaceDir: prepared.workspaceDir,
      notes: prepared.claudeMdPath,
      cloned: Boolean(prepared.cloned),
      ...(site.routeAdded ? { routeAdded: true, routeUrl: site.routeUrl, routeVirtualPath: site.routeVirtualPath } : {}),
      sync,
      healing,
      editIn,
      topFiles,
    };
  }

  async function heal(ctx) {
    const body = await ctx.readJsonBody();
    const siteKey = String(body.siteKey || '');
    if (!isSiteKey(siteKey) || !loadSiteHistory(siteKey, ctx.ownerDir)) return ctx.json(404, { ok: false, error: 'site_not_found' });
    const file = String(body.file || '').replace(/\\/g, '/').replace(/^\.?\//, '');
    const healing = await waitForHealing(ctx, { siteKey, file, waitMs: clampWait(body.waitMs, 100_000) });
    const dir = body.workspaceDir ? path.resolve(String(body.workspaceDir)) : path.join(ctx.ownerDir, 'workspaces', siteKey);
    return {
      ok: true,
      siteKey,
      healing,
      workspaceDir: dir,
      sync: await syncWorkspace(ctx, siteKey, dir, {
        file,
        bin,
        authorName,
        authorEmail,
        extraBinDirs: extraBinDirs(ctx),
      }),
    };
  }

  async function connection(ctx) {
    const homeDir = agentHome();
    if (ctx.method === 'GET') return { ok: true, ...getConn({ homeDir }), prompts: starterTasks };
    const { action } = await ctx.readJsonBody();
    if (action === 'connect') return { ok: true, ...doConnect({ homeDir }), prompts: starterTasks };
    if (action === 'disconnect') return { ok: true, ...doDisconnect({ homeDir }) };
    return ctx.json(400, { ok: false, error: 'invalid_action' });
  }

  return [
    { method: 'POST', path: `${prefix}/handoff`, createOwner: false, maxBodyBytes: 256 * 1024, handler: handoff },
    { method: 'POST', path: `${prefix}/open`, handler: open },
    { method: 'POST', path: `${prefix}/send`, maxBodyBytes: 24 << 20, handler: send },
    { method: 'GET', path: `${prefix}/sessions`, handler: sessionAction },
    { method: 'POST', path: `${prefix}/sessions`, maxBodyBytes: 1 << 20, handler: sessionAction },
    { method: 'POST', path: `${prefix}/activity`, maxBodyBytes: 64 << 10, handler: activity },
    { method: 'POST', path: `${prefix}/hook`, maxBodyBytes: 24 << 20, handler: hook },
    { method: 'POST', path: `${prefix}/next`, maxBodyBytes: 64 << 10, handler: next },
    { method: 'GET', path: `${prefix}/setup`, handler: setup },
    { method: 'POST', path: `${prefix}/heal`, handler: heal },
    { method: 'GET', path: `${prefix}/connection`, handler: connection },
    { method: 'POST', path: `${prefix}/connection`, handler: connection },
    { method: 'GET', path: `${prefix}/prompts`, handler: () => ({ ok: true, prompts: starterTasks }) },
    ...extraRoutes,
  ];
}

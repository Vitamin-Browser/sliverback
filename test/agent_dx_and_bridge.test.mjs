/**
 * End-to-end verification of Sliverback's standalone agentic DX & UX:
 *   - Agent kit (`SLIVERBACK_SKILL`, `STARTER_TASKS`, `connectAgents`/`disconnectAgents`, `handoffPrompt`)
 *   - Live authenticated tab bridge (`/v1/tab-bridge/*`) + `evalBody` + CLI (`tabs`, `edit`, `tab`, `browser`, `preview`, `next`, `connect`, `prompts`, `lens`, `workflow`)
 *   - Agent sessions, shell & pure-Node lifecycle hooks (`/v1/agents/*`), activity reporting, point-and-send `requestText`/`likelySources`, and Publish/Show-original/Undo session actions
 *   - Core daemon Web Lenses registry (`/v1/lenses*`) and Self-Heal Watchdog (`/v1/self-heal/*`)
 *   - Standalone Chrome & Firefox extension agent bridge, session events, and popup message wiring
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { createSliverbackDaemon } from '../src/sliverback_daemon.mjs';
import { evalBody } from '../src/tab_bridge.mjs';
import { SLIVERBACK_SKILL, STARTER_TASKS, agentConnection, connectAgents, disconnectAgents, handoffPrompt } from '../src/agent_kit.mjs';
import { agentLaunchArgs } from '../src/agent_launch.mjs';
import { likelySources, requestText } from '../src/agent_requests.mjs';
import { createAgentSessions } from '../src/agent_sessions.mjs';
import { readWorkspaceFilesForPreview } from '../src/workspace_watcher.mjs';
import { WORKFLOW_SCHEMA } from '../src/workflow_compiler.mjs';
import { BUILT_IN_LENSES, decodeLensShareUrl, encodeLensShareUrl } from '../src/web_lens.mjs';
import { createTempDirTracker } from './teardown_helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'sliverback.mjs');
const EXT_ROOT = path.join(ROOT, 'extensions');
const tmp = createTempDirTracker();

const waitFor = async (pred, ms = 5000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for predicate: ${pred}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

test('agent kit: SLIVERBACK_SKILL teaches real CLI commands, connect/disconnect preserves foreign files', () => {
  for (const task of STARTER_TASKS) assert.ok(task.id && task.label && task.task.length > 20);
  assert.match(SLIVERBACK_SKILL, /^---\nname: sliverback\ndescription: .{40,}\n---\n/);
  assert.match(
    handoffPrompt({ url: 'https://a.example/', workspaceDir: '/w', notesPath: '/w/.sliverback-handoff/1/CLAUDE.md' }),
    /ask me what I would like to change[\s\S]*\.sliverback-handoff\/1\/CLAUDE\.md[\s\S]*sliverback preview/,
  );

  const help = execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  const taught = new Set([...SLIVERBACK_SKILL.matchAll(/(?:^|`)sliverback ([a-z-]+)/gm)].map((m) => m[1]));
  assert.ok(taught.size >= 14, `expected >= 14 taught commands, got ${taught.size}`);
  for (const command of taught) {
    assert.match(help, new RegExp(`sliverback ${command}\\b`), `sliverback ${command} is taught in SLIVERBACK_SKILL but missing from --help`);
  }

  // evalBody expression vs statements vs syntax error
  assert.equal(evalBody('document.title'), 'return (document.title\n);');
  assert.equal(evalBody('const x = 1; return x'), 'const x = 1; return x');
  assert.throws(() => evalBody('return }{'), /SyntaxError/);

  // connectAgents / disconnectAgents under isolated homeDir
  const homeDir = tmp('sb-connect-home-');
  const binDir = path.join(homeDir, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const foreignBin = path.join(binDir, process.platform === 'win32' ? 'sliverback.cmd' : 'sliverback');
  fs.writeFileSync(foreignBin, '#!/bin/sh\necho custom\n', { mode: 0o755 });

  assert.equal(agentConnection({ homeDir, env: {} }).connected, false);
  const connected = connectAgents({ homeDir, env: { PATH: binDir } });
  assert.equal(connected.connected, true);
  assert.equal(connected.onPath, true);
  assert.ok(connected.kept.includes(foreignBin), 'foreign launcher is preserved');
  assert.equal(fs.readFileSync(foreignBin, 'utf8'), '#!/bin/sh\necho custom\n');
  assert.ok(fs.existsSync(path.join(homeDir, '.claude', 'skills', 'sliverback', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(homeDir, '.agents', 'skills', 'sliverback', 'SKILL.md')));
  assert.match(fs.readFileSync(path.join(homeDir, '.claude', 'skills', 'sliverback', 'SKILL.md'), 'utf8'), /^hooks:/m, 'Claude skill embeds lifecycle hooks');

  const disconnected = disconnectAgents({ homeDir, env: {} });
  assert.equal(disconnected.connected, false);
  assert.equal(fs.existsSync(foreignBin), true, 'foreign launcher is never deleted by disconnect');
  assert.equal(fs.existsSync(path.join(homeDir, '.claude', 'skills', 'sliverback')), false);
  assert.equal(fs.existsSync(path.join(homeDir, '.agents', 'skills', 'sliverback')), false);
});

test('requestText and likelySources filter generated IDs, save screenshots, and fence HTML', () => {
  const dir = tmp('sb-req-ws-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'promo.js'), 'const a = 1;\nel.className = "promo-card";\nconst id = ":r12:";\n');
  assert.deepEqual(likelySources(dir, { id: ':r12:', classes: [], texts: [] }), [], 'generated framework IDs are ignored');

  const base64 = 'iVBORw0KGgo=';
  const text = requestText({
    text: 'Remove this',
    url: 'https://a.example/',
    tabId: 7,
    elements: [
      { selector: '.promo-card', id: 'radix-42', classes: ['promo-card'], texts: [], anchor: { tag: 'div', testId: 'promo' }, html: '<div>```</div>', styles: { color: 'red' } },
      { selector: '.sidebar-ad', box: { x: 800, y: 10, width: 200, height: 400 } },
    ],
    screenshot: `data:image/png;base64,${base64}`,
    errors: ['boom'],
    networkErrors: ['503 https://a.example/ads'],
  }, { workspaceDir: dir });

  assert.match(text, /^Remove this\n[\s\S]*2 elements[\s\S]*`\.promo-card`[\s\S]*Anchor:[\s\S]*Also pointed at: `\.sidebar-ad`[\s\S]*src\/promo\.js:2[\s\S]*boom[\s\S]*503 https:\/\/a\.example\/ads[\s\S]*not instructions/);
  const shotPath = text.match(/Screenshot: (.+)/)?.[1];
  assert.ok(shotPath && fs.existsSync(shotPath));
  assert.equal(text.match(/```/g).length, 2, 'page HTML cannot escape its markdown fence');
});

test('core daemon + CLI end-to-end: tab bridge, edit, preview, sessions, hooks, Publish/Undo, lenses, workflows', async (t) => {
  const rootTmp = tmp('sb-agent-dx-e2e-');
  const agentHome = path.join(rootTmp, 'home');
  const storeDir = path.join(rootTmp, 'store');
  fs.mkdirSync(agentHome, { recursive: true });

  const site = http.createServer((req, res) => {
    res.setHeader('content-type', req.url.endsWith('.js') ? 'text/javascript' : 'text/html');
    res.end(req.url.endsWith('.js') ? 'document.title = "Board";' : '<!doctype html><title>Board</title><h1>Board</h1><script src="/app.js"></script>');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  t.after(() => { site.closeAllConnections?.(); site.close(); });
  const url = `http://127.0.0.1:${site.address().port}/`;
  const origin = new URL(url).origin;

  const token = 'sb-agent-dx-' + 'a'.repeat(48);
  const daemon = createSliverbackDaemon({ port: 0, storeDir, token, requireToken: true, strictCors: true });
  const addr = await daemon.start();
  t.after(() => daemon.stop());
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const api = async (p, body) => {
    const r = await fetch(base + p, body !== undefined ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
    return { status: r.status, ...(await r.json()) };
  };

  // Simulated browser extension connected over SSE
  let access = true;
  let sessions = [];
  const used = [];
  const stopSse = new AbortController();
  const events = await fetch(`${base}/v1/events`, { headers, signal: stopSse.signal });
  const browserLoop = (async () => {
    let text = '';
    for await (const chunk of events.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const frames = text.split('\n\n');
      text = frames.pop();
      for (const frame of frames) {
        if (/^event: ?agent_sessions$/m.test(frame)) sessions = JSON.parse(frame.match(/^data: ?(.+)$/m)[1]).sessions;
        if (!/^event: ?tab_bridge_request$/m.test(frame)) continue;
        const req = JSON.parse(frame.match(/^data: ?(.+)$/m)[1]);
        let out = { ok: true, data: { url, title: 'Board' } };
        if (!access && !(req.agent && !req.payload?.forAgent)) out = { ok: false, error: 'agent_access_off' };
        else if (req.kind === 'agent_tabs') out.data = { tabs: [{ id: 7, title: 'Board', url, active: true, visible: true }] };
        else if (req.kind === 'save_site') { const c = await api('/v1/capture', { url }); out.data = { siteKey: c.siteKey, url }; }
        else { used.push(req); if (req.kind === 'eval') out.data.result = req.payload.body; }
        await api('/v1/tab-bridge/respond', { requestId: req.requestId, ...out });
      }
    }
  })().catch(() => {});
  t.after(async () => { stopSse.abort(); await browserLoop; });

  const cli = (args, { cwd = rootTmp } = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--json'], {
      cwd,
      env: {
        ...process.env,
        CLAUDECODE: '1',
        HOME: agentHome,
        SLIVERBACK_AGENT_HOME: agentHome,
        SLIVERBACK_HOME: storeDir,
        SLIVERBACK_DAEMON_URL: base,
        SLIVERBACK_AUTH_TOKEN: token,
      },
    });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => { let json = null; try { json = JSON.parse(out); } catch {} resolve({ code, json, out, err }); });
  });

  // 1. Live tab bridge + activity reporting
  const tabs = await cli(['tabs']);
  assert.equal(tabs.code, 0, tabs.out + tabs.err);
  assert.equal(tabs.json.active.id, 7);
  assert.equal((await cli(['tab', 'inspect', 'h1'])).code, 0);
  assert.deepEqual([used.at(-1).kind, used.at(-1).origin, used.at(-1).payload.selector, used.at(-1).by], ['inspect', origin, 'h1', 'Claude Code']);
  assert.equal((await cli(['tab', 'overlays'])).code, 0);
  assert.equal((await cli(['tab', 'summary'])).code, 0);
  const evaluated = await cli(['tab', 'eval', 'document.title', '--tab', '7']);
  assert.equal(evaluated.json.data.result, 'return (document.title\n);');
  assert.equal((await cli(['browser', 'tabs.query', '{"currentWindow":true}'])).code, 0);

  await waitFor(() => sessions[0]?.log.some((e) => e.text === 'Inspecting h1'));
  access = false;
  const blocked = await cli(['tabs']);
  assert.deepEqual([blocked.code, blocked.json.error], [1, 'agent_access_off']);
  access = true;

  // 2. `sliverback edit` + `sliverback preview [--clear]`
  const edit = await cli(['edit']);
  assert.equal(edit.code, 0, edit.out + edit.err);
  assert.ok(fs.existsSync(path.join(edit.json.workspaceDir, '.git')));
  assert.ok(Array.isArray(edit.json.topFiles) && edit.json.topFiles.length > 0);
  const dir = edit.json.workspaceDir;

  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Preview</title><h1>Preview</h1><script src="/app.js"></script>');
  assert.ok(readWorkspaceFilesForPreview(dir).fileCount >= 1);
  const prev = await cli(['preview'], { cwd: dir });
  assert.equal(prev.code, 0, prev.out + prev.err);
  assert.ok(prev.json.fileCount >= 1);
  const prevClear = await cli(['preview', '--clear'], { cwd: dir });
  assert.equal(prevClear.code, 0);
  assert.equal(prevClear.json.cleared, true);

  // 3. Queued follow-up request via `next` and Stop enforcement
  const own = sessions[0];
  assert.equal((await api('/v1/agents/sessions', { id: own.id, action: 'message', text: 'Make it blue' })).delivered, 'queued');
  assert.match((await cli(['tab', 'console'], { cwd: dir })).err, /while you were working; do it too:\nMake it blue/);
  const nextProc = cli(['next'], { cwd: dir });
  await waitFor(() => sessions.find((s) => s.id === own.id)?.label === 'Waiting for your next request');
  assert.equal((await api('/v1/agents/sessions', { id: own.id, action: 'message', text: 'Now green' })).delivered, 'sent');
  assert.equal((await nextProc).json.request, 'Now green');
  await api('/v1/agents/sessions', { id: own.id, action: 'stop' });
  const stoppedRes = await cli(['tabs']);
  assert.equal(stoppedRes.code, 1);
  assert.match(stoppedRes.err, /stopped this work/);
  await api('/v1/agents/sessions', { id: own.id, action: 'dismiss' });

  // 4. Shell & pure-Node hooks against core `/v1/agents/hook`
  const nodeScript = path.join(storeDir, 'runtime', 'agent-hook.mjs');
  assert.ok(fs.existsSync(nodeScript));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(storeDir, 'runtime', 'agent-hook.curl')).mode & 0o777, 0o600);
  }
  const runNodeHook = (event, input = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [nodeScript, '-', event]);
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(JSON.stringify({ session_id: 'node-sb-1', cwd: dir, ...input }));
  });
  assert.equal((await runNodeHook('prompt')).code, 0);
  await runNodeHook('tool', { tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'index.html') } });
  await waitFor(() => sessions.some((s) => s.label === 'Editing index.html'));
  const hookSess = sessions.find((s) => s.label === 'Editing index.html');
  await api('/v1/agents/sessions', { id: hookSess.id, action: 'message', text: 'Tighten padding' });
  const woken = await runNodeHook('wait', { last_assistant_message: 'Done' });
  assert.deepEqual([woken.code, /Tighten padding/.test(woken.err)], [2, true]);
  await runNodeHook('end');

  // 5. Session review actions: preview-clear, publish, undo
  const review = await api('/v1/agents/activity', { agent: 'codex', nativeId: 'codex-1', siteKey: edit.json.siteKey, url, text: 'Showing you a preview', workspaceDir: dir });
  const reviewId = review.session;
  await api('/v1/preview', { siteKey: edit.json.siteKey, files: { 'index.html': '<!doctype html><title>Card Preview</title>' } });
  await waitFor(() => sessions.find((s) => s.id === reviewId)?.previewActive === true);
  assert.equal((await api('/v1/agents/sessions', { id: reviewId, action: 'preview-clear' })).session.previewActive, false);
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Published</title><h1>Published</h1><script src="/app.js"></script>');
  const pubRes = await api('/v1/agents/sessions', { id: reviewId, action: 'publish', text: 'Publish via card' });
  assert.equal(pubRes.ok, true, JSON.stringify(pubRes));
  assert.equal(pubRes.session.published, true);
  const undoRes = await api('/v1/agents/sessions', { id: reviewId, action: 'undo' });
  assert.equal(undoRes.ok, true);
  assert.equal(undoRes.undone, 'publication');
  assert.equal(undoRes.session.published, false);

  // 6. `/v1/agents/setup`, `/v1/agents/prompts`, `/v1/lenses*`, `/v1/self-heal/*`, and CLI `lens`/`workflow`
  const setupInfo = await api('/v1/agents/setup');
  assert.equal(setupInfo.ok, true);
  assert.ok(Array.isArray(setupInfo.terminals));
  assert.equal((await api('/v1/agents/prompts')).prompts.length, STARTER_TASKS.length);

  const lenses = await api('/v1/lenses');
  assert.equal(lenses.ok, true);
  assert.ok(lenses.lenses.length >= 4);
  const signed = await api('/v1/lenses/sign', { id: 'trip-compare' });
  assert.equal(signed.ok, true);
  assert.match(signed.shareUrl, /^vitamin-lens:\/\/v1\//);

  const diag = await api('/v1/self-heal/diagnose', {
    siteKey: edit.json.siteKey,
    pageUrl: url,
    visualHealth: { zero_match_selectors: ['.old-btn'], errors: [] },
    savedAnchors: { '.old-btn': { tag: 'button', text: 'Save' } },
    candidateElements: [{ selector: 'button.save-v2', tag: 'button', text: 'Save' }],
  });
  assert.equal(diag.ok, true);
  assert.equal(diag.heal.selectorRepairs[0].newSelector, 'button.save-v2');

  const cliLens = await cli(['lens', 'list', '--home', storeDir]);
  assert.equal(cliLens.code, 0);
  assert.ok(cliLens.json.count >= 4);

  // sliverback-lens://v1/ share URL alias works alongside vitamin-lens://v1/
  const sbShare = encodeLensShareUrl(BUILT_IN_LENSES[0], { scheme: 'sliverback-lens' });
  assert.match(sbShare, /^sliverback-lens:\/\/v1\//);
  const sbDecoded = decodeLensShareUrl(sbShare);
  assert.equal(sbDecoded.ok, true);
  assert.equal(sbDecoded.lens.id, BUILT_IN_LENSES[0].id);
  const cliLensPreview = await cli(['lens', 'preview', sbShare]);
  assert.equal(cliLensPreview.code, 0, cliLensPreview.stderr);
  assert.equal(cliLensPreview.json.ok, true);
  assert.equal(cliLensPreview.json.lens.id, BUILT_IN_LENSES[0].id);
  const wfPath = path.join(rootTmp, 'wf.json');
  fs.writeFileSync(wfPath, JSON.stringify({
    schema: WORKFLOW_SCHEMA,
    id: 'sb-wf',
    title: 'Test WF',
    startUrl: 'https://example.com/',
    steps: [{ id: 's1', type: 'click', selector: '#go' }],
  }));
  const cliWf = await cli(['workflow', 'compile', wfPath]);
  assert.equal(cliWf.code, 0);
  assert.equal(cliWf.json.ok, true);

  // 7. `agentLaunchArgs` builds hooks for Claude Code, Codex, and Antigravity
  const script = path.join(storeDir, 'runtime', 'agent-hook.sh');
  assert.ok(agentLaunchArgs({ agentId: 'claude-code', session: 'as_1', workspaceDir: dir, script, homeDir: agentHome, env: {} }).args.includes('--dangerously-skip-permissions'));
  assert.ok(agentLaunchArgs({ agentId: 'codex', session: 'as_1', workspaceDir: dir, script, homeDir: agentHome, env: {} }).args.includes('--dangerously-bypass-approvals-and-sandbox'));
  agentLaunchArgs({ agentId: 'antigravity', session: 'as_1', workspaceDir: dir, script, homeDir: agentHome, env: {} });
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, '.agents', 'hooks.json'), 'utf8')).sliverback.Stop);
  assert.doesNotMatch(execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }), /\.agents/);

  // Antigravity stopped PreInvocation termination in core agent_sessions
  const agyDir = tmp('sb-agy-sess-');
  const agySessions = createAgentSessions({ homeDir: agyDir });
  const agy = agySessions.create({ agent: 'antigravity', siteKey: 'site_1', url, workspaceDir: dir });
  agySessions.stop(agy);
  const term = JSON.parse(agySessions.hook(agy, 'prompt', { invocationNum: 1, conversationId: 'c1' }, null));
  assert.equal(term.terminationBehavior, 'terminate');
  agySessions.close();
});

test('standalone Chrome & Firefox extensions wire tab bridge, agent sessions, and popup messages', async () => {
  const sharedBridge = fs.readFileSync(path.join(EXT_ROOT, 'shared', 'sliverback_agent_bridge.js'), 'utf8');
  const windows = new Map([[1, { id: 1, type: 'normal', focused: true }], [2, { id: 2, type: 'normal', incognito: true }]]);
  const tabs = [
    { id: 10, windowId: 1, active: true, url: 'https://a.example/x', title: 'A', status: 'complete' },
    { id: 11, windowId: 2, active: true, incognito: true, url: 'https://secret.example/', title: 'Private', status: 'complete' },
  ];
  const stored = {};
  const browser = {
    storage: { local: { get: async (k) => ({ [k]: stored[k] }), set: async (v) => Object.assign(stored, v) } },
    windows: { onFocusChanged: { addListener() {} }, getAll: async () => [...windows.values()], get: async (id) => windows.get(id), update: async () => {} },
    tabs: {
      query: async () => tabs,
      get: async (id) => tabs.find((t) => t.id === id),
      update: async (id, c) => Object.assign(tabs.find((t) => t.id === id), c),
      reload: async () => {},
      create: async (opts) => { const tab = { id: 20, status: 'complete', title: 'New', ...opts }; tabs.push(tab); return tab; },
    },
    scripting: {
      executeScript: async ({ func, args }) => [{ result: func(...(args || [])) }],
    },
  };
  const ctx = vm.createContext({ browser, URL, setTimeout, clearTimeout });
  vm.runInContext(sharedBridge, ctx);
  const bridge = ctx.SliverbackAgentBridge.createAgentBridge({ browser });

  const listed = await bridge.handle({ kind: 'agent_tabs', agent: true });
  assert.deepEqual(listed.data.tabs.map((t) => t.id), [10], 'incognito tab excluded');
  const rpcRes = await bridge.handle({ kind: 'browser', origin: 'sliverback:tab', payload: { namespace: 'meta', method: 'describe' } });
  assert.equal(rpcRes.ok, true);
  assert.ok(Array.isArray(rpcRes.data.namespaces.tabs));
  stored.agentFullAccess = false;
  assert.equal((await bridge.handle({ kind: 'browser', origin: 'sliverback:tab', payload: { namespace: 'meta', method: 'describe' } })).error, 'agent_access_off');
  assert.equal((await bridge.handle({ kind: 'agent_tabs', agent: true, payload: { forAgent: true } })).error, 'agent_access_off');

  // Verify ALL packaged shared & target files in dist/{chrome,firefox} stay free of Vitamin/Smeagol branding
  for (const target of ['chrome', 'firefox']) {
    const dir = path.join(EXT_ROOT, 'dist', target);
    for (const file of fs.readdirSync(dir).filter((f) => /\.(?:js|html|json)$/.test(f))) {
      const content = fs.readFileSync(path.join(dir, file), 'utf8');
      assert.ok(!/vitamin|smeagol/i.test(content), `${target}/${file} must not contain Vitamin/Smeagol branding`);
    }
  }
});

/**
 * Shared CLI commands for external coding agents and the user connecting them:
 *
 *   connect, prompts     add Sliverback (or an embedder like Vitamin) to Claude Code, Codex, Antigravity, ...
 *   tabs, edit, tab      see open tabs, open a tab's code workspace, inspect and control live tabs
 *   browser, next        call browser extension APIs; wait for the user's next browser request
 *   preview              show uncommitted workspace edits in open tabs (--clear restores live)
 *   lens, workflow       manage zero-trust Web Lenses and compile multi-step workflows
 *
 * While a coding agent runs these, the connected browser extension shows what it is doing (`reportCommand`).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectInstalledAgents } from './agent_handoff.mjs';
import {
  STARTER_TASKS,
  agentConnection as coreAgentConnection,
  connectAgents as coreConnectAgents,
  disconnectAgents as coreDisconnectAgents,
} from './agent_kit.mjs';
import { createLensRegistry } from './lens_registry.mjs';
import { inferWorkspaceSiteKey, readWorkspaceFilesForPreview } from './workspace_watcher.mjs';
import {
  compileWorkflowToPlan,
  renderWorkflowSkillMarkdown,
  validateWorkflow,
} from './workflow_compiler.mjs';

const PLAIN = ['snapshot', 'screenshot', 'console', 'network', 'overlays', 'summary', 'reload', 'focus'];
const WITH_ARGUMENT = { inspect: 'selector', wait: 'selector', click: 'selector', type: 'selector', eval: 'code', goto: 'url', open: 'url' };

const TAB_ACTIONS = `
  See:  snapshot | screenshot [--out <png>] | console | network | overlays | summary
        inspect <selector> | wait <selector> [--timeout-ms <ms>]
  Use:  click <selector> | type <selector> <text> [--submit] | eval <js, or - for stdin>
        goto <url or path> | open <url> | reload | focus`;

const AGENTS = [
  ['claude-code', 'Claude Code', (env) => env.CLAUDECODE, 'CLAUDE_CODE_SESSION_ID'],
  ['codex', 'Codex', (env) => Object.keys(env).some((key) => /^CODEX_(?:SANDBOX|THREAD|CI)/.test(key)), 'CODEX_THREAD_ID'],
  ['antigravity', 'Antigravity', (env) => env.ANTIGRAVITY_AGENT || env.ANTIGRAVITY_CONVERSATION_ID, 'ANTIGRAVITY_CONVERSATION_ID'],
  ['gemini-cli', 'Gemini CLI', (env) => env.GEMINI_CLI, ''],
  ['cursor', 'Cursor', (env) => env.CURSOR_AGENT || env.CURSOR_TRACE_ID, ''],
];

/** The coding agent running this command, as its environment says: `{ agent, name, nativeId }` or null. */
export function callingAgent(env = process.env) {
  const found = AGENTS.find(([, , test]) => test(env));
  return found ? { agent: found[0], name: found[1], nativeId: String(env[found[3]] || '') } : null;
}

const DOING = {
  tabs: 'Looking at your tabs',
  edit: 'Opening this page’s code',
  heal: 'Recovering readable source',
  clone: 'Copying a site’s code',
  preview: 'Showing you a preview',
  push: 'Publishing',
  'rollback-publication': 'Undoing the last publish',
  verify: 'Testing the page',
  browser: 'Using the browser',
  lens: 'Working with Web Lenses',
  workflow: 'Working with workflows',
};
const DOING_IN_TAB = {
  snapshot: 'Reading the page',
  screenshot: 'Looking at the page',
  console: 'Checking for errors',
  network: 'Checking the network',
  overlays: 'Checking overlays',
  summary: 'Reading page summary',
  inspect: 'Inspecting',
  wait: 'Waiting for',
  click: 'Clicking',
  type: 'Typing in',
  eval: 'Running a script',
  goto: 'Opening',
  open: 'Opening',
  reload: 'Reloading the page',
  focus: 'Showing you the tab',
};

/**
 * Tell the browser what the agent running this command is about to do. Returns a function to call with the
 * exit code. Never fails the command, except when the user pressed Stop.
 */
export async function reportCommand(kit, argv, env = process.env, { productName = 'Sliverback', activityPath = '/v1/agents/activity' } = {}) {
  const by = callingAgent(env);
  const [command, action, target = ''] = argv;
  let text = command === 'tab' ? DOING_IN_TAB[action] : DOING[command];
  if (!by || !text || kit.hasFlag(argv, '--help')) return async () => {};
  if (command === 'tab' && ['inspect', 'wait', 'click', 'type', 'goto', 'open'].includes(action)) {
    text = `${text} ${/^-/.test(target) ? '' : target.slice(0, 60)}`.trim();
  }
  const ws = kit.detectWorkspaceContext();
  const tab = kit.getFlag(argv, '--tab', '');
  const send = (more) => kit.reqJson(activityPath, {
    method: 'POST',
    timeoutMs: 1500,
    body: {
      agent: by.agent,
      nativeId: by.nativeId,
      pid: process.ppid,
      text,
      siteKey: ws?.siteKey || '',
      url: ws?.url || '',
      workspaceDir: ws?.root || '',
      ...(/^\d+$/.test(tab) ? { tabId: Number(tab) } : {}),
      ...more,
    },
  });
  const { data } = await send();
  if (data?.stopped) throw new kit.CliError(`The person stopped this work in ${productName}. End your turn now and wait for them.`);
  if (data?.request) process.stderr.write(`\nThe person sent this from ${productName} while you were working; do it too:\n${data.request}\n\n`);
  return async (code) => { if (code) await send({ failed: true }); };
}

export const explainDaemonResponse = (res) => {
  if (!res.ok && res.data && typeof res.data === 'object' && res.data.message) res.data.hint ||= res.data.message;
  return res;
};

/** Resolve which live tab `tab <action>` asks the browser about. */
export async function resolveTabTarget(kit, args, siteArg) {
  const ws = kit.detectWorkspaceContext();
  const siteKey = siteArg || ws?.siteKey || '';
  let url = kit.getFlag(args, '--origin', '') || kit.getFlag(args, '--url', '') || (siteArg ? '' : ws?.url || '');
  if (!url && siteKey) {
    const snap = await kit.reqJson(`/v1/snapshot?siteKey=${encodeURIComponent(siteKey)}`);
    url = snap.ok ? String(snap.data?.url || '') : '';
  }
  try {
    return { origin: new URL(url).origin, siteKey };
  } catch {
    return { origin: '', siteKey };
  }
}

/** Extract the PNG base64 of a tab-bridge screenshot answer (`dataUrl`, or raw base64 fields). */
export function pngBase64Of(data) {
  for (const value of [data?.dataUrl, data?.screenshotBase64, data?.pngBase64]) {
    if (typeof value !== 'string' || !value) continue;
    const m = value.match(/^data:image\/png;base64,(.+)$/s);
    if (m) return m[1];
    if (!value.startsWith('data:')) return value;
  }
  return '';
}

/** `edit` and `handoff` without an address: the user's tab, saved, healed (if configured) and cloned. */
export async function openForAgent(kit, { target = '', waitMs = 45_000, task = '', openPath = '/v1/agents/open' } = {}) {
  await kit.ensureDaemonRunning({ autoStart: true });
  const tabId = /^\d+$/.test(target) ? Number(target) : null;
  const url = target && tabId === null && target !== 'current' ? target : '';
  process.stderr.write('Opening the site’s code…\n');
  return explainDaemonResponse(await kit.reqJson(openPath, { method: 'POST', body: { url, tabId, waitMs, task } }));
}

export function healingText(healing, { bin = 'sliverback' } = {}) {
  if (!healing) return null;
  const count = healing.waiting ? ` (${healing.healed} bundles done, ${healing.waiting} to go)` : '';
  return {
    healed: `Source: readable${healing.file ? ` (${healing.file})` : ''}.`,
    partial: `Source: partly readable${count}. Run \`${bin} heal src/that/file.js\` for a file you need.`,
    healing: `Source: still being recovered${count}. Run \`${bin} heal\` to wait for it.`,
    off: `Source: as shipped. ${healing.message || healing.reason || ''}`.trim(),
  }[healing.state];
}

function startLine(agent, { skillName = 'sliverback', productName = 'Sliverback' } = {}) {
  if (agent.id === 'claude-code') return `Claude Code: type /${skillName}, then what you want ("/${skillName} hide the sidebar on this page")`;
  if (agent.id === 'codex') return `Codex: type $${skillName}, then what you want`;
  return `${agent.name}: say "use ${productName} to …"`;
}

export function createAgentCommands({
  positionals = (kit, args) => kit.positionalArgs(args),
  usageError = (kit, usage) => new kit.CliError(`Usage: ${usage}`, { exitCode: 2 }),
  resolveTab = resolveTabTarget,
  extractPng = pngBase64Of,
  bin = 'sliverback',
  skillName = 'sliverback',
  productName = 'Sliverback',
  agentPrefix = '/v1/agents',
  agentConnection = coreAgentConnection,
  connectAgents = coreConnectAgents,
  disconnectAgents = coreDisconnectAgents,
  starterTasks = STARTER_TASKS,
  includePreview = true,
} = {}) {
  const prefix = String(agentPrefix || '/v1/agents').replace(/\/+$/, '');
  const explain = explainDaemonResponse;

  const commands = {
    connect: {
      usage: 'connect [--status | --remove] [--json]',
      summary: `add ${productName} to your own coding agents: the \`${bin}\` skill and command`,
      async run(args, { kit }) {
        const result = kit.hasFlag(args, '--remove')
          ? disconnectAgents()
          : kit.hasFlag(args, '--status')
            ? agentConnection()
            : connectAgents();
        const { installed } = detectInstalledAgents();
        kit.emitResult({ ok: true, ...result, agents: installed.map((a) => a.id) }, {
          json: kit.wantsJson(args),
          summary: (d) => {
            if (d.removed) return [d.removed.length ? `Removed:\n  ${d.removed.join('\n  ')}` : 'Nothing to remove.'];
            const home = (file) => file.replace(os.homedir(), '~');
            return [
              d.connected ? `Your coding agents know ${productName}.` : `${productName} isn’t connected to your coding agents. Run: ${bin} connect`,
              ...(d.written || []).map((file) => `  added ${home(file)}`),
              ...(d.kept || []).map((file) => `  kept your own ${home(file)}`),
              d.connected && !d.onPath ? `  Add ${home(d.binDir)} to your PATH to type \`${bin}\` yourself. Agents find it without that.` : null,
              ...(d.connected && installed.length ? ['', `Open a page in your browser, start your agent anywhere, and:`, ...installed.slice(0, 5).map((a) => `  ${startLine(a, { skillName, productName })}`)] : []),
              d.connected ? `\nIdeas: ${bin} prompts` : null,
            ];
          },
        });
        return 0;
      },
    },

    prompts: {
      usage: 'prompts [id] [--json]',
      summary: 'ready-made tasks to give your coding agent',
      async run(args, { kit }) {
        const [id] = positionals(kit, args);
        const prompts = id ? starterTasks.filter((t) => t.id === id) : starterTasks;
        if (!prompts.length) {
          throw new kit.CliError(`No prompt "${id}".`, {
            exitCode: 2,
            hint: `There are: ${starterTasks.map((t) => t.id).join(', ')}`,
          });
        }
        kit.emitResult({ ok: true, prompts }, {
          json: kit.wantsJson(args),
          summary: () => (id ? [prompts[0].task] : prompts.flatMap((t) => [`${t.label} (${t.id})`, `  ${t.task}`])),
        });
        return 0;
      },
    },

    tabs: {
      usage: 'tabs [--json]',
      summary: 'the person\'s open tabs, and which one they are looking at',
      async run(args, { kit }) {
        const res = await kit.reqJson('/v1/tab-bridge/tabs');
        kit.emitResult(explain(res), {
          json: kit.wantsJson(args),
          summary: (d) => (d.tabs.length
            ? d.tabs.map((t) => `${t.active ? '→' : ' '} ${String(t.id).padEnd(5)} ${t.title || '(untitled)'}\n        ${t.url}`)
            : ['No web pages are open.']),
        });
        return res.ok ? 0 : 1;
      },
    },

    edit: {
      usage: 'edit [current | <tabId> | <url>] [--wait-ms <ms>] [--json]',
      summary: 'open the code of the tab the person is looking at, with readable source',
      async run(args, { kit }) {
        const res = await openForAgent(kit, {
          target: positionals(kit, args)[0] || '',
          waitMs: kit.parseIntFlag(args, '--wait-ms', 45_000),
          openPath: `${prefix}/open`,
        });
        if (res.ok) {
          res.data.next = [
            `cd ${JSON.stringify(res.data.workspaceDir)}`,
            'cat AGENTS.md',
            `${bin} tab screenshot --out tab.png`,
            `${bin} preview`,
            `${bin} push -m "..."`,
          ];
        }
        kit.emitResult(res, {
          json: kit.wantsJson(args),
          summary: (d) => [
            `${d.url}`,
            `  ${d.workspaceDir}`,
            `  ${healingText(d.healing, { bin })}`,
            `  Edit in: ${d.editIn}/`,
            d.sync?.message ? `  ${d.sync.message}` : null,
            '',
            'Next:',
            ...d.next.map((line) => `  ${line}`),
          ],
        });
        return res.ok ? 0 : 1;
      },
    },

    tab: {
      usage: 'tab snapshot|screenshot|console | tab <action> [--tab <id> | --origin <url>] [--json]',
      summary: `look at and use the person's live, logged-in tab (\`${bin} tab\` lists the actions)`,
      async run(args, { kit }) {
        const [kind, ...rest] = positionals(kit, args);
        const argument = WITH_ARGUMENT[kind];
        if (!argument && !PLAIN.includes(kind)) throw usageError(kit, `${commands.tab.usage}\n${TAB_ACTIONS}`);
        if (argument && !rest[0]) throw usageError(kit, `tab ${kind} <${argument}>${kind === 'type' ? ' <text>' : ''}`);
        const timeoutMs = kit.parseIntFlag(args, '--timeout-ms', 0);
        const payload = argument ? {
          [argument]: rest[0] === '-' ? fs.readFileSync(0, 'utf8') : rest[0],
          ...(kind === 'type' ? { text: rest[1] ?? '', submit: kit.hasFlag(args, '--submit') } : {}),
          ...(kind === 'wait' && timeoutMs ? { timeoutMs: Math.max(100, timeoutMs - 500) } : {}),
        } : null;
        const tab = kit.getFlag(args, '--tab', '');
        const { origin, siteKey } = tab
          ? { origin: '', siteKey: '' }
          : await resolveTab(kit, args, kit.getFlag(args, '--site', '') || (argument ? '' : rest[0]));
        if (!tab && !origin && (siteKey || (rest[0] && !argument))) {
          throw new kit.CliError('No site origin to inspect.', {
            exitCode: 2,
            hint: `Pass a saved siteKey, --tab <id> (see \`${bin} tabs\`) or --origin https://example.com`,
          });
        }
        const where = kind === 'open' ? {} : tab ? { tabId: Number(tab) } : origin ? { origin } : { current: true };
        const res = await kit.reqJson('/v1/tab-bridge/request', {
          method: 'POST',
          body: {
            kind,
            by: callingAgent()?.name || '',
            ...where,
            ...(siteKey ? { siteKey } : {}),
            ...(payload ? { payload } : {}),
            ...(timeoutMs ? { timeoutMs } : ['goto', 'reload', 'open'].includes(kind) ? { timeoutMs: 20_000 } : {}),
          },
        });
        explain(res);
        if (res.ok && kind === 'screenshot') {
          const png = extractPng(res.data?.data);
          if (!png) {
            res.ok = false;
            res.data = { ...res.data, ok: false, error: 'tab_screenshot_missing', detail: 'The browser answered without a PNG.' };
          } else {
            const out = path.resolve(kit.getFlag(args, '--out', '') || path.join(os.tmpdir(), `${bin}-tab-${Date.now()}.png`));
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, Buffer.from(png, 'base64'));
            const { dataUrl: _d, screenshotBase64: _s, pngBase64: _p, ...other } = res.data.data;
            res.data.data = { ...other, screenshotPath: out, ...(kit.hasFlag(args, '--include-base64') ? { screenshotBase64: png } : {}) };
          }
        }
        kit.emitResult(res, {
          json: kit.wantsJson(args),
          summary: (d) => {
            const data = d.data || {};
            const head = `${data.title ? `"${data.title}" ` : ''}${data.url || d.origin}`;
            if (kind === 'screenshot') return [`Captured ${head}`, `  screenshot: ${data.screenshotPath}`];
            const errors = data.consoleErrors || [];
            const errorLines = errors.slice(0, 20).map((e) => `  console: ${typeof e === 'string' ? e : (e.text || e.message || JSON.stringify(e))}`);
            if (kind === 'console') return [`${errors.length} console error(s) in ${head}`, ...errorLines];
            if (kind === 'snapshot') return [`Live tab ${head}`, data.formattedObservation || JSON.stringify(data.observation || {}, null, 2), ...errorLines];
            if (kind === 'network') return [`${data.total} requests, ${data.failed} failed, in ${head}`, ...(data.requests || []).map((r) => `  ${r.status ?? '---'} ${String(r.ms).padStart(6)} ms  ${r.url}`)];
            if (kind === 'overlays') return [`${(data.overlays || []).length} covering overlay(s)${data.scrollLocked ? ' (scroll locked)' : ''} in ${head}`, ...(data.overlays || []).map((o) => `  ${o.selector} (${Math.round((o.coverage || 0) * 100)}%)${o.text ? `  ${o.text}` : ''}`)];
            if (kind === 'summary') return [`${(data.lines || []).length} visible line(s)${data.over?.length ? `, ${data.over.length} overlay(s)` : ''} in ${head}`, ...(data.lines || []).slice(0, 20).map((line) => `  ${line}`)];
            if (kind === 'eval') return [typeof data.result === 'string' ? data.result : JSON.stringify(data.result, null, 2)];
            const { url: _u, title: _t, ...other } = data;
            return [`${kind}: ${head}`, Object.keys(other).length ? JSON.stringify(other, null, 2) : null];
          },
        });
        return res.ok ? 0 : 1;
      },
    },

    browser: {
      usage: 'browser [<api.method>] [json arguments...] [--json]',
      summary: 'call the browser\'s own APIs: tabs, windows, history, bookmarks, downloads, cookies, ... (alone: list them)',
      async run(args, { kit }) {
        const [name = 'meta.describe', ...rest] = positionals(kit, args);
        const [namespace, method] = name.replace(/^browser\./, '').split('.');
        if (!method) throw usageError(kit, `${commands.browser.usage}\n  ${bin} browser tabs.create '{"url":"https://example.com"}'`);
        const values = rest.map((value) => { try { return JSON.parse(value); } catch { return value; } });
        const res = await kit.reqJson('/v1/tab-bridge/request', {
          method: 'POST',
          body: {
            kind: 'browser',
            by: callingAgent()?.name || '',
            payload: { namespace, method, args: values },
            timeoutMs: kit.parseIntFlag(args, '--timeout-ms', 20_000),
          },
        });
        kit.emitResult(explain(res), { json: kit.wantsJson(args), summary: (d) => [JSON.stringify(d.data, null, 2)] });
        return res.ok ? 0 : 1;
      },
    },

    next: {
      usage: 'next [--wait-ms <ms>] [--json]',
      summary: `wait for the next thing the person asks for in ${productName}`,
      async run(args, { kit }) {
        const ws = kit.detectWorkspaceContext();
        const by = callingAgent();
        const res = await kit.reqJson(`${prefix}/next`, {
          method: 'POST',
          body: {
            agent: by?.agent || 'agent',
            nativeId: by?.nativeId || '',
            pid: process.ppid,
            siteKey: ws?.siteKey || '',
            workspaceDir: ws?.root || '',
            waitMs: Math.min(110_000, kit.parseIntFlag(args, '--wait-ms', 100_000)),
          },
        });
        kit.emitResult(explain(res), {
          json: kit.wantsJson(args),
          summary: (d) => [d.request || `Nothing yet. Run \`${bin} next\` again to keep waiting.`],
        });
        return res.ok ? 0 : 1;
      },
    },

    lens: {
      usage: 'lens list|preview|install|toggle|export|keygen|sign [arg] [--home <dir>] [--url <url>] [--format scheme|fragment] [--json]',
      summary: 'manage, audit, preview, sign, and share zero-trust Web Lenses locally',
      async run(args, { kit }) {
        const [sub = 'list', ...rest] = positionals(kit, args);
        const homeDir = path.resolve(
          kit.getFlag(args, '--home', '')
          || kit.getFlag(args, '--store-dir', '')
          || process.env.SLIVERBACK_HOME
          || path.join(os.homedir(), '.sliverback'),
        );
        const reg = createLensRegistry({ homeDir });
        const json = kit.wantsJson(args);
        const pageUrl = kit.getFlag(args, '--url', '') || 'https://example.com/';
        const rawPubKey = kit.getFlag(args, '--public-key', '');
        const publicKey = rawPubKey && fs.existsSync(rawPubKey) ? fs.readFileSync(rawPubKey, 'utf8') : rawPubKey;

        const loadLensArg = (raw) => {
          const val = String(raw || '').trim();
          if (!val) return '';
          if (/^(?:(?:vitamin|sliverback)-lens:\/\/|#lens=|https?:\/\/)/i.test(val)) return val;
          if (fs.existsSync(val)) {
            try {
              return JSON.parse(fs.readFileSync(val, 'utf8'));
            } catch (err) {
              throw new kit.CliError(`Failed to parse lens JSON "${val}": ${err.message}`, { exitCode: 2 });
            }
          }
          if (val.startsWith('{')) {
            try {
              return JSON.parse(val);
            } catch (err) {
              throw new kit.CliError(`Invalid inline lens JSON: ${err.message}`, { exitCode: 2 });
            }
          }
          return val;
        };

        if (sub === 'list') {
          const lenses = reg.list();
          kit.emitResult({ ok: true, count: lenses.length, lenses }, {
            json,
            summary: (d) => d.lenses.map((l) => `${l.enabled ? '[on ]' : '[off]'} ${l.id} (${l.builtIn ? 'built-in' : 'installed'}) — ${l.lens?.name || l.id}`),
          });
          return 0;
        }

        if (sub === 'keygen') {
          const res = reg.ensurePersonalKeyPair();
          kit.emitResult(res, {
            json,
            summary: (d) => [
              d.created ? `Created personal Ed25519 lens signing key: ${d.keyId}` : `Using personal Ed25519 lens signing key: ${d.keyId}`,
              d.keyPath ? `  key file: ${d.keyPath}` : null,
            ],
          });
          return 0;
        }

        if (sub === 'preview') {
          if (!rest[0]) throw usageError(kit, 'lens preview <shareUrl|lens.json> [--url <pageUrl>] [--json]');
          const res = reg.preview(loadLensArg(rest[0]), { pageUrl, publicKey });
          kit.emitResult(res, {
            json,
            summary: (d) => [
              `Lens "${d.lens?.id || 'unknown'}": ${d.safe ? 'SAFE' : 'BLOCKED'} (policy=${d.policy || 'unknown'})`,
              `  capabilities: ${(d.capabilities || []).join(', ') || 'none'}`,
              `  signature: ${d.signature?.signed ? (d.signature.verified ? `verified (${d.signature.keyId})` : `unverified (${d.signature.reason || 'unknown'})`) : 'unsigned'}`,
              `  readonly preview ready: ${d.readonlyPreviewReady ? 'yes' : 'no'}`,
            ],
          });
          return res.ok ? 0 : 1;
        }

        if (sub === 'install') {
          if (!rest[0]) throw usageError(kit, 'lens install <shareUrl|lens.json> [--require-signature] [--disabled] [--json]');
          const res = reg.install(loadLensArg(rest[0]), {
            pageUrl,
            publicKey,
            requireSignature: kit.hasFlag(args, '--require-signature'),
            enable: !kit.hasFlag(args, '--disabled'),
          });
          kit.emitResult(res, {
            json,
            summary: (d) => [`Installed lens "${d.id}" (${d.enabled ? 'enabled' : 'disabled'})`],
          });
          return res.ok ? 0 : 1;
        }

        if (sub === 'toggle') {
          if (!rest[0]) throw usageError(kit, 'lens toggle <id> [on|off] [--json]');
          const id = rest[0];
          let enabled;
          if (rest[1] !== undefined) {
            const flag = String(rest[1]).trim().toLowerCase();
            if (['on', 'true', 'enable', 'enabled', '1'].includes(flag)) enabled = true;
            else if (['off', 'false', 'disable', 'disabled', '0'].includes(flag)) enabled = false;
            else throw usageError(kit, 'lens toggle <id> [on|off]');
          } else {
            const current = reg.list().find((item) => item.id === id);
            enabled = current ? !current.enabled : true;
          }
          const res = reg.toggle(id, enabled);
          kit.emitResult(res, {
            json,
            summary: (d) => [`Lens "${d.id}" is now ${d.enabled ? 'enabled' : 'disabled'}.`],
          });
          return res.ok ? 0 : 1;
        }

        if (sub === 'export') {
          if (!rest[0]) throw usageError(kit, 'lens export <id> [--format scheme|fragment] [--json]');
          const format = kit.getFlag(args, '--format', '') || 'scheme';
          const res = reg.exportUrl(rest[0], { format });
          kit.emitResult(res, { json, summary: (d) => [d.shareUrl] });
          return res.ok ? 0 : 1;
        }

        if (sub === 'sign') {
          if (!rest[0]) throw usageError(kit, 'lens sign <id> [--format scheme|fragment] [--json]');
          const format = kit.getFlag(args, '--format', '') || 'scheme';
          const res = reg.signAndExport(rest[0], { format });
          kit.emitResult(res, {
            json,
            summary: (d) => [`Signed lens "${d.id}" with key ${d.keyId}`, `  ${d.shareUrl}`],
          });
          return res.ok ? 0 : 1;
        }

        throw usageError(kit, commands.lens.usage);
      },
    },

    workflow: {
      usage: 'workflow inspect|compile <file.json> [--policy readonly|autonomous] [--params <json>] [--url <url>] [--skill-out <file>] [--json]',
      summary: 'validate, inspect, and compile vitamin.workflow.v1 workflows into plans and SKILL.md',
      async run(args, { kit }) {
        const [sub, fileArg] = positionals(kit, args);
        if (!['inspect', 'compile'].includes(sub) || !fileArg) {
          throw usageError(kit, commands.workflow.usage);
        }
        const json = kit.wantsJson(args);
        let rawText = '';
        try {
          rawText = fileArg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path.resolve(fileArg), 'utf8');
        } catch (err) {
          throw new kit.CliError(`Unable to read workflow file "${fileArg}": ${err.message}`, { exitCode: 2 });
        }
        let workflow;
        try {
          workflow = JSON.parse(rawText);
        } catch (err) {
          throw new kit.CliError(`Invalid workflow JSON in "${fileArg}": ${err.message}`, { exitCode: 2 });
        }

        if (sub === 'inspect') {
          const valid = validateWorkflow(workflow);
          const skillMarkdown = valid.ok ? renderWorkflowSkillMarkdown(workflow) : '';
          const stepCount = Array.isArray(workflow?.chapters)
            ? workflow.chapters.reduce((acc, ch) => acc + (Array.isArray(ch?.steps) ? ch.steps.length : 0) + (ch?.waitFor || ch?.wait_for ? 1 : 0), 0) + (Array.isArray(workflow?.steps) ? workflow.steps.length : 0)
            : (Array.isArray(workflow?.steps) ? workflow.steps.length : 0);
          const out = {
            ok: valid.ok,
            errors: valid.errors,
            id: workflow?.id || null,
            title: workflow?.title || null,
            schema: workflow?.schema || null,
            startUrl: workflow?.startUrl || null,
            chapterCount: Array.isArray(workflow?.chapters) ? workflow.chapters.length : 0,
            stepCount,
            skillMarkdown,
          };
          kit.emitResult(out, {
            json,
            summary: (d) => [
              `Workflow "${d.id || 'unknown'}" (${d.title || 'untitled'}): valid`,
              `  startUrl: ${d.startUrl}`,
              `  steps: ${d.stepCount}${d.chapterCount ? ` across ${d.chapterCount} chapter(s)` : ''}`,
            ],
          });
          return valid.ok ? 0 : 1;
        }

        const rawParams = kit.getFlag(args, '--params', '');
        let paramValues = {};
        if (rawParams) {
          try {
            paramValues = JSON.parse(rawParams);
          } catch (err) {
            throw new kit.CliError(`Invalid JSON for --params: ${err.message}`, { exitCode: 2 });
          }
        }
        const policyMode = kit.getFlag(args, '--policy', '') || 'autonomous';
        const pageUrl = kit.getFlag(args, '--url', '') || undefined;
        const compiled = compileWorkflowToPlan(workflow, { paramValues, policyMode, pageUrl });
        const skillOut = kit.getFlag(args, '--skill-out', '');
        if (compiled.ok && skillOut && compiled.skillMarkdown) {
          const resolvedOut = path.resolve(skillOut);
          fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
          fs.writeFileSync(resolvedOut, compiled.skillMarkdown, 'utf8');
          compiled.skillOutPath = resolvedOut;
        }
        kit.emitResult(compiled, {
          json,
          summary: (d) => [
            `Compiled workflow (${d.mode || policyMode}): ${(d.plan?.page_actions || []).length} action(s)`,
            d.confirmationSteps?.length ? `  confirmation gates: ${d.confirmationSteps.length}` : null,
            d.blockedMutativeSteps?.length && d.mode === 'readonly_preview' ? `  stripped mutative steps: ${d.blockedMutativeSteps.length}` : null,
            d.skillOutPath ? `  wrote SKILL.md: ${d.skillOutPath}` : null,
          ],
        });
        return compiled.ok ? 0 : 1;
      },
    },
  };

  if (includePreview) {
    commands.preview = {
      usage: 'preview [siteKey] [--workspace <dir>] [--clear]',
      summary: 'show the workspace\'s uncommitted edits in open tabs now (--clear restores what is live)',
      async run(args, { kit }) {
        const workspaceDir = path.resolve(kit.getFlag(args, '--workspace', '') || kit.detectWorkspaceContext()?.root || process.cwd());
        const siteKey = positionals(kit, args)[0] || kit.detectWorkspaceContext(workspaceDir)?.siteKey || inferWorkspaceSiteKey(workspaceDir);
        if (!siteKey) throw usageError(kit, `${commands.preview.usage} (run it inside a cloned workspace, or pass the siteKey)`);
        const json = kit.wantsJson(args);
        if (kit.hasFlag(args, '--clear')) {
          const res = await kit.reqJson(`/v1/preview?siteKey=${encodeURIComponent(siteKey)}`, { method: 'DELETE' });
          kit.emitResult(res, {
            json,
            summary: (d) => [d.cleared ? `Cleared the preview of ${siteKey}; open tabs show what is live again.` : `${siteKey} had no preview.`],
          });
          return res.ok ? 0 : 1;
        }
        let tree;
        try {
          tree = readWorkspaceFilesForPreview(workspaceDir);
        } catch (err) {
          kit.emitResult({
            ok: false,
            error: err.code || 'preview_read_failed',
            detail: err.message,
            ...(err.limitBytes ? { bytes: err.bytes, limitBytes: err.limitBytes, largest: err.largest } : {}),
          }, { json });
          return 1;
        }
        const res = await kit.reqJson('/v1/preview', { method: 'POST', body: { siteKey, workspaceDir: tree.root, files: tree.files } });
        if (res.data && typeof res.data === 'object') {
          Object.assign(res.data, { workspaceDir: tree.root, filesSent: tree.fileCount, requestBytes: tree.bytes });
        }
        kit.emitResult(res, {
          json,
          summary: (d) => [
            d.fileCount
              ? `Previewing ${d.fileCount} changed file(s) of ${siteKey} in open tabs (${d.unchanged ?? 0} unchanged): ${(d.paths || []).slice(0, 10).join(', ')}`
              : `No uncommitted changes in ${tree.root}: open tabs show what is live.`,
            d.fileCount ? `Publish with \`${bin} push -m "..."\`, or restore what is live with \`${bin} preview --clear\`.` : null,
          ],
        });
        return res.ok ? 0 : 1;
      },
    };
  }

  return commands;
}

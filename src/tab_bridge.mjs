/**
 * Live authenticated tab bridge: external coding agents look at, and use, the user's open
 * browser tabs. The daemon asks the connected browser extension over SSE (`tab_bridge_request`)
 * and the browser answers on `POST /v1/tab-bridge/respond`.
 *
 * Agents get full access to the user's signed-in tabs without per-origin popups. One switch in
 * the browser extension turns that off; the extension keeps it and checks it on every request,
 * and private/incognito windows are never included.
 */

import crypto from 'node:crypto';
import vm from 'node:vm';

const KB = 1024;
export const INSPECT_KINDS = ['snapshot', 'screenshot', 'console', 'network', 'overlays', 'summary', 'inspect', 'wait'];
export const CONTROL_KINDS = ['click', 'type', 'eval', 'goto', 'reload', 'focus'];
// About the browser itself, not one tab: open a tab, or call an extension API.
export const BROWSER_KINDS = ['open', 'browser'];

/** Agent JavaScript as the body of an async function: an expression is returned, statements run as written. */
export function evalBody(source) {
  const code = String(source || '').trim().replace(/;+$/, '');
  if (!code) throw Error('No code to run.');
  const parses = (body) => { try { return Boolean(new vm.Script(`(async () => {${body}\n})`)); } catch (error) { parses.error = error; return false; } };
  const expression = `return (${code}\n);`;
  if (parses(expression)) return expression;
  if (parses(code)) return code;
  throw Error(`SyntaxError: ${parses.error.message}`);
}

function normalizeHttpOrigin(rawOrigin) {
  try {
    const parsed = new URL(String(rawOrigin || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

export function createTabBridge({
  productName = 'Sliverback',
  browserName = '',
  settingsHint = '',
  browserOrigin = 'sliverback:tab',
} = {}) {
  const pending = new Map(); // requestId -> { resolve, timer }
  const browserLabel = browserName || (productName === 'Sliverback' ? 'No browser extension' : productName);
  const accessHint = settingsHint || (productName === 'Sliverback' ? 'Sliverback extension → Settings' : 'Settings → Coding agents');

  const noBrowser = (ctx) => (ctx.api.sseClientCount() > 0 ? null : ctx.json(503, {
    ok: false,
    error: 'browser_not_connected',
    message: browserName
      ? `${browserName} isn’t connected. Open it and try again.`
      : 'No browser extension is connected to the Sliverback daemon. Open your browser with the Sliverback extension installed and try again.',
  }));

  /** The browser's open tabs (never private/incognito ones). */
  async function openTabs(ctx, payload = null) {
    const answer = await ask({ kind: 'agent_tabs', payload, broadcast: ctx.broadcast });
    if (!answer.ok) throw Object.assign(Error(answer.error || 'no answer'), { code: answer.error || 'tab_bridge_failed' });
    return Array.isArray(answer.data?.tabs) ? answer.data.tabs : [];
  }

  /** The tab a request means: `tabId`, or the one in front of the user. */
  async function findTab(ctx, { tabId, origin = '' } = {}) {
    const tabs = await openTabs(ctx);
    if (Number.isInteger(tabId)) return tabs.find((t) => t.id === tabId) || null;
    const matching = origin ? tabs.filter((t) => normalizeHttpOrigin(t.url) === origin) : tabs;
    return matching.find((t) => t.active) || matching.find((t) => t.visible) || (origin ? matching[0] : null) || null;
  }

  async function listTabs(ctx) {
    const offline = noBrowser(ctx);
    if (offline) return offline;
    const sites = ctx.api.listSites(ctx.ownerDir);
    const tabs = (await openTabs(ctx, { forAgent: true })).map((tab) => {
      const origin = normalizeHttpOrigin(tab.url);
      const site = origin && sites.find((s) => normalizeHttpOrigin(s.url) === origin);
      return { ...tab, ...(site ? { siteKey: site.siteKey } : {}) };
    });
    return { ok: true, tabs, active: tabs.find((t) => t.active) || null };
  }

  const refused = (ctx, code, more = {}) => (code === 'agent_access_off'
    ? ctx.json(403, { ok: false, error: code, message: `The person switched off agent access to their tabs (${accessHint}).`, ...more }) : null);

  /** A browser that doesn't answer is an error the agent can read, not a failed route. */
  const answered = (handler) => async (ctx) => {
    try { return await handler(ctx); } catch (error) {
      if (!error.code) throw error;
      return refused(ctx, error.code) || ctx.json(504, {
        ok: false,
        error: error.code,
        message: `${browserLabel} did not answer. Update or restart it, then try again.`,
      });
    }
  };

  async function request(ctx) {
    const body = await ctx.readJsonBody();
    const kind = String(body.kind || 'snapshot').trim().toLowerCase();
    if (![...INSPECT_KINDS, ...CONTROL_KINDS, ...BROWSER_KINDS].includes(kind)) return ctx.json(400, { ok: false, error: 'invalid_tab_bridge_kind' });
    let tabId = Number.isInteger(body.tabId) ? body.tabId : null;
    let origin = normalizeHttpOrigin(body.origin);
    if (!origin && body.origin) return ctx.json(400, { ok: false, error: 'invalid_origin' });
    if (BROWSER_KINDS.includes(kind)) origin = browserOrigin;
    if (!origin && tabId === null && body.current !== true) return ctx.json(400, { ok: false, error: 'invalid_origin' });
    if (!origin) {
      const offline = noBrowser(ctx);
      if (offline) return offline;
      const tab = await findTab(ctx, { tabId });
      origin = normalizeHttpOrigin(tab?.url);
      if (!origin) return ctx.json(404, { ok: false, error: 'no_web_page', message: 'That tab isn’t an open web page.' });
      tabId = tab.id;
    }
    let payload = body.payload && typeof body.payload === 'object' ? body.payload : null;
    if (kind === 'eval') {
      try { payload = { body: evalBody(payload?.code) }; } catch (error) { return ctx.json(400, { ok: false, error: 'invalid_code', message: error.message }); }
    }
    const offline = noBrowser(ctx);
    if (offline) return offline;
    const siteKey = String(body.siteKey || '').trim();
    const timeoutMs = Math.max(100, Math.min(25_000, Number(body.timeoutMs) || 12_000));
    const requestId = `tbr_${crypto.randomUUID()}`;
    const response = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve({ timedOut: true });
      }, timeoutMs);
      timer.unref?.();
      pending.set(requestId, { resolve, timer });
      ctx.broadcast('tab_bridge_request', {
        requestId,
        kind,
        origin,
        ...(siteKey ? { siteKey } : {}),
        ...(tabId !== null ? { tabId } : {}),
        ...(payload ? { payload } : {}),
        ...(body.by ? { by: String(body.by).slice(0, 40) } : {}),
      });
    });
    if (response.timedOut) return ctx.json(504, { ok: false, error: 'live_tab_bridge_timeout', requestId });
    if (!response.ok) {
      return refused(ctx, response.error, { requestId }) || ctx.json(502, {
        ok: false,
        requestId,
        kind,
        origin,
        error: response.error || 'tab_bridge_failed',
        ...(response.data !== undefined && response.data !== null ? { data: response.data } : {}),
      });
    }
    return { ok: true, requestId, kind, origin, data: response.data ?? null };
  }

  async function respond(ctx) {
    const body = await ctx.readJsonBody();
    const requestId = String(body.requestId || '').trim();
    const entry = requestId ? pending.get(requestId) : null;
    if (!entry) return ctx.json(404, { ok: false, matched: false, error: 'tab_bridge_request_not_found' });
    pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve({ ok: body.ok !== false, data: body.data ?? null, error: body.error ? String(body.error) : null });
    return { ok: true, matched: true, requestId };
  }

  /**
   * Internal bridge RPC for daemon-hosted agents (e.g. `agent_tabs`, `save_site`, or built-in browser agents).
   * The external-agent kill-switch does not apply unless `payload.forAgent` is set.
   */
  function ask({ kind, origin, tabId, url = '', payload = null, broadcast, timeoutMs = 12_000 }) {
    const requestId = `tbr_${crypto.randomUUID()}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { pending.delete(requestId); resolve({ ok: false, error: 'live_tab_bridge_timeout' }); }, timeoutMs);
      timer.unref?.();
      pending.set(requestId, { resolve, timer });
      broadcast('tab_bridge_request', {
        requestId,
        kind,
        origin: origin || browserOrigin,
        agent: true,
        ...(Number.isInteger(tabId) ? { tabId } : {}),
        ...(url ? { url } : {}),
        ...(payload !== null && payload !== undefined ? { payload } : {}),
      });
    });
  }

  return {
    ask,
    findTab,
    openTabs,
    routes: [
      { method: 'GET', path: '/v1/tab-bridge/tabs', handler: answered(listTabs) },
      { method: 'POST', path: '/v1/tab-bridge/request', maxBodyBytes: 256 * KB, handler: answered(request) },
      { method: 'POST', path: '/v1/tab-bridge/respond', handler: respond },
    ],
    /** Answer every waiting agent request (daemon stopping). */
    close() {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        try { entry.resolve({ ok: false, error: 'daemon_stopping' }); } catch {}
      }
      pending.clear();
    },
  };
}

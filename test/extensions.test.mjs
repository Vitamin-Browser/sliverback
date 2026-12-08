import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, '..', 'extensions');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(10);
  }
  return Boolean(await fn());
}
// Extension files resolve like in a build: the target's own directory first, then the shared core
// (extensions/build.mjs copies extensions/shared/* next to each target's files).
function extFile(target, rel) {
  const own = path.join(EXT_ROOT, target, rel);
  return fs.existsSync(own) ? own : path.join(EXT_ROOT, 'shared', rel);
}

// Evaluate a target's background the way the browser does: Firefox runs manifest
// `background.scripts` in order in one global; Chrome runs the service worker, whose
// `importScripts()` evaluates the named files synchronously in the same global.
function runBackground(target, ctx) {
  vm.createContext(ctx);
  const run = (rel) => vm.runInContext(fs.readFileSync(extFile(target, rel), 'utf8'), ctx, { filename: extFile(target, rel) });
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, target, 'manifest.json'), 'utf8'));
  if (manifest.background.service_worker) {
    ctx.importScripts = (...names) => names.forEach(run);
    run(manifest.background.service_worker);
  } else {
    manifest.background.scripts.forEach(run);
  }
  return ctx;
}

// The extensions reconnect to the daemon forever; their timers must not keep the test process alive.
const unrefTimeout = (fn, ms, ...args) => {
  const t = setTimeout(fn, ms, ...args);
  t.unref?.();
  return t;
};

test('builds both standalone Firefox and Chrome MV3 extensions with zero Vitamin mentions', () => {
  const out = execFileSync(process.execPath, [path.join(EXT_ROOT, 'build.mjs')], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.built.length, 2);

  for (const target of ['firefox', 'chrome']) {
    const dir = path.join(EXT_ROOT, 'dist', target);
    for (const file of ['manifest.json', 'sliverback_ext_core.js', 'background.js', 'popup.html', 'popup.js']) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      assert.ok(!/vitamin|smeagol/i.test(text), `${target}/${file} must not mention Vitamin or Smeagol`);
    }
  }
});

test('Firefox extension rewrites live responses via webRequest.filterResponseData and strips SRI', async () => {
  const listeners = { before: null, headers: null, message: null };
  const filters = new Map();
  const browserMock = {
    storage: { local: { get: async () => ({ daemonBase: 'http://127.0.0.1:47821', daemonToken: 'tok123' }), set: async () => {} } },
    tabs: { query: async () => [], reload: async () => {} },
    runtime: { onMessage: { addListener: (fn) => { listeners.message = fn; } } },
    webRequest: {
      onBeforeRequest: { addListener: (fn) => { listeners.before = fn; } },
      onHeadersReceived: { addListener: (fn) => { listeners.headers = fn; } },
      filterResponseData: (id) => {
        const f = { written: [], closed: false, write(b) { this.written.push(new Uint8Array(b)); }, close() { this.closed = true; }, disconnect() {} };
        filters.set(id, f);
        return f;
      },
    },
  };

  const fetchMock = async (url) => {
    if (String(url).includes('/v1/status')) {
      return new Response(JSON.stringify({ ok: true, sites: [{ siteKey: 'app_test', url: 'https://app.test/', enabled: true, overrideCount: 1 }] }));
    }
    if (String(url).includes('/v1/override?url=' + encodeURIComponent('https://app.test/app.js'))) {
      return new Response(JSON.stringify({ ok: true, hit: true, body: 'console.log("fx-override");', contentType: 'application/javascript', relaxCsp: true }));
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 });
  };

  const ctx = { browser: browserMock, fetch: fetchMock, Headers, URL, TextEncoder, TextDecoder, AbortController, AbortSignal, Uint8Array, setTimeout: unrefTimeout, clearTimeout, console };
  runBackground('firefox', ctx);
  await new Promise((r) => setTimeout(r, 30));

  listeners.before({ requestId: 'req-1', url: 'https://app.test/app.js', type: 'script' });
  const filter = filters.get('req-1');
  assert.ok(filter, 'filter attached to mounted origin');
  filter.ondata({ data: new TextEncoder().encode('original()').buffer });
  await filter.onstop();
  assert.equal(filter.closed, true);
  assert.equal(new TextDecoder().decode(filter.written[0]), 'console.log("fx-override");');
});

test('Chrome MV3 extension supports both chrome.debugger CDP and chrome.proxy PAC modes', async () => {
  const proxyCalls = [];
  const attached = new Set();
  const cdpSent = [];
  let onMessage = null;
  let onDebuggerEvent = null;

  const chromeMock = {
    storage: { local: { get: async () => ({ daemonBase: 'http://127.0.0.1:47821', daemonToken: 'tok123', deliveryMode: 'debugger', proxyPort: 18777 }), set: async () => {} } },
    tabs: {
      query: async () => [{ id: 7, url: 'https://app.test/' }],
      get: async (id) => ({ id, url: 'https://app.test/' }),
      reload: async () => {},
      onUpdated: { addListener: () => {} },
    },
    webNavigation: { onBeforeNavigate: { addListener: () => {} } },
    debugger: {
      attach: async ({ tabId }) => { attached.add(tabId); },
      detach: async ({ tabId }) => { attached.delete(tabId); },
      sendCommand: async (target, method, params) => { cdpSent.push({ target, method, params }); return {}; },
      onEvent: { addListener: (fn) => { onDebuggerEvent = fn; } },
      onDetach: { addListener: () => {} },
    },
    proxy: {
      settings: {
        set: async (cfg) => { proxyCalls.push({ op: 'set', cfg }); },
        clear: async () => { proxyCalls.push({ op: 'clear' }); },
      },
    },
    runtime: {
      onMessage: { addListener: (fn) => { onMessage = fn; } },
    },
  };

  const fetchMock = async (url) => {
    if (String(url).includes('/v1/status')) {
      return new Response(JSON.stringify({ ok: true, sites: [{ siteKey: 'app_test', url: 'https://app.test/', enabled: true, overrideCount: 1 }] }));
    }
    if (String(url).includes('/v1/override')) {
      return new Response(JSON.stringify({ ok: true, hit: true, body: 'console.log("chrome-override");', contentType: 'application/javascript', relaxCsp: true }));
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 });
  };

  const ctx = { chrome: chromeMock, fetch: fetchMock, URL, TextEncoder, TextDecoder, AbortController, AbortSignal, Uint8Array, btoa, atob, setTimeout: unrefTimeout, clearTimeout, console };
  runBackground('chrome', ctx);
  await new Promise((r) => setTimeout(r, 40));

  // In debugger mode, tab 7 should be attached and Fetch.enable called
  assert.ok(attached.has(7), 'attached debugger to mounted tab');
  assert.ok(cdpSent.some((c) => c.method === 'Fetch.enable'));

  // Trigger a paused fetch and confirm Fetch.fulfillRequest is issued
  onDebuggerEvent({ tabId: 7 }, 'Fetch.requestPaused', {
    requestId: 'r1',
    request: { url: 'https://app.test/app.js' },
    responseStatusCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }],
  });
  await new Promise((r) => setTimeout(r, 40));
  const fulfill = cdpSent.find((c) => c.method === 'Fetch.fulfillRequest');
  assert.ok(fulfill, 'CDP Fetch.fulfillRequest called with override');
  assert.equal(Buffer.from(fulfill.params.body, 'base64').toString('utf8'), 'console.log("chrome-override");');

  // Switch to `proxy` mode -> detaches debugger & installs scoped PAC script!
  await new Promise((resolve) => onMessage({ type: 'SAVE_CONFIG', daemonBase: 'http://127.0.0.1:47821', deliveryMode: 'proxy', proxyPort: 18777 }, {}, resolve));
  assert.equal(attached.size, 0, 'debugger detached when switching to proxy mode');
  const setPac = proxyCalls.find((c) => c.op === 'set');
  assert.ok(setPac?.cfg?.value?.pacScript?.data?.includes('app.test'), 'scoped PAC includes mounted host');
  assert.ok(setPac?.cfg?.value?.pacScript?.data?.includes('PROXY 127.0.0.1:18777'), 'scoped PAC points to proxy port');
});

// ---------------------------------------------------------------------------------------------
// Regression harnesses
// ---------------------------------------------------------------------------------------------

const DEFAULT_SITES = [{ siteKey: 'app_test', url: 'https://app.test/', enabled: true, overrideCount: 1 }];
const MOCK_TABS = () => [
  { id: 1, url: 'https://app.test/dashboard' },
  { id: 2, url: 'https://mail.test/inbox' },
  { id: 3, url: 'https://bank.test/account' },
];

function daemonFetchMock(state, log) {
  return async (url, init = {}) => {
    const u = String(url);
    log.fetches.push({ url: u, init });
    const hdr = init.headers;
    const token = typeof hdr?.get === 'function' ? hdr.get('X-Sliverback-Token') : hdr?.['X-Sliverback-Token'];
    if (u.includes('/v1/events')) {
      if (!state.events) return new Response('{}', { status: 404 });
      return state.events(u, token);
    }
    if (state.requireToken && token !== state.requireToken) return new Response('{"error":"unauthorized"}', { status: 401 });
    if (u.includes('/v1/status')) {
      if (state.statusDelayMs) await sleep(state.statusDelayMs);
      return new Response(JSON.stringify({ ok: true, sites: state.sites }), { status: state.status ?? 200 });
    }
    if (u.includes('/v1/override?url=')) {
      const ov = state.override(decodeURIComponent(u.split('url=')[1]));
      return ov ? new Response(JSON.stringify({ ok: true, ...ov })) : new Response('{"ok":false}', { status: 404 });
    }
    return new Response('{"ok":true}', { status: 200 });
  };
}

function sseStream(state) {
  const enc = new TextEncoder();
  state.streams = [];
  state.events = () => {
    let controller;
    const body = new ReadableStream({ start(c) { controller = c; } });
    const handle = {
      push: (text) => controller.enqueue(enc.encode(text)),
      end: () => controller.close(),
      event: (name, data) => controller.enqueue(enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)),
    };
    state.streams.push(handle);
    handle.push('event: connected\ndata: {"ok":true}\n\n');
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
}

function loadFirefox(opts = {}) {
  const state = { sites: DEFAULT_SITES, override: () => null, ...opts.state };
  const store = { daemonBase: 'http://127.0.0.1:47821', daemonToken: 'tok123', ...opts.storage };
  const log = { fetches: [], reloads: [], storageSet: [], scripting: [] };
  const listeners = {};
  const filters = new Map();
  const eventSources = [];
  const tabs = opts.tabs || [];

  class FakeEventSource {
    constructor(url) { this.url = url; this.readyState = 1; this.handlers = {}; eventSources.push(this); }
    addEventListener(name, fn) { (this.handlers[name] ||= []).push(fn); }
    close() { this.readyState = 2; }
    emit(name, data = {}) { return Promise.all((this.handlers[name] || []).map((fn) => fn({ data: JSON.stringify(data) }))); }
  }

  const browserMock = {
    storage: {
      local: {
        get: async () => ({ ...store }),
        set: async (v) => { log.storageSet.push(v); Object.assign(store, v); },
      },
    },
    tabs: { query: async () => tabs, reload: async (id) => { log.reloads.push(id); } },
    scripting: opts.noScripting ? undefined : {
      executeScript: async (o) => { log.scripting.push(o); return [{ result: opts.cssSwapped ?? 0 }]; },
    },
    runtime: { onMessage: { addListener: (fn) => { listeners.message = fn; } } },
    webRequest: {
      onBeforeRequest: { addListener: (fn) => { listeners.before = fn; } },
      onHeadersReceived: { addListener: (fn) => { listeners.headers = fn; } },
      filterResponseData: (id) => {
        const f = { written: [], closed: false, disconnected: false, write(b) { this.written.push(new Uint8Array(b)); }, close() { this.closed = true; }, disconnect() { this.disconnected = true; } };
        filters.set(id, f);
        return f;
      },
    },
  };

  const ctx = {
    browser: browserMock, fetch: daemonFetchMock(state, log), Headers, Response, URL, TextEncoder, TextDecoder,
    AbortController, AbortSignal, Uint8Array, setTimeout: unrefTimeout, clearTimeout, console,
    EventSource: opts.noEventSource ? undefined : FakeEventSource,
  };
  runBackground('firefox', ctx);
  return {
    ctx, state, store, log, listeners, filters, eventSources,
    send: (msg) => listeners.message(msg),
    settle: async () => { await waitFor(() => log.fetches.some((f) => f.url.includes('/v1/status'))); await sleep(20); },
    run: (expr) => vm.runInContext(expr, ctx),
  };
}

function loadChrome(opts = {}) {
  const state = { sites: DEFAULT_SITES, override: () => null, ...opts.state };
  const store = { daemonBase: 'http://127.0.0.1:47821', daemonToken: 'tok123', deliveryMode: 'debugger', proxyPort: 18777, ...opts.storage };
  const session = {};
  const log = { fetches: [], reloads: [], cdp: [], proxy: [], alarms: [], alarmsCreated: [], platformInfo: 0, nativePorts: [], attached: new Set(), attachCalls: [], detached: [], storageSet: [] };
  const listeners = {};
  const tabs = opts.tabs || [];

  const chromeMock = {
    storage: {
      local: { get: async () => ({ ...store }), set: async (v) => { log.storageSet.push(v); Object.assign(store, v); } },
      session: opts.noSession ? undefined : {
        get: async (k) => ({ [k]: session[k] }),
        set: async (v) => { Object.assign(session, v); },
      },
    },
    tabs: {
      query: async () => tabs,
      get: async (id) => tabs.find((t) => t.id === id),
      reload: async (id) => { log.reloads.push(id); },
      onUpdated: { addListener: (fn) => { listeners.tabsUpdated = fn; } },
    },
    webNavigation: { onBeforeNavigate: { addListener: (fn) => { listeners.beforeNavigate = fn; } } },
    debugger: {
      attach: async ({ tabId }) => { log.attachCalls.push(tabId); log.attached.add(tabId); },
      detach: async ({ tabId }) => { log.detached.push(tabId); log.attached.delete(tabId); },
      sendCommand: async (target, method, params) => {
        log.cdp.push({ target, method, params });
        if (method === 'Fetch.getResponseBody') return opts.responseBody ? opts.responseBody(params) : { body: '', base64Encoded: false };
        return {};
      },
      getTargets: opts.getTargets,
      onEvent: { addListener: (fn) => { listeners.debuggerEvent = fn; } },
      onDetach: { addListener: (fn) => { listeners.debuggerDetach = fn; } },
    },
    proxy: {
      settings: {
        set: async (cfg) => { log.proxy.push({ op: 'set', cfg }); },
        clear: async () => { log.proxy.push({ op: 'clear' }); },
        get: async () => ({ levelOfControl: opts.proxyLevel || 'controlled_by_this_extension' }),
      },
    },
    alarms: {
      create: async (name, info) => { log.alarmsCreated.push({ name, info }); },
      get: async () => undefined,
      onAlarm: { addListener: (fn) => { listeners.alarm = fn; } },
    },
    runtime: {
      onMessage: { addListener: (fn) => { listeners.message = fn; } },
      getPlatformInfo: async () => { log.platformInfo++; return { os: 'linux' }; },
      connectNative: opts.connectNative ? (name) => opts.connectNative(name, log) : undefined,
    },
  };

  const ctx = {
    chrome: chromeMock, fetch: daemonFetchMock(state, log), URL, TextEncoder, TextDecoder, Response, ReadableStream,
    AbortController, AbortSignal, Uint8Array, btoa, atob, setTimeout: unrefTimeout, clearTimeout, console,
  };
  runBackground('chrome', ctx);
  return {
    ctx, state, store, session, log, listeners,
    send: (msg) => new Promise((resolve) => listeners.message(msg, {}, resolve)),
    settle: async () => { await waitFor(() => log.fetches.some((f) => f.url.includes('/v1/status'))); await sleep(30); },
    pause: (tabId, params) => listeners.debuggerEvent({ tabId }, 'Fetch.requestPaused', params),
    fulfilled: () => log.cdp.filter((c) => c.method === 'Fetch.fulfillRequest'),
    run: (expr) => vm.runInContext(expr, ctx),
  };
}

const b64 = (buf) => Buffer.from(buf).toString('base64');

// ---------------------------------------------------------------------------------------------
// HIGH 1: reloadMatchingTabs must never fall back to "reload every tab"
// ---------------------------------------------------------------------------------------------

test("Firefox: preview_cleared '*' reloads only mounted origins; unknown/empty never reloads other tabs", async () => {
  const h = loadFirefox({ tabs: MOCK_TABS() });
  await h.settle();
  const es = h.eventSources.at(-1);

  await es.emit('preview_cleared', { siteKey: '*' });
  assert.deepEqual(h.log.reloads, [1], "'*' maps to all mounted origins (mail/bank untouched)");

  h.log.reloads.length = 0;
  await es.emit('push_published', { siteKey: 'unknown_site' });
  await es.emit('preview_updated', {});
  assert.deepEqual(h.log.reloads.sort(), [1], 'unknown siteKey reloads nothing; missing siteKey == all mounted only');

  h.log.reloads.length = 0;
  h.state.sites = [];
  await es.emit('preview_cleared', { siteKey: '*' });
  await es.emit('site_toggled', { siteKey: 'gone' });
  assert.deepEqual(h.log.reloads, [], 'empty origin set must never reload anything');
});

test("Chrome: preview_cleared '*' reloads only mounted origins; unknown/empty never reloads other tabs", async () => {
  const state = {};
  sseStream(state);
  const h = loadChrome({ tabs: MOCK_TABS(), state });
  await h.settle();
  assert.ok(await waitFor(() => state.streams.length === 1));
  const stream = state.streams[0];

  stream.event('preview_cleared', { siteKey: '*' });
  assert.ok(await waitFor(() => h.log.reloads.length === 1));
  assert.deepEqual(h.log.reloads, [1]);

  h.log.reloads.length = 0;
  stream.event('push_published', { siteKey: 'unknown_site' });
  stream.event('site_toggled', { siteKey: 'app_test' }); // sentinel: processed after the unknown one
  assert.ok(await waitFor(() => h.log.reloads.length >= 1));
  await sleep(30);
  assert.deepEqual(h.log.reloads, [1], 'only the mounted tab reloads, never mail/bank');

  h.log.reloads.length = 0;
  h.state.sites = [];
  stream.event('preview_cleared', { siteKey: '*' });
  stream.event('push_published', { siteKey: 'app_test' });
  await sleep(80);
  assert.deepEqual(h.log.reloads, [], 'nothing mounted -> nothing reloaded');
});

// ---------------------------------------------------------------------------------------------
// HIGH 3 / 4: token health + save semantics
// ---------------------------------------------------------------------------------------------

test('Firefox SAVE_CONFIG keeps the stored token when the popup token field is empty', async () => {
  const h = loadFirefox();
  await h.settle();
  await h.send({ type: 'SAVE_CONFIG', daemonBase: 'http://127.0.0.1:47821', daemonToken: '', killSwitch: false });
  assert.equal(h.store.daemonToken, 'tok123', 'empty field must not wipe the token');
  const statusCalls = h.log.fetches.filter((f) => f.url.includes('/v1/status'));
  assert.equal(new Headers(statusCalls.at(-1).init.headers).get('X-Sliverback-Token'), 'tok123');
  assert.equal((await h.send({ type: 'GET_STATE' })).hasToken, true);

  await h.send({ type: 'SAVE_CONFIG', daemonBase: 'http://127.0.0.1:47821', daemonToken: '  newtok  ', killSwitch: false });
  assert.equal(h.store.daemonToken, 'newtok', 'a pasted token replaces the old one (trimmed)');
});

test('Firefox health probe is token-checked (readiness=1) and surfaces rejected/missing tokens', async () => {
  const h = loadFirefox({ state: { requireToken: 'right-token' } });
  await h.settle();
  const statusUrl = h.log.fetches.find((f) => f.url.includes('/v1/status')).url;
  assert.match(statusUrl, /[?&]readiness=1/);
  let st = await h.send({ type: 'GET_STATE' });
  assert.equal(st.connected, false, 'public /v1/status must not make a bad token look online');
  assert.equal(st.reachable, true);
  assert.equal(st.tokenState, 'rejected');

  await h.send({ type: 'SAVE_CONFIG', daemonBase: 'http://127.0.0.1:47821', daemonToken: 'right-token' });
  st = await h.send({ type: 'GET_STATE' });
  assert.equal(st.connected, true);
  assert.equal(st.tokenState, 'ok');

  const noToken = loadFirefox({ storage: { daemonToken: '' }, state: { requireToken: 'right-token' } });
  await noToken.settle();
  assert.equal((await noToken.send({ type: 'GET_STATE' })).tokenState, 'missing');
});

test('Chrome health probe is token-checked (readiness=1) and surfaces rejected/missing tokens', async () => {
  const h = loadChrome({ state: { requireToken: 'right-token' } });
  await h.settle();
  assert.match(h.log.fetches.find((f) => f.url.includes('/v1/status')).url, /[?&]readiness=1/);
  let st = await h.send({ type: 'GET_STATE' });
  assert.equal(st.connected, false);
  assert.equal(st.reachable, true);
  assert.equal(st.tokenState, 'rejected');
  assert.equal(st.hasToken, true);

  // Blank token field keeps the stored token; the right token flips the state to online.
  await h.send({ type: 'SAVE_CONFIG', daemonBase: 'http://127.0.0.1:47821', daemonToken: '' });
  assert.equal(h.store.daemonToken, 'tok123');
  await h.send({ type: 'SAVE_CONFIG', daemonBase: 'http://127.0.0.1:47821', daemonToken: 'right-token' });
  st = await h.send({ type: 'GET_STATE' });
  assert.equal(st.connected, true);
  assert.equal(st.tokenState, 'ok');
});

// ---------------------------------------------------------------------------------------------
// HIGH 2: Chrome service worker lifecycle
// ---------------------------------------------------------------------------------------------

test('Chrome keeps the worker alive on SSE chunks, creates a keep-alive alarm and reconnects after the stream ends', async () => {
  const state = {};
  sseStream(state);
  const h = loadChrome({ state });
  await h.settle();
  assert.ok(await waitFor(() => state.streams.length === 1));
  assert.ok(h.log.alarmsCreated.some((a) => a.name === 'sliverback-keepalive' && a.info.periodInMinutes <= 1), 'periodic wake-up alarm');

  const before = h.log.platformInfo;
  state.streams[0].push(': ping\n\n');
  assert.ok(await waitFor(() => h.log.platformInfo > before), 'heartbeat chunk pings an extension API to extend worker life');

  // Daemon restart: stream ends -> the alarm wake-up reconnects (without waiting for the backoff timer).
  state.streams[0].end();
  await sleep(30);
  h.listeners.alarm({ name: 'sliverback-keepalive' });
  assert.ok(await waitFor(() => state.streams.length === 2, 500), 'alarm re-establishes the SSE stream (faster than the 1s backoff)');
  state.streams[1].event('preview_cleared', { siteKey: '*' });
  assert.ok(await waitFor(() => h.log.fetches.filter((f) => f.url.includes('/v1/status')).length >= 3), 'events flow again after reconnect');
});

test('Chrome continues/fulfils paused requests for tabs it has no record of (worker cold start)', async () => {
  const h = loadChrome({
    tabs: [{ id: 7, url: 'https://app.test/' }],
    state: { override: (u) => (u.endsWith('/app.js') ? { hit: true, body: 'console.log("ok")', contentType: 'application/javascript' } : null) },
  });
  await h.settle();

  // Tab 99 was armed by a previous worker incarnation: not in attachedTabs.
  h.pause(99, { requestId: 'cold-1', request: { url: 'https://app.test/app.js' }, responseStatusCode: 200, responseHeaders: [] });
  h.pause(99, { requestId: 'cold-2', request: { url: 'https://app.test/other.png' }, responseStatusCode: 200, responseHeaders: [] });
  assert.ok(await waitFor(() => h.log.cdp.some((c) => c.method === 'Fetch.continueResponse' && c.params.requestId === 'cold-2')));
  const ful = h.fulfilled().find((c) => c.params.requestId === 'cold-1');
  assert.ok(ful && ful.target.tabId === 99, 'override fulfilled without an attachedTabs entry');
});

test('Chrome adopts existing debugger sessions after a service-worker restart', async () => {
  const h = loadChrome({
    tabs: [{ id: 5, url: 'https://mail.test/' }],
    getTargets: async () => [{ type: 'page', tabId: 5, attached: true }, { type: 'page', tabId: 6, attached: false }],
  });
  await h.settle();
  // Tab 5 is not on a mounted origin: the adopted session must be detached, not leaked.
  assert.ok(h.log.cdp.some((c) => c.method === 'Network.enable' && c.target.tabId === 5), 'probed the surviving session');
  assert.ok(h.log.detached.includes(5), 'orphaned session on an unmounted origin is detached');
  assert.equal(h.log.cdp.some((c) => c.method === 'Network.enable' && c.target.tabId === 6), false, 'unattached targets are not probed');
  assert.equal(h.run('attachedTabs.size'), 0);

  // A surviving session on a mounted origin is re-armed in place (no second attach()).
  const live = loadChrome({
    tabs: [{ id: 5, url: 'https://app.test/' }],
    getTargets: async () => [{ type: 'page', tabId: 5, attached: true }],
  });
  await live.settle();
  assert.equal(live.log.attachCalls.length, 0, 'adopted, not re-attached');
  assert.ok(live.log.cdp.some((c) => c.method === 'Fetch.enable' && c.target.tabId === 5), 'patterns refreshed on the adopted tab');
  assert.equal(live.run('attachedTabs.size'), 1);
});

test('Chrome arms tabs with cache/SW bypass and refreshes Fetch patterns when mounted origins change', async () => {
  const state = {};
  sseStream(state);
  const h = loadChrome({ tabs: [{ id: 7, url: 'https://app.test/' }], state });
  await h.settle();
  const cmds = h.log.cdp.filter((c) => c.target.tabId === 7).map((c) => c.method);
  for (const m of ['Network.enable', 'Network.setCacheDisabled', 'Network.setBypassServiceWorker', 'Fetch.enable']) assert.ok(cmds.includes(m), `${m} sent`);
  assert.equal(h.log.cdp.find((c) => c.method === 'Network.setCacheDisabled').params.cacheDisabled, true);
  assert.equal(h.log.cdp.find((c) => c.method === 'Network.setBypassServiceWorker').params.bypass, true);

  const enables = () => h.log.cdp.filter((c) => c.method === 'Fetch.enable');
  const n = enables().length;
  h.state.sites = [{ ...DEFAULT_SITES[0], assetOrigins: ['https://cdn.app.test'] }];
  state.streams[0].event('site_captured', { siteKey: 'app_test' });
  assert.ok(await waitFor(() => enables().length > n), 'Fetch.enable re-issued for an already-attached tab');
  const patterns = enables().at(-1).params.patterns.map((p) => p.urlPattern);
  assert.ok(patterns.some((p) => p.startsWith('https://cdn.app.test')), 'new origin is part of the patterns');
});

test('Chrome fulfils overrides with 200 even when upstream answered 304/404, and declares UTF-8', async () => {
  const h = loadChrome({
    tabs: [{ id: 7, url: 'https://app.test/' }],
    state: { override: () => ({ hit: true, body: 'body{color:red}', contentType: 'text/css' }) },
  });
  await h.settle();
  h.pause(7, { requestId: 'n304', request: { url: 'https://app.test/a.css' }, responseStatusCode: 304, responseHeaders: [{ name: 'Location', value: '/x' }, { name: 'Cache-Control', value: 'max-age=1' }] });
  assert.ok(await waitFor(() => h.fulfilled().length === 1));
  const f = h.fulfilled()[0].params;
  assert.equal(f.responseCode, 200);
  const hdr = (n) => f.responseHeaders.filter((x) => x.name.toLowerCase() === n);
  assert.match(hdr('content-type')[0].value, /^text\/css; charset=utf-8$/i);
  assert.equal(hdr('cache-control').length, 1);
  assert.equal(hdr('cache-control')[0].value, 'no-store');
  assert.equal(hdr('location').length, 0);
});

test('Chrome releases the native messaging port after use and picks up the host token', async () => {
  const ports = [];
  const h = loadChrome({
    storage: { daemonToken: '' },
    state: { requireToken: 'host-token' },
    connectNative: () => {
      const port = {
        disconnected: 0,
        listeners: [],
        onMessage: { addListener: (fn) => port.listeners.push(fn) },
        onDisconnect: { addListener: () => {} },
        postMessage: () => { for (const fn of port.listeners) fn({ ok: true, port: 47821, token: 'host-token' }); },
        disconnect: () => { port.disconnected++; },
      };
      ports.push(port);
      return port;
    },
  });
  await h.settle();
  assert.ok(await waitFor(() => ports.length >= 1));
  assert.ok(await waitFor(() => ports.every((p) => p.disconnected > 0)), 'every native port is disconnected (host process exits)');
  const st = await h.send({ type: 'GET_STATE' });
  assert.equal(st.connected, true);
  assert.equal(h.store.daemonToken, 'host-token', 'host-provided token persisted for worker restarts');
});

test('Chrome surfaces a warning when another extension controls the proxy', async () => {
  const h = loadChrome({ storage: { deliveryMode: 'proxy' }, proxyLevel: 'controlled_by_other_extensions', tabs: [] });
  await h.settle();
  const st = await h.send({ type: 'GET_STATE' });
  assert.match(st.proxyWarning, /another extension/i);

  const ok = loadChrome({ storage: { deliveryMode: 'proxy' }, tabs: [] });
  await ok.settle();
  assert.equal((await ok.send({ type: 'GET_STATE' })).proxyWarning, '');
});

// ---------------------------------------------------------------------------------------------
// MEDIUM 6 / 10: Firefox startup race, reconnect refresh, CSS hot swap, leaks
// ---------------------------------------------------------------------------------------------

test('Firefox filters requests from persisted origins before the first status refresh returns', async () => {
  const h = loadFirefox({
    storage: { sliverbackOrigins: { origins: ['https://app.test'], sites: DEFAULT_SITES } },
    state: { statusDelayMs: 400, override: () => ({ hit: true, body: 'early()', contentType: 'application/javascript' }) },
  });
  const pending = h.listeners.before({ requestId: 'early-1', url: 'https://app.test/app.js', type: 'script' });
  await pending;
  const filter = h.filters.get('early-1');
  assert.ok(filter, 'startup request is filtered although /v1/status has not answered yet');
  filter.ondata({ data: new TextEncoder().encode('orig').buffer });
  await filter.onstop();
  assert.equal(new TextDecoder().decode(filter.written[0]), 'early()');
});

test('Firefox refreshes mounted state whenever the event stream (re)connects', async () => {
  const h = loadFirefox();
  await h.settle();
  const count = () => h.log.fetches.filter((f) => f.url.includes('/v1/status')).length;
  const before = count();
  h.state.sites = [{ siteKey: 'late_site', url: 'https://late.test/', enabled: true, overrideCount: 1 }];
  await h.eventSources.at(-1).emit('connected', { ok: true });
  assert.ok(await waitFor(() => count() > before), 'connected event triggers refreshStatus');
  assert.equal((await h.send({ type: 'GET_STATE' })).sites[0].siteKey, 'late_site');
});

test('Firefox hot-swaps CSS through scripting.executeScript (MV3) and falls back to reload', async () => {
  const swapped = loadFirefox({ tabs: [{ id: 1, url: 'https://app.test/' }], cssSwapped: 1 });
  await swapped.settle();
  await swapped.eventSources.at(-1).emit('push_published', { siteKey: 'app_test', cssOnly: true, changedUrls: ['https://app.test/a.css'] });
  assert.equal(swapped.log.scripting.length, 1);
  assert.equal(swapped.log.scripting[0].target.tabId, 1);
  assert.equal(typeof swapped.log.scripting[0].func, 'function');
  assert.deepEqual(swapped.log.reloads, [], 'no reload when the swap worked');

  const fallback = loadFirefox({ tabs: [{ id: 1, url: 'https://app.test/' }], cssSwapped: 0 });
  await fallback.settle();
  await fallback.eventSources.at(-1).emit('push_published', { siteKey: 'app_test', cssOnly: true, changedUrls: ['https://app.test/a.css'] });
  assert.deepEqual(fallback.log.reloads, [1]);
});

test('Firefox declares UTF-8 on text overrides and persists a trimmed origin snapshot', async () => {
  const h = loadFirefox({ state: {
    sites: [{ siteKey: 'app_test', url: 'https://app.test/', enabled: true, overrideCount: 1, overrideUrls: ['https://app.test/a.js'] }],
    override: () => ({ hit: true, body: 'x()', contentType: 'application/javascript', relaxCsp: true }),
  } });
  await h.settle();
  assert.ok(await waitFor(() => h.log.storageSet.some((v) => v.sliverbackOrigins)));
  const snap = h.log.storageSet.find((v) => v.sliverbackOrigins).sliverbackOrigins;
  assert.deepEqual([...snap.origins], ['https://app.test']);
  assert.equal('overrideUrls' in snap.sites[0], false);

  await h.listeners.before({ requestId: 'js-1', url: 'https://app.test/a.js', type: 'script' });
  const res = await h.listeners.headers({ requestId: 'js-1', responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }, { name: 'Content-Security-Policy', value: "default-src 'none'" }] });
  const hdrs = res.responseHeaders;
  assert.equal(hdrs.find((x) => x.name.toLowerCase() === 'content-type').value, 'application/javascript; charset=utf-8');
  assert.ok(!hdrs.some((x) => x.name.toLowerCase() === 'content-security-policy'));
});

test('Firefox does not leak pendingRequests when a response overflows the buffer cap', async () => {
  const h = loadFirefox({ state: { override: () => ({ hit: false, relaxCsp: true }) } });
  await h.settle();
  await h.listeners.before({ requestId: 'big-1', url: 'https://app.test/big.js', type: 'script' });
  assert.equal(h.run('pendingRequests.size'), 1);
  const filter = h.filters.get('big-1');
  filter.ondata({ data: new Uint8Array(10 * 1024 * 1024 + 1).buffer });
  assert.equal(filter.disconnected, true, 'overflow hands the stream back to the browser');
  assert.equal(h.run('pendingRequests.size'), 0);
});

// ---------------------------------------------------------------------------------------------
// HIGH 5: charset handling when rewriting HTML
// ---------------------------------------------------------------------------------------------

const LATIN1_PAGE = Buffer.from('<!doctype html><html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"></head><body>caf\xe9<script>var a=1;</script></body></html>', 'latin1');
const CYRILLIC_PAGE = Buffer.concat([
  Buffer.from('<!doctype html><html><head><meta charset="windows-1251"></head><body><p>'),
  Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), // "Привет"
  Buffer.from('</p><script>var a=1;</script></body></html>'),
]);
const HTML_OVERRIDE = { hit: false, stripSriUrls: [], inlinePatches: [{ index: 0, body: 'var a=2;' }], relaxCsp: true };

async function firefoxRewrite(bytes, contentType) {
  const h = loadFirefox({ state: { override: (u) => (u === 'https://app.test/' ? HTML_OVERRIDE : null) } });
  await h.settle();
  await h.listeners.before({ requestId: 'doc', url: 'https://app.test/', type: 'main_frame' });
  await h.listeners.headers({ requestId: 'doc', responseHeaders: contentType ? [{ name: 'Content-Type', value: contentType }] : [] });
  const filter = h.filters.get('doc');
  filter.ondata({ data: new Uint8Array(bytes).buffer });
  await filter.onstop();
  assert.equal(filter.closed, true);
  return Buffer.concat(filter.written);
}

test('Firefox decodes non-UTF-8 HTML with its real charset and emits UTF-8 (BOM + rewritten meta)', async () => {
  const out = await firefoxRewrite(LATIN1_PAGE, 'text/html; charset=iso-8859-1');
  assert.deepEqual([...out.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM outranks the stale transport charset');
  const text = out.subarray(3).toString('utf8');
  assert.match(text, /café/);
  assert.match(text, /var a=2;/);
  assert.match(text, /charset=utf-8/i);
  assert.ok(!/iso-8859-1/i.test(text), 'stale meta charset rewritten');

  const cyr = await firefoxRewrite(CYRILLIC_PAGE, 'text/html'); // charset only via <meta>
  assert.match(cyr.subarray(3).toString('utf8'), /<p>Привет<\/p>/);
  assert.match(cyr.subarray(3).toString('utf8'), /<meta charset="utf-8">/);
});

test('Firefox leaves UTF-8 pages BOM-free and passes undeclared non-UTF-8 bytes through untouched', async () => {
  const utf8 = Buffer.from('<!doctype html><html><body>café<script>var a=1;</script></body></html>', 'utf8');
  const out = await firefoxRewrite(utf8, 'text/html; charset=utf-8');
  assert.notDeepEqual([...out.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.match(out.toString('utf8'), /café.*var a=2;/s);

  const undeclared = Buffer.from('<html><body>caf\xe9<script>var a=1;</script></body></html>', 'latin1');
  const passthrough = await firefoxRewrite(undeclared, 'text/html');
  assert.deepEqual([...passthrough], [...undeclared], 'cannot decode safely -> do not corrupt');
});

async function chromeRewrite(bytes, contentType, { base64 = true } = {}) {
  const h = loadChrome({
    tabs: [{ id: 7, url: 'https://app.test/' }],
    state: { override: (u) => (u === 'https://app.test/' ? HTML_OVERRIDE : null) },
    responseBody: () => (base64 ? { body: b64(bytes), base64Encoded: true } : { body: Buffer.from(bytes).toString('utf8'), base64Encoded: false }),
  });
  await h.settle();
  h.pause(7, {
    requestId: 'doc', request: { url: 'https://app.test/' }, responseStatusCode: 200,
    responseHeaders: contentType ? [{ name: 'Content-Type', value: contentType }, { name: 'Content-Length', value: String(bytes.length) }] : [],
  });
  await waitFor(() => h.log.cdp.some((c) => c.method === 'Fetch.fulfillRequest' || c.method === 'Fetch.continueResponse'));
  return h;
}

test('Chrome decodes non-UTF-8 HTML with its real charset, emits UTF-8 and declares it in headers + meta', async () => {
  const h = await chromeRewrite(LATIN1_PAGE, 'text/html; charset=iso-8859-1');
  const f = h.fulfilled()[0].params;
  const body = Buffer.from(f.body, 'base64').toString('utf8');
  assert.match(body, /café/);
  assert.match(body, /var a=2;/);
  assert.match(body, /charset=utf-8/i);
  assert.ok(!/iso-8859-1/i.test(body));
  const ct = f.responseHeaders.find((x) => x.name.toLowerCase() === 'content-type').value;
  assert.match(ct, /^text\/html; charset=utf-8$/i);
  assert.ok(!f.responseHeaders.some((x) => x.name.toLowerCase() === 'content-length'));

  const cyr = await chromeRewrite(CYRILLIC_PAGE, 'text/html');
  const cyrBody = Buffer.from(cyr.fulfilled()[0].params.body, 'base64').toString('utf8');
  assert.match(cyrBody, /<p>Привет<\/p>/);
  assert.match(cyr.fulfilled()[0].params.responseHeaders.find((x) => x.name.toLowerCase() === 'content-type').value, /charset=utf-8/i);
});

test('Chrome keeps UTF-8 pages as-is and continues (does not corrupt) undeclared non-UTF-8 pages', async () => {
  const utf8 = Buffer.from('<!doctype html><html><body>café<script>var a=1;</script></body></html>', 'utf8');
  const ok = await chromeRewrite(utf8, 'text/html; charset=utf-8', { base64: false });
  const f = ok.fulfilled()[0].params;
  assert.match(Buffer.from(f.body, 'base64').toString('utf8'), /café.*var a=2;/s);
  assert.equal(f.responseHeaders.find((x) => x.name.toLowerCase() === 'content-type').value, 'text/html; charset=utf-8');

  const undeclared = Buffer.from('<html><body>caf\xe9<script>var a=1;</script></body></html>', 'latin1');
  const bad = await chromeRewrite(undeclared, 'text/html');
  assert.equal(bad.fulfilled().length, 0);
  assert.ok(bad.log.cdp.some((c) => c.method === 'Fetch.continueResponse'), 'passed through untouched');
});

// ---------------------------------------------------------------------------------------------
// Cross-cutting contract: inline script splicing (ordinal predicate + originalBody)
// ---------------------------------------------------------------------------------------------

const SPLICE_HTML = [
  '<html><head>',
  '<script src="/ext.js"></script>',
  '<script type="application/ld+json">{"a":1}</script>',
  '<script nonce="n1">A</script>',
  '<script type="text/babel">B</script>',
  '<!-- <script>COMMENTED</script> -->',
  '<script type="module">C</script>',
  '<script>   </script>',
  '<script type="TEXT/JavaScript; charset=utf-8" data-x="a>b">D</script>',
  '<script type="importmap">{"imports":{}}</script>',
  '<script type="application/x-javascript">E</script>',
  '</head></html>',
].join('\n');

for (const target of ['chrome', 'firefox']) {
  test(`${target}: spliceInlineScripts counts only inline JavaScript scripts with non-blank bodies`, async () => {
    const h = target === 'chrome' ? loadChrome() : loadFirefox();
    const splice = h.run('SliverbackExtCore.spliceInlineScripts');
    // Ordinals: A=0, C=1, D=2, E=3 (src, JSON, babel, comment, blank, importmap are not counted).
    const out = splice(SPLICE_HTML, [
      { index: 0, body: 'A2' }, { index: 1, body: 'C2' }, { index: 2, body: 'D2' }, { index: 3, body: 'E2' },
    ]);
    assert.ok(out.includes('<script nonce="n1">A2</script>'), 'attributes (nonce) preserved');
    assert.ok(out.includes('<script type="module">C2</script>'));
    assert.ok(out.includes('data-x="a>b">D2</script>'), 'quoted > in attributes does not break parsing');
    assert.ok(out.includes('<script type="application/x-javascript">E2</script>'));
    assert.ok(out.includes('>B</script>') && out.includes('COMMENTED') && out.includes('{"a":1}') && out.includes('{"imports":{}}'));
    assert.ok(out.includes('<script>   </script>'));
  });

  test(`${target}: spliceInlineScripts prefers originalBody over index, falls back to index, escapes </script`, async () => {
    const h = target === 'chrome' ? loadChrome() : loadFirefox();
    const splice = h.run('SliverbackExtCore.spliceInlineScripts');
    // index 0 would hit A, but originalBody pins the patch to C.
    let out = splice(SPLICE_HTML, [{ index: 0, originalBody: 'C', body: 'C3' }]);
    assert.ok(out.includes('<script type="module">C3</script>'));
    assert.ok(out.includes('<script nonce="n1">A</script>'), 'A untouched');

    // originalBody not found -> ordinal fallback.
    out = splice(SPLICE_HTML, [{ index: 0, originalBody: 'gone', body: 'A4' }]);
    assert.ok(out.includes('<script nonce="n1">A4</script>'));

    // Two patches for different slots never collide on the same script.
    out = splice(SPLICE_HTML, [{ index: 0, originalBody: 'A', body: 'A5' }, { index: 0, body: 'C5' }]);
    assert.ok(out.includes('>A5</script>'));
    assert.ok(!out.includes('C5') && out.includes('<script type="module">C</script>'), 'a claimed slot is never patched twice');

    out = splice('<script>x</script>', [{ index: 0, body: 'document.write("</script><b>")' }]);
    assert.equal(out, '<script>document.write("<\\/script><b>")</script>');

    assert.equal(splice('<script>x</script>', [{ index: 5, body: 'nope' }]), '<script>x</script>');
    assert.equal(splice('<script>x</script>', []), '<script>x</script>');
  });
}

// ---------------------------------------------------------------------------------------------
// Manifests, build, native host installer
// ---------------------------------------------------------------------------------------------

test('manifests carry the permissions/min-version the code relies on and versions agree', () => {
  const chromeManifest = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'chrome', 'manifest.json'), 'utf8'));
  const ffManifest = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'firefox', 'manifest.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, '..', 'package.json'), 'utf8'));
  assert.ok(chromeManifest.permissions.includes('alarms'), 'chrome: keep-alive alarm');
  assert.ok(ffManifest.permissions.includes('scripting'), 'firefox: CSS hot swap via scripting.executeScript');
  assert.ok(ffManifest.permissions.includes('alarms'), 'firefox: SSE watchdog');
  assert.ok(parseFloat(ffManifest.browser_specific_settings.gecko.strict_min_version) >= 127, 'MV3 host permissions are granted at install from Firefox 127');
  assert.equal(chromeManifest.version, ffManifest.version);
  assert.equal(chromeManifest.version, pkg.version.replace(/[-+].*$/, ''), 'manifests carry the numeric core of the package version (prereleases ride in version_name)');
});

test('build does not rewrite committed icons', () => {
  const iconPath = path.join(EXT_ROOT, 'chrome', 'icons', '16.png');
  const before = fs.statSync(iconPath).mtimeMs;
  execFileSync(process.execPath, [path.join(EXT_ROOT, 'build.mjs')], { encoding: 'utf8' });
  assert.equal(fs.statSync(iconPath).mtimeMs, before);
});

const hasPython = (() => {
  try { execFileSync('python3', ['--version'], { stdio: 'pipe' }); return process.platform !== 'win32'; } catch { return false; }
})();

test('native host installer validates extension IDs, accepts several and bakes an absolute node path', { skip: !hasPython }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-nmh-'));
  try {
    const script = path.join(EXT_ROOT, 'chrome', 'native-host', 'install_native_host.py');
    const env = { ...process.env, HOME: path.join(tmp, 'home'), SLIVERBACK_HOME: path.join(tmp, 'sb') };
    const outDir = path.join(tmp, 'out');
    const idA = 'abcdefghijklmnopabcdefghijklmnop';
    const idB = 'ponmlkjihgfedcbaponmlkjihgfedcba';
    execFileSync('python3', ['-I', script, idA, idB, '--manifest-dir', outDir, '--node', process.execPath], { env, stdio: 'pipe' });
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'dev.sliverback.host.json'), 'utf8'));
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${idA}/`, `chrome-extension://${idB}/`]);
    assert.ok(path.isAbsolute(manifest.path));
    const wrapper = fs.readFileSync(manifest.path, 'utf8');
    assert.ok(wrapper.includes(process.execPath), 'wrapper bakes the absolute node path (GUI browsers lack nvm PATH)');
    assert.match(wrapper, /host\.py/);
    assert.ok(fs.statSync(manifest.path).mode & 0o111, 'wrapper is executable');

    for (const bad of ['short', 'A'.repeat(32), 'q'.repeat(32), `${idA}x`]) {
      const res = spawnSync('python3', ['-I', script, bad, '--manifest-dir', outDir, '--node', process.execPath], { env, encoding: 'utf8' });
      assert.notEqual(res.status, 0, `${bad} must be rejected`);
      assert.match(res.stderr, /invalid Chrome extension ID/);
    }

    // Auto-detection installs only for browsers that have a profile dir (per-OS roots, as in the installer).
    const roots = process.platform === 'darwin'
      ? { chromium: ['Library', 'Application Support', 'Chromium'], brave: ['Library', 'Application Support', 'BraveSoftware', 'Brave-Browser'], chrome: ['Library', 'Application Support', 'Google', 'Chrome'] }
      : { chromium: ['.config', 'chromium'], brave: ['.config', 'BraveSoftware', 'Brave-Browser'], chrome: ['.config', 'google-chrome'] };
    const home = path.join(tmp, 'home');
    fs.mkdirSync(path.join(home, ...roots.chromium), { recursive: true });
    fs.mkdirSync(path.join(home, ...roots.brave), { recursive: true });
    execFileSync('python3', ['-I', script, idA, '--node', process.execPath], { env, stdio: 'pipe' });
    assert.ok(fs.existsSync(path.join(home, ...roots.chromium, 'NativeMessagingHosts', 'dev.sliverback.host.json')));
    assert.ok(fs.existsSync(path.join(home, ...roots.brave, 'NativeMessagingHosts', 'dev.sliverback.host.json')));
    assert.ok(!fs.existsSync(path.join(home, ...roots.chrome)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Adblock-style toolbar icon badges reflect overrides, drift, errors, pause & kill switch', () => {
  const coreSrc = fs.readFileSync(path.join(EXT_ROOT, 'shared', 'sliverback_ext_core.js'), 'utf8');
  const ctx = { URL, TextEncoder, TextDecoder, AbortController, AbortSignal, Uint8Array, setTimeout, clearTimeout, console };
  ctx.globalThis = ctx;
  vm.runInNewContext(coreSrc, ctx);
  const { computeActionBadge } = ctx.SliverbackExtCore;

  const baseSite = { siteKey: 'app_test', url: 'https://app.test/', origin: 'https://app.test', enabled: true, overrideCount: 3, errorCount: 0, drift: null };
  assert.equal(computeActionBadge([baseSite], 'https://other.test/').text, '');
  assert.deepEqual({ ...computeActionBadge([baseSite], 'https://app.test/dash') }, {
    text: '3',
    color: '#059669',
    title: 'Sliverback: 3 live override(s) on app_test',
  });
  assert.equal(computeActionBadge([{ ...baseSite, drift: { detected: true } }], 'https://app.test/').text, '!');
  assert.equal(computeActionBadge([{ ...baseSite, drift: { detected: true } }], 'https://app.test/').color, '#d97706');
  assert.equal(computeActionBadge([{ ...baseSite, errorCount: 2 }], 'https://app.test/').text, '2');
  assert.equal(computeActionBadge([{ ...baseSite, errorCount: 2 }], 'https://app.test/').color, '#dc2626');
  assert.equal(computeActionBadge([{ ...baseSite, enabled: false }], 'https://app.test/').text, '||');
  assert.equal(computeActionBadge([baseSite], 'https://app.test/', { killSwitch: true }).text, 'OFF');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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


// Like Gecko's StreamFilter: write(), close() and disconnect() throw until `onstart` has fired,
// which Gecko always does before the first `ondata`.
function geckoFilter() {
  return {
    written: [], closed: false, disconnected: false, status: 'uninitialized',
    check() { if (this.status !== 'transferringdata') throw new Error('Invalid StreamFilter state: ' + this.status); },
    start() { if (this.status === 'uninitialized') { this.status = 'transferringdata'; this.onstart?.(); } },
    write(b) { this.check(); this.written.push(new Uint8Array(b)); },
    close() { this.check(); this.closed = true; this.status = 'closed'; },
    disconnect() { this.check(); this.disconnected = true; this.status = 'disconnected'; },
  };
}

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
        const f = geckoFilter();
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
  filter.start();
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
    runtime: {
      onMessage: { addListener: (fn) => { listeners.message = fn; } },
      connectNative: opts.connectNative ? (name) => opts.connectNative(name, log) : undefined,
    },
    webRequest: {
      onBeforeRequest: { addListener: (fn) => { listeners.before = fn; } },
      onHeadersReceived: { addListener: (fn) => { listeners.headers = fn; } },
      filterResponseData: (id) => {
        const f = geckoFilter();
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
  filter.start();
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

test('Firefox hands a response over the catastrophe buffer cap back visibly and does not leak pendingRequests', async () => {
  const h = loadFirefox({ state: { override: () => ({ hit: false, relaxCsp: true }) } });
  await h.settle();
  await h.listeners.before({ requestId: 'big-1', url: 'https://app.test/big.js', type: 'script' });
  assert.equal(h.run('pendingRequests.size'), 1);
  const filter = h.filters.get('big-1');
  const cap = h.run('SliverbackExtCore.MAX_REWRITE_BUFFER_BYTES');
  assert.ok(cap >= 64 * 1024 * 1024, 'the cap is a catastrophe line, not a page-size limit');
  filter.start();
  filter.ondata({ data: new Uint8Array(cap + 1).buffer });
  assert.equal(filter.disconnected, true, 'overflow hands the stream back to the browser');
  assert.equal(h.run('pendingRequests.size'), 0);
  const { delivery } = await h.send({ type: 'GET_STATE' });
  assert.equal(delivery.degraded, 1, 'the unmodified pass-through is reported, not silent');
  assert.equal(delivery.lastDegraded.reason, 'buffer_cap');
  assert.equal(delivery.lastDegraded.url, 'https://app.test/big.js');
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
  filter.start();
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

    // An ordinal fallback never takes the script another patch matches exactly, whatever the order.
    out = splice('<script>B</script><script>new</script>', [{ index: 0, originalBody: 'gone', body: 'A6' }, { index: 1, originalBody: 'B', body: 'B6' }]);
    assert.equal(out, '<script>B6</script><script>new</script>');

    // `exactOnly` (another page than the captured one): no ordinal fallback.
    assert.equal(splice('<script>x</script>', [{ index: 0, originalBody: 'gone', exactOnly: true, body: 'nope' }]), '<script>x</script>');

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
  assert.ok(parseFloat(ffManifest.browser_specific_settings.gecko.strict_min_version) >= 140, 'AMO data_collection_permissions requires Firefox 140+');
  assert.deepEqual(
    ffManifest.browser_specific_settings.gecko.data_collection_permissions,
    { required: ['none'] },
    'firefox: AMO requires explicit data_collection_permissions declaration',
  );
  assert.ok(chromeManifest.description.length <= 132, 'CWS enforces <= 132 chars on manifest description');
  assert.ok(chromeManifest.name.length <= 75, 'CWS enforces <= 75 chars on manifest name');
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

// The native host is shared with embedding apps: everything app-specific is a parameter of the installer.
const NATIVE_HOST_DIR = path.join(EXT_ROOT, 'chrome', 'native-host');
const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const pythonBin = hasPython ? execFileSync('python3', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).trim() : '';

function installNativeHost(tmp, args, env = {}) {
  const outDir = path.join(tmp, 'out');
  const res = spawnSync(pythonBin, ['-I', path.join(NATIVE_HOST_DIR, 'install_native_host.py'), ...args, '--manifest-dir', outDir],
    { env: { ...process.env, HOME: path.join(tmp, 'home'), SLIVERBACK_HOME: path.join(tmp, 'default-home'), ...env }, encoding: 'utf8' });
  return { ...res, outDir };
}

// Speaks Chrome's framing to a running host: 4-byte little-endian length + JSON, both directions.
function nativeHostSession(command, env) {
  const child = spawn(command, [], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffered = Buffer.alloc(0);
  let stderr = '';
  const waiting = [];
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const drain = () => {
    while (waiting.length && buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
      const size = buffered.readUInt32LE(0);
      waiting.shift()(JSON.parse(buffered.subarray(4, 4 + size).toString('utf8')));
      buffered = buffered.subarray(4 + size);
    }
  };
  child.stdout.on('data', (chunk) => { buffered = Buffer.concat([buffered, chunk]); drain(); });
  return {
    child,
    exited,
    stderr: () => stderr,
    ask(message) {
      const data = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(data.length);
      const reply = new Promise((resolve, reject) => {
        waiting.push(resolve);
        setTimeout(() => reject(new Error(`no reply to ${message.operation}: ${stderr}`)), 30000).unref();
      });
      child.stdin.write(Buffer.concat([header, data]));
      return reply;
    },
    async close() {
      child.stdin.end();
      return exited;
    },
  };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
async function daemonStatus(home) {
  const { port } = readJson(path.join(home, 'daemon.json'));
  const token = fs.readFileSync(path.join(home, 'daemon.token'), 'utf8').trim();
  const res = await fetch(`http://127.0.0.1:${port}/v1/status?readiness=1`, { headers: { 'X-Sliverback-Token': token } });
  return res.status;
}

test('native host installer takes host name, description, store, daemon, port and launchers as parameters', { skip: !hasPython }, () => {
  // realpath: on macOS the temp dir is under /var -> /private/var, and the installer resolves paths.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-nmh-')));
  try {
    const store = path.join(tmp, 'store');
    const daemon = path.join(tmp, 'app-daemon'); // not a .mjs: executed directly, so no node is needed
    fs.writeFileSync(daemon, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const args = [EXT_ID, '--host-name', 'com.example.app', '--description', 'Example app companion', '--home', store,
      '--daemon', daemon, '--port', '0', '--own-daemon', '--launcher', 'app=app-cli --cli', '--launcher', 'mcp="/opt/my app/cli" --mcp'];
    // PATH without node: a binary daemon must not require one.
    const res = installNativeHost(tmp, args, { PATH: path.join(tmp, 'empty'), NODE_BIN: '' });
    assert.equal(res.status, 0, res.stderr);
    const manifest = readJson(path.join(res.outDir, 'com.example.app.json'));
    assert.equal(manifest.name, 'com.example.app');
    assert.equal(manifest.description, 'Example app companion');
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${EXT_ID}/`]);
    assert.equal(manifest.path, path.join(store, 'native-host', 'com.example.app.sh'));
    const wrapper = fs.readFileSync(manifest.path, 'utf8');
    assert.match(wrapper, /SLIVERBACK_HOME=.*store/);
    assert.doesNotMatch(wrapper, /NODE_BIN/);
    const config = readJson(path.join(store, 'native-host', 'com.example.app.config.json'));
    assert.deepEqual(config, { daemon, port: 0, ownDaemon: true, launchers: { app: ['app-cli', '--cli'], mcp: ['/opt/my app/cli', '--mcp'] } });
    assert.ok(wrapper.includes(path.join(store, 'native-host', 'com.example.app.config.json')));
    assert.ok(!fs.existsSync(path.join(tmp, 'default-home', 'native-host')), '--home moves the launcher out of the default store');

    // A script daemon runs under node, so node is still baked in (and required) for it.
    const script = path.join(tmp, 'app-daemon.mjs');
    fs.writeFileSync(script, '');
    const withScript = installNativeHost(tmp, [EXT_ID, '--daemon', script, '--node', process.execPath]);
    assert.equal(withScript.status, 0, withScript.stderr);
    assert.ok(fs.readFileSync(readJson(path.join(withScript.outDir, 'dev.sliverback.host.json')).path, 'utf8').includes(process.execPath));
    const noNode = installNativeHost(tmp, [EXT_ID, '--daemon', script], { PATH: path.join(tmp, 'empty'), NODE_BIN: '' });
    assert.notEqual(noNode.status, 0);
    assert.match(noNode.stderr, /Could not find `node`/);

    // Defaults stay as before: no config file, no extra variables.
    const plain = installNativeHost(tmp, [EXT_ID, '--node', process.execPath], { SLIVERBACK_HOME: '' });
    assert.equal(plain.status, 0, plain.stderr);
    assert.doesNotMatch(fs.readFileSync(readJson(path.join(plain.outDir, 'dev.sliverback.host.json')).path, 'utf8'), /SLIVERBACK_HOST_CONFIG/);

    for (const [bad, message] of [
      [['--host-name', 'Bad Name'], /invalid native messaging host name/],
      [['--host-name', '..'], /invalid native messaging host name/],
      [['--launcher', '../evil=cmd'], /invalid launcher/],
      [['--launcher', 'noCommand'], /invalid launcher/],
      [['--launcher', 'name='], /invalid launcher/],
      [['--daemon', path.join(tmp, 'missing')], /--daemon is not a file/],
      [['--port', '70000'], /--port must be between/],
    ]) {
      const res = installNativeHost(tmp, [EXT_ID, '--node', process.execPath, ...bad]);
      assert.notEqual(res.status, 0, `${bad.join(' ')} must be rejected`);
      assert.match(res.stderr, message);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('native host answers framed requests and ends on unbounded or truncated frames', { skip: !hasPython }, async () => {
  const host = path.join(NATIVE_HOST_DIR, 'host.py');
  const env = { ...process.env, SLIVERBACK_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'sb-nmh-home-')) };
  const run = (input) => spawnSync(pythonBin, ['-I', host], { input, env, timeout: 30000 });
  const frame = (payload) => { const data = Buffer.from(payload); const header = Buffer.alloc(4); header.writeUInt32LE(data.length); return Buffer.concat([header, data]); };
  const decode = (out) => { assert.equal(out.readUInt32LE(0), out.length - 4); return JSON.parse(out.subarray(4)); };
  try {
    const unknown = run(frame(JSON.stringify({ operation: 'read-file', path: '/etc/passwd' })));
    assert.equal(unknown.status, 0);
    assert.deepEqual(decode(unknown.stdout), { ok: false, error: 'unsupported_operation' });
    // One reply per frame, and a malformed frame body is an error reply, not a crash.
    const two = run(Buffer.concat([frame('not json'), frame(JSON.stringify({ operation: 'nope' }))]));
    assert.equal(two.status, 0);
    const first = two.stdout.readUInt32LE(0);
    assert.equal(decode(two.stdout.subarray(0, 4 + first)).ok, false);
    assert.deepEqual(decode(two.stdout.subarray(4 + first)), { ok: false, error: 'unsupported_operation' });

    const oversized = Buffer.alloc(4);
    oversized.writeUInt32LE(64 * 1024 * 1024 + 1);
    const tooBig = run(oversized);
    assert.notEqual(tooBig.status, 0);
    assert.deepEqual(decode(tooBig.stdout), { ok: false, error: 'frame_too_large', size: 64 * 1024 * 1024 + 1, limit: 64 * 1024 * 1024 }, 'a garbage length header gets a reply saying why');
    assert.match(String(tooBig.stderr), /exceeds limit/);
    for (const truncated of [Buffer.from([1, 0]), Buffer.concat([Buffer.from([10, 0, 0, 0]), Buffer.from('{}')])]) {
      const res = run(truncated);
      assert.notEqual(res.status, 0);
      assert.equal(res.stdout.length, 0);
      assert.match(String(res.stderr), /Truncated native/);
    }
  } finally {
    fs.rmSync(env.SLIVERBACK_HOME, { recursive: true, force: true });
  }
});

test('native host starts the daemon, writes launchers on request and leaves a shared daemon running', { skip: !hasPython }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-nmh-'));
  let pid = 0;
  try {
    const store = path.join(tmp, 'store');
    const probe = `probe="${process.execPath}" -p process.env.SLIVERBACK_DAEMON_URL`;
    const res = installNativeHost(tmp, [EXT_ID, '--node', process.execPath, '--home', store, '--port', '0', '--launcher', probe]);
    assert.equal(res.status, 0, res.stderr);
    const host = nativeHostSession(readJson(path.join(res.outDir, 'dev.sliverback.host.json')).path, {});
    try {
      const connection = await host.ask({ operation: 'connect' });
      assert.equal(connection.ok, true, JSON.stringify(connection));
      assert.equal(connection.home, store);
      assert.ok(connection.port > 0 && /^[a-f0-9]{64}$/.test(connection.token));
      assert.equal(await daemonStatus(store), 200);
      pid = readJson(path.join(store, 'daemon.json')).pid;

      // The same host (or another one) finds the running daemon instead of starting a second one.
      assert.deepEqual(await host.ask({ operation: 'connect' }), connection);

      const preview = await host.ask({ operation: 'developer-tools' });
      assert.equal(preview.ok, true);
      assert.equal(preview.directory, path.join(store, 'bin'));
      assert.deepEqual(preview.launchers.map((entry) => path.basename(entry.file)), ['probe']);
      assert.ok(!fs.existsSync(path.join(store, 'bin')), 'a preview writes nothing');
      const written = await host.ask({ operation: 'developer-tools', confirm: true });
      assert.deepEqual(written.launchers, preview.launchers);
      const launcher = path.join(store, 'bin', 'probe');
      assert.ok(fs.statSync(launcher).mode & 0o100, 'launcher is executable');
      assert.equal(execFileSync(launcher, { encoding: 'utf8' }).trim(), `http://127.0.0.1:${connection.port}`);
    } finally {
      await host.close();
    }
    assert.ok(alive(pid), 'a daemon the host did not own keeps running after the browser disconnects');
    assert.equal(await daemonStatus(store), 200);
  } finally {
    if (pid) try { process.kill(pid, 'SIGTERM'); } catch {}
    await waitFor(() => !alive(pid), 5000);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('native host restarts an owned daemon on the port clients already hold and stops it with the browser', { skip: !hasPython }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-nmh-'));
  const pids = [];
  try {
    const store = path.join(tmp, 'store');
    const res = installNativeHost(tmp, [EXT_ID, '--node', process.execPath, '--home', store, '--port', '0', '--own-daemon']);
    assert.equal(res.status, 0, res.stderr);
    const host = nativeHostSession(readJson(path.join(res.outDir, 'dev.sliverback.host.json')).path, {});
    let current;
    try {
      const connection = await host.ask({ operation: 'connect' });
      assert.equal(connection.ok, true, JSON.stringify(connection));
      current = readJson(path.join(store, 'daemon.json')).pid;
      pids.push(current);
      // A graceful stop removes daemon.json, so the port must be remembered by the host, not read back from disk.
      process.kill(current, 'SIGTERM');
      assert.ok(await waitFor(() => {
        try { return readJson(path.join(store, 'daemon.json')).pid !== current; } catch { return false; }
      }, 20000), `daemon was not restarted: ${host.stderr()}`);
      const restarted = readJson(path.join(store, 'daemon.json'));
      pids.push(restarted.pid);
      assert.equal(restarted.port, connection.port, 'restart keeps the port the extension holds');
      assert.equal(await daemonStatus(store), 200);
      assert.equal(fs.readFileSync(path.join(store, 'daemon.token'), 'utf8').trim(), connection.token);
      current = restarted.pid;
    } finally {
      await host.close();
    }
    assert.ok(await waitFor(() => !alive(current), 10000), 'an owned daemon stops when the browser disconnects');
  } finally {
    for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch {}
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

test('SRI is stripped for every spelling of an overridden URL and kept for look-alikes', () => {
  const rewrite = loadChrome().run('SliverbackExtCore.rewriteHtmlForOverrides');
  const stripped = (ref, url) => !rewrite(`<script src="${ref}" integrity="sha384-x"></script>`, [url]).includes('integrity');
  const url = 'https://a.test/x/app.js?v=1';
  for (const ref of [url, 'https://a.test/x/app.js?v=2', '//a.test/x/app.js', '/x/app.js', './app.js', '../x/app.js', 'app.js?v=3', 'app.js?v=1&amp;b=2']) {
    assert.equal(stripped(ref, url), true, ref);
  }
  assert.equal(stripped('app.99ee88ff.js', 'https://a.test/x/app.1a2b3c4d.js'), true, 'renamed by a redeploy');
  for (const ref of ['p.js', 'https://other.test/x/app.js', '/y/app.js', '/app.js', 'https://a.test/']) {
    assert.equal(stripped(ref, url), false, ref);
  }
});

test('Firefox releases the native messaging port after use and auto-pairs daemon token', async () => {
  const ports = [];
  const connectNative = (name) => {
    const msgListeners = [];
    const discListeners = [];
    const port = {
      name,
      disconnected: false,
      onMessage: { addListener: (fn) => msgListeners.push(fn) },
      onDisconnect: { addListener: (fn) => discListeners.push(fn) },
      postMessage: (msg) => {
        if (msg?.operation === 'connect') {
          setTimeout(() => msgListeners.forEach((fn) => fn({ ok: true, port: 47899, token: 'ff-native-tok' })), 5);
        }
      },
      disconnect: () => { port.disconnected = true; },
    };
    ports.push(port);
    return port;
  };
  const h = loadFirefox({
    storage: { daemonToken: '' },
    state: { requireToken: 'ff-native-tok' },
    connectNative,
  });
  assert.ok(await waitFor(() => h.store.daemonToken === 'ff-native-tok', 2000), 'Firefox auto-paired via native host');
  assert.equal(h.store.daemonBase, 'http://127.0.0.1:47899');
  assert.equal(ports.length, 1);
  assert.equal(ports[0].name, 'dev.sliverback.host');
  assert.equal(ports[0].disconnected, true, 'native port disconnected cleanly after connect reply');
  const st = await h.send({ type: 'GET_STATE' });
  assert.equal(st.connected, true);
  assert.equal(st.tokenState, 'ok');
});

test('sliverback_page_errors.js captures early runtime errors & rejections and skips incognito tabs', () => {
  const src = fs.readFileSync(path.join(EXT_ROOT, 'shared', 'sliverback_page_errors.js'), 'utf8');
  const runCollector = (incognito) => {
    const handlers = {};
    const ctx = {
      browser: { extension: { inIncognitoContext: incognito } },
      addEventListener: (name, fn) => { (handlers[name] ||= []).push(fn); },
    };
    ctx.globalThis = ctx;
    vm.runInNewContext(src, ctx);
    return { ctx, handlers };
  };

  const normal = runCollector(false);
  assert.ok(Array.isArray(normal.ctx.__sliverbackPageErrors));
  normal.handlers.error.forEach((fn) => fn({ message: 'ReferenceError: boom', filename: 'https://app.test/app.js', lineno: 12, colno: 4 }));
  normal.handlers.unhandledrejection.forEach((fn) => fn({ reason: new Error('network failed') }));
  assert.deepEqual([...normal.ctx.__sliverbackPageErrors], [
    'ReferenceError: boom (https://app.test/app.js:12:4)',
    'Unhandled promise rejection: network failed',
  ]);

  const priv = runCollector(true);
  assert.equal(priv.ctx.__sliverbackPageErrors, undefined, 'private/incognito tab does not collect page errors');
  assert.equal(priv.handlers.error, undefined);
});

test('sliverback_ext_agents.js crops element screenshots via Firefox captureTab rect and Chrome OffscreenCanvas', async () => {
  const src = fs.readFileSync(path.join(EXT_ROOT, 'shared', 'sliverback_ext_agents.js'), 'utf8');

  // 1. Firefox path: passes padded rect directly to browser.tabs.captureTab
  const ffCalls = [];
  const ffCtx = {
    URL,
    browser: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      tabs: {
        get: async (id) => ({ id, windowId: 1, url: 'https://app.test/' }),
        captureTab: async (tabId, opts) => { ffCalls.push({ tabId, opts }); return 'data:image/png;base64,ZmY='; },
      },
      scripting: { executeScript: async () => [{ result: { errors: [], networkErrors: [] } }] },
    },
  };
  ffCtx.globalThis = ffCtx;
  vm.runInNewContext(src, ffCtx);
  const posted = [];
  const ffAgents = ffCtx.SliverbackExtAgents.createExtensionAgents({
    browser: ffCtx.browser,
    readDaemonJson: async (r) => r.json(),
    daemonFetch: async (url, init) => {
      posted.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true }));
    },
  });
  await ffAgents.sendToAgent({
    tabId: 5,
    text: 'Fix this card',
    element: { selector: '.card', page: { x: 100, y: 200, width: 300, height: 120 }, box: { x: 100, y: 50, width: 300, height: 120 }, dpr: 2 },
  });
  assert.equal(ffCalls.length, 1);
  assert.deepEqual({ ...ffCalls[0].opts.rect }, { x: 68, y: 168, width: 364, height: 184 });
  assert.equal(posted[0].body.screenshot, 'data:image/png;base64,ZmY=');

  // 2. Chrome path: falls back to captureVisibleTab + OffscreenCanvas DPR-scaled crop around viewBox
  const drawCalls = [];
  class FakeOffscreenCanvas {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() {
      return { drawImage: (...args) => drawCalls.push(args) };
    }
    async convertToBlob() {
      return new Blob([Uint8Array.from([137, 80, 78, 71])], { type: 'image/png' });
    }
  }
  const chCtx = {
    URL,
    Blob,
    Uint8Array,
    btoa,
    fetch: async () => ({ blob: async () => new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/png' }) }),
    createImageBitmap: async () => ({ width: 2000, height: 1200, close() {} }),
    OffscreenCanvas: FakeOffscreenCanvas,
    browser: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      tabs: {
        get: async (id) => ({ id, windowId: 1, active: true, url: 'https://app.test/' }),
        captureVisibleTab: async () => 'data:image/png;base64,ZnVsbA==',
      },
      scripting: { executeScript: async () => [{ result: { errors: [], networkErrors: [] } }] },
    },
  };
  chCtx.globalThis = chCtx;
  vm.runInNewContext(src, chCtx);
  const chPosted = [];
  const chAgents = chCtx.SliverbackExtAgents.createExtensionAgents({
    browser: chCtx.browser,
    readDaemonJson: async (r) => r.json(),
    daemonFetch: async (url, init) => {
      chPosted.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true }));
    },
  });
  await chAgents.sendToAgent({
    tabId: 6,
    text: 'Fix header',
    element: { selector: 'header', box: { x: 100, y: 50, width: 300, height: 80 }, dpr: 2 },
  });
  assert.equal(drawCalls.length, 1, 'OffscreenCanvas cropped viewport screenshot');
  assert.deepEqual([...drawCalls[0].slice(1)], [136, 36, 728, 288, 0, 0, 728, 288]);
  assert.equal(chPosted[0].body.screenshot, 'data:image/png;base64,iVBORw==');
});

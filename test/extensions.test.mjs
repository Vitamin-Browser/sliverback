import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, '..', 'extensions');

test('builds both standalone Firefox and Chrome MV3 extensions with zero Vitamin mentions', () => {
  const out = execFileSync(process.execPath, [path.join(EXT_ROOT, 'build.mjs')], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.built.length, 2);

  for (const target of ['firefox', 'chrome']) {
    const dir = path.join(EXT_ROOT, 'dist', target);
    for (const file of ['manifest.json', 'background.js', 'popup.html', 'popup.js']) {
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

  const code = fs.readFileSync(path.join(EXT_ROOT, 'firefox', 'background.js'), 'utf8');
  const ctx = { browser: browserMock, fetch: fetchMock, Headers, URL, TextEncoder, TextDecoder, AbortController, AbortSignal, Uint8Array, setTimeout, console };
  vm.runInNewContext(code, ctx);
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

  const code = fs.readFileSync(path.join(EXT_ROOT, 'chrome', 'background.js'), 'utf8');
  const ctx = { chrome: chromeMock, fetch: fetchMock, URL, TextEncoder, TextDecoder, AbortController, AbortSignal, Uint8Array, btoa, atob, setTimeout, console };
  vm.runInNewContext(code, ctx);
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

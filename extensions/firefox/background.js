/**
 * Sliverback Standalone Firefox WebExtension Background Controller.
 *
 * Uses Firefox's native `browser.webRequest.filterResponseData` API to synchronously rewrite
 * live HTML, JS, CSS, and XHR responses directly from the local `sliverback` daemon:
 *   - Zero proxy, zero TLS cert, zero debugger banner, full DevTools compatibility.
 *   - Strictly scoped CSP relaxation & HTML SRI stripping ONLY on mounted origins.
 *   - Bearer token authentication (`X-Sliverback-Token`) + SSE live-reload on `git push`.
 */

// Shared, browser-agnostic logic: extensions/shared/sliverback_ext_core.js, loaded before this
// file via manifest `background.scripts` (extensions/build.mjs copies it next to this file).
const {
  DEFAULT_DAEMON, STATUS_PATH, RELOAD_EVENTS, REFRESH_EVENTS,
  normalizeDaemonBase, daemonRequest, healthFromError, readStatusResponse, tokenStateOf: coreTokenStateOf,
  readDaemonJson, enabledOriginsOf, originsForSiteKey, snapshotSites, createStreamFilterRewriter,
  hotSwapCssLinks, computeActionBadge,
} = SliverbackExtCore;

const LOOKUP_TIMEOUT_MS = 3000;
const API_TIMEOUT_MS = 30000;
const NATIVE_HOST = 'dev.sliverback.host';
const NATIVE_HOST_TIMEOUT_MS = 12000;
const NATIVE_HOST_RETRY_MS = 30000;
const ORIGINS_KEY = 'sliverbackOrigins';
const KEEPALIVE_ALARM = 'sliverback-keepalive';
const SSE_BACKOFF_MIN_MS = 1000;
const SSE_BACKOFF_MAX_MS = 30000;

let daemonBase = DEFAULT_DAEMON;
let daemonToken = '';
let killSwitch = false;
let mountedSites = [];
let enabledOrigins = new Set();
// { ok, reachable, tokenRejected, status, error } from the last token-checked health probe.
let lastHealth = { ok: false, reachable: false, tokenRejected: false, status: 0, error: 'not_checked' };
let lastNativeAttempt = 0;
let sseSource = null;
let sseRetryTimer = null;
let sseBackoffMs = SSE_BACKOFF_MIN_MS;

async function tryNativeHostConnect({ force = false } = {}) {
  if (!browser.runtime?.connectNative) return false;
  const now = Date.now();
  if (!force && lastNativeAttempt && now - lastNativeAttempt < NATIVE_HOST_RETRY_MS) return false;
  lastNativeAttempt = now;
  return new Promise((resolve) => {
    let port = null;
    let done = false;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { port?.disconnect(); } catch {}
      resolve(ok);
    };
    try {
      port = browser.runtime.connectNative(NATIVE_HOST);
      port.onMessage.addListener((msg) => {
        if (msg?.ok && Number.isInteger(msg.port) && msg.token) {
          daemonBase = `http://127.0.0.1:${msg.port}`;
          daemonToken = String(msg.token).trim();
          try { Promise.resolve(browser.storage.local.set({ daemonBase, daemonToken })).catch(() => {}); } catch {}
          finish(true);
        } else {
          finish(false);
        }
      });
      port.onDisconnect.addListener(() => {
        void browser.runtime.lastError;
        finish(false);
      });
      timer = setTimeout(() => finish(false), NATIVE_HOST_TIMEOUT_MS);
      port.postMessage({ operation: 'connect' });
    } catch {
      finish(false);
    }
  });
}

// Config + persisted mounted origins are loaded before any request is considered, so requests
// that fire while the browser is starting (before the first status refresh) are still filtered.
let ready = Promise.resolve();
let readyDone = false;

async function daemonFetch(urlPath, init = {}, timeoutMs = API_TIMEOUT_MS) {
  return daemonRequest(daemonBase, daemonToken, urlPath, init, timeoutMs);
}

async function loadConfig() {
  try {
    const stored = await browser.storage.local.get(['daemonBase', 'daemonToken', 'killSwitch', ORIGINS_KEY]);
    if (stored?.daemonBase) daemonBase = normalizeDaemonBase(stored.daemonBase);
    if (typeof stored?.daemonToken === 'string') daemonToken = stored.daemonToken.trim();
    killSwitch = Boolean(stored?.killSwitch);
    const snap = stored?.[ORIGINS_KEY];
    if (snap && Array.isArray(snap.origins)) enabledOrigins = new Set(snap.origins.filter((o) => typeof o === 'string'));
    if (snap && Array.isArray(snap.sites)) mountedSites = snap.sites;
  } catch {}
}

async function persistOrigins() {
  try {
    // `overrideUrls` can be huge and is only needed live; everything else fits easily.
    await browser.storage.local.set({ [ORIGINS_KEY]: { origins: [...enabledOrigins], sites: snapshotSites(mountedSites) } });
  } catch {}
}

let refreshChain = Promise.resolve();
// Serialized so concurrent callers (SSE, popup, alarms) never interleave state updates.
function refreshStatus() {
  const run = refreshChain.then(doRefreshStatus, doRefreshStatus);
  refreshChain = run.then(() => {}, () => {});
  return run;
}

async function syncBadgeForTab(tab) {
  if (!tab?.id || !browser.action?.setBadgeText) return;
  const badge = computeActionBadge(mountedSites, tab.url || '', { killSwitch });
  try {
    await browser.action.setBadgeText({ tabId: tab.id, text: badge.text });
    if (badge.text && browser.action.setBadgeBackgroundColor) {
      await browser.action.setBadgeBackgroundColor({ tabId: tab.id, color: badge.color });
    }
    if (browser.action.setTitle) {
      await browser.action.setTitle({ tabId: tab.id, title: badge.title });
    }
  } catch {}
}

async function syncAllBadges() {
  if (!browser.action?.setBadgeText || !browser.tabs?.query) return;
  try {
    const tabs = await browser.tabs.query({});
    await Promise.all(tabs.map((tab) => syncBadgeForTab(tab)));
  } catch {}
}

async function doRefreshStatus() {
  let resp;
  try {
    resp = await daemonFetch(STATUS_PATH, { cache: 'no-store' }, LOOKUP_TIMEOUT_MS);
    if (resp.status === 401 && await tryNativeHostConnect()) {
      resp = await daemonFetch(STATUS_PATH, { cache: 'no-store' }, LOOKUP_TIMEOUT_MS);
    }
  } catch (err) {
    lastHealth = healthFromError(err);
    return lastHealth;
  }
  const { health, data } = await readStatusResponse(resp, Boolean(daemonToken));
  lastHealth = health;
  if (!health.ok) return lastHealth;
  mountedSites = Array.isArray(data.sites) ? data.sites : [];
  enabledOrigins = enabledOriginsOf(mountedSites);
  await persistOrigins();
  await syncAllBadges();
  return { ...lastHealth, data };
}

async function hotSwapCssInTab(tabId, changedUrls) {
  // MV3 has no tabs.executeScript; `scripting` (permission + host access) is the only path.
  if (!browser.scripting?.executeScript) return 0;
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId },
      args: [changedUrls || []],
      func: hotSwapCssLinks,
    });
    return Number(results?.[0]?.result || 0);
  } catch {
    return 0;
  }
}

async function reloadMatchingTabs(siteKey = '', publicationId = '', rev = '', { cssOnly = false, changedUrls = [] } = {}) {
  const targetOrigins = originsForSiteKey(mountedSites, siteKey);
  // Never fall back to "every tab": mail/banking tabs must not be reloaded by a stray event.
  if (!targetOrigins.size) return 0;
  const tabs = await browser.tabs.query({});
  let reloaded = 0;
  let hmrSwapped = 0;
  for (const tab of tabs) {
    if (!tab.id || !tab.url) continue;
    try {
      const orig = new URL(tab.url).origin;
      if (!targetOrigins.has(orig)) continue;
      if (cssOnly && changedUrls.length) {
        const swapped = await hotSwapCssInTab(tab.id, changedUrls);
        if (swapped > 0) {
          hmrSwapped++;
          reloaded++;
          continue;
        }
      }
      await browser.tabs.reload(tab.id, { bypassCache: true });
      reloaded++;
    } catch {}
  }
  if (siteKey && siteKey !== '*' && reloaded > 0) {
    void daemonFetch('/v1/sites/publication-loaded', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteKey, publicationId, rev, reloaded, hmrCss: hmrSwapped > 0 }),
    }, LOOKUP_TIMEOUT_MS).catch(() => {});
  }
  return reloaded;
}

function scheduleSseReconnect() {
  clearTimeout(sseRetryTimer);
  const delay = sseBackoffMs;
  sseBackoffMs = Math.min(sseBackoffMs * 2, SSE_BACKOFF_MAX_MS);
  sseRetryTimer = setTimeout(connectSse, delay);
}

function connectSse() {
  clearTimeout(sseRetryTimer);
  sseRetryTimer = null;
  if (sseSource) {
    try { sseSource.close(); } catch {}
    sseSource = null;
  }
  if (typeof EventSource === 'undefined') return;
  const qs = daemonToken ? `?token=${encodeURIComponent(daemonToken)}` : '';
  const es = new EventSource(`${daemonBase}/v1/events${qs}`);
  sseSource = es;

  const onUpdate = async (ev) => {
    let payload = {};
    try { payload = JSON.parse(ev.data || '{}'); } catch {}
    await refreshStatus();
    if (!killSwitch) {
      await reloadMatchingTabs(payload.siteKey || '', payload.publicationId || '', payload.rev || '', {
        cssOnly: Boolean(payload.cssOnly),
        changedUrls: Array.isArray(payload.changedUrls) ? payload.changedUrls : [],
      });
    }
  };
  // (Re)connected: mounted state may have changed while the stream was down.
  es.addEventListener('connected', () => {
    sseBackoffMs = SSE_BACKOFF_MIN_MS;
    void refreshStatus();
  });
  es.addEventListener('tab_bridge_request', (ev) => {
    let payload = {};
    try { payload = JSON.parse(ev.data || '{}'); } catch {}
    void extAgents?.handleTabBridgeEvent(payload);
  });
  es.addEventListener('agent_sessions', (ev) => {
    let payload = {};
    try { payload = JSON.parse(ev.data || '{}'); } catch {}
    extAgents?.handleSessionsEvent(payload);
  });
  for (const name of RELOAD_EVENTS) es.addEventListener(name, onUpdate);
  for (const name of REFRESH_EVENTS) es.addEventListener(name, () => void refreshStatus());
  es.onerror = () => {
    try { es.close(); } catch {}
    if (sseSource === es) {
      sseSource = null;
      scheduleSseReconnect();
    }
  };
}

function isOriginMounted(urlStr) {
  if (killSwitch || !enabledOrigins.size) return false;
  try {
    return enabledOrigins.has(new URL(urlStr).origin);
  } catch {
    return false;
  }
}

// Response rewriting via Firefox's native StreamFilter: the shared delivery engine buffers,
// decodes, rewrites (full override, SRI strip, inline-script splice) and writes; this file only
// says which requests to look up. The override lookup starts as soon as the request does.
const overrideLookups = new Map();
const delivery = createStreamFilterRewriter({
  openFilter: (requestId) => browser.webRequest.filterResponseData(requestId),
  decide: async (details) => {
    const lookup = overrideLookups.get(details.requestId);
    overrideLookups.delete(details.requestId);
    return { ov: await lookup };
  },
});
const pendingRequests = delivery.pending;

function handleBeforeRequest(details) {
  if (!isOriginMounted(details.url)) return {};
  overrideLookups.set(details.requestId,
    daemonFetch(`/v1/override?url=${encodeURIComponent(details.url)}`, { cache: 'no-store' }, LOOKUP_TIMEOUT_MS)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null));
  delivery.attach(details);
  return {};
}

browser.webRequest.onBeforeRequest.addListener(
  (details) => {
    // Fast synchronous path once config is loaded; before that, hold the request until it is.
    if (readyDone) return handleBeforeRequest(details);
    return ready.then(() => handleBeforeRequest(details));
  },
  { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'script', 'stylesheet', 'xmlhttprequest'] },
  ['blocking'],
);

// CSP relaxed (and Content-Type/Length corrected) only on responses that are actually rewritten.
browser.webRequest.onHeadersReceived.addListener(
  (details) => delivery.headersReceived(details),
  { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'script', 'stylesheet', 'xmlhttprequest'] },
  ['blocking', 'responseHeaders'],
);

// Requests that finish/fail without ever reaching `onstop` must not leak pending state.
for (const evt of [browser.webRequest.onCompleted, browser.webRequest.onErrorOccurred]) {
  try {
    evt?.addListener(
      (details) => { delivery.forget(details.requestId); overrideLookups.delete(details.requestId); },
      { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'script', 'stylesheet', 'xmlhttprequest'] },
    );
  } catch {}
}

// Event pages can be suspended; the alarm wakes us and re-establishes a dead EventSource.
try {
  browser.alarms?.onAlarm.addListener((alarm) => {
    if (alarm?.name !== KEEPALIVE_ALARM) return;
    void ready.then(() => {
      if (!sseSource || sseSource.readyState === 2) connectSse();
    });
  });
} catch {}

const extAgents = globalThis.SliverbackExtAgents?.createExtensionAgents({
  browser,
  daemonFetch,
  readDaemonJson,
  refreshStatus,
});

function tokenStateOf(health) {
  return coreTokenStateOf(health, Boolean(daemonToken));
}

browser.runtime.onMessage.addListener(async (msg) => {
  await ready;
  if (msg?.type === 'GET_STATE') {
    const st = await refreshStatus();
    return {
      ok: true,
      connected: st.ok,
      reachable: Boolean(st.reachable),
      tokenRejected: Boolean(st.tokenRejected),
      tokenState: tokenStateOf(st),
      healthError: st.ok ? '' : String(st.error || ''),
      daemonBase,
      hasToken: Boolean(daemonToken),
      killSwitch,
      sites: mountedSites,
      sourcemedic: st.data?.sourcemedic || null,
      // Rewrite outcomes; `degraded`/`lastDegraded` count edits that could not be applied.
      delivery: delivery.stats,
    };
  }
  if (msg?.type === 'SAVE_CONFIG') {
    daemonBase = normalizeDaemonBase(msg.daemonBase);
    // An empty token field means "keep the stored token", not "wipe it".
    if (typeof msg.daemonToken === 'string' && msg.daemonToken.trim()) daemonToken = msg.daemonToken.trim();
    killSwitch = Boolean(msg.killSwitch);
    await browser.storage.local.set({ daemonBase, daemonToken, killSwitch });
    sseBackoffMs = SSE_BACKOFF_MIN_MS;
    connectSse();
    const st = await refreshStatus();
    return { ok: st.ok, connected: st.ok, tokenState: tokenStateOf(st), daemonBase, sites: mountedSites };
  }
  if (msg?.type === 'MOUNT_URL') {
    const resp = await daemonFetch('/v1/capture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: msg.url, heal: Boolean(msg.heal) }),
    });
    const data = await readDaemonJson(resp);
    await refreshStatus();
    return data;
  }
  if (msg?.type === 'TOGGLE_SITE') {
    const resp = await daemonFetch('/v1/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteKey: msg.siteKey, enabled: msg.enabled }),
    });
    const data = await readDaemonJson(resp);
    await refreshStatus();
    return data;
  }
  if (msg?.type === 'HEAL_SITE') {
    const resp = await daemonFetch('/v1/heal-site', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteKey: msg.siteKey }),
    }, 120_000);
    const data = await readDaemonJson(resp);
    await refreshStatus();
    return data;
  }
  if (msg?.type === 'ROLLBACK_SITE') {
    const resp = await daemonFetch('/v1/sites/rollback-publication', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteKey: msg.siteKey }),
    });
    const data = await readDaemonJson(resp);
    await refreshStatus();
    return data;
  }
  const agentReply = await extAgents?.handleMessage(msg);
  if (agentReply !== null && agentReply !== undefined) return agentReply;
  return { ok: false, error: 'unknown_message' };
});

try {
  browser.tabs?.onUpdated?.addListener((_tabId, change, tab) => {
    if (change.url || change.status === 'complete') void ready.then(() => syncBadgeForTab(tab));
  });
  browser.tabs?.onActivated?.addListener(({ tabId }) => {
    void ready.then(() => browser.tabs.get?.(tabId)).then((tab) => tab && syncBadgeForTab(tab)).catch(() => {});
  });
} catch {}

async function ensureKeepaliveAlarm() {
  try {
    if (!browser.alarms?.create) return;
    const existing = await browser.alarms.get?.(KEEPALIVE_ALARM);
    if (!existing) browser.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  } catch {}
}

ready = loadConfig().finally(() => { readyDone = true; });
void ready.then(async () => {
  if (!daemonToken) {
    try { await tryNativeHostConnect(); } catch {}
  }
  connectSse();
  void ensureKeepaliveAlarm();
  await refreshStatus();
});

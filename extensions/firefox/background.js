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
  DEFAULT_DAEMON, STATUS_PATH, HTML_TYPE_RE, RELOAD_EVENTS, REFRESH_EVENTS,
  normalizeDaemonBase, daemonRequest, healthFromError, readStatusResponse, tokenStateOf: coreTokenStateOf,
  readDaemonJson, enabledOriginsOf, originsForSiteKey, snapshotSites, getHeader,
  stripSriAttributes, decodeHtmlBytes, encodeRewrittenHtml, overrideContentType, hotSwapCssLinks, computeActionBadge,
} = SliverbackExtCore;

const LOOKUP_TIMEOUT_MS = 3000;
const API_TIMEOUT_MS = 30000;
const MAX_FILTER_BYTES = 10 * 1024 * 1024;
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
let sseSource = null;
let sseRetryTimer = null;
let sseBackoffMs = SSE_BACKOFF_MIN_MS;
const pendingRequests = new Map();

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

// Synchronous response-body rewriting via Firefox native StreamFilter.
function handleBeforeRequest(details) {
  if (!isOriginMounted(details.url)) return {};
  const filter = browser.webRequest.filterResponseData(details.requestId);
  const state = {
    url: details.url,
    type: details.type,
    overridePromise: daemonFetch(`/v1/override?url=${encodeURIComponent(details.url)}`, { cache: 'no-store' }, LOOKUP_TIMEOUT_MS)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    contentType: '',
    chunks: [],
    totalBytes: 0,
    overflow: false,
  };
  pendingRequests.set(details.requestId, state);

  filter.ondata = (ev) => {
    if (state.overflow) return;
    state.totalBytes += ev.data.byteLength;
    if (state.totalBytes > MAX_FILTER_BYTES) {
      state.overflow = true;
      for (const c of state.chunks) filter.write(c);
      state.chunks = [];
      filter.write(ev.data);
      filter.disconnect();
      // `onstop` never fires after disconnect(); don't leak the entry.
      pendingRequests.delete(details.requestId);
      return;
    }
    state.chunks.push(new Uint8Array(ev.data));
  };

  filter.onstop = async () => {
    pendingRequests.delete(details.requestId);
    if (state.overflow) return;
    const ov = await state.overridePromise;
    const encoder = new TextEncoder();

    if (ov?.hit && typeof ov.body === 'string') {
      filter.write(encoder.encode(ov.body));
      filter.close();
      return;
    }

    const combined = new Uint8Array(state.totalBytes);
    let off = 0;
    for (const c of state.chunks) { combined.set(c, off); off += c.length; }

    if (
      ((Array.isArray(ov?.stripSriUrls) && ov.stripSriUrls.length) || (Array.isArray(ov?.inlinePatches) && ov.inlinePatches.length)) &&
      HTML_TYPE_RE.test(state.contentType || (details.type === 'main_frame' ? 'text/html' : ''))
    ) {
      // Decode with the page's real charset (BOM > header > <meta>); undeclared non-UTF-8 -> null.
      const decoded = decodeHtmlBytes(combined, state.contentType);
      if (decoded) {
        const cleaned = stripSriAttributes(decoded.text, ov.stripSriUrls || [], ov.inlinePatches || []);
        // Response headers are already committed: a non-UTF-8 page is re-declared in-document
        // (rewritten <meta charset> + UTF-8 BOM).
        filter.write(encodeRewrittenHtml(cleaned, decoded.charset));
        filter.close();
        return;
      }
    }

    filter.write(combined);
    filter.close();
  };

  filter.onerror = () => {
    pendingRequests.delete(details.requestId);
  };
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

// Relax CSP headers strictly on mounted origins with active overrides
browser.webRequest.onHeadersReceived.addListener(
  async (details) => {
    const state = pendingRequests.get(details.requestId);
    if (!state) return {};
    state.contentType = getHeader(details.responseHeaders, 'content-type');
    const ov = await state.overridePromise;
    if (!ov || (!ov.hit && !ov.relaxCsp)) return {};
    const filtered = (details.responseHeaders || []).filter((h) => {
      const n = String(h?.name || '').toLowerCase();
      return n !== 'content-security-policy' && n !== 'content-security-policy-report-only' && n !== 'content-length';
    });
    if (ov.hit && ov.contentType) {
      const idx = filtered.findIndex((h) => String(h.name || '').toLowerCase() === 'content-type');
      const value = overrideContentType(ov.contentType);
      if (idx >= 0) filtered[idx] = { name: 'Content-Type', value };
      else filtered.push({ name: 'Content-Type', value });
    }
    return { responseHeaders: filtered };
  },
  { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'script', 'stylesheet', 'xmlhttprequest'] },
  ['blocking', 'responseHeaders'],
);

// Requests that finish/fail without ever reaching `onstop` must not leak pending state.
for (const evt of [browser.webRequest.onCompleted, browser.webRequest.onErrorOccurred]) {
  try {
    evt?.addListener(
      (details) => { pendingRequests.delete(details.requestId); },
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
  connectSse();
  void ensureKeepaliveAlarm();
  await refreshStatus();
});

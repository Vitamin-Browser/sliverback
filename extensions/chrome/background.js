/**
 * Sliverback Standalone Chrome MV3 Service Worker.
 *
 * Supports two selectable Chromium delivery modes:
 *   1. `debugger` (default): `chrome.debugger` + CDP `Fetch.enable` (Response stage) strictly on
 *      tabs matching mounted origins. Zero proxy/CA cert required; preserves logged-in sessions.
 *   2. `proxy`: Scoped `chrome.proxy` PAC script routing ONLY mounted hostnames to the local
 *      `sliverback proxy` (`127.0.0.1:18777`), leaving all other traffic DIRECT. Zero debugger
 *      banner and 100% DevTools compatibility.
 */

// Shared, browser-agnostic logic (copied next to this file by extensions/build.mjs).
importScripts('sliverback_ext_core.js', 'sliverback_agent_bridge.js', 'sliverback_ext_agents.js');
const {
  DEFAULT_DAEMON, STATUS_PATH, RELOAD_EVENTS, REFRESH_EVENTS,
  normalizeDaemonBase, buildScopedWhitelistPacScript, buildAuthHeaders, daemonRequest, healthFromError, readStatusResponse,
  tokenStateOf: coreTokenStateOf, readDaemonJson, originOf, enabledOriginsOf, originsForSiteKey, snapshotSites,
  setHeader, isRewritableStatus, rewriteMetaCharset, withUtf8Charset, overrideContentType, MAX_REWRITE_BUFFER_BYTES,
  planDelivery, renderDeliveryBody, createDeliveryReporter, encodeBase64Utf8, decodeBase64Bytes, decodeBase64Utf8,
  hotSwapCssLinks, computeActionBadge,
} = SliverbackExtCore;

const DEFAULT_PROXY_PORT = 18777;
const NATIVE_HOST = 'dev.sliverback.host';
const LOOKUP_TIMEOUT_MS = 3000;
const STRIP_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding']);
const CSP_HEADERS = new Set(['content-security-policy', 'content-security-policy-report-only']);
const KEEPALIVE_ALARM = 'sliverback-keepalive';
const SSE_BACKOFF_MIN_MS = 1000;
const SSE_BACKOFF_MAX_MS = 30000;
// The daemon sends an SSE comment heartbeat every ~15s; treat silence beyond this as a dead stream.
const SSE_STALE_MS = 50000;
// The host may have to spawn the daemon (up to ~8s) before it can answer.
const NATIVE_HOST_TIMEOUT_MS = 12000;
const NATIVE_HOST_RETRY_MS = 30000;
const SESSION_KEY = 'sliverbackSession';

let daemonBase = DEFAULT_DAEMON;
let daemonToken = '';
let deliveryMode = 'debugger'; // 'debugger' | 'proxy'
let proxyPort = DEFAULT_PROXY_PORT;
let killSwitch = false;
let mountedSites = [];
let enabledOrigins = new Set();
let proxyWarning = '';
// { ok, reachable, tokenRejected, status, error } from the last token-checked health probe.
let lastHealth = { ok: false, reachable: false, tokenRejected: false, status: 0, error: 'not_checked' };
let lastNativeAttempt = 0;

const attachedTabs = new Map(); // tabId -> { target, origin, patternKey }
const tabSyncChains = new Map(); // tabId -> Promise (serializes attach/detach per tab)

// MV3 service workers are killed after ~30s idle and restarted on any event, so every handler
// waits on these before touching state: `configReady` (storage loaded), `ready` (+ status refreshed).
let configReady = Promise.resolve();
let ready = Promise.resolve();

let sseAbort = null;
let sseGen = 0;
let sseState = 'idle'; // 'idle' | 'connecting' | 'open'
let sseLastActivity = 0;
let sseBackoffMs = SSE_BACKOFF_MIN_MS;
let sseRetryTimer = null;

async function tryNativeHostConnect({ force = false } = {}) {
  if (!chrome.runtime?.connectNative) return false;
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
      // Always release the port: a connected port keeps the Python host process alive forever.
      try { port?.disconnect(); } catch {}
      resolve(ok);
    };
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST);
      port.onMessage.addListener((msg) => {
        if (msg?.ok && Number.isInteger(msg.port) && msg.token) {
          daemonBase = `http://127.0.0.1:${msg.port}`;
          daemonToken = String(msg.token).trim();
          // Persist so a restarted service worker does not need to respawn the host.
          try { Promise.resolve(chrome.storage.local.set({ daemonBase, daemonToken })).catch(() => {}); } catch {}
          finish(true);
        } else {
          finish(false);
        }
      });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError; // mark as checked
        finish(false);
      });
      timer = setTimeout(() => finish(false), NATIVE_HOST_TIMEOUT_MS);
      port.postMessage({ operation: 'connect' });
    } catch {
      finish(false);
    }
  });
}

async function daemonFetch(urlPath, init = {}, timeoutMs = 15000) {
  return daemonRequest(daemonBase, daemonToken, urlPath, init, timeoutMs);
}

async function loadConfig() {
  const stored = await chrome.storage.local.get([
    'daemonBase', 'daemonToken', 'deliveryMode', 'proxyPort', 'killSwitch',
  ]);
  if (stored?.daemonBase) daemonBase = normalizeDaemonBase(stored.daemonBase);
  if (typeof stored?.daemonToken === 'string') daemonToken = stored.daemonToken.trim();
  if (stored?.deliveryMode === 'proxy' || stored?.deliveryMode === 'debugger') deliveryMode = stored.deliveryMode;
  if (Number(stored?.proxyPort) > 0) proxyPort = Number(stored.proxyPort);
  killSwitch = Boolean(stored?.killSwitch);
}

// Snapshot of mounted state so a restarted service worker can keep arming/serving tabs before
// (or without) a successful status refresh.
async function persistSession() {
  try {
    await chrome.storage?.session?.set({
      // `overrideUrls` can be huge and is only needed live; everything else fits easily.
      [SESSION_KEY]: { origins: [...enabledOrigins], sites: snapshotSites(mountedSites) },
    });
  } catch {}
}

async function restoreSession() {
  try {
    const stored = await chrome.storage?.session?.get(SESSION_KEY);
    const snap = stored?.[SESSION_KEY];
    if (snap && Array.isArray(snap.origins)) enabledOrigins = new Set(snap.origins.filter((o) => typeof o === 'string'));
    if (snap && Array.isArray(snap.sites)) mountedSites = snap.sites;
  } catch {}
}

// After a service-worker restart `attachedTabs` is empty although Chrome may still hold our debugger
// sessions. Probe every attached page target: only a session owned by this extension answers.
async function adoptExistingDebuggerSessions() {
  if (!chrome.debugger?.getTargets) return;
  let targets = [];
  try { targets = await chrome.debugger.getTargets(); } catch { return; }
  for (const t of targets || []) {
    if (!t?.attached || typeof t.tabId !== 'number' || attachedTabs.has(t.tabId)) continue;
    const target = { tabId: t.tabId };
    try {
      await chrome.debugger.sendCommand(target, 'Network.enable');
      attachedTabs.set(t.tabId, { target, origin: '', patternKey: '' });
    } catch {}
  }
}

async function detachAllTabs() {
  for (const [tabId, st] of [...attachedTabs.entries()]) {
    attachedTabs.delete(tabId);
    await chrome.debugger.detach(st.target).catch(() => {});
  }
}

async function syncProxySettings() {
  if (!chrome.proxy?.settings) return;
  if (killSwitch || deliveryMode !== 'proxy' || !enabledOrigins.size) {
    proxyWarning = '';
    await chrome.proxy.settings.clear({ scope: 'regular' }).catch(() => {});
    return;
  }
  const readLevel = async () => {
    try { return (await chrome.proxy.settings.get?.({ incognito: false }))?.levelOfControl || ''; } catch { return ''; }
  };
  if (await readLevel() === 'not_controllable') {
    proxyWarning = 'Browser proxy settings are locked by policy; Sliverback cannot route mounted hosts. Use debugger mode instead.';
    return;
  }
  const hosts = [];
  for (const orig of enabledOrigins) {
    try { hosts.push(new URL(orig).hostname.toLowerCase()); } catch {}
  }
  const pac = buildScopedWhitelistPacScript(hosts, proxyPort);
  try {
    await chrome.proxy.settings.set({
      value: { mode: 'pac_script', pacScript: { data: pac } },
      scope: 'regular',
    });
    void chrome.runtime.lastError; // mark as checked when the callback-style error surface is used
  } catch (err) {
    proxyWarning = `Could not set the browser proxy: ${String(err?.message || err)}`;
    return;
  }
  const level = await readLevel();
  proxyWarning = level && level !== 'controlled_by_this_extension'
    ? 'Another extension controls the browser proxy, so Sliverback proxy mode is NOT active. Disable that extension or use debugger mode.'
    : '';
}

function buildFetchPatterns(fallbackOrigin = '') {
  const origins = [...enabledOrigins];
  if (!origins.length && fallbackOrigin) origins.push(fallbackOrigin);
  return origins.sort().map((o) => ({
    urlPattern: `${o.replace(/[\\*?]/g, '\\$&')}/*`,
    requestStage: 'Response',
  }));
}

async function attachDebugger(target) {
  try {
    await chrome.debugger.attach(target, '1.3');
    return true;
  } catch {
    // Possibly still our own session from before a service-worker restart: a live one answers commands.
    try { await chrome.debugger.sendCommand(target, 'Network.enable'); return true; } catch { return false; }
  }
}

// Arm an attached tab: bypass HTTP cache + Service Workers (so overrides always win) and pause
// responses only for mounted origins. Fetch.enable replaces any previous patterns.
async function armDebuggerTab(target, patterns) {
  const send = (method, params) => chrome.debugger.sendCommand(target, method, params);
  await send('Network.enable').catch(() => {});
  await send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => {});
  await send('Network.setBypassServiceWorker', { bypass: true }).catch(() => {});
  await send('Fetch.enable', { patterns });
}

async function doSyncTab(tab) {
  const orig = originOf(tab.pendingUrl || tab.url || '');
  const shouldAttach = !killSwitch && deliveryMode === 'debugger' && Boolean(orig && enabledOrigins.has(orig));
  const current = attachedTabs.get(tab.id);

  if (!shouldAttach) {
    if (current) {
      attachedTabs.delete(tab.id);
      await chrome.debugger.detach(current.target).catch(() => {});
    }
    return;
  }

  const patterns = buildFetchPatterns(orig);
  const patternKey = JSON.stringify(patterns);
  if (current && current.origin === orig && current.patternKey === patternKey) return;

  const target = current?.target || { tabId: tab.id };
  if (!current) {
    if (!(await attachDebugger(target))) return;
    attachedTabs.set(tab.id, { target, origin: orig, patternKey: '' });
  }
  const st = attachedTabs.get(tab.id);
  if (!st) return; // detached by the user/DevTools while we were attaching
  st.origin = orig;
  try {
    await armDebuggerTab(target, patterns);
    st.patternKey = patternKey;
  } catch {
    attachedTabs.delete(tab.id);
    await chrome.debugger.detach(target).catch(() => {});
  }
}

// Serialize attach/detach/re-arm per tab: navigation events fire in bursts.
function syncTabAttachment(tab) {
  if (!tab?.id || tab.incognito) return Promise.resolve();
  const prev = tabSyncChains.get(tab.id) || Promise.resolve();
  const next = prev.then(() => doSyncTab(tab), () => doSyncTab(tab));
  tabSyncChains.set(tab.id, next);
  const cleanup = () => { if (tabSyncChains.get(tab.id) === next) tabSyncChains.delete(tab.id); };
  next.then(cleanup, cleanup);
  return next;
}

async function syncDeliveryState() {
  await syncProxySettings();
  if (killSwitch || deliveryMode !== 'debugger') {
    await detachAllTabs();
    return;
  }
  const tabs = await chrome.tabs.query({});
  const live = new Set(tabs.map((t) => t.id));
  for (const tabId of [...attachedTabs.keys()]) {
    if (!live.has(tabId)) attachedTabs.delete(tabId);
  }
  await Promise.all(tabs.map((tab) => syncTabAttachment(tab).catch(() => {})));
}

let refreshChain = Promise.resolve();
// Serialized so concurrent callers (SSE, popup, alarms) never interleave state updates.
function refreshStatus() {
  const run = refreshChain.then(doRefreshStatus, doRefreshStatus);
  refreshChain = run.then(() => {}, () => {});
  return run;
}

async function syncBadgeForTab(tab) {
  if (!tab?.id || !chrome.action?.setBadgeText) return;
  const badge = computeActionBadge(mountedSites, tab.pendingUrl || tab.url || '', { killSwitch });
  try {
    await chrome.action.setBadgeText({ tabId: tab.id, text: badge.text });
    if (badge.text && chrome.action.setBadgeBackgroundColor) {
      await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: badge.color });
    }
    if (chrome.action.setTitle) {
      await chrome.action.setTitle({ tabId: tab.id, title: badge.title });
    }
  } catch {}
}

async function syncAllBadges() {
  if (!chrome.action?.setBadgeText || !chrome.tabs?.query) return;
  try {
    const tabs = await chrome.tabs.query({});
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
  await persistSession();
  try { await syncDeliveryState(); } catch {}
  await syncAllBadges();
  return { ...lastHealth, data };
}

async function hotSwapCssInTab(tabId, changedUrls) {
  if (!chrome.scripting?.executeScript) return 0;
  try {
    const results = await chrome.scripting.executeScript({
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
  const origins = originsForSiteKey(mountedSites, siteKey);
  // Never fall back to "every tab": mail/banking tabs must not be reloaded by a stray event.
  if (!origins.size) return 0;
  const tabs = await chrome.tabs.query({});
  let reloaded = 0;
  let hmrSwapped = 0;
  for (const tab of tabs) {
    if (!tab.id || !tab.url || tab.incognito) continue;
    if (!origins.has(originOf(tab.url))) continue;
    if (cssOnly && changedUrls.length) {
      const swapped = await hotSwapCssInTab(tab.id, changedUrls);
      if (swapped > 0) {
        hmrSwapped++;
        reloaded++;
        continue;
      }
    }
    await chrome.tabs.reload(tab.id, { bypassCache: true }).catch(() => {});
    reloaded++;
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

// Any extension API call resets the service worker's idle timer (fetch streams alone do not).
function keepWorkerAlive() {
  try {
    const p = chrome.runtime?.getPlatformInfo?.();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {}
}

async function handleSseEvent(evName, dataStr) {
  if (evName === 'connected') {
    await refreshStatus(); // state may have changed while we were disconnected
    return;
  }
  if (evName === 'tab_bridge_request') {
    let parsed = {};
    try { parsed = JSON.parse(dataStr); } catch {}
    await extAgents?.handleTabBridgeEvent(parsed);
    return;
  }
  if (evName === 'agent_sessions') {
    let parsed = {};
    try { parsed = JSON.parse(dataStr); } catch {}
    extAgents?.handleSessionsEvent(parsed);
    return;
  }
  if (RELOAD_EVENTS.includes(evName)) {
    let parsed = {};
    try { parsed = JSON.parse(dataStr); } catch {}
    await refreshStatus();
    if (!killSwitch) {
      await reloadMatchingTabs(parsed.siteKey || '', parsed.publicationId || '', parsed.rev || '', {
        cssOnly: Boolean(parsed.cssOnly),
        changedUrls: Array.isArray(parsed.changedUrls) ? parsed.changedUrls : [],
      });
    }
  } else if (REFRESH_EVENTS.includes(evName)) {
    await refreshStatus();
  }
}

function scheduleSseReconnect(gen) {
  if (gen !== sseGen) return;
  clearTimeout(sseRetryTimer);
  const delay = sseBackoffMs;
  sseBackoffMs = Math.min(sseBackoffMs * 2, SSE_BACKOFF_MAX_MS);
  sseRetryTimer = setTimeout(() => { if (gen === sseGen) startSseLoop(); }, delay);
}

async function runSseConnection(signal, gen) {
  sseState = 'connecting';
  sseLastActivity = Date.now();
  try {
    const resp = await fetch(`${daemonBase}/v1/events`, { headers: buildAuthHeaders(daemonToken), signal });
    if (gen !== sseGen) return;
    if (!resp.ok || !resp.body) throw new Error(`events_http_${resp.status}`);
    sseState = 'open';
    sseLastActivity = Date.now();
    sseBackoffMs = SSE_BACKOFF_MIN_MS;
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      sseLastActivity = Date.now();
      keepWorkerAlive(); // also fires for `: ping` heartbeat comments
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let evName = 'message';
        let dataStr = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) evName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
        }
        try { await handleSseEvent(evName, dataStr); } catch {}
      }
    }
  } catch {
    // network error, daemon restart, 401, abort: fall through to reconnect
  } finally {
    if (gen === sseGen) {
      sseState = 'idle';
      if (!signal.aborted) scheduleSseReconnect(gen);
    }
  }
}

function startSseLoop() {
  if (sseAbort) { try { sseAbort.abort(); } catch {} }
  clearTimeout(sseRetryTimer);
  sseRetryTimer = null;
  const gen = ++sseGen;
  sseAbort = new AbortController();
  void runSseConnection(sseAbort.signal, gen);
}

// Called by the keep-alive alarm (and on worker start): reconnect if the stream died or went silent.
function ensureSse() {
  if (sseState !== 'idle' && Date.now() - sseLastActivity < SSE_STALE_MS) return;
  startSseLoop();
}

// CDP Fetch response interception in `debugger` mode. Every paused request MUST be continued or
// fulfilled, so there is deliberately no "is this tab known?" gate: after a service-worker restart
// `attachedTabs` is empty while Chrome still pauses requests for our live sessions.
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Fetch.requestPaused') return;
  void handlePausedFetch(source, params);
});

chrome.debugger.onDetach.addListener(({ tabId }) => {
  attachedTabs.delete(tabId);
});

const OVERRIDE_DROP_HEADERS = new Set([...STRIP_HEADERS, ...CSP_HEADERS, 'location', 'content-range', 'accept-ranges']);

// Rewrite outcomes (shared bookkeeping); `degraded` counts edits that could not be applied.
const delivery = createDeliveryReporter();

async function handlePausedFetch(source, event) {
  const { requestId, request, resourceType, responseStatusCode, responseErrorReason, responseHeaders = [] } = event;
  const reqUrl = request?.url || '';
  const send = (m, p = {}) => chrome.debugger.sendCommand(source, m, p);
  const atResponseStage = responseStatusCode !== undefined || Boolean(responseErrorReason);
  const continueResp = () => (atResponseStage
    ? send('Fetch.continueResponse', { requestId })
    : send('Fetch.continueRequest', { requestId })).catch(() => {});
  const details = { url: reqUrl, type: resourceType === 'Document' ? 'main_frame' : String(resourceType || '').toLowerCase() };
  let plan = null;

  try {
    await configReady; // token/base URL must be loaded after a service-worker cold start
    if (killSwitch) { await continueResp(); return; }
    const resp = await daemonFetch(`/v1/override?url=${encodeURIComponent(reqUrl)}`, { cache: 'no-store' }, LOOKUP_TIMEOUT_MS);
    if (!resp.ok) { await continueResp(); return; }
    // Which body to send is decided by the shared delivery planner (same as the Firefox filter).
    plan = planDelivery(details, responseHeaders, { ov: await resp.json() });

    if (plan.full) {
      const out = await renderDeliveryBody(plan);
      const headers = responseHeaders.filter((h) => !OVERRIDE_DROP_HEADERS.has(String(h?.name || '').toLowerCase()));
      if (plan.ov.contentType) setHeader(headers, 'Content-Type', overrideContentType(plan.ov.contentType));
      setHeader(headers, 'Cache-Control', 'no-store');
      headers.push({ name: 'X-Sliverback-Override', value: '1' });
      await send('Fetch.fulfillRequest', {
        requestId,
        // An upstream 304/404 for a URL we override must not leak into the override response.
        responseCode: 200,
        responseHeaders: headers,
        body: encodeBase64Utf8(out.text),
      });
      delivery.report(details, { kind: 'override' });
      return;
    }

    if (plan.patch && isRewritableStatus(responseStatusCode)) {
      const bodyRes = await send('Fetch.getResponseBody', { requestId });
      const bytes = bodyRes.base64Encoded
        ? decodeBase64Bytes(bodyRes.body || '')
        : new TextEncoder().encode(String(bodyRes.body || ''));
      const out = bytes.length > MAX_REWRITE_BUFFER_BYTES
        ? { kind: 'passthrough', reason: 'buffer_cap', degraded: true }
        : await renderDeliveryBody(plan, bytes);
      if (out.kind !== 'passthrough') {
        let cleaned = out.text;
        const headers = responseHeaders.filter((h) => {
          const l = String(h?.name || '').toLowerCase();
          return !STRIP_HEADERS.has(l) && !CSP_HEADERS.has(l);
        });
        if (out.charset !== 'utf-8') {
          // We always emit UTF-8: tell the browser, and keep in-document declarations consistent.
          cleaned = rewriteMetaCharset(cleaned);
          setHeader(headers, 'Content-Type', withUtf8Charset(plan.contentType));
        }
        await send('Fetch.fulfillRequest', {
          requestId,
          responseCode: responseStatusCode || 200,
          responseHeaders: headers,
          body: encodeBase64Utf8(cleaned),
        });
        delivery.report(details, { kind: 'rewrite', bytes: bytes.length });
        return;
      }
      delivery.report(details, { ...out, bytes: bytes.length });
    } else if (plan.degraded) {
      delivery.report(details, { kind: 'passthrough', reason: plan.reason, degraded: true, bytes: plan.declaredLength });
    }

    await continueResp();
  } catch (err) {
    // An edit that was planned but failed must not vanish silently.
    if (plan?.rewrite) delivery.report(details, { kind: 'passthrough', reason: 'rewrite_error', degraded: true, error: String(err?.message || err) });
    await continueResp();
  }
}

async function captureActiveTabViaDebugger(tabId) {
  const already = attachedTabs.has(tabId);
  const target = { tabId };
  if (!already) await chrome.debugger.attach(target, '1.3');
  try {
    const { result } = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      returnByValue: true,
      expression: `JSON.stringify({
        url: location.href,
        html: document.documentElement.outerHTML,
        scripts: [...document.scripts].map(s => ({ src: s.src || '', inline: !s.src, code: s.src ? '' : s.textContent })),
        styles: [...document.querySelectorAll('link[rel~="stylesheet"][href]')].map(l => ({ url: l.href, code: '' })),
      })`,
    });
    const snap = JSON.parse(result.value);
    const { frameTree } = await chrome.debugger.sendCommand(target, 'Page.getResourceTree');
    for (const sc of snap.scripts) {
      if (sc.src && !sc.code) {
        try {
          const res = await chrome.debugger.sendCommand(target, 'Page.getResourceContent', {
            frameId: frameTree.frame.id,
            url: sc.src,
          });
          sc.code = res.base64Encoded ? decodeBase64Utf8(res.content) : res.content;
        } catch {}
      }
    }
    for (const st of snap.styles || []) {
      if (st.url && !st.code) {
        try {
          const res = await chrome.debugger.sendCommand(target, 'Page.getResourceContent', {
            frameId: frameTree.frame.id,
            url: st.url,
          });
          st.code = res.base64Encoded ? decodeBase64Utf8(res.content) : res.content;
        } catch {}
      }
    }
    return snap;
  } finally {
    if (!already) await chrome.debugger.detach(target).catch(() => {});
  }
}

async function evalInTabViaDebugger(tab, body) {
  if (!chrome.debugger?.attach) throw Error('eval_not_supported_in_this_browser');
  const already = attachedTabs.has(tab.id);
  const target = { tabId: tab.id };
  if (!already) await chrome.debugger.attach(target, '1.3');
  try {
    const res = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {${String(body || '')}\n})()`,
    });
    if (res?.exceptionDetails) {
      throw Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed');
    }
    return { url: tab.url, title: tab.title, result: res?.result?.value ?? null };
  } finally {
    if (!already) await chrome.debugger.detach(target).catch(() => {});
  }
}

const extAgents = globalThis.SliverbackExtAgents?.createExtensionAgents({
  browser: chrome,
  daemonFetch,
  readDaemonJson,
  refreshStatus,
  captureSiteDom: captureActiveTabViaDebugger,
  evalInTab: evalInTabViaDebugger,
  originOf,
});

chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId !== 0) return;
  ready
    .then(() => chrome.tabs.get(details.tabId))
    .then((tab) => syncTabAttachment({ ...tab, pendingUrl: details.url }))
    .catch(() => {});
});

chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (change.url || change.status === 'loading') void ready.then(() => Promise.all([syncTabAttachment(tab), syncBadgeForTab(tab)])).catch(() => {});
  else if (change.status === 'complete') void ready.then(() => syncBadgeForTab(tab)).catch(() => {});
});

// MV3 workers sleep after ~30s idle. The alarm wakes a sleeping worker (events alone do not
// revive a dead SSE stream) and re-establishes the daemon connection if it dropped.
chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm?.name !== KEEPALIVE_ALARM) return;
  keepWorkerAlive();
  void ready.then(() => ensureSse()).catch(() => {});
});

async function ensureKeepaliveAlarm() {
  if (!chrome.alarms?.create) return;
  try {
    const existing = await chrome.alarms.get?.(KEEPALIVE_ALARM);
    if (!existing) await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  } catch {}
}

function tokenStateOf(health) {
  return coreTokenStateOf(health, Boolean(daemonToken));
}

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  (async () => {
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
        deliveryMode,
        proxyPort,
        proxyWarning,
        killSwitch,
        sites: mountedSites,
        attachedTabs: attachedTabs.size,
        eventsConnected: sseState === 'open',
        // Rewrite outcomes; `degraded`/`lastDegraded` count edits that could not be applied.
        delivery: delivery.stats,
      };
    }
    if (msg?.type === 'SAVE_CONFIG') {
      daemonBase = normalizeDaemonBase(msg.daemonBase);
      // An empty token field means "keep the stored token", not "wipe it".
      if (typeof msg.daemonToken === 'string' && msg.daemonToken.trim()) daemonToken = msg.daemonToken.trim();
      if (msg.deliveryMode === 'proxy' || msg.deliveryMode === 'debugger') deliveryMode = msg.deliveryMode;
      if (Number(msg.proxyPort) > 0) proxyPort = Number(msg.proxyPort);
      killSwitch = Boolean(msg.killSwitch);
      await chrome.storage.local.set({ daemonBase, daemonToken, deliveryMode, proxyPort, killSwitch });
      startSseLoop();
      const st = await refreshStatus();
      return {
        ok: st.ok, connected: st.ok, tokenState: tokenStateOf(st), deliveryMode, proxyPort, proxyWarning, sites: mountedSites,
      };
    }
    if (msg?.type === 'MOUNT_TAB') {
      let body = { url: msg.url, heal: Boolean(msg.heal) };
      if (msg.captureDom && typeof msg.tabId === 'number') {
        try {
          const domSnap = await captureActiveTabViaDebugger(msg.tabId);
          body = { ...body, privilegedCapture: domSnap };
        } catch {}
      }
      const resp = await daemonFetch('/v1/capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, 30000);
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
  })().then(respond, (err) => respond({ ok: false, error: String(err?.message || err) }));
  return true;
});

chrome.tabs?.onActivated?.addListener(({ tabId }) => {
  void ready.then(() => chrome.tabs.get(tabId)).then((tab) => tab && syncBadgeForTab(tab)).catch(() => {});
});

function initWorker() {
  // Each step is isolated: one failing step (e.g. no native host) must not leave `ready` half-done.
  const step = async (fn) => { try { await fn(); } catch {} };
  configReady = loadConfig().catch(() => {});
  ready = configReady.then(async () => {
    await step(restoreSession);
    await step(async () => { if (!daemonToken) await tryNativeHostConnect(); });
    await step(startSseLoop);
    await step(adoptExistingDebuggerSessions);
    await step(ensureKeepaliveAlarm);
    await step(refreshStatus);
  });
}

initWorker();

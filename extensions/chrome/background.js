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

const DEFAULT_DAEMON = 'http://127.0.0.1:47821';
const DEFAULT_PROXY_PORT = 18777;
const NATIVE_HOST = 'dev.sliverback.host';
const LOOKUP_TIMEOUT_MS = 3000;
const MAX_FILTER_BYTES = 10 * 1024 * 1024;
const STRIP_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding']);
const CSP_HEADERS = new Set(['content-security-policy', 'content-security-policy-report-only']);

let daemonBase = DEFAULT_DAEMON;
let daemonToken = '';
let deliveryMode = 'debugger'; // 'debugger' | 'proxy'
let proxyPort = DEFAULT_PROXY_PORT;
let killSwitch = false;
let mountedSites = [];
let enabledOrigins = new Set();

const attachedTabs = new Map(); // tabId -> { target, origin }
let sseAbort = null;

function normalizeDaemonBase(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return DEFAULT_DAEMON;
  try {
    const u = new URL(s);
    if (['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
      return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
    }
  } catch {}
  return DEFAULT_DAEMON;
}

function originOf(urlStr) {
  try { return new URL(urlStr).origin; } catch { return ''; }
}

function buildScopedPacScript(hostnames = [], port = DEFAULT_PROXY_PORT) {
  const safe = [...new Set(hostnames.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean))];
  const cond = safe.map((h) => `shExpMatch(host, ${JSON.stringify(h)})`).join(' || ') || 'false';
  return [
    'function FindProxyForURL(url, host) {',
    '  host = (host || "").toLowerCase();',
    '  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return "DIRECT";',
    `  if (${cond}) return "PROXY 127.0.0.1:${Number(port) || DEFAULT_PROXY_PORT}; DIRECT";`,
    '  return "DIRECT";',
    '}',
  ].join('\n');
}

function spliceInlineScripts(html, inlinePatches = []) {
  if (!html || !inlinePatches.length) return html;
  const byIdx = new Map(inlinePatches.map((p) => [p.index, p.body]));
  const NON_JS = /\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|importmap|speculationrules|text\/(?:template|html|plain)|x-shader\/)/i;
  let idx = 0;
  return String(html).replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (full, attrs, inner) => {
    if (/\bsrc\s*=\s*/i.test(attrs) || NON_JS.test(attrs) || !inner.trim()) return full;
    const cur = idx++;
    if (!byIdx.has(cur)) return full;
    return `<script${attrs}>${String(byIdx.get(cur)).replace(/<\/script/gi, '<\\/script')}</script>`;
  });
}

function stripSriAttributes(html, modifiedUrls = [], inlinePatches = []) {
  if (!html) return html;
  let out = String(html).replace(/<meta\b[^>]*\bhttp-equiv\s*=\s*(["']?)content-security-policy(?:-report-only)?\1[^>]*>/gi, '');
  if (inlinePatches.length) out = spliceInlineScripts(out, inlinePatches);
  if (!modifiedUrls.length) return out;
  return out.replace(/<(script|link)\b([^>]*)>/gi, (full, tag, attrs) => {
    const m = attrs.match(/\b(?:src|href)\s*=\s*(["'])([^"']+)\1/i);
    if (!m) return full;
    const ref = m[2];
    const matched = modifiedUrls.some((u) => {
      if (ref === u || u.endsWith(ref) || ref.endsWith(u)) return true;
      try { return new URL(u).pathname === ref.split('?')[0]; } catch { return false; }
    });
    if (!matched) return full;
    return `<${tag}${attrs.replace(/\s+\bintegrity\s*=\s*(["'])[^"']*\1/gi, '')}>`;
  });
}

function encodeBase64Bytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 32768) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(bin);
}

function encodeBase64Utf8(str) {
  return encodeBase64Bytes(new TextEncoder().encode(String(str || '')));
}

function decodeBase64Utf8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

function authHeaders(extra = {}) {
  const h = { ...extra };
  if (daemonToken) {
    h['Authorization'] = `Bearer ${daemonToken}`;
    h['X-Sliverback-Token'] = daemonToken;
  }
  return h;
}

async function tryNativeHostConnect() {
  if (!chrome.runtime?.connectNative) return false;
  return new Promise((resolve) => {
    try {
      const port = chrome.runtime.connectNative(NATIVE_HOST);
      let done = false;
      port.onMessage.addListener((msg) => {
        if (done) return;
        done = true;
        if (msg?.ok && Number.isInteger(msg.port) && msg.token) {
          daemonBase = `http://127.0.0.1:${msg.port}`;
          daemonToken = String(msg.token).trim();
          resolve(true);
        } else {
          resolve(false);
        }
      });
      port.onDisconnect.addListener(() => {
        if (!done) { done = true; resolve(false); }
      });
      port.postMessage({ operation: 'connect' });
    } catch {
      resolve(false);
    }
  });
}

async function daemonFetch(urlPath, init = {}, timeoutMs = 15000) {
  const signal = init.signal || AbortSignal.timeout(timeoutMs);
  return fetch(`${daemonBase}${urlPath}`, {
    ...init,
    headers: authHeaders(init.headers),
    signal,
  });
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
  if (!daemonToken) await tryNativeHostConnect();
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
    await chrome.proxy.settings.clear({ scope: 'regular' }).catch(() => {});
    return;
  }
  const hosts = [];
  for (const orig of enabledOrigins) {
    try { hosts.push(new URL(orig).hostname.toLowerCase()); } catch {}
  }
  const pac = buildScopedPacScript(hosts, proxyPort);
  await chrome.proxy.settings.set({
    value: { mode: 'pac_script', pacScript: { data: pac } },
    scope: 'regular',
  }).catch(() => {});
}

async function syncTabAttachment(tab) {
  if (!tab?.id || tab.incognito) return;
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

  if (current && current.origin === orig) return;
  const target = { tabId: tab.id };
  if (!current) {
    try {
      await chrome.debugger.attach(target, '1.3');
      attachedTabs.set(tab.id, { target, origin: orig });
    } catch {
      return;
    }
  } else {
    current.origin = orig;
  }
  const patterns = [...enabledOrigins].map((o) => ({
    urlPattern: `${o.replace(/[\\*?]/g, '\\$&')}/*`,
    requestStage: 'Response',
  }));
  await chrome.debugger.sendCommand(target, 'Fetch.enable', {
    patterns: patterns.length ? patterns : [{ urlPattern: `${orig.replace(/[\\*?]/g, '\\$&')}/*`, requestStage: 'Response' }],
  }).catch(async () => {
    attachedTabs.delete(tab.id);
    await chrome.debugger.detach(target).catch(() => {});
  });
}

async function syncDeliveryState() {
  await syncProxySettings();
  if (killSwitch || deliveryMode !== 'debugger') {
    await detachAllTabs();
    return;
  }
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((tab) => syncTabAttachment(tab).catch(() => {})));
}

async function refreshStatus() {
  try {
    let resp = await daemonFetch('/v1/status', { cache: 'no-store' }, LOOKUP_TIMEOUT_MS);
    if (resp.status === 401 && await tryNativeHostConnect()) {
      resp = await daemonFetch('/v1/status', { cache: 'no-store' }, LOOKUP_TIMEOUT_MS);
    }
    if (!resp.ok) return { ok: false, status: resp.status };
    const data = await resp.json();
    mountedSites = Array.isArray(data.sites) ? data.sites : [];
    const nextOrigins = new Set();
    for (const s of mountedSites) {
      if (!s.enabled) continue;
      for (const raw of [s.url, ...(s.assetOrigins || []), ...(s.overrideUrls || [])]) {
        const o = originOf(raw);
        if (o) nextOrigins.add(o);
      }
    }
    enabledOrigins = nextOrigins;
    await syncDeliveryState();
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function hotSwapCssInTab(tabId, changedUrls) {
  if (!chrome.scripting?.executeScript) return 0;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [changedUrls || []],
      func: (targets) => {
        const links = [...document.querySelectorAll('link[rel~="stylesheet"][href]')].filter((el) => {
          try {
            const lu = new URL(el.href, location.href);
            return targets.some((t) => {
              try { const tu = new URL(t, location.href); return tu.origin + tu.pathname === lu.origin + lu.pathname; }
              catch { return el.href.split('?')[0] === String(t).split('?')[0]; }
            });
          } catch { return false; }
        });
        const stamp = String(Date.now());
        for (const oldLink of links) {
          const next = oldLink.cloneNode(false);
          next.removeAttribute('integrity');
          try { const u = new URL(oldLink.href, location.href); u.searchParams.set('_sb_hmr', stamp); next.href = u.href; }
          catch { next.href = oldLink.href + '?_sb_hmr=' + stamp; }
          next.addEventListener('load', () => oldLink.remove(), { once: true });
          oldLink.parentNode?.insertBefore(next, oldLink.nextSibling);
        }
        return links.length;
      },
    });
    return Number(results?.[0]?.result || 0);
  } catch {
    return 0;
  }
}

async function reloadMatchingTabs(siteKey = '', publicationId = '', rev = '', { cssOnly = false, changedUrls = [] } = {}) {
  const origins = new Set();
  for (const s of mountedSites) {
    if (siteKey && s.siteKey !== siteKey) continue;
    const o = originOf(s.url);
    if (o) origins.add(o);
  }
  const tabs = await chrome.tabs.query({});
  let reloaded = 0;
  let hmrSwapped = 0;
  for (const tab of tabs) {
    if (!tab.id || !tab.url) continue;
    const o = originOf(tab.url);
    if (!origins.size || origins.has(o)) {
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
  }
  if (siteKey && reloaded > 0) {
    void daemonFetch('/v1/sites/publication-loaded', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteKey, publicationId, rev, reloaded, hmrCss: hmrSwapped > 0 }),
    }, LOOKUP_TIMEOUT_MS).catch(() => {});
  }
}

function startSseLoop() {
  if (sseAbort) { try { sseAbort.abort(); } catch {} }
  sseAbort = new AbortController();
  const signal = sseAbort.signal;

  void (async () => {
    try {
      const resp = await fetch(`${daemonBase}/v1/events`, { headers: authHeaders(), signal });
      if (!resp.ok || !resp.body) return;
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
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
          if (['push_published', 'preview_updated', 'preview_cleared', 'site_toggled'].includes(evName)) {
            let parsed = {};
            try { parsed = JSON.parse(dataStr); } catch {}
            await refreshStatus();
            if (!killSwitch) {
              await reloadMatchingTabs(parsed.siteKey || '', parsed.publicationId || '', parsed.rev || '', {
                cssOnly: Boolean(parsed.cssOnly),
                changedUrls: Array.isArray(parsed.changedUrls) ? parsed.changedUrls : [],
              });
            }
          } else if (['site_captured', 'site_healed', 'site_drift_detected'].includes(evName)) {
            await refreshStatus();
          }
        }
      }
    } catch {}
  })();
}

// CDP Fetch response interception in `debugger` mode
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Fetch.requestPaused' || !attachedTabs.has(source.tabId)) return;
  void handlePausedFetch(source, params);
});

chrome.debugger.onDetach.addListener(({ tabId }) => {
  attachedTabs.delete(tabId);
});

async function handlePausedFetch(source, event) {
  const { requestId, request, responseStatusCode, responseHeaders = [] } = event;
  const reqUrl = request?.url || '';
  const send = (m, p = {}) => chrome.debugger.sendCommand(source, m, p);
  const continueResp = () => send('Fetch.continueResponse', { requestId }).catch(() => {});

  try {
    const resp = await daemonFetch(`/v1/override?url=${encodeURIComponent(reqUrl)}`, { cache: 'no-store' }, LOOKUP_TIMEOUT_MS);
    if (!resp.ok) { await continueResp(); return; }
    const ov = await resp.json();

    if (ov?.hit && typeof ov.body === 'string') {
      const headers = responseHeaders.filter((h) => {
        const l = String(h?.name || '').toLowerCase();
        return !STRIP_HEADERS.has(l) && !CSP_HEADERS.has(l);
      });
      if (ov.contentType) {
        const idx = headers.findIndex((h) => String(h.name || '').toLowerCase() === 'content-type');
        if (idx >= 0) headers[idx] = { name: 'Content-Type', value: ov.contentType };
        else headers.push({ name: 'Content-Type', value: ov.contentType });
      }
      headers.push({ name: 'Cache-Control', value: 'no-store' });
      headers.push({ name: 'X-Sliverback-Override', value: '1' });
      await send('Fetch.fulfillRequest', {
        requestId,
        responseCode: responseStatusCode || 200,
        responseHeaders: headers,
        body: encodeBase64Utf8(ov.body),
      });
      return;
    }

    const ct = (responseHeaders.find((h) => String(h?.name || '').toLowerCase() === 'content-type')?.value || '');
    const hasHtmlPatch = (Array.isArray(ov?.stripSriUrls) && ov.stripSriUrls.length) || (Array.isArray(ov?.inlinePatches) && ov.inlinePatches.length);
    if (hasHtmlPatch && /^(?:text\/html|application\/xhtml\+xml)\b/i.test(ct)) {
      const bodyRes = await send('Fetch.getResponseBody', { requestId });
      const rawHtml = bodyRes.base64Encoded ? decodeBase64Utf8(bodyRes.body || '') : String(bodyRes.body || '');
      if (rawHtml.length <= MAX_FILTER_BYTES) {
        const cleaned = stripSriAttributes(rawHtml, ov.stripSriUrls || [], ov.inlinePatches || []);
        const headers = responseHeaders.filter((h) => {
          const l = String(h?.name || '').toLowerCase();
          return !STRIP_HEADERS.has(l) && !CSP_HEADERS.has(l);
        });
        await send('Fetch.fulfillRequest', {
          requestId,
          responseCode: responseStatusCode || 200,
          responseHeaders: headers,
          body: encodeBase64Utf8(cleaned),
        });
        return;
      }
    }

    await continueResp();
  } catch {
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
    return snap;
  } finally {
    if (!already) await chrome.debugger.detach(target).catch(() => {});
  }
}

chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId !== 0) return;
  chrome.tabs.get(details.tabId).then((tab) => syncTabAttachment({ ...tab, pendingUrl: details.url })).catch(() => {});
});

chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (change.url || change.status === 'loading') void syncTabAttachment(tab).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  (async () => {
    if (msg?.type === 'GET_STATE') {
      const st = await refreshStatus();
      return {
        ok: true,
        connected: st.ok,
        daemonBase,
        hasToken: Boolean(daemonToken),
        deliveryMode,
        proxyPort,
        killSwitch,
        sites: mountedSites,
        attachedTabs: attachedTabs.size,
      };
    }
    if (msg?.type === 'SAVE_CONFIG') {
      daemonBase = normalizeDaemonBase(msg.daemonBase);
      if (typeof msg.daemonToken === 'string' && msg.daemonToken.trim()) daemonToken = msg.daemonToken.trim();
      if (msg.deliveryMode === 'proxy' || msg.deliveryMode === 'debugger') deliveryMode = msg.deliveryMode;
      if (Number(msg.proxyPort) > 0) proxyPort = Number(msg.proxyPort);
      killSwitch = Boolean(msg.killSwitch);
      await chrome.storage.local.set({ daemonBase, daemonToken, deliveryMode, proxyPort, killSwitch });
      startSseLoop();
      const st = await refreshStatus();
      return { ok: st.ok, connected: st.ok, deliveryMode, proxyPort, sites: mountedSites };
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
      const data = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
      await refreshStatus();
      return data;
    }
    if (msg?.type === 'TOGGLE_SITE') {
      const resp = await daemonFetch('/v1/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey: msg.siteKey, enabled: msg.enabled }),
      });
      const data = await resp.json().catch(() => ({ ok: false }));
      await refreshStatus();
      return data;
    }
    if (msg?.type === 'HEAL_SITE') {
      const resp = await daemonFetch('/v1/heal-site', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey: msg.siteKey }),
      }, 120_000);
      const data = await resp.json().catch(() => ({ ok: false }));
      await refreshStatus();
      return data;
    }
    return { ok: false, error: 'unknown_message' };
  })().then(respond, (err) => respond({ ok: false, error: String(err?.message || err) }));
  return true;
});

void loadConfig().then(() => {
  void refreshStatus();
  startSseLoop();
});

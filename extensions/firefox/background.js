/**
 * Sliverback Standalone Firefox WebExtension Background Controller.
 *
 * Uses Firefox's native `browser.webRequest.filterResponseData` API to synchronously rewrite
 * live HTML, JS, CSS, and XHR responses directly from the local `sliverback` daemon:
 *   - Zero proxy, zero TLS cert, zero debugger banner, full DevTools compatibility.
 *   - Strictly scoped CSP relaxation & HTML SRI stripping ONLY on mounted origins.
 *   - Bearer token authentication (`X-Sliverback-Token`) + SSE live-reload on `git push`.
 */

const DEFAULT_DAEMON = 'http://127.0.0.1:47821';
const LOOKUP_TIMEOUT_MS = 3000;
const API_TIMEOUT_MS = 30000;
const MAX_FILTER_BYTES = 10 * 1024 * 1024;

let daemonBase = DEFAULT_DAEMON;
let daemonToken = '';
let killSwitch = false;
let mountedSites = [];
let enabledOrigins = new Set();
let sseSource = null;
const pendingRequests = new Map();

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

function buildAuthHeaders(extra = {}) {
  const headers = new Headers(extra);
  if (daemonToken) {
    headers.set('Authorization', `Bearer ${daemonToken}`);
    headers.set('X-Sliverback-Token', daemonToken);
  }
  return headers;
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(new Error(`timeout_${ms}ms`)), ms);
  return ctrl.signal;
}

async function daemonFetch(urlPath, init = {}, timeoutMs = API_TIMEOUT_MS) {
  return fetch(`${daemonBase}${urlPath}`, {
    ...init,
    headers: buildAuthHeaders(init.headers),
    signal: init.signal || timeoutSignal(timeoutMs),
  });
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

function getHeader(headers, name) {
  const lower = name.toLowerCase();
  for (const h of headers || []) {
    if (String(h?.name || '').toLowerCase() === lower) return String(h.value || '');
  }
  return '';
}

function parseCharset(contentType) {
  const m = String(contentType || '').match(/;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i);
  const candidate = ((m && (m[1] || m[2] || m[3])) || '').trim();
  if (!candidate) return 'utf-8';
  try { new TextDecoder(candidate); return candidate; } catch { return 'utf-8'; }
}

async function loadConfig() {
  try {
    const stored = await browser.storage.local.get(['daemonBase', 'daemonToken', 'killSwitch']);
    if (stored?.daemonBase) daemonBase = normalizeDaemonBase(stored.daemonBase);
    if (typeof stored?.daemonToken === 'string') daemonToken = stored.daemonToken.trim();
    killSwitch = Boolean(stored?.killSwitch);
  } catch {}
}

async function refreshStatus() {
  try {
    const resp = await daemonFetch('/v1/status', { cache: 'no-store' }, LOOKUP_TIMEOUT_MS);
    if (!resp.ok) return { ok: false, status: resp.status };
    const data = await resp.json();
    mountedSites = Array.isArray(data.sites) ? data.sites : [];
    const nextOrigins = new Set();
    for (const s of mountedSites) {
      if (!s.enabled) continue;
      for (const raw of [s.url, ...(s.assetOrigins || []), ...(s.overrideUrls || [])]) {
        if (!raw) continue;
        try { nextOrigins.add(new URL(raw).origin); } catch {}
      }
    }
    enabledOrigins = nextOrigins;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function hotSwapCssInTab(tabId, changedUrls) {
  if (!browser.tabs?.executeScript && !browser.scripting?.executeScript) return 0;
  const code = `(() => {
    const targets = ${JSON.stringify(changedUrls || [])};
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
  })()`;
  try {
    if (browser.tabs?.executeScript) {
      const [count] = await browser.tabs.executeScript(tabId, { code });
      return Number(count || 0);
    }
  } catch {}
  return 0;
}

async function reloadMatchingTabs(siteKey = '', publicationId = '', rev = '', { cssOnly = false, changedUrls = [] } = {}) {
  const targetOrigins = new Set();
  for (const s of mountedSites) {
    if (siteKey && s.siteKey !== siteKey) continue;
    if (s.url) {
      try { targetOrigins.add(new URL(s.url).origin); } catch {}
    }
  }
  const tabs = await browser.tabs.query({});
  let reloaded = 0;
  let hmrSwapped = 0;
  for (const tab of tabs) {
    if (!tab.id || !tab.url) continue;
    try {
      const orig = new URL(tab.url).origin;
      if (!targetOrigins.size || targetOrigins.has(orig)) {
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
      }
    } catch {}
  }
  if (siteKey && reloaded > 0) {
    void daemonFetch('/v1/sites/publication-loaded', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteKey, publicationId, rev, reloaded, hmrCss: hmrSwapped > 0 }),
    }, LOOKUP_TIMEOUT_MS).catch(() => {});
  }
}

function connectSse() {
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
  es.addEventListener('push_published', onUpdate);
  es.addEventListener('preview_updated', onUpdate);
  es.addEventListener('preview_cleared', onUpdate);
  es.addEventListener('site_toggled', onUpdate);
  es.addEventListener('site_captured', () => void refreshStatus());
  es.addEventListener('site_healed', () => void refreshStatus());
  es.onerror = () => {
    try { es.close(); } catch {}
    if (sseSource === es) sseSource = null;
    setTimeout(connectSse, 3000);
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

// Synchronous response-body rewriting via Firefox native StreamFilter
browser.webRequest.onBeforeRequest.addListener(
  (details) => {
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
        /^(?:text\/html|application\/xhtml\+xml)\b/i.test(state.contentType || (details.type === 'main_frame' ? 'text/html' : ''))
      ) {
        const decoder = new TextDecoder(parseCharset(state.contentType));
        const html = decoder.decode(combined);
        const cleaned = stripSriAttributes(html, ov.stripSriUrls || [], ov.inlinePatches || []);
        filter.write(encoder.encode(cleaned));
        filter.close();
        return;
      }

      filter.write(combined);
      filter.close();
    };

    filter.onerror = () => {
      pendingRequests.delete(details.requestId);
    };
    return {};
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
      if (idx >= 0) filtered[idx] = { name: 'Content-Type', value: ov.contentType };
      else filtered.push({ name: 'Content-Type', value: ov.contentType });
    }
    return { responseHeaders: filtered };
  },
  { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'script', 'stylesheet', 'xmlhttprequest'] },
  ['blocking', 'responseHeaders'],
);

browser.runtime.onMessage.addListener(async (msg) => {
  if (msg?.type === 'GET_STATE') {
    const st = await refreshStatus();
    return {
      ok: true,
      connected: st.ok,
      daemonBase,
      hasToken: Boolean(daemonToken),
      killSwitch,
      sites: mountedSites,
      sourcemedic: st.data?.sourcemedic || null,
    };
  }
  if (msg?.type === 'SAVE_CONFIG') {
    daemonBase = normalizeDaemonBase(msg.daemonBase);
    daemonToken = String(msg.daemonToken || '').trim();
    killSwitch = Boolean(msg.killSwitch);
    await browser.storage.local.set({ daemonBase, daemonToken, killSwitch });
    connectSse();
    const st = await refreshStatus();
    return { ok: st.ok, connected: st.ok, daemonBase, sites: mountedSites };
  }
  if (msg?.type === 'MOUNT_URL') {
    const resp = await daemonFetch('/v1/capture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: msg.url, heal: Boolean(msg.heal) }),
    });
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
});

void loadConfig().then(() => {
  void refreshStatus();
  connectSse();
});

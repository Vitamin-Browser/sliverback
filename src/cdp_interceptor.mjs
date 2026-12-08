/**
 * Shared Chrome DevTools Protocol (CDP) Live Override Interceptor (`cdp_interceptor.mjs`).
 *
 * Used by BOTH:
 *   - `managed_session.mjs` (`sliverback open` — persistent managed Chrome/Chromium window)
 *   - `chrome_attach.mjs`   (`sliverback attach` — Path 1: attach to user's running Chrome 144+)
 *
 * Real-world capabilities:
 *   - Scopes `Fetch.enable` patterns strictly to mounted, enabled origins (zero overhead on unmounted tabs).
 *   - Disables HTTP cache & bypasses Service Workers (`Network.setCacheDisabled` + `setBypassServiceWorker`).
 *   - Strips `integrity="..."` SRI attributes, strips `<meta CSP>`, and surgically splices inline `<script>`
 *     edits into live fresh server HTML while preserving per-request CSP nonces and SSR hydration data.
 *   - Tracks dynamically loaded chunks (`Debugger.scriptParsed`) + exposes `captureActivePage()` to snapshot
 *     already-logged-in, auth-gated, and lazy-loaded SPA routes straight from the open browser.
 *   - Streams live `Runtime.exceptionThrown` and `Runtime.consoleAPICalled` (errors + SSR hydration warnings)
 *     to the daemon's `/v1/telemetry` log ring buffer.
 *   - Injects an optional, dismissible closed Shadow DOM status pill (`showPill: true`) bound securely via
 *     `Runtime.addBinding` (zero bearer tokens ever exposed to page JS).
 */

import { rewriteHtmlForOverrides } from './sliverback_daemon.mjs';

const STRIP_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'etag', 'last-modified']);
const CSP_HEADERS = new Set(['content-security-policy', 'content-security-policy-report-only']);
const HYDRATION_RE = /hydration|did not match|minified react error #(418|423|425)|mismatch/i;

function isHtmlHeader(headers = []) {
  for (const h of headers) {
    if (String(h?.name || '').toLowerCase() === 'content-type') {
      return /^(?:text\/html|application\/xhtml\+xml)\b/i.test(String(h.value || '').trim());
    }
  }
  return false;
}

function buildFulfillHeaders(origHeaders = [], { contentType = '', relaxCsp = false } = {}) {
  const out = [];
  let hasCt = false;
  for (const h of origHeaders || []) {
    const name = String(h?.name || '');
    const lower = name.toLowerCase();
    if (!name || STRIP_HEADERS.has(lower)) continue;
    if (relaxCsp && CSP_HEADERS.has(lower)) continue;
    if (lower === 'content-type' && contentType) {
      out.push({ name: 'Content-Type', value: contentType });
      hasCt = true;
    } else {
      out.push({ name, value: String(h.value ?? '') });
    }
  }
  if (contentType && !hasCt) out.push({ name: 'Content-Type', value: contentType });
  out.push({ name: 'Cache-Control', value: 'no-store, max-age=0' });
  out.push({ name: 'X-Sliverback-Override', value: '1' });
  return out;
}

function escapeFetchPattern(origin) {
  return String(origin || '').replace(/[\\*?]/g, '\\$&');
}

function buildCornerPillScript(siteInfoByOrigin) {
  return `(() => {
    const sites = ${JSON.stringify(siteInfoByOrigin)};
    const info = sites[location.origin];
    if (!info || window !== window.top) return;
    const mount = () => {
      if (document.getElementById('__sliverback_pill_host')) return;
      const host = document.createElement('div');
      host.id = '__sliverback_pill_host';
      host.style.cssText = 'position:fixed;bottom:12px;right:12px;z-index:2147483647;pointer-events:auto;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:999px;background:rgba(15,17,21,0.92);color:#e6e9ef;font:12px/1.2 system-ui,-apple-system,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,0.35);border:1px solid rgba(255,255,255,0.14);backdrop-filter:blur(8px);';
      const dot = document.createElement('span');
      dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:' + (info.enabled ? '#34d399' : '#f59e0b') + ';display:inline-block;';
      const label = document.createElement('span');
      const revTxt = info.rev ? ('rev ' + String(info.rev).slice(0, 7)) : 'mounted';
      label.textContent = 'Sliverback · ' + revTxt + ' (' + (info.overrideCount || 0) + ' overrides)';
      const toggleBtn = document.createElement('button');
      toggleBtn.textContent = info.enabled ? 'Pause' : 'Resume';
      toggleBtn.style.cssText = 'background:#272d3d;color:#e6e9ef;border:0;border-radius:6px;padding:3px 7px;font:inherit;cursor:pointer;';
      toggleBtn.onclick = () => {
        if (typeof window.__sliverbackPillAction === 'function') {
          window.__sliverbackPillAction(JSON.stringify({ action: 'toggle', siteKey: info.siteKey, enabled: !info.enabled }));
        }
      };
      const closeBtn = document.createElement('button');
      closeBtn.textContent = '×';
      closeBtn.setAttribute('aria-label', 'Dismiss Sliverback indicator');
      closeBtn.style.cssText = 'background:transparent;color:#9ca3af;border:0;padding:0 2px;font-size:15px;cursor:pointer;line-height:1;';
      closeBtn.onclick = () => host.remove();
      wrap.append(dot, label, toggleBtn, closeBtn);
      shadow.appendChild(wrap);
      (document.body || document.documentElement).appendChild(host);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
  })();`;
}

/**
 * Low-level CDP WebSocket client supporting flattened multi-session multiplexing.
 */
export class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.closeListeners = new Set();
    this.closed = false;
  }

  async connect(timeoutMs = 10_000) {
    if (typeof globalThis.WebSocket !== 'function') {
      throw new Error('Node 22+ built-in WebSocket is required for CDP interception.');
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error(`CDP connect timed out: ${this.wsUrl}`));
      }, timeoutMs);

      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (ev) => { clearTimeout(timer); reject(new Error(ev?.message || `CDP WebSocket error: ${this.wsUrl}`)); }, { once: true });
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(String(ev.data || '')); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          else res(msg.result || {});
        } else if (msg.method) {
          for (const fn of this.eventListeners) {
            try { fn(msg); } catch {}
          }
        }
      });
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const { reject: rej } of this.pending.values()) rej(new Error('CDP WebSocket closed'));
        this.pending.clear();
        for (const fn of this.closeListeners) { try { fn(); } catch {} }
      });
    });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 15_000) {
    if (!this.ws || this.closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onClose(fn) {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
  }
}

/**
 * Attach live Sliverback response interception + SSE auto-reload + dynamic script tracking +
 * live console/exception telemetry + optional Shadow DOM corner pill onto a CDP WebSocket.
 */
export async function attachSliverbackCdp({
  wsUrl,
  daemonUrl = 'http://127.0.0.1:47821',
  daemonToken = '',
  lookupOverride = null,
  listMountedOrigins = null,
  scopeToMountedOrigins = true,
  autoReload = true,
  showPill = false,
  onLog = () => {},
} = {}) {
  const cdp = new CdpConnection(wsUrl);
  await cdp.connect();

  const isBrowserEndpoint = /\/devtools\/browser\//i.test(wsUrl);
  const attachedSessions = new Map(); // sessionId -> { targetId, url, type, pillScriptId }
  const armPromises = new Map();
  const parsedScriptsBySession = new Map(); // sessionId -> Map<url, scriptId>
  let mountedOrigins = new Set();
  let siteInfoByOrigin = Object.create(null); // origin -> { siteKey, enabled, rev, overrideCount }
  let activePatternsKey = '';
  let sseController = null;
  let stopped = false;

  const stats = {
    pausedRequests: 0,
    overriddenResponses: 0,
    sriStrippedResponses: 0,
    inlineSplicedResponses: 0,
    reloads: 0,
    telemetryEvents: 0,
  };

  const authHeaders = () => {
    const h = {};
    if (daemonToken) {
      h['X-Sliverback-Token'] = daemonToken;
      h['Authorization'] = `Bearer ${daemonToken}`;
    }
    return h;
  };

  function postTelemetry(event) {
    stats.telemetryEvents++;
    onLog({ event: 'browser_telemetry', ...event });
    if (!daemonUrl) return;
    void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(1500),
    }).catch(() => {});
  }

  function siteKeyForUrl(urlStr) {
    try {
      const orig = new URL(urlStr).origin;
      return siteInfoByOrigin[orig]?.siteKey || '';
    } catch {
      return '';
    }
  }

  async function refreshMountedOrigins() {
    if (!scopeToMountedOrigins && !showPill) return [];
    const next = new Set();
    const nextInfo = Object.create(null);
    if (typeof listMountedOrigins === 'function') {
      try {
        for (const o of (await listMountedOrigins()) || []) {
          if (o) next.add(new URL(o).origin);
        }
      } catch {}
    } else if (!lookupOverride && daemonUrl) {
      try {
        const resp = await fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/status`, {
          headers: authHeaders(),
          signal: AbortSignal.timeout(2500),
        });
        if (resp.ok) {
          const data = await resp.json();
          for (const site of data.sites || []) {
            const raw = site.origin || site.url;
            if (!raw) continue;
            try {
              const orig = new URL(raw).origin;
              nextInfo[orig] = {
                siteKey: site.siteKey,
                enabled: site.enabled !== false,
                rev: site.latestPush || site.latestUpstream || '',
                overrideCount: Number(site.overrideCount || 0),
              };
              if (site.enabled !== false) next.add(orig);
            } catch {}
          }
        }
      } catch {}
    }
    mountedOrigins = next;
    siteInfoByOrigin = nextInfo;
    return [...mountedOrigins].sort();
  }

  function currentFetchPatterns() {
    if (!scopeToMountedOrigins || (lookupOverride && !listMountedOrigins)) {
      return [{ urlPattern: '*', requestStage: 'Response' }];
    }
    if (!mountedOrigins.size) return [];
    return [...mountedOrigins].sort().map((orig) => ({
      urlPattern: `${escapeFetchPattern(orig)}/*`,
      requestStage: 'Response',
    }));
  }

  async function syncSessionPill(sessionKey) {
    if (!showPill) return;
    const info = attachedSessions.get(sessionKey);
    if (!info || info.type !== 'page') return;
    const sid = sessionKey === '__root__' ? undefined : sessionKey;
    try {
      if (info.pillScriptId) {
        await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: info.pillScriptId }, sid).catch(() => {});
        info.pillScriptId = null;
      }
      if (Object.keys(siteInfoByOrigin).length) {
        const res = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
          source: buildCornerPillScript(siteInfoByOrigin),
        }, sid);
        info.pillScriptId = res?.identifier || null;
      }
    } catch {}
  }

  async function syncSessionFetch(sessionId) {
    const sid = sessionId === '__root__' ? undefined : sessionId;
    const patterns = currentFetchPatterns();
    try {
      if (patterns.length) {
        await cdp.send('Fetch.enable', { patterns }, sid);
      } else {
        await cdp.send('Fetch.disable', {}, sid).catch(() => {});
      }
    } catch {}
  }

  async function syncAllSessionsFetch() {
    await refreshMountedOrigins();
    const patterns = currentFetchPatterns();
    const nextKey = JSON.stringify({ patterns, pills: showPill ? siteInfoByOrigin : null });
    if (nextKey === activePatternsKey) return;
    activePatternsKey = nextKey;
    await Promise.all([...attachedSessions.keys()].map(async (sid) => {
      await syncSessionFetch(sid);
      await syncSessionPill(sid);
    }));
  }

  async function resolveOverride(reqUrl) {
    if (typeof lookupOverride === 'function') {
      const hit = await lookupOverride(reqUrl);
      if (!hit) return null;
      if (hit.passthroughHtmlSriStrip) {
        return {
          hit: false,
          stripSriUrls: hit.modifiedUrls || [],
          ...(hit.inlinePatches ? { inlinePatches: hit.inlinePatches } : {}),
          relaxCsp: true,
        };
      }
      return { hit: true, ...hit, relaxCsp: true };
    }
    try {
      const resp = await fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/override?url=${encodeURIComponent(reqUrl)}`, {
        headers: authHeaders(),
        signal: AbortSignal.timeout(2500),
      });
      if (!resp.ok) return null;
      return await resp.json();
    } catch {
      return null;
    }
  }

  async function handleRequestPaused(sessionId, params) {
    const { requestId, request, responseStatusCode, responseHeaders } = params;
    const reqUrl = request?.url || '';
    const isResponseStage = typeof responseStatusCode === 'number';
    stats.pausedRequests++;

    const passThrough = async () => {
      try {
        if (isResponseStage) {
          await cdp.send('Fetch.continueResponse', { requestId }, sessionId);
        } else {
          await cdp.send('Fetch.continueRequest', { requestId }, sessionId);
        }
      } catch {}
    };

    if (!/^https?:\/\//i.test(reqUrl)) {
      await passThrough();
      return;
    }

    try {
      const ov = await resolveOverride(reqUrl);
      if (!ov) {
        await passThrough();
        return;
      }

      if (ov.hit && typeof ov.body === 'string') {
        const headers = buildFulfillHeaders(responseHeaders, {
          contentType: ov.contentType || '',
          relaxCsp: ov.relaxCsp !== false,
        });
        await cdp.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: isResponseStage ? responseStatusCode : 200,
          responseHeaders: headers,
          body: Buffer.from(ov.body, 'utf8').toString('base64'),
        }, sessionId);
        stats.overriddenResponses++;
        if (ov.hashFallback) {
          postTelemetry({
            siteKey: ov.siteKey || siteKeyForUrl(reqUrl),
            level: 'info',
            kind: 'hash_fallback',
            url: reqUrl,
            message: `Matched content-hashed asset ${reqUrl} via stem fallback from ${ov.matchedFromUrl}`,
          });
        }
        onLog({ event: 'override_applied', url: reqUrl, virtualPath: ov.virtualPath || '', hashFallback: Boolean(ov.hashFallback) });
        return;
      }

      const hasSri = Array.isArray(ov.stripSriUrls) && ov.stripSriUrls.length > 0;
      const hasInline = Array.isArray(ov.inlinePatches) && ov.inlinePatches.length > 0;
      if (isResponseStage && (hasSri || hasInline) && isHtmlHeader(responseHeaders)) {
        const bodyRes = await cdp.send('Fetch.getResponseBody', { requestId }, sessionId);
        const rawHtml = bodyRes.base64Encoded
          ? Buffer.from(bodyRes.body || '', 'base64').toString('utf8')
          : String(bodyRes.body || '');
        const cleanedHtml = rewriteHtmlForOverrides(rawHtml, new Set(ov.stripSriUrls || []), {
          stripMetaCsp: true,
          inlinePatches: ov.inlinePatches || [],
        });
        const headers = buildFulfillHeaders(responseHeaders, { relaxCsp: true });
        await cdp.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: responseStatusCode,
          responseHeaders: headers,
          body: Buffer.from(cleanedHtml, 'utf8').toString('base64'),
        }, sessionId);
        if (hasSri) stats.sriStrippedResponses++;
        if (hasInline) stats.inlineSplicedResponses++;
        onLog({ event: hasInline ? 'html_inline_spliced' : 'html_sri_stripped', url: reqUrl });
        return;
      }

      await passThrough();
    } catch {
      await passThrough();
    }
  }

  async function armSession(sessionId, targetInfo = {}) {
    const key = sessionId || '__root__';
    if (armPromises.has(key)) return armPromises.get(key);
    const entry = {
      targetId: targetInfo.targetId || 'page',
      url: targetInfo.url || '',
      type: targetInfo.type || 'page',
      pillScriptId: null,
    };
    attachedSessions.set(key, entry);
    parsedScriptsBySession.set(key, new Map());

    const promise = (async () => {
      try {
        await cdp.send('Page.enable', {}, sessionId).catch(() => {});
        await cdp.send('Runtime.enable', {}, sessionId).catch(() => {});
        await cdp.send('Debugger.enable', {}, sessionId).catch(() => {});
        await cdp.send('Debugger.setSkipAllPauses', { skip: true }, sessionId).catch(() => {});
        await cdp.send('Network.enable', {}, sessionId).catch(() => {});
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }, sessionId).catch(() => {});
        await cdp.send('Network.setBypassServiceWorker', { bypass: true }, sessionId).catch(() => {});
        if (showPill && entry.type === 'page') {
          await cdp.send('Runtime.addBinding', { name: '__sliverbackPillAction' }, sessionId).catch(() => {});
          await syncSessionPill(key);
        }
        await syncSessionFetch(key);
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      } catch {
        attachedSessions.delete(key);
        armPromises.delete(key);
        parsedScriptsBySession.delete(key);
      }
    })();
    armPromises.set(key, promise);
    return promise;
  }

  cdp.onEvent((msg) => {
    const key = msg.sessionId || '__root__';
    if (msg.method === 'Fetch.requestPaused') {
      void handleRequestPaused(msg.sessionId, msg.params);
    } else if (msg.method === 'Debugger.scriptParsed') {
      const url = String(msg.params?.url || '');
      const scriptId = msg.params?.scriptId;
      if (scriptId && /^https?:\/\//i.test(url)) {
        if (!parsedScriptsBySession.has(key)) parsedScriptsBySession.set(key, new Map());
        parsedScriptsBySession.get(key).set(url, scriptId);
      }
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const det = msg.params?.exceptionDetails || {};
      const text = det.exception?.description || det.text || 'Uncaught exception';
      const pageUrl = attachedSessions.get(key)?.url || det.url || '';
      postTelemetry({
        siteKey: siteKeyForUrl(pageUrl),
        level: 'error',
        kind: 'exception',
        message: String(text),
        url: pageUrl,
      });
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      const type = String(msg.params?.type || '');
      const text = (msg.params?.args || []).map((a) => (a.value !== undefined ? String(a.value) : (a.description || ''))).join(' ').trim();
      const pageUrl = attachedSessions.get(key)?.url || '';
      if (text && (type === 'error' || (type === 'warning' && HYDRATION_RE.test(text)))) {
        postTelemetry({
          siteKey: siteKeyForUrl(pageUrl),
          level: type === 'error' ? 'error' : 'warning',
          kind: 'console_error',
          message: text,
          url: pageUrl,
        });
      }
    } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__sliverbackPillAction') {
      let payload = null;
      try { payload = JSON.parse(msg.params.payload || '{}'); } catch {}
      if (payload?.action === 'toggle' && payload.siteKey && daemonUrl) {
        void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ siteKey: payload.siteKey, enabled: Boolean(payload.enabled) }),
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      }
    } else if (msg.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = msg.params || {};
      if (targetInfo && ['page', 'iframe', 'worker', 'service_worker'].includes(targetInfo.type)) {
        void armSession(sessionId, targetInfo);
      } else if (sessionId) {
        void cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      }
    } else if (msg.method === 'Target.detachedFromTarget') {
      attachedSessions.delete(msg.params?.sessionId);
      armPromises.delete(msg.params?.sessionId);
      parsedScriptsBySession.delete(msg.params?.sessionId);
    } else if (msg.method === 'Page.frameNavigated' && !msg.params?.frame?.parentId) {
      const entry = attachedSessions.get(key);
      if (entry) entry.url = msg.params.frame.url;
      parsedScriptsBySession.set(key, new Map());
    }
  });

  await refreshMountedOrigins();
  activePatternsKey = JSON.stringify({ patterns: currentFetchPatterns(), pills: showPill ? siteInfoByOrigin : null });

  if (isBrowserEndpoint) {
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    const { targetInfos } = await cdp.send('Target.getTargets');
    for (const info of targetInfos || []) {
      if (info.type === 'page') {
        try {
          const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: info.targetId, flatten: true });
          await armSession(sessionId, info);
        } catch {}
      }
    }
  } else {
    await armSession(undefined, { type: 'page' });
  }

  /**
   * Snapshot an open, already-logged-in page directly over CDP — capturing its live DOM,
   * inline scripts, static `<script src>` assets, ALL dynamically loaded same-origin chunks
   * (via `Debugger.scriptParsed` + `Debugger.getScriptSource`), and stylesheets!
   */
  async function captureActivePage({ sessionId = '', urlFilter = '' } = {}) {
    let targetKey = sessionId;
    if (!targetKey) {
      for (const [sid, info] of attachedSessions.entries()) {
        if (info.type !== 'page') continue;
        if (urlFilter && !String(info.url || '').includes(urlFilter)) continue;
        if (/^https?:\/\//i.test(info.url || '')) { targetKey = sid; break; }
      }
    }
    if (!targetKey) throw new Error('No open HTTP(S) page tab found to capture.');
    const sid = targetKey === '__root__' ? undefined : targetKey;

    const evalRes = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `(async () => {
        const origin = location.origin;
        const scripts = [...document.scripts].map(s => ({ src: s.src || '', inline: !s.src, code: s.src ? '' : s.textContent }));
        const styleHrefs = [...document.querySelectorAll('link[rel~="stylesheet"][href]')].map(l => l.href);
        const styles = [];
        for (const href of styleHrefs) {
          try {
            if (new URL(href).origin !== origin) continue;
            const r = await fetch(href, { credentials: 'include' });
            if (r.ok) styles.push({ url: href, code: await r.text() });
          } catch {}
        }
        return JSON.stringify({
          url: location.href,
          origin,
          title: document.title,
          html: document.documentElement.outerHTML,
          scripts,
          styles,
        });
      })()`,
    }, sid);
    const snap = JSON.parse(evalRes?.result?.value || '{}');
    if (!snap.url) throw new Error('Failed to evaluate active page DOM.');

    const pageOrigin = snap.origin || new URL(snap.url).origin;
    const scriptsByUrl = new Map();
    const inlineScripts = [];
    for (const sc of snap.scripts || []) {
      if (sc.inline) inlineScripts.push(sc);
      else if (sc.src) scriptsByUrl.set(sc.src, { src: sc.src, code: sc.code || '' });
    }

    // 1. Fill external scripts + dynamically loaded chunks via Debugger.getScriptSource!
    let dynamicChunksCount = 0;
    const parsedMap = parsedScriptsBySession.get(targetKey) || new Map();
    for (const [scriptUrl, scriptId] of parsedMap.entries()) {
      try {
        if (new URL(scriptUrl).origin !== pageOrigin) continue;
      } catch { continue; }
      const wasDynamic = !scriptsByUrl.has(scriptUrl);
      try {
        const { scriptSource } = await cdp.send('Debugger.getScriptSource', { scriptId }, sid);
        if (typeof scriptSource === 'string' && scriptSource.trim()) {
          scriptsByUrl.set(scriptUrl, { src: scriptUrl, code: scriptSource, dynamic: wasDynamic });
          if (wasDynamic) dynamicChunksCount++;
        }
      } catch {}
    }

    // 2. Fallback via Page.getResourceTree / Page.getResourceContent for any script still missing source
    const missing = [...scriptsByUrl.values()].filter((s) => !s.code);
    if (missing.length) {
      try {
        const { frameTree } = await cdp.send('Page.getResourceTree', {}, sid);
        for (const sc of missing) {
          try {
            const res = await cdp.send('Page.getResourceContent', { frameId: frameTree.frame.id, url: sc.src }, sid);
            sc.code = res.base64Encoded ? Buffer.from(res.content, 'base64').toString('utf8') : res.content;
          } catch {}
        }
      } catch {}
    }

    return {
      ok: true,
      url: snap.url,
      title: snap.title || '',
      html: snap.html || '',
      scripts: [...inlineScripts, ...scriptsByUrl.values()],
      styles: snap.styles || [],
      dynamicChunksCount,
      browser: 'sliverback-cdp-live',
    };
  }

  async function reloadTabs({ siteKey = '', origin = '', publicationId = '', rev = '' } = {}) {
    let reloaded = 0;
    for (const [sid, info] of attachedSessions.entries()) {
      if (info.type !== 'page') continue;
      if (origin && info.url && !info.url.startsWith(origin)) continue;
      if (!origin && mountedOrigins.size && info.url && !['about:blank', ''].includes(info.url)) {
        try {
          if (!mountedOrigins.has(new URL(info.url).origin)) continue;
        } catch {}
      }
      try {
        await cdp.send('Page.reload', { ignoreCache: true }, sid === '__root__' ? undefined : sid);
        reloaded++;
      } catch {}
    }
    stats.reloads += reloaded;
    if (daemonUrl && siteKey && reloaded > 0) {
      void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/sites/publication-loaded`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ siteKey, publicationId, rev, reloaded }),
        signal: AbortSignal.timeout(1500),
      }).catch(() => {});
    }
    onLog({ event: 'tabs_reloaded', siteKey, reloaded });
    return reloaded;
  }

  const sleepUnref = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
  if (autoReload && daemonUrl) {
    sseController = new AbortController();
    void (async () => {
      while (!stopped) {
        try {
          const resp = await fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/events`, {
            headers: authHeaders(),
            signal: sseController.signal,
          });
          if (!resp.ok || !resp.body) {
            await sleepUnref(1500);
            continue;
          }
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              let eventName = 'message';
              let dataStr = '';
              for (const line of block.split('\n')) {
                if (line.startsWith('event:')) eventName = line.slice(6).trim();
                else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
              }
              let parsed = {};
              try { parsed = JSON.parse(dataStr); } catch {}
              if (['site_captured', 'site_toggled', 'site_purged', 'push_published', 'preview_updated', 'preview_cleared'].includes(eventName)) {
                await syncAllSessionsFetch();
              }
              if (['push_published', 'preview_updated', 'preview_cleared', 'site_toggled'].includes(eventName)) {
                await reloadTabs({
                  siteKey: parsed.siteKey || '',
                  publicationId: parsed.publicationId || '',
                  rev: parsed.rev || '',
                });
              }
            }
          }
        } catch {
          if (stopped) break;
          await sleepUnref(1500);
        }
      }
    })();
  }

  return {
    cdp,
    wsUrl,
    stats,
    get attachedCount() { return attachedSessions.size; },
    get mountedOrigins() { return [...mountedOrigins]; },
    listTargets: () => [...attachedSessions.entries()].map(([sessionId, info]) => ({ sessionId, ...info })),
    syncMountedOrigins: syncAllSessionsFetch,
    captureActivePage,
    async openTab(url) {
      await syncAllSessionsFetch();
      if (isBrowserEndpoint) {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await armSession(sessionId, { targetId, url, type: 'page' });
        await cdp.send('Page.navigate', { url }, sessionId);
        return { targetId, sessionId, url };
      }
      await cdp.send('Page.navigate', { url });
      return { sessionId: '__root__', url };
    },
    reloadTabs,
    async close() {
      stopped = true;
      try { sseController?.abort(); } catch {}
      cdp.close();
    },
  };
}

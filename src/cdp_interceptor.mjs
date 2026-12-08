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
import { isAllowedAssetOrigin } from './html_assets.mjs';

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
    let state = {
      enabled: Boolean(info.enabled),
      rev: info.rev || '',
      overrideCount: Number(info.overrideCount || 0),
      errorCount: Number(info.errorCount || 0),
      drift: info.drift || null,
    };
    const mount = () => {
      const existing = document.getElementById('__sliverback_pill_host');
      if (existing) {
        if (typeof existing.__sbUpdate === 'function') existing.__sbUpdate(state);
        return;
      }
      const host = document.createElement('div');
      host.id = '__sliverback_pill_host';
      host.style.cssText = 'position:fixed;bottom:12px;right:12px;z-index:2147483647;pointer-events:auto;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;align-items:center;gap:7px;padding:6px 10px;border-radius:999px;background:rgba(15,17,21,0.92);color:#e6e9ef;font:12px/1.2 system-ui,-apple-system,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,0.35);border:1px solid rgba(255,255,255,0.14);backdrop-filter:blur(8px);';
      const dot = document.createElement('span');
      dot.style.cssText = 'width:8px;height:8px;border-radius:50%;display:inline-block;flex-shrink:0;';
      const label = document.createElement('span');
      const driftBadge = document.createElement('span');
      driftBadge.style.cssText = 'display:none;background:rgba(245,158,11,0.18);color:#fbbf24;border:1px solid rgba(245,158,11,0.45);border-radius:999px;padding:2px 7px;font-size:11px;font-weight:600;cursor:help;';
      driftBadge.textContent = 'redeployed';
      const errBtn = document.createElement('button');
      errBtn.type = 'button';
      errBtn.style.cssText = 'display:none;background:#dc2626;color:#fff;border:0;border-radius:999px;padding:2px 7px;font:600 11px/1.2 system-ui,-apple-system,sans-serif;cursor:pointer;';
      errBtn.title = 'Click to copy: sliverback logs ' + info.siteKey;
      errBtn.onclick = () => {
        const cmd = 'sliverback logs ' + info.siteKey;
        try { navigator.clipboard?.writeText(cmd).catch(() => {}); } catch {}
        if (typeof window.__sliverbackPillAction === 'function') {
          window.__sliverbackPillAction(JSON.stringify({ action: 'copy_logs', siteKey: info.siteKey, command: cmd }));
        }
        const prevText = errBtn.textContent;
        errBtn.textContent = 'Copied!';
        setTimeout(() => { errBtn.textContent = prevText; }, 1200);
      };
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.style.cssText = 'background:#272d3d;color:#e6e9ef;border:0;border-radius:6px;padding:3px 7px;font:inherit;cursor:pointer;';
      toggleBtn.onclick = () => {
        if (typeof window.__sliverbackPillAction === 'function') {
          window.__sliverbackPillAction(JSON.stringify({ action: 'toggle', siteKey: info.siteKey, enabled: !state.enabled }));
        }
      };
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.setAttribute('aria-label', 'Dismiss Sliverback indicator');
      closeBtn.style.cssText = 'background:transparent;color:#9ca3af;border:0;padding:0 2px;font-size:15px;cursor:pointer;line-height:1;';
      closeBtn.onclick = () => host.remove();

      const render = () => {
        dot.style.background = state.enabled ? '#34d399' : '#f59e0b';
        const revTxt = state.rev ? ('rev ' + String(state.rev).slice(0, 7)) : 'mounted';
        label.textContent = 'Sliverback · ' + revTxt + ' (' + (state.overrideCount || 0) + ' overrides)';
        toggleBtn.textContent = state.enabled ? 'Pause' : 'Resume';
        if (state.drift && state.drift.detected) {
          driftBadge.style.display = 'inline-block';
          driftBadge.title = state.drift.hint || 'Upstream redeployed — run git pull --rebase';
          host.dataset.sbDrift = '1';
        } else {
          driftBadge.style.display = 'none';
          delete host.dataset.sbDrift;
        }
        if (state.errorCount > 0) {
          errBtn.style.display = 'inline-block';
          errBtn.textContent = state.errorCount + ' err';
          host.dataset.sbErrors = String(state.errorCount);
        } else {
          errBtn.style.display = 'none';
          host.dataset.sbErrors = '0';
        }
      };
      Object.defineProperty(host, '__sbUpdate', {
        enumerable: false,
        value: (patch = {}) => {
          if (typeof patch.enabled === 'boolean') state.enabled = patch.enabled;
          if (patch.rev !== undefined) state.rev = patch.rev;
          if (typeof patch.overrideCount === 'number') state.overrideCount = patch.overrideCount;
          if (typeof patch.errorCount === 'number') state.errorCount = patch.errorCount;
          if (patch.drift !== undefined) state.drift = patch.drift;
          render();
        },
      });
      render();
      wrap.append(dot, label, driftBadge, errBtn, toggleBtn, closeBtn);
      shadow.appendChild(wrap);
      (document.body || document.documentElement).appendChild(host);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
  })();`;
}

function buildCssHotSwapExpression(changedUrls) {
  return `(async () => {
    const targets = ${JSON.stringify(changedUrls || [])};
    const normHash = (p) => p.replace(/([.-])(?=[A-Za-z0-9_-]*\\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{6,}(?=\\.css$)/i, '$1*');
    const matchLink = (href) => {
      if (!href) return false;
      let lu;
      try { lu = new URL(href, location.href); } catch { return false; }
      const lBase = lu.origin + lu.pathname;
      const lStem = lu.origin + normHash(lu.pathname);
      return targets.some((t) => {
        try {
          const tu = new URL(t, location.href);
          if (tu.origin + tu.pathname === lBase) return true;
          const tStem = tu.origin + normHash(tu.pathname);
          return tStem === lStem && tStem.includes('*');
        } catch {
          return href === t || href.split('?')[0] === String(t).split('?')[0];
        }
      });
    };
    const links = [...document.querySelectorAll('link[rel~="stylesheet"][href]')].filter((el) => matchLink(el.href));
    if (!links.length) return 0;
    const stamp = String(Date.now());
    let swapped = 0;
    await Promise.all(links.map((oldLink) => new Promise((resolve) => {
      const next = oldLink.cloneNode(false);
      next.removeAttribute('integrity');
      try {
        const u = new URL(oldLink.href, location.href);
        u.searchParams.set('_sb_hmr', stamp);
        next.href = u.href;
      } catch {
        next.href = oldLink.href + (oldLink.href.includes('?') ? '&' : '?') + '_sb_hmr=' + stamp;
      }
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) {
          oldLink.remove();
          swapped++;
        } else {
          next.remove();
        }
        resolve();
      };
      const timer = setTimeout(() => finish(true), 3000);
      next.addEventListener('load', () => finish(true), { once: true });
      next.addEventListener('error', () => finish(false), { once: true });
      oldLink.parentNode?.insertBefore(next, oldLink.nextSibling);
    })));
    return swapped;
  })()`;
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
  const errorCountsBySite = new Map(); // siteKey -> number
  let mountedOrigins = new Set();
  let siteInfoByOrigin = Object.create(null); // origin -> { siteKey, enabled, rev, overrideCount, drift, errorCount }
  let activePatternsKey = '';
  let sseController = null;
  let stopped = false;

  const stats = {
    pausedRequests: 0,
    overriddenResponses: 0,
    sriStrippedResponses: 0,
    inlineSplicedResponses: 0,
    reloads: 0,
    cssHotSwaps: 0,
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

  function updateSessionPillLive(sessionKey, patch) {
    if (!showPill) return;
    const info = attachedSessions.get(sessionKey);
    if (!info || info.type !== 'page') return;
    const sid = sessionKey === '__root__' ? undefined : sessionKey;
    void cdp.send('Runtime.evaluate', {
      expression: `document.getElementById('__sliverback_pill_host')?.__sbUpdate?.(${JSON.stringify(patch)})`,
    }, sid).catch(() => {});
  }

  function postTelemetry(event, sessionKey = '') {
    stats.telemetryEvents++;
    if (event.level === 'error' || event.kind === 'hydration_mismatch') {
      const sk = event.siteKey || '_global';
      const nextCount = (errorCountsBySite.get(sk) || 0) + 1;
      errorCountsBySite.set(sk, nextCount);
      if (sessionKey) updateSessionPillLive(sessionKey, { errorCount: nextCount });
    }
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
              const errCount = Math.max(Number(site.errorCount || 0), errorCountsBySite.get(site.siteKey) || 0);
              nextInfo[orig] = {
                siteKey: site.siteKey,
                enabled: site.enabled !== false,
                rev: site.latestPush || site.latestUpstream || '',
                overrideCount: Number(site.overrideCount || 0),
                drift: site.drift || null,
                errorCount: errCount,
              };
              if (site.enabled !== false) {
                next.add(orig);
                for (const assetOrig of site.assetOrigins || []) {
                  try { next.add(new URL(assetOrig).origin); } catch {}
                }
                for (const ovUrl of site.overrideUrls || []) {
                  try { next.add(new URL(ovUrl).origin); } catch {}
                }
              }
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
      }, key);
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
        }, key);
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
      } else if (payload?.action === 'copy_logs') {
        onLog({ event: 'pill_copy_logs', siteKey: payload.siteKey || '', command: payload.command || '' });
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
  async function captureActivePage({ sessionId = '', urlFilter = '', includeHosts = [], includeSubdomains = true } = {}) {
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
            if (new URL(href).origin === origin) {
              const r = await fetch(href, { credentials: 'include' });
              if (r.ok) { styles.push({ url: href, code: await r.text() }); continue; }
            }
          } catch {}
          styles.push({ url: href, code: '' });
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

    const scriptsByUrl = new Map();
    const inlineScripts = [];
    for (const sc of snap.scripts || []) {
      if (sc.inline) inlineScripts.push(sc);
      else if (sc.src && isAllowedAssetOrigin(sc.src, snap.url, { includeHosts, includeSubdomains })) {
        scriptsByUrl.set(sc.src, { src: sc.src, code: sc.code || '' });
      }
    }

    // Filter & fetch any allowed cross-origin CDN stylesheets
    const capturedStyles = [];
    for (const st of snap.styles || []) {
      if (!st?.url || !isAllowedAssetOrigin(st.url, snap.url, { includeHosts, includeSubdomains })) continue;
      let code = st.code || '';
      if (!code) {
        try {
          const r = await fetch(st.url, { signal: AbortSignal.timeout(8000) });
          if (r.ok) code = await r.text();
        } catch {}
      }
      if (code) capturedStyles.push({ url: st.url, code });
    }

    // 1. Fill external scripts + dynamically loaded chunks via Debugger.getScriptSource!
    let dynamicChunksCount = 0;
    const parsedMap = parsedScriptsBySession.get(targetKey) || new Map();
    for (const [scriptUrl, scriptId] of parsedMap.entries()) {
      if (!isAllowedAssetOrigin(scriptUrl, snap.url, { includeHosts, includeSubdomains })) continue;
      const wasDynamic = !scriptsByUrl.has(scriptUrl);
      try {
        const { scriptSource } = await cdp.send('Debugger.getScriptSource', { scriptId }, sid);
        if (typeof scriptSource === 'string' && scriptSource.trim()) {
          scriptsByUrl.set(scriptUrl, { src: scriptUrl, code: scriptSource, dynamic: wasDynamic });
          if (wasDynamic) dynamicChunksCount++;
        }
      } catch {}
    }

    // 2. Fallback via Page.getResourceTree / Page.getResourceContent (or direct fetch for CDN assets)
    const missing = [...scriptsByUrl.values()].filter((s) => !s.code);
    if (missing.length) {
      try {
        const { frameTree } = await cdp.send('Page.getResourceTree', {}, sid);
        for (const sc of missing) {
          try {
            const res = await cdp.send('Page.getResourceContent', { frameId: frameTree.frame.id, url: sc.src }, sid);
            sc.code = res.base64Encoded ? Buffer.from(res.content, 'base64').toString('utf8') : res.content;
          } catch {
            try {
              const r = await fetch(sc.src, { signal: AbortSignal.timeout(8000) });
              if (r.ok) sc.code = await r.text();
            } catch {}
          }
        }
      } catch {}
    }

    return {
      ok: true,
      url: snap.url,
      title: snap.title || '',
      html: snap.html || '',
      scripts: [...inlineScripts, ...scriptsByUrl.values()],
      styles: capturedStyles,
      dynamicChunksCount,
      browser: 'sliverback-cdp-live',
    };
  }

  async function hotSwapCss({ siteKey = '', origin = '', changedUrls = [], publicationId = '', rev = '' } = {}) {
    if (!Array.isArray(changedUrls) || !changedUrls.length) {
      return await reloadTabs({ siteKey, origin, publicationId, rev });
    }
    let swappedTabs = 0;
    let totalLinksSwapped = 0;
    const expr = buildCssHotSwapExpression(changedUrls);
    for (const [sid, info] of attachedSessions.entries()) {
      if (info.type !== 'page') continue;
      if (origin && info.url && !info.url.startsWith(origin)) continue;
      if (!origin && mountedOrigins.size && info.url && !['about:blank', ''].includes(info.url)) {
        try {
          if (!mountedOrigins.has(new URL(info.url).origin)) continue;
        } catch {}
      }
      try {
        const res = await cdp.send('Runtime.evaluate', {
          expression: expr,
          awaitPromise: true,
          returnByValue: true,
        }, sid === '__root__' ? undefined : sid);
        const count = Number(res?.result?.value || 0);
        if (count > 0) {
          swappedTabs++;
          totalLinksSwapped += count;
          const siteOrig = info.url ? (() => { try { return new URL(info.url).origin; } catch { return ''; } })() : '';
          const pInfo = siteOrig ? siteInfoByOrigin[siteOrig] : null;
          if (pInfo) updateSessionPillLive(sid, { rev: rev || pInfo.rev, overrideCount: pInfo.overrideCount });
        }
      } catch {}
    }
    if (swappedTabs === 0) {
      return await reloadTabs({ siteKey, origin, publicationId, rev });
    }
    stats.cssHotSwaps += swappedTabs;
    if (daemonUrl && siteKey) {
      void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/sites/publication-loaded`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ siteKey, publicationId, rev, hmrCss: true, swappedTabs, totalLinksSwapped }),
        signal: AbortSignal.timeout(1500),
      }).catch(() => {});
    }
    onLog({ event: 'css_hot_swapped', siteKey, swappedTabs, totalLinksSwapped });
    return swappedTabs;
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
              if (['site_captured', 'site_toggled', 'site_purged', 'site_drift_detected', 'push_published', 'preview_updated', 'preview_cleared'].includes(eventName)) {
                await syncAllSessionsFetch();
              }
              if (eventName === 'site_drift_detected' && parsed.drift) {
                for (const [sid, info] of attachedSessions.entries()) {
                  if (info.type !== 'page') continue;
                  if (!parsed.siteKey || siteKeyForUrl(info.url) === parsed.siteKey) {
                    updateSessionPillLive(sid, { drift: parsed.drift });
                  }
                }
              }
              if (['push_published', 'preview_updated'].includes(eventName) && parsed.cssOnly && Array.isArray(parsed.changedUrls) && parsed.changedUrls.length) {
                await hotSwapCss({
                  siteKey: parsed.siteKey || '',
                  changedUrls: parsed.changedUrls,
                  publicationId: parsed.publicationId || '',
                  rev: parsed.rev || '',
                });
              } else if (['push_published', 'preview_updated', 'preview_cleared', 'site_toggled'].includes(eventName)) {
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
    hotSwapCss,
    async close() {
      stopped = true;
      try { sseController?.abort(); } catch {}
      cdp.close();
    },
  };
}

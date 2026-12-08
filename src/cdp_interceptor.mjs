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

function buildFulfillHeaders(origHeaders = [], { contentType = '', relaxCsp = false, requestOrigin = '' } = {}) {
  const out = [];
  let hasCt = false;
  let hasAcao = false;
  for (const h of origHeaders || []) {
    const name = String(h?.name || '');
    const lower = name.toLowerCase();
    if (!name || STRIP_HEADERS.has(lower) || lower === 'cache-control') continue;
    if (relaxCsp && CSP_HEADERS.has(lower)) continue;
    if (lower === 'access-control-allow-origin') hasAcao = true;
    if (lower === 'content-type' && contentType) {
      out.push({ name: 'Content-Type', value: contentType });
      hasCt = true;
    } else {
      out.push({ name, value: String(h.value ?? '') });
    }
  }
  if (contentType && !hasCt) out.push({ name: 'Content-Type', value: contentType });
  // New / replaced assets may not exist upstream (so carry no CORS headers): reflect the requesting Origin
  // so cross-origin module scripts, fonts and `crossorigin` stylesheets still load.
  if (requestOrigin && !hasAcao) {
    out.push(...corsReflectHeaders(requestOrigin).filter((h) => !out.some((o) => o.name.toLowerCase() === h.name.toLowerCase())));
  }
  out.push({ name: 'Cache-Control', value: 'no-store, max-age=0' });
  out.push({ name: 'X-Sliverback-Override', value: '1' });
  return out;
}

function escapeFetchPattern(origin) {
  return String(origin || '').replace(/[\\*?]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// Shared delivery helpers (also imported by firefox_bidi_interceptor.mjs and scoped_mitm_proxy.mjs)
// ---------------------------------------------------------------------------

/** `https://host:port` for http(s) URLs, `''` for everything else (about:blank, chrome://, file:, garbage). */
export function originOfUrl(urlStr) {
  try {
    const p = new URL(String(urlStr || ''));
    return p.protocol === 'http:' || p.protocol === 'https:' ? p.origin : '';
  } catch {
    return '';
  }
}

/** Returns `text/html; charset=utf-8`-style value keeping the original mime essence (default `text/html`). */
export function withUtf8Charset(contentType = '') {
  const essence = String(contentType || '').split(';')[0].trim().toLowerCase();
  return `${/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(essence) ? essence : 'text/html'}; charset=utf-8`;
}

/**
 * Decode an HTML response body to a JS string honouring (in WHATWG precedence order) a BOM, the
 * `Content-Type` charset, then a `<meta charset>` / `<meta http-equiv=Content-Type>` prescan of the first
 * 1024 bytes. Undeclared bodies are decoded as UTF-8 when valid and as windows-1252 otherwise (the browser
 * default). Returns `{ ok: false }` for charsets `TextDecoder` does not know so callers can skip the rewrite
 * instead of corrupting the page.
 */
export function decodeHtmlBody(input, contentType = '') {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  let label = '';
  let fromMeta = false;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) label = 'utf-8';
  else if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) label = 'utf-16le';
  else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) label = 'utf-16be';
  if (!label) {
    const m = String(contentType || '').match(/;\s*charset\s*=\s*"?([^";\s]+)"?/i);
    if (m) label = m[1];
  }
  if (!label) {
    const head = buf.subarray(0, 1024).toString('latin1');
    const m = head.match(/<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i);
    if (m) { label = m[1]; fromMeta = true; }
  }
  try {
    if (label) {
      // A UTF-16 declaration found by the (ASCII-compatible) meta prescan means UTF-8 per the HTML spec.
      const effective = fromMeta && /^utf-?16/i.test(label) ? 'utf-8' : label;
      return { ok: true, charset: effective.toLowerCase(), text: new TextDecoder(effective).decode(buf) };
    }
    try {
      return { ok: true, charset: 'utf-8', text: new TextDecoder('utf-8', { fatal: true }).decode(buf) };
    } catch {
      return { ok: true, charset: 'windows-1252', text: new TextDecoder('windows-1252').decode(buf) };
    }
  } catch {
    return { ok: false, charset: String(label).toLowerCase(), text: '' };
  }
}

/** Rewrite `<meta charset=..>` / `<meta http-equiv=Content-Type content="..; charset=..">` to utf-8 (we re-encode as UTF-8). */
export function normalizeHtmlCharsetDeclarations(html) {
  const s = String(html || '');
  const cut = Math.min(s.length, 8192);
  const head = s.slice(0, cut).replace(
    /(<meta\b[^>]*?\bcharset\s*=\s*)(["']?)\s*[A-Za-z0-9_.:-]+(?=\2[\s/>"';])/gi,
    '$1$2utf-8',
  );
  return head + s.slice(cut);
}

/** Case-insensitive lookup of a header in a `{name: value}` object or `[{name, value}]` array. */
export function findHeaderValue(headers, wanted) {
  const w = String(wanted || '').toLowerCase();
  if (Array.isArray(headers)) {
    for (const h of headers) if (String(h?.name || '').toLowerCase() === w) return String(h.value ?? '');
    return '';
  }
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === w) return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '');
  }
  return '';
}

/**
 * CORS headers for an override that replaces a (possibly non-existent, possibly cross-origin) upstream
 * resource: reflect the request `Origin`, always `Vary: Origin`, and allow credentials when an Origin was sent.
 */
export function corsReflectHeaders(origin = '') {
  const o = String(origin || '').trim();
  if (!o || !(o === 'null' || /^[a-z][a-z0-9+.-]*:\/\//i.test(o))) return [{ name: 'Vary', value: 'Origin' }];
  return [
    { name: 'Access-Control-Allow-Origin', value: o },
    { name: 'Access-Control-Allow-Credentials', value: 'true' },
    { name: 'Vary', value: 'Origin' },
  ];
}

/**
 * Fetch the daemon's `/v1/status` and normalise it. Returns `{ ok: false }` when the daemon is unreachable,
 * answers non-2xx, or answers without a `sites` array (an unauthenticated daemon only reports liveness) so
 * callers keep their previous state instead of concluding "nothing is mounted".
 */
export async function fetchMountState({ daemonUrl, headers = {}, timeoutMs = 2500 } = {}) {
  if (!daemonUrl) return { ok: false };
  try {
    const resp = await fetch(`${String(daemonUrl).replace(/\/+$/, '')}/v1/status`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return { ok: false };
    const data = await resp.json();
    if (!Array.isArray(data?.sites)) return { ok: false };
    const sites = [];
    for (const site of data.sites) {
      const mainOrigin = originOfUrl(site.origin || site.url);
      if (!mainOrigin) continue;
      const origins = new Set([mainOrigin]);
      for (const raw of [...(site.assetOrigins || []), ...(site.overrideUrls || [])]) {
        const o = originOfUrl(raw);
        if (o) origins.add(o);
      }
      sites.push({
        siteKey: String(site.siteKey || ''),
        mainOrigin,
        origins,
        enabled: site.enabled !== false,
        rev: site.latestPush || site.latestUpstream || '',
        overrideCount: Number(site.overrideCount || 0),
        drift: site.drift || null,
        errorCount: Number(site.errorCount || 0),
      });
    }
    return { ok: true, sites };
  } catch {
    return { ok: false };
  }
}

/**
 * Decide which browser tabs a reload / CSS swap may touch. Returns a `(tabUrl) => boolean` predicate, or
 * `null` when no safe filter can be derived (callers must then NOT reload anything).
 *   - explicit `origin`: tabs on exactly that origin
 *   - `siteKey`: tabs on any origin that site is known to serve (works for just-disabled sites too)
 *   - `'*'` / empty: tabs on any currently mounted or previously known site origin
 *   - `unscoped` (no mount information exists at all): any http(s) tab
 * Non-http(s) tabs (about:blank, chrome://, devtools://, extensions) are never matched.
 */
export function buildReloadMatcher({ siteKey = '', origin = '', mountedOrigins = new Set(), siteOrigins = new Map(), unscoped = false } = {}) {
  let allowed = null;
  if (origin) {
    const o = originOfUrl(origin);
    if (!o) return null;
    allowed = new Set([o]);
  } else if (siteKey && siteKey !== '*') {
    const known = siteOrigins.get(siteKey);
    if (known && known.size) allowed = new Set(known);
    else if (!unscoped) return null;
  } else {
    allowed = new Set(mountedOrigins);
    for (const set of siteOrigins.values()) for (const o of set) allowed.add(o);
    if (!allowed.size) {
      if (!unscoped) return null;
      allowed = null;
    }
  }
  return (tabUrl) => {
    const o = originOfUrl(tabUrl);
    if (!o) return false;
    return allowed ? allowed.has(o) : true;
  };
}

export function buildCornerPillScript(siteInfoByOrigin) {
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
      const drawer = document.createElement('span');
      drawer.style.cssText = 'display:none;align-items:center;gap:6px;margin-left:2px;padding-left:6px;border-left:1px solid rgba(255,255,255,0.14);';
      const captureBtn = document.createElement('button');
      captureBtn.type = 'button';
      captureBtn.textContent = 'Capture chunks';
      captureBtn.title = 'Capture newly loaded lazy SPA chunks into this site workspace';
      captureBtn.style.cssText = 'background:#1e3a5f;color:#bae6fd;border:0;border-radius:6px;padding:3px 7px;font:inherit;cursor:pointer;';
      captureBtn.onclick = () => {
        captureBtn.textContent = 'Capturing…';
        if (typeof window.__sliverbackPillAction === 'function') {
          window.__sliverbackPillAction(JSON.stringify({ action: 'capture_merge', siteKey: info.siteKey }));
        }
      };
      const rollbackBtn = document.createElement('button');
      rollbackBtn.type = 'button';
      rollbackBtn.textContent = 'Rollback';
      rollbackBtn.title = 'Roll back to the previous live publication';
      rollbackBtn.style.cssText = 'background:#3b1f2b;color:#fecdd3;border:0;border-radius:6px;padding:3px 7px;font:inherit;cursor:pointer;';
      rollbackBtn.onclick = () => {
        rollbackBtn.textContent = 'Rolling back…';
        if (typeof window.__sliverbackPillAction === 'function') {
          window.__sliverbackPillAction(JSON.stringify({ action: 'rollback', siteKey: info.siteKey }));
        }
      };
      drawer.append(captureBtn, rollbackBtn);
      let expanded = false;
      const setExpanded = (val) => {
        expanded = Boolean(val);
        drawer.style.display = expanded ? 'inline-flex' : 'none';
        host.dataset.sbExpanded = expanded ? '1' : '0';
      };
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.textContent = '⋯';
      moreBtn.title = 'More actions (Alt+Shift+S)';
      moreBtn.setAttribute('aria-label', 'Toggle Sliverback actions');
      moreBtn.style.cssText = 'background:transparent;color:#cbd5e1;border:0;padding:0 3px;font-size:14px;cursor:pointer;line-height:1;';
      moreBtn.onclick = () => setExpanded(!expanded);
      const toastEl = document.createElement('span');
      toastEl.style.cssText = 'display:none;color:#34d399;font-size:11px;font-weight:600;';
      let toastTimer = null;
      const showToast = (msg) => {
        if (!msg) return;
        toastEl.textContent = String(msg);
        toastEl.style.display = 'inline-block';
        captureBtn.textContent = 'Capture chunks';
        rollbackBtn.textContent = 'Rollback';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, 2200);
      };
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.setAttribute('aria-label', 'Dismiss Sliverback indicator');
      closeBtn.style.cssText = 'background:transparent;color:#9ca3af;border:0;padding:0 2px;font-size:15px;cursor:pointer;line-height:1;';
      closeBtn.onclick = () => host.remove();
      window.addEventListener('keydown', (e) => {
        if (e.altKey && e.shiftKey && String(e.key || '').toLowerCase() === 's') {
          e.preventDefault();
          if (document.getElementById('__sliverback_pill_host')) setExpanded(!expanded);
        }
      });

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
          if (typeof patch.expanded === 'boolean') setExpanded(patch.expanded);
          if (patch.toast) showToast(patch.toast);
          render();
        },
      });
      render();
      wrap.append(dot, label, driftBadge, errBtn, toggleBtn, moreBtn, drawer, toastEl, closeBtn);
      shadow.appendChild(wrap);
      (document.body || document.documentElement).appendChild(host);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
  })();`;
}

export function buildCssHotSwapExpression(changedUrls) {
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
  // Only enable the heavyweight per-tab machinery (Runtime/Debugger/Network, cache + Service Worker bypass,
  // console telemetry, pill binding) on tabs whose origin is mounted. Managed sessions (their own dedicated
  // profile) pass `false`; attaching to a user's everyday Chrome must keep the default `true`.
  armOnlyMounted = true,
  connectTimeoutMs = 10_000,
  onLog = () => {},
} = {}) {
  const cdp = new CdpConnection(wsUrl);
  await cdp.connect(connectTimeoutMs);

  const isBrowserEndpoint = /\/devtools\/browser\//i.test(wsUrl);
  const attachedSessions = new Map(); // sessionId -> { targetId, url, type, pillScriptId, heavy }
  const armPromises = new Map();
  const sessionByTargetId = new Map(); // targetId -> sessionId (one session per target, however it was attached)
  const targetWaiters = new Map(); // targetId -> Set<() => void>
  const contextOrigins = new Map(); // sessionKey -> Map<executionContextId, origin>
  const parsedScriptsBySession = new Map(); // sessionId -> Map<url, scriptId>
  const errorCountsBySite = new Map(); // siteKey -> number
  let mountedOrigins = new Set();
  let siteOriginsByKey = new Map(); // siteKey -> Set<origin> (kept for disabled sites + across status blips)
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
    const orig = originOfUrl(urlStr);
    return orig ? (siteInfoByOrigin[orig]?.siteKey || '') : '';
  }

  /** True when no mount information exists, so every http(s) origin has to be treated as "in scope". */
  const isUnscoped = () => !scopeToMountedOrigins || Boolean(lookupOverride && !listMountedOrigins);

  function isMountedUrl(urlStr) {
    const orig = originOfUrl(urlStr);
    if (!orig) return false;
    return isUnscoped() || mountedOrigins.has(orig);
  }

  async function refreshMountedOrigins() {
    if (!scopeToMountedOrigins && !showPill) return [];
    // A failed / unauthenticated lookup must NEVER be read as "nothing is mounted" (that would
    // Fetch.disable every tab and, worse, make reloads look unfiltered): keep the previous state instead.
    if (typeof listMountedOrigins === 'function') {
      try {
        const next = new Set();
        for (const o of (await listMountedOrigins()) || []) {
          const orig = originOfUrl(o);
          if (orig) next.add(orig);
        }
        mountedOrigins = next;
        siteInfoByOrigin = Object.create(null);
      } catch {}
    } else if (!lookupOverride && daemonUrl) {
      const state = await fetchMountState({ daemonUrl, headers: authHeaders() });
      if (state.ok) {
        const next = new Set();
        const nextInfo = Object.create(null);
        const nextSiteOrigins = new Map();
        for (const site of state.sites) {
          nextSiteOrigins.set(site.siteKey, site.origins);
          nextInfo[site.mainOrigin] = {
            siteKey: site.siteKey,
            enabled: site.enabled,
            rev: site.rev,
            overrideCount: site.overrideCount,
            drift: site.drift,
            errorCount: Math.max(site.errorCount, errorCountsBySite.get(site.siteKey) || 0),
          };
          if (site.enabled) for (const o of site.origins) next.add(o);
        }
        mountedOrigins = next;
        siteInfoByOrigin = nextInfo;
        siteOriginsByKey = nextSiteOrigins;
      }
    }
    return [...mountedOrigins].sort();
  }

  function tabMatcher({ siteKey = '', origin = '' } = {}) {
    return buildReloadMatcher({
      siteKey,
      origin,
      mountedOrigins,
      siteOrigins: siteOriginsByKey,
      unscoped: isUnscoped(),
    });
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
      if (info.heavy && Object.keys(siteInfoByOrigin).length) {
        const pillSource = buildCornerPillScript(siteInfoByOrigin);
        const res = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
          source: pillSource,
        }, sid);
        info.pillScriptId = res?.identifier || null;
        await cdp.send('Runtime.evaluate', { expression: pillSource }, sid).catch(() => {});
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

  /**
   * Heavyweight per-session arming: Runtime/Debugger/Network domains, HTTP-cache + Service Worker bypass and the
   * pill binding. Only applied where `shouldArmHeavy` says so (mounted origin, or every tab for managed sessions)
   * and fully reverted when a tab leaves a mounted origin, so an attached everyday Chrome is left untouched.
   */
  function shouldArmHeavy(entry) {
    if (!armOnlyMounted) return true;
    return isMountedUrl(entry.url);
  }

  function applyArming(key) {
    const entry = attachedSessions.get(key);
    if (!entry) return Promise.resolve();
    const sid = key === '__root__' ? undefined : key;
    const run = async () => {
      if (attachedSessions.get(key) !== entry) return;
      const want = shouldArmHeavy(entry);
      if (want && !entry.heavy) {
        entry.heavy = true;
        await cdp.send('Runtime.enable', {}, sid).catch(() => {});
        await cdp.send('Debugger.enable', {}, sid).catch(() => {});
        await cdp.send('Debugger.setSkipAllPauses', { skip: true }, sid).catch(() => {});
        await cdp.send('Network.enable', {}, sid).catch(() => {});
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }, sid).catch(() => {});
        await cdp.send('Network.setBypassServiceWorker', { bypass: true }, sid).catch(() => {});
        if (showPill && entry.type === 'page') {
          await cdp.send('Runtime.addBinding', { name: '__sliverbackPillAction' }, sid).catch(() => {});
          await syncSessionPill(key);
        }
      } else if (!want && entry.heavy) {
        entry.heavy = false;
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: false }, sid).catch(() => {});
        await cdp.send('Network.setBypassServiceWorker', { bypass: false }, sid).catch(() => {});
        if (showPill && entry.type === 'page') {
          await cdp.send('Runtime.removeBinding', { name: '__sliverbackPillAction' }, sid).catch(() => {});
          await syncSessionPill(key);
        }
        await cdp.send('Debugger.disable', {}, sid).catch(() => {});
        await cdp.send('Runtime.disable', {}, sid).catch(() => {});
        await cdp.send('Network.disable', {}, sid).catch(() => {});
        parsedScriptsBySession.set(key, new Map());
        contextOrigins.delete(key);
      }
    };
    entry.armChain = (entry.armChain || Promise.resolve()).then(run, run).catch(() => {});
    return entry.armChain;
  }

  async function syncAllSessionsFetch() {
    await refreshMountedOrigins();
    const patterns = currentFetchPatterns();
    const nextKey = JSON.stringify({ patterns, pills: showPill ? siteInfoByOrigin : null });
    if (nextKey === activePatternsKey) return;
    activePatternsKey = nextKey;
    await Promise.all([...attachedSessions.keys()].map(async (sid) => {
      await applyArming(sid);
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
    const { requestId, request, responseStatusCode, responseHeaders, responseErrorReason } = params;
    const reqUrl = request?.url || '';
    const method = String(request?.method || 'GET').toUpperCase();
    const hasResponse = typeof responseStatusCode === 'number';
    // A network error pause (no status code, `responseErrorReason` set) is a response-stage pause too:
    // it must be resolved with failRequest/fulfillRequest, never left paused.
    const isResponseStage = hasResponse || Boolean(responseErrorReason);
    const readOnlyMethod = method === 'GET' || method === 'HEAD';
    stats.pausedRequests++;

    const passThrough = async () => {
      try {
        if (hasResponse) {
          await cdp.send('Fetch.continueResponse', { requestId }, sessionId);
        } else if (responseErrorReason) {
          await cdp.send('Fetch.failRequest', { requestId, errorReason: responseErrorReason }, sessionId);
        } else {
          await cdp.send('Fetch.continueRequest', { requestId }, sessionId);
        }
      } catch {
        try { await cdp.send('Fetch.continueRequest', { requestId }, sessionId); } catch {}
      }
    };

    if (!/^https?:\/\//i.test(reqUrl)) {
      await passThrough();
      return;
    }
    // Overrides replace resources, not side effects: never answer POST/PUT/DELETE/... from an override, and do not
    // spend a daemon round-trip on API writes (only HTML responses may still need SRI/CSP/inline rewriting).
    if (!readOnlyMethod && !(hasResponse && isHtmlHeader(responseHeaders))) {
      await passThrough();
      return;
    }

    try {
      const ov = await resolveOverride(reqUrl);
      if (!ov) {
        await passThrough();
        return;
      }

      if (readOnlyMethod && ov.hit && typeof ov.body === 'string') {
        const reqOrigin = findHeaderValue(request?.headers, 'origin');
        const headers = buildFulfillHeaders(responseHeaders, {
          contentType: ov.contentType || '',
          relaxCsp: ov.relaxCsp !== false,
          requestOrigin: reqOrigin,
        });
        const upstreamOk = hasResponse && responseStatusCode >= 200 && responseStatusCode < 300;
        await cdp.send('Fetch.fulfillRequest', {
          requestId,
          // The override IS the resource: a 404/3xx/network-error upstream must not turn it into an error response.
          responseCode: upstreamOk ? responseStatusCode : 200,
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
      if (hasResponse && (hasSri || hasInline) && isHtmlHeader(responseHeaders)) {
        const bodyRes = await cdp.send('Fetch.getResponseBody', { requestId }, sessionId);
        let rawHtml;
        let decodedOk = true;
        if (bodyRes.base64Encoded) {
          // Decode with the page's real charset (header / BOM / <meta>) so non-UTF-8 pages survive the rewrite.
          const decoded = decodeHtmlBody(Buffer.from(bodyRes.body || '', 'base64'), findHeaderValue(responseHeaders, 'content-type'));
          decodedOk = decoded.ok;
          rawHtml = decoded.text;
        } else {
          rawHtml = String(bodyRes.body || '');
        }
        if (!decodedOk) {
          // Unknown charset: leave the document byte-for-byte untouched rather than corrupting it.
          onLog({ event: 'html_rewrite_skipped', url: reqUrl, reason: 'unsupported_charset' });
          await passThrough();
          return;
        }
        const cleanedHtml = normalizeHtmlCharsetDeclarations(rewriteHtmlForOverrides(rawHtml, new Set(ov.stripSriUrls || []), {
          stripMetaCsp: true,
          inlinePatches: ov.inlinePatches || [],
        }));
        const headers = buildFulfillHeaders(responseHeaders, {
          relaxCsp: true,
          contentType: withUtf8Charset(findHeaderValue(responseHeaders, 'content-type')),
        });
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

  function notifyTargetWaiters(targetId) {
    const waiters = targetWaiters.get(targetId);
    if (!waiters) return;
    targetWaiters.delete(targetId);
    for (const fn of waiters) fn();
  }

  /** Resolve to the sessionId armed for `targetId` (auto-attach delivers it), or `''` after `timeoutMs`. */
  function waitForTargetSession(targetId, timeoutMs = 2500) {
    const have = () => {
      const sid = sessionByTargetId.get(targetId);
      return sid && attachedSessions.has(sid) ? sid : '';
    };
    if (have()) return Promise.resolve(have());
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        clearTimeout(timer);
        targetWaiters.get(targetId)?.delete(done);
        resolve(have());
      };
      timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      if (!targetWaiters.has(targetId)) targetWaiters.set(targetId, new Set());
      targetWaiters.get(targetId).add(done);
    });
  }

  async function armSession(sessionId, targetInfo = {}) {
    const key = sessionId || '__root__';
    if (armPromises.has(key)) return armPromises.get(key);
    const targetId = targetInfo.targetId || '';
    if (sessionId && targetId) {
      // Browser-level auto-attach and our own Target.attachToTarget can both deliver a session for the same
      // page: arming both would double every fulfil/reload. One session per target; release the duplicate.
      const existing = sessionByTargetId.get(targetId);
      if (existing && existing !== key && attachedSessions.has(existing)) {
        void cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
        return armPromises.get(existing);
      }
      sessionByTargetId.set(targetId, key);
    }
    const entry = {
      targetId: targetId || 'page',
      url: targetInfo.url || '',
      type: targetInfo.type || 'page',
      pillScriptId: null,
      heavy: false,
      armChain: null,
    };
    attachedSessions.set(key, entry);
    parsedScriptsBySession.set(key, new Map());

    const promise = (async () => {
      try {
        // Light arming only: Page events (navigation tracking) + Fetch patterns scoped to mounted origins.
        await cdp.send('Page.enable', {}, sessionId).catch(() => {});
        await applyArming(key);
        await syncSessionFetch(key);
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      } catch {
        attachedSessions.delete(key);
        armPromises.delete(key);
        parsedScriptsBySession.delete(key);
        if (targetId && sessionByTargetId.get(targetId) === key) sessionByTargetId.delete(targetId);
      }
    })();
    armPromises.set(key, promise);
    if (targetId) notifyTargetWaiters(targetId);
    return promise;
  }

  function dropSession(sessionId) {
    if (!sessionId) return;
    const entry = attachedSessions.get(sessionId);
    if (entry?.targetId && sessionByTargetId.get(entry.targetId) === sessionId) sessionByTargetId.delete(entry.targetId);
    attachedSessions.delete(sessionId);
    armPromises.delete(sessionId);
    parsedScriptsBySession.delete(sessionId);
    contextOrigins.delete(sessionId);
  }

  /** Console/exception telemetry is only meaningful (and only allowed) for tabs on a mounted site. */
  function telemetrySiteKeyFor(sessionKey, fallbackUrl = '') {
    const entry = attachedSessions.get(sessionKey);
    const pageUrl = entry?.url || fallbackUrl || '';
    const siteKey = siteKeyForUrl(pageUrl);
    return { pageUrl, siteKey };
  }

  /** Origin of the frame that invoked a binding: its execution context's origin, else the tab's current URL. */
  function callerOrigin(sessionKey, executionContextId) {
    const fromCtx = contextOrigins.get(sessionKey)?.get(executionContextId);
    if (fromCtx) return fromCtx;
    return originOfUrl(attachedSessions.get(sessionKey)?.url || '');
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
    } else if (msg.method === 'Runtime.executionContextCreated') {
      const ctx = msg.params?.context;
      if (ctx && typeof ctx.id === 'number') {
        if (!contextOrigins.has(key)) contextOrigins.set(key, new Map());
        contextOrigins.get(key).set(ctx.id, String(ctx.origin || ''));
      }
    } else if (msg.method === 'Runtime.executionContextDestroyed') {
      contextOrigins.get(key)?.delete(msg.params?.executionContextId);
    } else if (msg.method === 'Runtime.executionContextsCleared') {
      contextOrigins.delete(key);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const det = msg.params?.exceptionDetails || {};
      const text = det.exception?.description || det.text || 'Uncaught exception';
      const { pageUrl, siteKey } = telemetrySiteKeyFor(key, det.url || '');
      if (!siteKey) return; // never ship errors (with full URLs) of unrelated tabs to the daemon
      postTelemetry({
        siteKey,
        level: 'error',
        kind: 'exception',
        message: String(text),
        url: pageUrl,
      }, key);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      const type = String(msg.params?.type || '');
      const text = (msg.params?.args || []).map((a) => (a.value !== undefined ? String(a.value) : (a.description || ''))).join(' ').trim();
      const { pageUrl, siteKey } = telemetrySiteKeyFor(key);
      if (!siteKey) return;
      if (text && (type === 'error' || (type === 'warning' && HYDRATION_RE.test(text)))) {
        postTelemetry({
          siteKey,
          level: type === 'error' ? 'error' : 'warning',
          kind: 'console_error',
          message: text,
          url: pageUrl,
        }, key);
      }
    } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__sliverbackPillAction') {
      let payload = null;
      try { payload = JSON.parse(msg.params.payload || '{}'); } catch {}
      // The binding is reachable by any script on the page: only honour a siteKey that belongs to the
      // origin of the frame that actually called it (a page may only pause/resume its own site).
      const caller = callerOrigin(key, msg.params?.executionContextId);
      const callerSiteKey = caller ? (siteInfoByOrigin[caller]?.siteKey || '') : '';
      const trusted = Boolean(callerSiteKey) && payload?.siteKey === callerSiteKey;
      if (payload?.action === 'toggle' && trusted && daemonUrl) {
        void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ siteKey: callerSiteKey, enabled: Boolean(payload.enabled) }),
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      } else if (payload?.action === 'capture_merge' && trusted && daemonUrl) {
        void (async () => {
          try {
            const snap = await captureActivePage({ sessionId: key });
            const resp = await fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/capture`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders() },
              body: JSON.stringify({ url: snap.url, privilegedSnapshot: snap, mergeDynamic: true }),
              signal: AbortSignal.timeout(15_000),
            });
            const ok = resp.ok;
            onLog({ event: 'pill_capture_merged', siteKey: callerSiteKey, ok, dynamicChunksCount: snap.dynamicChunksCount || 0 });
            updateSessionPillLive(key, { toast: ok ? `Captured (+${snap.dynamicChunksCount || 0} chunks)` : 'Capture failed' });
          } catch {
            updateSessionPillLive(key, { toast: 'Capture failed' });
          }
        })();
      } else if (payload?.action === 'rollback' && trusted && daemonUrl) {
        void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/sites/rollback-publication`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ siteKey: callerSiteKey }),
          signal: AbortSignal.timeout(5000),
        }).then((r) => {
          onLog({ event: 'pill_rollback', siteKey: callerSiteKey, ok: r.ok });
          updateSessionPillLive(key, { toast: r.ok ? 'Rolled back!' : 'Nothing to roll back' });
        }).catch(() => {
          updateSessionPillLive(key, { toast: 'Rollback failed' });
        });
      } else if (payload?.action === 'copy_logs' && trusted) {
        onLog({ event: 'pill_copy_logs', siteKey: callerSiteKey, command: `sliverback logs ${callerSiteKey}` });
      }
    } else if (msg.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = msg.params || {};
      if (targetInfo && ['page', 'iframe', 'worker', 'service_worker'].includes(targetInfo.type)) {
        void armSession(sessionId, targetInfo);
      } else if (sessionId) {
        void cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      }
    } else if (msg.method === 'Target.detachedFromTarget') {
      dropSession(msg.params?.sessionId);
    } else if (msg.method === 'Target.targetInfoChanged') {
      // Non-page targets (OOPIF iframes, workers) have no main-frame Page events; track their URL here so
      // arming follows the origin they really run. Pages are tracked via Page.frameNavigated (below).
      const info = msg.params?.targetInfo;
      const sid = info?.targetId ? sessionByTargetId.get(info.targetId) : '';
      const entry = sid ? attachedSessions.get(sid) : null;
      if (entry && entry.type !== 'page' && info.url && info.url !== entry.url) {
        entry.url = info.url;
        void applyArming(sid);
      }
    } else if (msg.method === 'Page.frameNavigated' && !msg.params?.frame?.parentId) {
      const entry = attachedSessions.get(key);
      if (entry) {
        entry.url = msg.params.frame.url;
        void applyArming(key);
      }
      parsedScriptsBySession.set(key, new Map());
    }
  });

  try {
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
        if (info.type !== 'page') continue;
        // Auto-attach (above) already delivers a session for every existing page. Only attach explicitly for
        // stragglers it missed, otherwise each page would be armed twice (double fulfils, double reloads).
        if (await waitForTargetSession(info.targetId, 250)) continue;
        try {
          const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: info.targetId, flatten: true });
          await armSession(sessionId, info);
        } catch {}
      }
      await Promise.all([...armPromises.values()]);
    } else {
      // Page-level endpoint (`/devtools/page/<id>`): no Target domain, so seed the URL for mount-scoped arming.
      let pageUrl = '';
      try {
        const r = await cdp.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
        pageUrl = String(r?.result?.value || '');
      } catch {}
      await armSession(undefined, { type: 'page', url: pageUrl });
    }
  } catch (err) {
    // Do not leak the WebSocket when initial arming fails (e.g. Chrome refused the session).
    stopped = true;
    cdp.close();
    throw err;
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
    // Tabs on unmounted origins are not heavy-armed (the whole point of scoping), so a capture of such a tab
    // enables the Debugger just for the duration of the snapshot (it replays scriptParsed for existing scripts).
    const captureEntry = attachedSessions.get(targetKey);
    const tempDebugger = Boolean(captureEntry && !captureEntry.heavy);
    if (tempDebugger) {
      await cdp.send('Debugger.enable', {}, sid).catch(() => {});
      await cdp.send('Debugger.setSkipAllPauses', { skip: true }, sid).catch(() => {});
    }
    try {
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
    } finally {
      if (tempDebugger) {
        await cdp.send('Debugger.disable', {}, sid).catch(() => {});
        parsedScriptsBySession.set(targetKey, new Map());
      }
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
    const matches = tabMatcher({ siteKey, origin });
    if (!matches) {
      onLog({ event: 'reload_skipped', siteKey, reason: 'no_site_filter' });
      return 0;
    }
    for (const [sid, info] of attachedSessions.entries()) {
      if (info.type !== 'page' || !matches(info.url)) continue;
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

  /**
   * Reload only the tabs that belong to `siteKey` (`'*'`/empty = every mounted site) or sit on `origin`.
   * When no filter can be derived (nothing mounted / unknown site) NOTHING is reloaded: a status blip or the
   * last mounted site being disabled must never hard-reload every tab of the user's browser.
   */
  async function reloadTabs({ siteKey = '', origin = '', publicationId = '', rev = '' } = {}) {
    let reloaded = 0;
    const matches = tabMatcher({ siteKey, origin });
    if (!matches) {
      onLog({ event: 'reload_skipped', siteKey, reason: 'no_site_filter' });
      return 0;
    }
    for (const [sid, info] of attachedSessions.entries()) {
      if (info.type !== 'page' || !matches(info.url)) continue;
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

  async function handleDaemonEvent(eventName, parsed) {
    if (eventName === 'connected') {
      // (Re)connected to the daemon: we may have missed toggles/captures while disconnected, so resync mounts.
      await syncAllSessionsFetch();
      return;
    }
    if (['push_published', 'preview_updated'].includes(eventName) && parsed.siteKey) {
      errorCountsBySite.set(parsed.siteKey, 0);
      for (const [sid, info] of attachedSessions.entries()) {
        if (info.type === 'page' && siteKeyForUrl(info.url) === parsed.siteKey) {
          updateSessionPillLive(sid, { errorCount: 0 });
        }
      }
    }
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
      // siteKey '*' (preview_cleared for everything) = every mounted site; a concrete key = only that site's tabs.
      await reloadTabs({
        siteKey: parsed.siteKey || '',
        publicationId: parsed.publicationId || '',
        rev: parsed.rev || '',
      });
    }
  }

  const SSE_IDLE_MS = 45_000; // daemon pings every 15s; silence for 3 pings means a dead stream
  if (autoReload && daemonUrl) {
    sseController = new AbortController();
    cdp.onClose(() => { stopped = true; try { sseController?.abort(); } catch {} });
    void (async () => {
      let backoffMs = 1000;
      while (!stopped) {
        const conn = new AbortController();
        const abortConn = () => conn.abort();
        sseController.signal.addEventListener('abort', abortConn, { once: true });
        let idleTimer = null;
        const touch = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(abortConn, SSE_IDLE_MS);
          idleTimer.unref?.();
        };
        try {
          touch();
          const resp = await fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/events`, {
            headers: authHeaders(),
            signal: conn.signal,
          });
          if (!resp.ok || !resp.body) throw new Error(`events stream HTTP ${resp.status}`);
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            touch();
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
              if (eventName === 'connected') backoffMs = 1000;
              let parsed = {};
              try { parsed = JSON.parse(dataStr); } catch {}
              try {
                await handleDaemonEvent(eventName, parsed);
              } catch (err) {
                onLog({ event: 'daemon_event_error', eventName, error: String(err?.message || err) });
              }
            }
          }
        } catch {
          // fall through to the backoff below
        } finally {
          clearTimeout(idleTimer);
          sseController?.signal.removeEventListener('abort', abortConn);
        }
        if (stopped) break;
        await sleepUnref(backoffMs + Math.floor(Math.random() * 250));
        backoffMs = Math.min(backoffMs * 2, 15_000);
      }
    })();
  }

  return {
    cdp,
    wsUrl,
    stats,
    get attachedCount() { return attachedSessions.size; },
    get mountedOrigins() { return [...mountedOrigins]; },
    listTargets: () => [...attachedSessions.entries()].map(([sessionId, info]) => ({
      sessionId,
      targetId: info.targetId,
      url: info.url,
      type: info.type,
      pillScriptId: info.pillScriptId,
      armed: Boolean(info.heavy),
    })),
    syncMountedOrigins: syncAllSessionsFetch,
    captureActivePage,
    async openTab(url) {
      await syncAllSessionsFetch();
      if (isBrowserEndpoint) {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
        // Browser-level auto-attach delivers the session for the new tab; wait for it instead of attaching a
        // second time (which would arm the page twice). Fall back to an explicit attach only if it never shows.
        let sessionId = await waitForTargetSession(targetId, 3000);
        if (!sessionId) {
          const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
          await armSession(attached.sessionId, { targetId, url: 'about:blank', type: 'page' });
          sessionId = sessionByTargetId.get(targetId) || attached.sessionId;
        }
        await armPromises.get(sessionId);
        const entry = attachedSessions.get(sessionId);
        if (entry) {
          // Destination hint: lets mount-scoped arming (cache/SW bypass) take effect BEFORE the first request.
          entry.url = url;
          await applyArming(sessionId);
        }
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

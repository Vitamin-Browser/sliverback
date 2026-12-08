/**
 * Sliverback extension core: the browser-agnostic logic every Sliverback extension shares
 * (daemon URL/auth/status handling, HTML charset decoding and re-encoding, SRI/CSP stripping,
 * inline-script splicing, override headers, base64 and CSS hot swap).
 *
 * It is a plain classic script with no imports, so it loads the same way everywhere:
 *   - Chrome MV3 service worker: `importScripts('sliverback_ext_core.js')`
 *   - Firefox MV3 / MV2 background: first entry of `background.scripts`
 *   - ES module (module service worker, Node): `import './sliverback_ext_core.js'` (or the
 *     `sliverback/extension-core` package export) for its side effect, then read the namespace
 *   - vm tests: evaluate the file in the context
 * and publishes one frozen namespace, `globalThis.SliverbackExtCore`. Callers keep their own
 * state (daemon base, token, mounted sites) and pass it in; nothing here touches extension APIs.
 *
 * Downstream extensions copy this file from the `sliverback/extension-core` package export at
 * build time instead of forking it, so fixes made here reach them automatically.
 */
(() => {
  'use strict';

  const DEFAULT_DAEMON = 'http://127.0.0.1:47821';
  // `readiness=1` makes the daemon check the bearer token (plain /v1/status is public).
  const STATUS_PATH = '/v1/status?readiness=1';
  const HTML_TYPE_RE = /^(?:text\/html|application\/xhtml\+xml)\b/i;
  const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];
  const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf]);
  // Daemon SSE events after which matching tabs are reloaded (or CSS hot-swapped).
  const RELOAD_EVENTS = Object.freeze(['push_published', 'preview_updated', 'preview_cleared', 'site_toggled']);
  // Daemon SSE events that only change mounted state.
  const REFRESH_EVENTS = Object.freeze(['site_captured', 'site_healed', 'site_drift_detected', 'site_purged']);
  const TOKEN_HINT = 'Token rejected: run `sliverback token` and paste it into the extension settings.';

  // ---- Daemon connection ----

  /**
   * Normalize a user-supplied daemon URL. Only http(s) URLs on a loopback host are accepted (the
   * bearer token must never be sent to another machine); anything else yields `fallback`.
   */
  function normalizeDaemonBase(raw, fallback = DEFAULT_DAEMON) {
    const s = String(raw || '').trim().replace(/\/+$/, '');
    if (!s) return fallback;
    try {
      const u = new URL(s);
      if (['http:', 'https:'].includes(u.protocol) && LOOPBACK_HOSTS.includes(u.hostname)) {
        return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
      }
    } catch {}
    return fallback;
  }

  function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`timeout_${ms}ms`)), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return ctrl.signal;
  }

  /**
   * Plain-object request headers (works without a `Headers` global) carrying the daemon token as
   * both `Authorization: Bearer` and `X-Sliverback-Token`. `extra` may be an object, an entries
   * array or a `Headers` instance; any caller-supplied auth headers are replaced.
   */
  function buildAuthHeaders(token, extra) {
    const out = {};
    if (extra) {
      const entries = typeof extra.forEach === 'function' && !Array.isArray(extra)
        ? (() => { const e = []; extra.forEach((v, k) => e.push([k, v])); return e; })()
        : (Array.isArray(extra) ? extra : Object.entries(extra));
      for (const [k, v] of entries) out[k] = v;
    }
    if (token) {
      for (const k of Object.keys(out)) {
        if (/^(?:authorization|x-sliverback-token)$/i.test(k)) delete out[k];
      }
      out.Authorization = `Bearer ${token}`;
      out['X-Sliverback-Token'] = token;
    }
    return out;
  }

  /** `fetch(base + urlPath)` with auth headers and a timeout (unless `init.signal` is given). */
  function daemonRequest(base, token, urlPath, init = {}, timeoutMs = 15000) {
    return fetch(`${base}${urlPath}`, {
      ...init,
      headers: buildAuthHeaders(token, init.headers),
      signal: init.signal || timeoutSignal(timeoutMs),
    });
  }

  function healthFromError(err) {
    return { ok: false, reachable: false, tokenRejected: false, status: 0, error: String(err?.message || err) };
  }

  /**
   * Classify a token-checked `/v1/status` response. Returns `{ health, data }`; `data` is the
   * parsed body when `health.ok`, otherwise null.
   */
  async function readStatusResponse(resp, hasToken) {
    const status = resp.status;
    if (status === 401 || status === 403) {
      return { health: { ok: false, reachable: true, tokenRejected: true, status, error: hasToken ? 'token_rejected' : 'token_missing' }, data: null };
    }
    if (!resp.ok) return { health: { ok: false, reachable: true, tokenRejected: false, status, error: `HTTP ${status}` }, data: null };
    let data;
    try {
      data = await resp.json();
    } catch (err) {
      return { health: { ok: false, reachable: true, tokenRejected: false, status, error: String(err?.message || err) }, data: null };
    }
    return { health: { ok: true, reachable: true, tokenRejected: false, status, error: '' }, data: data || {} };
  }

  function tokenStateOf(health, hasToken) {
    if (!health?.reachable) return 'unknown';
    if (health.tokenRejected) return hasToken ? 'rejected' : 'missing';
    return 'ok';
  }

  // Parse a daemon JSON reply, turning auth failures into an actionable message.
  async function readDaemonJson(resp, fallback = { ok: false }) {
    if (resp.status === 401 || resp.status === 403) return { ok: false, error: TOKEN_HINT, tokenRejected: true };
    return resp.json().catch(() => ({ ...fallback, error: `HTTP ${resp.status}` }));
  }

  /**
   * `chrome.proxy` PAC script that routes ONLY the given hostnames to the local Sliverback proxy
   * (`127.0.0.1:<proxyPort>`); loopback and every other host stay DIRECT.
   */
  function buildScopedWhitelistPacScript(whitelistedHosts = [], proxyPort = 18777) {
    const safe = [...new Set(whitelistedHosts.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean))];
    const cond = safe.map((h) => `shExpMatch(host, ${JSON.stringify(h)})`).join(' || ') || 'false';
    return [
      'function FindProxyForURL(url, host) {',
      '  host = (host || "").toLowerCase();',
      '  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return "DIRECT";',
      `  if (${cond}) return "PROXY 127.0.0.1:${Number(proxyPort) || 18777}; DIRECT";`,
      '  return "DIRECT";',
      '}',
    ].join('\n');
  }

  // ---- Mounted sites ----

  function originOf(urlStr) {
    try { return new URL(urlStr).origin; } catch { return ''; }
  }

  /** Origins to intercept: every enabled site's URL, asset origins and override URLs. */
  function enabledOriginsOf(sites) {
    const origins = new Set();
    for (const s of sites || []) {
      if (!s?.enabled) continue;
      for (const raw of [s.url, ...(s.assetOrigins || []), ...(s.overrideUrls || [])]) {
        const o = originOf(raw);
        if (o) origins.add(o);
      }
    }
    return origins;
  }

  // Origins of the mounted sites a push/preview event refers to. A missing or '*' siteKey (e.g.
  // `preview_cleared` without a site) means every mounted site; an unknown siteKey means none.
  function originsForSiteKey(sites, siteKey = '') {
    const all = !siteKey || siteKey === '*';
    const origins = new Set();
    for (const s of sites || []) {
      if (!all && s.siteKey !== siteKey) continue;
      const o = originOf(s.url);
      if (o) origins.add(o);
    }
    return origins;
  }

  // Persistable snapshot of mounted state: `overrideUrls` can be huge and is only needed live.
  function snapshotSites(sites) {
    return (sites || []).map(({ overrideUrls, ...rest }) => rest);
  }

  // ---- Headers ----

  function getHeader(headers, name) {
    const lower = String(name || '').toLowerCase();
    for (const h of headers || []) {
      if (String(h?.name || '').toLowerCase() === lower) return String(h.value || '');
    }
    return '';
  }

  // Replace every `name` header (case-insensitively) in the array with one `{ name, value }`.
  function setHeader(headers, name, value) {
    const lower = name.toLowerCase();
    for (let i = headers.length - 1; i >= 0; i--) {
      if (String(headers[i]?.name || '').toLowerCase() === lower) headers.splice(i, 1);
    }
    headers.push({ name, value });
  }

  function isHtmlContentType(contentType) {
    return HTML_TYPE_RE.test(String(contentType || '').trim());
  }

  // 3xx/304/204 responses carry no document body to rewrite.
  function isRewritableStatus(code) {
    return !code || (code >= 200 && code < 300 && code !== 204 && code !== 205) || code >= 400;
  }

  // ---- Inline scripts, SRI and CSP ----

  // Same predicate as the daemon (`isJavaScriptScriptType` in src/html_assets.mjs): the `type`
  // (lowercased, trimmed, before any ';') is empty, `module`, or a JavaScript MIME type.
  function isJavaScriptScriptType(typeAttr = '') {
    const type = String(typeAttr || '').trim().toLowerCase().split(';')[0].trim();
    return !type || type === 'module' || /^(?:(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/jscript)$/.test(type);
  }

  function parseTagAttrs(attrText) {
    const attrs = new Map();
    const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    const text = String(attrText || '');
    let m;
    while ((m = re.exec(text))) {
      const name = m[1].toLowerCase();
      if (!attrs.has(name)) attrs.set(name, m[2] ?? m[3] ?? m[4] ?? '');
    }
    return attrs;
  }

  /**
   * Splice edited inline `<script>` bodies into live server HTML. `inlinePatches[i].index` is the
   * 0-based ordinal among inline (no `src`) JavaScript `<script>` elements with a non-whitespace
   * body; when `originalBody` is a string the script whose body === originalBody wins (the ordinal is
   * the fallback). All original tag attributes (nonces, ids) are preserved.
   */
  function spliceInlineScripts(html, inlinePatches = []) {
    if (!html || !Array.isArray(inlinePatches) || !inlinePatches.length) return html;
    const patches = inlinePatches.filter((p) => Number.isInteger(p?.index) && typeof p.body === 'string');
    if (!patches.length) return html;
    const src = String(html);
    const slots = [];
    const re = /<!--[\s\S]*?-->|<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;
    let m;
    while ((m = re.exec(src))) {
      if (m[1] === undefined) continue; // HTML comment: inert, never a script slot
      const attrs = parseTagAttrs(m[1]);
      if (attrs.has('src') || !isJavaScriptScriptType(attrs.get('type')) || !m[2].trim()) continue;
      const start = m.index + '<script'.length + m[1].length + 1;
      slots.push({ start, end: start + m[2].length, code: m[2] });
    }
    const used = new Set();
    const edits = [];
    for (const p of patches) {
      let slot = -1;
      if (typeof p.originalBody === 'string') slot = slots.findIndex((sc, i) => !used.has(i) && sc.code === p.originalBody);
      if (slot < 0 && p.index < slots.length && !used.has(p.index)) slot = p.index;
      if (slot < 0) continue;
      used.add(slot);
      edits.push({ start: slots[slot].start, end: slots[slot].end, body: p.body.replace(/<\/script/gi, '<\\/script') });
    }
    let out = src;
    for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.body + out.slice(e.end);
    return out;
  }

  // Drop every `integrity="..."` attribute from markup (a tag's attributes or a whole document).
  function stripIntegrityAttributes(markup) {
    return String(markup || '').replace(/\s+\bintegrity\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  }

  /**
   * Prepare live server HTML for overridden assets: remove `<meta http-equiv=CSP>`, splice edited
   * inline scripts, and strip SRI `integrity` only from `<script>`/`<link>` tags whose src/href is
   * one of `modifiedUrls` (all other SRI stays intact).
   */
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
      return `<${tag}${stripIntegrityAttributes(attrs)}>`;
    });
  }

  // ---- Charset handling: never corrupt non-UTF-8 pages when re-encoding rewritten HTML ----

  function charsetFromContentType(contentType) {
    const m = String(contentType || '').match(/;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i);
    return ((m && (m[1] || m[2] || m[3])) || '').trim();
  }

  // Canonical WHATWG encoding name ('utf-8', 'windows-1252', 'shift_jis', ...) or '' if unknown.
  function normalizeCharsetLabel(label) {
    const raw = String(label || '').trim().replace(/^["']+|["']+$/g, '').trim();
    if (!raw) return '';
    try { return new TextDecoder(raw).encoding; } catch { return ''; }
  }

  // `<meta charset>` / `<meta http-equiv="content-type" content="...; charset=x">` in the first 1024 bytes.
  function sniffMetaCharset(bytes) {
    const n = Math.min(bytes.length, 1024);
    let head = '';
    for (let i = 0; i < n; i++) head += String.fromCharCode(bytes[i]);
    for (const tag of head.match(/<meta\b[^>]*>/gi) || []) {
      const m = tag.match(/\bcharset\s*=\s*["']?\s*([^\s"'>\/;]+)/i);
      if (!m) continue;
      const enc = normalizeCharsetLabel(m[1]);
      if (!enc) continue;
      // A prescan that can read ASCII markup cannot be looking at UTF-16 (HTML spec).
      return enc.startsWith('utf-16') ? 'utf-8' : enc;
    }
    return '';
  }

  /**
   * Decode an HTML response honouring BOM > Content-Type charset > <meta> in first 1024 bytes.
   * Returns { text, charset } or null when the charset is undeclared and the bytes are not valid
   * UTF-8 (rewriting would corrupt the page, so callers must pass it through untouched).
   */
  function decodeHtmlBytes(bytes, contentType) {
    let charset = '';
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) charset = 'utf-8';
    else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) charset = 'utf-16le';
    else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) charset = 'utf-16be';
    if (!charset) charset = normalizeCharsetLabel(charsetFromContentType(contentType));
    if (!charset) charset = sniffMetaCharset(bytes);
    try {
      if (!charset) return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), charset: 'utf-8' };
      return { text: new TextDecoder(charset).decode(bytes), charset };
    } catch {
      return null;
    }
  }

  // After re-encoding to UTF-8, make in-document charset declarations agree with the new bytes.
  function rewriteMetaCharset(html) {
    return String(html)
      .replace(/<meta\b[^>]*>/gi, (tag) => (/\bcharset\s*=/i.test(tag)
        ? tag.replace(/(\bcharset\s*=\s*["']?\s*)[^\s"'>\/;]+/i, '$1utf-8')
        : tag))
      .replace(/^(\s*<\?xml\b[^>]*?\bencoding\s*=\s*)(["'])[^"']*\2/i, '$1$2utf-8$2');
  }

  /**
   * UTF-8 bytes for rewritten HTML that was decoded from `sourceCharset`, for a stream whose
   * response headers are already committed: a non-UTF-8 source gets its <meta> charset rewritten
   * and a UTF-8 BOM, which outranks any transport-layer charset. UTF-8 sources stay BOM-free.
   */
  function encodeRewrittenHtml(html, sourceCharset) {
    const encoder = new TextEncoder();
    if (sourceCharset === 'utf-8') return encoder.encode(html);
    const body = encoder.encode(rewriteMetaCharset(html));
    const out = new Uint8Array(UTF8_BOM.length + body.length);
    out.set(UTF8_BOM, 0);
    out.set(body, UTF8_BOM.length);
    return out;
  }

  // Force `charset=utf-8` on a Content-Type value (keeping the media type and other params).
  function withUtf8Charset(contentType) {
    const ct = String(contentType || '').trim() || 'text/html';
    if (/;\s*charset\s*=/i.test(ct)) return ct.replace(/(;\s*charset\s*=\s*)(?:"[^"]*"|'[^']*'|[^;\s]*)/i, '$1utf-8');
    return `${ct}; charset=utf-8`;
  }

  // Text override bodies are always UTF-8; say so unless the daemon already did.
  function overrideContentType(contentType) {
    const ct = String(contentType || '').trim();
    if (!ct || /;\s*charset\s*=/i.test(ct)) return ct;
    if (/^(?:text\/|application\/(?:x-)?(?:java|ecma)script|application\/(?:[\w.+-]+\+)?(?:json|xml)\b)/i.test(ct)) return `${ct}; charset=utf-8`;
    return ct;
  }

  // ---- Base64 (CDP bodies) ----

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

  function decodeBase64Bytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function decodeBase64Utf8(b64) {
    return new TextDecoder('utf-8').decode(decodeBase64Bytes(b64));
  }

  // ---- CSS hot swap ----

  /**
   * Page-world function for `scripting.executeScript({ func, args: [changedUrls] })`; it must stay
   * self-contained. Swaps each matching stylesheet `<link>` for a cache-busted clone (no SRI) and
   * returns how many it swapped. A link matches by origin+path, or by "hash stem" when the build
   * renamed the file (`app.3f9a2c1d.css` vs `app.77be01aa.css`).
   */
  function hotSwapCssLinks(targets) {
    const normHash = (p) => p.replace(/([.-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{6,}(?=\.css$)/i, '$1*');
    const links = [...document.querySelectorAll('link[rel~="stylesheet"][href]')].filter((el) => {
      try {
        const lu = new URL(el.href, location.href);
        const lBase = lu.origin + lu.pathname;
        const lStem = lu.origin + normHash(lu.pathname);
        return targets.some((t) => {
          try {
            const tu = new URL(t, location.href);
            if (tu.origin + tu.pathname === lBase) return true;
            const tStem = tu.origin + normHash(tu.pathname);
            return tStem === lStem && tStem.includes('*');
          } catch {
            return el.href.split('?')[0] === String(t).split('?')[0];
          }
        });
      } catch { return false; }
    });
    const stamp = String(Date.now());
    for (const oldLink of links) {
      const next = oldLink.cloneNode(false);
      next.removeAttribute('integrity');
      try { const u = new URL(oldLink.href, location.href); u.searchParams.set('_sb_hmr', stamp); next.href = u.href; }
      catch { next.href = oldLink.href + (oldLink.href.includes('?') ? '&' : '?') + '_sb_hmr=' + stamp; }
      next.addEventListener('load', () => oldLink.remove(), { once: true });
      oldLink.parentNode?.insertBefore(next, oldLink.nextSibling);
    }
    return links.length;
  }

  /**
   * Compute Adblock-style toolbar icon badge `{ text, color, title }` for a browser tab URL.
   * Returns an empty badge for unmounted tabs so non-mounted browsing stays visually quiet.
   */
  function computeActionBadge(sites, tabUrl, { killSwitch = false } = {}) {
    const orig = originOf(tabUrl || '');
    if (!orig) return { text: '', color: '#059669', title: 'Sliverback — Mount & Live-Edit Site' };
    const site = (Array.isArray(sites) ? sites : []).find((s) => originOf(s?.origin || s?.url) === orig);
    if (!site) return { text: '', color: '#059669', title: 'Sliverback — Mount & Live-Edit Site' };
    if (killSwitch) return { text: 'OFF', color: '#64748b', title: `Sliverback paused globally (${site.siteKey})` };
    if (site.enabled === false) return { text: '||', color: '#64748b', title: `Sliverback paused on ${site.siteKey}` };
    const errs = Number(site.errorCount || 0);
    if (errs > 0) return { text: errs > 99 ? '99+' : String(errs), color: '#dc2626', title: `Sliverback: ${errs} runtime error(s) on ${site.siteKey}` };
    if (site.drift?.detected) return { text: '!', color: '#d97706', title: `Sliverback: ${site.siteKey} redeployed upstream — run sliverback pull` };
    const ov = Number(site.overrideCount || 0);
    if (ov > 0) return { text: ov > 99 ? '99+' : String(ov), color: '#059669', title: `Sliverback: ${ov} live override(s) on ${site.siteKey}` };
    return { text: '●', color: '#059669', title: `Sliverback mounted on ${site.siteKey}` };
  }

  globalThis.SliverbackExtCore = Object.freeze({
    DEFAULT_DAEMON,
    STATUS_PATH,
    HTML_TYPE_RE,
    UTF8_BOM,
    RELOAD_EVENTS,
    REFRESH_EVENTS,
    TOKEN_HINT,
    normalizeDaemonBase,
    timeoutSignal,
    buildAuthHeaders,
    daemonRequest,
    healthFromError,
    readStatusResponse,
    tokenStateOf,
    readDaemonJson,
    buildScopedWhitelistPacScript,
    originOf,
    enabledOriginsOf,
    originsForSiteKey,
    snapshotSites,
    getHeader,
    setHeader,
    isHtmlContentType,
    isRewritableStatus,
    isJavaScriptScriptType,
    parseTagAttrs,
    spliceInlineScripts,
    stripIntegrityAttributes,
    stripSriAttributes,
    charsetFromContentType,
    normalizeCharsetLabel,
    sniffMetaCharset,
    decodeHtmlBytes,
    rewriteMetaCharset,
    encodeRewrittenHtml,
    withUtf8Charset,
    overrideContentType,
    encodeBase64Bytes,
    encodeBase64Utf8,
    decodeBase64Bytes,
    decodeBase64Utf8,
    hotSwapCssLinks,
    computeActionBadge,
  });
})();

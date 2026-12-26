/**
 * Sliverback extension core: the browser-agnostic logic every Sliverback extension shares
 * (daemon URL/auth/status handling, HTML charset decoding and re-encoding, SRI/CSP stripping,
 * inline-script splicing, override delivery over StreamFilters, override headers, base64 and CSS
 * hot swap). The Node delivery paths (CDP, BiDi, MITM proxy, daemon) import the same HTML rewrite.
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
    return !type || type === 'module' || /^(?:(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/javascript1\.[0-5]|text\/jscript|text\/livescript)$/.test(type);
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

  // Bundler content hashes in JS/CSS file names (`app.3f9a1c2e.js`), replaced by `*` so an override
  // still matches after an upstream redeploy that only renamed the file.
  const BUNDLER_HASH_RE = /([.-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{6,}(?=\.(?:[cm]?js|css)$)/i;

  function normalizeBundlerHashPath(pathname) {
    return String(pathname || '').replace(BUNDLER_HASH_RE, '$1*');
  }

  /** `origin + path` with the bundler hash replaced by `*`, or '' when the URL has no such hash. */
  function normalizeBundlerHashUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const stripped = normalizeBundlerHashPath(u.pathname);
      return stripped === u.pathname ? '' : `${u.origin}${stripped}`;
    } catch {
      return '';
    }
  }

  // One scan over markup: comments, raw-text/RCDATA elements and <template> contents are inert
  // (an HTML parser never yields scripts from them), so they are consumed whole; group 2/3 are a
  // real `<script>`'s attributes and body.
  const ATTRS = `(?:[^>"']|"[^"]*"|'[^']*')*`;
  const SCRIPT_SCAN_RE = new RegExp(
    '<!--[\\s\\S]*?(?:-->|$)'
    + `|<(style|textarea|title|xmp|iframe|noembed|noframes|noscript|template)\\b${ATTRS}>[\\s\\S]*?(?:<\\/\\1\\s*>|$)`
    + `|<script\\b(${ATTRS})>([\\s\\S]*?)<\\/script\\s*>`,
    'gi',
  );

  /**
   * Inline-script slots of `html` in document order: `{ start, end, code }` for every inline (no
   * `src`) JavaScript `<script>` with a non-whitespace body. Slot `i` is inline ordinal `i`, the
   * same numbering the daemon derives from its HTML parser (`getHtmlAssets` in src/html_assets.mjs).
   */
  function findInlineScriptSlots(html) {
    const src = String(html || '');
    const slots = [];
    SCRIPT_SCAN_RE.lastIndex = 0;
    let m;
    while ((m = SCRIPT_SCAN_RE.exec(src))) {
      if (m[2] === undefined) continue; // comment or inert element
      const attrs = parseTagAttrs(m[2]);
      if (attrs.has('src') || !isJavaScriptScriptType(attrs.get('type')) || !m[3].trim()) continue;
      const start = m.index + '<script'.length + m[2].length + 1;
      slots.push({ start, end: start + m[3].length, code: m[3] });
    }
    return slots;
  }

  /**
   * Splice edited inline `<script>` bodies into live server HTML. `inlinePatches[i].index` is the
   * 0-based inline ordinal (see `findInlineScriptSlots`); when `originalBody` is a string the script
   * whose body === originalBody wins (robust against SSR pages that add/remove inline scripts per
   * request) and the ordinal is the fallback (none for a patch marked `exactOnly`). Only script bodies change: every tag attribute
   * (per-request CSP `nonce`, `id`, `type`) and the rest of the live page (SSR payloads, CSRF meta
   * tags) stay as served. `findInlineScripts(html)` may supply the slots from a real HTML parser.
   */
  function spliceInlineScripts(html, inlinePatches = [], { findInlineScripts = findInlineScriptSlots } = {}) {
    if (!html || !Array.isArray(inlinePatches) || !inlinePatches.length) return html;
    const patches = inlinePatches.filter((p) => Number.isInteger(p?.index) && typeof p.body === 'string');
    if (!patches.length) return html;
    const src = String(html);
    const slots = findInlineScripts(src);
    const used = new Set();
    const edits = [];
    const apply = (p, slot) => {
      used.add(slot);
      // `</script` inside the new body would end the element early.
      edits.push({ start: slots[slot].start, end: slots[slot].end, body: p.body.replace(/<\/script/gi, '<\\/script') });
    };
    // Exact matches first, so one patch's ordinal fallback can't take another patch's script.
    const unmatched = patches.filter((p) => {
      const slot = typeof p.originalBody === 'string'
        ? slots.findIndex((sc, i) => !used.has(i) && sc.code === p.originalBody) : -1;
      if (slot >= 0) apply(p, slot);
      return slot < 0;
    });
    for (const p of unmatched) {
      if (!p.exactOnly && p.index < slots.length && !used.has(p.index)) apply(p, p.index);
    }
    let out = src;
    for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.body + out.slice(e.end);
    return out;
  }

  // Drop every `integrity=...` attribute from markup (a tag's attributes or a whole document).
  function stripIntegrityAttributes(markup) {
    return String(markup || '').replace(/\s+\bintegrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi, '');
  }

  const META_CSP_RE = /<meta\b[^>]*\bhttp-equiv\s*=\s*(["']?)content-security-policy(?:-report-only)?\1[^>]*>/gi;
  const SRI_TAG_RE = new RegExp(`<(script|link)\\b(${ATTRS})>`, 'gi');

  // Does the `src`/`href` of a tag refer to one of the overridden URLs (by path, ignoring the query, or
  // by bundler-hash stem after an upstream redeploy)? The page URL is unknown here, so a relative ref
  // matches on whole trailing path segments.
  const REF_BASE = 'https://ref.invalid';
  function refMatchesUrls(ref, targets) {
    const raw = ref.trim().replace(/&amp;/gi, '&');
    let parsed;
    try { parsed = new URL(raw, REF_BASE); } catch { return targets.includes(raw); }
    const absolute = parsed.origin !== REF_BASE;
    const rooted = raw.startsWith('/');
    const refPath = normalizeBundlerHashPath(parsed.pathname);
    return targets.some((u) => {
      let target;
      try { target = new URL(u); } catch { return raw === u || raw.endsWith(u) || u.endsWith(raw); }
      const path = normalizeBundlerHashPath(target.pathname);
      if (absolute) return parsed.host === target.host && path === refPath;
      return rooted ? path === refPath : refPath !== '/' && path.endsWith(refPath);
    });
  }

  function htmlReferencesAsset(html, assetUrl) {
    if (!html || !assetUrl) return false;
    SRI_TAG_RE.lastIndex = 0;
    let m;
    while ((m = SRI_TAG_RE.exec(html))) {
      const attrs = parseTagAttrs(m[2]);
      const ref = attrs.get('src') || attrs.get('href');
      if (ref && refMatchesUrls(ref, [assetUrl])) return true;
    }
    return false;
  }

  /**
   * Inject site-wide standalone CSS/JS additions into live HTML documents on sibling routes
   * that do not already load the host asset (`skipIfAssetUrl`) the addition was appended to.
   */
  function applySiteInjections(html, siteInjections = []) {
    if (!html || !Array.isArray(siteInjections) || !siteInjections.length) return html;
    let out = String(html);
    for (const inj of siteInjections) {
      if (!inj || typeof inj.code !== 'string' || !inj.code) continue;
      if (inj.skipIfAssetUrl && htmlReferencesAsset(out, inj.skipIfAssetUrl)) continue;
      if (inj.kind === 'css') {
        const tag = `<style data-sliverback-site-css="1">${inj.code.replace(/<\/style/gi, '<\\/style')}</style>`;
        if (/<\/head>/i.test(out)) out = out.replace(/<\/head>/i, () => `${tag}</head>`);
        else if (/<head\b[^>]*>/i.test(out)) out = out.replace(/<head\b[^>]*>/i, (m) => `${m}${tag}`);
        else out = `${tag}${out}`;
      } else if (inj.kind === 'js') {
        const tag = `<script data-sliverback-site-js="1">${inj.code.replace(/<\/script/gi, '<\\/script')}</script>`;
        if (/<\/body>/i.test(out)) out = out.replace(/<\/body>(?![\s\S]*<\/body>)/i, () => `${tag}</body>`);
        else out = `${out}${tag}`;
      }
    }
    return out;
  }

  /**
   * Prepare live server HTML for overridden assets, the one implementation every delivery path
   * (extensions, CDP, WebDriver BiDi, MITM proxy) uses:
   *   - remove `<meta http-equiv=Content-Security-Policy>` (unless `stripMetaCsp: false`),
   *   - splice edited inline scripts (`inlinePatches`, see `spliceInlineScripts`),
   *   - apply site-wide CSS/JS injections (`siteInjections`, deduplicated against `skipIfAssetUrl`),
   *   - strip SRI `integrity` only from `<script>`/`<link>` tags whose src/href is one of
   *     `modifiedUrls` (array or Set); all other SRI stays intact.
   */
  function rewriteHtmlForOverrides(html, modifiedUrls = [], { stripMetaCsp = true, inlinePatches = [], siteInjections = [], findInlineScripts } = {}) {
    if (!html) return html;
    let out = String(html);
    if (stripMetaCsp) out = out.replace(META_CSP_RE, '');
    if (Array.isArray(inlinePatches) && inlinePatches.length) {
      out = spliceInlineScripts(out, inlinePatches, findInlineScripts ? { findInlineScripts } : {});
    }
    if (Array.isArray(siteInjections) && siteInjections.length) {
      out = applySiteInjections(out, siteInjections);
    }
    const targets = [...(modifiedUrls || [])].filter(Boolean).map(String);
    if (!targets.length) return out;
    return out.replace(SRI_TAG_RE, (full, tag, attrText) => {
      const attrs = parseTagAttrs(attrText);
      const ref = attrs.get('src') || attrs.get('href');
      if (!ref || !refMatchesUrls(ref, targets)) return full;
      return `<${tag}${stripIntegrityAttributes(attrText)}>`;
    });
  }

  // Extension-facing name: meta-CSP removal + inline splice + SRI strip for `modifiedUrls`.
  function stripSriAttributes(html, modifiedUrls = [], inlinePatches = []) {
    return rewriteHtmlForOverrides(html, modifiedUrls, { inlinePatches });
  }

  // One char per byte: markup can be edited without knowing (or changing) an ASCII-compatible
  // document's charset, and unchanged text maps back to the exact original bytes.
  function bytesToByteString(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 32768) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return out;
  }

  function byteStringToBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
    return out;
  }

  const SRI_TAG_OPEN_RE = /<(?:script|link)\b/gi;
  const SRI_TAG_WHOLE_RE = new RegExp(`<(?:script|link)\\b${ATTRS}>`, 'iy');
  const MAX_SRI_CARRY = 1024 * 1024;

  // Where a chunk can be cut without splitting a `<script>`/`<link>` start tag.
  function sriSafeCut(str) {
    let cut = str.length;
    let last = -1;
    SRI_TAG_OPEN_RE.lastIndex = 0;
    for (let m; (m = SRI_TAG_OPEN_RE.exec(str));) last = m.index;
    if (last >= 0) {
      SRI_TAG_WHOLE_RE.lastIndex = last;
      if (!SRI_TAG_WHOLE_RE.test(str)) cut = last;
    }
    const tail = str.slice(-7).toLowerCase();
    const lt = tail.lastIndexOf('<');
    if (lt >= 0) {
      const frag = tail.slice(lt);
      if ('<script'.startsWith(frag) || '<link'.startsWith(frag)) cut = Math.min(cut, str.length - frag.length);
    }
    return str.length - cut > MAX_SRI_CARRY ? str.length : cut;
  }

  /**
   * Streaming SRI strip for a document whose overridden assets are known locally: `push(bytes)`
   * returns the bytes that can go out now (a start tag cut by a chunk boundary is held back until
   * complete), `flush()` the held-back rest; `changed` tells whether any `integrity` was removed.
   * Byte-preserving, so a document without a matching integrity attribute goes out unmodified.
   */
  function createSriStreamStripper(modifiedUrls) {
    const urls = [...(modifiedUrls || [])];
    let carry = '';
    let changed = false;
    const run = (text) => {
      if (!text) return new Uint8Array(0);
      const out = rewriteHtmlForOverrides(text, urls, { stripMetaCsp: false });
      if (out !== text) changed = true;
      return byteStringToBytes(out);
    };
    return {
      push(bytes) {
        const str = carry + bytesToByteString(bytes);
        const cut = sriSafeCut(str);
        carry = str.slice(cut);
        return run(str.slice(0, cut));
      },
      flush() {
        const str = carry;
        carry = '';
        return run(str);
      },
      get changed() { return changed; },
    };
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

  // ---- Override delivery: one engine for every response-rewriting extension ----

  // Catastrophe line for buffering one original response in an extension (a whole HTML document
  // has to be held to rewrite it). Not a tuning knob: real pages are orders of magnitude smaller.
  // A response over it is handed back to the browser unmodified, and that is always reported.
  const MAX_REWRITE_BUFFER_BYTES = 128 * 1024 * 1024;
  const CSP_HEADER_RE = /^content-security-policy(?:-report-only)?$/i;

  /** Daemon answer that replaces the whole response body (`hit`/`matched` + string `body`). */
  function hasFullOverride(ov) {
    return Boolean(ov && (ov.hit || ov.matched) && typeof ov.body === 'string');
  }

  /** Daemon answer that rewrites the live HTML (SRI strip, inline-script patches, and/or site-wide CSS/JS). */
  function hasHtmlPatch(ov) {
    return Boolean(ov && ((Array.isArray(ov.stripSriUrls) && ov.stripSriUrls.length)
      || (Array.isArray(ov.inlinePatches) && ov.inlinePatches.length)
      || (Array.isArray(ov.siteInjections) && ov.siteInjections.length)));
  }

  function isDocumentRequestType(type) {
    return type === 'main_frame' || type === 'sub_frame';
  }

  /**
   * Turn a caller's decision for one response into a delivery plan. `decision`:
   *   - `ov`: the daemon's `/v1/override` answer (full override or HTML patch), or null
   *   - `transformDocument(html, plan)`: optional (async) extra HTML transform, e.g. injecting a
   *     runtime; applied to HTML documents after the shared rewrite
   *   - `headInsert(plan)`: optional; markup to insert right after `<head>` when the transform is
   *     only that insertion (lets a declared-length UTF-8 document stream instead of buffering);
   *     return null when it is not available synchronously
   *   - `localSriUrls`: overridden asset URLs known without a daemon lookup; an HTML document that
   *     has no override of its own loses `integrity` only on tags referencing them, streamed and
   *     byte-preserving (a document without such a tag goes out unmodified)
   *   - `relaxCsp`: override the default (drop CSP headers whenever something is rewritten,
   *     unless the daemon said `relaxCsp: false`; never for a local SRI strip alone)
   *   - `reason`: why nothing is rewritten (reported with the pass-through)
   */
  function planDelivery(details, responseHeaders, decision = {}, { maxBufferBytes = MAX_REWRITE_BUFFER_BYTES } = {}) {
    const d = decision || {};
    const ov = d.ov || null;
    const headers = responseHeaders || [];
    const contentType = getHeader(headers, 'content-type');
    const type = details?.type || '';
    const htmlResponse = contentType ? isHtmlContentType(contentType) : type === 'main_frame';
    const full = hasFullOverride(ov);
    const overrideHtml = full && isDocumentRequestType(type)
      && (ov.contentType ? isHtmlContentType(ov.contentType) : htmlResponse);
    const patch = !full && htmlResponse && hasHtmlPatch(ov);
    const transform = typeof d.transformDocument === 'function' && (full ? overrideHtml : htmlResponse)
      ? d.transformDocument : null;
    const contentLength = getHeader(headers, 'content-length');
    const declaredLength = /^\d+$/.test(contentLength) ? Number(contentLength) : -1;
    const charset = normalizeCharsetLabel(charsetFromContentType(contentType));
    const localSri = [...(d.localSriUrls || [])].filter(Boolean);
    const sri = !full && !patch && htmlResponse && localSri.length && !charset.startsWith('utf-16') ? localSri : null;
    const plan = {
      ...d,
      ov,
      type,
      contentType,
      charset,
      htmlResponse,
      full,
      overrideHtml,
      patch,
      transform,
      sri,
      sriOnly: Boolean(sri) && !transform,
      rewrite: full || patch || Boolean(transform) || Boolean(sri),
      // For identity encoding the wire length is the body length.
      streamable: declaredLength >= 0 && !getHeader(headers, 'transfer-encoding') && !getHeader(headers, 'content-encoding'),
      declaredLength,
      reason: d.reason || '',
      degraded: false,
    };
    if (plan.rewrite && !full && !plan.sriOnly && declaredLength > maxBufferBytes) {
      // Too large to buffer: a local SRI strip still streams; everything else is handed back.
      if (sri) Object.assign(plan, { transform: null, sriOnly: true, capped: true });
      else Object.assign(plan, { rewrite: false, patch: false, transform: null, reason: 'buffer_cap', degraded: true });
    }
    if (!plan.rewrite && !plan.reason) plan.reason = hasHtmlPatch(ov) ? 'not_html' : 'no_override';
    plan.relaxCsp = plan.rewrite && (typeof d.relaxCsp === 'boolean'
      ? d.relaxCsp
      : (full || patch ? ov.relaxCsp !== false : Boolean(plan.transform)));
    return plan;
  }

  /**
   * Response headers for a plan whose body is rewritten (null when nothing changes): CSP dropped
   * when relaxing, Content-Length dropped, and Content-Type made to say what is actually sent
   * (the override's type, or UTF-8 for re-encoded text).
   */
  function deliveryResponseHeaders(plan, responseHeaders) {
    if (!plan?.rewrite) return null;
    const original = responseHeaders || [];
    let headers = original.filter((h) => {
      const name = String(h?.name || '');
      if (/^content-length$/i.test(name)) return false;
      return !(plan.relaxCsp && CSP_HEADER_RE.test(name));
    });
    // A local SRI strip changes nothing else: leave headers alone unless Content-Length is set.
    if (plan.sriOnly) return headers.length === original.length ? null : headers;
    if (plan.full && plan.ov.contentType) {
      setHeader(headers, 'Content-Type', overrideContentType(plan.ov.contentType));
    } else if (plan.charset && plan.charset !== 'utf-8' && !plan.sriOnly && (plan.full || plan.htmlResponse)) {
      headers = headers.map((h) => (/^content-type$/i.test(String(h?.name || '')) ? { ...h, value: withUtf8Charset(h.value) } : h));
    }
    return headers;
  }

  // A full override's body; HTML documents lose their SRI (`stripSri`, the daemon's default), since
  // the assets they reference may be overridden too.
  function overrideBodyText(plan) {
    const text = plan.ov.body;
    return plan.overrideHtml && plan.ov.stripSri !== false ? stripIntegrityAttributes(text) : text;
  }

  /**
   * Body for a planned response, as text: `{ kind: 'override' | 'rewrite', text, charset }` or
   * `{ kind: 'passthrough', reason, degraded }` (send the original bytes). Live HTML is decoded with
   * its real charset, rewritten by `rewriteHtmlForOverrides` and then by the caller's `transformDocument`.
   */
  async function renderDeliveryBody(plan, bytes) {
    if (!plan?.rewrite) return { kind: 'passthrough', reason: plan?.reason || 'no_override', degraded: Boolean(plan?.degraded) };
    if (plan.full) {
      let text = overrideBodyText(plan);
      if (plan.transform) text = await plan.transform(text, plan);
      return { kind: 'override', text: String(text), charset: 'utf-8' };
    }
    // Decode with the page's real charset (BOM > header > <meta>); undeclared non-UTF-8 -> null.
    const decoded = decodeHtmlBytes(bytes || new Uint8Array(0), plan.contentType);
    if (!decoded) return { kind: 'passthrough', reason: 'undeclared_charset', degraded: true };
    let text = decoded.text;
    if (plan.patch) text = rewriteHtmlForOverrides(text, plan.ov.stripSriUrls || [], { inlinePatches: plan.ov.inlinePatches || [], siteInjections: plan.ov.siteInjections || [] });
    else if (plan.sri) text = rewriteHtmlForOverrides(text, plan.sri, { stripMetaCsp: false });
    if (plan.transform) text = await plan.transform(text, plan);
    return { kind: 'rewrite', text: String(text), charset: decoded.charset };
  }

  function concatBytes(chunks, total) {
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  /**
   * Outcome bookkeeping shared by every delivery path: `report(details, outcome)` counts
   * `{ kind, reason, bytes, degraded }` into `stats`, and a degraded outcome (an edit that could not
   * be applied, so the original response went out) is also logged and kept as `lastDegraded`.
   */
  function createDeliveryReporter({ onOutcome = null, logger = typeof console !== 'undefined' ? console : null } = {}) {
    const stats = { override: 0, rewrite: 0, stream: 0, passthrough: 0, degraded: 0, reasons: {}, lastDegraded: null };
    function report(details, outcome) {
      stats[outcome.kind] = (stats[outcome.kind] || 0) + 1;
      if (outcome.kind === 'passthrough') stats.reasons[outcome.reason] = (stats.reasons[outcome.reason] || 0) + 1;
      if (outcome.degraded) {
        stats.degraded++;
        stats.lastDegraded = { url: details?.url || '', type: details?.type || '', reason: outcome.reason, bytes: outcome.bytes || 0, at: Date.now() };
        try { logger?.warn?.(`[sliverback] edit not applied, original response delivered (${outcome.reason}): ${details?.url || ''}`); } catch {}
      }
      try { onOutcome?.(details, outcome); } catch {}
    }
    return { stats, report };
  }

  /**
   * Response rewriting over `webRequest.filterResponseData` StreamFilters (Firefox; also any
   * adapter that offers the same filter interface). The browser-specific policy comes in as hooks:
   *   - `openFilter(requestId)`: returns the StreamFilter
   *   - `decide(details, responseHeaders)`: async decision for `planDelivery` (headers are null
   *     when the response started before `onHeadersReceived` ran)
   *   - `onOutcome(details, outcome)`: every finished response, `{ kind, reason, bytes, degraded }`;
   *     kind is override | rewrite | stream | passthrough
   *   - `count(name, amount)`: optional performance counters (bufferedBytes, streamedDocuments)
   *   - `maxBufferBytes`: catastrophe line (default `MAX_REWRITE_BUFFER_BYTES`)
   * Wire `attach` to `onBeforeRequest` (blocking) and `headersReceived` to `onHeadersReceived`
   * (blocking, responseHeaders), and `forget` to request completion; `release` is for adapters
   * that emulate StreamFilters and cannot deliver a body. Pass-throughs that drop an
   * edit (buffer cap, undecodable charset, errors) are logged, counted in `stats` and reported.
   */
  function createStreamFilterRewriter({
    openFilter,
    decide,
    onOutcome = null,
    count = null,
    maxBufferBytes = MAX_REWRITE_BUFFER_BYTES,
    logger = typeof console !== 'undefined' ? console : null,
  } = {}) {
    const pending = new Map();
    const { stats, report } = createDeliveryReporter({ onOutcome, logger });
    const tally = (name, amount) => { try { count?.(name, amount); } catch {} };

    function attach(details) {
      const id = details.requestId;
      const filter = openFilter(id);
      const st = { details, filter, chunks: [], bytes: 0, plan: null, planPromise: null, discard: false, passthrough: false, done: false, started: false };
      pending.set(id, st);
      const finish = () => { if (pending.get(id) === st) pending.delete(id); };
      const ensurePlan = (responseHeaders) => {
        st.planPromise ??= Promise.resolve()
          .then(() => decide(details, responseHeaders))
          .then((decision) => planDelivery(details, responseHeaders, decision, { maxBufferBytes }))
          .catch((err) => ({ rewrite: false, reason: 'decision_error', degraded: true, error: String(err?.message || err) }))
          .then((plan) => {
            st.plan = plan;
            if (!plan.rewrite) passThrough(plan.reason, plan.degraded);
            else if (plan.full) { st.discard = true; st.chunks = []; st.bytes = 0; }
            return plan;
          });
        return st.planPromise;
      };
      // Hand the stream back to the browser: buffered bytes first, then the rest untouched (at the
      // end of the response the caller closes the filter instead). A StreamFilter accepts write()
      // and disconnect() only once it has started (Gecko throws before `onstart`), and the decision
      // usually lands in onHeadersReceived, before that: then `onstart` hands back. If disconnect()
      // is refused, the filter stays attached: `ondata` forwards every chunk and `onstop` closes, so
      // the page always gets the end of its response.
      const handBack = ({ atEnd = false } = {}) => {
        for (const c of st.chunks) filter.write(c);
        st.chunks = [];
        if (atEnd || !filter.disconnect) return;
        try { filter.disconnect(); } catch { return; }
        st.done = true;
        finish();
      };
      const passThrough = (reason, degraded = false, { atEnd = false } = {}) => {
        if (st.done || st.passthrough) return;
        st.passthrough = true;
        const bytes = st.bytes;
        if (st.started) handBack({ atEnd });
        report(details, { kind: 'passthrough', reason, degraded, bytes });
      };
      const writeOutput = (out) => {
        filter.write(out.kind === 'override' ? new TextEncoder().encode(out.text) : encodeRewrittenHtml(out.text, out.charset));
        report(details, { kind: out.kind, reason: '', bytes: st.bytes });
      };
      // A one-byte decoding keeps byte offsets (also for non-ASCII before <head>); only the
      // inserted markup needs encoding.
      // Local SRI strip: every chunk goes out as soon as no start tag is cut in half.
      const sriWrite = (bytes) => { if (bytes.length) filter.write(bytes); };
      const startSri = (plan, kind) => {
        st.sri = createSriStreamStripper(plan.sri);
        st.sriKind = kind;
        for (const c of st.chunks) sriWrite(st.sri.push(c));
        st.chunks = [];
      };
      const tryStreamInsert = (plan, chunk) => {
        if (st.bytes || plan.full || plan.patch || !plan.transform || typeof plan.headInsert !== 'function'
          || !plan.streamable || (plan.charset && plan.charset !== 'utf-8') || (!filter.disconnect && !plan.sri) || chunk.length > maxBufferBytes) return false;
        const head = /<head\b(?:[^>"']|"[^"]*"|'[^']*')*>/i.exec(new TextDecoder('windows-1252').decode(chunk.subarray(0, 8192)));
        if (!head) return false;
        const insert = plan.headInsert(plan);
        if (typeof insert !== 'string') return false;
        const offset = head.index + head[0].length;
        if (!filter.buffersWholeResponse) tally('streamedDocuments', 1);
        if (plan.sri) {
          // The rest of the document still needs the SRI strip: keep filtering instead of handing back.
          startSri(plan, 'stream');
          sriWrite(st.sri.push(chunk.subarray(0, offset)));
          sriWrite(st.sri.flush());
          filter.write(new TextEncoder().encode(insert));
          sriWrite(st.sri.push(chunk.subarray(offset)));
          return true;
        }
        filter.write(chunk.subarray(0, offset));
        filter.write(new TextEncoder().encode(insert));
        if (offset < chunk.length) filter.write(chunk.subarray(offset));
        // The rest of the body is untouched: hand it back (or forward it, if disconnect is refused).
        st.passthrough = true;
        handBack();
        report(details, { kind: 'stream', reason: '', bytes: chunk.length });
        return true;
      };

      filter.onstart = () => {
        st.started = true;
        if (st.passthrough) { if (!st.done) handBack(); return; }
        if (!st.planPromise) { void ensurePlan(null); return; }
        const plan = st.plan;
        // The whole replacement is known and needs no document transform: send it now and never
        // read the original body.
        if (plan?.full && !plan.transform && !st.done) {
          st.done = true;
          writeOutput({ kind: 'override', text: overrideBodyText(plan) });
          try { filter.close(); } catch {}
          finish();
        }
      };

      filter.ondata = (event) => {
        const chunk = new Uint8Array(event.data);
        if (st.passthrough) { filter.write(chunk); return; }
        if (st.done || st.discard) return;
        if (st.sri) { sriWrite(st.sri.push(chunk)); st.bytes += chunk.length; return; }
        if (st.plan && tryStreamInsert(st.plan, chunk)) { st.bytes += chunk.length; return; }
        if (st.plan?.sriOnly) {
          if (!st.bytes && chunk.length >= 2 && ((chunk[0] === 0xff && chunk[1] === 0xfe) || (chunk[0] === 0xfe && chunk[1] === 0xff))) {
            passThrough('utf16_document', false);
            filter.write(chunk);
            return;
          }
          startSri(st.plan, 'rewrite');
          sriWrite(st.sri.push(chunk));
          st.bytes += chunk.length;
          return;
        }
        st.chunks.push(chunk);
        st.bytes += chunk.length;
        if (st.bytes > maxBufferBytes) { passThrough('buffer_cap', true); return; }
        tally('bufferedBytes', chunk.length);
      };

      filter.onstop = async () => {
        if (st.passthrough) {
          if (!st.done) { st.done = true; try { filter.close(); } catch {} finish(); }
          return;
        }
        if (st.done) return;
        let wrote = false;
        try {
          const plan = await ensurePlan(null);
          if (st.passthrough || st.done) return;
          if (!st.sri && plan.sriOnly) startSri(plan, 'rewrite'); // planned after the body arrived
          if (st.sri) {
            sriWrite(st.sri.flush());
            wrote = true;
            // Capped: the SRI strip streamed, but the document transform had to be dropped.
            if (plan.capped) report(details, { kind: 'passthrough', reason: 'buffer_cap', degraded: true, bytes: st.bytes });
            else if (st.sriKind === 'stream' || st.sri.changed) report(details, { kind: st.sriKind, reason: '', bytes: st.bytes });
            else report(details, { kind: 'passthrough', reason: 'no_matching_integrity', degraded: false, bytes: st.bytes });
            return;
          }
          const out = await renderDeliveryBody(plan, concatBytes(st.chunks, st.bytes));
          if (out.kind === 'passthrough') {
            passThrough(out.reason, out.degraded, { atEnd: true });
            return;
          }
          writeOutput(out);
          wrote = true;
        } catch (err) {
          if (!wrote && !st.passthrough) {
            passThrough('rewrite_error', true, { atEnd: true });
            try { logger?.warn?.('[sliverback] rewrite failed:', err); } catch {}
          }
        } finally {
          if (!st.done) {
            st.done = true;
            try { filter.close(); } catch {}
            finish();
          }
        }
      };

      filter.onerror = () => {
        st.done = true;
        finish();
        try { filter.close(); } catch {}
      };
      st.ensurePlan = ensurePlan;
      st.passThrough = passThrough;
      return st;
    }

    /** `onHeadersReceived`: decide, and return the header changes for a rewritten response. */
    function headersReceived(details) {
      const st = pending.get(details.requestId);
      if (!st) return {};
      return st.ensurePlan(details.responseHeaders || []).then((plan) => {
        const headers = deliveryResponseHeaders(plan, details.responseHeaders);
        return headers ? { responseHeaders: headers } : {};
      });
    }

    return {
      attach,
      headersReceived,
      forget(requestId) { pending.delete(requestId); },
      // An adapter could not feed the body (too large to even read, transport error): hand the
      // response back unmodified and report it.
      release(requestId, reason, { degraded = true } = {}) { pending.get(requestId)?.passThrough(reason, degraded); },
      pending,
      stats,
    };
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
    normalizeBundlerHashPath,
    normalizeBundlerHashUrl,
    findInlineScriptSlots,
    spliceInlineScripts,
    applySiteInjections,
    stripIntegrityAttributes,
    rewriteHtmlForOverrides,
    stripSriAttributes,
    createSriStreamStripper,
    charsetFromContentType,
    normalizeCharsetLabel,
    sniffMetaCharset,
    decodeHtmlBytes,
    rewriteMetaCharset,
    encodeRewrittenHtml,
    withUtf8Charset,
    overrideContentType,
    MAX_REWRITE_BUFFER_BYTES,
    hasFullOverride,
    hasHtmlPatch,
    planDelivery,
    deliveryResponseHeaders,
    renderDeliveryBody,
    createDeliveryReporter,
    createStreamFilterRewriter,
    encodeBase64Bytes,
    encodeBase64Utf8,
    decodeBase64Bytes,
    decodeBase64Utf8,
    hotSwapCssLinks,
    computeActionBadge,
  });
})();

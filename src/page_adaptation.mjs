/**
 * Page Disaggregation & Adaptation Primitives (`src/page_adaptation.mjs`).
 *
 * Pure, dependency-free helpers transferred from collaborative page disaggregation:
 *   - `isMutativeRequest`: distinguishes GraphQL read-only POST queries (JSON, batched JSON,
 *     and `application/x-www-form-urlencoded`) from state-changing mutations/writes.
 *   - `sameImageVariant`: normalizes responsive image / DPR / CDN sizing URLs.
 *   - `isAlikeSummary` / `isSettledSummary`: verifies DOM text & covering-overlay parity across reloads/edits.
 *   - `recoverMojibakeBytes`: restores UTF-8 bytes misdecoded as Windows-1252 when `charset` is omitted.
 *   - `isBotChallengePage` / `hasSubstantialText`: detects WAF / bot interstitials vs real content pages.
 *   - `SECRET_INPUT_SELECTORS` / `SECRET_INPUT_SELECTOR`: canonical secret-field selector for redaction.
 */

export const SECRET_INPUT_SELECTORS = Object.freeze([
  'input[type="password" i]',
  '[autocomplete*="cc-" i]',
  '[autocomplete*="-password" i]',
  '[autocomplete="one-time-code" i]',
  '[data-sliverback-redact]',
  '[data-sensitive]',
]);

export const SECRET_INPUT_SELECTOR = SECRET_INPUT_SELECTORS.join(',');

const READONLY_METHODS = /^(?:GET|HEAD|OPTIONS)$/i;
const GRAPHQL_QUERY_START = /^\s*(?:query\b|\{|fragment\b)/;

/**
 * True when an HTTP request may mutate server state.
 * GraphQL sends read-only queries as `POST` (JSON, batched JSON array, or form-encoded `query=`);
 * those return `false`, while GraphQL mutations and all other non-GET/HEAD/OPTIONS requests return `true`.
 */
export function isMutativeRequest({ method = 'GET', body = null } = {}) {
  if (READONLY_METHODS.test(String(method || 'GET'))) return false;
  if (body == null) return true;
  let raw = '';
  if (typeof body === 'string') {
    if (!body.length || body.length > 1_000_000) return true;
    raw = body;
  } else if (body instanceof Uint8Array || ArrayBuffer.isView(body)) {
    const view = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    if (!view.length || view.length > 1_000_000) return true;
    raw = new TextDecoder().decode(view);
  } else if (body instanceof ArrayBuffer) {
    if (!body.byteLength || body.byteLength > 1_000_000) return true;
    raw = new TextDecoder().decode(new Uint8Array(body));
  } else {
    return true;
  }
  const isQueryText = (text) => typeof text === 'string' && GRAPHQL_QUERY_START.test(text) && !/\bmutation\b/.test(text);
  try {
    const parsed = JSON.parse(raw);
    const all = Array.isArray(parsed) ? parsed : [parsed];
    return !(all.length > 0 && all.every((q) => q && typeof q === 'object' && isQueryText(q.query)));
  } catch {
    if (raw.includes('query=') && !raw.includes('mutation')) {
      try {
        const params = new URLSearchParams(raw);
        const q = params.get('query');
        if (q && isQueryText(q)) return false;
      } catch { /* treat as write */ }
    }
    return true;
  }
}

/** Recognizes URLs that differ only by responsive image size, quality, or DPR (1x vs 2x thumbnails). */
const IMG_VARIANT_RE = /([?&](?:w|h|width|height|dpr|scale|s|size|quality|q)=)\d+(?:\.\d+)?|(=[whs]\d+(?:-[whs]\d+)*(?:-[a-z0-9]+)*)(?=$|[?#&/])|(\/(?:w|h|dpr)_\d+(?:\.\d+)?(?:,(?:w|h|dpr|c|f|q)_[^/,]+)*\/)/gi;

/** True when two image/asset URLs point to the same logical image at different DPR or display widths. */
export function sameImageVariant(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  const norm = (u) => u.replace(IMG_VARIANT_RE, (_, p1, p2, p3) => (p1 ? `${p1}#` : p2 ? '=# ' : p3 ? '/#/' : '#'));
  const na = norm(sa);
  return na !== sa && na === norm(sb);
}

/**
 * Verify that `after` preserved most of `before`'s visible text lines (>= `minOverlap`, default 60%)
 * and did not introduce any new covering overlay that wasn't already present in `before`.
 */
export function isAlikeSummary(before, after, { minOverlap = 0.6 } = {}) {
  const bLines = Array.isArray(before?.lines) ? before.lines : [];
  const aLines = Array.isArray(after?.lines) ? after.lines : [];
  const bOver = Array.isArray(before?.over) ? before.over : [];
  const aOver = Array.isArray(after?.over) ? after.over : [];
  const set = new Set(aLines);
  const shared = bLines.filter((l) => set.has(l)).length;
  return shared >= bLines.length * minOverlap && aOver.every((o) => bOver.includes(o));
}

/**
 * True when a page has settled between two consecutive summaries: visible lines overlap >= 90%
 * and the count of covering overlays has stabilized.
 */
export function isSettledSummary(before, now, { minStability = 0.9 } = {}) {
  const bLines = Array.isArray(before?.lines) ? before.lines : [];
  const nLines = Array.isArray(now?.lines) ? now.lines : [];
  const bOver = Array.isArray(before?.over) ? before.over : [];
  const nOver = Array.isArray(now?.over) ? now.over : [];
  const known = new Set(bLines);
  return nLines.length > 0
    && nLines.filter((l) => known.has(l)).length >= minStability * Math.max(bLines.length, nLines.length)
    && nOver.length === bOver.length;
}

const WESTERN = new Map(
  [...new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 256 }, (_, i) => i))].map((c, i) => [c, i]),
);

/**
 * Recover original UTF-8 bytes when a browser or upstream server served charset-less text
 * as Windows-1252 (turning `·` into `Â·`, `—` into `â€”`, etc.). Leaves valid non-mojibake
 * bytes and responses with an explicit `charset=` untouched.
 */
export function recoverMojibakeBytes(bytes, contentType = '') {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (/charset/i.test(String(contentType || '')) || !/^text\/|javascript|json|xml/i.test(String(contentType || '')) || !buf.some((b) => b > 127)) {
    return buf;
  }
  try {
    const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const text = strict.decode(buf);
    const sent = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      const byte = code < 128 ? code : WESTERN.get(text[i]);
      if (byte === undefined) return buf;
      sent[i] = byte;
    }
    strict.decode(sent);
    return sent;
  } catch {
    return buf;
  }
}

/** Decode a response buffer to UTF-8 text, automatically recovering charset-less Windows-1252 mojibake. */
export function decodeResponseTextClean(bytes, contentType = '') {
  const fixed = recoverMojibakeBytes(bytes, contentType);
  return new TextDecoder('utf-8').decode(fixed);
}

const CHECK_STATUS = new Set([202, 403, 429, 503]);

/** True when an HTML body contains substantial readable text (> 600 chars after stripping tags/scripts/styles). */
export function hasSubstantialText(htmlOrBytes, minChars = 600) {
  const text = typeof htmlOrBytes === 'string'
    ? htmlOrBytes
    : new TextDecoder('utf-8').decode(htmlOrBytes instanceof Uint8Array ? htmlOrBytes : new Uint8Array(htmlOrBytes || []));
  const visible = text
    .replace(/<(script|style|title|svg)\b[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return visible.length > minChars;
}

/**
 * True when an HTTP response looks like a WAF / bot-check interstitial (Cloudflare, Akamai, AWS WAF, DataDome)
 * rather than a real page with readable content.
 */
export function isBotChallengePage({ status = 200, headers = {}, body = '' } = {}) {
  const code = Number(status) || 200;
  const ct = String(headers?.['content-type'] ?? headers?.['Content-Type'] ?? '');
  const html = typeof body === 'string'
    ? body
    : new TextDecoder('latin1').decode(body instanceof Uint8Array ? body : new Uint8Array(body || []));
  if (CHECK_STATUS.has(code) && (!ct || /html/i.test(ct)) && /<script/i.test(html) && !hasSubstantialText(html)) {
    return true;
  }
  // Also catch 200 OK JS-challenge shells with unmistakable WAF markers and minimal readable content.
  if (!hasSubstantialText(html, 400) && /(?:cf-browser-verification|challenges\.cloudflare\.com\/turnstile|__cf_chl_|_cf_chl_opt|awswaf\.com|captcha-delivery\.com|datadome|just a moment\.\.\.)/i.test(html)) {
    return true;
  }
  return false;
}

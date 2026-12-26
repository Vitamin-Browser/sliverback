/**
 * Firefox WebDriver BiDi Live Override Interceptor (`firefox_bidi_interceptor.mjs`).
 *
 * Gives `sliverback open --engine firefox` the exact same zero-extension, zero-cert
 * cross-browser dev loop as Chromium CDP:
 *   - Uses Firefox's native WebDriver BiDi (`network.addIntercept`, `network.provideResponse`,
 *     `network.continueRequest`, `browsingContext.navigate`, `browsingContext.reload`, `script.evaluate`)
 *   - Strips `integrity="..."` and `<meta http-equiv="Content-Security-Policy">` on HTML for mounted origins
 *   - Subscribes to Sliverback daemon SSE (`/v1/events`) for instant reload on `git push` + sends ack!
 */

import { rewriteHtmlForOverrides } from './sliverback_daemon.mjs';
import { DEFAULT_MAX_BODY_BYTES } from './daemon_plugins.mjs';
import { BidiConnection } from './browser_protocol.mjs';
import {
  buildCornerPillScript,
  buildCssHotSwapExpression,
  buildReloadMatcher,
  corsReflectHeaders,
  decodeHtmlBody,
  fetchMountState,
  normalizeHtmlCharsetDeclarations,
  originOfUrl,
  withUtf8Charset,
} from './cdp_interceptor.mjs';

// A page is rewritten as one string in memory; past the daemon's memory guard the browser loads it
// itself, without the overrides' rewrites, and that is reported as a warning.
const MAX_REWRITE_HTML_BYTES = DEFAULT_MAX_BODY_BYTES;
const warnRewriteSkipped = (url, bytes) => console.warn(
  `[sliverback-firefox] ${url}: page of ${bytes} bytes is over ${MAX_REWRITE_HTML_BYTES} bytes; served without its overrides' rewrites (SRI/CSP/inline patches)`);
// Never forwarded to our own upstream fetch (connection-level, or must be recomputed by the HTTP client).
const NO_FORWARD_REQUEST_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding',
  'upgrade', 'content-length', 'accept-encoding', 'if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'if-range', 'range',
]);

const bidiStr = (value) => ({ type: 'string', value: String(value ?? '') });
const bidiValueText = (v) => (v?.type === 'base64' ? Buffer.from(String(v.value || ''), 'base64').toString('latin1') : String(v?.value ?? ''));

/** First value of a header in a BiDi `[{ name, value: { type, value } }]` header list (case-insensitive). */
function bidiHeader(headers, wanted) {
  const w = String(wanted).toLowerCase();
  for (const h of headers || []) if (String(h?.name || '').toLowerCase() === w) return bidiValueText(h.value);
  return '';
}

/** The request headers the browser was about to send (cookies, UA, language, referer, ...) as a plain object. */
function forwardableRequestHeaders(headers) {
  const out = {};
  for (const h of headers || []) {
    const name = String(h?.name || '');
    if (!name || NO_FORWARD_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    out[name] = bidiValueText(h.value);
  }
  return out;
}

/** Navigations / frames are the only requests whose response is an HTML page worth rewriting. */
function looksLikeDocumentRequest(request) {
  const dest = String(request?.destination || bidiHeader(request?.headers, 'sec-fetch-dest') || '').toLowerCase();
  if (dest) return ['document', 'iframe', 'frame', 'fencedframe'].includes(dest);
  return /text\/html|application\/xhtml\+xml/i.test(bidiHeader(request?.headers, 'accept'));
}

export async function attachSliverbackFirefoxBidi({
  wsUrl = '',
  // An already-connected `BidiConnection` (e.g. `launchBrowser().connection`, which has no BiDi session yet) to run
  // on instead of dialling `wsUrl`. The caller keeps ownership: `close()` stops interception, leaves the socket open.
  connection = null,
  daemonUrl = 'http://127.0.0.1:47821',
  daemonToken = '',
  lookupOverride = null,
  listMountedOrigins = null,
  scopeToMountedOrigins = true,
  autoReload = true,
  showPill = false,
  onLog = () => {},
} = {}) {
  const ownsConnection = !connection;
  const bidi = connection || await new BidiConnection(wsUrl, { commandTimeoutMs: 15_000 }).connect(10_000);

  let activeContext = null;
  try {
    if (!bidi.sessionId) await bidi.send('session.new', { capabilities: {} });
    await bidi.send('session.subscribe', {
      events: ['network.beforeRequestSent', 'browsingContext.load', 'log.entryAdded'],
    });

    const tree = await bidi.send('browsingContext.getTree', {});
    activeContext = tree?.contexts?.[0]?.context || null;
    if (!activeContext) {
      const created = await bidi.send('browsingContext.create', { type: 'tab' });
      activeContext = created.context;
    }
  } catch (err) {
    // Don't leak the WebSocket we opened ourselves when setup fails.
    if (ownsConnection) { try { await bidi.close(); } catch {} }
    throw err;
  }

  let sseController = null;
  let stopped = false;
  let currentUrl = '';
  let siteInfoByOrigin = Object.create(null);
  let mountedOrigins = new Set();
  let siteOriginsByKey = new Map(); // siteKey -> Set<origin> (also for disabled sites, kept across status blips)
  let handlersReady = false;
  let interceptId = null;
  let interceptKey = '';
  let interceptChain = Promise.resolve();
  const errorCountsBySite = new Map();
  const stats = { overriddenResponses: 0, sriStrippedResponses: 0, reloads: 0, cssHotSwaps: 0 };

  const authHeaders = () => {
    const h = {};
    if (daemonToken) {
      h['X-Sliverback-Token'] = daemonToken;
      h['Authorization'] = `Bearer ${daemonToken}`;
    }
    return h;
  };

  function siteKeyForUrl(urlStr) {
    try {
      return siteInfoByOrigin[new URL(urlStr).origin]?.siteKey || '';
    } catch {
      return '';
    }
  }

  /** No mount information exists, so every request has to be inspected (injected `lookupOverride`, no daemon, ...). */
  const isUnscoped = () => !scopeToMountedOrigins || !daemonUrl || Boolean(lookupOverride && !listMountedOrigins);

  async function refreshSiteInfo() {
    if (typeof listMountedOrigins === 'function') {
      try {
        const next = new Set();
        for (const o of (await listMountedOrigins()) || []) {
          const orig = originOfUrl(o);
          if (orig) next.add(orig);
        }
        mountedOrigins = next;
      } catch {}
      await syncIntercept();
      return;
    }
    if (!daemonUrl) return;
    // A failed / unauthenticated status answer keeps the previous state (never "nothing is mounted").
    const state = await fetchMountState({ daemonUrl, headers: authHeaders() });
    if (!state.ok) return;
    const next = Object.create(null);
    const nextMounted = new Set();
    const nextSiteOrigins = new Map();
    for (const site of state.sites) {
      nextSiteOrigins.set(site.siteKey, site.origins);
      const errCount = Math.max(site.errorCount, errorCountsBySite.get(site.siteKey) || 0);
      next[site.mainOrigin] = {
        siteKey: site.siteKey,
        enabled: site.enabled,
        rev: site.rev,
        overrideCount: site.overrideCount,
        drift: site.drift,
        errorCount: errCount,
      };
      if (site.enabled) for (const o of site.origins) nextMounted.add(o);
    }
    siteInfoByOrigin = next;
    mountedOrigins = nextMounted;
    siteOriginsByKey = nextSiteOrigins;
    await syncIntercept();
  }

  /** `null` = intercept everything, `[]` = intercept nothing, else BiDi URL patterns for the mounted origins. */
  function interceptPatterns() {
    if (isUnscoped()) return null;
    const patterns = [];
    for (const origin of [...mountedOrigins].sort()) {
      try {
        const u = new URL(origin);
        const protocol = u.protocol.replace(/:$/, '');
        patterns.push({
          type: 'pattern',
          protocol,
          hostname: u.hostname.replace(/^\[|\]$/g, ''),
          port: u.port || (protocol === 'https' ? '443' : '80'),
        });
      } catch {}
    }
    return patterns;
  }

  /**
   * Keep the network intercept scoped to the mounted origins: only their requests ever block on a daemon round-trip.
   * (BiDi treats an empty `urlPatterns` list as "match everything", so "nothing mounted" means no intercept at all.)
   */
  function syncIntercept() {
    const run = async () => {
      if (!handlersReady || stopped || bidi.closed) return;
      const patterns = interceptPatterns();
      const key = JSON.stringify(patterns);
      if (key === interceptKey) return;
      const prevId = interceptId;
      if (patterns && patterns.length === 0) {
        interceptId = null;
        interceptKey = key;
        if (prevId) await bidi.send('network.removeIntercept', { intercept: prevId }).catch(() => {});
        return;
      }
      let res;
      try {
        res = await bidi.send('network.addIntercept', { phases: ['beforeRequestSent'], ...(patterns ? { urlPatterns: patterns } : {}) });
      } catch (err) {
        // Firefox without urlPatterns support: fall back to a blanket intercept (the handler skips unmounted origins cheaply).
        try {
          res = await bidi.send('network.addIntercept', { phases: ['beforeRequestSent'] });
        } catch (err2) {
          onLog({ event: 'intercept_error', error: String(err2?.message || err2 || err) });
          return;
        }
      }
      interceptId = res?.intercept || null;
      interceptKey = key;
      if (prevId) await bidi.send('network.removeIntercept', { intercept: prevId }).catch(() => {});
    };
    interceptChain = interceptChain.then(run, run);
    return interceptChain;
  }

  async function injectCornerPill() {
    if (!showPill || !activeContext || !Object.keys(siteInfoByOrigin).length) return;
    try {
      await bidi.send('script.evaluate', {
        expression: buildCornerPillScript(siteInfoByOrigin),
        target: { context: activeContext },
        awaitPromise: false,
        resultOwnership: 'none',
      });
    } catch {}
  }

  function updateCornerPillLive(patch) {
    if (!showPill || !activeContext) return;
    void bidi.send('script.evaluate', {
      expression: `document.getElementById('__sliverback_pill_host')?.__sbUpdate?.(${JSON.stringify(patch)})`,
      target: { context: activeContext },
      awaitPromise: false,
      resultOwnership: 'none',
    }).catch(() => {});
  }

  await refreshSiteInfo();

  async function resolveOverride(reqUrl) {
    if (typeof lookupOverride === 'function') {
      const hit = await lookupOverride(reqUrl);
      if (!hit) return null;
      if (hit.passthroughHtmlSriStrip) {
        // Same shape as the CDP interceptor: inline-script patches ride along on the HTML passthrough.
        return {
          hit: false,
          stripSriUrls: hit.modifiedUrls || [],
          ...(hit.inlinePatches ? { inlinePatches: hit.inlinePatches } : {}),
          ...(hit.siteInjections ? { siteInjections: hit.siteInjections } : {}),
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

  // Intercept at beforeRequestSent so we can serve live overrides (or fetch & strip SRI/CSP on HTML)
  // without relying on Firefox's response-body mutation APIs. The intercept itself is created/updated by
  // `syncIntercept()` once the handler below is registered, scoped to the mounted origins.

  bidi.onEvent(async (ev) => {
    if (ev.method === 'browsingContext.load') {
      // The initial about:blank load can be delivered late (after the real page's load); only
      // http(s) loads may move the tracked URL, or errors would stop mapping to their site.
      if (ev.params?.url && /^https?:/i.test(String(ev.params.url))) currentUrl = String(ev.params.url);
      if (showPill) {
        await refreshSiteInfo();
        await injectCornerPill();
      }
      return;
    }
    if (ev.method === 'log.entryAdded') {
      const p = ev.params || {};
      const level = String(p.level || 'info');
      const text = String(p.text || '');
      const isErr = level === 'error' || /hydration|did not match|mismatch/i.test(text);
      if (isErr) {
        let sk = siteKeyForUrl(currentUrl);
        if (!sk) {
          // The tracked URL can lag the page (event ordering); ask the browser where the source context is.
          const ctx = p.source?.context || activeContext;
          try {
            const tree = ctx ? await bidi.send('browsingContext.getTree', { root: ctx, maxDepth: 0 }) : null;
            const liveUrl = tree?.contexts?.[0]?.url || '';
            sk = siteKeyForUrl(liveUrl);
            if (sk && ctx === activeContext) currentUrl = liveUrl;
          } catch {}
        }
        if (sk) {
          const nextCount = (errorCountsBySite.get(sk) || 0) + 1;
          errorCountsBySite.set(sk, nextCount);
          updateCornerPillLive({ errorCount: nextCount });
        }
        if (daemonUrl) {
          void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/telemetry`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({
              siteKey: sk || undefined,
              level,
              kind: p.type === 'javascript' ? 'exception' : 'console_error',
              message: text,
              url: currentUrl || p.source?.context || '',
            }),
            signal: AbortSignal.timeout(1500),
          }).catch(() => {});
        }
      }
      return;
    }
    if (ev.method !== 'network.beforeRequestSent') return;
    const params = ev.params || {};
    if (!params.isBlocked) return;
    const requestId = params.request?.request;
    const reqUrl = params.request?.url || '';
    const method = String(params.request?.method || 'GET').toUpperCase();
    const reqHeaders = params.request?.headers || [];

    const cont = () => bidi.send('network.continueRequest', { request: requestId }).catch(() => {});

    if (!/^https?:\/\//i.test(reqUrl) || !['GET', 'HEAD'].includes(method)) {
      await cont();
      return;
    }
    // Cheap local gate (also covers the window while the scoped intercept is being re-synced).
    if (!isUnscoped() && !mountedOrigins.has(originOfUrl(reqUrl))) {
      await cont();
      return;
    }

    try {
      const ov = await resolveOverride(reqUrl);
      if (!ov) {
        await cont();
        return;
      }
      if (ov.hit && typeof ov.body === 'string') {
        await bidi.send('network.provideResponse', {
          request: requestId,
          statusCode: 200,
          reasonPhrase: 'OK',
          headers: [
            { name: 'Content-Type', value: bidiStr(ov.contentType || 'application/javascript; charset=utf-8') },
            { name: 'Cache-Control', value: bidiStr('no-store, max-age=0') },
            { name: 'X-Sliverback-Override', value: bidiStr('1') },
            // Overrides may be fetched cross-origin (module scripts, fonts) and may not exist upstream: reflect Origin.
            ...corsReflectHeaders(bidiHeader(reqHeaders, 'origin')).map((h) => ({ name: h.name, value: bidiStr(h.value) })),
          ],
          body: { type: 'string', value: ov.body },
        });
        stats.overriddenResponses++;
        onLog({ event: 'override_applied', url: reqUrl, virtualPath: ov.virtualPath || '' });
        return;
      }

      const wantsRewrite = (Array.isArray(ov.stripSriUrls) && ov.stripSriUrls.length)
        || (Array.isArray(ov.inlinePatches) && ov.inlinePatches.length)
        || (Array.isArray(ov.siteInjections) && ov.siteInjections.length);
      // Only HTML navigations need the fetch-and-rewrite round trip; every other request flows through untouched.
      if (wantsRewrite && method === 'GET' && looksLikeDocumentRequest(params.request)) {
        // Fetch upstream HTML AS THE BROWSER WOULD (cookies, UA, language, referer, ...): without them logged-in
        // users would be served the logged-out page. Redirects are relayed, not followed, so the browser follows
        // them itself (cookie jar, new beforeRequestSent for the target).
        const up = await fetch(reqUrl, {
          method: 'GET',
          headers: forwardableRequestHeaders(reqHeaders),
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
        });
        const relayedHeaders = (extra = []) => {
          const list = [];
          for (const [k, v] of up.headers.entries()) {
            const lk = k.toLowerCase();
            if (lk === 'set-cookie') continue; // handled below (one header per cookie)
            if (['content-length', 'content-encoding', 'transfer-encoding', 'content-security-policy', 'content-security-policy-report-only', 'etag', 'last-modified', 'content-type', 'cache-control'].includes(lk)) continue;
            list.push({ name: k, value: bidiStr(v) });
          }
          // Set-Cookie is deliberately preserved: the browser never sees the real upstream response (we provide
          // it), so dropping Set-Cookie would silently lose sessions / CSRF cookies. Firefox applies Set-Cookie
          // from provideResponse headers to its own cookie jar (verified against Firefox 145).
          for (const cookie of up.headers.getSetCookie?.() || []) list.push({ name: 'Set-Cookie', value: bidiStr(cookie) });
          return [...list, ...extra];
        };
        if (up.status >= 300 && up.status < 400) {
          await up.body?.cancel().catch(() => {});
          await bidi.send('network.provideResponse', {
            request: requestId,
            statusCode: up.status,
            reasonPhrase: up.statusText || 'Redirect',
            headers: relayedHeaders([{ name: 'Cache-Control', value: bidiStr('no-store, max-age=0') }]),
            body: { type: 'string', value: '' },
          });
          return;
        }
        const ct = up.headers.get('content-type') || '';
        const declaredLen = Number(up.headers.get('content-length') || 0);
        if (!/^(?:text\/html|application\/xhtml\+xml)\b/i.test(ct) || declaredLen > MAX_REWRITE_HTML_BYTES) {
          // Not rewritable (non-HTML document, or too big to buffer): drop our copy and let the browser fetch it.
          if (declaredLen > MAX_REWRITE_HTML_BYTES && /html/i.test(ct)) warnRewriteSkipped(up.url || '', declaredLen);
          await up.body?.cancel().catch(() => {});
          await cont();
          return;
        }
        const rawBuf = Buffer.from(await up.arrayBuffer());
        const decoded = decodeHtmlBody(rawBuf, ct);
        if (!decoded.ok || rawBuf.length > MAX_REWRITE_HTML_BYTES) {
          // Unknown charset (or too big to rewrite): relay the exact bytes instead of corrupting the page.
          if (rawBuf.length > MAX_REWRITE_HTML_BYTES) warnRewriteSkipped(up.url || '', rawBuf.length);
          await bidi.send('network.provideResponse', {
            request: requestId,
            statusCode: up.status,
            reasonPhrase: up.statusText || 'OK',
            headers: relayedHeaders([
              { name: 'Content-Type', value: bidiStr(ct) },
              { name: 'Cache-Control', value: bidiStr('no-store, max-age=0') },
            ]),
            body: { type: 'base64', value: rawBuf.toString('base64') },
          });
          return;
        }
        const cleaned = normalizeHtmlCharsetDeclarations(rewriteHtmlForOverrides(decoded.text, new Set(ov.stripSriUrls || []), {
          stripMetaCsp: true,
          inlinePatches: ov.inlinePatches || [],
          siteInjections: ov.siteInjections || [],
        }));
        await bidi.send('network.provideResponse', {
          request: requestId,
          statusCode: up.status,
          reasonPhrase: up.statusText || 'OK',
          headers: relayedHeaders([
            { name: 'Content-Type', value: bidiStr(withUtf8Charset(ct)) },
            { name: 'Cache-Control', value: bidiStr('no-store, max-age=0') },
          ]),
          body: { type: 'string', value: cleaned },
        });
        stats.sriStrippedResponses++;
        onLog({ event: 'html_sri_stripped', url: reqUrl });
        return;
      }
      await cont();
    } catch {
      await cont();
    }
  });
  handlersReady = true;
  await syncIntercept();

  /** All top-level tabs (browsingContexts) whose current URL belongs to the site / `'*'` / origin filter. */
  async function matchingContexts({ siteKey = '' } = {}) {
    const matches = buildReloadMatcher({
      siteKey,
      mountedOrigins,
      siteOrigins: siteOriginsByKey,
      unscoped: isUnscoped(),
    });
    if (!matches) return null; // no safe filter: touch nothing
    const tree = await bidi.send('browsingContext.getTree', {});
    return (tree?.contexts || []).filter((c) => !c.parent && matches(c.url));
  }

  async function hotSwapCss({ siteKey = '', changedUrls = [], publicationId = '', rev = '' } = {}) {
    if (!Array.isArray(changedUrls) || !changedUrls.length) {
      return await reload({ siteKey, publicationId, rev });
    }
    try {
      const contexts = await matchingContexts({ siteKey });
      if (!contexts) {
        onLog({ event: 'reload_skipped', siteKey, reason: 'no_site_filter' });
        return 0;
      }
      let swapped = 0;
      let swappedTabs = 0;
      for (const ctx of contexts) {
        try {
          const res = await bidi.send('script.evaluate', {
            expression: buildCssHotSwapExpression(changedUrls),
            target: { context: ctx.context },
            awaitPromise: true,
            resultOwnership: 'none',
          });
          const n = Number(res?.result?.value || 0);
          if (n > 0) { swapped += n; swappedTabs++; }
        } catch {}
      }
      if (swapped === 0) return await reload({ siteKey, publicationId, rev });
      stats.cssHotSwaps += swappedTabs;
      updateCornerPillLive({ rev: rev || undefined, errorCount: 0 });
      if (daemonUrl && siteKey) {
        void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/sites/publication-loaded`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ siteKey, publicationId, rev, hmrCss: true, swapped }),
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
      }
      onLog({ event: 'css_hot_swapped', siteKey, swapped });
      return swappedTabs;
    } catch {
      return await reload({ siteKey, publicationId, rev });
    }
  }

  /**
   * Reload every tab (not just the first one) whose origin belongs to `siteKey` (`'*'`/empty = all mounted sites).
   * Nothing is reloaded when no filter can be derived.
   */
  async function reload({ siteKey = '', publicationId = '', rev = '' } = {}) {
    try {
      const contexts = await matchingContexts({ siteKey });
      if (!contexts) {
        onLog({ event: 'reload_skipped', siteKey, reason: 'no_site_filter' });
        return 0;
      }
      const results = await Promise.all(contexts.map(async (ctx) => {
        try {
          try {
            await bidi.send('browsingContext.reload', { context: ctx.context, ignoreCache: true, wait: 'complete' });
          } catch {
            await bidi.send('browsingContext.reload', { context: ctx.context, wait: 'complete' });
          }
          return 1;
        } catch (err) {
          onLog({ event: 'reload_error', siteKey, error: String(err?.message || err) });
          return 0;
        }
      }));
      const reloaded = results.reduce((a, b) => a + b, 0);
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
    } catch (err) {
      onLog({ event: 'reload_error', siteKey, error: String(err?.message || err) });
      return 0;
    }
  }

  const sleepUnref = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
  const SSE_IDLE_MS = 45_000; // daemon pings every 15s; silence for 3 pings means a dead stream
  if (autoReload && daemonUrl) {
    sseController = new AbortController();
    bidi.onClose?.(() => { stopped = true; try { sseController?.abort(); } catch {} });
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
              let parsed = {};
              try { parsed = JSON.parse(dataStr); } catch {}
              if (eventName === 'connected') {
                // (Re)connected: toggles/captures may have happened while we were away, so resync the mounts.
                backoffMs = 1000;
                try { await refreshSiteInfo(); } catch {}
                continue;
              }
              if (['push_published', 'preview_updated'].includes(eventName) && parsed.siteKey) {
                errorCountsBySite.set(parsed.siteKey, 0);
                updateCornerPillLive({ errorCount: 0 });
              }
              if (['site_captured', 'site_toggled', 'site_purged', 'site_drift_detected', 'push_published', 'preview_updated', 'preview_cleared'].includes(eventName)) {
                await refreshSiteInfo();
              }
              if (eventName === 'site_drift_detected' && parsed.drift) {
                updateCornerPillLive({ drift: parsed.drift });
              }
              if (['push_published', 'preview_updated'].includes(eventName)) {
                if (parsed.cssOnly && Array.isArray(parsed.changedUrls) && parsed.changedUrls.length) {
                  await hotSwapCss({
                    siteKey: parsed.siteKey || '',
                    changedUrls: parsed.changedUrls,
                    publicationId: parsed.publicationId || '',
                    rev: parsed.rev || '',
                  });
                } else {
                  await reload({
                    siteKey: parsed.siteKey || '',
                    publicationId: parsed.publicationId || '',
                    rev: parsed.rev || '',
                  });
                }
              } else if (['preview_cleared', 'site_toggled'].includes(eventName)) {
                await reload({
                  siteKey: parsed.siteKey || '',
                  publicationId: parsed.publicationId || '',
                  rev: parsed.rev || '',
                });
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
    bidi,
    wsUrl: String(wsUrl || connection?.wsUrl || ''),
    context: activeContext,
    stats,
    async navigate(url) {
      currentUrl = url;
      await bidi.send('browsingContext.navigate', { context: activeContext, url, wait: 'complete' });
      if (showPill) {
        await refreshSiteInfo();
        await injectCornerPill();
      }
    },
    async evaluate(expression) {
      const res = await bidi.send('script.evaluate', {
        expression,
        target: { context: activeContext },
        awaitPromise: true,
        resultOwnership: 'none',
      });
      return res?.result?.value;
    },
    reload,
    hotSwapCss,
    async close() {
      stopped = true;
      try { sseController?.abort(); } catch {}
      if (ownsConnection) bidi.close();
    },
  };
}

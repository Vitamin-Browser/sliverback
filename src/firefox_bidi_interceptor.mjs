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

class BidiConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.closed = false;
  }

  async connect(timeoutMs = 10_000) {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error(`Firefox BiDi connect timed out: ${this.wsUrl}`));
      }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (ev) => { clearTimeout(timer); reject(new Error(ev?.message || 'BiDi WS error')); }, { once: true });
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(String(ev.data || '')); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.type === 'error') rej(new Error(`BiDi ${msg.error}: ${msg.message}`));
          else res(msg.result || {});
        } else if (msg.type === 'event') {
          for (const fn of this.eventListeners) {
            try { fn(msg); } catch {}
          }
        }
      });
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const { reject: rej } of this.pending.values()) rej(new Error('BiDi WS closed'));
        this.pending.clear();
      });
    });
  }

  send(method, params = {}) {
    if (!this.ws || this.closed) return Promise.reject(new Error('BiDi connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
  }
}

export async function attachSliverbackFirefoxBidi({
  wsUrl,
  daemonUrl = 'http://127.0.0.1:47821',
  daemonToken = '',
  lookupOverride = null,
  autoReload = true,
  onLog = () => {},
} = {}) {
  const bidi = new BidiConnection(wsUrl);
  await bidi.connect();

  await bidi.send('session.new', { capabilities: {} });
  await bidi.send('session.subscribe', {
    events: ['network.beforeRequestSent', 'browsingContext.load', 'log.entryAdded'],
  });

  const tree = await bidi.send('browsingContext.getTree', {});
  let activeContext = tree?.contexts?.[0]?.context || null;
  if (!activeContext) {
    const created = await bidi.send('browsingContext.create', { type: 'tab' });
    activeContext = created.context;
  }

  let sseController = null;
  let stopped = false;
  const stats = { overriddenResponses: 0, sriStrippedResponses: 0, reloads: 0, cssHotSwaps: 0 };

  const authHeaders = () => {
    const h = {};
    if (daemonToken) {
      h['X-Sliverback-Token'] = daemonToken;
      h['Authorization'] = `Bearer ${daemonToken}`;
    }
    return h;
  };

  async function resolveOverride(reqUrl) {
    if (typeof lookupOverride === 'function') {
      const hit = await lookupOverride(reqUrl);
      if (!hit) return null;
      if (hit.passthroughHtmlSriStrip) return { hit: false, stripSriUrls: hit.modifiedUrls || [], relaxCsp: true };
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
  // without relying on Firefox's response-body mutation APIs.
  await bidi.send('network.addIntercept', { phases: ['beforeRequestSent'] });

  bidi.onEvent(async (ev) => {
    if (ev.method === 'log.entryAdded') {
      const p = ev.params || {};
      const level = String(p.level || 'info');
      const text = String(p.text || '');
      if (daemonUrl && (level === 'error' || /hydration|did not match|mismatch/i.test(text))) {
        void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/telemetry`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({
            level,
            kind: p.type === 'javascript' ? 'exception' : 'console_error',
            message: text,
            url: p.source?.context || '',
          }),
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
      }
      return;
    }
    if (ev.method !== 'network.beforeRequestSent') return;
    const params = ev.params || {};
    if (!params.isBlocked) return;
    const requestId = params.request?.request;
    const reqUrl = params.request?.url || '';
    const method = String(params.request?.method || 'GET').toUpperCase();

    const cont = () => bidi.send('network.continueRequest', { request: requestId }).catch(() => {});

    if (!/^https?:\/\//i.test(reqUrl) || !['GET', 'HEAD'].includes(method)) {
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
            { name: 'Content-Type', value: { type: 'string', value: ov.contentType || 'application/javascript; charset=utf-8' } },
            { name: 'Cache-Control', value: { type: 'string', value: 'no-store, max-age=0' } },
            { name: 'X-Sliverback-Override', value: { type: 'string', value: '1' } },
          ],
          body: { type: 'string', value: ov.body },
        });
        stats.overriddenResponses++;
        onLog({ event: 'override_applied', url: reqUrl, virtualPath: ov.virtualPath || '' });
        return;
      }

      if ((Array.isArray(ov.stripSriUrls) && ov.stripSriUrls.length) || (Array.isArray(ov.inlinePatches) && ov.inlinePatches.length)) {
        // Fetch upstream HTML, strip SRI & <meta CSP>, splice nonce-safe inline scripts, drop CSP headers
        const up = await fetch(reqUrl, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
        const ct = up.headers.get('content-type') || '';
        if (/^(?:text\/html|application\/xhtml\+xml)\b/i.test(ct)) {
          const rawHtml = await up.text();
          const cleaned = rewriteHtmlForOverrides(rawHtml, new Set(ov.stripSriUrls || []), {
            stripMetaCsp: true,
            inlinePatches: ov.inlinePatches || [],
          });
          const headers = [];
          for (const [k, v] of up.headers.entries()) {
            const lk = k.toLowerCase();
            if (['content-length', 'content-encoding', 'transfer-encoding', 'content-security-policy', 'content-security-policy-report-only', 'etag', 'last-modified'].includes(lk)) continue;
            headers.push({ name: k, value: { type: 'string', value: v } });
          }
          headers.push({ name: 'Cache-Control', value: { type: 'string', value: 'no-store, max-age=0' } });
          await bidi.send('network.provideResponse', {
            request: requestId,
            statusCode: up.status,
            reasonPhrase: up.statusText || 'OK',
            headers,
            body: { type: 'string', value: cleaned },
          });
          stats.sriStrippedResponses++;
          onLog({ event: 'html_sri_stripped', url: reqUrl });
          return;
        }
      }
      await cont();
    } catch {
      await cont();
    }
  });

  async function hotSwapCss({ siteKey = '', changedUrls = [], publicationId = '', rev = '' } = {}) {
    if (!activeContext || !Array.isArray(changedUrls) || !changedUrls.length) {
      return await reload({ siteKey, publicationId, rev });
    }
    try {
      const expr = `(async () => {
        const targets = ${JSON.stringify(changedUrls)};
        const links = [...document.querySelectorAll('link[rel~="stylesheet"][href]')].filter((el) => {
          try {
            const lu = new URL(el.href, location.href);
            return targets.some((t) => {
              try { const tu = new URL(t, location.href); return tu.origin + tu.pathname === lu.origin + lu.pathname; }
              catch { return el.href.split('?')[0] === String(t).split('?')[0]; }
            });
          } catch { return false; }
        });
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
          } catch { next.href = oldLink.href + '?_sb_hmr=' + stamp; }
          let done = false;
          const finish = (ok) => {
            if (done) return;
            done = true;
            clearTimeout(tm);
            if (ok) { oldLink.remove(); swapped++; } else next.remove();
            resolve();
          };
          const tm = setTimeout(() => finish(true), 3000);
          next.addEventListener('load', () => finish(true), { once: true });
          next.addEventListener('error', () => finish(false), { once: true });
          oldLink.parentNode?.insertBefore(next, oldLink.nextSibling);
        })));
        return swapped;
      })()`;
      const res = await bidi.send('script.evaluate', {
        expression: expr,
        target: { context: activeContext },
        awaitPromise: true,
        resultOwnership: 'none',
      });
      const swapped = Number(res?.result?.value || 0);
      if (swapped === 0) return await reload({ siteKey, publicationId, rev });
      stats.cssHotSwaps++;
      if (daemonUrl && siteKey) {
        void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/sites/publication-loaded`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ siteKey, publicationId, rev, hmrCss: true, swapped }),
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
      }
      onLog({ event: 'css_hot_swapped', siteKey, swapped });
      return 1;
    } catch {
      return await reload({ siteKey, publicationId, rev });
    }
  }

  async function reload({ siteKey = '', publicationId = '', rev = '' } = {}) {
    if (!activeContext) return 0;
    try {
      try {
        await bidi.send('browsingContext.reload', { context: activeContext, ignoreCache: true, wait: 'complete' });
      } catch {
        await bidi.send('browsingContext.reload', { context: activeContext, wait: 'complete' });
      }
      stats.reloads++;
      if (daemonUrl && siteKey) {
        void fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/sites/publication-loaded`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ siteKey, publicationId, rev, reloaded: 1 }),
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
      }
      onLog({ event: 'tabs_reloaded', siteKey, reloaded: 1 });
      return 1;
    } catch (err) {
      onLog({ event: 'reload_error', siteKey, error: String(err?.message || err) });
      return 0;
    }
  }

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
            await new Promise((r) => setTimeout(r, 1500));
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
              if (['push_published', 'preview_updated'].includes(eventName)) {
                let parsed = {};
                try { parsed = JSON.parse(dataStr); } catch {}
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
                let parsed = {};
                try { parsed = JSON.parse(dataStr); } catch {}
                await reload({
                  siteKey: parsed.siteKey || '',
                  publicationId: parsed.publicationId || '',
                  rev: parsed.rev || '',
                });
              }
            }
          }
        } catch {
          if (stopped) break;
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
    })();
  }

  return {
    bidi,
    wsUrl,
    context: activeContext,
    stats,
    async navigate(url) {
      await bidi.send('browsingContext.navigate', { context: activeContext, url, wait: 'complete' });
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
      bidi.close();
    },
  };
}

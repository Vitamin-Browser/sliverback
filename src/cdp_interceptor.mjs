/**
 * Shared Chrome DevTools Protocol (CDP) Live Override Interceptor (`cdp_interceptor.mjs`).
 *
 * Used by BOTH:
 *   - `managed_session.mjs` (`sliverback open` — persistent managed Chrome/Chromium window)
 *   - `chrome_attach.mjs`   (`sliverback attach` — Path 1: attach to user's running Chrome 144+)
 *
 * Uses Node 22's built-in `WebSocket` (zero external browser-automation packages):
 *   - Intercepts response stage (`Fetch.enable`) for mounted origins
 *   - Applies live overrides + strips SRI on HTML + relaxes CSP strictly on mounted origins
 *   - Listens to Sliverback daemon SSE (`/v1/events`) and live-reloads matching tabs on `git push`
 */

import { rewriteHtmlSriForUrls } from './sliverback_daemon.mjs';

const STRIP_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding']);
const CSP_HEADERS = new Set(['content-security-policy', 'content-security-policy-report-only']);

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
  out.push({ name: 'Cache-Control', value: 'no-store' });
  out.push({ name: 'X-Sliverback-Override', value: '1' });
  return out;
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

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });

      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(new Error(ev?.message || `CDP WebSocket error: ${this.wsUrl}`));
      }, { once: true });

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
        for (const { reject: rej } of this.pending.values()) {
          rej(new Error('CDP WebSocket closed'));
        }
        this.pending.clear();
        for (const fn of this.closeListeners) {
          try { fn(); } catch {}
        }
      });
    });
  }

  send(method, params = {}, sessionId = undefined) {
    if (!this.ws || this.closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify(payload));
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
 * Attach live Sliverback response interception + SSE auto-reload onto a CDP WebSocket
 * (either a `/devtools/browser/...` endpoint or a single `/devtools/page/...` endpoint).
 */
export async function attachSliverbackCdp({
  wsUrl,
  daemonUrl = 'http://127.0.0.1:47821',
  daemonToken = '',
  lookupOverride = null, // optional in-process `(url) => override | null`
  autoReload = true,
  onLog = () => {},
} = {}) {
  const cdp = new CdpConnection(wsUrl);
  await cdp.connect();

  const isBrowserEndpoint = /\/devtools\/browser\//i.test(wsUrl);
  const attachedSessions = new Map(); // sessionId -> { targetId, url, type }
  const armPromises = new Map(); // sessionId -> Promise<void>
  let sseController = null;
  let stopped = false;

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
      if (hit.passthroughHtmlSriStrip) {
        return { hit: false, stripSriUrls: hit.modifiedUrls || [], relaxCsp: true };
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
        onLog({ event: 'override_applied', url: reqUrl, virtualPath: ov.virtualPath || '' });
        return;
      }

      if (isResponseStage && Array.isArray(ov.stripSriUrls) && ov.stripSriUrls.length && isHtmlHeader(responseHeaders)) {
        const bodyRes = await cdp.send('Fetch.getResponseBody', { requestId }, sessionId);
        const rawHtml = bodyRes.base64Encoded
          ? Buffer.from(bodyRes.body || '', 'base64').toString('utf8')
          : String(bodyRes.body || '');
        const cleanedHtml = rewriteHtmlSriForUrls(rawHtml, new Set(ov.stripSriUrls));
        const headers = buildFulfillHeaders(responseHeaders, { relaxCsp: true });
        await cdp.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: responseStatusCode,
          responseHeaders: headers,
          body: Buffer.from(cleanedHtml, 'utf8').toString('base64'),
        }, sessionId);
        onLog({ event: 'html_sri_stripped', url: reqUrl });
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
    };
    attachedSessions.set(key, entry);
    const promise = (async () => {
      try {
        await cdp.send('Page.enable', {}, sessionId);
        await cdp.send('Fetch.enable', {
          patterns: [{ urlPattern: '*', requestStage: 'Response' }],
        }, sessionId);
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      } catch {
        attachedSessions.delete(key);
        armPromises.delete(key);
      }
    })();
    armPromises.set(key, promise);
    return promise;
  }

  cdp.onEvent((msg) => {
    if (msg.method === 'Fetch.requestPaused') {
      void handleRequestPaused(msg.sessionId, msg.params);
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
    } else if (msg.method === 'Page.frameNavigated' && !msg.params?.frame?.parentId) {
      const key = msg.sessionId || '__root__';
      const entry = attachedSessions.get(key);
      if (entry) entry.url = msg.params.frame.url;
    }
  });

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

  async function reloadTabs({ siteKey = '', origin = '' } = {}) {
    let reloaded = 0;
    for (const [sid, info] of attachedSessions.entries()) {
      if (info.type !== 'page') continue;
      if (origin && info.url && !info.url.startsWith(origin)) continue;
      try {
        await cdp.send('Page.reload', { ignoreCache: true }, sid === '__root__' ? undefined : sid);
        reloaded++;
      } catch {}
    }
    onLog({ event: 'tabs_reloaded', siteKey, reloaded });
    return reloaded;
  }

  // Subscribe to daemon SSE stream for instant hot-reload on `git push`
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
          let eventName = 'message';
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              let dataStr = '';
              eventName = 'message';
              for (const line of block.split('\n')) {
                if (line.startsWith('event:')) eventName = line.slice(6).trim();
                else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
              }
              if (['push_published', 'preview_updated', 'preview_cleared', 'site_toggled'].includes(eventName)) {
                let parsed = {};
                try { parsed = JSON.parse(dataStr); } catch {}
                await reloadTabs({ siteKey: parsed.siteKey || '' });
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
    cdp,
    wsUrl,
    get attachedCount() { return attachedSessions.size; },
    listTargets: () => [...attachedSessions.entries()].map(([sessionId, info]) => ({ sessionId, ...info })),
    async openTab(url) {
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

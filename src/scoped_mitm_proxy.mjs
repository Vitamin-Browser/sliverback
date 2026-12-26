#!/usr/bin/env node
/**
 * Scoped Local HTTP + HTTPS MITM Proxy (`scoped_mitm_proxy.mjs`).
 *
 * Security invariants:
 *   - Loopback-only (`127.0.0.1`).
 *   - Strict host allowlist on BOTH HTTP requests and HTTPS `CONNECT` tunnels:
 *     non-allowlisted hosts are ALWAYS refused (`403`), and `/pac.js` routes ONLY
 *     mounted/allowlisted hosts through the proxy while everything else stays `DIRECT`.
 *   - Local Root CA (`~/.sliverback/ca/ca.key` mode 0600 + `ca.crt`) with on-demand
 *     per-host SAN leaf certificates strictly for allowlisted hostnames.
 *   - Redacts sensitive headers (`Cookie`, `Set-Cookie`, `Authorization`, CSRF) from logs.
 *   - Rewrites matched asset URLs live from the Sliverback store/daemon, strips SRI
 *     `integrity="..."` attributes for modified scripts/styles, and relaxes CSP on
 *     mounted origins.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { threeWayAstMerge, scanPatchSecurity } from './ast_three_way_merge.mjs';
import { DEFAULT_MAX_BODY_BYTES } from './daemon_plugins.mjs';
import { corsReflectHeaders, decodeHtmlBody, normalizeHtmlCharsetDeclarations, withUtf8Charset } from './cdp_interceptor.mjs';
import { rewriteHtmlForOverrides } from './sliverback_daemon.mjs';
import { ensurePrivateDirectory, getSliverbackHome } from './sliverback_store.mjs';
import { generateHostLeafCert, generateRootCa, validateCaPair } from './x509_certs.mjs';
import '../extensions/shared/sliverback_ext_core.js'; // side effect: sets globalThis.SliverbackExtCore

const SliverbackExtCore = globalThis.SliverbackExtCore;

const SENSITIVE_HEADER_RE = /^(?:cookie|set-cookie|authorization|proxy-authorization|x-csrf-token|x-xsrf-token)$/i;
const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailers', 'transfer-encoding', 'upgrade', 'host',
]);
const CSP_HEADER_RE = /^content-security-policy(?:-report-only)?$/i;

export function redactSensitiveHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    out[k] = SENSITIVE_HEADER_RE.test(k) ? '[REDACTED]' : v;
  }
  return out;
}

/**
 * PAC script routing ONLY the allowlisted hosts to the local proxy (loopback and everything else stays DIRECT).
 * One implementation, shared with the browser extensions: it lives in `extensions/shared/sliverback_ext_core.js`
 * (a classic script that publishes `globalThis.SliverbackExtCore`; also exported as `sliverback/extension-core`).
 */
export const buildScopedWhitelistPacScript = SliverbackExtCore.buildScopedWhitelistPacScript;

/**
 * Generate (once) a local self-signed Root CA under `caDir` using pure Node.js `node:crypto`
 * (zero `openssl` binary required — works identically on Linux, macOS, and Windows).
 */
export function ensureLocalCa(caDir) {
  ensurePrivateDirectory(caDir);
  const keyPath = path.join(caDir, 'ca.key');
  const certPath = path.join(caDir, 'ca.crt');

  const readPair = () => {
    if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) return null;
    try {
      return { key: fs.readFileSync(keyPath, 'utf8'), cert: fs.readFileSync(certPath, 'utf8') };
    } catch {
      return null;
    }
  };
  const asResult = (pair, extra = {}) => ({ keyPath, certPath, key: pair.key, cert: pair.cert, created: false, ...extra });

  const existing = readPair();
  let invalidReason = '';
  if (existing) {
    const check = validateCaPair({ keyPem: existing.key, certPem: existing.cert });
    if (check.ok) return asResult(existing);
    invalidReason = check.reason;
  }

  return withCaDirLock(caDir, () => {
    // Another process may have (re)generated a good CA while we waited for the lock.
    const again = readPair();
    if (again && validateCaPair({ keyPem: again.key, certPem: again.cert }).ok) return asResult(again);

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const file of [keyPath, certPath]) {
      // Keep whatever was there (corrupt / expired / mismatched) instead of destroying it silently.
      if (fs.existsSync(file)) { try { fs.renameSync(file, `${file}.invalid-${stamp}`); } catch {} }
    }
    const generated = generateRootCa();
    // Write both files to temp names first, then rename into place: a crash mid-way can never leave a
    // truncated key/cert behind (a stray new key with the old cert is caught by validateCaPair next start).
    const tmpKey = `${keyPath}.tmp-${process.pid}`;
    const tmpCert = `${certPath}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmpKey, generated.key, { encoding: 'utf8', mode: 0o600, flag: 'w' });
      fs.writeFileSync(tmpCert, generated.cert, { encoding: 'utf8', mode: 0o644, flag: 'w' });
      if (process.platform !== 'win32') fs.chmodSync(tmpKey, 0o600);
      fs.renameSync(tmpKey, keyPath);
      fs.renameSync(tmpCert, certPath);
    } finally {
      for (const f of [tmpKey, tmpCert]) { try { fs.rmSync(f, { force: true }); } catch {} }
    }
    return {
      keyPath,
      certPath,
      key: generated.key,
      cert: generated.cert,
      created: true,
      ...(invalidReason ? { regenerated: true, regeneratedReason: invalidReason } : {}),
    };
  });
}

/** Tiny cross-process lock (exclusive-create lock file) so two proxies starting at once don't generate two CAs. */
function withCaDirLock(caDir, fn) {
  const lockPath = path.join(caDir, 'ca.lock');
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const deadline = Date.now() + 10_000;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > 30_000) { fs.rmSync(lockPath, { force: true }); continue; } // stale
      } catch {}
      if (Date.now() > deadline) throw new Error(`Timed out waiting for the CA lock ${lockPath}`);
      sleep(50);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(lockPath, { force: true }); } catch {}
  }
}

const LEAF_VALID_DAYS = 30;
const LEAF_RENEW_MARGIN_MS = 24 * 60 * 60 * 1000;

/**
 * Sign a short-lived SAN leaf certificate for one allowlisted hostname using pure Node.js `node:crypto`.
 * Cached leaves are re-issued a day before they expire (a long-running proxy would otherwise start serving an
 * expired certificate after ~30 days) or when the signing CA changed.
 */
export function issueHostCertificate(hostname, ca, cache = new Map()) {
  const norm = String(hostname || '').trim().toLowerCase();
  if (!norm || /[^a-z0-9._:-]/.test(norm)) {
    throw new Error(`Invalid hostname for leaf certificate: ${hostname}`);
  }
  const cached = cache.get(norm);
  if (cached && cached.caCert === ca.cert && cached.notAfter && cached.notAfter.getTime() - Date.now() > LEAF_RENEW_MARGIN_MS) {
    return cached;
  }
  const generated = generateHostLeafCert(norm, {
    caKeyPem: ca.key,
    caCertPem: ca.cert,
    validDays: LEAF_VALID_DAYS,
  });
  const entry = { ...generated, caCert: ca.cert };
  cache.set(norm, entry);
  return entry;
}

export function getCaTrustInstructions(certPath, platform = process.platform) {
  if (platform === 'darwin') {
    return `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${certPath}"`;
  }
  if (platform === 'win32') {
    return `certutil -user -addstore Root "${certPath}"`;
  }
  return [
    `# Chrome/Chromium (NSS DB):`,
    `certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n "Sliverback Local Dev CA" -i "${certPath}"`,
    `# Or Debian/Ubuntu system store:`,
    `sudo cp "${certPath}" /usr/local/share/ca-certificates/sliverback-local-ca.crt && sudo update-ca-certificates`,
  ].join('\n');
}

// An override carries whole bundles (patched and base code), so an RPC body is as large as the site's
// scripts: the daemon's memory guard is the only bound.
const MAX_RPC_BODY_BYTES = DEFAULT_MAX_BODY_BYTES;

/** Buffer a JSON request body; bodies over `maxBytes` are drained and rejected with `payload_too_large`. */
function readStreamBuffer(req, maxBytes = MAX_RPC_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let total = 0;
    let exceeded = false;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) { exceeded = true; chunks = []; return; }
      if (!exceeded) chunks.push(c);
    });
    req.on('end', () => {
      if (exceeded) {
        const err = new Error(`request body of ${total} bytes exceeds the limit of ${maxBytes} bytes`);
        err.code = 'payload_too_large';
        err.details = { limitBytes: maxBytes, actualBytes: total,
          remedy: 'Register fewer or smaller overrides per call, or raise SLIVERBACK_MAX_BODY_BYTES.' };
        reject(err);
      } else {
        resolve(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0));
      }
    });
    req.on('error', reject);
    req.on('close', () => reject(new Error('request closed before the body was fully received')));
  });
}

const CONDITIONAL_REQ_HEADERS = new Set(['if-none-match', 'if-modified-since']);
// A page is rewritten as one string in memory; past the daemon's memory guard it is passed through
// unrewritten, and that is reported (a warning and an `X-Sliverback-Rewrite-Skipped` header).
const MAX_HTML_BUFFER_BYTES = DEFAULT_MAX_BODY_BYTES;
const DEFAULT_ALLOWLIST_TTL_MS = 2000;
const ALLOWLIST_RETRY_MS = 1000;
const DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS = 30_000;

const stripBrackets = (h) => String(h || '').replace(/^\[|\]$/g, '');
const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** Send a small fixed body with an explicit Content-Length (also `0` for empty bodies: no chunked framing). */
function sendBody(res, statusCode, headers, body = '') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  if (res.headersSent) { try { res.end(); } catch {} return; }
  res.writeHead(statusCode, { ...headers, 'Content-Length': String(buf.length) });
  res.end(buf);
}

/**
 * `Host` header check for the proxy's own control endpoints (/health, /pac.js): when listening on loopback only
 * `127.0.0.1` / `localhost` / `[::1]` (optionally with our port) may be used. Blocks DNS-rebinding pages from
 * reading the allowlist (i.e. which sites the user is working on).
 */
function isAllowedControlHost(hostHeader, { bindHost, boundPort }) {
  if (!LOOPBACK_BIND_HOSTS.has(stripBrackets(bindHost).toLowerCase())) return true; // deliberate LAN exposure
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(String(hostHeader || '').trim().toLowerCase());
  if (!m) return false;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(m[1])) return false;
  return !m[2] || Number(m[2]) === Number(boundPort);
}

/** Collect up to `maxBytes` of a stream. On overflow the stream is paused with the overflow chunk KEPT in `chunks`. */
function readBounded(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      stream.off('close', onClose);
    };
    const onData = (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total > maxBytes) {
        cleanup();
        stream.pause();
        resolve({ overflow: true, chunks });
      }
    };
    const onEnd = () => { cleanup(); resolve({ overflow: false, chunks }); };
    const onError = (err) => { cleanup(); reject(err); };
    const onClose = () => {
      cleanup();
      if (stream.complete) resolve({ overflow: false, chunks });
      else reject(new Error('upstream closed the connection before the response completed'));
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.on('close', onClose);
  });
}

/**
 * Undo a `Content-Encoding` (gzip, x-gzip, deflate, br, zstd when supported by Node, or a comma list) on a
 * buffered body. Bounds expanded output to `maxOutputLength` when given so a compressed bomb cannot OOM the
 * proxy. Returns `{ ok: true, body }`, or `{ ok: false, encoding }` for an encoding that can't be decoded.
 */
export function decodeContentEncoding(buf, header, { maxOutputLength } = {}) {
  const encodings = String(header || '').split(',').map((e) => e.trim().toLowerCase()).filter((e) => e && e !== 'identity');
  const opts = Number.isFinite(maxOutputLength) && maxOutputLength > 0 ? { maxOutputLength } : undefined;
  let body = buf;
  for (const enc of encodings.reverse()) {
    try {
      if (enc === 'gzip' || enc === 'x-gzip') body = zlib.gunzipSync(body, opts);
      else if (enc === 'br') body = zlib.brotliDecompressSync(body, opts);
      else if (enc === 'zstd' && typeof zlib.zstdDecompressSync === 'function') body = zlib.zstdDecompressSync(body, opts);
      else if (enc === 'deflate') {
        try { body = zlib.inflateSync(body, opts); } catch { body = zlib.inflateRawSync(body, opts); }
      } else return { ok: false, encoding: enc };
    } catch {
      return { ok: false, encoding: enc };
    }
  }
  return { ok: true, body };
}

function openUpstreamRequest({
  targetUrl, method, headers, bodyStream = null, clientRes = null,
  upstreamTlsRejectUnauthorized = true, headersTimeoutMs = DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const mod = parsed.protocol === 'https:' ? https : http;
    const reqHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      const lk = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lk) || CONDITIONAL_REQ_HEADERS.has(lk) || lk === 'accept-encoding' || lk === 'expect') continue;
      // Request bodies are streamed, so the client's own framing headers stay valid; without a body they would not.
      if (lk === 'content-length' && !bodyStream) continue;
      reqHeaders[k] = v;
    }
    reqHeaders['accept-encoding'] = 'identity';

    let settled = false;
    const upstreamReq = mod.request({
      protocol: parsed.protocol,
      hostname: stripBrackets(parsed.hostname),
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: reqHeaders,
      ...(parsed.protocol === 'https:' ? { rejectUnauthorized: upstreamTlsRejectUnauthorized } : {}),
    });
    // Time out waiting for response *headers* only: SSE / long downloads may legitimately idle for a long time afterwards.
    const headerTimer = setTimeout(() => {
      upstreamReq.destroy(Object.assign(new Error(`upstream did not answer within ${headersTimeoutMs}ms`), { code: 'ETIMEDOUT' }));
    }, headersTimeoutMs);
    headerTimer.unref?.();
    upstreamReq.once('response', (upstreamRes) => {
      clearTimeout(headerTimer);
      settled = true;
      resolve(upstreamRes);
    });
    upstreamReq.on('error', (err) => {
      clearTimeout(headerTimer);
      if (!settled) { settled = true; reject(err); }
    });
    // Client went away (tab closed / navigation cancelled): stop the upstream transfer too.
    if (clientRes) {
      clientRes.once('close', () => {
        clearTimeout(headerTimer);
        if (!clientRes.writableFinished) upstreamReq.destroy();
      });
    }
    if (bodyStream) {
      pipeline(bodyStream, upstreamReq, (err) => {
        if (err && !settled) { settled = true; clearTimeout(headerTimer); reject(err); }
      });
    } else {
      upstreamReq.end();
    }
  });
}

export function createScopedMitmProxy({
  port = Number(process.env.SLIVERBACK_PROXY_PORT || 18777),
  host = '127.0.0.1',
  token = crypto.randomBytes(16).toString('hex'),
  storeDir = null,
  caDir = '',
  daemonUrl = '',
  daemonToken = '',
  allowlist: initialAllowlist = [],
  lookupOverride = null,
  resolveAllowlist = null, // optional `() => Promise<string[]> | string[]`
  enableHttpsMitm = true,
  upstreamTlsRejectUnauthorized = true,
  allowlistTtlMs = DEFAULT_ALLOWLIST_TTL_MS,
  upstreamHeadersTimeoutMs = DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
} = {}) {
  const baseStoreDir = getSliverbackHome(storeDir);
  const resolvedCaDir = caDir || path.join(baseStoreDir, 'ca');
  const allowlist = new Set(initialAllowlist.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean));
  const overrides = new Map(); // fullUrl -> { body, contentType }
  const modifiedUrlKeys = new Set();
  const certCache = new Map();
  const liveSockets = new Set(); // CONNECT tunnels, TLS sockets, upgraded sockets: closed on stop()
  let ca = null;
  let boundPort = port;
  let dynamicAllowlist = { hosts: null, freshUntil: 0, lastFailed: false };
  let allowlistInflight = null;

  const ensureCaReady = () => {
    if (!ca) ca = ensureLocalCa(resolvedCaDir);
    return ca;
  };

  function trackSocket(socket) {
    liveSockets.add(socket);
    socket.once('close', () => liveSockets.delete(socket));
    // A reset by the peer must never become an uncaught exception that takes the whole proxy down.
    socket.on('error', () => {});
    return socket;
  }

  /** Allowlisted hostnames according to the daemon / resolver, or `null` when that lookup failed. */
  async function fetchDynamicAllowlist() {
    if (typeof resolveAllowlist === 'function') {
      try {
        const hosts = new Set();
        for (const h of (await resolveAllowlist()) || []) {
          if (h) hosts.add(String(h).trim().toLowerCase());
        }
        return hosts;
      } catch {
        return null;
      }
    }
    if (!daemonUrl) return new Set();
    try {
      const hdrs = daemonToken ? { 'X-Sliverback-Token': daemonToken } : {};
      const resp = await fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/status`, {
        headers: hdrs,
        signal: AbortSignal.timeout(1500),
      });
      if (!resp.ok) return null;
      const data = await resp.json();
      if (!Array.isArray(data?.sites)) return null; // unauthenticated daemons only report liveness
      const hosts = new Set();
      for (const site of data.sites) {
        if (!site.enabled) continue;
        const urls = [site.url, ...(site.assetOrigins || []), ...(site.overrideUrls || [])];
        for (const u of urls) {
          if (!u) continue;
          try { hosts.add(stripBrackets(new URL(u).hostname).toLowerCase()); } catch {}
        }
      }
      return hosts;
    } catch {
      return null;
    }
  }

  /**
   * Static + daemon-derived allowlist. The daemon answer is cached for `allowlistTtlMs`, and the last good answer
   * keeps being served when the daemon is unreachable (blip / restart): otherwise CONNECTs would start returning
   * 403 — which Chrome does NOT treat as "proxy down", so the PAC `DIRECT` fallback would never kick in.
   * `{ fresh: true }` (PAC / health) always revalidates against the daemon first.
   */
  async function effectiveAllowlist({ fresh = false } = {}) {
    const hosts = new Set(allowlist);
    if (typeof resolveAllowlist !== 'function' && !daemonUrl) return hosts;
    const stale = Date.now() >= dynamicAllowlist.freshUntil;
    if (stale || fresh) {
      if (!allowlistInflight) {
        allowlistInflight = (async () => {
          const got = await fetchDynamicAllowlist();
          dynamicAllowlist = got
            ? { hosts: got, freshUntil: Date.now() + allowlistTtlMs, lastFailed: false }
            : { hosts: dynamicAllowlist.hosts, freshUntil: Date.now() + ALLOWLIST_RETRY_MS, lastFailed: true };
        })().finally(() => { allowlistInflight = null; });
      }
      // Degraded mode (daemon down, cache present): answer from the cache immediately, retry in the background.
      if (!(dynamicAllowlist.hosts && dynamicAllowlist.lastFailed && !fresh)) await allowlistInflight;
    }
    for (const h of dynamicAllowlist.hosts || []) hosts.add(h);
    return hosts;
  }

  async function resolveOverrideForUrl(fullUrl) {
    if (overrides.has(fullUrl)) {
      const ov = overrides.get(fullUrl);
      return { hit: true, body: ov.body, contentType: ov.contentType, relaxCsp: true };
    }
    if (typeof lookupOverride === 'function') {
      const hit = await lookupOverride(fullUrl);
      if (hit) {
        if (hit.passthroughHtmlSriStrip) {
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
    }
    if (daemonUrl) {
      try {
        const hdrs = daemonToken ? { 'X-Sliverback-Token': daemonToken } : {};
        const resp = await fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/override?url=${encodeURIComponent(fullUrl)}`, {
          headers: hdrs,
          signal: AbortSignal.timeout(2500),
        });
        if (resp.ok) return await resp.json();
      } catch {}
    }
    if (modifiedUrlKeys.size > 0) {
      return { hit: false, stripSriUrls: [...modifiedUrlKeys], relaxCsp: true };
    }
    return null;
  }

  async function handleProxiedRequest(req, res, fullUrl) {
    let parsed;
    try { parsed = new URL(fullUrl); } catch {
      sendBody(res, 400, { 'Content-Type': 'text/plain' }, 'bad url');
      return;
    }
    const hostname = stripBrackets(parsed.hostname).toLowerCase();
    const allowed = await effectiveAllowlist();
    if (!allowed.has(hostname)) {
      sendBody(res, 403, { 'Content-Type': 'text/plain' }, `sliverback-proxy refused non-allowlisted host: ${hostname}`);
      return;
    }

    const method = String(req.method || 'GET').toUpperCase();
    const readOnly = method === 'GET' || method === 'HEAD';
    // Overrides replace resources, never side effects: POST/PUT/DELETE/... always reach the real upstream.
    let ov = readOnly ? await resolveOverrideForUrl(fullUrl) : null;
    if (readOnly && ov?.hit && typeof ov.body === 'string') {
      const bodyBuf = Buffer.from(ov.body, 'utf8');
      const headers = {
        'Content-Type': ov.contentType || 'application/javascript; charset=utf-8',
        'Content-Length': String(bodyBuf.length),
        'Cache-Control': 'no-store',
        'X-Sliverback-Override': '1',
      };
      // The override may not exist upstream (no CORS headers there) and may be fetched cross-origin
      // (module scripts, fonts, crossorigin stylesheets): reflect the requesting Origin.
      for (const h of corsReflectHeaders(String(req.headers.origin || ''))) headers[h.name] = h.value;
      res.writeHead(200, headers);
      res.end(bodyBuf);
      return;
    }

    try {
      const hasBody = !readOnly;
      const upstreamRes = await openUpstreamRequest({
        targetUrl: fullUrl,
        method,
        headers: req.headers,
        bodyStream: hasBody ? req : null,
        clientRes: res,
        upstreamTlsRejectUnauthorized,
        headersTimeoutMs: upstreamHeadersTimeoutMs,
      });

      const ct = String(upstreamRes.headers['content-type'] || '');
      const isHtml = /^(?:text\/html|application\/xhtml\+xml)\b/i.test(ct);
      // Write responses (form POST -> HTML page) may still need SRI/CSP/inline rewriting for the page's assets.
      if (!readOnly && isHtml) {
        const rewriteOnly = await resolveOverrideForUrl(fullUrl);
        ov = rewriteOnly ? { ...rewriteOnly, hit: false } : null;
      }
      const hasInlinePatches = Array.isArray(ov?.inlinePatches) && ov.inlinePatches.length > 0;
      const hasSiteInjections = Array.isArray(ov?.siteInjections) && ov.siteInjections.length > 0;
      const needsHtmlRewrite = isHtml && method !== 'HEAD' &&
        ((Array.isArray(ov?.stripSriUrls) && ov.stripSriUrls.length > 0) || hasInlinePatches || hasSiteInjections);

      const passHeaders = {};
      for (const [k, v] of Object.entries(upstreamRes.headers || {})) {
        const lk = k.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lk)) continue;
        if (ov?.relaxCsp && CSP_HEADER_RE.test(lk)) continue;
        passHeaders[k] = v;
      }
      const statusCode = upstreamRes.statusCode || 200;

      if (!needsHtmlRewrite) {
        // Stream directly (supports SSE text/event-stream, large media, and low-latency APIs!).
        // pipeline() tears both sides down on a mid-stream upstream error, so the client never hangs.
        res.writeHead(statusCode, passHeaders);
        pipeline(upstreamRes, res, () => {});
        return;
      }

      const { overflow, chunks } = await readBounded(upstreamRes, MAX_HTML_BUFFER_BYTES);
      if (overflow) {
        // Too large to rewrite safely in memory: stream it through untouched (overflow chunk included).
        console.warn(`[sliverback-proxy] ${fullUrl}: page over ${MAX_HTML_BUFFER_BYTES} bytes served without its overrides' rewrites (SRI/CSP/inline patches)`);
        res.writeHead(statusCode, { ...passHeaders, 'x-sliverback-rewrite-skipped': `html_too_large; limit=${MAX_HTML_BUFFER_BYTES}` });
        for (const c of chunks) res.write(c);
        pipeline(upstreamRes, res, () => {});
        return;
      }
      const rawBuf = Buffer.concat(chunks);
      // We ask for identity, but some origins/CDNs compress anyway. Rewriting compressed bytes as text
      // corrupts the page, so inflate first; an encoding we can't undo is passed through untouched.
      const encodedBody = decodeContentEncoding(rawBuf, upstreamRes.headers['content-encoding'], { maxOutputLength: MAX_HTML_BUFFER_BYTES });
      if (!encodedBody.ok) {
        res.writeHead(statusCode, { ...passHeaders, 'content-length': String(rawBuf.length), 'x-sliverback-rewrite-skipped': `content_encoding; ${encodedBody.encoding}` });
        res.end(rawBuf);
        return;
      }
      const decoded = decodeHtmlBody(encodedBody.body, ct);
      if (!decoded.ok) {
        // Unsupported charset: serve the page byte-for-byte rather than corrupting it.
        res.writeHead(statusCode, { ...passHeaders, 'content-length': String(rawBuf.length) });
        res.end(rawBuf);
        return;
      }
      const cleaned = normalizeHtmlCharsetDeclarations(rewriteHtmlForOverrides(decoded.text, new Set(ov?.stripSriUrls || []), {
        stripMetaCsp: true,
        inlinePatches: ov?.inlinePatches || [],
        siteInjections: ov?.siteInjections || [],
      }));
      const outBuf = Buffer.from(cleaned, 'utf8');
      const outHeaders = {};
      for (const [k, v] of Object.entries(passHeaders)) {
        const lk = k.toLowerCase();
        if (['content-length', 'content-encoding', 'etag', 'last-modified', 'content-type', 'cache-control'].includes(lk)) continue;
        outHeaders[k] = v;
      }
      outHeaders['content-type'] = withUtf8Charset(ct);
      outHeaders['cache-control'] = 'no-store, max-age=0';
      outHeaders['content-length'] = String(outBuf.length);
      res.writeHead(statusCode, outHeaders);
      res.end(outBuf);
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
      sendBody(res, 502, { 'Content-Type': 'text/plain' }, `Upstream proxy error: ${String(err?.message || err)}`);
    }
  }

  /**
   * WebSocket / Upgrade tunnelling for allowlisted hosts (plain `ws://` absolute-form requests and `wss://`
   * inside MITM'd TLS tunnels): forward the handshake verbatim and then pipe both directions.
   */
  async function handleUpgrade(req, socket, head, fullUrl) {
    trackSocket(socket);
    const refuse = (status, text) => {
      try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {}
      socket.destroy();
    };
    let parsed;
    try { parsed = new URL(fullUrl); } catch { refuse(400, 'Bad Request'); return; }
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { refuse(400, 'Bad Request'); return; }
    const hostname = stripBrackets(parsed.hostname).toLowerCase();
    const allowed = await effectiveAllowlist();
    if (socket.destroyed) return;
    if (!allowed.has(hostname)) { refuse(403, 'Forbidden'); return; }

    const mod = parsed.protocol === 'https:' ? https : http;
    const reqHeaders = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      const lk = k.toLowerCase();
      if (lk === 'proxy-connection' || lk === 'proxy-authorization') continue;
      reqHeaders[k] = v;
    }
    const upstreamReq = mod.request({
      protocol: parsed.protocol,
      hostname: stripBrackets(parsed.hostname),
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: req.method || 'GET',
      headers: reqHeaders,
      ...(parsed.protocol === 'https:' ? { rejectUnauthorized: upstreamTlsRejectUnauthorized } : {}),
    });
    const headerTimer = setTimeout(() => upstreamReq.destroy(new Error('upstream did not answer the upgrade')), upstreamHeadersTimeoutMs);
    headerTimer.unref?.();
    const writeHead = (upRes, { closeDelimited = false } = {}) => {
      let raw = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage || ''}\r\n`;
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        const lk = String(upRes.rawHeaders[i]).toLowerCase();
        // The relayed body is Node's already de-chunked stream, ended by closing the socket: a copied
        // `Transfer-Encoding: chunked` would make the client parse it as chunks and corrupt it.
        if (closeDelimited && (lk === 'transfer-encoding' || lk === 'connection' || lk === 'keep-alive')) continue;
        raw += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      }
      if (closeDelimited) raw += 'Connection: close\r\n';
      return `${raw}\r\n`;
    };
    upstreamReq.once('upgrade', (upRes, upSocket, upHead) => {
      clearTimeout(headerTimer);
      trackSocket(upSocket);
      upSocket.setTimeout(0);
      socket.write(writeHead(upRes));
      if (upHead?.length) socket.write(upHead);
      if (head?.length) upSocket.write(head);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      socket.once('close', () => upSocket.destroy());
      upSocket.once('close', () => socket.destroy());
    });
    // Upstream declined the upgrade (auth failure, 404, ...): relay that answer instead of hanging.
    upstreamReq.once('response', (upRes) => {
      clearTimeout(headerTimer);
      socket.write(writeHead(upRes, { closeDelimited: true }));
      pipeline(upRes, socket, () => socket.destroy());
    });
    upstreamReq.on('error', () => { clearTimeout(headerTimer); refuse(502, 'Bad Gateway'); });
    socket.once('close', () => { clearTimeout(headerTimer); upstreamReq.destroy(); });
    upstreamReq.end();
  }

  // Dedicated internal HTTP server for decrypted TLS sockets inside CONNECT tunnels
  const mitmUrlFor = (req) => {
    const hostHdr = String(req.headers.host || req.socket?.__sliverbackHost || '');
    return /^https?:\/\//i.test(req.url || '') ? req.url : `https://${hostHdr}${req.url || '/'}`;
  };
  const mitmHttpServer = http.createServer((req, res) => {
    handleProxiedRequest(req, res, mitmUrlFor(req)).catch((err) => {
      try { sendBody(res, 500, { 'Content-Type': 'text/plain' }, `sliverback proxy error: ${String(err?.message || err)}`); } catch {}
    });
  });
  mitmHttpServer.on('upgrade', (req, socket, head) => {
    void handleUpgrade(req, socket, head, mitmUrlFor(req));
  });

  async function handleControlRequest(req, res) {
    const reqUrl = String(req.url || '/');
    const controlHostOk = () => isAllowedControlHost(req.headers.host, { bindHost: host, boundPort });

    if (reqUrl === '/health') {
      if (!controlHostOk()) {
        sendBody(res, 403, { 'Content-Type': 'application/json' }, JSON.stringify({ ok: false, error: 'forbidden_host' }));
        return;
      }
      const allowed = await effectiveAllowlist({ fresh: true });
      sendBody(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify({
        ok: true,
        port: boundPort,
        httpsMitm: enableHttpsMitm,
        caCertPath: ca?.certPath || path.join(resolvedCaDir, 'ca.crt'),
        whitelisted: [...allowed],
        overrides: overrides.size,
      }));
      return;
    }

    if (reqUrl === '/pac.js') {
      if (!controlHostOk()) {
        sendBody(res, 403, { 'Content-Type': 'text/plain' }, 'forbidden host');
        return;
      }
      const allowed = await effectiveAllowlist({ fresh: true });
      sendBody(res, 200, { 'Content-Type': 'application/x-ns-proxy-autoconfig', 'Cache-Control': 'no-store' }, buildScopedWhitelistPacScript([...allowed], boundPort));
      return;
    }

    if (reqUrl === '/ca.crt') {
      const localCa = ensureCaReady();
      sendBody(res, 200, { 'Content-Type': 'application/x-x509-ca-cert' }, localCa.cert);
      return;
    }

    if (reqUrl === '/rpc' && req.method === 'POST') {
      const supplied = String(req.headers['x-sliverback-token'] || req.headers['x-grease-token'] || '').trim();
      if (supplied !== token) {
        sendBody(res, 401, { 'Content-Type': 'application/json' }, JSON.stringify({ ok: false, error: 'unauthorized_token' }));
        return;
      }
      let rawBody;
      try {
        rawBody = await readStreamBuffer(req);
      } catch (err) {
        if (err?.code === 'payload_too_large') {
          sendBody(res, 413, { 'Content-Type': 'application/json' }, JSON.stringify({ ok: false, error: 'payload_too_large', detail: err.message, ...err.details }));
        }
        return;
      }
      let body;
      try { body = JSON.parse(rawBody.toString('utf8') || '{}'); } catch {
        sendBody(res, 400, { 'Content-Type': 'application/json' }, JSON.stringify({ ok: false, error: 'invalid_json' }));
        return;
      }
      if (body.method === 'whitelist_add') {
        allowlist.add(String(body.host || '').trim().toLowerCase());
        sendBody(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify({ ok: true, whitelisted: [...allowlist] }));
        return;
      }
      if (body.method === 'register_override') {
        if (body.base_code && body.patched_code) {
          const gate = scanPatchSecurity(body.base_code, body.patched_code);
          if (gate.blocked && !body.user_override_security) {
            sendBody(res, 403, { 'Content-Type': 'application/json' }, JSON.stringify({ ok: false, error: 'security_gate_blocked', violations: gate.violations }));
            return;
          }
        }
        overrides.set(String(body.url), {
          body: String(body.patched_code ?? body.body ?? ''),
          contentType: body.content_type || 'application/javascript; charset=utf-8',
        });
        modifiedUrlKeys.add(String(body.url_match || body.url));
        sendBody(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify({ ok: true, overrides: overrides.size }));
        return;
      }
      if (body.method === 'three_way_merge') {
        const m = threeWayAstMerge(body.base || '', body.left || '', body.right || '');
        sendBody(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify(m));
        return;
      }
      sendBody(res, 404, { 'Content-Type': 'application/json' }, JSON.stringify({ ok: false, error: 'unknown_rpc_method' }));
      return;
    }

    if (/^https?:\/\//i.test(reqUrl)) {
      await handleProxiedRequest(req, res, reqUrl);
      return;
    }

    sendBody(res, 404, { 'Content-Type': 'text/plain' }, 'sliverback scoped proxy');
  }

  const server = http.createServer((req, res) => {
    handleControlRequest(req, res).catch((err) => {
      try { sendBody(res, 500, { 'Content-Type': 'text/plain' }, `sliverback proxy error: ${String(err?.message || err)}`); } catch {}
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = String(req.url || '');
    if (/^(?:https?|wss?):\/\//i.test(reqUrl)) {
      void handleUpgrade(req, socket, head, reqUrl);
    } else {
      trackSocket(socket);
      try { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch {}
      socket.destroy();
    }
  });

  // HTTPS CONNECT handler: strictly allowlist-gated MITM TLS termination!
  server.on('connect', async (req, clientSocket, head) => {
    // FIRST thing: a client reset while we await the allowlist (up to 1.5s) must not crash the process.
    trackSocket(clientSocket);

    const rawTarget = String(req.url || '');
    const lastColon = rawTarget.lastIndexOf(':');
    const targetHost = stripBrackets(lastColon > 0 ? rawTarget.slice(0, lastColon) : rawTarget).toLowerCase();
    const targetPort = Number(lastColon > 0 ? rawTarget.slice(lastColon + 1) : 443) || 443;

    const allowed = await effectiveAllowlist();
    if (clientSocket.destroyed) return;
    if (!allowed.has(targetHost)) {
      const denial = 'Refused non-allowlisted CONNECT host';
      try {
        clientSocket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${denial.length}\r\nConnection: close\r\n\r\n${denial}`);
      } catch {}
      setTimeout(() => clientSocket.destroy(), 250).unref?.();
      return;
    }

    if (!enableHttpsMitm) {
      // Blind TCP tunnel fallback when MITM is disabled
      const upSocket = trackSocket(net.connect(targetPort, targetHost));
      upSocket.setTimeout(upstreamHeadersTimeoutMs, () => upSocket.destroy());
      upSocket.once('connect', () => {
        upSocket.setTimeout(0);
        if (clientSocket.destroyed) { upSocket.destroy(); return; }
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upSocket.write(head);
        upSocket.pipe(clientSocket);
        clientSocket.pipe(upSocket);
      });
      upSocket.once('close', () => clientSocket.destroy());
      clientSocket.once('close', () => upSocket.destroy());
      return;
    }

    try {
      const localCa = ensureCaReady();
      const leaf = issueHostCertificate(targetHost, localCa, certCache);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const tlsSocket = new tls.TLSSocket(clientSocket, {
        isServer: true,
        key: leaf.key,
        cert: leaf.cert,
      });
      trackSocket(tlsSocket);
      tlsSocket.__sliverbackHost = targetPort === 443 ? targetHost : `${targetHost}:${targetPort}`;
      clientSocket.once('close', () => tlsSocket.destroy());
      if (head?.length) tlsSocket.unshift(head);
      mitmHttpServer.emit('connection', tlsSocket);
    } catch (err) {
      try {
        clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n${String(err?.message || err)}`);
      } catch {}
      clientSocket.destroy();
    }
  });

  return {
    server,
    token,
    allowlist,
    overrides,
    get port() { return boundPort; },
    get caCertPath() { return ca?.certPath || path.join(resolvedCaDir, 'ca.crt'); },
    ensureCa: ensureCaReady,
    start: () => new Promise((resolve, reject) => {
      if (enableHttpsMitm) ensureCaReady();
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve({
          port: boundPort,
          host,
          token,
          caCertPath: ca?.certPath || null,
          pacUrl: `http://${host}:${boundPort}/pac.js`,
        });
      });
    }),
    stop: () => new Promise((resolve) => {
      // Hijacked sockets (CONNECT tunnels, TLS-in-CONNECT, WebSocket upgrades) are invisible to
      // closeAllConnections(); without destroying them server.close() would wait for them forever.
      for (const s of [...liveSockets]) { try { s.destroy(); } catch {} }
      liveSockets.clear();
      server.closeAllConnections?.();
      mitmHttpServer.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

// Backwards-compatible alias for legacy blind-tunnel callers
export function createCompanionDaemon(opts = {}) {
  return createScopedMitmProxy({ enableHttpsMitm: false, ...opts });
}

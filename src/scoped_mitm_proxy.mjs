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

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { threeWayAstMerge, scanPatchSecurity } from './ast_three_way_merge.mjs';
import { rewriteHtmlForOverrides } from './sliverback_daemon.mjs';
import { ensurePrivateDirectory, getSliverbackHome } from './sliverback_store.mjs';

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

export function buildScopedWhitelistPacScript(whitelistedHosts = [], proxyPort = 18777) {
  const safeHosts = [...new Set(whitelistedHosts.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean))];
  const checks = safeHosts.map((h) => `shExpMatch(host, ${JSON.stringify(h)})`).join(' || ');
  const cond = checks || 'false';
  return [
    'function FindProxyForURL(url, host) {',
    '  host = (host || "").toLowerCase();',
    '  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return "DIRECT";',
    `  if (${cond}) return "PROXY 127.0.0.1:${Number(proxyPort) || 18777}; DIRECT";`,
    '  return "DIRECT";',
    '}',
  ].join('\n');
}

/**
 * Generate (once) a local self-signed Root CA under `caDir` using `openssl`.
 */
export function ensureLocalCa(caDir) {
  ensurePrivateDirectory(caDir);
  const keyPath = path.join(caDir, 'ca.key');
  const certPath = path.join(caDir, 'ca.crt');
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return {
      keyPath,
      certPath,
      key: fs.readFileSync(keyPath, 'utf8'),
      cert: fs.readFileSync(certPath, 'utf8'),
      created: false,
    };
  }
  const tmpCfg = path.join(caDir, `ca.${process.pid}.cnf`);
  fs.writeFileSync(tmpCfg, [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = v3_ca',
    'prompt = no',
    '[dn]',
    'CN = Sliverback Local Development CA',
    'O = Sliverback Local Proxy',
    '[v3_ca]',
    'basicConstraints = critical,CA:TRUE,pathlen:0',
    'keyUsage = critical,keyCertSign,cRLSign',
    'subjectKeyIdentifier = hash',
  ].join('\n'), { mode: 0o600 });

  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath,
      '-out', certPath,
      '-days', '3650',
      '-sha256',
      '-config', tmpCfg,
    ], { stdio: 'pipe', timeout: 15_000 });
    if (process.platform !== 'win32') fs.chmodSync(keyPath, 0o600);
  } finally {
    fs.rmSync(tmpCfg, { force: true });
  }

  return {
    keyPath,
    certPath,
    key: fs.readFileSync(keyPath, 'utf8'),
    cert: fs.readFileSync(certPath, 'utf8'),
    created: true,
  };
}

/**
 * Sign a short-lived SAN leaf certificate for one allowlisted hostname using the local Root CA.
 */
export function issueHostCertificate(hostname, ca, cache = new Map()) {
  const norm = String(hostname || '').trim().toLowerCase();
  if (!norm || /[^a-z0-9._:-]/.test(norm)) {
    throw new Error(`Invalid hostname for leaf certificate: ${hostname}`);
  }
  if (cache.has(norm)) return cache.get(norm);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-cert-'));
  try {
    const keyFile = path.join(tmpDir, 'leaf.key');
    const csrFile = path.join(tmpDir, 'leaf.csr');
    const crtFile = path.join(tmpDir, 'leaf.crt');
    const extFile = path.join(tmpDir, 'leaf.ext');
    const isIp = net.isIP(norm) !== 0;
    const san = isIp ? `IP:${norm}` : `DNS:${norm}`;

    fs.writeFileSync(extFile, [
      'basicConstraints = CA:FALSE',
      'keyUsage = digitalSignature, keyEncipherment',
      'extendedKeyUsage = serverAuth',
      `subjectAltName = ${san}`,
    ].join('\n'), { mode: 0o600 });

    execFileSync('openssl', [
      'req', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyFile,
      '-out', csrFile,
      '-subj', `/CN=${norm}`,
    ], { stdio: 'pipe', timeout: 10_000 });

    execFileSync('openssl', [
      'x509', '-req',
      '-in', csrFile,
      '-CA', ca.certPath,
      '-CAkey', ca.keyPath,
      '-CAcreateserial',
      '-out', crtFile,
      '-days', '30',
      '-sha256',
      '-extfile', extFile,
    ], { stdio: 'pipe', timeout: 10_000 });

    const entry = {
      key: fs.readFileSync(keyFile, 'utf8'),
      cert: fs.readFileSync(crtFile, 'utf8'),
    };
    cache.set(norm, entry);
    return entry;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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

function readStreamBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)));
    req.on('error', reject);
  });
}

const CONDITIONAL_REQ_HEADERS = new Set(['if-none-match', 'if-modified-since']);
const MAX_HTML_BUFFER_BYTES = 10 * 1024 * 1024;

function openUpstreamRequest({ targetUrl, method, headers, body, upstreamTlsRejectUnauthorized = true }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const mod = parsed.protocol === 'https:' ? https : http;
    const reqHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      const lk = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lk) || CONDITIONAL_REQ_HEADERS.has(lk) || lk === 'content-length' || lk === 'accept-encoding') continue;
      reqHeaders[k] = v;
    }
    reqHeaders['accept-encoding'] = 'identity';
    if (body && body.length) reqHeaders['content-length'] = String(body.length);

    const upstreamReq = mod.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: reqHeaders,
      ...(parsed.protocol === 'https:' ? { rejectUnauthorized: upstreamTlsRejectUnauthorized } : {}),
    }, (upstreamRes) => resolve(upstreamRes));
    upstreamReq.on('error', reject);
    if (body && body.length) upstreamReq.write(body);
    upstreamReq.end();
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
} = {}) {
  const baseStoreDir = getSliverbackHome(storeDir);
  const resolvedCaDir = caDir || path.join(baseStoreDir, 'ca');
  const allowlist = new Set(initialAllowlist.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean));
  const overrides = new Map(); // fullUrl -> { body, contentType }
  const modifiedUrlKeys = new Set();
  const certCache = new Map();
  let ca = null;
  let boundPort = port;

  const ensureCaReady = () => {
    if (!ca) ca = ensureLocalCa(resolvedCaDir);
    return ca;
  };

  async function effectiveAllowlist() {
    const hosts = new Set(allowlist);
    if (typeof resolveAllowlist === 'function') {
      try {
        for (const h of (await resolveAllowlist()) || []) {
          if (h) hosts.add(String(h).trim().toLowerCase());
        }
      } catch {}
    } else if (daemonUrl) {
      try {
        const hdrs = daemonToken ? { 'X-Sliverback-Token': daemonToken } : {};
        const resp = await fetch(`${daemonUrl.replace(/\/+$/, '')}/v1/status`, {
          headers: hdrs,
          signal: AbortSignal.timeout(1500),
        });
        if (resp.ok) {
          const data = await resp.json();
          for (const site of data.sites || []) {
            if (!site.enabled || !site.url) continue;
            try { hosts.add(new URL(site.url).hostname.toLowerCase()); } catch {}
          }
        }
      } catch {}
    }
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
          return { hit: false, stripSriUrls: hit.modifiedUrls || [], relaxCsp: true };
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
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('bad url');
      return;
    }
    const hostname = parsed.hostname.toLowerCase();
    const allowed = await effectiveAllowlist();
    if (!allowed.has(hostname)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end(`sliverback-proxy refused non-allowlisted host: ${hostname}`);
      return;
    }

    const ov = await resolveOverrideForUrl(fullUrl);
    if (ov?.hit && typeof ov.body === 'string') {
      const bodyBuf = Buffer.from(ov.body, 'utf8');
      res.writeHead(200, {
        'Content-Type': ov.contentType || 'application/javascript; charset=utf-8',
        'Content-Length': String(bodyBuf.length),
        'Cache-Control': 'no-store',
        'X-Sliverback-Override': '1',
      });
      res.end(bodyBuf);
      return;
    }

    try {
      const method = String(req.method || 'GET').toUpperCase();
      const hasBody = !['GET', 'HEAD'].includes(method);
      const reqBody = hasBody ? await readStreamBuffer(req) : undefined;
      const upstreamRes = await openUpstreamRequest({
        targetUrl: fullUrl,
        method,
        headers: req.headers,
        body: reqBody,
        upstreamTlsRejectUnauthorized,
      });

      const ct = String(upstreamRes.headers['content-type'] || '');
      const needsHtmlRewrite = /^(?:text\/html|application\/xhtml\+xml)\b/i.test(ct) &&
        Array.isArray(ov?.stripSriUrls) && ov.stripSriUrls.length > 0;

      const outHeaders = {};
      for (const [k, v] of Object.entries(upstreamRes.headers || {})) {
        const lk = k.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lk)) continue;
        if (needsHtmlRewrite && (lk === 'content-length' || lk === 'content-encoding' || lk === 'etag' || lk === 'last-modified')) continue;
        if (ov?.relaxCsp && CSP_HEADER_RE.test(lk)) continue;
        outHeaders[k] = v;
      }

      if (!needsHtmlRewrite) {
        // Stream directly (supports SSE text/event-stream, large media, and low-latency APIs!)
        res.writeHead(upstreamRes.statusCode || 200, outHeaders);
        upstreamRes.pipe(res);
        req.on('close', () => { try { upstreamRes.destroy(); } catch {} });
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      let overflow = false;
      for await (const chunk of upstreamRes) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_HTML_BUFFER_BYTES) {
          overflow = true;
          break;
        }
        chunks.push(chunk);
      }
      if (overflow) {
        res.writeHead(upstreamRes.statusCode || 200, outHeaders);
        for (const c of chunks) res.write(c);
        upstreamRes.pipe(res);
        return;
      }
      const cleaned = rewriteHtmlForOverrides(Buffer.concat(chunks).toString('utf8'), new Set(ov.stripSriUrls), { stripMetaCsp: true });
      const outBuf = Buffer.from(cleaned, 'utf8');
      outHeaders['cache-control'] = 'no-store, max-age=0';
      outHeaders['content-length'] = String(outBuf.length);
      res.writeHead(upstreamRes.statusCode || 200, outHeaders);
      res.end(outBuf);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`Upstream proxy error: ${String(err?.message || err)}`);
    }
  }

  // Dedicated internal HTTP server for decrypted TLS sockets inside CONNECT tunnels
  const mitmHttpServer = http.createServer(async (req, res) => {
    const hostHdr = String(req.headers.host || req.socket?.__sliverbackHost || '');
    const fullUrl = /^https?:\/\//i.test(req.url || '')
      ? req.url
      : `https://${hostHdr}${req.url || '/'}`;
    await handleProxiedRequest(req, res, fullUrl);
  });

  const server = http.createServer(async (req, res) => {
    const reqUrl = String(req.url || '/');

    if (reqUrl === '/health') {
      const allowed = await effectiveAllowlist();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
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
      const allowed = await effectiveAllowlist();
      res.writeHead(200, { 'Content-Type': 'application/x-ns-proxy-autoconfig', 'Cache-Control': 'no-store' });
      res.end(buildScopedWhitelistPacScript([...allowed], boundPort));
      return;
    }

    if (reqUrl === '/ca.crt') {
      const localCa = ensureCaReady();
      res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert' });
      res.end(localCa.cert);
      return;
    }

    if (reqUrl === '/rpc' && req.method === 'POST') {
      const supplied = String(req.headers['x-sliverback-token'] || req.headers['x-grease-token'] || '').trim();
      if (supplied !== token) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized_token' }));
        return;
      }
      const rawBody = await readStreamBuffer(req);
      let body;
      try { body = JSON.parse(rawBody.toString('utf8') || '{}'); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
        return;
      }
      if (body.method === 'whitelist_add') {
        allowlist.add(String(body.host || '').trim().toLowerCase());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, whitelisted: [...allowlist] }));
        return;
      }
      if (body.method === 'register_override') {
        if (body.base_code && body.patched_code) {
          const gate = scanPatchSecurity(body.base_code, body.patched_code);
          if (gate.blocked && !body.user_override_security) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'security_gate_blocked', violations: gate.violations }));
            return;
          }
        }
        overrides.set(String(body.url), {
          body: String(body.patched_code ?? body.body ?? ''),
          contentType: body.content_type || 'application/javascript; charset=utf-8',
        });
        modifiedUrlKeys.add(String(body.url_match || body.url));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, overrides: overrides.size }));
        return;
      }
      if (body.method === 'three_way_merge') {
        const m = threeWayAstMerge(body.base || '', body.left || '', body.right || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(m));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unknown_rpc_method' }));
      return;
    }

    if (/^https?:\/\//i.test(reqUrl)) {
      await handleProxiedRequest(req, res, reqUrl);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('sliverback scoped proxy');
  });

  // HTTPS CONNECT handler: strictly allowlist-gated MITM TLS termination!
  server.on('connect', async (req, clientSocket, head) => {
    const rawTarget = String(req.url || '');
    const lastColon = rawTarget.lastIndexOf(':');
    const targetHost = (lastColon > 0 ? rawTarget.slice(0, lastColon) : rawTarget).replace(/^\[|\]$/g, '').toLowerCase();
    const targetPort = Number(lastColon > 0 ? rawTarget.slice(lastColon + 1) : 443) || 443;

    const allowed = await effectiveAllowlist();
    if (!allowed.has(targetHost)) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nRefused non-allowlisted CONNECT host');
      clientSocket.destroy();
      return;
    }

    if (!enableHttpsMitm) {
      // Blind TCP tunnel fallback when MITM is disabled
      const upSocket = net.connect(targetPort, targetHost, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upSocket.write(head);
        upSocket.pipe(clientSocket);
        clientSocket.pipe(upSocket);
      });
      upSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upSocket.destroy());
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
      tlsSocket.__sliverbackHost = targetPort === 443 ? targetHost : `${targetHost}:${targetPort}`;
      tlsSocket.on('error', () => { try { tlsSocket.destroy(); } catch {} });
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

#!/usr/bin/env node
/**
 * Reusable Headless Firefox WebDriver BiDi + Chromium CDP Agent Driver (`firefox_bidi_driver.mjs`).
 *
 * Powers Sliverback CLI (`sliverback screenshot`, `sliverback verify`, `sliverback diff`,
 * `sliverback record`, `sliverback replay`), the Zero-Dep MCP Server (`bin/sliverback-mcp.mjs`),
 * and the Sliverback Daemon (`POST /v1/agent/screenshot`).
 *
 * Capabilities:
 *   - Ephemeral sessions (`runHeadlessAgentSession`) with Firefox BiDi preferred & Chromium CDP fallback
 *   - Persistent stateful session pool (`openPersistentBrowserSession`, etc.) with `@ref` targeting
 *   - WebDriver BiDi & CDP network + console capture (`networkRequests`, `consoleErrors`, `pageErrors`)
 *   - Pure-Node PNG pixel diffing (`runVisualDiffCheck`) with before/after/diff artifacts
 *   - Offline deterministic site trace recording & replay (`recordSiteTrace`, `replaySiteTrace`)
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  COLLECT_OBSERVATION_PAGE_FN_SOURCE,
  formatObservationForPrompt,
} from './browser_observation_collector.mjs';

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

const MAX_NETWORK_REQUESTS = 80;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function firstExecutable(candidates) {
  for (const cand of candidates) {
    if (!cand) continue;
    try {
      if (fs.existsSync(cand)) {
        const st = fs.statSync(cand);
        if (!st.isFile()) continue;
        if (process.platform !== 'win32') {
          fs.accessSync(cand, fs.constants.X_OK);
        }
        return cand;
      }
    } catch {}
  }
  return null;
}

function findOnPath(names, env = process.env) {
  const rawPath = String(env.PATH || env.Path || '');
  if (!rawPath) return [];
  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = rawPath.split(sep).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const out = [];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        out.push(path.join(dir, `${name}${ext}`));
      }
    }
  }
  return out;
}

export function discoverBrowserBinaries(env = process.env) {
  const firefox = firstExecutable([
    env.FIREFOX_BIN,
    '/usr/bin/firefox',
    '/usr/bin/firefox-esr',
    '/snap/bin/firefox',
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
    ...findOnPath(['firefox', 'firefox-esr'], env),
  ]);
  const chromium = firstExecutable([
    env.CHROME_BIN,
    env.CHROMIUM_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ...findOnPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'], env),
  ]);
  return { firefox, chromium };
}

function isMetadataOrLinkLocalIp(ip) {
  const raw = String(ip || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!raw) return true;
  const cleaned = raw.split('%')[0];
  if (cleaned.startsWith('::ffff:')) {
    const mapped = cleaned.slice(7);
    if (net.isIPv4(mapped)) return isMetadataOrLinkLocalIp(mapped);
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isMetadataOrLinkLocalIp(ipv4);
      }
    }
    return true;
  }
  if (net.isIPv4(cleaned)) {
    const oct = cleaned.split('.').map(Number);
    if (oct.length !== 4 || oct.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = oct;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local (169.254.0.0/16)
    if (a === 0) return true;                // 0.0.0.0/8
    if (a === 100 && b === 100 && oct[2] === 100 && oct[3] === 200) return true; // Alibaba Cloud metadata
    return false;
  }
  if (net.isIPv6(cleaned)) {
    if (cleaned === '::') return true;
    if (cleaned === 'fd00:ec2::254') return true; // AWS IMDSv2 IPv6
    const firstHextet = cleaned.split(':')[0] || '0';
    const val = parseInt(firstHextet, 16);
    if (!Number.isFinite(val)) return true;
    if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    return false;
  }
  return false;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true;
  if (net.isIPv4(h) && h.startsWith('127.')) return true;
  return false;
}

/**
 * Validates that a target URL is safe for headless agent sessions:
 * - Only `http:` or `https:` schemes (never `file:`, `javascript:`, `data:`).
 * - Never embeds credentials (`user:pass@`).
 * - Always blocks cloud metadata endpoints (`169.254.169.254`, `169.254.0.0/16`, `metadata.google.internal`, `fd00:ec2::254`).
 * - Allows loopback (`127.0.0.1`, `localhost`, `::1`) when `allowLoopback: true` for mounted sites & local fixtures.
 */
export async function validateSessionUrl(rawUrl, { allowLoopback = true, resolveDns = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, error: 'invalid_url', statusCode: 400 };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'http_or_https_only', statusCode: 400 };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'credentials_not_allowed', statusCode: 400 };
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) {
    return { ok: false, error: 'invalid_url', statusCode: 400 };
  }
  if (
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata.goog' ||
    hostname === 'metadata' ||
    hostname === 'instance-data' ||
    hostname === '169.254.169.254'
  ) {
    return { ok: false, error: 'blocked_cloud_metadata_host', statusCode: 403 };
  }
  if (net.isIP(hostname)) {
    if (isMetadataOrLinkLocalIp(hostname)) {
      return { ok: false, error: 'blocked_cloud_metadata_ip', statusCode: 403 };
    }
    if (!allowLoopback && isLoopbackHost(hostname)) {
      return { ok: false, error: 'blocked_loopback_host', statusCode: 403 };
    }
    return { ok: true, parsed };
  }
  if (isLoopbackHost(hostname)) {
    if (!allowLoopback) {
      return { ok: false, error: 'blocked_loopback_host', statusCode: 403 };
    }
    return { ok: true, parsed };
  }
  if (resolveDns) {
    try {
      const addrs = await dns.promises.lookup(hostname, { all: true });
      for (const rec of addrs || []) {
        if (rec?.address && isMetadataOrLinkLocalIp(rec.address)) {
          return { ok: false, error: 'blocked_cloud_metadata_ip', statusCode: 403 };
        }
      }
    } catch {
      // Allow DNS failures to surface naturally in the browser or offline mode
    }
  }
  return { ok: true, parsed };
}

function scrubSensitiveText(input) {
  let s = String(input ?? '');
  if (!s) return s;
  // Authorization headers (Bearer / Basic / Token)
  s = s.replace(/(authorization\s*[:=]\s*["']?(?:bearer|basic|token)\s+)([^\s"',;}\r\n<>]+)/gi, '$1[REDACTED]');
  s = s.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, '$1[REDACTED]');
  // Cookie / Set-Cookie headers or inline assignments (preserve HTML comment closers and tag delimiters)
  s = s.replace(/((?:set-)?cookie\s*[:=]\s*)([^\r\n"'<>]+?)(?=\s*-->|[\r\n"'<>]|$)/gi, '$1[REDACTED]');
  // JWTs
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');
  // Common API keys / tokens
  s = s.replace(/\b(?:sk|pk|ghp|gho|xoxb|xoxp)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]');
  // Query string secrets
  s = s.replace(/([?&](?:token|access_token|refresh_token|api_key|apikey|auth|auth_token|session|session_id|jwt|secret|password|passwd)=)([^&#\s"'<>]+)/gi, '$1[REDACTED]');
  // JSON key-value secret fields
  s = s.replace(/("(?:authorization|cookie|access_token|refresh_token|id_token|api_key|apiKey|authToken|sessionToken|secret|password)"\s*:\s*")([^"]+)(")/gi, '$1[REDACTED]$3');
  return s;
}

function scrubSensitiveUrl(rawUrl) {
  const s = String(rawUrl || '');
  if (!s) return s;
  try {
    const u = new URL(s);
    const sensitiveKeys = new Set([
      'token', 'access_token', 'refresh_token', 'api_key', 'apikey',
      'auth', 'auth_token', 'session', 'session_id', 'jwt', 'secret', 'password', 'key',
    ]);
    for (const k of Array.from(u.searchParams.keys())) {
      if (sensitiveKeys.has(k.toLowerCase())) {
        u.searchParams.set(k, '[REDACTED]');
      }
    }
    return u.href;
  } catch {
    return scrubSensitiveText(s);
  }
}

function extractGraphqlOperation(urlStr, postData = '') {
  const s = String(urlStr || '');
  try {
    const u = new URL(s);
    const opParam = u.searchParams.get('operationName') || u.searchParams.get('operation');
    if (opParam) return String(opParam).slice(0, 80);
    const pathMatch = u.pathname.match(/\/(?:graphql|gql)\/([A-Za-z0-9_.-]+)/i);
    if (pathMatch) return pathMatch[1].slice(0, 80);
  } catch {}
  if (postData && typeof postData === 'string' && postData.length < 200000) {
    try {
      const parsed = JSON.parse(postData);
      if (parsed && typeof parsed.operationName === 'string' && parsed.operationName) {
        return parsed.operationName.slice(0, 80);
      }
      if (Array.isArray(parsed) && parsed[0]?.operationName) {
        return String(parsed[0].operationName).slice(0, 80);
      }
    } catch {}
    const m = postData.match(/"operationName"\s*:\s*"([^"]+)"/);
    if (m) return m[1].slice(0, 80);
  }
  return '';
}

function extractHeaderValue(headers, nameLower) {
  if (!headers) return '';
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (String(h?.name || '').toLowerCase() === nameLower) {
        if (h?.value && typeof h.value === 'object' && 'value' in h.value) {
          return String(h.value.value || '');
        }
        return String(h?.value || '');
      }
    }
    return '';
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === nameLower) return String(v || '');
    }
  }
  return '';
}

function createNetworkTracker(maxEntries = MAX_NETWORK_REQUESTS) {
  const entries = [];
  const byId = new Map();

  const prune = () => {
    while (entries.length > maxEntries) {
      const removed = entries.shift();
      if (removed && removed._id) byId.delete(removed._id);
    }
  };

  return {
    onBeforeRequest({ requestId, url, method = 'GET', postData = '' }) {
      const cleanUrl = scrubSensitiveUrl(url);
      if (!cleanUrl || cleanUrl.startsWith('data:') || cleanUrl.startsWith('about:')) return;
      const gqlOp = extractGraphqlOperation(url, postData);
      let entry = requestId ? byId.get(requestId) : null;
      if (!entry) {
        entry = {
          _id: requestId || null,
          url: cleanUrl,
          method: String(method || 'GET').toUpperCase(),
          status: 0,
          contentType: '',
          ...(gqlOp ? { graphqlOperation: gqlOp } : {}),
          failed: false,
        };
        if (requestId) byId.set(requestId, entry);
        entries.push(entry);
        prune();
      } else {
        entry.url = cleanUrl;
        entry.method = String(method || entry.method || 'GET').toUpperCase();
        if (gqlOp) entry.graphqlOperation = gqlOp;
      }
    },
    onResponse({ requestId, url = '', method = '', status = 0, contentType = '' }) {
      let entry = requestId ? byId.get(requestId) : null;
      const cleanUrl = url ? scrubSensitiveUrl(url) : '';
      if (!entry) {
        if (!cleanUrl || cleanUrl.startsWith('data:') || cleanUrl.startsWith('about:')) return;
        const gqlOp = extractGraphqlOperation(url);
        entry = {
          _id: requestId || null,
          url: cleanUrl,
          method: String(method || 'GET').toUpperCase(),
          status: Number(status) || 0,
          contentType: String(contentType || '').split(';')[0].trim(),
          ...(gqlOp ? { graphqlOperation: gqlOp } : {}),
          failed: false,
        };
        if (requestId) byId.set(requestId, entry);
        entries.push(entry);
        prune();
      }
      if (cleanUrl) entry.url = cleanUrl;
      if (method) entry.method = String(method).toUpperCase();
      const numStatus = Number(status) || 0;
      entry.status = numStatus;
      if (contentType) entry.contentType = String(contentType).split(';')[0].trim();
      entry.failed = numStatus >= 400 || numStatus === 0;
    },
    onFailure({ requestId, url = '' }) {
      let entry = requestId ? byId.get(requestId) : null;
      const cleanUrl = url ? scrubSensitiveUrl(url) : '';
      if (!entry && cleanUrl && !cleanUrl.startsWith('data:') && !cleanUrl.startsWith('about:')) {
        entry = {
          _id: requestId || null,
          url: cleanUrl,
          method: 'GET',
          status: 0,
          contentType: '',
          failed: true,
        };
        if (requestId) byId.set(requestId, entry);
        entries.push(entry);
        prune();
      } else if (entry) {
        entry.failed = true;
      }
    },
    getRequests() {
      return entries.map(({ _id, ...rest }) => ({ ...rest }));
    },
  };
}

function deserializeBidiValue(node) {
  if (!node || typeof node !== 'object') return node;
  if (node.type === 'undefined' || node.type === 'null') return null;
  if (node.type === 'string' || node.type === 'number' || node.type === 'boolean') return node.value;
  if (node.type === 'array' && Array.isArray(node.value)) return node.value.map(deserializeBidiValue);
  if (node.type === 'object' && Array.isArray(node.value)) {
    const out = {};
    for (const [k, v] of node.value) out[String(k)] = deserializeBidiValue(v);
    return out;
  }
  return node.value;
}

const PRELOAD_ERROR_HOOK = `
(function installVitaminAgentErrorCollector() {
  if (window.__vitaminAgentHooksInstalled) return;
  window.__vitaminAgentHooksInstalled = true;
  window.__vitaminAgentConsoleErrors = [];
  window.__vitaminAgentPageErrors = [];
  window.addEventListener('error', (ev) => {
    const msg = String(ev?.error?.stack || ev?.message || ev?.error || 'window_error').slice(0, 240);
    window.__vitaminAgentPageErrors.push(msg);
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const reason = ev?.reason;
    const msg = String(reason?.stack || reason?.message || reason || 'unhandled_rejection').slice(0, 240);
    window.__vitaminAgentPageErrors.push(msg);
  });
  const origErr = typeof console !== 'undefined' && console.error ? console.error.bind(console) : null;
  if (origErr) {
    console.error = (...args) => {
      try {
        const text = args.map((a) => {
          if (a instanceof Error) return a.message || String(a);
          if (typeof a === 'object' && a !== null) {
            try { return JSON.stringify(a); } catch { return String(a); }
          }
          return String(a);
        }).join(' ').slice(0, 240);
        if (text) window.__vitaminAgentConsoleErrors.push(text);
      } catch {}
      return origErr(...args);
    };
  }
})();
`;

function clampViewport(viewport) {
  const width = Math.max(320, Math.min(3840, Math.round(Number(viewport?.width) || 1280)));
  const height = Math.max(240, Math.min(2160, Math.round(Number(viewport?.height) || 800)));
  return { width, height };
}

function createWorkspaceFileReader(workspaceDir) {
  const resolvedWs = workspaceDir ? path.resolve(workspaceDir) : '';
  const assetMapByPath = new Map();

  if (resolvedWs && fs.existsSync(resolvedWs)) {
    const assetMapFile = path.join(resolvedWs, '.sliverback', 'asset_map.json');
    if (fs.existsSync(assetMapFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(assetMapFile, 'utf8'));
        for (const [origUrl, relPath] of Object.entries(raw || {})) {
          try {
            const pu = new URL(origUrl);
            assetMapByPath.set(pu.pathname, relPath);
          } catch {
            assetMapByPath.set(origUrl.startsWith('/') ? origUrl : `/${origUrl}`, relPath);
          }
        }
      } catch {}
    }
  }

  const tryReadWorkspaceFile = (relPath) => {
    if (!resolvedWs || !relPath) return null;
    const clean = String(relPath).replace(/^\/+/, '');
    if (!clean || clean.includes('..')) return null;
    const full = path.resolve(resolvedWs, clean);
    if (!full.startsWith(resolvedWs + path.sep) && full !== resolvedWs) return null;
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const ext = path.extname(full).toLowerCase();
        return {
          body: fs.readFileSync(full),
          contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
        };
      }
    } catch {}
    return null;
  };

  const lookupPathname = (pathname) => {
    if (!resolvedWs) return null;
    const mappedRel = assetMapByPath.get(pathname);
    const candidates = [];
    if (mappedRel) candidates.push(mappedRel);
    if (pathname === '/' || pathname === '') {
      candidates.push('index.html');
    } else {
      const trimmed = pathname.replace(/^\/+/, '');
      candidates.push(trimmed);
      candidates.push(path.join('src', path.basename(trimmed).replace(/\.min\.js$/i, '.js')));
    }
    for (const cand of candidates) {
      const hit = tryReadWorkspaceFile(cand);
      if (hit) return hit;
    }
    return null;
  };

  return { resolvedWs, lookupPathname };
}

/**
 * Ephemeral local HTTP override/preview server so an external coding agent can preview
 * local workspace edits OR active daemon overrides in headless Firefox/Chromium BEFORE
 * pushing live (`git push origin main`).
 */
async function startLocalOverridePreviewServer({
  targetUrl = '',
  workspaceDir = '',
  daemonUrl = '',
  daemonToken = '',
} = {}) {
  const { resolvedWs, lookupPathname } = createWorkspaceFileReader(workspaceDir);
  let targetParsed = null;
  if (targetUrl) {
    try { targetParsed = new URL(targetUrl); } catch {}
  }

  const daemonBase = String(daemonUrl || '').trim().replace(/\/+$/, '');
  const daemonHeaders = {};
  if (daemonToken) daemonHeaders['X-Sliverback-Token'] = daemonToken;

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname || '/';

      // 1. Local workspace file override (highest priority so agents preview edits BEFORE git push)
      if (resolvedWs) {
        const hit = lookupPathname(pathname);
        if (hit) {
          res.writeHead(200, { 'Content-Type': hit.contentType, 'X-Vitamin-Preview': 'workspace' });
          res.end(hit.body);
          return;
        }
      }

      // 2. Daemon live override lookup (if daemonUrl + targetUrl configured)
      if (daemonBase && targetParsed) {
        const upstreamUrl = new URL(req.url || '/', targetParsed.origin).href;
        try {
          const ovResp = await fetch(
            `${daemonBase}/v1/override?url=${encodeURIComponent(upstreamUrl)}&pageUrl=${encodeURIComponent(targetParsed.href)}`,
            { headers: daemonHeaders, signal: AbortSignal.timeout(4000) }
          );
          if (ovResp.ok) {
            const ov = await ovResp.json();
            if (ov?.matched && typeof ov.body === 'string') {
              res.writeHead(200, {
                'Content-Type': ov.contentType || 'text/plain; charset=utf-8',
                'X-Vitamin-Preview': 'daemon-override',
              });
              res.end(ov.body);
              return;
            }
          }
        } catch {}
      }

      // 3. Upstream proxy fallback if targetUrl is present
      if (targetParsed) {
        const upstreamUrl = new URL(req.url || '/', targetParsed.origin).href;
        const upResp = await fetch(upstreamUrl, {
          headers: { 'User-Agent': 'Sliverback-Preview/1.0' },
          signal: AbortSignal.timeout(10000),
        });
        const buf = Buffer.from(await upResp.arrayBuffer());
        const ct = upResp.headers.get('content-type') || 'application/octet-stream';
        res.writeHead(upResp.status, { 'Content-Type': ct });
        res.end(buf);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not_found');
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(String(err?.message || err));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const initialPath = targetParsed ? `${targetParsed.pathname}${targetParsed.search}${targetParsed.hash}` : '/';
  return {
    previewUrl: `${baseUrl}${initialPath}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * Create a live Headless Firefox WebDriver BiDi driver instance.
 * Supports both ephemeral sessions and long-lived persistent sessions.
 */
async function createFirefoxBiDiDriver({ viewport, timeoutMs = 25000, preScript = '' }) {
  const { firefox } = discoverBrowserBinaries();
  if (!firefox) throw new Error('firefox_binary_not_found');

  const startupTimeoutMs = Math.max(5000, Number(timeoutMs) || 25000);
  const commandTimeoutMs = Math.max(5000, Math.min(startupTimeoutMs, 30000));
  const startupDeadline = Date.now() + startupTimeoutMs;
  const remainingStartupMs = () => Math.max(250, startupDeadline - Date.now());

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-bidi-ff-'));
  fs.writeFileSync(
    path.join(profileDir, 'user.js'),
    [
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("browser.startup.homepage_override.mstone", "ignore");',
      'user_pref("dom.security.https_only_mode", false);',
      'user_pref("network.proxy.allow_hijacking_localhost", true);',
      'user_pref("network.captive-portal-service.enabled", false);',
      'user_pref("app.update.enabled", false);',
      'user_pref("toolkit.telemetry.enabled", false);',
      'user_pref("remote.active-protocols", 1);',
    ].join('\n'),
    'utf8'
  );

  const ff = spawn(
    firefox,
    ['--headless', '--no-remote', '--profile', profileDir, '--remote-debugging-port=0', 'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let ws = null;
  let msgId = 1;
  let closed = false;
  const pending = new Map();
  const bidiConsoleErrors = [];
  const bidiPageErrors = [];
  const networkTracker = createNetworkTracker(MAX_NETWORK_REQUESTS);

  const rejectAll = (err) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  };

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    rejectAll(new Error('firefox_bidi_session_closed'));
    try {
      if (ws && ws.readyState === WebSocket.OPEN) {
        await Promise.race([
          new Promise((res) => {
            const id = msgId++;
            const t = setTimeout(res, 400);
            if (typeof t.unref === 'function') t.unref();
            pending.set(id, { resolve: res, reject: res, timer: t });
            ws.send(JSON.stringify({ id, method: 'session.end', params: {} }));
          }),
          new Promise((r) => setTimeout(r, 450)),
        ]);
      }
    } catch {}
    try { ws?.close(); } catch {}
    try { ff.kill('SIGKILL'); } catch {}
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  };

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('firefox_bidi_start_timeout')), Math.min(15000, remainingStartupMs()));
      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        const m = buf.match(/WebDriver BiDi listening on (ws:\/\/[^\s]+)/i);
        if (m) {
          clearTimeout(timer);
          resolve(m[1].replace(/\/$/, '') + '/session');
        }
      };
      ff.stdout.on('data', onData);
      ff.stderr.on('data', onData);
      ff.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`firefox_exit_${code}: ${buf.slice(-260)}`));
      });
    });

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('firefox_bidi_ws_timeout')), remainingStartupMs());
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = (err) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error('firefox_bidi_ws_error')); };
    });

    ws.onmessage = (ev) => {
      let d;
      try { d = JSON.parse(String(ev.data)); } catch { return; }
      if (d.id && pending.has(d.id)) {
        const { resolve, reject, timer } = pending.get(d.id);
        clearTimeout(timer);
        pending.delete(d.id);
        if (d.type === 'error') reject(new Error(`${d.error}: ${d.message}`));
        else resolve(d.result);
      } else if (d.type === 'event') {
        const p = d.params || {};
        if (d.method === 'log.entryAdded') {
          const text = String(p.text || '').trim().slice(0, 240);
          if (!text) return;
          if (p.type === 'javascript' && p.level === 'error') {
            bidiPageErrors.push(text);
          } else if (p.type === 'console' && p.level === 'error') {
            bidiConsoleErrors.push(text);
          }
        } else if (d.method === 'network.beforeRequestSent') {
          const req = p.request || {};
          networkTracker.onBeforeRequest({
            requestId: req.request,
            url: req.url || '',
            method: req.method || 'GET',
          });
        } else if (d.method === 'network.responseCompleted') {
          const req = p.request || {};
          const resp = p.response || {};
          const ct = resp.mimeType || extractHeaderValue(resp.headers, 'content-type') || '';
          networkTracker.onResponse({
            requestId: req.request,
            url: resp.url || req.url || '',
            method: req.method || 'GET',
            status: resp.status,
            contentType: ct,
          });
        } else if (d.method === 'network.fetchError') {
          const req = p.request || {};
          networkTracker.onFailure({
            requestId: req.request,
            url: req.url || '',
          });
        }
      }
    };
    ws.onclose = () => rejectAll(new Error('firefox_bidi_ws_closed'));

    const send = (method, params = {}, callTimeout = commandTimeoutMs) =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error('firefox_bidi_session_closed'));
          return;
        }
        const id = msgId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`bidi_timeout: ${method}`));
        }, Math.max(250, callTimeout));
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await send('session.new', { capabilities: {} }, remainingStartupMs());
    const tree = await send('browsingContext.getTree', {}, remainingStartupMs());
    let context = tree?.contexts?.[0]?.context;
    if (!context) {
      const created = await send('browsingContext.create', { type: 'tab' }, remainingStartupMs());
      context = created.context;
    }

    // Subscribe to BiDi console/log + network events individually so partial support never drops other subscriptions
    for (const evName of [
      'log.entryAdded',
      'network.beforeRequestSent',
      'network.responseCompleted',
      'network.fetchError',
    ]) {
      try {
        await send('session.subscribe', { events: [evName], contexts: [context] }, remainingStartupMs());
      } catch {}
    }

    try {
      await send('browsingContext.setViewport', { context, viewport }, remainingStartupMs());
    } catch {}

    if (preScript) {
      try {
        await send('script.addPreloadScript', {
          functionDeclaration: `() => { ${preScript} }`,
          contexts: [context],
        }, remainingStartupMs());
      } catch {}
    }

    const navigate = async (url) => {
      await send('browsingContext.navigate', { context, url, wait: 'complete' });
      await new Promise((r) => setTimeout(r, 150));
    };

    const evalJs = async (expression) => {
      const wrapped = `(async () => JSON.stringify(await (async () => (${expression}))()))()`;
      const r = await send('script.evaluate', {
        expression: wrapped,
        target: { context },
        awaitPromise: true,
        resultOwnership: 'none',
      });
      if (r.type === 'exception') {
        throw new Error(`gecko_eval_exception: ${r.exceptionDetails?.text || 'unknown'}`);
      }
      const s = deserializeBidiValue(r.result);
      return typeof s === 'string' ? JSON.parse(s) : s;
    };

    const captureScreenshot = async ({ fullPage = false } = {}) => {
      if (fullPage) {
        try {
          const shot = await send('browsingContext.captureScreenshot', { context, origin: 'document' });
          if (shot?.data) return shot.data;
        } catch {}
      }
      const shot = await send('browsingContext.captureScreenshot', { context });
      return shot?.data || '';
    };

    return {
      engineUsed: 'firefox',
      navigate,
      evalJs,
      captureScreenshot,
      getEngineErrors: () => ({ consoleErrors: [...bidiConsoleErrors], pageErrors: [...bidiPageErrors] }),
      getNetworkRequests: () => networkTracker.getRequests(),
      close: cleanup,
      isClosed: () => closed,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Create a live Headless Chromium CDP driver instance.
 * Supports both ephemeral sessions and long-lived persistent sessions.
 */
async function createChromiumCdpDriver({ viewport, timeoutMs = 25000, preScript = '' }) {
  const { chromium } = discoverBrowserBinaries();
  if (!chromium) throw new Error('chromium_binary_not_found');

  const startupTimeoutMs = Math.max(5000, Number(timeoutMs) || 25000);
  const commandTimeoutMs = Math.max(5000, Math.min(startupTimeoutMs, 30000));
  const startupDeadline = Date.now() + startupTimeoutMs;
  const remainingStartupMs = () => Math.max(250, startupDeadline - Date.now());

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sliverback-cdp-chrome-'));
  const chrome = spawn(
    chromium,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `--window-size=${viewport.width},${viewport.height}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  let ws = null;
  let msgId = 1;
  let closed = false;
  const pending = new Map();
  const cdpConsoleErrors = [];
  const cdpPageErrors = [];
  const networkTracker = createNetworkTracker(MAX_NETWORK_REQUESTS);

  const rejectAll = (err) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  };

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    rejectAll(new Error('chrome_session_closed'));
    try { ws?.close(); } catch {}
    try { chrome.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  };

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('chrome_start_timeout')), Math.min(12000, remainingStartupMs()));
      let stderr = '';
      chrome.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      chrome.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`chrome_exit_${code}: ${stderr.slice(-240)}`));
      });
    });

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('chrome_ws_timeout')), remainingStartupMs());
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = (err) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error('chrome_ws_error')); };
    });

    ws.onmessage = (ev) => {
      let d;
      try { d = JSON.parse(String(ev.data)); } catch { return; }
      if (d.id && pending.has(d.id)) {
        const { resolve, reject, timer } = pending.get(d.id);
        clearTimeout(timer);
        pending.delete(d.id);
        if (d.error) reject(new Error(d.error.message || 'cdp_error'));
        else resolve(d.result);
      } else if (d.method === 'Runtime.exceptionThrown') {
        const desc = d.params?.exceptionDetails?.exception?.description || d.params?.exceptionDetails?.text || 'uncaught_exception';
        cdpPageErrors.push(String(desc).slice(0, 240));
      } else if (d.method === 'Runtime.consoleAPICalled' && d.params?.type === 'error') {
        const txt = (d.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (txt) cdpConsoleErrors.push(txt.slice(0, 240));
      } else if (d.method === 'Network.requestWillBeSent') {
        const req = d.params?.request || {};
        networkTracker.onBeforeRequest({
          requestId: d.params?.requestId,
          url: req.url || '',
          method: req.method || 'GET',
          postData: req.postData || '',
        });
      } else if (d.method === 'Network.responseReceived') {
        const resp = d.params?.response || {};
        const ct = resp.mimeType || extractHeaderValue(resp.headers, 'content-type') || '';
        networkTracker.onResponse({
          requestId: d.params?.requestId,
          url: resp.url || '',
          status: resp.status,
          contentType: ct,
        });
      } else if (d.method === 'Network.loadingFailed') {
        networkTracker.onFailure({
          requestId: d.params?.requestId,
        });
      }
    };
    ws.onclose = () => rejectAll(new Error('chrome_ws_closed'));

    const send = (method, params = {}, sessionId = undefined, callTimeout = commandTimeoutMs) =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error('chrome_session_closed'));
          return;
        }
        const id = msgId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`cdp_timeout: ${method}`));
        }, Math.max(250, callTimeout));
        pending.set(id, { resolve, reject, timer });
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
        ws.send(JSON.stringify(payload));
      });

    const { targetId } = await send('Target.createTarget', { url: 'about:blank' }, undefined, remainingStartupMs());
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }, undefined, remainingStartupMs());
    await send('Page.enable', {}, sessionId, remainingStartupMs());
    await send('Runtime.enable', {}, sessionId, remainingStartupMs());
    try {
      await send('Network.enable', {}, sessionId, remainingStartupMs());
    } catch {}
    await send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId, remainingStartupMs());

    if (preScript) {
      await send('Page.addScriptToEvaluateOnNewDocument', { source: preScript }, sessionId, remainingStartupMs());
    }

    const evalJs = async (expression) => {
      const r = await send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        sessionId
      );
      if (r?.exceptionDetails) {
        throw new Error(`chrome_eval_exception: ${r.exceptionDetails.text || r.exceptionDetails.exception?.description || 'unknown'}`);
      }
      return r?.result?.value;
    };

    const navigate = async (url) => {
      await send('Page.navigate', { url }, sessionId);
      await new Promise((r) => setTimeout(r, 200));
      for (let i = 0; i < 20; i++) {
        try {
          const rs = await evalJs('document.readyState');
          if (rs === 'complete') break;
        } catch {}
        await new Promise((r) => setTimeout(r, 80));
      }
    };

    const captureScreenshot = async ({ fullPage = false } = {}) => {
      const params = fullPage ? { format: 'png', captureBeyondViewport: true } : { format: 'png' };
      const shot = await send('Page.captureScreenshot', params, sessionId);
      return shot?.data || '';
    };

    return {
      engineUsed: 'chromium',
      navigate,
      evalJs,
      captureScreenshot,
      getEngineErrors: () => ({ consoleErrors: [...cdpConsoleErrors], pageErrors: [...cdpPageErrors] }),
      getNetworkRequests: () => networkTracker.getRequests(),
      close: cleanup,
      isClosed: () => closed,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function withFirefoxBiDiSession(opts, fn) {
  const driver = await createFirefoxBiDiDriver(opts);
  try {
    return await fn(driver);
  } finally {
    await driver.close();
  }
}

async function withChromiumCdpSession(opts, fn) {
  const driver = await createChromiumCdpDriver(opts);
  try {
    return await fn(driver);
  } finally {
    await driver.close();
  }
}

async function createDriverForEngine(engine, opts) {
  const normEngine = String(engine || 'auto').trim().toLowerCase();
  if (normEngine === 'firefox' || normEngine === 'gecko') {
    return await createFirefoxBiDiDriver(opts);
  }
  if (normEngine === 'chromium' || normEngine === 'chrome') {
    return await createChromiumCdpDriver(opts);
  }
  const bins = discoverBrowserBinaries();
  if (bins.firefox) {
    try {
      return await createFirefoxBiDiDriver(opts);
    } catch (ffErr) {
      if (!bins.chromium) throw ffErr;
      return await createChromiumCdpDriver(opts);
    }
  }
  if (bins.chromium) {
    return await createChromiumCdpDriver(opts);
  }
  throw new Error('no_headless_browser_found: install firefox or chromium');
}

function buildResolveElementJs(ref, selector) {
  const cleanRef = ref ? (String(ref).trim().startsWith('@') ? String(ref).trim() : `@${String(ref).trim()}`) : '';
  const cleanSel = selector ? String(selector).trim() : '';
  return `(() => {
    const refKey = ${JSON.stringify(cleanRef)};
    const sel = ${JSON.stringify(cleanSel)};
    if (refKey) {
      if (typeof window.__vitaminResolveRef === 'function') {
        const resolved = window.__vitaminResolveRef(refKey);
        if (resolved) return resolved;
      }
      const map = window.__vitaminRefs;
      if (map && map[refKey]) {
        const entry = map[refKey];
        const el = entry && typeof entry.deref === 'function' ? entry.deref() : entry;
        if (el && el.isConnected) return el;
      }
      return null;
    }
    if (!sel) return null;
    let found = null;
    try { found = document.querySelector(sel); } catch {}
    if (found) return found;
    try {
      const api = window.__sliverback;
      if (api && typeof api.querySelectorAllDeep === 'function') {
        const list = api.querySelectorAllDeep(sel);
        if (list && list.length) return list[0];
      }
    } catch {}
    try {
      const all = document.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        const sr = all[i].shadowRoot;
        if (sr) {
          const hit = sr.querySelector(sel);
          if (hit) return hit;
        }
      }
    } catch {}
    return null;
  })()`;
}

async function executeStep(step, { navigate, evalJs }) {
  const action = String(step?.action || '').trim().toLowerCase();
  let ref = step?.ref ? String(step.ref).trim() : '';
  let selector = step?.selector ? String(step.selector).trim() : '';
  if (!ref && selector && /^@e\d+$/i.test(selector)) {
    ref = selector;
    selector = '';
  }
  if (ref && !ref.startsWith('@')) ref = `@${ref}`;
  const targetMeta = { ...(ref ? { ref } : {}), ...(selector ? { selector } : {}) };

  if (action === 'wait') {
    const ms = Math.max(0, Math.min(15000, Number(step?.ms) || (ref || selector ? 3000 : 250)));
    if (ref || selector) {
      const end = Date.now() + ms;
      const resolveExpr = buildResolveElementJs(ref, selector);
      while (Date.now() < end) {
        const found = await evalJs(`Boolean(${resolveExpr})`);
        if (found) return { action, ...targetMeta, ok: true, detail: 'target_visible' };
        await new Promise((r) => setTimeout(r, 80));
      }
      return { action, ...targetMeta, ok: false, error: 'wait_selector_timeout' };
    }
    await new Promise((r) => setTimeout(r, ms));
    return { action, ok: true, detail: `waited_${ms}ms` };
  }

  if (action === 'navigate') {
    const nextUrl = String(step?.url || '').trim();
    const check = await validateSessionUrl(nextUrl, { allowLoopback: true });
    if (!check.ok) {
      return { action, url: nextUrl, ok: false, error: check.error };
    }
    await navigate(check.parsed.href);
    return { action, url: check.parsed.href, ok: true };
  }

  if (action === 'eval') {
    const script = String(step?.script || step?.value || '').trim();
    if (!script) return { action, ok: false, error: 'missing_script' };
    try {
      const result = await evalJs(script);
      return { action, ok: true, result };
    } catch (err) {
      return { action, ok: false, error: String(err?.message || err) };
    }
  }

  if (action === 'click') {
    if (!ref && !selector) return { action, ok: false, error: 'missing_selector' };
    const resolveExpr = buildResolveElementJs(ref, selector);
    const res = await evalJs(`(() => {
      const el = ${resolveExpr};
      if (!el) return { ok: false, error: ${JSON.stringify(ref ? 'ref_not_found' : 'selector_not_found')} };
      try { el.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch {}
      try {
        el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      } catch {}
      el.click();
      return { ok: true, tag: el.tagName, text: String(el.innerText || el.textContent || '').trim().slice(0, 80) };
    })()`);
    await new Promise((r) => setTimeout(r, 100));
    return { action, ...targetMeta, ...res };
  }

  if (action === 'fill' || action === 'type') {
    if (!ref && !selector) return { action, ok: false, error: 'missing_selector' };
    const val = String(step?.value ?? '');
    const isType = action === 'type';
    const resolveExpr = buildResolveElementJs(ref, selector);
    const res = await evalJs(`(() => {
      const el = ${resolveExpr};
      if (!el) return { ok: false, error: ${JSON.stringify(ref ? 'ref_not_found' : 'selector_not_found')} };
      try { el.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch {}
      try { el.focus(); } catch {}
      const val = ${JSON.stringify(val)};
      const isType = ${JSON.stringify(isType)};
      const tag = String(el.tagName || '').toUpperCase();
      const setNativeValue = (nextVal) => {
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, nextVal);
          else el.value = nextVal;
          return true;
        }
        if (tag === 'SELECT') {
          el.value = nextVal;
          return true;
        }
        if (el.isContentEditable) {
          el.textContent = nextVal;
          return true;
        }
        return false;
      };
      if (!isType) {
        if (!setNativeValue(val)) return { ok: false, error: 'element_not_fillable' };
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag: el.tagName, valueLength: val.length };
      }
      // type: preserve existing value or append char by char with keyboard events
      const base = (tag === 'INPUT' || tag === 'TEXTAREA') ? String(el.value || '') : (el.isContentEditable ? String(el.textContent || '') : '');
      let cur = base;
      for (let i = 0; i < val.length; i++) {
        const ch = val[i];
        const kOpts = { key: ch, bubbles: true, cancelable: true };
        el.dispatchEvent(new KeyboardEvent('keydown', kOpts));
        el.dispatchEvent(new KeyboardEvent('keypress', kOpts));
        cur += ch;
        if (!setNativeValue(cur)) return { ok: false, error: 'element_not_fillable' };
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new KeyboardEvent('keyup', kOpts));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, tag: el.tagName, valueLength: cur.length };
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    return { action, ...targetMeta, ...res };
  }

  if (action === 'scroll') {
    const x = Number(step?.x) || 0;
    const y = step?.y !== undefined ? Number(step.y) : 400;
    const hasTarget = Boolean(ref || selector);
    const resolveExpr = hasTarget ? buildResolveElementJs(ref, selector) : 'null';
    const res = await evalJs(`(() => {
      if (${JSON.stringify(hasTarget)}) {
        const el = ${resolveExpr};
        if (!el) return { ok: false, error: ${JSON.stringify(ref ? 'ref_not_found' : 'selector_not_found')} };
        el.scrollIntoView({ behavior: 'instant', block: 'center' });
        return { ok: true, scrollY: Math.round(window.scrollY) };
      }
      window.scrollBy(${x}, ${y});
      return { ok: true, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) };
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    return { action, ...targetMeta, ...res };
  }

  if (action === 'press') {
    const key = String(step?.key || step?.value || 'Enter');
    const hasTarget = Boolean(ref || selector);
    const resolveExpr = hasTarget ? buildResolveElementJs(ref, selector) : 'null';
    const res = await evalJs(`(() => {
      const target = ${JSON.stringify(hasTarget)} ? ${resolveExpr} : (document.activeElement || document.body);
      if (!target) return { ok: false, error: ${JSON.stringify(ref ? 'ref_not_found' : 'selector_not_found')} };
      if (${JSON.stringify(hasTarget)} && typeof target.focus === 'function') target.focus();
      const opts = { key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)}, bubbles: true, cancelable: true };
      target.dispatchEvent(new KeyboardEvent('keydown', opts));
      target.dispatchEvent(new KeyboardEvent('keypress', opts));
      target.dispatchEvent(new KeyboardEvent('keyup', opts));
      return { ok: true, key: ${JSON.stringify(key)}, tag: target.tagName };
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    return { action, ...targetMeta, ...res };
  }

  return { action, ok: false, error: `unsupported_step_action:${action || 'empty'}` };
}

function dedupeStrings(arr) {
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const s = String(item || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * In-page evaluation script that runs `browser_observation_v1` AND stamps stable `@e1..@eN`
 * WeakRef handles into `window.__vitaminRefs` without mutating any DOM attributes.
 */
function buildSnapshotAndRefStampScript(maxElements = 60) {
  const limit = Math.max(1, Math.min(120, Number(maxElements) || 60));
  return `(() => {
    const obs = (${COLLECT_OBSERVATION_PAGE_FN_SOURCE})({ maxElements: ${limit} });
    const allNodes = [];
    const visited = new Set();
    const walkRoot = (root) => {
      if (!root || !root.querySelectorAll) return;
      const list = root.querySelectorAll('*');
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (visited.has(el)) continue;
        visited.add(el);
        allNodes.push(el);
        if (el.shadowRoot) walkRoot(el.shadowRoot);
      }
    };
    walkRoot(document);
    try {
      if (window.__sliverback && typeof window.__sliverback.querySelectorAllDeep === 'function') {
        const deep = window.__sliverback.querySelectorAllDeep('*');
        for (const el of deep) {
          if (el && el.nodeType === 1 && !visited.has(el)) {
            visited.add(el);
            allNodes.push(el);
          }
        }
      }
    } catch {}

    const escCss = (v) => {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(String(v));
      return String(v).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
    };

    const buildCssSelector = (el) => {
      if (!el || el.nodeType !== 1) return '';
      const tag = String(el.tagName || '').toLowerCase();
      if (el.id) return '#' + escCss(el.id);
      const testid = el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-cy'));
      if (testid) {
        const attrName = el.getAttribute('data-testid') ? 'data-testid' : (el.getAttribute('data-test') ? 'data-test' : 'data-cy');
        return '[' + attrName + '=' + JSON.stringify(testid) + ']';
      }
      const nameAttr = el.getAttribute && el.getAttribute('name');
      if (nameAttr) {
        const cand = tag + '[name=' + JSON.stringify(nameAttr) + ']';
        try { if (document.querySelectorAll(cand).length === 1) return cand; } catch {}
      }
      const parts = [];
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth < 5) {
        const curTag = String(cur.tagName || '').toLowerCase();
        if (cur.id) {
          parts.unshift('#' + escCss(cur.id));
          break;
        }
        let nth = 1;
        let sib = cur.previousElementSibling;
        while (sib) {
          if (String(sib.tagName || '').toLowerCase() === curTag) nth++;
          sib = sib.previousElementSibling;
        }
        let hasSameTagSib = nth > 1;
        if (!hasSameTagSib) {
          let next = cur.nextElementSibling;
          while (next) {
            if (String(next.tagName || '').toLowerCase() === curTag) { hasSameTagSib = true; break; }
            next = next.nextElementSibling;
          }
        }
        parts.unshift(hasSameTagSib ? curTag + ':nth-of-type(' + nth + ')' : curTag);
        cur = cur.parentElement;
        depth++;
      }
      return parts.join(' > ') || tag;
    };

    const nodeMeta = allNodes.map((el) => {
      let r = [0, 0, 0, 0];
      try {
        const b = el.getBoundingClientRect();
        r = [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)];
      } catch {}
      return {
        el,
        tag: String(el.tagName || '').toLowerCase(),
        id: el.id || '',
        testid: (el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-cy'))) || '',
        name: (el.getAttribute && el.getAttribute('name')) || '',
        type: (el.getAttribute && el.getAttribute('type')) || '',
        ariaLabel: (el.getAttribute && el.getAttribute('aria-label')) || '',
        text: String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 96),
        rect: r,
        claimed: false,
      };
    });

    const refStore = Object.create(null);
    const refs = [];
    const obsEls = Array.isArray(obs?.elements) ? obs.elements : [];

    for (let i = 0; i < obsEls.length; i++) {
      const rec = obsEls[i];
      const refId = '@e' + (i + 1);
      const sa = rec.semanticAttrs || {};
      const recRect = Array.isArray(rec.rect) ? rec.rect : [0, 0, 0, 0];
      let best = null;
      let bestScore = -1;

      for (let j = 0; j < nodeMeta.length; j++) {
        const cand = nodeMeta[j];
        if (cand.claimed || cand.tag !== rec.tag) continue;
        let score = 1;
        if (sa.id) {
          if (cand.id === sa.id) score += 200;
          else score -= 50;
        }
        if (sa.testid) {
          if (cand.testid === sa.testid) score += 160;
          else score -= 40;
        }
        if (sa.name && cand.name === sa.name) score += 60;
        if (sa.type && cand.type === sa.type) score += 25;
        if (sa.ariaLabel && cand.ariaLabel === sa.ariaLabel) score += 70;
        const dist =
          Math.abs(cand.rect[0] - recRect[0]) +
          Math.abs(cand.rect[1] - recRect[1]) +
          Math.abs(cand.rect[2] - recRect[2]) +
          Math.abs(cand.rect[3] - recRect[3]);
        if (dist === 0) score += 120;
        else if (dist <= 4) score += 80;
        else if (dist <= 16) score += 30;
        if (rec.accessibleName && (cand.text === rec.accessibleName || cand.ariaLabel === rec.accessibleName)) {
          score += 50;
        }
        if (score > bestScore) {
          bestScore = score;
          best = cand;
        }
      }

      let selector = '';
      if (best && bestScore > 0) {
        best.claimed = true;
        refStore[refId] = typeof WeakRef === 'function' ? new WeakRef(best.el) : best.el;
        selector = buildCssSelector(best.el);
      } else if (sa.id) {
        selector = '#' + escCss(sa.id);
      } else if (sa.testid) {
        selector = '[data-testid=' + JSON.stringify(sa.testid) + ']';
      } else {
        selector = rec.tag || 'div';
      }

      refs.push({
        ref: refId,
        tag: rec.tag || '',
        role: rec.role || '',
        name: rec.accessibleName || '',
        selector,
        interactive: Boolean(rec.interactive),
        visible: Boolean(rec.visible),
        rect: recRect,
      });
    }

    window.__vitaminRefs = refStore;
    window.__vitaminResolveRef = function resolveVitaminRef(refKey) {
      const store = window.__vitaminRefs;
      if (!store || !refKey) return null;
      const entry = store[refKey];
      if (!entry) return null;
      const el = typeof entry.deref === 'function' ? entry.deref() : entry;
      return el && el.isConnected ? el : null;
    };

    return {
      url: location.href || '',
      title: document.title || '',
      consoleErrors: Array.isArray(window.__vitaminAgentConsoleErrors) ? window.__vitaminAgentConsoleErrors : [],
      pageErrors: Array.isArray(window.__vitaminAgentPageErrors) ? window.__vitaminAgentPageErrors : [],
      obs,
      refs,
    };
  })()`;
}

function formatAnnotatedObservation(obs, refs, { maxChars = 4200, maxElements = 60 } = {}) {
  const base = formatObservationForPrompt(obs, { maxChars, maxElements });
  if (!Array.isArray(refs) || refs.length === 0) return base;
  const lines = base.split('\n');
  const elIdx = lines.indexOf('Elements:');
  if (elIdx === -1) return base;
  const annotated = [...lines.slice(0, elIdx + 1)];
  for (let i = elIdx + 1, r = 0; i < lines.length; i++, r++) {
    const refTag = refs[r]?.ref ? `${refs[r].ref} ` : '';
    annotated.push(`${refTag}${lines[i]}`);
  }
  return annotated.join('\n').slice(0, maxChars);
}

// ============================================================================
// Upgrade #1: Persistent Stateful BiDi/CDP Session Pool + `@ref` Targeting
// ============================================================================

const persistentSessions = new Map();

/**
 * Open a persistent stateful Headless Firefox WebDriver BiDi (or Chromium CDP) browser session.
 * Stays warm across multiple `snapshot()`, `act()`, and `screenshot()` calls with an unref'd idle TTL.
 */
export async function openPersistentBrowserSession({
  url = '',
  engine = 'auto',
  viewport = { width: 1280, height: 800 },
  workspaceDir = '',
  daemonUrl = '',
  daemonToken = '',
  timeoutMs = 45000,
  idleTimeoutMs = 180000,
} = {}) {
  const normViewport = clampViewport(viewport);
  const ttlMs = Math.max(0, Number(idleTimeoutMs) || 0);
  let effectiveUrl = String(url || '').trim();

  if (effectiveUrl) {
    const check = await validateSessionUrl(effectiveUrl, { allowLoopback: true });
    if (!check.ok) {
      const err = new Error(check.error);
      err.code = check.error;
      err.statusCode = check.statusCode || 400;
      throw err;
    }
    effectiveUrl = check.parsed.href;
  }

  let previewServer = null;
  const wantsWorkspacePreview = Boolean(workspaceDir && fs.existsSync(path.resolve(workspaceDir)));
  let wantsDaemonPreview = false;
  if (!wantsWorkspacePreview && daemonUrl && effectiveUrl) {
    try {
      const headers = {};
      if (daemonToken) headers['X-Sliverback-Token'] = daemonToken;
      const ovRes = await fetch(
        `${String(daemonUrl).replace(/\/+$/, '')}/v1/override?url=${encodeURIComponent(effectiveUrl)}&pageUrl=${encodeURIComponent(effectiveUrl)}`,
        { headers, signal: AbortSignal.timeout(2500) }
      );
      if (ovRes.ok) {
        const ovData = await ovRes.json();
        if (ovData?.matched) wantsDaemonPreview = true;
      }
    } catch {}
  }

  if (wantsWorkspacePreview || wantsDaemonPreview) {
    previewServer = await startLocalOverridePreviewServer({
      targetUrl: effectiveUrl,
      workspaceDir: wantsWorkspacePreview ? workspaceDir : '',
      daemonUrl,
      daemonToken,
    });
    effectiveUrl = previewServer.previewUrl;
  }

  let driver;
  try {
    driver = await createDriverForEngine(engine, {
      viewport: normViewport,
      timeoutMs,
      preScript: PRELOAD_ERROR_HOOK,
    });
    if (effectiveUrl) {
      await driver.navigate(effectiveUrl);
    }
  } catch (err) {
    if (previewServer) {
      try { await previewServer.close(); } catch {}
    }
    throw err;
  }

  const sessionId = `sess_${crypto.randomBytes(6).toString('hex')}`;
  const createdAt = Date.now();
  let lastUsedAt = createdAt;
  let currentUrl = effectiveUrl || 'about:blank';
  let currentTitle = '';
  let idleTimer = null;
  let closed = false;

  try {
    const initialMeta = await driver.evalJs(`({ url: location.href || '', title: document.title || '' })`);
    if (initialMeta?.url) currentUrl = initialMeta.url;
    if (initialMeta?.title) currentTitle = initialMeta.title;
  } catch {}

  const close = async () => {
    if (closed) return { ok: true, sessionId, closed: true };
    closed = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    persistentSessions.delete(sessionId);
    try { await driver.close(); } catch {}
    if (previewServer) {
      try { await previewServer.close(); } catch {}
      previewServer = null;
    }
    return { ok: true, sessionId, closed: true };
  };

  const touch = () => {
    lastUsedAt = Date.now();
    if (idleTimer) clearTimeout(idleTimer);
    if (ttlMs > 0 && !closed) {
      idleTimer = setTimeout(() => {
        close().catch(() => {});
      }, ttlMs);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    }
  };

  const assertOpen = () => {
    if (closed || driver.isClosed()) {
      const err = new Error(`session_closed:${sessionId}`);
      err.code = 'session_closed';
      throw err;
    }
  };

  const snapshot = async ({ maxElements = 60, includeScreenshot = false } = {}) => {
    assertOpen();
    touch();
    const snapRaw = await driver.evalJs(buildSnapshotAndRefStampScript(maxElements));
    currentUrl = snapRaw?.url || currentUrl;
    currentTitle = snapRaw?.title || '';
    const engErrors = driver.getEngineErrors();
    const consoleErrors = dedupeStrings([...(snapRaw?.consoleErrors || []), ...(engErrors?.consoleErrors || [])]);
    const pageErrors = dedupeStrings([...(snapRaw?.pageErrors || []), ...(engErrors?.pageErrors || [])]);
    const refs = Array.isArray(snapRaw?.refs) ? snapRaw.refs : [];
    const obs = snapRaw?.obs || null;
    const formattedObservation = obs ? formatAnnotatedObservation(obs, refs, { maxChars: 4200, maxElements }) : '';
    const networkRequests = driver.getNetworkRequests();

    let screenshotBase64;
    if (includeScreenshot) {
      screenshotBase64 = await driver.captureScreenshot();
    }
    touch();

    return {
      ok: true,
      sessionId,
      engine: driver.engineUsed,
      url: currentUrl,
      title: currentTitle,
      refs,
      observation: obs,
      formattedObservation,
      consoleErrors,
      pageErrors,
      networkRequests,
      ...(includeScreenshot ? { screenshotBase64 } : {}),
    };
  };

  const act = async ({ action, ref, selector, value, key, url: nextUrl, script, ms, x, y } = {}) => {
    assertOpen();
    touch();
    const t0 = Date.now();
    const stepRes = await executeStep(
      { action, ref, selector, value, key, url: nextUrl, script, ms, x, y },
      { navigate: driver.navigate, evalJs: driver.evalJs }
    );

    let meta = { url: currentUrl, title: currentTitle, consoleErrors: [], pageErrors: [] };
    try {
      meta = await driver.evalJs(`({
        url: location.href || '',
        title: document.title || '',
        consoleErrors: Array.isArray(window.__vitaminAgentConsoleErrors) ? window.__vitaminAgentConsoleErrors : [],
        pageErrors: Array.isArray(window.__vitaminAgentPageErrors) ? window.__vitaminAgentPageErrors : [],
      })`);
    } catch {}

    currentUrl = meta?.url || currentUrl;
    currentTitle = meta?.title ?? currentTitle;
    const engErrors = driver.getEngineErrors();
    const consoleErrors = dedupeStrings([...(meta?.consoleErrors || []), ...(engErrors?.consoleErrors || [])]);
    const pageErrors = dedupeStrings([...(meta?.pageErrors || []), ...(engErrors?.pageErrors || [])]);
    const networkRequests = driver.getNetworkRequests();
    const elapsedMs = Date.now() - t0;
    touch();

    return {
      ok: Boolean(stepRes?.ok),
      sessionId,
      engine: driver.engineUsed,
      elapsedMs,
      url: currentUrl,
      title: currentTitle,
      ...(stepRes?.result !== undefined ? { result: stepRes.result } : {}),
      ...(stepRes?.error ? { error: stepRes.error } : {}),
      ...(stepRes?.detail ? { detail: stepRes.detail } : {}),
      consoleErrors,
      pageErrors,
      networkRequests,
    };
  };

  const screenshot = async ({ outPath = '', fullPage = false } = {}) => {
    assertOpen();
    touch();
    const t0 = Date.now();
    const screenshotBase64 = await driver.captureScreenshot({ fullPage: Boolean(fullPage) });
    let resolvedPath = null;
    let screenshotBytes = 0;
    if (screenshotBase64) {
      const pngBuf = Buffer.from(screenshotBase64, 'base64');
      screenshotBytes = pngBuf.length;
      if (outPath) {
        resolvedPath = path.resolve(outPath);
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
        fs.writeFileSync(resolvedPath, pngBuf);
      }
    }
    const elapsedMs = Date.now() - t0;
    touch();

    return {
      ok: true,
      sessionId,
      engine: driver.engineUsed,
      elapsedMs,
      screenshotBytes,
      screenshotPath: resolvedPath,
      screenshotBase64,
    };
  };

  const session = {
    sessionId,
    engine: driver.engineUsed,
    get url() { return currentUrl; },
    get title() { return currentTitle; },
    createdAt,
    get lastUsedAt() { return lastUsedAt; },
    idleTimeoutMs: ttlMs,
    get closed() { return closed; },
    snapshot,
    act,
    screenshot,
    close,
  };

  persistentSessions.set(sessionId, session);
  touch();
  return session;
}

export function getPersistentSession(sessionId) {
  if (!sessionId) return null;
  const s = persistentSessions.get(String(sessionId));
  if (!s || s.closed) return null;
  return s;
}

export function listPersistentSessions() {
  const out = [];
  for (const s of persistentSessions.values()) {
    if (s.closed) continue;
    out.push({
      sessionId: s.sessionId,
      engine: s.engine,
      url: s.url,
      title: s.title,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      idleTimeoutMs: s.idleTimeoutMs,
    });
  }
  return out;
}

export async function closePersistentSession(sessionId) {
  const s = persistentSessions.get(String(sessionId || ''));
  if (!s) return { ok: true, sessionId: String(sessionId || ''), closed: false };
  return await s.close();
}

export async function closeAllPersistentSessions() {
  const all = Array.from(persistentSessions.values());
  await Promise.allSettled(all.map((s) => s.close()));
  return { ok: true, closedCount: all.length };
}

// ============================================================================
// Ephemeral Headless Agent Session (Backwards Compatible + Network Capture)
// ============================================================================

/**
 * Run a full headless browser agent session (Firefox WebDriver BiDi preferred, Chromium CDP fallback).
 *
 * Returns structured diagnostics, compact DOM/a11y observation, interactive step results,
 * captured networkRequests, and a live PNG screenshot (base64 + optional file path).
 */
export async function runHeadlessAgentSession({
  url = '',
  engine = 'auto',
  viewport = { width: 1280, height: 800 },
  steps = [],
  screenshotPath = '',
  daemonUrl = '',
  daemonToken = '',
  workspaceDir = '',
  siteKey = '',
  timeoutMs = 25000,
} = {}) {
  const startedAt = Date.now();
  const normViewport = clampViewport(viewport);
  const normEngine = String(engine || 'auto').trim().toLowerCase();

  let previewServer = null;
  let effectiveUrl = String(url || '').trim();

  if (effectiveUrl) {
    const check = await validateSessionUrl(effectiveUrl, { allowLoopback: true });
    if (!check.ok) {
      const err = new Error(check.error);
      err.code = check.error;
      err.statusCode = check.statusCode || 400;
      throw err;
    }
    effectiveUrl = check.parsed.href;
  }

  // If workspaceDir is provided (or daemonUrl has active overrides for this URL), spin up an ephemeral preview server
  const wantsWorkspacePreview = Boolean(workspaceDir && fs.existsSync(path.resolve(workspaceDir)));
  let wantsDaemonPreview = false;
  if (!wantsWorkspacePreview && daemonUrl && effectiveUrl) {
    try {
      const headers = {};
      if (daemonToken) headers['X-Sliverback-Token'] = daemonToken;
      const ovRes = await fetch(
        `${String(daemonUrl).replace(/\/+$/, '')}/v1/override?url=${encodeURIComponent(effectiveUrl)}&pageUrl=${encodeURIComponent(effectiveUrl)}`,
        { headers, signal: AbortSignal.timeout(2500) }
      );
      if (ovRes.ok) {
        const ovData = await ovRes.json();
        if (ovData?.matched) wantsDaemonPreview = true;
      }
    } catch {}
  }

  if (wantsWorkspacePreview || wantsDaemonPreview) {
    previewServer = await startLocalOverridePreviewServer({
      targetUrl: effectiveUrl,
      workspaceDir: wantsWorkspacePreview ? workspaceDir : '',
      daemonUrl,
      daemonToken,
    });
    effectiveUrl = previewServer.previewUrl;
  }

  if (!effectiveUrl) {
    const err = new Error('missing_url_or_workspace');
    err.code = 'missing_url_or_workspace';
    err.statusCode = 400;
    throw err;
  }

  const runWithDriver = async (driverFn) =>
    driverFn({ viewport: normViewport, timeoutMs, preScript: PRELOAD_ERROR_HOOK }, async ({
      engineUsed,
      navigate,
      evalJs,
      captureScreenshot,
      getEngineErrors,
      getNetworkRequests,
    }) => {
      await navigate(effectiveUrl);

      const stepResults = [];
      const stepList = Array.isArray(steps) ? steps : [];
      for (let i = 0; i < stepList.length; i++) {
        const stepRes = await executeStep(stepList[i], { navigate, evalJs });
        stepResults.push({ index: i, ...stepRes });
      }

      const pageMeta = await evalJs(`(() => {
        const scrollWidth = Math.max(
          document.documentElement ? document.documentElement.scrollWidth : 0,
          document.body ? document.body.scrollWidth : 0
        );
        const innerWidth = window.innerWidth || ${normViewport.width};
        return {
          title: document.title || '',
          url: location.href || '',
          userAgent: navigator.userAgent || '',
          overflowX: Math.max(0, Math.round(scrollWidth - innerWidth)),
          scrollWidth: Math.round(scrollWidth),
          innerWidth: Math.round(innerWidth),
          consoleErrors: Array.isArray(window.__vitaminAgentConsoleErrors) ? window.__vitaminAgentConsoleErrors : [],
          pageErrors: Array.isArray(window.__vitaminAgentPageErrors) ? window.__vitaminAgentPageErrors : [],
        };
      })()`);

      let observation = null;
      let observationSummary = '';
      try {
        observation = await evalJs(`(${COLLECT_OBSERVATION_PAGE_FN_SOURCE})({ maxElements: 60 })`);
        observationSummary = formatObservationForPrompt(observation, { maxChars: 3600, maxElements: 40 });
      } catch {
        observation = null;
      }

      const screenshotBase64 = await captureScreenshot();
      let resolvedScreenshotPath = null;
      let screenshotBytes = 0;
      if (screenshotBase64) {
        const pngBuf = Buffer.from(screenshotBase64, 'base64');
        screenshotBytes = pngBuf.length;
        if (screenshotPath) {
          resolvedScreenshotPath = path.resolve(screenshotPath);
          fs.mkdirSync(path.dirname(resolvedScreenshotPath), { recursive: true });
          fs.writeFileSync(resolvedScreenshotPath, pngBuf);
        }
      }

      const engErrors = getEngineErrors();
      const consoleErrors = dedupeStrings([...(pageMeta?.consoleErrors || []), ...(engErrors?.consoleErrors || [])]);
      const pageErrors = dedupeStrings([...(pageMeta?.pageErrors || []), ...(engErrors?.pageErrors || [])]);
      const networkRequests = typeof getNetworkRequests === 'function' ? getNetworkRequests() : [];
      const stepsPassed = stepResults.every((s) => s.ok);
      const elapsedMs = Date.now() - startedAt;

      return {
        ok: true,
        engineUsed,
        title: pageMeta?.title || '',
        url: pageMeta?.url || effectiveUrl,
        requestedUrl: url || effectiveUrl,
        ...(siteKey ? { siteKey } : {}),
        ...(previewServer ? { previewMode: wantsWorkspacePreview ? 'workspace' : 'daemon-override' } : {}),
        userAgent: pageMeta?.userAgent || '',
        consoleErrors,
        pageErrors,
        networkRequests,
        overflowX: Number(pageMeta?.overflowX || 0),
        observation,
        observationSummary,
        stepResults,
        stepsPassed,
        screenshotPath: resolvedScreenshotPath,
        screenshotBase64,
        metrics: {
          elapsedMs,
          engineUsed,
          viewport: normViewport,
          screenshotBytes,
          scrollWidth: pageMeta?.scrollWidth || normViewport.width,
          innerWidth: pageMeta?.innerWidth || normViewport.width,
        },
      };
    });

  try {
    if (normEngine === 'firefox' || normEngine === 'gecko') {
      return await runWithDriver(withFirefoxBiDiSession);
    }
    if (normEngine === 'chromium' || normEngine === 'chrome') {
      return await runWithDriver(withChromiumCdpSession);
    }
    // engine === 'auto': prefer Firefox WebDriver BiDi, fallback to Chromium CDP
    const bins = discoverBrowserBinaries();
    if (bins.firefox) {
      try {
        return await runWithDriver(withFirefoxBiDiSession);
      } catch (ffErr) {
        if (!bins.chromium) throw ffErr;
        return await runWithDriver(withChromiumCdpSession);
      }
    }
    if (bins.chromium) {
      return await runWithDriver(withChromiumCdpSession);
    }
    throw new Error('no_headless_browser_found: install firefox or chromium');
  } finally {
    if (previewServer) {
      try { await previewServer.close(); } catch {}
    }
  }
}

// ============================================================================
// Upgrade #4: Pure-Node PNG Decoder / Encoder & Visual Before/After Diff
// ============================================================================

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngToRgba(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;
    const data = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR' && length >= 13) {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (!width || !height || bitDepth !== 8 || interlace !== 0 || idatChunks.length === 0) {
    return null;
  }

  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channelsByType[colorType];
  if (!bpp) return null;

  let inflated;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const stride = width * bpp;
  if (inflated.length < height * (stride + 1)) return null;

  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1);
    const filterType = inflated[srcRow];
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const filt = inflated[srcRow + 1 + x];
      const a = x >= bpp ? raw[dstRow + x - bpp] : 0;
      const b = y > 0 ? raw[prevRow + x] : 0;
      const c = (x >= bpp && y > 0) ? raw[prevRow + x - bpp] : 0;
      let recon;
      if (filterType === 0) recon = filt;
      else if (filterType === 1) recon = (filt + a) & 0xff;
      else if (filterType === 2) recon = (filt + b) & 0xff;
      else if (filterType === 3) recon = (filt + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) recon = (filt + paethPredictor(a, b, c)) & 0xff;
      else return null;
      raw[dstRow + x] = recon;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (colorType === 6) {
      const s = i * 4;
      rgba[p] = raw[s];
      rgba[p + 1] = raw[s + 1];
      rgba[p + 2] = raw[s + 2];
      rgba[p + 3] = raw[s + 3];
    } else if (colorType === 2) {
      const s = i * 3;
      rgba[p] = raw[s];
      rgba[p + 1] = raw[s + 1];
      rgba[p + 2] = raw[s + 2];
      rgba[p + 3] = 255;
    } else if (colorType === 0) {
      const g = raw[i];
      rgba[p] = g;
      rgba[p + 1] = g;
      rgba[p + 2] = g;
      rgba[p + 3] = 255;
    } else if (colorType === 4) {
      const s = i * 2;
      const g = raw[s];
      rgba[p] = g;
      rgba[p + 1] = g;
      rgba[p + 2] = g;
      rgba[p + 3] = raw[s + 1];
    } else if (colorType === 3 && palette) {
      const idx = raw[i];
      rgba[p] = palette[idx * 3] || 0;
      rgba[p + 1] = palette[idx * 3 + 1] || 0;
      rgba[p + 2] = palette[idx * 3 + 2] || 0;
      rgba[p + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { width, height, rgba };
}

function makePngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function encodeRgbaToPng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0; // filter type None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), dst + 1);
  }
  const compressed = zlib.deflateSync(raw, { level: 6 });

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function computePngPixelDiff(beforeBuf, afterBuf) {
  const imgA = decodePngToRgba(beforeBuf);
  const imgB = decodePngToRgba(afterBuf);

  if (!imgA || !imgB) {
    // Fallback byte-diff for exotic/unsupported PNG formats
    const total = Math.max(beforeBuf.length, afterBuf.length, 1);
    let changed = 0;
    for (let i = 0; i < total; i++) {
      if (beforeBuf[i] !== afterBuf[i]) changed++;
    }
    return {
      pixelDiffPercent: Number(((changed / total) * 100).toFixed(4)),
      changedPixels: changed,
      totalPixels: total,
      dimensions: { width: 0, height: 0 },
      diffPngBuf: afterBuf,
      fallbackByteDiff: true,
    };
  }

  const width = Math.max(imgA.width, imgB.width);
  const height = Math.max(imgA.height, imgB.height);
  const totalPixels = width * height;
  const diffRgba = new Uint8Array(totalPixels * 4);
  let changedPixels = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      const inA = x < imgA.width && y < imgA.height;
      const inB = x < imgB.width && y < imgB.height;
      if (!inA || !inB) {
        changedPixels++;
        diffRgba[dst] = 255;
        diffRgba[dst + 1] = 32;
        diffRgba[dst + 2] = 64;
        diffRgba[dst + 3] = 255;
        continue;
      }
      const idxA = (y * imgA.width + x) * 4;
      const idxB = (y * imgB.width + x) * 4;
      const dr = Math.abs(imgA.rgba[idxA] - imgB.rgba[idxB]);
      const dg = Math.abs(imgA.rgba[idxA + 1] - imgB.rgba[idxB + 1]);
      const db = Math.abs(imgA.rgba[idxA + 2] - imgB.rgba[idxB + 2]);
      const da = Math.abs(imgA.rgba[idxA + 3] - imgB.rgba[idxB + 3]);

      if (dr + dg + db + da > 12) {
        changedPixels++;
        diffRgba[dst] = 255;
        diffRgba[dst + 1] = 32;
        diffRgba[dst + 2] = 64;
        diffRgba[dst + 3] = 255;
      } else {
        // Dimmed grayscale context pixel
        const lum = Math.round((imgB.rgba[idxB] * 0.3 + imgB.rgba[idxB + 1] * 0.59 + imgB.rgba[idxB + 2] * 0.11) * 0.45);
        diffRgba[dst] = lum;
        diffRgba[dst + 1] = lum;
        diffRgba[dst + 2] = lum;
        diffRgba[dst + 3] = 255;
      }
    }
  }

  const diffPngBuf = encodeRgbaToPng(width, height, diffRgba);
  const pixelDiffPercent = totalPixels > 0 ? Number(((changedPixels / totalPixels) * 100).toFixed(4)) : 0;

  return {
    pixelDiffPercent,
    changedPixels,
    totalPixels,
    dimensions: { width, height },
    diffPngBuf,
  };
}

/**
 * Run a before (baseline) vs after (patched workspace/daemon overrides) visual & regression diff check.
 */
export async function runVisualDiffCheck({
  url = '',
  workspaceDir = '',
  engine = 'auto',
  viewport = { width: 1280, height: 800 },
  steps = [],
  outDir = '',
  daemonUrl = '',
  daemonToken = '',
  timeoutMs = 30000,
} = {}) {
  const beforeRes = await runHeadlessAgentSession({
    url,
    engine,
    viewport,
    steps,
    workspaceDir: '',
    daemonUrl: '',
    daemonToken: '',
    timeoutMs,
  });

  const afterRes = await runHeadlessAgentSession({
    url,
    engine: beforeRes.engineUsed || engine,
    viewport,
    steps,
    workspaceDir,
    daemonUrl,
    daemonToken,
    timeoutMs,
  });

  const beforeBuf = Buffer.from(beforeRes.screenshotBase64 || '', 'base64');
  const afterBuf = Buffer.from(afterRes.screenshotBase64 || '', 'base64');
  const diff = computePngPixelDiff(beforeBuf, afterBuf);

  let beforePath;
  let afterPath;
  let diffPath;
  if (outDir) {
    const resolvedOut = path.resolve(outDir);
    fs.mkdirSync(resolvedOut, { recursive: true });
    beforePath = path.join(resolvedOut, 'before.png');
    afterPath = path.join(resolvedOut, 'after.png');
    diffPath = path.join(resolvedOut, 'diff.png');
    fs.writeFileSync(beforePath, beforeBuf);
    fs.writeFileSync(afterPath, afterBuf);
    fs.writeFileSync(diffPath, diff.diffPngBuf);
  }

  const beforeErrors = dedupeStrings([...(beforeRes.consoleErrors || []), ...(beforeRes.pageErrors || [])]);
  const afterErrors = dedupeStrings([...(afterRes.consoleErrors || []), ...(afterRes.pageErrors || [])]);
  const beforeErrSet = new Set(beforeErrors);
  const newConsoleErrors = afterErrors.filter((e) => !beforeErrSet.has(e));

  const beforeFailed = (beforeRes.networkRequests || []).filter((r) => r.failed);
  const afterFailed = (afterRes.networkRequests || []).filter((r) => r.failed);
  let beforeOrigin = '';
  let afterOrigin = '';
  try { beforeOrigin = new URL(beforeRes.url || url).origin; } catch {}
  try { afterOrigin = new URL(afterRes.url || url).origin; } catch {}
  const normalizeFailUrl = (rawUrl, pageOrigin) => {
    try {
      const u = new URL(rawUrl);
      if (pageOrigin && u.origin === pageOrigin) {
        return `${u.pathname}${u.search}`;
      }
      return u.href;
    } catch {
      return String(rawUrl || '');
    }
  };
  const failSig = (r, pageOrigin) => `${r.method || 'GET'} ${normalizeFailUrl(r.url, pageOrigin)} ${r.status || 0}`;
  const beforeFailSet = new Set(beforeFailed.map((r) => failSig(r, beforeOrigin)));
  const newFailedRequests = afterFailed.filter((r) => !beforeFailSet.has(failSig(r, afterOrigin)));

  return {
    ok: true,
    engine: afterRes.engineUsed || beforeRes.engineUsed,
    url: url || afterRes.url,
    pixelDiffPercent: diff.pixelDiffPercent,
    changedPixels: diff.changedPixels,
    totalPixels: diff.totalPixels,
    dimensions: diff.dimensions,
    ...(diffPath ? { diffPath } : {}),
    diffPngBase64: diff.diffPngBuf.toString('base64'),
    before: {
      title: beforeRes.title,
      overflowX: beforeRes.overflowX,
      consoleErrors: beforeRes.consoleErrors,
      pageErrors: beforeRes.pageErrors,
      failedRequests: beforeFailed,
      ...(beforePath ? { pngPath: beforePath } : {}),
      pngBase64: beforeRes.screenshotBase64,
    },
    after: {
      title: afterRes.title,
      overflowX: afterRes.overflowX,
      consoleErrors: afterRes.consoleErrors,
      pageErrors: afterRes.pageErrors,
      failedRequests: afterFailed,
      ...(afterPath ? { pngPath: afterPath } : {}),
      pngBase64: afterRes.screenshotBase64,
    },
    regressions: {
      newConsoleErrors,
      newFailedRequests,
      newOverflowX: afterRes.overflowX > beforeRes.overflowX,
    },
  };
}

// ============================================================================
// Upgrade #6: Offline Deterministic Site Traces (`recordSiteTrace` & `replaySiteTrace`)
// ============================================================================

function isTextContentType(ct) {
  const s = String(ct || '').toLowerCase();
  return (
    s.startsWith('text/') ||
    s.includes('javascript') ||
    s.includes('ecmascript') ||
    s.includes('json') ||
    s.includes('xml') ||
    s.includes('svg') ||
    s.includes('css') ||
    s.includes('html')
  );
}

/**
 * Record an offline deterministic `vitamin_trace_v1` bundle of a live URL,
 * including HTML, same-origin resources, DOM observation, networkRequests,
 * consoleErrors, and optional screenshot, with secrets/tokens scrubbed.
 */
export async function recordSiteTrace({
  url = '',
  outPath = '',
  engine = 'auto',
  viewport = { width: 1280, height: 800 },
  includeScreenshot = true,
  daemonUrl = '',
  daemonToken = '',
  timeoutMs = 30000,
} = {}) {
  const check = await validateSessionUrl(url, { allowLoopback: true });
  if (!check.ok) {
    const err = new Error(check.error);
    err.code = check.error;
    err.statusCode = check.statusCode || 400;
    throw err;
  }
  const parsedUrl = check.parsed;
  const normViewport = clampViewport(viewport);

  const driver = await createDriverForEngine(engine, {
    viewport: normViewport,
    timeoutMs,
    preScript: PRELOAD_ERROR_HOOK,
  });

  let renderedHtml = '';
  let observation = null;
  let formattedObservation = '';
  let screenshotBase64 = '';
  let pageConsoleErrors = [];
  let pageErrors = [];
  let discoveredAssetUrls = [];
  let engineUsed = driver.engineUsed;
  let networkRequests = [];

  try {
    await driver.navigate(parsedUrl.href);
    const pageData = await driver.evalJs(`(() => {
      const assets = [];
      const pushUrl = (u) => {
        if (!u) return;
        try { assets.push(new URL(u, location.href).href); } catch {}
      };
      document.querySelectorAll('link[href]').forEach((el) => pushUrl(el.getAttribute('href')));
      document.querySelectorAll('script[src]').forEach((el) => pushUrl(el.getAttribute('src')));
      document.querySelectorAll('img[src]').forEach((el) => pushUrl(el.getAttribute('src')));
      return {
        html: '<!doctype html>\\n' + (document.documentElement ? document.documentElement.outerHTML : ''),
        assets: Array.from(new Set(assets)).slice(0, 60),
        consoleErrors: Array.isArray(window.__vitaminAgentConsoleErrors) ? window.__vitaminAgentConsoleErrors : [],
        pageErrors: Array.isArray(window.__vitaminAgentPageErrors) ? window.__vitaminAgentPageErrors : [],
      };
    })()`);

    renderedHtml = String(pageData?.html || '');
    discoveredAssetUrls = Array.isArray(pageData?.assets) ? pageData.assets : [];
    pageConsoleErrors = Array.isArray(pageData?.consoleErrors) ? pageData.consoleErrors : [];
    pageErrors = Array.isArray(pageData?.pageErrors) ? pageData.pageErrors : [];

    try {
      observation = await driver.evalJs(`(${COLLECT_OBSERVATION_PAGE_FN_SOURCE})({ maxElements: 60 })`);
      formattedObservation = formatObservationForPrompt(observation, { maxChars: 3600, maxElements: 40 });
    } catch {}

    if (includeScreenshot) {
      screenshotBase64 = await driver.captureScreenshot();
    }

    const engErrors = driver.getEngineErrors();
    pageConsoleErrors = dedupeStrings([...pageConsoleErrors, ...(engErrors?.consoleErrors || []), ...pageErrors, ...(engErrors?.pageErrors || [])]);
    networkRequests = driver.getNetworkRequests();
  } finally {
    await driver.close();
  }

  // Capture raw HTML + same-origin subresources while the origin is live
  const resources = {};
  let rawHtml = '';
  const fetchHeaders = { 'User-Agent': 'Sliverback-Trace-Recorder/1.0' };
  const daemonBase = String(daemonUrl || '').trim().replace(/\/+$/, '');
  const daemonHeaders = daemonToken ? { 'X-Sliverback-Token': daemonToken } : {};

  const captureUrlResource = async (targetHref) => {
    let u;
    try { u = new URL(targetHref); } catch { return null; }
    if (u.origin !== parsedUrl.origin) return null;
    const keyPath = u.pathname || '/';
    if (resources[keyPath]) return resources[keyPath];

    // Prefer daemon override if daemonUrl supplied
    if (daemonBase) {
      try {
        const ovRes = await fetch(
          `${daemonBase}/v1/override?url=${encodeURIComponent(u.href)}&pageUrl=${encodeURIComponent(parsedUrl.href)}`,
          { headers: daemonHeaders, signal: AbortSignal.timeout(3000) }
        );
        if (ovRes.ok) {
          const ov = await ovRes.json();
          if (ov?.matched && typeof ov.body === 'string') {
            const rec = {
              status: 200,
              contentType: ov.contentType || 'text/plain; charset=utf-8',
              body: scrubSensitiveText(ov.body),
            };
            resources[keyPath] = rec;
            return rec;
          }
        }
      } catch {}
    }

    try {
      const resp = await fetch(u.href, { headers: fetchHeaders, signal: AbortSignal.timeout(8000) });
      const ct = resp.headers.get('content-type') || 'application/octet-stream';
      const ab = await resp.arrayBuffer();
      if (ab.byteLength > 2 * 1024 * 1024) return null; // cap per-asset size at 2 MB
      const buf = Buffer.from(ab);
      let rec;
      if (isTextContentType(ct)) {
        rec = {
          status: resp.status,
          contentType: ct,
          body: scrubSensitiveText(buf.toString('utf8')),
        };
      } else {
        rec = {
          status: resp.status,
          contentType: ct,
          encoding: 'base64',
          body: buf.toString('base64'),
        };
      }
      resources[keyPath] = rec;
      return rec;
    } catch {
      return null;
    }
  };

  const mainRec = await captureUrlResource(parsedUrl.href);
  if (mainRec && typeof mainRec.body === 'string' && !mainRec.encoding) {
    rawHtml = mainRec.body;
  } else {
    rawHtml = scrubSensitiveText(renderedHtml);
    resources[parsedUrl.pathname || '/'] = {
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: rawHtml,
    };
  }

  const candidateUrls = new Set(discoveredAssetUrls);
  for (const nr of networkRequests) {
    if (nr?.url) candidateUrls.add(nr.url);
  }
  let capturedCount = 0;
  for (const assetHref of candidateUrls) {
    if (capturedCount >= 60) break;
    const res = await captureUrlResource(assetHref);
    if (res) capturedCount++;
  }

  const scrubbedNetworkRequests = networkRequests.map((r) => ({
    ...r,
    url: scrubSensitiveUrl(r.url),
  }));
  const scrubbedConsoleErrors = pageConsoleErrors.map((e) => scrubSensitiveText(e));
  const scrubbedFormattedObs = scrubSensitiveText(formattedObservation);

  const trace = {
    schema: 'vitamin_trace_v1',
    recordedAt: new Date().toISOString(),
    url: scrubSensitiveUrl(parsedUrl.href),
    origin: parsedUrl.origin,
    pathname: parsedUrl.pathname || '/',
    engine: engineUsed,
    html: rawHtml,
    resources,
    observation,
    formattedObservation: scrubbedFormattedObs,
    networkRequests: scrubbedNetworkRequests,
    consoleErrors: scrubbedConsoleErrors,
    ...(includeScreenshot ? { screenshotBase64 } : {}),
  };

  let resolvedOutPath = null;
  if (outPath) {
    resolvedOutPath = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
    fs.writeFileSync(resolvedOutPath, JSON.stringify(trace, null, 2) + '\n', 'utf8');
  }

  return {
    ok: true,
    ...trace,
    ...(resolvedOutPath ? { outPath: resolvedOutPath } : {}),
    trace,
  };
}

/**
 * Replay a recorded `vitamin_trace_v1` bundle 100% offline in a local HTTP server
 * (optionally overlaid with local `workspaceDir` edits), with ZERO network calls to the original origin.
 */
export async function replaySiteTrace({
  tracePath = '',
  traceObj = null,
  workspaceDir = '',
  engine = 'auto',
  viewport = { width: 1280, height: 800 },
  steps = [],
  outPath = '',
  timeoutMs = 30000,
} = {}) {
  let trace = traceObj;
  if (!trace) {
    if (!tracePath) {
      throw new Error('missing_tracePath_or_traceObj');
    }
    const resolvedTrace = path.resolve(tracePath);
    trace = JSON.parse(fs.readFileSync(resolvedTrace, 'utf8'));
  }
  if (!trace || trace.schema !== 'vitamin_trace_v1') {
    throw new Error(`invalid_trace_schema:${trace?.schema || 'unknown'}`);
  }

  const { resolvedWs, lookupPathname } = createWorkspaceFileReader(workspaceDir);
  const resources = trace.resources && typeof trace.resources === 'object' ? trace.resources : {};
  const entryPath = trace.pathname || '/';

  const offlineServer = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname || '/';

      // 1. Optional workspace overlay takes highest precedence
      if (resolvedWs) {
        const hit = lookupPathname(pathname);
        if (hit) {
          res.writeHead(200, { 'Content-Type': hit.contentType, 'X-Vitamin-Replay': 'workspace-overlay' });
          res.end(hit.body);
          return;
        }
      }

      // 2. Recorded resource match
      const rec = resources[pathname];
      if (rec) {
        const ct = rec.contentType || 'application/octet-stream';
        const status = Number(rec.status) || 200;
        const body = rec.encoding === 'base64'
          ? Buffer.from(String(rec.body || ''), 'base64')
          : String(rec.body ?? '');
        res.writeHead(status, { 'Content-Type': ct, 'X-Vitamin-Replay': 'trace-resource' });
        res.end(body);
        return;
      }

      // 3. Recorded main HTML fallback for entry pathname or '/'
      if ((pathname === entryPath || pathname === '/') && typeof trace.html === 'string') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Vitamin-Replay': 'trace-html' });
        res.end(trace.html);
        return;
      }

      // 4. Strictly offline — never proxy upstream
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Vitamin-Replay': 'offline-miss' });
      res.end('offline_trace_resource_not_recorded');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err?.message || err));
    }
  });

  await new Promise((resolve, reject) => {
    offlineServer.once('error', reject);
    offlineServer.listen(0, '127.0.0.1', resolve);
  });

  const port = offlineServer.address().port;
  const replayUrl = `http://127.0.0.1:${port}${entryPath.startsWith('/') ? entryPath : `/${entryPath}`}`;

  try {
    const result = await runHeadlessAgentSession({
      url: replayUrl,
      engine,
      viewport,
      steps,
      screenshotPath: outPath,
      timeoutMs,
    });
    return {
      ...result,
      offlineReplay: true,
      traceSchema: trace.schema,
      originalUrl: trace.url,
      ...(resolvedWs ? { workspaceDir: resolvedWs } : {}),
    };
  } finally {
    await new Promise((resolve) => offlineServer.close(() => resolve()));
  }
}

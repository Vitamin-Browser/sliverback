#!/usr/bin/env node
/**
 * Sliverback Core Companion Daemon (`127.0.0.1:47821`).
 *
 * Bridges `git-remote-sliverback`, `@vitamin-browser/sourcemedic`, managed/attached
 * browser sessions, the scoped local MITM proxy, and Firefox/Chrome extensions.
 *
 * Security invariants:
 *   - Loopback-only binding (`127.0.0.1`).
 *   - Auto-provisioned 256-bit `0600` bearer token (`~/.sliverback/daemon.token`).
 *   - Strict CORS rejecting untrusted web origins (`403`/`401`).
 *   - Per-owner (`profileId` / `containerId`) store isolation.
 *   - Composable via `extraRoutes(ctx)` for higher-level extensions.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  captureSiteSnapshot,
  ensurePrivateDirectory,
  getSiteDir,
  getSliverbackHome,
  isSiteKey,
  loadSiteHistory,
  loadSnapshotFiles,
  parseSliverbackUrl,
  resolveOwnerStoreDir,
  resolvePublicationPaths,
  rollbackPublication,
  setSiteEnabled,
  writeJsonAtomic,
} from './sliverback_store.mjs';
import {
  findChangeById,
  findChangeByIdempotencyKey,
  listChanges,
  recordChange,
} from './change_history.mjs';
import { extractOriginsFromAssetMap } from './html_assets.mjs';
import { healMountedSite, resolveSourceMedicConfig } from './sourcemedic_bridge.mjs';
import { detectInstalledAgents, launchAgentHandoff, runSliverbackDoctor } from './agent_handoff.mjs';
import { runHeadlessAgentSession } from './browser_driver.mjs';

const DEFAULT_MAX_BODY_BYTES = Number(process.env.SLIVERBACK_MAX_BODY_BYTES || 16 * 1024 * 1024);
const VALID_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Normalize bundler content hashes out of JS/CSS asset URLs so overrides survive upstream
 * redeploys where only the filename hash changed (e.g. `app.3f9a1c2e.js` -> `app.9b8c7d6e.js`).
 */
export function normalizeBundlerHashUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const stripped = u.pathname.replace(
      /([.-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{6,}(?=\.(?:[cm]?js|css)$)/i,
      '$1*',
    );
    if (stripped === u.pathname) return '';
    return `${u.origin}${stripped}`;
  } catch {
    return '';
  }
}

/**
 * Surgically splice edited inline `<script>` bodies into a FRESH live server HTML response,
 * preserving every original tag attribute (including per-request CSP `nonce="..."`, `id`, `type`)
 * and leaving live SSR payloads (`__NEXT_DATA__`, CSRF meta tags, live DOM) 100% untouched!
 */
export function spliceInlineScriptsIntoLiveHtml(liveHtml, inlinePatches = []) {
  if (!liveHtml || !Array.isArray(inlinePatches) || !inlinePatches.length) return liveHtml;
  const byIndex = new Map();
  for (const p of inlinePatches) {
    if (Number.isInteger(p?.index) && typeof p.body === 'string') {
      byIndex.set(p.index, p.body);
    }
  }
  if (!byIndex.size) return liveHtml;

  const NON_JS_TYPE = /\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|importmap|speculationrules|text\/(?:template|html|plain)|x-shader\/)/i;
  let inlineIdx = 0;
  return String(liveHtml).replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (full, attrs, inner) => {
    if (/\bsrc\s*=\s*/i.test(attrs)) return full;
    if (NON_JS_TYPE.test(attrs)) return full;
    if (!inner || !inner.trim()) return full;
    const idx = inlineIdx++;
    if (!byIndex.has(idx)) return full;
    // Escape `</script` inside replacement body so HTML parsing never terminates early
    const safeBody = byIndex.get(idx).replace(/<\/script/gi, '<\\/script');
    return `<script${attrs}>${safeBody}</script>`;
  });
}

export function rewriteHtmlSriForUrls(html, modifiedUrls = new Set(), { stripMetaCsp = true, inlinePatches = [] } = {}) {
  if (!html) return html;
  let out = String(html);
  if (stripMetaCsp) {
    out = out.replace(/<meta\b[^>]*\bhttp-equiv\s*=\s*(["']?)content-security-policy(?:-report-only)?\1[^>]*>/gi, '');
  }
  if (Array.isArray(inlinePatches) && inlinePatches.length) {
    out = spliceInlineScriptsIntoLiveHtml(out, inlinePatches);
  }
  if (!modifiedUrls || !modifiedUrls.size) return out;
  const targets = [...modifiedUrls].filter(Boolean);
  const targetNormalized = targets.map((u) => normalizeBundlerHashUrl(u)).filter(Boolean);
  return out.replace(/<(script|link)\b([^>]*)>/gi, (full, tag, attrs) => {
    const urlMatch = attrs.match(/\b(?:src|href)\s*=\s*(["'])([^"']+)\1/i);
    if (!urlMatch) return full;
    const ref = urlMatch[2];
    const matched = targets.some((u) => {
      if (ref === u || u.endsWith(ref) || ref.endsWith(u)) return true;
      try {
        const up = new URL(u).pathname;
        const rp = ref.split('?')[0];
        if (up === rp) return true;
        const rn = rp.replace(/([.-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{6,}(?=\.(?:[cm]?js|css)$)/i, '$1*');
        return targetNormalized.some((tn) => tn.endsWith(rn));
      } catch {
        return false;
      }
    });
    if (!matched) return full;
    const cleaned = attrs.replace(/\s+\bintegrity\s*=\s*(["'])[^"']*\1/gi, '');
    return `<${tag}${cleaned}>`;
  });
}

export const rewriteHtmlForOverrides = rewriteHtmlSriForUrls;

function makeHttpError(statusCode, code, message) {
  const err = new Error(message || code);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function resolveRequestId(req) {
  const incoming = String(req?.headers?.['x-request-id'] || '').trim();
  return VALID_REQUEST_ID_RE.test(incoming) ? incoming : crypto.randomUUID();
}

function readJsonBody(req, { maxBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.resume();
      reject(makeHttpError(413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`));
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (c) => {
      if (settled) return;
      total += c.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(makeHttpError(413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(makeHttpError(400, 'invalid_json', 'Request body must be valid JSON'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function safeTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isTrustedOrigin(origin) {
  if (!origin) return true;
  if (/^(?:moz-extension|chrome-extension|safari-web-extension):\/\//i.test(origin)) return true;
  try {
    const u = new URL(origin);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch {
    return false;
  }
}

export function guessContentType(filePath, url = '') {
  const sample = String(filePath || url || '').split('?')[0].toLowerCase();
  if (sample.endsWith('.html') || sample.endsWith('.htm')) return 'text/html; charset=utf-8';
  if (sample.endsWith('.css')) return 'text/css; charset=utf-8';
  if (sample.endsWith('.json')) return 'application/json; charset=utf-8';
  if (sample.endsWith('.svg')) return 'image/svg+xml';
  if (sample.endsWith('.wasm')) return 'application/wasm';
  if (sample.endsWith('.js') || sample.endsWith('.mjs') || sample.endsWith('.cjs')) return 'application/javascript; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

export function createSliverbackDaemon({
  port = Number(process.env.SLIVERBACK_PORT || 47821),
  host = '127.0.0.1',
  storeDir = null,
  token = null,
  requireToken = true,
  strictCors = true,
  sourcemedicUrl = '',
  sourcemedicApiKey = '',
  extraRoutes = null,
  onStart = null,
  onStop = null,
} = {}) {
  const baseStoreDir = getSliverbackHome(storeDir);
  ensurePrivateDirectory(baseStoreDir);

  const tokenPath = path.join(baseStoreDir, 'daemon.token');
  let activeToken = String(token || process.env.SLIVERBACK_AUTH_TOKEN || process.env.SLIVERBACK_DAEMON_TOKEN || '').trim();
  if (!activeToken && requireToken) {
    try {
      if (fs.existsSync(tokenPath)) activeToken = fs.readFileSync(tokenPath, 'utf8').trim();
    } catch {}
    if (!activeToken) {
      activeToken = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(tokenPath, `${activeToken}\n`, { encoding: 'utf8', mode: 0o600 });
    }
  }

  let activeSourceMedicUrl = String(sourcemedicUrl || resolveSourceMedicConfig().baseUrl || '').trim().replace(/\/+$/, '');
  let activeSourceMedicApiKey = String(sourcemedicApiKey || resolveSourceMedicConfig().apiKey || '').trim();

  const sseClients = new Set();
  const ephemeralPreviews = new Map(); // `${ownerDir}::${siteKey}` -> { files, updatedAt, urlMap }
  const healJobs = new Map(); // jobId -> job state
  const pendingPubAcks = new Map(); // ackKey -> Set<resolve>
  const telemetryBySite = new Map(); // siteKey -> Array<logEntry> (bounded ring buffer, max 200)
  const driftBySite = new Map(); // siteKey -> { detected, oldUrl, newUrl, count, detectedAt, hint }
  let boundPort = port;
  let server = null;

  const MAX_LOGS_PER_SITE = 200;
  function recordTelemetryEvent(entry = {}) {
    const siteKey = String(entry.siteKey || '_global').trim() || '_global';
    const message = String(entry.message || '').slice(0, 2000);
    const isHydration = /hydration|did not match|minified react error #(418|423|425)|mismatch/i.test(message);
    const record = {
      id: crypto.randomUUID().slice(0, 12),
      siteKey,
      level: String(entry.level || (entry.kind === 'exception' ? 'error' : 'info')),
      kind: isHydration ? 'hydration_mismatch' : String(entry.kind || 'console'),
      message,
      url: String(entry.url || ''),
      stack: entry.stack ? String(entry.stack).slice(0, 2000) : '',
      hint: isHydration
        ? 'SSR hydration mismatch detected — prefer editing src/*.js, src/inline_*.js, or styles/*.css rather than replacing index.html.'
        : String(entry.hint || ''),
      timestamp: new Date().toISOString(),
    };
    if (!telemetryBySite.has(siteKey)) telemetryBySite.set(siteKey, []);
    const list = telemetryBySite.get(siteKey);
    list.push(record);
    if (list.length > MAX_LOGS_PER_SITE) list.splice(0, list.length - MAX_LOGS_PER_SITE);
    broadcastSse('browser_log', record);
    return record;
  }

  function getTelemetryLogs(siteKey = '', { limit = 50, since = '' } = {}) {
    const all = siteKey
      ? (telemetryBySite.get(siteKey) || [])
      : [...telemetryBySite.values()].flat().sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const filtered = since ? all.filter((e) => e.timestamp >= since) : all;
    return filtered.slice(-Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  function waitForPublicationAck(siteKey, publicationId, timeoutMs = 1500) {
    if (sseClients.size === 0) return Promise.resolve(false);
    const ackKey = publicationId ? `${siteKey}:${publicationId}` : siteKey;
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = pendingPubAcks.get(ackKey);
        if (set) {
          set.delete(done);
          if (set.size === 0) pendingPubAcks.delete(ackKey);
        }
        resolve(val);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      if (!pendingPubAcks.has(ackKey)) pendingPubAcks.set(ackKey, new Set());
      pendingPubAcks.get(ackKey).add(done);
    });
  }

  function resolvePublicationAck(siteKey, publicationId) {
    for (const key of [publicationId ? `${siteKey}:${publicationId}` : null, siteKey].filter(Boolean)) {
      const set = pendingPubAcks.get(key);
      if (!set) continue;
      for (const fn of [...set]) fn(true);
    }
  }

  function resolveOwnerDir(req, { create = false } = {}) {
    const profileId = String(req?.headers?.['x-sliverback-profile'] || req?.headers?.['x-vitamin-profile'] || '').trim();
    const containerId = String(req?.headers?.['x-sliverback-container'] || req?.headers?.['x-vitamin-container'] || '').trim();
    return resolveOwnerStoreDir(baseStoreDir, { profileId, containerId, create });
  }

  function listSitesInStore(ownerDir = baseStoreDir) {
    const sitesRoot = path.join(ownerDir, 'sites');
    if (!fs.existsSync(sitesRoot)) return [];
    const out = [];
    for (const ent of fs.readdirSync(sitesRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !isSiteKey(ent.name)) continue;
      const hist = loadSiteHistory(ent.name, ownerDir);
      if (!hist) continue;
      const siteDir = getSiteDir(ent.name, ownerDir);
      const pubPaths = resolvePublicationPaths(siteDir, hist);
      const manifestPath = pubPaths?.manifest;
      let overrideUrls = [];
      try {
        if (manifestPath && fs.existsSync(manifestPath)) {
          const parsedOv = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          const ovMap = (parsedOv && typeof parsedOv.overrides === 'object' && parsedOv.overrides) ? parsedOv.overrides : parsedOv;
          overrideUrls = Object.entries(ovMap || {})
            .filter(([, entry]) => entry && typeof entry.body === 'string' && entry.changed !== false)
            .map(([u]) => u);
        }
      } catch {}
      const assetOrigins = extractOriginsFromAssetMap(hist.asset_map || {}, [hist.url || '', ...overrideUrls]);
      const siteLogs = telemetryBySite.get(ent.name) || [];
      const errorCount = siteLogs.filter((e) => e.level === 'error' || e.kind === 'hydration_mismatch').length;
      out.push({
        siteKey: ent.name,
        url: hist.url || '',
        origin: hist.origin || '',
        assetOrigins,
        enabled: hist.enabled !== false,
        latestUpstream: hist.latest_upstream || null,
        latestPush: hist.latest_push || null,
        activePublication: hist.active_publication || null,
        overrideCount: overrideUrls.length,
        overrideUrls,
        drift: driftBySite.get(ent.name) || null,
        errorCount,
        cloneUrl: `sliverback://${String(hist.url || `https://${ent.name}/`).replace('://', '/')}`,
        privacy: hist.privacy || { allowModelPageData: false },
      });
    }
    return out.sort((a, b) => a.siteKey.localeCompare(b.siteKey));
  }

  function loadAllActiveOverrides(ownerDir = baseStoreDir) {
    const overridesByUrl = new Map();
    const sourcemapsByUrl = new Map();
    const modifiedOrigins = new Map(); // origin -> Set<url>
    const inlinePatchesByOrigin = new Map(); // origin -> Array<{ index, body }>

    for (const site of listSitesInStore(ownerDir)) {
      if (!site.enabled) continue;
      const siteDir = getSiteDir(site.siteKey, ownerDir);
      const hist = loadSiteHistory(site.siteKey, ownerDir);
      if (!hist) continue;
      const pubPaths = resolvePublicationPaths(siteDir, hist);
      const manifestPath = pubPaths?.manifest;

      const addOriginUrl = (u, extraOrigin = '') => {
        try {
          const orig = new URL(u).origin;
          if (!modifiedOrigins.has(orig)) modifiedOrigins.set(orig, new Set());
          modifiedOrigins.get(orig).add(u);
        } catch {}
        if (extraOrigin) {
          if (!modifiedOrigins.has(extraOrigin)) modifiedOrigins.set(extraOrigin, new Set());
          modifiedOrigins.get(extraOrigin).add(u);
        }
      };

      const addInlinePatch = (originStr, index, body) => {
        if (!originStr || !Number.isInteger(index) || typeof body !== 'string') return;
        if (!inlinePatchesByOrigin.has(originStr)) inlinePatchesByOrigin.set(originStr, []);
        const list = inlinePatchesByOrigin.get(originStr);
        const existingIdx = list.findIndex((p) => p.index === index);
        if (existingIdx >= 0) list[existingIdx] = { index, body };
        else list.push({ index, body });
      };

      // Check if an edited workspace modified inline scripts without modifying index.html directly
      const siteOrigin = hist.origin || (() => { try { return new URL(hist.url).origin; } catch { return ''; } })();
      let hasDirectHtmlEdit = false;
      try {
        if (manifestPath && fs.existsSync(manifestPath)) {
          const parsedOv = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          const ovMap = (parsedOv && typeof parsedOv.overrides === 'object' && parsedOv.overrides) ? parsedOv.overrides : parsedOv;
          const pubWs = pubPaths?.workspace;
          const baseSnapFiles = hist.latest_upstream ? loadSnapshotFiles(site.siteKey, hist.latest_upstream, ownerDir) : {};
          const inlineSlotsPath = pubWs ? path.join(pubWs, '.sliverback', 'inline_scripts.json') : '';
          let inlineSlots = null;
          try {
            if (inlineSlotsPath && fs.existsSync(inlineSlotsPath)) {
              inlineSlots = JSON.parse(fs.readFileSync(inlineSlotsPath, 'utf8'));
            }
          } catch {}

          // Detect edited inline script files vs direct index.html edit so SSR pages preserve live nonces & __NEXT_DATA__!
          const editedInlineIndices = [];
          if (pubWs && inlineSlots && typeof inlineSlots === 'object') {
            const wsHtmlPath = path.join(pubWs, 'index.html');
            const wsHtml = fs.existsSync(wsHtmlPath) ? fs.readFileSync(wsHtmlPath, 'utf8') : null;
            hasDirectHtmlEdit = wsHtml !== null && typeof baseSnapFiles['index.html'] === 'string' && wsHtml !== baseSnapFiles['index.html'];
            if (!hasDirectHtmlEdit) {
              for (const [relPath, slotMeta] of Object.entries(inlineSlots)) {
                const wsFile = path.join(pubWs, relPath);
                if (!fs.existsSync(wsFile)) continue;
                const wsBody = fs.readFileSync(wsFile, 'utf8');
                const slotIdx = Number.isInteger(slotMeta) ? slotMeta : slotMeta?.index;
                if (wsBody !== baseSnapFiles[relPath] && Number.isInteger(slotIdx)) {
                  editedInlineIndices.push({ index: slotIdx, body: wsBody });
                }
              }
            }
          }

          for (const [assetUrl, entry] of Object.entries(ovMap || {})) {
            if (!entry || typeof entry.body !== 'string' || entry.changed === false) continue;
            // If this HTML override was synthesized ONLY from edited inline scripts, deliver it as a
            // nonce-preserving, SSR-hydration-safe live splice instead of freezing stale HTML!
            const isDocUrl = assetUrl === hist.url && (entry.virtualPath === 'index.html' || entry.virtual_path === 'index.html');
            if (isDocUrl && !hasDirectHtmlEdit && editedInlineIndices.length > 0 && siteOrigin) {
              for (const patch of editedInlineIndices) addInlinePatch(siteOrigin, patch.index, patch.body);
              continue;
            }
            overridesByUrl.set(assetUrl, {
              siteKey: site.siteKey,
              url: assetUrl,
              body: entry.body,
              contentType: entry.content_type || entry.contentType || guessContentType(entry.virtual_path || entry.virtualPath, assetUrl),
              virtualPath: entry.virtual_path || entry.virtualPath || '',
              mode: entry.mode || 'override',
              isPreview: false,
            });
            addOriginUrl(assetUrl, siteOrigin);
          }
        }
      } catch {}

      // Overlay ephemeral working-tree preview (`sliverback watch`) on top of committed overrides
      const prevKey = `${ownerDir}::${site.siteKey}`;
      const preview = ephemeralPreviews.get(prevKey);
      if (preview && preview.overrides) {
        for (const [assetUrl, entry] of Object.entries(preview.overrides)) {
          overridesByUrl.set(assetUrl, {
            siteKey: site.siteKey,
            url: assetUrl,
            body: entry.body,
            contentType: entry.contentType || guessContentType(entry.virtualPath, assetUrl),
            virtualPath: entry.virtualPath || '',
            mode: 'ephemeral_preview',
            isPreview: true,
          });
          addOriginUrl(assetUrl, siteOrigin);
        }
      }

      // Source maps from latest snapshot
      if (hist.latest_upstream && hist.asset_map) {
        const smDir = path.join(siteDir, 'snapshots', hist.latest_upstream, '.sliverback', 'sourcemaps');
        if (fs.existsSync(smDir)) {
          for (const [assetUrl, vp] of Object.entries(hist.asset_map)) {
            const safe = String(vp || '').replace(/^\/+/, '').replace(/\.\./g, '_');
            const smFile = path.join(smDir, `${safe}.map`);
            if (fs.existsSync(smFile)) {
              sourcemapsByUrl.set(assetUrl, smFile);
            }
          }
        }
      }
    }

    return { overridesByUrl, sourcemapsByUrl, modifiedOrigins, inlinePatchesByOrigin };
  }

  function findOverrideForUrl(targetUrl, ownerDir = baseStoreDir) {
    const { overridesByUrl, modifiedOrigins, inlinePatchesByOrigin } = loadAllActiveOverrides(ownerDir);
    if (overridesByUrl.has(targetUrl)) return overridesByUrl.get(targetUrl);

    // Tier 2: Match ignoring query string / fragment
    const noQuery = String(targetUrl || '').split('?')[0].split('#')[0];
    for (const [u, entry] of overridesByUrl.entries()) {
      if (u.split('?')[0].split('#')[0] === noQuery) return entry;
    }

    // Tier 3: Content-hash-resilient stem match (survives upstream bundler hash rotations!)
    const targetHashStem = normalizeBundlerHashUrl(targetUrl);
    if (targetHashStem) {
      for (const [u, entry] of overridesByUrl.entries()) {
        if (normalizeBundlerHashUrl(u) === targetHashStem) {
          return { ...entry, hashFallback: true, matchedFromUrl: u };
        }
      }
    }

    // Check if this is an HTML document on a modified origin (needs SRI strip / nonce-safe inline splice)
    try {
      const orig = new URL(targetUrl).origin;
      const mods = modifiedOrigins.get(orig);
      const inlinePatches = inlinePatchesByOrigin?.get(orig) || [];
      if ((mods && mods.size) || inlinePatches.length) {
        return {
          passthroughHtmlSriStrip: true,
          modifiedUrls: mods ? [...mods] : [],
          ...(inlinePatches.length ? { inlinePatches, preserveNonces: true } : {}),
        };
      }
    } catch {}
    return null;
  }

  function broadcastSse(event, data = {}) {
    const frame = `event: ${event}\ndata: ${JSON.stringify({ ...data, timestamp: new Date().toISOString() })}\n\n`;
    for (const res of sseClients) {
      try { res.write(frame); } catch { sseClients.delete(res); }
    }
  }

  function sendJson(res, statusCode, payload, { requestId = '', origin = '' } = {}) {
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    };
    if (requestId) headers['X-Request-Id'] = requestId;
    if (origin && isTrustedOrigin(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Vary'] = 'Origin';
    }
    res.writeHead(statusCode, headers);
    res.end(JSON.stringify(payload));
  }

  function isAuthorized(req, urlObj) {
    if (!requireToken) return true;
    const authHdr = String(req.headers.authorization || '').trim();
    const bearer = authHdr.toLowerCase().startsWith('bearer ') ? authHdr.slice(7).trim() : '';
    const hdrTok = String(req.headers['x-sliverback-token'] || '').trim();
    const queryTok = String(urlObj.searchParams.get('token') || '').trim();
    const supplied = hdrTok || bearer || queryTok;
    return safeTokenEqual(supplied, activeToken);
  }

  async function handleRequest(req, res) {
    const requestId = resolveRequestId(req);
    const origin = String(req.headers.origin || '').trim();
    const u = new URL(req.url || '/', `http://${host}:${boundPort || 47821}`);

    if (strictCors && origin && !isTrustedOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: 'forbidden_origin' }, { requestId });
      return;
    }

    if (req.method === 'OPTIONS') {
      const headers = {
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Sliverback-Token, X-Request-Id, X-Sliverback-Profile, X-Sliverback-Container, X-Vitamin-Profile, X-Vitamin-Container',
        'Access-Control-Max-Age': '600',
      };
      if (origin && isTrustedOrigin(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Vary'] = 'Origin';
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    const isPublic = u.pathname === '/v1/status' && u.searchParams.get('readiness') !== '1';
    if (!isPublic && !isAuthorized(req, u)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' }, { requestId, origin });
      return;
    }

    const ownerDir = resolveOwnerDir(req, { create: false });

    try {
      // Allow downstream layers (e.g. extensions/plugins) to intercept or extend routes cleanly
      if (typeof extraRoutes === 'function') {
        const handled = await extraRoutes({
          req, res, url: u, requestId, origin, ownerDir, baseStoreDir,
          sendJson: (status, payload) => sendJson(res, status, payload, { requestId, origin }),
          readJsonBody: () => readJsonBody(req),
          broadcastSse,
          listSites: () => listSitesInStore(ownerDir),
          loadAllActiveOverrides: () => loadAllActiveOverrides(ownerDir),
          findOverrideForUrl: (targetUrl) => findOverrideForUrl(targetUrl, ownerDir),
        });
        if (handled) return;
      }

      if (u.pathname === '/v1/status' && req.method === 'GET') {
        const sites = listSitesInStore(ownerDir);
        sendJson(res, 200, {
          ok: true,
          service: 'sliverback-daemon',
          port: boundPort,
          storeDir: ownerDir,
          authRequired: Boolean(requireToken),
          sourcemedic: {
            configured: Boolean(activeSourceMedicUrl),
            baseUrl: activeSourceMedicUrl || null,
          },
          sseClients: sseClients.size,
          sites,
        }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/events' && req.method === 'GET') {
        const headers = {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Request-Id': requestId,
        };
        if (origin && isTrustedOrigin(origin)) headers['Access-Control-Allow-Origin'] = origin;
        res.writeHead(200, headers);
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, port: boundPort })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (u.pathname === '/v1/override-manifest' && req.method === 'GET') {
        const sites = listSitesInStore(ownerDir);
        const manifest = sites.map((s) => ({
          siteKey: s.siteKey,
          url: s.url,
          origin: s.origin,
          assetOrigins: s.assetOrigins || [],
          enabled: s.enabled,
          overrideUrls: s.overrideUrls,
          drift: s.drift || null,
          errorCount: s.errorCount || 0,
          hasPreview: ephemeralPreviews.has(`${ownerDir}::${s.siteKey}`),
        }));
        sendJson(res, 200, { ok: true, sites: manifest }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/override' && req.method === 'GET') {
        const targetUrl = String(u.searchParams.get('url') || '').trim();
        if (!targetUrl) {
          sendJson(res, 400, { ok: false, error: 'missing_url' }, { requestId, origin });
          return;
        }
        const match = findOverrideForUrl(targetUrl, ownerDir);
        if (!match) {
          sendJson(res, 404, { ok: false, hit: false, error: 'no_override' }, { requestId, origin });
          return;
        }
        if (match.passthroughHtmlSriStrip) {
          sendJson(res, 200, {
            ok: true,
            hit: false,
            stripSriUrls: match.modifiedUrls,
            ...(match.inlinePatches?.length ? { inlinePatches: match.inlinePatches, preserveNonces: true } : {}),
            relaxCsp: true,
          }, { requestId, origin });
          return;
        }
        if (match.hashFallback && match.siteKey) {
          const prev = driftBySite.get(match.siteKey);
          const nextDrift = {
            detected: true,
            oldUrl: match.matchedFromUrl || match.url,
            newUrl: targetUrl,
            count: (prev?.count || 0) + 1,
            detectedAt: prev?.detectedAt || new Date().toISOString(),
            lastSeenAt: new Date().toISOString(),
            hint: 'Upstream redeployed with new asset hashes. Run `git fetch origin && git rebase origin/upstream` (or `git pull --rebase`) to sync fresh source.',
          };
          driftBySite.set(match.siteKey, nextDrift);
          if (!prev || prev.newUrl !== targetUrl) {
            broadcastSse('site_drift_detected', { siteKey: match.siteKey, drift: nextDrift });
          }
        }
        sendJson(res, 200, {
          ok: true,
          hit: true,
          siteKey: match.siteKey,
          url: match.url,
          body: match.body,
          contentType: match.contentType,
          virtualPath: match.virtualPath,
          mode: match.mode,
          isPreview: match.isPreview,
          ...(match.hashFallback ? { hashFallback: true, matchedFromUrl: match.matchedFromUrl } : {}),
          relaxCsp: true,
        }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/telemetry' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const rec = recordTelemetryEvent(body);
        sendJson(res, 200, { ok: true, event: rec }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/logs' && req.method === 'GET') {
        const siteKey = String(u.searchParams.get('siteKey') || '').trim();
        const limit = Number(u.searchParams.get('limit') || 50);
        const since = String(u.searchParams.get('since') || '').trim();
        sendJson(res, 200, { ok: true, siteKey: siteKey || null, logs: getTelemetryLogs(siteKey, { limit, since }) }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/sourcemap' && req.method === 'GET') {
        const targetUrl = String(u.searchParams.get('url') || '').trim();
        const { sourcemapsByUrl } = loadAllActiveOverrides(ownerDir);
        const smFile = sourcemapsByUrl.get(targetUrl);
        if (!smFile || !fs.existsSync(smFile)) {
          sendJson(res, 404, { ok: false, error: 'sourcemap_not_found' }, { requestId, origin });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Request-Id': requestId,
        });
        res.end(fs.readFileSync(smFile));
        return;
      }

      if (u.pathname === '/v1/capture' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const rawUrl = String(body.url || '').trim();
        if (!rawUrl) {
          sendJson(res, 400, { ok: false, error: 'missing_url' }, { requestId, origin });
          return;
        }
        const parsed = parseSliverbackUrl(rawUrl, { storeDir: ownerDir });
        const privSnap = body.privilegedSnapshot || body.privilegedCapture || (body.html ? {
          url: parsed.targetUrl,
          html: body.html,
          scripts: body.scripts || [],
          styles: body.styles || [],
          inlineScripts: body.inlineScripts || [],
        } : null);

        // When `mergeDynamic: true` and the site already exists, retain previously captured scripts/styles
        // while adding any newly discovered lazy chunks from this route!
        let mergedPrivSnap = privSnap;
        if (body.mergeDynamic && privSnap) {
          const existingHist = loadSiteHistory(parsed.siteKey, ownerDir);
          if (existingHist?.latest_upstream) {
            const prevFiles = loadSnapshotFiles(parsed.siteKey, existingHist.latest_upstream, ownerDir);
            const prevAssetMap = existingHist.asset_map || {};
            const seenScriptUrls = new Set((privSnap.scripts || []).map((s) => s?.src || s?.url).filter(Boolean));
            const seenStyleUrls = new Set((privSnap.styles || []).map((s) => s?.url || s?.href).filter(Boolean));
            const extraScripts = [];
            const extraStyles = [];
            for (const [assetUrl, vp] of Object.entries(prevAssetMap)) {
              const code = prevFiles[vp];
              if (typeof code !== 'string') continue;
              if (/\.(?:m|c)?js$/i.test(vp) && !seenScriptUrls.has(assetUrl)) {
                extraScripts.push({ src: assetUrl, code });
                seenScriptUrls.add(assetUrl);
              } else if (/\.css$/i.test(vp) && !seenStyleUrls.has(assetUrl)) {
                extraStyles.push({ url: assetUrl, code });
                seenStyleUrls.add(assetUrl);
              }
            }
            mergedPrivSnap = {
              ...privSnap,
              scripts: [...(privSnap.scripts || []), ...extraScripts],
              styles: [...(privSnap.styles || []), ...extraStyles],
            };
          }
        }

        const includeHosts = Array.isArray(body.includeHosts)
          ? body.includeHosts.map((h) => String(h || '').trim()).filter(Boolean)
          : String(body.includeHosts || '').split(',').map((h) => h.trim()).filter(Boolean);
        const snap = await captureSiteSnapshot(parsed.targetUrl, {
          storeDir: ownerDir,
          useChrome: body.useChrome === true,
          privilegedSnapshot: mergedPrivSnap,
          manifestsByPath: body.manifestsByPath || {},
          includeHosts,
          includeSubdomains: body.includeSubdomains !== false,
        });
        driftBySite.delete(parsed.siteKey);
        const cloneUrl = `sliverback://${parsed.targetUrl.replace('://', '/')}`;
        let healResult = null;
        if (body.heal && activeSourceMedicUrl) {
          healResult = await healMountedSite(parsed.siteKey, {
            storeDir: ownerDir,
            baseUrl: body.sourcemedicUrl || activeSourceMedicUrl,
            apiKey: body.sourcemedicApiKey || activeSourceMedicApiKey,
            requestId,
          });
        }
        broadcastSse('site_captured', { siteKey: parsed.siteKey, url: parsed.targetUrl, rev: healResult?.rev || snap.rev });
        sendJson(res, 200, {
          ok: true,
          siteKey: parsed.siteKey,
          url: parsed.targetUrl,
          cloneUrl,
          rev: healResult?.rev || snap.rev,
          captureMethod: snap.captureMethod,
          files: Object.keys(snap.files || {}),
          ...(healResult ? { heal: healResult } : {}),
        }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/snapshot' && req.method === 'GET') {
        const siteKey = String(u.searchParams.get('siteKey') || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const hist = loadSiteHistory(siteKey, ownerDir);
        if (!hist) {
          sendJson(res, 404, { ok: false, error: 'site_not_found' }, { requestId, origin });
          return;
        }
        const rev = String(u.searchParams.get('rev') || hist.latest_upstream || '');
        const files = rev ? loadSnapshotFiles(siteKey, rev, ownerDir) : {};
        sendJson(res, 200, { ok: true, siteKey, rev, history: hist, files }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/site-source' && req.method === 'GET') {
        const siteKey = String(u.searchParams.get('siteKey') || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const hist = loadSiteHistory(siteKey, ownerDir);
        if (!hist || !hist.latest_upstream) {
          sendJson(res, 404, { ok: false, error: 'site_not_found' }, { requestId, origin });
          return;
        }
        const files = loadSnapshotFiles(siteKey, hist.latest_upstream, ownerDir);
        sendJson(res, 200, {
          ok: true,
          siteKey,
          url: hist.url,
          rev: hist.latest_upstream,
          files: Object.keys(files).filter((f) => !f.startsWith('.sliverback/')).sort(),
        }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/heal-site' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const siteKey = String(body.siteKey || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const smUrl = String(body.sourcemedicUrl || activeSourceMedicUrl || '').trim();
        const smKey = String(body.sourcemedicApiKey || activeSourceMedicApiKey || '').trim();
        if (body.async) {
          const jobId = `heal_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
          const ctrl = new AbortController();
          const job = {
            jobId,
            siteKey,
            status: 'running',
            completedFiles: 0,
            totalFiles: 0,
            healedFiles: [],
            startedAt: new Date().toISOString(),
            controller: ctrl,
          };
          healJobs.set(jobId, job);
          void healMountedSite(siteKey, {
            storeDir: ownerDir,
            baseUrl: smUrl,
            apiKey: smKey,
            mode: body.mode || 'auto',
            clusterMode: body.clusterMode || '',
            screenshotDataUrl: body.screenshotDataUrl || '',
            files: body.files || null,
            requestId,
            signal: ctrl.signal,
            onProgress: (p) => Object.assign(job, p),
          }).then((result) => {
            job.status = result.cancelled ? 'cancelled' : (result.ok ? 'completed' : 'failed');
            job.result = result;
            job.finishedAt = new Date().toISOString();
            if (result.ok) broadcastSse('site_healed', { siteKey, rev: result.rev, healedFiles: result.healedFiles });
          });
          sendJson(res, 202, { ok: true, jobId, siteKey, status: 'running' }, { requestId, origin });
          return;
        }

        const result = await healMountedSite(siteKey, {
          storeDir: ownerDir,
          baseUrl: smUrl,
          apiKey: smKey,
          mode: body.mode || 'auto',
          clusterMode: body.clusterMode || '',
          screenshotDataUrl: body.screenshotDataUrl || '',
          files: body.files || null,
          requestId,
        });
        if (result.ok) {
          broadcastSse('site_healed', { siteKey, rev: result.rev, healedFiles: result.healedFiles });
        }
        sendJson(res, result.status || (result.ok ? 200 : 500), result, { requestId, origin });
        return;
      }

      if (u.pathname.startsWith('/v1/heal-jobs/')) {
        const rest = u.pathname.slice('/v1/heal-jobs/'.length);
        const [jobId, action] = rest.split('/');
        const job = healJobs.get(jobId);
        if (!job) {
          sendJson(res, 404, { ok: false, error: 'heal_job_not_found' }, { requestId, origin });
          return;
        }
        if (action === 'cancel' && req.method === 'POST') {
          job.controller?.abort();
          job.status = 'cancelled';
          sendJson(res, 200, { ok: true, jobId, status: 'cancelled' }, { requestId, origin });
          return;
        }
        const { controller: _c, ...publicJob } = job;
        sendJson(res, 200, { ok: true, ...publicJob }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/toggle' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const siteKey = String(body.siteKey || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const hist = loadSiteHistory(siteKey, ownerDir);
        if (!hist) {
          sendJson(res, 404, { ok: false, error: 'site_not_found' }, { requestId, origin });
          return;
        }
        const nextEnabled = typeof body.enabled === 'boolean' ? body.enabled : hist.enabled === false;
        setSiteEnabled(siteKey, nextEnabled, { storeDir: ownerDir });
        broadcastSse('site_toggled', { siteKey, enabled: nextEnabled });
        sendJson(res, 200, { ok: true, siteKey, enabled: nextEnabled }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/notify-push' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const siteKey = String(body.siteKey || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const change = recordChange(ownerDir, siteKey, {
          kind: 'git_push',
          summary: String(body.commitMessage || body.message || 'Published Git revision'),
          baseRevision: body.prevPublicationId || body.prevRev || null,
          resultingRevision: body.publicationId || body.rev || null,
          requestId,
        });
        const pushStartedAt = new Date().toISOString();
        const ackPromise = waitForPublicationAck(siteKey, body.publicationId || '', 1500);
        broadcastSse('push_published', {
          siteKey,
          rev: body.rev || null,
          publicationId: body.publicationId || null,
          overrideCount: Number(body.overrideCount || 0),
          overrideUrls: body.overrideUrls || [],
          changedUrls: Array.isArray(body.changedUrls) ? body.changedUrls : (body.overrideUrls || []),
          cssOnly: Boolean(body.cssOnly),
          message: body.commitMessage || body.message || '',
        });
        const browserLoaded = await ackPromise;
        // Brief window to collect any immediate runtime/hydration errors on reload
        if (browserLoaded) await new Promise((r) => setTimeout(r, 120));
        const recentErrors = getTelemetryLogs(siteKey, { limit: 10, since: pushStartedAt })
          .filter((e) => e.level === 'error' || e.kind === 'hydration_mismatch');
        sendJson(res, 200, {
          ok: true,
          siteKey,
          acknowledged: browserLoaded,
          browser_loaded: browserLoaded,
          clients: sseClients.size,
          recentErrors,
          change,
        }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/sites/publication-loaded' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body?.siteKey) {
          resolvePublicationAck(String(body.siteKey), body.publicationId ? String(body.publicationId) : '');
        }
        broadcastSse('publication_loaded', body);
        sendJson(res, 200, { ok: true }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/sites/rollback-publication' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const siteKey = String(body.siteKey || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const resRb = rollbackPublication(siteKey, {
          storeDir: ownerDir,
          expectedPublicationId: body.expectedPublicationId,
        });
        if (!resRb.ok) {
          sendJson(res, 400, resRb, { requestId, origin });
          return;
        }
        broadcastSse('push_published', { siteKey, rollback: true, publicationId: resRb.publicationId || null });
        sendJson(res, 200, resRb, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/sites/purge' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const siteKey = String(body.siteKey || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const siteDir = getSiteDir(siteKey, ownerDir);
        ephemeralPreviews.delete(`${ownerDir}::${siteKey}`);
        driftBySite.delete(siteKey);
        telemetryBySite.delete(siteKey);
        if (fs.existsSync(siteDir)) fs.rmSync(siteDir, { recursive: true, force: true });
        broadcastSse('site_purged', { siteKey });
        sendJson(res, 200, { ok: true, siteKey, purged: true }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/sites/privacy' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const siteKey = String(body.siteKey || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const hist = loadSiteHistory(siteKey, ownerDir);
        if (!hist) {
          sendJson(res, 404, { ok: false, error: 'site_not_found' }, { requestId, origin });
          return;
        }
        hist.privacy = { allowModelPageData: Boolean(body.allowModelPageData) };
        writeJsonAtomic(path.join(getSiteDir(siteKey, ownerDir), 'history.json'), hist);
        sendJson(res, 200, { ok: true, siteKey, privacy: hist.privacy }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/changes' && req.method === 'GET') {
        const siteKey = String(u.searchParams.get('siteKey') || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const limit = Math.max(1, Math.min(200, Number(u.searchParams.get('limit') || 50)));
        const changes = listChanges(ownerDir, siteKey, { limit });
        sendJson(res, 200, { ok: true, siteKey, changes }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/changes/rollback' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const siteKey = String(body.siteKey || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const target = body.changeId ? findChangeById(ownerDir, siteKey, body.changeId) : null;
        if (body.idempotencyKey) {
          const existing = findChangeByIdempotencyKey(ownerDir, siteKey, body.idempotencyKey);
          if (existing) {
            sendJson(res, 200, { ok: true, idempotent: true, change: existing }, { requestId, origin });
            return;
          }
        }
        const rb = rollbackPublication(siteKey, { storeDir: ownerDir });
        if (!rb.ok) {
          sendJson(res, 400, rb, { requestId, origin });
          return;
        }
        const change = recordChange(ownerDir, siteKey, {
          kind: 'rollback',
          summary: target ? `Rolled back ${target.id}` : 'Rolled back latest publication',
          resultingRevision: rb.publicationId || null,
          requestId,
          idempotencyKey: body.idempotencyKey || '',
        });
        broadcastSse('push_published', { siteKey, rollback: true });
        sendJson(res, 200, { ok: true, ...rb, change }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/preview' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const siteKey = String(body.siteKey || '').trim();
        if (!isSiteKey(siteKey)) {
          sendJson(res, 400, { ok: false, error: 'invalid_site_key' }, { requestId, origin });
          return;
        }
        const hist = loadSiteHistory(siteKey, ownerDir);
        if (!hist) {
          sendJson(res, 404, { ok: false, error: 'site_not_found' }, { requestId, origin });
          return;
        }
        const assetMap = hist.asset_map || {};
        const pathToUrl = Object.create(null);
        for (const [assetUrl, vp] of Object.entries(assetMap)) {
          pathToUrl[String(vp).replace(/^\/+/, '')] = assetUrl;
        }
        const overrides = Object.create(null);
        for (const [rel, content] of Object.entries(body.files || {})) {
          if (typeof content !== 'string') continue;
          const clean = String(rel).replace(/^\/+/, '');
          const assetUrl = pathToUrl[clean] || (clean === 'index.html' ? hist.url : '');
          if (!assetUrl) continue;
          overrides[assetUrl] = {
            body: content,
            contentType: guessContentType(clean, assetUrl),
            virtualPath: clean,
          };
        }
        ephemeralPreviews.set(`${ownerDir}::${siteKey}`, { overrides, updatedAt: Date.now() });
        const previewUrls = Object.keys(overrides);
        const previewCssOnly = previewUrls.length > 0 && previewUrls.every((u) => {
          const o = overrides[u];
          return /^text\/css\b/i.test(o.contentType || '') || /\.css(?:$|[?#])/i.test(o.virtualPath || u);
        });
        broadcastSse('preview_updated', {
          siteKey,
          overrideUrls: previewUrls,
          changedUrls: previewUrls,
          cssOnly: previewCssOnly,
        });
        sendJson(res, 200, { ok: true, siteKey, overrideCount: Object.keys(overrides).length }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/preview' && req.method === 'DELETE') {
        const siteKey = String(u.searchParams.get('siteKey') || '').trim();
        if (siteKey) {
          ephemeralPreviews.delete(`${ownerDir}::${siteKey}`);
        } else {
          for (const k of [...ephemeralPreviews.keys()]) {
            if (k.startsWith(`${ownerDir}::`)) ephemeralPreviews.delete(k);
          }
        }
        broadcastSse('preview_cleared', { siteKey: siteKey || '*' });
        sendJson(res, 200, { ok: true, cleared: true }, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/agents/detected' && req.method === 'GET') {
        sendJson(res, 200, detectInstalledAgents(), { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/agents/handoff' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const out = await launchAgentHandoff({
          agent: body.agent || 'auto',
          workspaceDir: body.workspaceDir,
          siteKey: body.siteKey || '',
          url: body.url || '',
          cloneUrl: body.cloneUrl || '',
          task: body.task || '',
          daemonUrl: `http://${host}:${boundPort}`,
          dryRun: Boolean(body.dryRun),
          prepareOnly: Boolean(body.prepareOnly),
        });
        sendJson(res, out.ok ? 200 : 400, out, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/agent/screenshot' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await runHeadlessAgentSession(body);
        sendJson(res, result.ok ? 200 : 400, result, { requestId, origin });
        return;
      }

      if (u.pathname === '/v1/tools/doctor' && req.method === 'GET') {
        sendJson(res, 200, await runSliverbackDoctor(), { requestId, origin });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not_found', path: u.pathname }, { requestId, origin });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, {
        ok: false,
        error: err?.code || 'internal_error',
        detail: String(err?.message || err),
      }, { requestId, origin });
    }
  }

  return {
    get token() { return activeToken; },
    get tokenPath() { return tokenPath; },
    get storeDir() { return baseStoreDir; },
    get port() { return boundPort; },
    setSourceMedicConfig({ baseUrl, apiKey } = {}) {
      if (baseUrl !== undefined) activeSourceMedicUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
      if (apiKey !== undefined) activeSourceMedicApiKey = String(apiKey || '').trim();
    },
    listSites: (dir) => listSitesInStore(dir || baseStoreDir),
    loadAllActiveOverrides: (dir) => loadAllActiveOverrides(dir || baseStoreDir),
    findOverrideForUrl: (targetUrl, dir) => findOverrideForUrl(targetUrl, dir || baseStoreDir),
    broadcastSse,
    async start() {
      server = http.createServer((req, res) => { void handleRequest(req, res); });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : port;
          writeJsonAtomic(path.join(baseStoreDir, 'daemon.json'), {
            port: boundPort,
            host,
            pid: process.pid,
            startedAt: new Date().toISOString(),
          });
          resolve();
        });
      });
      if (typeof onStart === 'function') await onStart({ port: boundPort, host, token: activeToken, storeDir: baseStoreDir });
      return { port: boundPort, host, token: activeToken, tokenPath };
    },
    async stop() {
      for (const res of sseClients) {
        try { res.end(); } catch {}
      }
      sseClients.clear();
      if (typeof onStop === 'function') await onStop();
      if (server) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
        server = null;
      }
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const daemon = createSliverbackDaemon({
    requireToken: process.env.SLIVERBACK_INSECURE_NO_AUTH !== '1',
    strictCors: process.env.SLIVERBACK_INSECURE_NO_AUTH !== '1',
  });
  daemon.start().then((info) => {
    process.stdout.write(JSON.stringify({ ok: true, service: 'sliverback-daemon', ...info }) + '\n');
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => daemon.stop().then(() => process.exit(0)));
  }
}

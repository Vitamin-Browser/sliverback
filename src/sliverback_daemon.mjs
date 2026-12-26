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
 *   - Composable via `plugins` (namespaced routes, event aliases, lifecycle; see ./daemon_plugins.mjs).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  captureAdditionalRoute,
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
  withSiteHistoryLock,
  writeJsonAtomic,
} from './sliverback_store.mjs';
import {
  findChangeById,
  findChangeByIdempotencyKey,
  getLatestRevisionState,
  listChanges,
  recordChange,
} from './change_history.mjs';
import {
  DEFAULT_MAX_BODY_BYTES,
  buildEventAliases,
  compilePluginRoutes,
  createEventBus,
  createRouter,
  expandEventAliases,
  extractExpectedRevision,
  extractIdempotencyKey,
  makeHttpError,
  normalizePlugins,
  normalizeRoute,
  readJsonBody,
} from './daemon_plugins.mjs';
import { extractOriginsFromAssetMap, getHtmlAssets } from './html_assets.mjs';
import { healMountedSite, resolveSourceMedicConfig, skeletonMountedSite } from './sourcemedic_bridge.mjs';
import { isOnlySplitModule, pageDocumentPath, reverseMapEditedJs, spliceIntoProductionBundle } from './reverse_splice_engine.mjs';
import { detectInstalledAgents, runSliverbackDoctor } from './agent_handoff.mjs';
import { createTabBridge } from './tab_bridge.mjs';
import { createAgentSessions } from './agent_sessions.mjs';
import { createAgentRoutes } from './agent_routes.mjs';
import { installAgentHook } from './agent_launch.mjs';
import { createLensRegistry } from './lens_registry.mjs';
import { createSelfHealWatchdog } from './self_heal_watchdog.mjs';
import { runHeadlessAgentSession, validateSessionUrl } from './browser_driver.mjs';
import '../extensions/shared/sliverback_ext_core.js'; // side effect: sets globalThis.SliverbackExtCore

const ExtCore = globalThis.SliverbackExtCore;

const VALID_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SSE_HEARTBEAT_MS = Number(process.env.SLIVERBACK_SSE_HEARTBEAT_MS || 15_000);
const MAX_HEAL_JOBS = 50;

// HTML rewriting for overrides (bundler-hash URL stems, inline-script splicing, SRI and meta-CSP
// stripping) has one implementation, shared with the browser extensions and every Node delivery
// path: extensions/shared/sliverback_ext_core.js (a classic script publishing
// `globalThis.SliverbackExtCore`). The exports below keep their historical names.

/**
 * Normalize bundler content hashes out of JS/CSS asset URLs so overrides survive upstream
 * redeploys where only the filename hash changed (e.g. `app.3f9a1c2e.js` -> `app.9b8c7d6e.js`).
 */
export const normalizeBundlerHashUrl = ExtCore.normalizeBundlerHashUrl;

// The daemon defines inline ordinals with its HTML parser (`inlineSlotToOrdinal`), so it applies
// them with the same parser; the extensions' scanner (`findInlineScriptSlots`) numbers alike.
function parsedInlineScriptSlots(html) {
  return getHtmlAssets(html).scripts.filter((s) => s.src === undefined && s.code && s.code.trim());
}

/**
 * Splice edited inline `<script>` bodies into a FRESH live server HTML response, preserving every
 * original tag attribute (per-request CSP `nonce`, `id`, `type`) and leaving live SSR payloads
 * untouched. `inlinePatches[i].index` is the 0-based ordinal among inline JavaScript scripts with
 * a non-blank body; a matching `originalBody` wins over the ordinal.
 */
export function spliceInlineScriptsIntoLiveHtml(liveHtml, inlinePatches = []) {
  return ExtCore.spliceInlineScripts(liveHtml, inlinePatches, { findInlineScripts: parsedInlineScriptSlots });
}

/**
 * Translate an inline-script slot (index into `getHtmlAssets(html).scripts`, as stored in
 * `.sliverback/inline_scripts.json`) to the inline ordinal used on the wire.
 */
export function inlineSlotToOrdinal(baseHtml, slotIndex) {
  const scripts = getHtmlAssets(String(baseHtml || '')).scripts;
  const target = scripts[slotIndex];
  if (!target || target.src !== undefined || !target.code || !target.code.trim()) return null;
  let ordinal = 0;
  for (let i = 0; i < slotIndex; i++) {
    const sc = scripts[i];
    if (sc.src === undefined && sc.code && sc.code.trim()) ordinal++;
  }
  return { ordinal, originalBody: target.code };
}

/** Meta-CSP removal, inline-script splice, site-wide CSS/JS injection and SRI strip for `modifiedUrls` (see `rewriteHtmlForOverrides` in the core). */
export function rewriteHtmlSriForUrls(html, modifiedUrls = new Set(), { stripMetaCsp = true, inlinePatches = [], siteInjections = [] } = {}) {
  return ExtCore.rewriteHtmlForOverrides(html, modifiedUrls, { stripMetaCsp, inlinePatches, siteInjections, findInlineScripts: parsedInlineScriptSlots });
}

export const rewriteHtmlForOverrides = rewriteHtmlSriForUrls;

function resolveRequestId(req) {
  const incoming = String(req?.headers?.['x-request-id'] || req?.headers?.['x-sliverback-trace'] || '').trim();
  return VALID_REQUEST_ID_RE.test(incoming) ? incoming : crypto.randomUUID();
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

/**
 * DNS-rebinding guard: a browser tricked into resolving `evil.example` to 127.0.0.1 still
 * sends `Host: evil.example`. Only loopback names (and the bound host) are accepted.
 */
export function isAllowedHostHeader(hostHeader, boundHost = '127.0.0.1') {
  if (!hostHeader) return true; // HTTP/1.0 clients; still subject to token auth
  let name = String(hostHeader).trim().toLowerCase();
  if (name.startsWith('[')) name = name.slice(0, name.indexOf(']') + 1);
  else name = name.replace(/:\d+$/, '');
  const allowed = new Set(['127.0.0.1', 'localhost', '[::1]', String(boundHost || '').toLowerCase()]);
  if (String(boundHost).includes(':')) allowed.add(`[${String(boundHost).toLowerCase()}]`);
  return allowed.has(name);
}

let packageVersion = null;
function getPackageVersion() {
  if (packageVersion) return packageVersion;
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    packageVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '0.0.0';
  } catch {
    packageVersion = '0.0.0';
  }
  return packageVersion;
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

const ALLOW_HEADERS = 'Content-Type, Authorization, X-Sliverback-Token, X-Request-Id, X-Sliverback-Trace, X-Sliverback-Profile, X-Sliverback-Container, X-Vitamin-Profile, X-Vitamin-Container, If-Match, Idempotency-Key';
const EXPOSE_HEADERS = 'X-Request-Id, X-Sliverback-Preview';
const ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
const KB = 1024;
// Files new in a working tree are only previewed when they look like web assets.
const PREVIEW_NEW_FILE_RE = /\.(?:m?js|cjs|css|html?|json|svg|wasm|txt|xml)$/i;

function cloneUrlFor(targetUrl, siteKey = '') {
  return targetUrl
    ? `sliverback://${String(targetUrl).replace(/^https?:\/\//i, (m) => `${m.slice(0, -3).toLowerCase()}/`)}`
    : `sliverback://${siteKey}`;
}

/** Validate a workspace-relative preview path: no absolute paths, `..`, backslashes, NULs or `.git/`. */
export function validatePreviewRelPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.startsWith('/')) return null;
  if (rawPath.includes('\0') || rawPath.includes('\\') || /^[a-zA-Z]:/.test(rawPath)) return null;
  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
  }
  if (segments[0].toLowerCase() === '.git') return null;
  return segments.join('/');
}

/** Candidate workspace paths for a request URL that has no `asset_map` entry (files new in a preview). */
function previewPathCandidates(target, siteUrl) {
  const clean = target.pathname.replace(/^\/+/, '');
  if (!clean || target.href === siteUrl) return ['index.html', 'dist/index.html'];
  const out = [clean];
  if (clean.endsWith('/')) out.push(`${clean}index.html`);
  if (/\.css$/i.test(clean)) out.push(`styles/${clean}`, path.posix.basename(clean));
  if (/\.m?js$/i.test(clean)) out.push(`src/${clean}`, `src/${clean.replace(/\.min\.js$/i, '.js')}`, path.posix.basename(clean));
  return [...new Set(out)];
}

function manifestOverrideMap(manifest) {
  if (!manifest || typeof manifest !== 'object') return {};
  return (manifest.overrides && typeof manifest.overrides === 'object') ? manifest.overrides : manifest;
}

function readPublicationManifest(siteDir, hist) {
  const manifestPath = resolvePublicationPaths(siteDir, hist)?.manifest;
  try {
    if (manifestPath && fs.existsSync(manifestPath)) return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {}
  return null;
}

function injectWasmShim(html, shim) {
  return String(html).replace(/<head\b[^>]*>/i, (m) => `${m}\n<script data-sliverback-wasm-hotswap="1">${shim}</script>`);
}

/**
 * Create the daemon. Options (all optional):
 *   port, host, storeDir, token, requireToken=true, strictCors=true, allowAnyOrigin=false,
 *   sourcemedicUrl, sourcemedicApiKey, sourcemedicHeaders ({} or () => ({})), sourcemedicTimeoutMs.
 *   Heal sends page data only where the embedder configured: when sourcemedicUrl/sourcemedicApiKey
 *   are passed (even empty) the SOURCEMEDIC_* environment is not consulted, and requests can never
 *   pick the endpoint or key. Change it at runtime with daemon.setSourceMedicConfig().
 *   maxBodyBytes (default 256 MiB), instanceId (written to daemon.json as `instance`),
 *   captureDefaults ({ useChrome, exploreLazy }), overridePageScope ('prefer' | 'strict'),
 *   publicationAckTimeoutMs (default 1500), pageDataPolicy(ctx, { siteKey, url, purpose }),
 *   plugins ([...], see ./daemon_plugins.mjs), extraRoutes / onStart / onStop (legacy sugar).
 */
export function createSliverbackDaemon({
  port = Number(process.env.SLIVERBACK_PORT || 47821),
  host = '127.0.0.1',
  storeDir = null,
  token = null,
  requireToken = true,
  strictCors = true,
  allowAnyOrigin = false,
  sourcemedicUrl = undefined,
  sourcemedicApiKey = undefined,
  sourcemedicHeaders = null,
  sourcemedicTimeoutMs = undefined,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  instanceId = process.env.SLIVERBACK_INSTANCE_ID || '',
  captureDefaults = {},
  overridePageScope = 'prefer',
  publicationAckTimeoutMs = 1500,
  pageDataPolicy = null,
  productName = 'Sliverback',
  browserName = '',
  settingsHint = '',
  browserOrigin = 'sliverback:tab',
  onAutoHeal = null,
  onUndoRepair = null,
  plugins = [],
  extraRoutes = null,
  onStart = null,
  onStop = null,
} = {}) {
  const baseStoreDir = getSliverbackHome(storeDir);
  ensurePrivateDirectory(baseStoreDir);
  const bodyLimit = Number(maxBodyBytes) > 0 ? Number(maxBodyBytes) : DEFAULT_MAX_BODY_BYTES;

  const pluginList = normalizePlugins({ plugins, extraRoutes, onStart, onStop });
  const eventAliases = buildEventAliases(pluginList);
  const middlewares = pluginList.map((p) => p.middleware).filter(Boolean);
  const pageDataPolicies = [pageDataPolicy, ...pluginList.map((p) => p.pageDataPolicy)].filter((fn) => typeof fn === 'function');
  const bus = createEventBus();
  let pluginRouter = createRouter([]);

  const tokenPath = path.join(baseStoreDir, 'daemon.token');
  let activeToken = String(token || process.env.SLIVERBACK_AUTH_TOKEN || process.env.SLIVERBACK_DAEMON_TOKEN || '').trim();
  let tokenFileBacked = false;
  if (!activeToken && requireToken) {
    // Exclusive create: two daemons starting at once must agree on one token, so whoever loses
    // the race reads the winner's file instead of overwriting it.
    for (let attempt = 0; attempt < 3 && !activeToken; attempt++) {
      try {
        activeToken = fs.readFileSync(tokenPath, 'utf8').trim();
      } catch {}
      if (activeToken) break;
      const fresh = crypto.randomBytes(32).toString('hex');
      try {
        fs.writeFileSync(tokenPath, `${fresh}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        activeToken = fresh;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        // Another process created it between our read and write; read theirs on the next pass.
      }
    }
    if (!activeToken) throw new Error(`Could not read or create the daemon token at ${tokenPath}`);
    tokenFileBacked = true;
  }
  // Only report a token file when this daemon's token actually lives there.
  const exposedTokenPath = tokenFileBacked ? tokenPath : null;

  // The environment is the configuration only for daemons whose embedder passed none (the CLI).
  const smExplicit = sourcemedicUrl !== undefined || sourcemedicApiKey !== undefined;
  const smEnv = smExplicit ? { baseUrl: '', apiKey: '' } : resolveSourceMedicConfig();
  let activeSourceMedicUrl = String((smExplicit ? sourcemedicUrl : smEnv.baseUrl) || '').trim().replace(/\/+$/, '');
  let activeSourceMedicApiKey = String((smExplicit ? sourcemedicApiKey : smEnv.apiKey) || '').trim();
  let activeSourceMedicHeaders = sourcemedicHeaders;

  const sseClients = new Set();
  const ephemeralPreviews = new Map(); // `${ownerDir}::${siteKey}` -> { overrides, extraFiles, updatedAt }
  const healJobs = new Map(); // jobId -> job state
  const pendingPubAcks = new Map(); // siteKey -> Set<{ publicationId, done }>
  const publicationLoaded = new Map(); // `${ownerDir}::${siteKey}` -> { id, rev, at }
  const telemetryBySite = new Map(); // siteKey -> Array<logEntry> (bounded ring buffer, max 200)
  const lastPushAtBySite = new Map(); // siteKey -> ISO timestamp (scopes active errorCount per push)
  const driftBySite = new Map(); // siteKey -> { detected, oldUrl, newUrl, count, detectedAt, upstreamRev, hint }
  let boundPort = port;
  let server = null;
  let activeAgentSessions = 0;
  const MAX_AGENT_SESSIONS = 2;

  const siteKeyOf = (ownerDir, siteKey) => `${ownerDir}::${siteKey}`;
  const daemonUrl = () => `http://${host.includes(':') ? `[${host}]` : host}:${boundPort}`;
  const tabBridge = createTabBridge({ productName, browserName, settingsHint, browserOrigin });
  const agentSessions = createAgentSessions({ homeDir: baseStoreDir, productName });
  const lensRegistry = createLensRegistry({ homeDir: baseStoreDir, routePrefix: '/v1/lenses' });
  const selfHealWatchdog = createSelfHealWatchdog({ homeDir: baseStoreDir, routePrefix: '/v1/self-heal', onAutoHeal, onUndoRepair });
  const coreAgentRoutes = createAgentRoutes({ sessions: agentSessions, tabBridge, routePrefix: '/v1/agents', productName });

  // ---------------------------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------------------------

  /**
   * Broadcast an SSE event (plus every plugin alias). With `{ owner }` the payload is stamped with
   * the owner's `containerId` / `ownerProfile` so multi-container clients can filter.
   */
  function broadcast(event, data = {}, { owner = null } = {}) {
    const payload = { ...(data && typeof data === 'object' ? data : { value: data }) };
    if (owner) {
      if (payload.containerId === undefined) payload.containerId = owner.containerId;
      if (payload.ownerProfile === undefined) payload.ownerProfile = owner.profileId;
    }
    if (payload.timestamp === undefined) payload.timestamp = new Date().toISOString();
    for (const [name, frameData] of expandEventAliases(eventAliases, event, payload)) {
      const frame = `event: ${name}\ndata: ${JSON.stringify(frameData)}\n\n`;
      for (const res of sseClients) {
        try { res.write(frame); } catch { sseClients.delete(res); }
      }
    }
    bus.emit(event, payload, { owner });
  }
  const broadcastSse = (event, data = {}) => broadcast(event, data);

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
    broadcast('browser_log', record);
    return record;
  }

  function getTelemetryLogs(siteKey = '', { limit = 50, since = '' } = {}) {
    const all = siteKey
      ? (telemetryBySite.get(siteKey) || [])
      : [...telemetryBySite.values()].flat().sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const filtered = since ? all.filter((e) => e.timestamp >= since) : all;
    return filtered.slice(-Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  // ---------------------------------------------------------------------------------------------
  // Publication acknowledgements
  // ---------------------------------------------------------------------------------------------

  function waitForPublicationAck(siteKey, publicationId, timeoutMs = publicationAckTimeoutMs) {
    if (sseClients.size === 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const waiter = { publicationId: publicationId || '', done: null };
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = pendingPubAcks.get(siteKey);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) pendingPubAcks.delete(siteKey);
        }
        resolve(val);
      };
      waiter.done = done;
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      if (!pendingPubAcks.has(siteKey)) pendingPubAcks.set(siteKey, new Set());
      pendingPubAcks.get(siteKey).add(waiter);
    });
  }

  /** An ack without a publicationId resolves every waiter for the site (older clients). */
  function resolvePublicationAck(siteKey, publicationId) {
    const set = pendingPubAcks.get(siteKey);
    if (!set) return;
    for (const w of [...set]) {
      if (!publicationId || !w.publicationId || w.publicationId === publicationId) w.done(true);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Owners
  // ---------------------------------------------------------------------------------------------

  /** `{ profileId, containerId, storeDir, isDefault }` from `X-Sliverback-*` / `X-Vitamin-*` headers. */
  function resolveOwner(req, { create = false } = {}) {
    const rawProfile = String(req?.headers?.['x-sliverback-profile'] || req?.headers?.['x-vitamin-profile'] || '').trim();
    const rawContainer = String(req?.headers?.['x-sliverback-container'] || req?.headers?.['x-vitamin-container'] || '').trim();
    return ownerFromIds({ profileId: rawProfile, containerId: rawContainer, create });
  }

  function ownerFromIds({ profileId = '', containerId = '', create = false } = {}) {
    const ownerStore = resolveOwnerStoreDir(baseStoreDir, { profileId, containerId, create });
    return {
      profileId: profileId || 'default',
      containerId: containerId || 'firefox-default',
      storeDir: ownerStore,
      isDefault: ownerStore === baseStoreDir,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Sites
  // ---------------------------------------------------------------------------------------------

  /** The publication a browser should have loaded: `{ publicationId, rev }` (vitamin-compatible ids). */
  function currentPublication(hist, manifest) {
    if (!hist) return { publicationId: null, rev: null };
    const publicationId = manifest
      ? (hist.live_publication || 'legacy')
      : (hist.live_publication === 'upstream' ? 'upstream' : null);
    return { publicationId, rev: hist.latest_live_push || manifest?.rev || null };
  }

  function describeSite(siteKey, ownerDir, hist) {
    const siteDir = getSiteDir(siteKey, ownerDir);
    const manifest = readPublicationManifest(siteDir, hist);
    const ovMap = manifestOverrideMap(manifest);
    const entries = Object.entries(ovMap || {}).filter(([, e]) => e && typeof e === 'object');
    const overrideUrls = entries
      .filter(([, e]) => typeof e.body === 'string' && (e.changed !== false
        || (manifest?.wasm_hotswap && /\.html?$/i.test(String(e.virtual_path || e.virtualPath || '')))))
      .map(([u]) => u);
    const assetOrigins = extractOriginsFromAssetMap(hist.asset_map || {}, [hist.url || '', ...overrideUrls]);
    const siteLogs = telemetryBySite.get(siteKey) || [];
    const errSince = lastPushAtBySite.get(siteKey) || '';
    const errorCount = siteLogs.filter((e) =>
      (e.level === 'error' || e.kind === 'hydration_mismatch') && (!errSince || e.timestamp >= errSince)
    ).length;
    let drift = driftBySite.get(siteKey) || null;
    if (drift && drift.upstreamRev && hist.latest_upstream && drift.upstreamRev !== hist.latest_upstream) {
      // Out-of-process `git fetch` recaptured a newer upstream snapshot — auto-clear stale drift!
      driftBySite.delete(siteKey);
      drift = null;
    }
    const { publicationId, rev } = currentPublication(hist, manifest);
    const loaded = publicationLoaded.get(siteKeyOf(ownerDir, siteKey));
    let activeRevision = null;
    try { activeRevision = getLatestRevisionState(ownerDir, siteKey).activeRevision; } catch {}
    const cloneUrl = cloneUrlFor(hist.url || '', siteKey);
    return {
      siteKey,
      url: hist.url || '',
      origin: hist.origin || '',
      assetOrigins,
      enabled: hist.enabled !== false,
      speculative: Boolean(hist.speculative),
      latestUpstream: hist.latest_upstream || null,
      latestPush: hist.latest_live_push || null,
      activePublication: hist.live_publication || null,
      overrideCount: overrideUrls.length,
      overrideUrls,
      drift,
      errorCount,
      cloneUrl,
      privacy: hist.privacy || { allowModelPageData: false },
      // snake_case publication fields shared with browser clients
      latest_upstream: hist.latest_upstream || null,
      latest_live_push: rev,
      publication_id: publicationId,
      previous_live_revision: hist.previous_live_publication?.rev || null,
      browser_loaded_revision: publicationId && loaded?.id === publicationId && (loaded.rev || null) === (rev || null) ? rev : null,
      last_push_at: hist.last_push_at || manifest?.pushedAt || null,
      override_count: entries.length,
      changed_count: entries.filter(([, e]) => e.changed).length,
      rebundle_ok: manifest ? Boolean(manifest.rebundle_ok) : null,
      has_wasm_hotswap: Boolean(manifest?.wasm_hotswap),
      activeRevision,
      clone_url: cloneUrl,
    };
  }

  function listSitesInStore(ownerDir = baseStoreDir) {
    const sitesRoot = path.join(ownerDir, 'sites');
    if (!fs.existsSync(sitesRoot)) return [];
    const out = [];
    for (const ent of fs.readdirSync(sitesRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !isSiteKey(ent.name)) continue;
      const hist = loadSiteHistory(ent.name, ownerDir);
      if (!hist) continue;
      out.push(describeSite(ent.name, ownerDir, hist));
    }
    return out.sort((a, b) => a.siteKey.localeCompare(b.siteKey));
  }

  function getSite(siteKey, ownerDir = baseStoreDir) {
    if (!isSiteKey(siteKey)) return null;
    const hist = loadSiteHistory(siteKey, ownerDir);
    return hist ? describeSite(siteKey, ownerDir, hist) : null;
  }

  function siteKeyFromBody(body, ownerDir) {
    const explicit = String(body?.siteKey || '').trim();
    if (explicit) return explicit;
    const rawUrl = String(body?.url || '').trim();
    if (!rawUrl) return '';
    try {
      return parseSliverbackUrl(rawUrl, { storeDir: ownerDir }).siteKey;
    } catch (err) {
      throw makeHttpError(400, 'invalid_url', String(err?.message || err));
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Override index
  // ---------------------------------------------------------------------------------------------

  // `/v1/override` runs for every intercepted request, so the computed override index is
  // cached per owner store and invalidated by a cheap stat signature of each site's
  // history.json + active manifest (publications are immutable once activated).
  const overrideCache = new Map(); // ownerDir -> { signature, value }
  let previewVersion = 0;

  function storeSignature(ownerDir) {
    const parts = [String(previewVersion)];
    const sitesRoot = path.join(ownerDir, 'sites');
    let entries = [];
    try { entries = fs.readdirSync(sitesRoot, { withFileTypes: true }); } catch { return parts.join('|'); }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const histPath = path.join(sitesRoot, ent.name, 'history.json');
      const legacyManifest = path.join(sitesRoot, ent.name, 'live_override', 'overrides.json');
      for (const f of [histPath, legacyManifest]) {
        const st = fs.statSync(f, { throwIfNoEntry: false });
        parts.push(st ? `${ent.name}:${st.ino}:${st.mtimeMs}:${st.size}` : `${ent.name}:-`);
      }
    }
    return parts.join('|');
  }

  function loadAllActiveOverrides(ownerDir = baseStoreDir) {
    const signature = storeSignature(ownerDir);
    const cached = overrideCache.get(ownerDir);
    if (cached && cached.signature === signature) return cached.value;
    const value = computeAllActiveOverrides(ownerDir);
    overrideCache.set(ownerDir, { signature, value });
    return value;
  }

  /** Drop cached override indexes (one owner store, or all) so the next lookup re-reads disk. */
  function invalidateOverrides(ownerDir = null) {
    if (ownerDir) overrideCache.delete(ownerDir);
    else overrideCache.clear();
    previewVersion++;
  }

  function emptyIndex() {
    return {
      overridesByUrl: new Map(),
      modifiedOrigins: new Map(),
      inlinePatchesByOrigin: new Map(),
      siteInjectionsByOrigin: new Map(),
      previewFiles: [],
      capturedAssets: new Set(),
    };
  }

  function mergeIndexes(indexes) {
    const out = emptyIndex();
    for (const idx of indexes) {
      for (const [u, e] of idx.overridesByUrl) out.overridesByUrl.set(u, e);
      for (const [o, urls] of idx.modifiedOrigins) {
        if (!out.modifiedOrigins.has(o)) out.modifiedOrigins.set(o, new Set());
        for (const u of urls) out.modifiedOrigins.get(o).add(u);
      }
      for (const [o, patches] of idx.inlinePatchesByOrigin) {
        if (!out.inlinePatchesByOrigin.has(o)) out.inlinePatchesByOrigin.set(o, []);
        const list = out.inlinePatchesByOrigin.get(o);
        for (const p of patches) {
          const i = list.findIndex((x) => x.index === p.index && x.pageUrl === p.pageUrl);
          if (i >= 0) list[i] = p;
          else list.push(p);
        }
      }
      for (const [o, injections] of idx.siteInjectionsByOrigin || []) {
        if (!out.siteInjectionsByOrigin.has(o)) out.siteInjectionsByOrigin.set(o, []);
        const list = out.siteInjectionsByOrigin.get(o);
        for (const inj of injections) {
          const i = list.findIndex((x) => x.kind === inj.kind && x.skipIfAssetUrl === inj.skipIfAssetUrl && x.code === inj.code);
          if (i < 0) list.push(inj);
        }
      }
      out.previewFiles.push(...idx.previewFiles);
      for (const u of idx.capturedAssets) out.capturedAssets.add(u);
    }
    return out;
  }

  function computeSiteIndex(siteKey, ownerDir, hist) {
    const idx = emptyIndex();
    const siteDir = getSiteDir(siteKey, ownerDir);
    const pubPaths = resolvePublicationPaths(siteDir, hist);
    const siteOrigin = hist.origin || (() => { try { return new URL(hist.url).origin; } catch { return ''; } })();

    const addOriginUrl = (u, extraOrigin = '') => {
      for (const orig of [(() => { try { return new URL(u).origin; } catch { return ''; } })(), extraOrigin]) {
        if (!orig) continue;
        if (!idx.modifiedOrigins.has(orig)) idx.modifiedOrigins.set(orig, new Set());
        idx.modifiedOrigins.get(orig).add(u);
      }
    };
    const addInlinePatch = (originStr, index, body, originalBody) => {
      if (!originStr || !Number.isInteger(index) || typeof body !== 'string') return;
      if (!idx.inlinePatchesByOrigin.has(originStr)) idx.inlinePatchesByOrigin.set(originStr, []);
      const list = idx.inlinePatchesByOrigin.get(originStr);
      const patch = { index, body, ...(typeof originalBody === 'string' ? { originalBody } : {}), pageUrl: hist.url || '' };
      const existingIdx = list.findIndex((p) => p.index === index);
      if (existingIdx >= 0) list[existingIdx] = patch;
      else list.push(patch);
    };

    let capturedAssetMap = hist.asset_map || {};
    try {
      const manifest = readPublicationManifest(siteDir, hist);
      if (manifest) {
        const ovMap = manifestOverrideMap(manifest);
        const rev = manifest.rev || hist.latest_live_push || null;
        const wasmShim = typeof manifest.wasm_hotswap === 'string' && manifest.wasm_hotswap ? manifest.wasm_hotswap : null;
        const pubWs = pubPaths?.workspace;
        // Compare with the snapshot the publication was made from: after a later re-capture, the newest
        // upstream HTML differs from the published workspace without any user edit.
        let baseSnapFiles = hist.last_push_base_rev ? loadSnapshotFiles(siteKey, hist.last_push_base_rev, ownerDir) : {};
        if (typeof baseSnapFiles[pageDocumentPath(baseSnapFiles)] !== 'string' && hist.latest_upstream) {
          baseSnapFiles = loadSnapshotFiles(siteKey, hist.latest_upstream, ownerDir);
        }
        const doc = pageDocumentPath(baseSnapFiles);
        try { capturedAssetMap = JSON.parse(baseSnapFiles['.sliverback/asset_map.json']) || capturedAssetMap; } catch {}
        const inlineSlotsPath = pubWs ? path.join(pubWs, '.sliverback', 'inline_scripts.json') : '';
        let inlineSlots = null;
        try {
          if (inlineSlotsPath && fs.existsSync(inlineSlotsPath)) inlineSlots = JSON.parse(fs.readFileSync(inlineSlotsPath, 'utf8'));
        } catch {}

        // Detect edited inline script files vs direct index.html edit so SSR pages preserve live nonces & __NEXT_DATA__!
        let hasDirectHtmlEdit = false;
        const editedInlineIndices = [];
        if (pubWs && inlineSlots && typeof inlineSlots === 'object') {
          const wsHtmlPath = path.join(pubWs, doc);
          const wsHtml = fs.existsSync(wsHtmlPath) ? fs.readFileSync(wsHtmlPath, 'utf8') : null;
          hasDirectHtmlEdit = wsHtml !== null && typeof baseSnapFiles[doc] === 'string' && wsHtml !== baseSnapFiles[doc];
          if (!hasDirectHtmlEdit) {
            // The integrated HTML override holds the reverse-mapped (production-named)
            // inline bodies at the same slot positions as the captured document.
            const docEntry = ovMap?.[hist.url];
            const integratedScripts = typeof docEntry?.body === 'string' ? getHtmlAssets(docEntry.body).scripts : [];
            // A new module added to the page as its own tag has no slot in the live page: serve the document.
            if (integratedScripts.length > getHtmlAssets(baseSnapFiles[doc] || '').scripts.length) hasDirectHtmlEdit = true;
            for (const [relPath, slotMeta] of Object.entries(inlineSlots)) {
              const wsFile = path.join(pubWs, relPath);
              if (!fs.existsSync(wsFile)) continue;
              const wsBody = fs.readFileSync(wsFile, 'utf8');
              const slotIdx = Number.isInteger(slotMeta) ? slotMeta : slotMeta?.index;
              if (!Number.isInteger(slotIdx)) continue;
              const wire = inlineSlotToOrdinal(baseSnapFiles[doc], slotIdx);
              if (!wire) continue;
              const integrated = integratedScripts[slotIdx];
              // Also changed when the edit was made in a module recovered from this script.
              const viaModule = docEntry?.changed !== false && integrated?.src === undefined &&
                typeof integrated?.code === 'string' && integrated.code !== wire.originalBody;
              if (wsBody === baseSnapFiles[relPath] && !viaModule) continue;
              const body = integrated && integrated.src === undefined ? integrated.code : wsBody;
              editedInlineIndices.push({ index: wire.ordinal, body, originalBody: wire.originalBody });
            }
          }
        }

        for (const [assetUrl, entry] of Object.entries(ovMap || {})) {
          if (!entry || typeof entry.body !== 'string') continue;
          const virtualPath = entry.virtual_path || entry.virtualPath || '';
          const isHtml = /\.html?$/i.test(virtualPath);
          // Unedited HTML still needs the WASM hot-swap shim when the publication swapped a module.
          if (entry.changed === false && !(isHtml && wasmShim)) continue;
          // If this HTML override was synthesized ONLY from edited inline scripts, deliver it as a
          // nonce-preserving, SSR-hydration-safe live splice instead of freezing stale HTML!
          const isDocUrl = assetUrl === hist.url && virtualPath === doc;
          if (isDocUrl && !hasDirectHtmlEdit && editedInlineIndices.length > 0 && siteOrigin) {
            for (const patch of editedInlineIndices) addInlinePatch(siteOrigin, patch.index, patch.body, patch.originalBody);
            continue;
          }
          const injectShim = entry.changed === false && isHtml && wasmShim;
          idx.overridesByUrl.set(assetUrl, {
            siteKey,
            url: assetUrl,
            body: injectShim ? injectWasmShim(entry.body, wasmShim) : entry.body,
            contentType: /\.wasm$/i.test(virtualPath || assetUrl)
              ? 'application/wasm'
              : (entry.content_type || entry.contentType || guessContentType(virtualPath, assetUrl)),
            virtualPath,
            mode: entry.mode || 'override',
            isPreview: false,
            rev,
            ...(isHtml && wasmShim ? { wasmHotswap: wasmShim } : {}),
          });
          addOriginUrl(assetUrl, siteOrigin);
        }
        if (siteOrigin && Array.isArray(manifest.site_injections) && manifest.site_injections.length) {
          if (!idx.siteInjectionsByOrigin.has(siteOrigin)) idx.siteInjectionsByOrigin.set(siteOrigin, []);
          const list = idx.siteInjectionsByOrigin.get(siteOrigin);
          for (const inj of manifest.site_injections) {
            if (!inj || typeof inj.code !== 'string' || !inj.code) continue;
            list.push({
              kind: inj.kind === 'js' ? 'js' : 'css',
              code: inj.code,
              ...(inj.skipIfAssetUrl ? { skipIfAssetUrl: inj.skipIfAssetUrl } : {}),
            });
          }
        }
      }
    } catch {}

    for (const u of Object.keys(capturedAssetMap)) idx.capturedAssets.add(u.split(/[?#]/)[0]);

    // Overlay ephemeral working-tree preview (`sliverback watch`) on top of committed overrides
    const preview = ephemeralPreviews.get(siteKeyOf(ownerDir, siteKey));
    if (preview) {
      const rev = `preview:${preview.updatedAt}`;
      for (const [assetUrl, entry] of Object.entries(preview.overrides || {})) {
        idx.overridesByUrl.set(assetUrl, {
          siteKey,
          url: assetUrl,
          body: entry.body,
          contentType: entry.contentType || guessContentType(entry.virtualPath, assetUrl),
          virtualPath: entry.virtualPath || '',
          mode: 'ephemeral_preview',
          isPreview: true,
          rev,
        });
        addOriginUrl(assetUrl, siteOrigin);
      }
      if (preview.extraFiles && Object.keys(preview.extraFiles).length && siteOrigin) {
        idx.previewFiles.push({ siteKey, origin: siteOrigin, siteUrl: hist.url || '', files: preview.extraFiles, rev });
        // New standalone CSS files in a live preview also travel across sibling routes on the origin.
        const extraCss = Object.entries(preview.extraFiles)
          .filter(([rel, f]) => /\.css$/i.test(rel) && typeof f?.body === 'string' && f.body.trim())
          .sort(([a], [b]) => a.localeCompare(b));
        if (extraCss.length) {
          if (!idx.siteInjectionsByOrigin.has(siteOrigin)) idx.siteInjectionsByOrigin.set(siteOrigin, []);
          idx.siteInjectionsByOrigin.get(siteOrigin).push({
            kind: 'css',
            code: extraCss.map(([rel, f]) => `/* ${rel} */\n${f.body}`).join('\n\n'),
          });
        }
      }
    }
    return idx;
  }

  function collectSiteRoutes(hist) {
    const routes = new Set();
    const add = (raw) => {
      if (!raw) return;
      try { routes.add(new URL(raw).href); } catch {}
    };
    add(hist.url);
    if (Array.isArray(hist.routes)) {
      for (const r of hist.routes) add(r);
    }
    for (const [assetUrl, vp] of Object.entries(hist.asset_map || {})) {
      const s = String(vp || '');
      if (s === 'index.html' || s.startsWith('routes/') || /\.html?$/i.test(s)) add(assetUrl);
    }
    return routes;
  }

  function computeAllActiveOverrides(ownerDir = baseStoreDir) {
    const sourcemapsByUrl = new Map();
    const sites = new Map(); // siteKey -> { siteKey, url, origin, routes, index }
    const sitesRoot = path.join(ownerDir, 'sites');
    let dirents = [];
    try { dirents = fs.readdirSync(sitesRoot, { withFileTypes: true }); } catch {}
    for (const ent of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory() || !isSiteKey(ent.name)) continue;
      const hist = loadSiteHistory(ent.name, ownerDir);
      if (!hist || hist.enabled === false) continue;
      const siteOrigin = hist.origin || (() => { try { return new URL(hist.url).origin; } catch { return ''; } })();
      const idx = computeSiteIndex(ent.name, ownerDir, hist);
      const hasActiveOverrides = Boolean(
        idx.overridesByUrl.size ||
        idx.inlinePatchesByOrigin.size ||
        idx.siteInjectionsByOrigin.size ||
        idx.previewFiles.length
      );
      sites.set(ent.name, {
        siteKey: ent.name,
        url: hist.url || '',
        origin: siteOrigin,
        routes: collectSiteRoutes(hist),
        speculative: Boolean(hist.speculative),
        hasActiveOverrides,
        index: idx,
      });

      // Source maps from latest snapshot
      if (hist.latest_upstream && hist.asset_map) {
        const smDir = path.join(getSiteDir(ent.name, ownerDir), 'snapshots', hist.latest_upstream, '.sliverback', 'sourcemaps');
        if (fs.existsSync(smDir)) {
          for (const [assetUrl, vp] of Object.entries(hist.asset_map)) {
            const safe = String(vp || '').replace(/^\/+/, '').replace(/\.\./g, '_');
            const smFile = path.join(smDir, `${safe}.map`);
            if (fs.existsSync(smFile)) sourcemapsByUrl.set(assetUrl, smFile);
          }
        }
      }
    }
    const merged = mergeIndexes([...sites.values()].map((s) => s.index));
    return { ...merged, sourcemapsByUrl, sites };
  }

  function isSamePage(pageUrl, target) {
    try {
      const page = new URL(pageUrl);
      return page.origin === target.origin && page.pathname.replace(/\/+$/, '') === target.pathname.replace(/\/+$/, '');
    } catch { return false; }
  }

  function lookupInIndex(index, targetUrl) {
    const { overridesByUrl, modifiedOrigins, inlinePatchesByOrigin, siteInjectionsByOrigin, previewFiles, capturedAssets } = index;
    if (overridesByUrl.has(targetUrl)) return overridesByUrl.get(targetUrl);

    // Tier 2: Match ignoring query string / fragment (for cache-busted JS/CSS assets only —
    // never cross-match distinct HTML document routes like ?view=alpha vs ?view=beta).
    const noQuery = String(targetUrl || '').split('?')[0].split('#')[0];
    for (const [u, entry] of overridesByUrl.entries()) {
      const isHtmlDoc = /^(?:text\/html|application\/xhtml\+xml)\b/i.test(entry?.contentType || '') ||
        /\.html?$/i.test(entry?.virtualPath || '');
      if (isHtmlDoc) continue;
      if (u.split('?')[0].split('#')[0] === noQuery) return entry;
    }

    let target = null;
    try { target = new URL(targetUrl); } catch {}

    // Tier 3: files that are new in a working-tree preview (no asset_map entry yet)
    if (target) {
      for (const pf of previewFiles) {
        if (pf.origin !== target.origin) continue;
        for (const cand of previewPathCandidates(target, pf.siteUrl)) {
          const hit = pf.files[cand];
          if (!hit) continue;
          return {
            siteKey: pf.siteKey,
            url: target.href,
            body: hit.body,
            contentType: hit.contentType || guessContentType(cand, target.href),
            virtualPath: cand,
            mode: 'ephemeral_preview',
            isPreview: true,
            rev: pf.rev,
          };
        }
      }
    }

    // Tier 4: Content-hash-resilient stem match (survives upstream bundler hash rotations!)
    const targetHashStem = normalizeBundlerHashUrl(targetUrl);
    // ...but not onto another captured asset (`chunk-1a2b3c4d.js` / `chunk-9e8f7a6b.js` share a stem), nor
    // when several captured assets share the stem and the renamed file could be any of them.
    const sameStem = targetHashStem ? [...capturedAssets].filter((u) => normalizeBundlerHashUrl(u) === targetHashStem) : [];
    if (targetHashStem && sameStem.length <= 1 && !capturedAssets.has(noQuery)) {
      for (const [u, entry] of overridesByUrl.entries()) {
        if (normalizeBundlerHashUrl(u) === targetHashStem) {
          return { ...entry, hashFallback: true, matchedFromUrl: u };
        }
      }
    }

    // HTML document on a modified origin (needs SRI strip / nonce-safe inline splice / site-wide CSS & JS)
    if (target) {
      const mods = modifiedOrigins.get(target.origin);
      // On other pages of the origin only a script identical to the captured one is patched: the ordinal
      // fallback would replace whatever unrelated script sits at that position.
      const inlinePatches = (inlinePatchesByOrigin?.get(target.origin) || [])
        .filter((p) => typeof p.originalBody === 'string' || isSamePage(p.pageUrl, target))
        .map(({ pageUrl, ...p }) => (isSamePage(pageUrl, target) ? p : { ...p, exactOnly: true }));
      const siteInjections = siteInjectionsByOrigin?.get(target.origin) || [];
      if ((mods && mods.size) || inlinePatches.length || siteInjections.length) {
        return {
          passthroughHtmlSriStrip: true,
          modifiedUrls: mods ? [...mods] : [],
          ...(inlinePatches.length ? { inlinePatches, preserveNonces: true } : {}),
          ...(siteInjections.length ? { siteInjections } : {}),
        };
      }
    }
    return null;
  }

  function siteMatchesPage(site, normPage) {
    if (!site || !normPage) return false;
    return site.url === normPage || Boolean(site.routes?.has(normPage));
  }

  function routePrefixScore(siteUrl, targetPathname) {
    try {
      const base = new URL(siteUrl).pathname.replace(/\/+$/, '') || '/';
      if (base === '/') return 1;
      if (targetPathname === base || targetPathname.startsWith(base + '/')) return base.length + 1;
    } catch {}
    return 0;
  }

  /**
   * Resolve the override for `targetUrl`. `pageUrl` / `siteKey` scope the lookup to one site, so
   * several captured pages on one origin do not leak into each other.
   * `overridePageScope`:
   *   - `'prefer'` (default): exact captured page/route wins; unknown pages fall back to all sites.
   *   - `'origin'`: exact captured page/route stays isolated to its workspace; uncaptured sibling
   *     paths on the same origin inherit shared asset/CSS/JS/inline overrides from same-origin
   *     workspaces (never crossing origins or overriding other pages' HTML).
   *   - `'strict'`: exact captured page/route only; unknown pages match nothing.
   */
  function findOverrideForUrl(targetUrl, ownerDir = baseStoreDir, { pageUrl = '', siteKey = '' } = {}) {
    const all = loadAllActiveOverrides(ownerDir);
    const mode = overridePageScope === 'strict' ? 'strict' : (overridePageScope === 'origin' ? 'origin' : 'prefer');
    let normPage = '';
    let pageOrigin = '';
    let pagePath = '/';
    if (pageUrl) {
      try {
        const parsedPage = new URL(pageUrl);
        normPage = parsedPage.href;
        pageOrigin = parsedPage.origin;
        pagePath = parsedPage.pathname.replace(/\/+$/, '') || '/';
      } catch {
        return null;
      }
    }

    if (mode === 'origin' && normPage) {
      // Passive speculative captures with zero active overrides must never shadow active edits
      // from another workspace on the same origin.
      const owners = [...all.sites.values()].filter(
        (s) => siteMatchesPage(s, normPage) && (!s.speculative || s.hasActiveOverrides)
      );
      if (owners.length) {
        if (siteKey) {
          const owned = owners.find((s) => s.siteKey === siteKey);
          return owned ? lookupInIndex(owned.index, targetUrl) : null;
        }
        return lookupInIndex(owners.length === 1 ? owners[0].index : mergeIndexes(owners.map((s) => s.index)), targetUrl);
      }
      // Uncaptured sibling path: share overrides from enabled workspaces on the SAME origin only.
      const sameOrigin = [...all.sites.values()].filter((s) => s.origin === pageOrigin);
      if (!sameOrigin.length) return null;
      sameOrigin.sort((a, b) => {
        if (siteKey) {
          if (a.siteKey === siteKey && b.siteKey !== siteKey) return -1;
          if (b.siteKey === siteKey && a.siteKey !== siteKey) return 1;
        }
        const diff = routePrefixScore(b.url, pagePath) - routePrefixScore(a.url, pagePath);
        return diff || a.siteKey.localeCompare(b.siteKey);
      });
      const primaryHit = lookupInIndex(sameOrigin[0].index, targetUrl);
      if ((primaryHit && !primaryHit.passthroughHtmlSriStrip) || sameOrigin.length === 1) return primaryHit;
      // Highest-priority site wins on collisions in mergeIndexes (later entries overwrite earlier).
      return lookupInIndex(mergeIndexes([...sameOrigin].reverse().map((s) => s.index)), targetUrl);
    }

    const strict = mode === 'strict';
    if (siteKey) {
      const site = all.sites.get(siteKey);
      if (!site || (strict && normPage && !siteMatchesPage(site, normPage))) return null;
      return lookupInIndex(site.index, targetUrl);
    }
    if (normPage) {
      const exact = [...all.sites.values()].filter((s) => siteMatchesPage(s, normPage));
      if (exact.length) return lookupInIndex(exact.length === 1 ? exact[0].index : mergeIndexes(exact.map((s) => s.index)), targetUrl);
      if (strict) return null;
    }
    return lookupInIndex(all, targetUrl);
  }

  function getPreview(ownerDir, siteKey) {
    const p = ephemeralPreviews.get(siteKeyOf(ownerDir, siteKey));
    if (!p) return null;
    const paths = [...new Set([
      ...Object.values(p.overrides || {}).map((o) => o.virtualPath),
      ...Object.keys(p.extraFiles || {}),
    ])].sort();
    return { siteKey, paths, overrideUrls: Object.keys(p.overrides || {}), updatedAt: p.updatedAt };
  }

  // ---------------------------------------------------------------------------------------------
  // Publication notify (publish + wait for the browser ack)
  // ---------------------------------------------------------------------------------------------

  /**
   * Broadcast `push_published` for the site's CURRENT live publication and wait (up to
   * `publicationAckTimeoutMs`) for a browser to POST `/v1/sites/publication-loaded`.
   */
  async function notifyPublication(siteKey, ownerDir = baseStoreDir, data = {}, { owner = null, timeoutMs = publicationAckTimeoutMs } = {}) {
    const hist = loadSiteHistory(siteKey, ownerDir);
    const manifest = hist ? readPublicationManifest(getSiteDir(siteKey, ownerDir), hist) : null;
    const { publicationId, rev } = currentPublication(hist, manifest);
    const pushStartedAt = new Date().toISOString();
    lastPushAtBySite.set(siteKey, pushStartedAt);
    ephemeralPreviews.delete(siteKeyOf(ownerDir, siteKey));
    publicationLoaded.delete(siteKeyOf(ownerDir, siteKey));
    invalidateOverrides(ownerDir);
    const clients = sseClients.size;
    const ackPromise = waitForPublicationAck(siteKey, publicationId || '', timeoutMs);
    broadcast('push_published', { ...data, siteKey, rev, publicationId }, { owner });
    const browserLoaded = await ackPromise;
    return {
      siteKey,
      publicationId,
      rev,
      browser_loaded: browserLoaded,
      acknowledged: browserLoaded,
      clients,
      broadcasted_to: clients,
      pushStartedAt,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Concurrency (Idempotency-Key / If-Match / expectedRevision)
  // ---------------------------------------------------------------------------------------------

  function checkConcurrency({ ownerDir = baseStoreDir, siteKey, req, body, requestId = '' }) {
    const idempotencyKey = extractIdempotencyKey(req, body);
    const expectedRevision = extractExpectedRevision(req, body);
    if (!isSiteKey(siteKey)) return { ok: true, idempotencyKey, expectedRevision, baseRevision: null };
    if (idempotencyKey) {
      const existing = findChangeByIdempotencyKey(ownerDir, siteKey, idempotencyKey);
      if (existing) return { ok: false, replay: existing, idempotencyKey, expectedRevision };
    }
    const { activeRevision } = getLatestRevisionState(ownerDir, siteKey);
    if (expectedRevision && activeRevision !== expectedRevision) {
      return {
        ok: false,
        conflict: { ok: false, error: 'revision_conflict', activeRevision, expectedRevision, requestId },
        idempotencyKey,
        expectedRevision,
      };
    }
    return { ok: true, idempotencyKey, expectedRevision, baseRevision: activeRevision, activeRevision };
  }

  // ---------------------------------------------------------------------------------------------
  // Page-data policy + SourceMedic
  // ---------------------------------------------------------------------------------------------

  /** Consult every `pageDataPolicy` before page data leaves the machine. No policy = allowed. */
  async function checkPageDataPolicy(ctx, info) {
    for (const policy of pageDataPolicies) {
      const verdict = await policy(ctx, info);
      if (verdict && verdict.allowed === false) return { allowed: false, reason: String(verdict.reason || 'page_data_not_allowed') };
    }
    return { allowed: true, reason: '' };
  }

  // Heal endpoint, key and headers come only from the embedder's configuration, never from the
  // request: a request must not be able to send page data somewhere else.
  function sourcemedicOptions() {
    const baseUrl = activeSourceMedicUrl;
    const apiKey = activeSourceMedicApiKey;
    const extra = typeof activeSourceMedicHeaders === 'function' ? activeSourceMedicHeaders() : activeSourceMedicHeaders;
    const headers = extra && typeof extra === 'object' && Object.keys(extra).length ? extra : null;
    // Extra headers ride on a fetch wrapper (only with an endpoint, so "not configured" stays intact).
    const fetchWithHeaders = baseUrl && headers
      ? (url, init = {}) => fetch(url, { ...init, headers: { ...headers, ...(init.headers || {}) } })
      : undefined;
    return {
      baseUrl,
      apiKey,
      useEnv: false,
      ...(Number(sourcemedicTimeoutMs) > 0 ? { timeoutMs: Number(sourcemedicTimeoutMs) } : {}),
      ...(fetchWithHeaders ? { fetch: fetchWithHeaders } : {}),
    };
  }

  // ---------------------------------------------------------------------------------------------
  // HTTP helpers
  // ---------------------------------------------------------------------------------------------

  function corsHeaders(origin) {
    if (origin && isTrustedOrigin(origin)) {
      return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Expose-Headers': EXPOSE_HEADERS };
    }
    if (!strictCors && allowAnyOrigin) {
      return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': EXPOSE_HEADERS };
    }
    return origin ? { Vary: 'Origin' } : {};
  }

  function sendJson(res, statusCode, payload, { requestId = '', origin = '', headers = {} } = {}) {
    if (res.headersSent || res.writableEnded) {
      try { res.end(); } catch {}
      return;
    }
    const body = payload && typeof payload === 'object' && !Array.isArray(payload) && payload.requestId === undefined && requestId
      ? { ...payload, requestId }
      : payload;
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(requestId ? { 'X-Request-Id': requestId } : {}),
      ...corsHeaders(origin),
      ...headers,
    });
    res.end(JSON.stringify(body));
  }

  function sendRaw(res, statusCode, body, { requestId = '', origin = '', headers = {} } = {}) {
    if (res.headersSent || res.writableEnded) {
      try { res.end(); } catch {}
      return;
    }
    res.writeHead(statusCode, {
      'Cache-Control': 'no-store',
      ...(requestId ? { 'X-Request-Id': requestId } : {}),
      ...corsHeaders(origin),
      ...headers,
    });
    res.end(body);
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

  function requireSiteKey(siteKey) {
    if (!isSiteKey(siteKey)) throw makeHttpError(400, 'invalid_site_key');
    return siteKey;
  }

  function requireHistory(siteKey, ownerDir, code = 'site_not_found') {
    const hist = loadSiteHistory(siteKey, ownerDir);
    if (!hist) throw makeHttpError(404, code);
    return hist;
  }

  // ---------------------------------------------------------------------------------------------
  // Core route handlers. Each receives the per-request ctx (see createCtx).
  // ---------------------------------------------------------------------------------------------

  async function hStatus(ctx) {
    const base = {
      ok: true,
      service: 'sliverback-daemon',
      version: getPackageVersion(),
      port: boundPort,
      authRequired: Boolean(requireToken),
      auth_required: Boolean(requireToken),
      ...(instanceId ? { instance: instanceId } : {}),
    };
    if (!ctx.authenticated) {
      // Liveness only: which sites are mounted is private to token holders.
      return ctx.json(200, { ...base, authenticated: false });
    }
    const sites = listSitesInStore(ctx.ownerDir);
    return ctx.json(200, {
      ...base,
      authenticated: true,
      storeDir: ctx.ownerDir,
      ownerProfile: ctx.owner.profileId,
      containerId: ctx.owner.containerId,
      sourcemedic: {
        configured: Boolean(activeSourceMedicUrl),
        baseUrl: activeSourceMedicUrl || null,
      },
      sseClients: sseClients.size,
      sites_count: sites.length,
      sites,
    });
  }

  async function hEvents(ctx) {
    const { req, res } = ctx;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Request-Id': ctx.requestId,
      ...corsHeaders(ctx.origin),
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, port: boundPort, requestId: ctx.requestId })}\n\n`);
    sseClients.add(res);
    // Comment heartbeat: lets clients (incl. MV3 service workers) detect dead streams.
    const heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch {}
    }, SSE_HEARTBEAT_MS);
    heartbeat.unref?.();
    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  }

  function manifestEntry(site, ownerDir) {
    const preview = getPreview(ownerDir, site.siteKey);
    const active = loadAllActiveOverrides(ownerDir).sites.get(site.siteKey);
    const idx = active?.index;
    return {
      siteKey: site.siteKey,
      url: site.url,
      origin: site.origin,
      routes: active ? [...active.routes] : [site.url].filter(Boolean),
      assetOrigins: site.assetOrigins || [],
      enabled: site.enabled,
      speculative: Boolean(site.speculative),
      activeRevision: site.activeRevision,
      publication_id: site.publication_id,
      latest_live_push: site.latest_live_push,
      overrideUrls: site.overrideUrls,
      hasInlinePatches: Boolean(idx && idx.inlinePatchesByOrigin.size > 0),
      hasSiteInjections: Boolean(idx && idx.siteInjectionsByOrigin.size > 0),
      drift: site.drift || null,
      errorCount: site.errorCount || 0,
      hasPreview: Boolean(preview),
      previewPaths: preview?.paths || [],
    };
  }

  async function hOverrideManifest(ctx) {
    const filter = String(ctx.url.searchParams.get('siteKey') || '').trim();
    if (filter) {
      requireSiteKey(filter);
      const site = getSite(filter, ctx.ownerDir);
      if (!site) throw makeHttpError(404, 'site_not_found');
      const entry = manifestEntry(site, ctx.ownerDir);
      return ctx.json(200, { ok: true, ...entry, manifests: { [filter]: entry }, sites: [entry] });
    }
    const entries = listSitesInStore(ctx.ownerDir).map((s) => manifestEntry(s, ctx.ownerDir));
    const manifests = Object.fromEntries(entries.map((e) => [e.siteKey, e]));
    return ctx.json(200, { ok: true, sites: entries, manifests });
  }

  async function hOverride(ctx) {
    const q = ctx.url.searchParams;
    const targetUrl = String(q.get('url') || '').trim();
    if (!targetUrl) throw makeHttpError(400, 'missing_url');
    const siteKey = String(q.get('siteKey') || '').trim();
    if (siteKey) requireSiteKey(siteKey);
    const pageUrl = String(q.get('pageUrl') || '').trim();
    const match = findOverrideForUrl(targetUrl, ctx.ownerDir, { pageUrl, siteKey });
    if (!match) {
      return ctx.json(404, { ok: false, hit: false, matched: false, error: 'no_override' });
    }
    if (match.passthroughHtmlSriStrip) {
      return ctx.json(200, {
        ok: true,
        hit: false,
        matched: false,
        stripSriUrls: match.modifiedUrls,
        ...(match.inlinePatches?.length ? { inlinePatches: match.inlinePatches, preserveNonces: true } : {}),
        ...(match.siteInjections?.length ? { siteInjections: match.siteInjections } : {}),
        relaxCsp: true,
      });
    }
    if (match.hashFallback && match.siteKey) {
      const prev = driftBySite.get(match.siteKey);
      const curHist = loadSiteHistory(match.siteKey, ctx.ownerDir);
      const nextDrift = {
        detected: true,
        oldUrl: match.matchedFromUrl || match.url,
        newUrl: targetUrl,
        count: (prev?.count || 0) + 1,
        upstreamRev: curHist?.latest_upstream || prev?.upstreamRev || null,
        detectedAt: prev?.detectedAt || new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        hint: 'Upstream redeployed with new asset hashes. Run `sliverback pull` (git fetch origin && git rebase origin/upstream) in your workspace to sync fresh source.',
      };
      driftBySite.set(match.siteKey, nextDrift);
      if (!prev || prev.newUrl !== targetUrl) {
        broadcast('site_drift_detected', { siteKey: match.siteKey, drift: nextDrift }, { owner: ctx.owner });
      }
    }
    return ctx.json(200, {
      ok: true,
      hit: true,
      matched: true,
      siteKey: match.siteKey,
      url: match.url,
      rev: match.rev || null,
      body: match.body,
      contentType: match.contentType,
      virtualPath: match.virtualPath,
      mode: match.mode,
      isPreview: Boolean(match.isPreview),
      preview: Boolean(match.isPreview),
      ...(match.hashFallback ? { hashFallback: true, matchedFromUrl: match.matchedFromUrl } : {}),
      ...(match.wasmHotswap ? { wasm_hotswap: match.wasmHotswap, wasmHotswap: match.wasmHotswap } : {}),
      stripSri: true,
      relaxCsp: true,
    }, match.isPreview ? { 'X-Sliverback-Preview': '1' } : {});
  }

  async function hTelemetry(ctx) {
    const body = await ctx.readJsonBody();
    return ctx.json(200, { ok: true, event: recordTelemetryEvent(body) });
  }

  async function hLogs(ctx) {
    const q = ctx.url.searchParams;
    const siteKey = String(q.get('siteKey') || '').trim();
    const limit = Number(q.get('limit') || 50);
    const since = String(q.get('since') || '').trim();
    return ctx.json(200, { ok: true, siteKey: siteKey || null, logs: getTelemetryLogs(siteKey, { limit, since }) });
  }

  /**
   * Source map lookup by `siteKey` + `file|path` (map from file to the shipped asset) or by live
   * asset `url` (prefers `<file>.shipped.map`), at `rev` or the latest upstream revision, with a
   * fallback to legacy site-level maps.
   */
  function lookupSourceMap({ siteKey = '', file = '', url = '', rev = '', ownerDir = baseStoreDir } = {}) {
    let targetSiteKey = String(siteKey || '').trim();
    let targetFile = String(file || '').trim();
    const targetUrl = String(url || '').trim();
    const requestedRev = String(rev || '').trim();
    if (requestedRev && !/^[A-Za-z0-9_-]+$/.test(requestedRev)) return null;
    if (targetUrl && (!targetSiteKey || !targetFile)) {
      let parsedUrl = null;
      try { parsedUrl = new URL(targetUrl); } catch {}
      const sitesRoot = path.join(ownerDir, 'sites');
      let dirents = [];
      try { dirents = fs.readdirSync(sitesRoot, { withFileTypes: true }); } catch {}
      for (const ent of dirents) {
        if (!ent.isDirectory() || !isSiteKey(ent.name)) continue;
        if (targetSiteKey && ent.name !== targetSiteKey) continue;
        const hist = loadSiteHistory(ent.name, ownerDir);
        let aMap = hist?.asset_map || {};
        if (requestedRev) {
          try {
            aMap = JSON.parse(fs.readFileSync(path.join(getSiteDir(ent.name, ownerDir), 'snapshots', requestedRev, '.sliverback', 'asset_map.json'), 'utf8'));
          } catch { continue; }
        }
        let matchedVp = aMap[targetUrl];
        if (!matchedVp && parsedUrl) {
          for (const [k, v] of Object.entries(aMap)) {
            try {
              const ku = new URL(k);
              if (ku.origin === parsedUrl.origin && ku.pathname === parsedUrl.pathname) { matchedVp = v; break; }
            } catch {}
          }
        }
        if (matchedVp) {
          targetSiteKey = ent.name;
          targetFile = matchedVp;
          break;
        }
      }
    }
    if (!isSiteKey(targetSiteKey) || !targetFile) return null;
    const siteDir = path.resolve(getSiteDir(targetSiteKey, ownerDir));
    if (!fs.existsSync(siteDir)) return null;
    const cleanFile = targetFile.replace(/^\/+/, '').replace(/\.map$/i, '');
    if (!cleanFile || cleanFile.split('/').includes('..')) return null;
    const hist = loadSiteHistory(targetSiteKey, ownerDir);
    const activeRev = requestedRev || hist?.latest_upstream || '';
    if (!activeRev || !/^[A-Za-z0-9_-]+$/.test(activeRev)) return null;
    const relatives = targetUrl ? [`${cleanFile}.shipped.map`, `${cleanFile}.map`] : [`${cleanFile}.map`];
    const candidates = relatives.map((rel) => path.resolve(siteDir, 'snapshots', activeRev, '.sliverback', 'sourcemaps', rel));
    // Older stores may have only a site-level map. It can describe only the current revision.
    if (!requestedRev) candidates.push(...relatives.map((rel) => path.resolve(siteDir, 'sourcemaps', rel)));
    for (const cand of candidates) {
      if (!cand.startsWith(siteDir + path.sep)) continue;
      try {
        if (!fs.statSync(cand).isFile()) continue;
        const raw = fs.readFileSync(cand, 'utf8');
        JSON.parse(raw);
        return { siteKey: targetSiteKey, file: cleanFile, rev: activeRev, raw };
      } catch {}
    }
    return null;
  }

  async function hSourcemap(ctx) {
    const q = ctx.url.searchParams;
    const targetUrl = String(q.get('url') || '').trim();
    const hit = lookupSourceMap({
      siteKey: q.get('siteKey') || '',
      file: q.get('file') || q.get('path') || '',
      url: targetUrl,
      rev: q.get('rev') || '',
      ownerDir: ctx.ownerDir,
    });
    let raw = hit?.raw;
    if (!raw && targetUrl) {
      const smFile = loadAllActiveOverrides(ctx.ownerDir).sourcemapsByUrl.get(targetUrl);
      if (smFile && fs.existsSync(smFile)) raw = fs.readFileSync(smFile);
    }
    if (!raw) throw makeHttpError(404, 'sourcemap_not_found');
    return ctx.send(200, raw, { 'Content-Type': 'application/json; charset=utf-8' });
  }

  async function hCapture(ctx) {
    const body = await ctx.readJsonBody();
    const rawUrl = String(body.url || '').trim();
    if (!rawUrl) throw makeHttpError(400, 'missing_url');
    const ownerDir = ctx.ownerDir;
    let parsed;
    try {
      parsed = parseSliverbackUrl(rawUrl, { storeDir: ownerDir });
    } catch (err) {
      throw makeHttpError(400, 'invalid_url', String(err?.message || err));
    }
    const privSnap = body.privilegedSnapshot || body.privilegedCapture || body.privileged_snapshot || body.captured_payload || (body.html ? {
      url: parsed.targetUrl,
      html: body.html,
      scripts: body.scripts || [],
      styles: body.styles || [],
      inlineScripts: body.inlineScripts || [],
    } : null);
    const firstDefined = (...vals) => vals.find((v) => v !== undefined && v !== null);
    const useChrome = process.env.SLIVERBACK_NO_CHROME === '1'
      ? false
      : Boolean(firstDefined(body.useChrome, body.use_chrome, captureDefaults.useChrome, false));
    const exploreLazy = Boolean(firstDefined(body.exploreLazy, body.explore_lazy, captureDefaults.exploreLazy, false));

    // When `mergeDynamic: true` and the site already exists, retain previously captured scripts/styles
    // while adding any newly discovered lazy chunks from this route!
    let mergedPrivSnap = privSnap;
    let prevSymbols = {};
    const carriedManifests = {};
    const readRawAsset = (hist, assetUrl) => {
      const name = hist.raw_asset_paths?.[assetUrl];
      try { return name ? fs.readFileSync(path.join(getSiteDir(parsed.siteKey, ownerDir), 'raw_assets', name), 'utf8') : null; } catch { return null; }
    };
    if ((body.mergeDynamic || body.merge_dynamic) && privSnap) {
      const existingHist = loadSiteHistory(parsed.siteKey, ownerDir);
      if (existingHist?.latest_upstream) {
        const prevFiles = loadSnapshotFiles(parsed.siteKey, existingHist.latest_upstream, ownerDir);
        const prevAssetMap = existingHist.asset_map || {};
        try { prevSymbols = JSON.parse(prevFiles['.sliverback/symbol_table.json']).files || {}; } catch {}
        const seenScriptUrls = new Set((privSnap.scripts || []).map((s) => s?.src || s?.url).filter(Boolean));
        const seenStyleUrls = new Set((privSnap.styles || []).map((s) => s?.url || s?.href).filter(Boolean));
        const extraScripts = [];
        const extraStyles = [];
        for (const [assetUrl, vp] of Object.entries(prevAssetMap)) {
          const code = prevFiles[vp];
          if (typeof code !== 'string') continue;
          if (/\.(?:m|c)?js$/i.test(vp) && !seenScriptUrls.has(assetUrl)) {
            // Capture from the shipped bytes (the workspace file is normalized / healed), keeping its names.
            const raw = readRawAsset(existingHist, assetUrl);
            extraScripts.push({ src: assetUrl, code: raw ?? code });
            const known = prevSymbols[vp]?.forward;
            if (raw !== null && known) {
              carriedManifests[vp] = { ...known, provenance: prevSymbols[vp].provenance, formal_score: prevSymbols[vp].formal_score };
            }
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

    // A page captured from a patched browser reports the override bodies it ran. Those are the user's own
    // edits, not a new upstream: put the shipped bytes back.
    const patchedHist = mergedPrivSnap ? loadSiteHistory(parsed.siteKey, ownerDir) : null;
    if (patchedHist) {
      const active = loadAllActiveOverrides(ownerDir).sites.get(parsed.siteKey)?.index.overridesByUrl;
      const unpatch = (list) => (list || []).map((asset) => {
        const assetUrl = asset?.src || asset?.url || asset?.href;
        const ov = assetUrl && typeof asset.code === 'string' ? active?.get(assetUrl) : null;
        const raw = ov && ov.body === asset.code ? readRawAsset(patchedHist, assetUrl) : null;
        return raw === null ? asset : { ...asset, code: raw };
      });
      mergedPrivSnap = { ...mergedPrivSnap, scripts: unpatch(mergedPrivSnap.scripts), styles: unpatch(mergedPrivSnap.styles) };
    }

    const rawHosts = firstDefined(body.includeHosts, body.include_hosts);
    const includeHosts = Array.isArray(rawHosts)
      ? rawHosts.map((h) => String(h || '').trim()).filter(Boolean)
      : String(rawHosts || '').split(',').map((h) => h.trim()).filter(Boolean);
    let snap;
    try {
      snap = await captureSiteSnapshot(parsed.targetUrl, {
        storeDir: ownerDir,
        useChrome,
        exploreLazy,
        privilegedSnapshot: mergedPrivSnap,
        manifestsByPath: { ...carriedManifests, ...(body.manifestsByPath || {}) },
        includeHosts,
        includeSubdomains: firstDefined(body.includeSubdomains, body.include_subdomains) !== false,
        layout: body.layout || mergedPrivSnap?.layout || 'auto',
        speculative: Boolean(body.speculative),
      });
    } catch (error) {
      const detail = String(error?.message || error);
      const blocked = /HTTP (?:401|403|429|503)\b/.test(detail);
      return ctx.json(502, {
        ok: false,
        error: 'capture_failed',
        url: parsed.targetUrl,
        detail,
        hint: blocked
          ? 'The site refused an automated fetch (login wall or bot protection). Open it in Chrome and run: sliverback clone --from-browser'
          : (useChrome ? 'Check the URL is reachable from this machine.' : 'Check the URL is reachable, or retry with --chrome to render it in a headless browser.'),
      });
    }
    const warnings = [];
    for (const w of snap.liveMeta?.capture_warnings || []) {
      warnings.push(w.kind === 'not_normalized' ? `${w.path}: ${w.reason}` : `could not capture ${w.url}: ${w.reason}`);
    }
    driftBySite.delete(parsed.siteKey);
    const cloneUrl = `sliverback://${parsed.targetUrl.replace('://', '/')}`;
    let healResult = null;
    if (body.heal) {
      const sm = sourcemedicOptions();
      const policy = await checkPageDataPolicy(ctx, { siteKey: parsed.siteKey, url: parsed.targetUrl, purpose: 'heal' });
      if (!policy.allowed) {
        warnings.push(`--heal skipped: page data may not leave this machine (${policy.reason}).`);
      } else if (sm.baseUrl) {
        healResult = await healMountedSite(parsed.siteKey, { storeDir: ownerDir, ...sm, requestId: ctx.requestId });
      } else {
        warnings.push('--heal ignored: SourceMedic is not configured (set SOURCEMEDIC_URL or pass --sourcemedic-url). Using the built-in normalizer.');
      }
    }
    const rev = healResult?.rev || snap.rev;
    broadcast('site_captured', { siteKey: parsed.siteKey, url: parsed.targetUrl, rev }, { owner: ctx.owner });
    const files = Object.keys(snap.files || {});
    return ctx.json(200, {
      ok: true,
      siteKey: parsed.siteKey,
      url: parsed.targetUrl,
      cloneUrl,
      cloneCmd: `git clone ${cloneUrl} ${parsed.siteKey}`,
      siteDir: snap.siteDir || getSiteDir(parsed.siteKey, ownerDir),
      rev,
      captureMethod: snap.captureMethod,
      files,
      fileCount: files.length,
      warnings,
      ownerProfile: ctx.owner.profileId,
      containerId: ctx.owner.containerId,
      ...(healResult ? { heal: healResult } : {}),
    });
  }

  async function hSnapshot(ctx) {
    const q = ctx.url.searchParams;
    const siteKey = requireSiteKey(String(q.get('siteKey') || '').trim());
    const ownerDir = ctx.ownerDir;
    const hist = requireHistory(siteKey, ownerDir);
    const rev = String(q.get('rev') || hist.latest_upstream || '');
    const siteDir = getSiteDir(siteKey, ownerDir);
    const files = rev ? loadSnapshotFiles(siteKey, rev, ownerDir) : {};
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(siteDir, 'latest_snapshot_meta.json'), 'utf8')); } catch {}
    let symbolTable = {};
    try { symbolTable = JSON.parse(files['.sliverback/symbol_table.json'] || '{}'); } catch {}
    const screenshotPath = typeof meta.screenshot_path === 'string' && meta.screenshot_path
      ? meta.screenshot_path
      : path.join(siteDir, 'latest_screenshot.png');
    const hasShot = fs.existsSync(screenshotPath);
    let screenshotBase64;
    if (q.get('include') === 'files' && hasShot) {
      try {
        screenshotBase64 = fs.readFileSync(screenshotPath).toString('base64');
      } catch {}
    }
    return ctx.json(200, {
      ok: true,
      siteKey,
      url: hist.url || '',
      rev,
      agents_md: typeof files['AGENTS.md'] === 'string' ? files['AGENTS.md'] : '',
      symbol_table: symbolTable,
      meta,
      screenshot_path: hasShot ? screenshotPath : null,
      ...(screenshotBase64 !== undefined ? { screenshot_base64: screenshotBase64 } : {}),
      history: hist,
      files,
    });
  }

  async function hSiteSource(ctx) {
    const q = ctx.url.searchParams;
    const siteKey = requireSiteKey(String(q.get('siteKey') || '').trim());
    const ownerDir = ctx.ownerDir;
    const hist = loadSiteHistory(siteKey, ownerDir);
    if (!hist || !hist.latest_upstream) throw makeHttpError(404, 'site_not_found');
    const files = loadSnapshotFiles(siteKey, hist.latest_upstream, ownerDir);
    const revision = hist.latest_live_push || hist.latest_upstream;
    const file = q.get('file');
    if (!file) {
      return ctx.json(200, {
        ok: true,
        siteKey,
        url: hist.url,
        rev: hist.latest_upstream,
        revision,
        files: Object.keys(files).filter((f) => !f.startsWith('.sliverback/')).sort(),
      });
    }
    if (!Object.hasOwn(files, file) || file.startsWith('.sliverback/')) throw makeHttpError(404, 'file_not_found');
    const siteDir = getSiteDir(siteKey, ownerDir);
    const manifest = readPublicationManifest(siteDir, hist);
    const override = Object.values(manifestOverrideMap(manifest)).find((v) => v && (v.virtualPath === file || v.virtual_path === file));
    let original = files[file];
    // The byte-exact production asset, when the capture kept it.
    const asset = Object.entries(hist.asset_map || {}).find(([, vp]) => vp === file)?.[0];
    const rawName = asset ? hist.raw_asset_paths?.[asset] : '';
    if (typeof rawName === 'string' && /^[a-f0-9]{32}\.raw$/.test(rawName)) {
      try { original = fs.readFileSync(path.join(siteDir, 'raw_assets', rawName), 'utf8'); } catch {}
    }
    return ctx.json(200, {
      ok: true,
      siteKey,
      file,
      original,
      healed: files[file],
      current: typeof override?.body === 'string' ? override.body : files[file],
      revision,
    });
  }

  function publicJob(job) {
    const { controller: _c, ownerDir: _o, ...rest } = job;
    const progress = job.totalFiles > 0
      ? Math.min(1, job.completedFiles / job.totalFiles)
      : (job.status === 'completed' ? 1 : 0);
    return { ...rest, progress };
  }

  async function hHealSite(ctx) {
    const body = await ctx.readJsonBody();
    const ownerDir = ctx.ownerDir;
    const url = String(body.url || '').trim();
    const siteKey = requireSiteKey(siteKeyFromBody(body, ownerDir));
    const hist = loadSiteHistory(siteKey, ownerDir);
    if (!hist || !hist.latest_upstream) throw makeHttpError(404, 'site_not_found');
    const policy = await checkPageDataPolicy(ctx, { siteKey, url: url || hist.url || '', purpose: 'heal' });
    if (!policy.allowed) {
      return ctx.json(403, { ok: false, error: 'page_data_not_allowed', reason: policy.reason, siteKey });
    }
    const rawShot = body.screenshotDataUrl ?? body.screenshot_data_url ?? '';
    const screenshotDataUrl = typeof rawShot === 'string' && rawShot.startsWith('data:image/') ? rawShot : '';
    const healArgs = {
      storeDir: ownerDir,
      ...sourcemedicOptions(),
      mode: body.mode || 'auto',
      clusterMode: String(body.clusterMode || body.cluster_mode || ''),
      screenshotDataUrl,
      files: body.files || null,
      modulePath: String(body.modulePath || body.module_path || ''),
      priorityModuleId: String(body.priorityModuleId || body.priority_module_id || ''),
      requestId: ctx.requestId,
    };

    if (body.async) {
      const jobId = `heal_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const ctrl = new AbortController();
      const now = new Date().toISOString();
      const job = {
        jobId,
        siteKey,
        url: url || hist.url || '',
        status: 'running',
        completedFiles: 0,
        totalFiles: 0,
        currentFile: null,
        healedFiles: [],
        warnings: [],
        result: null,
        error: null,
        requestId: ctx.requestId,
        jobRequestId: ctx.requestId,
        startedAt: now,
        createdAt: now,
        updatedAt: now,
        controller: ctrl,
        ownerDir,
      };
      if (healJobs.size >= MAX_HEAL_JOBS) {
        for (const [id, j] of healJobs) {
          if (j.status !== 'running') healJobs.delete(id);
          if (healJobs.size < MAX_HEAL_JOBS) break;
        }
      }
      healJobs.set(jobId, job);
      const touch = () => { job.updatedAt = new Date().toISOString(); };
      void healMountedSite(siteKey, {
        ...healArgs,
        signal: ctrl.signal,
        onProgress: (p) => { Object.assign(job, p); touch(); },
      }).then((result) => {
        if (job.status === 'cancelled' || result.cancelled || ctrl.signal.aborted) {
          job.status = 'cancelled';
          job.error = 'heal_job_cancelled';
        } else {
          job.status = result.ok ? 'completed' : 'failed';
          if (result.ok) {
            job.completedFiles = job.totalFiles || job.completedFiles;
            job.healedFiles = result.healedFiles || job.healedFiles;
          } else {
            job.error = result.error || `heal_http_${result.status || 500}`;
          }
        }
        job.result = result;
        job.warnings = result.warnings || result.errors || job.warnings;
        job.finishedAt = new Date().toISOString();
        touch();
        if (job.status === 'completed') broadcast('site_healed', { siteKey, rev: result.rev, healedFiles: result.healedFiles }, { owner: ctx.owner });
      }, (err) => {
        job.status = ctrl.signal.aborted ? 'cancelled' : 'failed';
        job.error = String(err?.message || err);
        touch();
      });
      return ctx.json(202, { ok: true, jobId, siteKey, status: 'running', totalFiles: 0, completedFiles: 0, progress: 0 });
    }

    const result = await healMountedSite(siteKey, healArgs);
    if (result.ok) broadcast('site_healed', { siteKey, rev: result.rev, healedFiles: result.healedFiles }, { owner: ctx.owner });
    return ctx.json(result.status || (result.ok ? 200 : 500), result);
  }

  async function hSkeletonSite(ctx) {
    const body = await ctx.readJsonBody();
    const ownerDir = ctx.ownerDir;
    const url = String(body.url || '').trim();
    const siteKey = requireSiteKey(siteKeyFromBody(body, ownerDir));
    const hist = loadSiteHistory(siteKey, ownerDir);
    if (!hist || !hist.latest_upstream) throw makeHttpError(404, 'site_not_found');
    const policy = await checkPageDataPolicy(ctx, { siteKey, url: url || hist.url || '', purpose: 'heal' });
    if (!policy.allowed) {
      return ctx.json(403, { ok: false, error: 'page_data_not_allowed', reason: policy.reason, siteKey });
    }
    const result = await skeletonMountedSite(siteKey, {
      storeDir: ownerDir,
      ...sourcemedicOptions(),
      files: body.files || null,
      architect: body.architect !== false,
      requestId: ctx.requestId,
    });
    if (result.ok) {
      broadcast('site_skeleton_ready', { siteKey, rev: result.rev, modules: result.modules || [] }, { owner: ctx.owner });
    }
    return ctx.json(result.status || (result.ok ? 200 : 500), result);
  }

  async function hHealJobs(ctx) {
    const rest = ctx.url.pathname.slice('/v1/heal-jobs/'.length);
    const [rawId, action] = rest.split('/');
    let jobId = '';
    try { jobId = decodeURIComponent(rawId || ''); } catch { throw makeHttpError(404, 'heal_job_not_found'); }
    const job = healJobs.get(jobId);
    if (!job) throw makeHttpError(404, 'heal_job_not_found');
    if (action === 'cancel' && ctx.method === 'POST') {
      if (job.status !== 'running') {
        return ctx.json(200, { ok: true, jobId, siteKey: job.siteKey, status: job.status, alreadyFinished: true });
      }
      job.status = 'cancelled';
      job.error = 'heal_job_cancelled';
      job.updatedAt = new Date().toISOString();
      try { job.controller?.abort(new Error('cancelled_by_user')); } catch {}
      broadcast('heal_job_cancelled', { jobId, siteKey: job.siteKey }, { owner: ctx.owner });
      return ctx.json(200, { ok: true, jobId, siteKey: job.siteKey, status: 'cancelled' });
    }
    if (action || ctx.method !== 'GET') throw makeHttpError(404, 'not_found');
    return ctx.json(200, { ok: true, ...publicJob(job) });
  }

  async function hToggle(ctx) {
    const body = await ctx.readJsonBody();
    const siteKey = requireSiteKey(siteKeyFromBody(body, ctx.ownerDir));
    const hist = requireHistory(siteKey, ctx.ownerDir);
    const nextEnabled = typeof body.enabled === 'boolean' ? body.enabled : hist.enabled === false;
    const toggled = setSiteEnabled(siteKey, nextEnabled, { storeDir: ctx.ownerDir });
    if (!toggled?.ok) throw makeHttpError(404, toggled?.error || 'site_not_found');
    invalidateOverrides(ctx.ownerDir);
    broadcast('site_toggled', { siteKey, enabled: toggled.enabled, url: hist.url || '' }, { owner: ctx.owner });
    return ctx.json(200, { ok: true, siteKey, enabled: toggled.enabled, updatedOverrides: Boolean(toggled.updatedOverrides) });
  }

  async function hNotifyPush(ctx) {
    const body = await ctx.readJsonBody();
    const ownerDir = ctx.ownerDir;
    const siteKey = requireSiteKey(String(body.siteKey || '').trim());
    const hist = requireHistory(siteKey, ownerDir);
    const manifest = readPublicationManifest(getSiteDir(siteKey, ownerDir), hist);
    const current = currentPublication(hist, manifest);
    // A stale notification (another push or a rollback landed in between) must not reload
    // browsers onto a publication that is no longer live.
    if ((body.publicationId && body.publicationId !== current.publicationId) || (body.rev && body.rev !== current.rev)) {
      throw makeHttpError(409, 'publication_changed', 'The live publication changed since this notification was sent.', {
        publicationId: current.publicationId, rev: current.rev,
      });
    }
    const summary = String(body.commitMessage || body.message || 'Published Git revision');
    const idempotencyKey = current.publicationId ? `publication:${current.publicationId}:${current.rev}` : '';
    let change = idempotencyKey ? findChangeByIdempotencyKey(ownerDir, siteKey, idempotencyKey) : null;
    if (!change) {
      const baseRevision = body.prevRev || getLatestRevisionState(ownerDir, siteKey).activeRevision;
      change = recordChange(ownerDir, siteKey, {
        kind: 'git_push',
        actor: 'git',
        approvedBy: 'git_push',
        summary,
        ownerProfile: ctx.owner.profileId,
        containerId: ctx.owner.containerId,
        baseRevision,
        resultingRevision: current.rev || current.publicationId || null,
        requestId: ctx.requestId,
        idempotencyKey,
        reverseOp: {
          type: 'restore_git_revision',
          targetRevision: body.prevLivePush || null,
          baseRevision,
          hadPreviousOverride: Boolean(body.prevLivePush),
          publicationId: current.publicationId,
        },
      });
    }
    const n = await notifyPublication(siteKey, ownerDir, {
      overrideCount: Number(body.overrideCount || 0),
      overrideUrls: body.overrideUrls || [],
      changedUrls: Array.isArray(body.changedUrls) ? body.changedUrls : (body.overrideUrls || []),
      cssOnly: Boolean(body.cssOnly),
      message: body.commitMessage || body.message || '',
      mode: body.mode || '',
      changeId: change.changeId,
      activeRevision: change.resultingRevision,
    }, { owner: ctx.owner });
    // Brief window to collect any immediate runtime/hydration errors on reload
    if (n.browser_loaded) await new Promise((r) => setTimeout(r, 120));
    const recentErrors = getTelemetryLogs(siteKey, { limit: 10, since: n.pushStartedAt })
      .filter((e) => e.level === 'error' || e.kind === 'hydration_mismatch');
    const { pushStartedAt: _p, ...notification } = n;
    return ctx.json(200, {
      ok: true,
      ...notification,
      recentErrors,
      change,
      changeId: change.changeId,
      activeRevision: change.resultingRevision,
    });
  }

  async function hPublicationLoaded(ctx) {
    const body = await ctx.readJsonBody();
    const siteKey = String(body.siteKey || '').trim();
    const publicationId = body.publicationId ? String(body.publicationId) : '';
    const rev = body.rev ? String(body.rev) : '';
    if (siteKey && isSiteKey(siteKey)) {
      const hist = loadSiteHistory(siteKey, ctx.ownerDir);
      if (hist) {
        const manifest = readPublicationManifest(getSiteDir(siteKey, ctx.ownerDir), hist);
        const current = currentPublication(hist, manifest);
        if ((publicationId && publicationId !== current.publicationId) || (rev && current.rev && rev !== current.rev)) {
          throw makeHttpError(409, 'publication_changed', 'This acknowledgement is for a publication that is no longer live.', {
            publicationId: current.publicationId, rev: current.rev,
          });
        }
        if (publicationId) {
          publicationLoaded.set(siteKeyOf(ctx.ownerDir, siteKey), { id: publicationId, rev: rev || current.rev || null, at: new Date().toISOString() });
        }
      }
      resolvePublicationAck(siteKey, publicationId);
    }
    broadcast('publication_loaded', body, { owner: ctx.owner });
    return ctx.json(200, { ok: true });
  }

  async function hRollbackPublication(ctx) {
    const body = await ctx.readJsonBody();
    const siteKey = requireSiteKey(siteKeyFromBody(body, ctx.ownerDir));
    const rb = rollbackPublication(siteKey, {
      storeDir: ctx.ownerDir,
      expectedPublicationId: body.expectedPublicationId,
    });
    if (!rb.ok) return ctx.json(rb.error === 'site_not_found' ? 404 : 409, rb);
    const { pushStartedAt: _p, ...n } = await notifyPublication(siteKey, ctx.ownerDir, { rollback: true, rolledBack: true }, { owner: ctx.owner });
    return ctx.json(200, { ...rb, ...n, publication_id: rb.publication_id });
  }

  async function hPurge(ctx) {
    const body = await ctx.readJsonBody();
    const ownerDir = ctx.ownerDir;
    const siteKey = requireSiteKey(String(body.siteKey || '').trim());
    if (body.confirmSiteKey !== siteKey) {
      throw makeHttpError(400, 'confirm_site_key_required', 'Repeat the siteKey as confirmSiteKey to purge it.');
    }
    const siteDir = getSiteDir(siteKey, ownerDir);
    const removed = withSiteHistoryLock(siteKey, ownerDir, () => {
      const current = loadSiteHistory(siteKey, ownerDir);
      if (!current && !fs.existsSync(siteDir)) return null;
      fs.rmSync(siteDir, { recursive: true, force: true });
      return current || {};
    });
    if (!removed) throw makeHttpError(404, 'site_not_found');
    ephemeralPreviews.delete(siteKeyOf(ownerDir, siteKey));
    publicationLoaded.delete(siteKeyOf(ownerDir, siteKey));
    driftBySite.delete(siteKey);
    telemetryBySite.delete(siteKey);
    lastPushAtBySite.delete(siteKey);
    invalidateOverrides(ownerDir);
    const url = removed.url || '';
    broadcast('site_purged', { siteKey, url }, { owner: ctx.owner });
    return ctx.json(200, { ok: true, siteKey, url, purged: true });
  }

  async function hPrivacy(ctx) {
    const body = await ctx.readJsonBody();
    const siteKey = requireSiteKey(String(body.siteKey || '').trim());
    requireHistory(siteKey, ctx.ownerDir);
    const privacy = { allowModelPageData: Boolean(body.allowModelPageData) };
    // Re-read and write under the site lock so a concurrent push/pull doesn't lose its history update
    // (or have this one overwritten by a stale copy).
    const saved = withSiteHistoryLock(siteKey, ctx.ownerDir, () => {
      const hist = loadSiteHistory(siteKey, ctx.ownerDir);
      if (!hist) return false;
      hist.privacy = privacy;
      writeJsonAtomic(path.join(getSiteDir(siteKey, ctx.ownerDir), 'history.json'), hist);
      return true;
    });
    if (!saved) throw makeHttpError(404, 'site_not_found');
    return ctx.json(200, { ok: true, siteKey, privacy });
  }

  async function hChanges(ctx) {
    const q = ctx.url.searchParams;
    const siteKey = requireSiteKey(String(q.get('siteKey') || '').trim());
    const limit = Math.max(1, Math.min(500, Number(q.get('limit') || 50)));
    const changes = listChanges(ctx.ownerDir, siteKey, {
      limit,
      ownerProfile: String(q.get('ownerProfile') || '').trim(),
      containerId: String(q.get('containerId') || '').trim(),
    });
    const { activeRevision } = getLatestRevisionState(ctx.ownerDir, siteKey);
    return ctx.json(200, { ok: true, siteKey, activeRevision, changes });
  }

  /** reverseOp types core can undo. Anything else was recorded by another component. */
  function reverseTypeOf(change) {
    if (change?.reverseOp?.type) return String(change.reverseOp.type);
    if (change?.kind === 'git_push' || change?.kind === 'git_publish') return 'restore_git_revision';
    if (change?.kind === 'rollback') return 'rollback_meta';
    return String(change?.kind || 'unknown');
  }

  async function hChangesRollback(ctx) {
    const body = await ctx.readJsonBody();
    const ownerDir = ctx.ownerDir;
    const siteKey = requireSiteKey(siteKeyFromBody(body, ownerDir));
    requireHistory(siteKey, ownerDir);
    const conc = ctx.concurrency(siteKey, body);
    if (conc.replay) {
      const r = conc.replay;
      return ctx.json(200, {
        ok: true,
        idempotent: true,
        idempotentReplay: true,
        siteKey,
        change: r,
        changeId: r.changeId,
        rolledBackChangeId: r.reverseOp?.rolledBackChangeId || null,
        activeRevision: r.resultingRevision,
        restoredKind: r.reverseOp?.restoredKind || r.kind,
      });
    }
    if (conc.conflict) return ctx.json(409, conc.conflict);

    const all = listChanges(ownerDir, siteKey, { limit: 500 });
    const rolledBack = new Set(all
      .filter((c) => c.reverseOp?.type === 'rollback_meta' && c.reverseOp?.rolledBackChangeId)
      .map((c) => String(c.reverseOp.rolledBackChangeId)));
    let target = null;
    if (body.changeId) {
      target = findChangeById(ownerDir, siteKey, String(body.changeId));
      if (!target) {
        throw makeHttpError(404, 'change_not_found', `No change ${body.changeId} for ${siteKey}. List them with: sliverback changes`);
      }
      if (rolledBack.has(target.changeId)) throw makeHttpError(409, 'already_rolled_back', `Change ${target.changeId} was already rolled back.`);
    } else {
      target = all.find((c) => reverseTypeOf(c) !== 'rollback_meta' && !rolledBack.has(c.changeId)) || null;
    }

    const type = target ? reverseTypeOf(target) : 'restore_git_revision';
    if (type !== 'restore_git_revision') {
      return ctx.json(422, {
        ok: false,
        error: 'unsupported_change_type',
        type,
        changeId: target?.changeId || null,
        detail: `Sliverback core cannot undo changes of type "${type}".`,
        hint: `Change ${target?.changeId} was recorded by another component; ask the component that produced it to undo it.`,
      });
    }

    const hist = loadSiteHistory(siteKey, ownerDir);
    const expectedPublicationId = target?.reverseOp?.publicationId || undefined;
    if (target) {
      const stillLive = expectedPublicationId
        ? (hist.live_publication || 'legacy') === expectedPublicationId
        : [hist.latest_live_push, hist.live_publication].includes(target.resultingRevision);
      if (!stillLive) {
        throw makeHttpError(409, 'publication_changed', `Change ${target.changeId} is no longer the live publication; roll back newer changes first.`);
      }
    }
    const rb = rollbackPublication(siteKey, { storeDir: ownerDir, expectedPublicationId });
    if (!rb.ok) {
      if (!target && rb.error === 'previous_publication_unavailable') {
        throw makeHttpError(404, 'nothing_to_rollback', rb.detail || 'Nothing to roll back.');
      }
      return ctx.json(rb.error === 'site_not_found' ? 404 : 409, rb);
    }
    const resultingRevision = String(rb.rev || hist.latest_upstream || 'rev_0');
    const restoredKind = target?.kind || 'git_push';
    const change = recordChange(ownerDir, siteKey, {
      kind: 'rollback',
      actor: String(body.actor || 'user'),
      approvedBy: String(body.approvedBy || 'user'),
      summary: target ? `Rolled back ${target.changeId}${target.summary ? ` (${target.summary})` : ''}` : 'Rolled back latest publication',
      ownerProfile: ctx.owner.profileId,
      containerId: ctx.owner.containerId,
      baseRevision: conc.baseRevision,
      resultingRevision,
      requestId: ctx.requestId,
      idempotencyKey: conc.idempotencyKey || '',
      reverseOp: {
        type: 'rollback_meta',
        rolledBackChangeId: target?.changeId || null,
        restoredKind,
        restoredRevision: resultingRevision,
      },
    });
    const { pushStartedAt: _p, ...n } = await notifyPublication(siteKey, ownerDir, { rollback: true, rolledBack: true }, { owner: ctx.owner });
    broadcast('change_rolled_back', {
      siteKey,
      activeRevision: change.resultingRevision,
      rolledBackChangeId: target?.changeId || null,
      restoredKind,
      changeId: change.changeId,
    }, { owner: ctx.owner });
    return ctx.json(200, {
      ok: true,
      ...rb,
      ...n,
      siteKey,
      change,
      changeId: change.changeId,
      rolledBackChangeId: target?.changeId || null,
      activeRevision: change.resultingRevision,
      restoredKind,
    });
  }

  async function hPreviewPost(ctx) {
    const body = await ctx.readJsonBody();
    const ownerDir = ctx.ownerDir;
    const siteKey = requireSiteKey(String(body.siteKey || '').trim());
    const hist = requireHistory(siteKey, ownerDir);
    if (!body.files || typeof body.files !== 'object' || Array.isArray(body.files)) {
      throw makeHttpError(400, 'invalid_files_map', '`files` must be an object of { relativePath: content }.');
    }
    // A preview takes the whole working tree, any number and size of files: the request body limit is
    // the only bound.
    const incoming = Object.entries(body.files);
    const cleaned = [];
    for (const [rawRel, content] of incoming) {
      const rel = validatePreviewRelPath(rawRel);
      if (!rel) throw makeHttpError(400, 'invalid_preview_path', `Invalid preview path: ${String(rawRel).slice(0, 200)}`, { path: String(rawRel) });
      if (typeof content !== 'string') throw makeHttpError(400, 'invalid_preview_file_content', `${rel} must be a string.`, { path: rel });
      cleaned.push([rel, content]);
    }

    const pathToUrl = Object.create(null);
    for (const [assetUrl, vp] of Object.entries(hist.asset_map || {})) {
      pathToUrl[String(vp).replace(/^\/+/, '')] = assetUrl;
    }
    // The watcher sends the whole working tree. Only files that differ from what is live
    // (the active publication, else the upstream snapshot) become preview overrides, so
    // untouched assets keep serving production bytes instead of readable re-renderings.
    const baseFiles = hist.latest_upstream ? loadSnapshotFiles(siteKey, hist.latest_upstream, ownerDir) : {};
    const pubWs = resolvePublicationPaths(getSiteDir(siteKey, ownerDir), hist)?.workspace;
    const liveContent = (rel) => {
      if (pubWs) {
        const f = path.join(pubWs, rel);
        if (f.startsWith(pubWs + path.sep) && fs.existsSync(f)) {
          try { return fs.readFileSync(f, 'utf8'); } catch {}
        }
      }
      return baseFiles[rel];
    };
    const key = siteKeyOf(ownerDir, siteKey);
    const prior = body.merge === true ? ephemeralPreviews.get(key) : null;
    const overrides = Object.assign(Object.create(null), prior?.overrides || {});
    const extraFiles = Object.assign(Object.create(null), prior?.extraFiles || {});
    let symTab = null;
    try {
      if (typeof baseFiles['.sliverback/symbol_table.json'] === 'string') {
        symTab = JSON.parse(baseFiles['.sliverback/symbol_table.json']);
      }
    } catch {}
    const symFiles = symTab?.files || {};
    const globalRev = symTab?.global_reverse || {};
    const readRawAsset = (url) => {
      const rawName = hist.raw_asset_paths?.[url];
      if (!rawName) return null;
      const rawPath = path.join(getSiteDir(siteKey, ownerDir), 'raw_assets', rawName);
      try { return fs.existsSync(rawPath) ? fs.readFileSync(rawPath, 'utf8') : null; } catch { return null; }
    };
    let unchanged = 0;
    const splitByParent = new Map();
    const notPreviewable = []; // split modules whose edit can't be spliced into their bundle
    for (const [rel, content] of cleaned) {
      const assetUrl = pathToUrl[rel] || (rel === pageDocumentPath(baseFiles) ? hist.url : '');
      if (content === liveContent(rel)) {
        unchanged++;
        if (assetUrl) delete overrides[assetUrl];
        delete extraFiles[rel];
        continue;
      }
      const fMeta = symFiles[rel];
      const parentUrl = !assetUrl ? (fMeta?.parent_asset_url || (fMeta?.parent_virtual_path ? pathToUrl[fMeta.parent_virtual_path] : '')) : '';
      if (assetUrl) {
        overrides[assetUrl] = { body: content, contentType: guessContentType(rel, assetUrl), virtualPath: rel };
      } else if (parentUrl && /\.(?:m|c)?js$/i.test(rel)) {
        const list = splitByParent.get(parentUrl) || [];
        list.push({ rel, content, base: baseFiles[rel] || '', fMeta });
        splitByParent.set(parentUrl, list);
      } else if (!(rel in baseFiles) && !rel.startsWith('.sliverback/') && PREVIEW_NEW_FILE_RE.test(rel)) {
        // New in the working tree: served when a request path maps onto it (see previewPathCandidates).
        extraFiles[rel] = { body: content, contentType: guessContentType(rel) };
      }
    }
    for (const [parentUrl, mods] of splitByParent.entries()) {
      const parentVp = hist.asset_map?.[parentUrl] || mods[0]?.fMeta?.parent_virtual_path || mods[0].rel;
      let curBundle = overrides[parentUrl]?.body ?? readRawAsset(parentUrl) ?? baseFiles[parentVp];
      if (typeof curBundle !== 'string') continue;
      const parentEntry = symFiles[parentVp] || {};
      let okSplice = true;
      for (const m of mods) {
        try {
          const revEdited = reverseMapEditedJs(m.content, { ...parentEntry, ...m.fMeta }, globalRev, { baseCode: m.base || null, file: m.rel });
          const revBase = m.base ? reverseMapEditedJs(m.base, { ...parentEntry, ...m.fMeta }, globalRev, { file: m.rel }).code : null;
          const sp = spliceIntoProductionBundle(curBundle, revEdited.code, { baseReverseMappedCode: revBase });
          // A whole-asset result is this one module's code, not the bundle (see `integrateAgentPush`).
          if (!sp?.ok || typeof sp.code !== 'string' ||
              (sp.strategy === 'whole_asset_reverse_mapped' && !isOnlySplitModule(symFiles, m.rel))) okSplice = false;
          else curBundle = sp.code;
        } catch {
          okSplice = false;
        }
      }
      if (!okSplice) notPreviewable.push(...mods.map((m) => m.rel));
      else {
        overrides[parentUrl] = { body: curBundle, contentType: guessContentType(parentVp, parentUrl), virtualPath: parentVp };
      }
    }
    const fileCount = Object.keys(overrides).length + Object.keys(extraFiles).length;
    const updatedAt = new Date().toISOString();
    ephemeralPreviews.set(key, { overrides, extraFiles, updatedAt });
    invalidateOverrides(ownerDir);
    const preview = getPreview(ownerDir, siteKey);
    const previewUrls = Object.keys(overrides);
    const previewCssOnly = fileCount > 0 && Object.keys(extraFiles).length === 0 && previewUrls.every((u) => {
      const o = overrides[u];
      return /^text\/css\b/i.test(o.contentType || '') || /\.css(?:$|[?#])/i.test(o.virtualPath || u);
    });
    broadcast('preview_updated', {
      siteKey,
      overrideUrls: previewUrls,
      changedUrls: previewUrls,
      cssOnly: previewCssOnly,
      paths: preview.paths,
      fileCount,
      updatedAt,
    }, { owner: ctx.owner });
    return ctx.json(200, { ok: true, siteKey, overrideCount: previewUrls.length, fileCount, paths: preview.paths, unchanged, updatedAt, ...(notPreviewable.length ? { notPreviewable } : {}) });
  }

  async function hPreviewDelete(ctx) {
    let siteKey = String(ctx.url.searchParams.get('siteKey') || '').trim();
    if (!siteKey && (Number(ctx.req.headers['content-length'] || 0) > 0 || ctx.req.headers['transfer-encoding'])) {
      siteKey = String((await ctx.readJsonBody()).siteKey || '').trim();
    }
    let cleared = false;
    if (siteKey) {
      requireSiteKey(siteKey);
      cleared = ephemeralPreviews.delete(siteKeyOf(ctx.ownerDir, siteKey));
    } else {
      for (const k of [...ephemeralPreviews.keys()]) {
        if (k.startsWith(`${ctx.ownerDir}::`)) cleared = ephemeralPreviews.delete(k) || cleared;
      }
    }
    invalidateOverrides(ctx.ownerDir);
    broadcast('preview_cleared', { siteKey: siteKey || '*', cleared }, { owner: ctx.owner });
    return ctx.json(200, { ok: true, siteKey: siteKey || '*', cleared });
  }

  async function hAgentsDetected(ctx) {
    return ctx.json(200, detectInstalledAgents());
  }

  async function hAgentScreenshot(ctx) {
    const body = await ctx.readJsonBody();
    if (activeAgentSessions >= MAX_AGENT_SESSIONS) {
      throw makeHttpError(429, 'too_many_sessions', `At most ${MAX_AGENT_SESSIONS} headless sessions run at once.`);
    }
    const ownerDir = ctx.ownerDir;
    const siteKey = String(body.siteKey || '').trim();
    if (siteKey) requireSiteKey(siteKey);
    const hist = siteKey ? loadSiteHistory(siteKey, ownerDir) : null;
    const targetUrl = String(body.url || hist?.url || '').trim();
    if (!targetUrl) throw makeHttpError(400, 'missing_url');
    // Resolve DNS so a public name pointing at a metadata/link-local address is refused too.
    const check = await validateSessionUrl(targetUrl, { allowLoopback: true, resolveDns: true });
    if (!check.ok) throw makeHttpError(check.statusCode || 403, check.error);
    const steps = Array.isArray(body.steps) ? body.steps : [];
    for (const step of steps) {
      if (String(step?.action || '').toLowerCase() !== 'navigate') continue;
      const stepCheck = await validateSessionUrl(step?.url || '', { allowLoopback: true, resolveDns: true });
      if (!stepCheck.ok) throw makeHttpError(stepCheck.statusCode || 403, stepCheck.error);
    }
    // Only forward rendering options: no arbitrary file paths, workspaces or daemon URLs.
    const opts = { url: check.parsed?.href || targetUrl, steps };
    for (const key of ['engine', 'width', 'height', 'viewport', 'siteKey', 'timeoutMs']) {
      if (body[key] !== undefined) opts[key] = body[key];
    }
    if (opts.timeoutMs !== undefined) opts.timeoutMs = Math.min(120_000, Math.max(1000, Number(opts.timeoutMs) || 25_000));
    if (siteKey) {
      // Render with this daemon's own published overrides applied.
      opts.daemonUrl = daemonUrl();
      opts.daemonToken = activeToken;
    }
    if (hist) {
      // `/v1/snapshot` reports the latest screenshot of a site (in the requesting owner's store).
      opts.screenshotPath = path.join(getSiteDir(siteKey, ownerDir), 'latest_screenshot.png');
      opts.includeBase64 = body.includeBase64 !== false;
    }
    activeAgentSessions++;
    let result;
    try {
      result = await runHeadlessAgentSession(opts);
    } finally {
      activeAgentSessions--;
    }
    return ctx.json(result.ok ? 200 : 400, result);
  }

  async function hRoutesAdd(ctx) {
    const body = await ctx.readJsonBody();
    const siteKey = requireSiteKey(String(body.siteKey || '').trim());
    const routeUrl = String(body.url || body.routeUrl || '').trim();
    if (!routeUrl) return ctx.json(400, { ok: false, error: 'missing_url' });
    const includeHosts = body.includeHosts !== undefined
      ? (Array.isArray(body.includeHosts) ? body.includeHosts : String(body.includeHosts || '').split(',')).map((h) => String(h || '').trim()).filter(Boolean)
      : undefined;
    const result = await captureAdditionalRoute(siteKey, routeUrl, {
      storeDir: ctx.ownerDir,
      includeHosts,
      includeSubdomains: body.includeSubdomains !== false,
      privilegedSnapshot: body.privilegedSnapshot || body.privileged_snapshot || null,
      dynamicScripts: body.dynamicScripts || body.dynamic_scripts || null,
    });
    if (result.ok) {
      broadcast('site_captured', { siteKey, url: result.routeUrl, rev: result.rev, routeAdded: true }, { owner: ctx.owner });
    }
    return ctx.json(result.ok ? 200 : 400, result);
  }

  async function hRoutesList(ctx) {
    const siteKey = requireSiteKey(String(ctx.url.searchParams.get('siteKey') || '').trim());
    const hist = requireHistory(siteKey, ctx.ownerDir);
    const routes = [];
    for (const [assetUrl, vp] of Object.entries(hist.asset_map || {})) {
      if (vp === 'index.html' || vp.startsWith('routes/') || /\.html?$/i.test(vp)) {
        routes.push({ url: assetUrl, virtualPath: vp });
      }
    }
    return ctx.json(200, { ok: true, siteKey, routes });
  }

  async function hDoctor(ctx) {
    return ctx.json(200, await runSliverbackDoctor());
  }

  const coreRouter = createRouter([
    { method: 'GET', path: '/v1/status', auth: (u) => (u.searchParams.get('readiness') === '1' ? 'token' : 'public'), handler: hStatus },
    { method: 'GET', path: '/v1/events', handler: hEvents },
    { method: 'GET', path: '/v1/override-manifest', handler: hOverrideManifest },
    { method: 'GET', path: '/v1/override', handler: hOverride },
    { method: 'POST', path: '/v1/telemetry', maxBodyBytes: 64 * KB, handler: hTelemetry },
    { method: 'GET', path: '/v1/logs', handler: hLogs },
    { method: 'GET', path: '/v1/sourcemap', handler: hSourcemap },
    { method: 'POST', path: '/v1/capture', handler: hCapture },
    { method: 'POST', path: '/v1/routes/add', maxBodyBytes: 64 * KB, handler: hRoutesAdd },
    { method: 'GET', path: '/v1/routes', handler: hRoutesList },
    { method: 'GET', path: '/v1/snapshot', handler: hSnapshot },
    { method: 'GET', path: '/v1/site-source', handler: hSiteSource },
    { method: 'POST', path: '/v1/heal-site', handler: hHealSite },
    { method: 'POST', path: '/v1/skeleton', handler: hSkeletonSite },
    { method: '*', prefix: '/v1/heal-jobs/', maxBodyBytes: 4 * KB, handler: hHealJobs },
    { method: 'POST', path: '/v1/toggle', maxBodyBytes: 16 * KB, handler: hToggle },
    { method: 'POST', path: '/v1/notify-push', maxBodyBytes: 1024 * KB, handler: hNotifyPush },
    { method: 'POST', path: '/v1/sites/publication-loaded', maxBodyBytes: 8 * KB, handler: hPublicationLoaded },
    { method: 'POST', path: '/v1/sites/rollback-publication', maxBodyBytes: 8 * KB, handler: hRollbackPublication },
    { method: 'POST', path: '/v1/sites/purge', maxBodyBytes: 16 * KB, handler: hPurge },
    { method: 'POST', path: '/v1/sites/privacy', maxBodyBytes: 16 * KB, handler: hPrivacy },
    { method: 'GET', path: '/v1/changes', handler: hChanges },
    { method: 'POST', path: '/v1/changes/rollback', maxBodyBytes: 16 * KB, handler: hChangesRollback },
    { method: 'POST', path: '/v1/preview', handler: hPreviewPost },
    { method: 'DELETE', path: '/v1/preview', maxBodyBytes: 16 * KB, handler: hPreviewDelete },
    { method: 'GET', path: '/v1/agents/detected', handler: hAgentsDetected },
    ...coreAgentRoutes,
    ...tabBridge.routes,
    ...lensRegistry.routes,
    ...selfHealWatchdog.routes,
    { method: 'POST', path: '/v1/agent/screenshot', maxBodyBytes: 256 * KB, handler: hAgentScreenshot },
    { method: 'GET', path: '/v1/tools/doctor', handler: hDoctor },
  ].map((r) => normalizeRoute(r, { pluginName: 'core', core: true })));

  // ---------------------------------------------------------------------------------------------
  // Plugin-facing API + request context
  // ---------------------------------------------------------------------------------------------

  const api = {
    get baseStoreDir() { return baseStoreDir; },
    get storeDir() { return baseStoreDir; }, // legacy onStart({ storeDir })
    get host() { return host; },
    get port() { return boundPort; },
    get url() { return daemonUrl(); },
    get token() { return activeToken; },
    get tokenPath() { return exposedTokenPath; },
    get server() { return server; },
    get instanceId() { return instanceId; },
    get requireToken() { return Boolean(requireToken); },
    on: (event, fn) => bus.on(event, fn),
    broadcast,
    sseClientCount: () => sseClients.size,
    resolveOwner,
    ownerFromIds,
    listSites: (ownerDir = baseStoreDir) => listSitesInStore(ownerDir),
    getSite: (siteKey, ownerDir = baseStoreDir) => getSite(siteKey, ownerDir),
    findOverrideForUrl: (targetUrl, ownerDir = baseStoreDir, opts = {}) => findOverrideForUrl(targetUrl, ownerDir, opts),
    invalidateOverrides,
    notifyPublication: async (siteKey, ownerDir = baseStoreDir, data = {}, opts = {}) => {
      const { pushStartedAt: _p, ...n } = await notifyPublication(siteKey, ownerDir, data, opts);
      return n;
    },
    getPreview: (ownerDir, siteKey) => getPreview(ownerDir || baseStoreDir, siteKey),
    clearPreview: (ownerDir, siteKey, { owner } = {}) => {
      const dir = ownerDir || baseStoreDir;
      const cleared = siteKey ? ephemeralPreviews.delete(siteKeyOf(dir, siteKey)) : false;
      invalidateOverrides(dir);
      broadcast('preview_cleared', { siteKey: siteKey || '*', cleared }, { owner });
      return cleared;
    },
    checkConcurrency,
    readJsonBody: (req, opts = {}) => readJsonBody(req, { maxBytes: opts.maxBytes ?? bodyLimit }),
    httpError: makeHttpError,
    tabBridge,
    agentSessions,
    lensRegistry,
    selfHealWatchdog,
  };

  function createCtx(req, res, u, { requestId, origin, authenticated, owner, route }) {
    const reply = { requestId, origin };
    return {
      req,
      res,
      url: u,
      method: String(req.method || 'GET').toUpperCase(),
      pathname: u.pathname,
      requestId,
      origin,
      authenticated,
      owner,
      ownerDir: owner.storeDir,
      baseStoreDir,
      api,
      plugin: route && !route.core ? route.plugin : null,
      readJsonBody: ({ maxBytes } = {}) => readJsonBody(req, { maxBytes: maxBytes ?? route?.maxBodyBytes ?? bodyLimit }),
      json: (status, payload, headers = {}) => sendJson(res, status, payload, { ...reply, headers }),
      send: (status, body, headers = {}) => sendRaw(res, status, body, { ...reply, headers }),
      error: (status, code, detail, extra) => { throw makeHttpError(status, code, detail, extra); },
      concurrency: (siteKey, body) => checkConcurrency({ ownerDir: owner.storeDir, siteKey, req, body, requestId }),
      broadcast: (event, data) => broadcast(event, data, { owner }),
      // Legacy `extraRoutes(ctx)` fields
      sendJson: (status, payload) => sendJson(res, status, payload, reply),
      broadcastSse,
      listSites: () => listSitesInStore(owner.storeDir),
      loadAllActiveOverrides: () => loadAllActiveOverrides(owner.storeDir),
      findOverrideForUrl: (targetUrl, opts) => findOverrideForUrl(targetUrl, owner.storeDir, opts),
    };
  }

  const responded = (res) => res.headersSent || res.writableEnded;

  async function handleRequest(req, res) {
    const requestId = resolveRequestId(req);
    const origin = String(req.headers.origin || '').trim();
    let u;
    try {
      u = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad_request' }, { requestId });
      return;
    }

    if (strictCors && origin && !isTrustedOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: 'forbidden_origin' }, { requestId });
      return;
    }
    if (strictCors && !isAllowedHostHeader(req.headers.host, host)) {
      sendJson(res, 403, { ok: false, error: 'forbidden_host' }, { requestId });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': ALLOW_METHODS,
        'Access-Control-Allow-Headers': ALLOW_HEADERS,
        'Access-Control-Max-Age': '600',
        'X-Request-Id': requestId,
        ...corsHeaders(origin),
      });
      res.end();
      return;
    }

    const authenticated = isAuthorized(req, u);
    const pluginRoute = pluginRouter.match(req.method, u.pathname);
    const coreRoute = pluginRoute ? null : coreRouter.match(req.method, u.pathname);
    const route = pluginRoute || coreRoute;
    const auth = typeof route?.auth === 'function' ? route.auth(u) : route?.auth;
    if (auth !== 'public' && !authenticated) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' }, { requestId, origin });
      return;
    }

    try {
      let owner;
      try {
        owner = resolveOwner(req, { create: false });
      } catch (err) {
        throw makeHttpError(400, 'invalid_owner', String(err?.message || err));
      }
      const ctx = createCtx(req, res, u, { requestId, origin, authenticated, owner, route });

      if (pluginRoute) {
        const out = await pluginRoute.handler(ctx);
        if (!responded(res)) {
          if (out === undefined) throw makeHttpError(500, 'plugin_no_response', `Plugin "${pluginRoute.plugin}" handler returned no response`);
          ctx.json(200, out);
        }
        return;
      }
      for (const mw of middlewares) {
        if (await mw(ctx)) return;
      }
      if (coreRoute) {
        const out = await coreRoute.handler(ctx);
        if (!responded(res) && out !== undefined) ctx.json(200, out);
        return;
      }
      sendJson(res, 404, { ok: false, error: 'not_found', path: u.pathname }, { requestId, origin });
    } catch (err) {
      if (responded(res)) {
        try { res.end(); } catch {}
        return;
      }
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, {
        ...(err?.payload || {}),
        ok: false,
        error: err?.code && typeof err.code === 'string' ? err.code : 'internal_error',
        detail: String(err?.detail || err?.message || err),
      }, { requestId, origin });
    }
  }

  let started = false;

  return {
    get token() { return activeToken; },
    get tokenPath() { return exposedTokenPath; },
    get storeDir() { return baseStoreDir; },
    get port() { return boundPort; },
    get server() { return server; },
    api,
    tabBridge,
    agentSessions,
    lensRegistry,
    selfHealWatchdog,
    setSourceMedicConfig({ baseUrl, apiKey, headers } = {}) {
      if (baseUrl !== undefined) activeSourceMedicUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
      if (apiKey !== undefined) activeSourceMedicApiKey = String(apiKey || '').trim();
      if (headers !== undefined) activeSourceMedicHeaders = headers;
    },
    listSites: (dir) => listSitesInStore(dir || baseStoreDir),
    loadAllActiveOverrides: (dir) => loadAllActiveOverrides(dir || baseStoreDir),
    findOverrideForUrl: (targetUrl, dir, opts) => findOverrideForUrl(targetUrl, dir || baseStoreDir, opts),
    invalidateOverrides,
    notifyPublication: api.notifyPublication,
    broadcastSse,
    broadcast,
    on: api.on,
    async start() {
      // Validate plugin routes before binding: a collision with a core route is a startup error.
      pluginRouter = compilePluginRoutes(pluginList, coreRouter.routes);
      server = http.createServer((req, res) => { void handleRequest(req, res); });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : port;
          writeJsonAtomic(path.join(baseStoreDir, 'daemon.json'), {
            port: boundPort,
            host,
            pid: process.pid,
            instance: instanceId,
            startedAt: new Date().toISOString(),
          });
          resolve();
        });
      });
      started = true;
      agentSessions.attach((event, data) => broadcast(event, data));
      selfHealWatchdog.attach(api);
      try { installAgentHook(baseStoreDir, { daemonUrl: daemonUrl(), token: activeToken, productName }); } catch {}
      bus.on('preview_updated', (data) => { if (data?.siteKey) agentSessions.siteChanged(String(data.siteKey), 'preview'); });
      bus.on('preview_cleared', (data) => { if (data?.siteKey) agentSessions.siteChanged(String(data.siteKey), 'preview_cleared'); });
      bus.on('push_published', (data) => {
        if (!data?.siteKey) return;
        agentSessions.siteChanged(String(data.siteKey), data.rollback || data.rolledBack ? 'rolled_back' : 'published');
      });
      bus.on('change_rolled_back', (data) => { if (data?.siteKey) agentSessions.siteChanged(String(data.siteKey), 'rolled_back'); });
      bus.on('site_purged', (data) => { if (data?.siteKey) selfHealWatchdog.forgetSite(String(data.siteKey)); });
      try {
        for (const plugin of pluginList) {
          if (typeof plugin.onStart === 'function') await plugin.onStart(api);
        }
      } catch (err) {
        await this.stop().catch(() => {});
        throw err;
      }
      return { port: boundPort, host, token: activeToken, tokenPath: exposedTokenPath, url: daemonUrl() };
    },
    async stop() {
      for (const job of healJobs.values()) {
        if (job.status !== 'running') continue;
        job.status = 'cancelled';
        job.error = 'daemon_stopping';
        try { job.controller?.abort(new Error('daemon_stopping')); } catch {}
      }
      for (const set of pendingPubAcks.values()) {
        for (const w of [...set]) w.done(false);
      }
      if (started) {
        started = false;
        for (const plugin of [...pluginList].reverse()) {
          if (typeof plugin.onStop !== 'function') continue;
          try { await plugin.onStop(api); } catch {}
        }
      }
      tabBridge.close();
      agentSessions.close();
      ephemeralPreviews.clear();
      for (const res of sseClients) {
        try { res.end(); } catch {}
      }
      sseClients.clear();
      bus.clear();
      // Remove the discovery file only if it still describes this process.
      try {
        const infoPath = path.join(baseStoreDir, 'daemon.json');
        const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
        if (info?.pid === process.pid && info?.port === boundPort) fs.rmSync(infoPath, { force: true });
      } catch {}
      if (server) {
        const s = server;
        server = null;
        s.closeAllConnections?.();
        await new Promise((resolve) => s.close(() => resolve()));
      }
    },
  };
}

function isDirectRun() {
  if (!process.argv[1] || process.env.SLIVERBACK_EMBEDDED_ENTRY) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectRun()) {
  const daemon = createSliverbackDaemon({
    requireToken: process.env.SLIVERBACK_INSECURE_NO_AUTH !== '1',
    strictCors: process.env.SLIVERBACK_INSECURE_NO_AUTH !== '1',
  });
  daemon.start().then((info) => {
    // Never log the bearer token: daemon.log is long-lived.
    const { token: _token, ...publicInfo } = info;
    process.stdout.write(`${JSON.stringify({ ok: true, service: 'sliverback-daemon', pid: process.pid, startedAt: new Date().toISOString(), ...publicInfo })}\n`);
  }).catch((err) => {
    const inUse = err?.code === 'EADDRINUSE';
    process.stderr.write(`${JSON.stringify({ ok: false, error: inUse ? 'EADDRINUSE' : (err?.code || 'start_failed'), detail: String(err?.message || err) })}\n`);
    process.exit(1);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => daemon.stop().then(() => process.exit(0)));
  }
  // SLIVERBACK_EXIT_WITH_PID=<pid>: stop when that process is gone (test runners, supervisors and
  // native hosts that start a detached daemon and may be killed before they can stop it).
  const ownerPid = Number(process.env.SLIVERBACK_EXIT_WITH_PID || 0);
  if (Number.isInteger(ownerPid) && ownerPid > 0) {
    setInterval(() => {
      try {
        process.kill(ownerPid, 0);
      } catch (err) {
        if (err?.code === 'ESRCH') daemon.stop().finally(() => process.exit(0));
      }
    }, 2000).unref();
  }
}

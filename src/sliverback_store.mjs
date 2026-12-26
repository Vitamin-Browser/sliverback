#!/usr/bin/env node
/**
 * Sliverback Site Store, Snapshot Capture, 3-Way AST Rebase, & Live Override Publisher.
 *
 * Manages `~/.sliverback/sites/<site_key>/` (overridable via `SLIVERBACK_HOME`) so any coding agent
 * can treat ANY live website as a standard Git repository:
 *   `git clone sliverback://https/example.com/app my-app`
 *   `git fetch origin`   -> fetches latest live website deploy onto `origin/upstream`
 *   `git push origin main` -> rebuilds + AST-checks + publishes live browser overrides atomically!
 */

import { resolveDaemonUrl, sliverbackOwnerHeaders } from './daemon_client.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHtmlAssets, isAllowedAssetOrigin } from './html_assets.mjs';
import { ingestLiveUrl } from './live_site_ingestor.mjs';
import { threeWayAstMerge } from './ast_three_way_merge.mjs';
import { normalizeJs, applyJsManifest, buildShippedMap } from '@vitamin-browser/js-ast';
import { normalizeCapturedScript, normalizeWarning } from './capture_normalizer.mjs';
import { buildSymbolTableAndAgentsMd, integrateAgentPush, runPrePushVerificationGate } from './reverse_splice_engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

export function getSliverbackHome(overrideDir = null) {
  return path.resolve(overrideDir || process.env.SLIVERBACK_HOME || path.join(os.homedir(), '.sliverback'));
}

/**
 * Resolve Sliverback auth token from explicit argument, environment variables
 * (`SLIVERBACK_AUTH_TOKEN` / `SLIVERBACK_DAEMON_TOKEN`), or on-disk token files
 * (`~/.sliverback/auth.token` / `daemon.token`).
 */
export function resolveSliverbackAuthToken(storeDir = null, explicitToken = '') {
  const direct = String(explicitToken || process.env.SLIVERBACK_AUTH_TOKEN || process.env.SLIVERBACK_DAEMON_TOKEN || '').trim();
  if (direct) return direct;
  const home = process.env.SLIVERBACK_AUTH_HOME || getSliverbackHome(storeDir);
  for (const fname of ['auth.token', 'daemon.token']) {
    const p = path.join(home, fname);
    try {
      if (fs.existsSync(p)) {
        const tok = fs.readFileSync(p, 'utf8').trim();
        if (tok) return tok;
      }
    } catch {}
  }
  return '';
}

export function ensurePrivateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
}

function sanitizeOwnerSegment(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64) || 'custom';
}

/**
 * Resolve an explicit profile / container scoped store directory.
 * When both `profileId` and `containerId` are absent or default (`'default'` / `'firefox-default'`),
 * returns `baseStoreDir` (via `getSliverbackHome`) unchanged for 100% backwards compatibility.
 * When a non-default profile or Firefox container (e.g. `firefox-container-1`) is passed,
 * cleanly partitions under `<baseStoreDir>/owners/<sanitizedOwnerId>/` with `0700` permissions.
 */
export function resolveOwnerStoreDir(
  baseStoreDir = null,
  { profileId = '', containerId = '', create = true } = {}
) {
  const baseHome = getSliverbackHome(baseStoreDir);
  const normProfile = String(profileId || '').trim();
  const normContainer = String(containerId || '').trim();
  const isDefaultProfile = !normProfile || normProfile === 'default';
  const isDefaultContainer = !normContainer || normContainer === 'default' || normContainer === 'firefox-default';
  if (isDefaultProfile && isDefaultContainer) {
    return baseHome;
  }
  const parts = [];
  if (!isDefaultProfile) parts.push(`p_${sanitizeOwnerSegment(normProfile)}`);
  if (!isDefaultContainer) parts.push(`c_${sanitizeOwnerSegment(normContainer)}`);
  const sanitizedOwnerId = parts.join('__');
  const ownersRoot = path.join(baseHome, 'owners');
  const ownerDir = path.join(ownersRoot, sanitizedOwnerId);
  if (!path.resolve(ownerDir).startsWith(path.resolve(ownersRoot) + path.sep)) {
    throw new TypeError('Invalid owner store partition.');
  }
  if (create) {
    ensurePrivateDirectory(ownersRoot);
    ensurePrivateDirectory(ownerDir);
  }
  return ownerDir;
}

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

/**
 * Normalize a page URL into `{ url, host, pathname }` for per-page UX rule matching.
 */
export function normalizePageUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return { url: '', host: '', pathname: '' };
  if (s.startsWith('/')) {
    const [pathname] = s.split(/[?#]/);
    const cleanPath = pathname.replace(/\/+$/, '') || '/';
    return { url: cleanPath + s.slice(pathname.length), host: '', pathname: cleanPath };
  }
  try {
    const u = new URL(s);
    const normPath = u.pathname.replace(/\/+$/, '') || '/';
    return {
      url: `${u.origin}${normPath}${u.search}${u.hash}`,
      host: u.hostname.toLowerCase(),
      pathname: normPath,
    };
  } catch {
    return { url: s, host: '', pathname: '' };
  }
}

/**
 * Check whether a `page`-scoped rule applies to `targetUrl`.
 * Backward-compatible:
 *  - If `targetUrl` is empty, matches all rules.
 *  - If the rule has no `page_pathname` and no `page_url`, matches all URLs on the siteKey.
 */
export function matchesPageRule(rule, targetUrl = '') {
  if (!targetUrl) return true;
  if (!rule || typeof rule !== 'object') return false;
  const target = normalizePageUrl(targetUrl);
  if (!target.pathname) return false;
  if (rule.page_url_exact) return normalizePageUrl(rule.page_url).url === target.url;

  const ruleNorm = rule.page_pathname
    ? {
        host: String(rule.page_host || '').toLowerCase() || (rule.page_url ? normalizePageUrl(rule.page_url).host : ''),
        pathname: String(rule.page_pathname).replace(/\/+$/, '') || '/',
      }
    : rule.page_url
      ? normalizePageUrl(rule.page_url)
      : null;

  if (!ruleNorm || !ruleNorm.pathname) return true;
  if (ruleNorm.host && target.host && ruleNorm.host !== target.host) return false;
  return ruleNorm.pathname === target.pathname;
}

function siteUpdateInProgress() {
  return Object.assign(new Error('This workspace is being updated. Try again.'), { code: 'site_update_in_progress', statusCode: 409 });
}

// Keep capture, publish, rollback, and purge from replacing one another's history.
export function withSiteHistoryLock(siteKey, storeDir, action) {
  if (!isSiteKey(siteKey)) throw new TypeError('Invalid Sliverback site key.');
  const lockDir = path.join(getSliverbackHome(storeDir), 'site-locks');
  ensurePrivateDirectory(lockDir);
  const lock = path.join(lockDir, crypto.createHash('sha256').update(siteKey.toLowerCase()).digest('hex'));
  const candidate = `${lock}.${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
  fs.writeFileSync(candidate, String(process.pid), { flag: 'wx', mode: 0o600 });
  let acquired = false;
  try {
    try {
      fs.linkSync(candidate, lock);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let ownerText;
      try {
        ownerText = fs.readFileSync(lock, 'utf8');
      } catch (readError) {
        // The holder finished between the two calls.
        if (readError.code !== 'ENOENT') throw readError;
        throw siteUpdateInProgress();
      }
      const owner = Number(ownerText);
      if (!Number.isSafeInteger(owner) || owner < 1) throw error;
      try {
        process.kill(owner, 0);
      } catch (probeError) {
        if (probeError.code !== 'ESRCH') throw error;
        if (fs.readFileSync(lock, 'utf8') !== String(owner)) throw error;
        fs.unlinkSync(lock);
        fs.linkSync(candidate, lock);
        acquired = true;
      }
      if (!acquired) {
        throw siteUpdateInProgress();
      }
    }
    acquired = true;
    return action();
  } finally {
    if (acquired) fs.unlinkSync(lock);
    fs.unlinkSync(candidate);
  }
}

export function resolvePublicationPaths(siteDir, history) {
  const id = history?.live_publication;
  if (id === undefined || id === 'legacy') {
    return { workspace: path.join(siteDir, 'workspace'), manifest: path.join(siteDir, 'live_override', 'overrides.json') };
  }
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return null;
  const revisionDir = path.join(siteDir, 'publications', id);
  return { workspace: path.join(revisionDir, 'workspace'), manifest: path.join(revisionDir, 'overrides', 'overrides.json') };
}

export function setSiteEnabled(siteKey, enabled, { storeDir = null } = {}) {
  const siteDir = getSiteDir(siteKey, storeDir);
  return withSiteHistoryLock(siteKey, storeDir, () => {
    const history = loadSiteHistory(siteKey, storeDir);
    if (!history) return { ok: false, error: 'site_not_found' };
    const enabledState = Boolean(enabled);
    writeJsonAtomic(path.join(siteDir, 'history.json'), { ...history, enabled: enabledState });
    const manifest = resolvePublicationPaths(siteDir, history)?.manifest;
    return { ok: true, siteKey, enabled: enabledState, updatedOverrides: Boolean(manifest && fs.existsSync(manifest)) };
  });
}

/**
 * Parse a `sliverback://` Git remote URL into a real HTTP(S) target URL and safe siteKey.
 * Examples:
 *   sliverback://http/127.0.0.1:8080/          -> http://127.0.0.1:8080/
 *   sliverback://https/app.example.com/dash    -> https://app.example.com/dash
 *   sliverback://example.com/                  -> https://example.com/
 */
export function parseSliverbackUrl(rawUrl, { storeDir = null } = {}) {
  let s = String(rawUrl || '').trim();
  if (s.startsWith('sliverback::')) s = s.slice('sliverback::'.length);
  if (s.startsWith('sliverback://')) s = s.slice('sliverback://'.length);

  let targetUrl;
  const scheme = s.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (scheme && !/^https?$/i.test(scheme[1])) {
    throw new TypeError(`Unsupported URL scheme "${scheme[1]}:" (only http and https sites can be cloned).`);
  }
  if (/^https?:\/\//i.test(s)) {
    targetUrl = s;
  } else if (/^https?\//i.test(s)) {
    const slash = s.indexOf('/');
    const scheme = s.slice(0, slash).toLowerCase();
    targetUrl = `${scheme}://${s.slice(slash + 1)}`;
  } else {
    // Local dev servers rarely speak TLS: default bare loopback hosts to http.
    targetUrl = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(s) ? `http://${s}` : `https://${s}`;
  }
  let u;
  try {
    u = new URL(targetUrl);
  } catch {
    throw new TypeError(`Not a valid URL: ${String(rawUrl)}`);
  }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) {
    throw new TypeError('Expected an HTTP(S) URL without embedded credentials.');
  }
  if (!/^(?:[a-z0-9-]+\.)*[a-z0-9-]+\.?$|^\[[0-9a-f:.]+\]$/i.test(u.hostname)) {
    throw new TypeError(`Not a valid host name: ${u.hostname}`);
  }
  const hostPort = u.port ? `${u.hostname}_${u.port}` : u.hostname;
  const pathSlug = u.pathname.replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40);
  const legacyKey = (pathSlug ? `${hostPort}__${pathSlug}` : hostPort).toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
  const hash = crypto.createHash('sha256').update(u.href).digest('hex').slice(0, 24);
  let siteKey = `${legacyKey.slice(0, 120)}--${hash}`;
  if (!loadSiteHistory(siteKey, storeDir) && loadSiteHistory(legacyKey, storeDir)?.url === u.href) {
    siteKey = legacyKey;
  }
  return {
    targetUrl: u.toString(),
    origin: u.origin,
    hostname: u.hostname.toLowerCase(),
    siteKey,
  };
}

export function isSiteKey(siteKey) {
  return typeof siteKey === 'string' && /^[a-z0-9_][a-z0-9._-]{0,254}$/i.test(siteKey);
}

export function getSiteDir(siteKey, storeDir = null) {
  if (!isSiteKey(siteKey)) throw new TypeError('Invalid Sliverback site key.');
  return path.join(getSliverbackHome(storeDir), 'sites', siteKey);
}

function persistSiteSourcemaps(siteDir, sourcemapsByPath = {}) {
  const smDir = path.join(siteDir, 'sourcemaps');
  const entries = Object.entries(sourcemapsByPath || {}).filter(([, sm]) => sm && typeof sm === 'object');
  if (entries.length === 0) return;
  fs.mkdirSync(smDir, { recursive: true });
  for (const [vp, sm] of entries) {
    const cleanVp = String(vp).replace(/^\/+/, '').replace(/\.\./g, '_');
    const serialized = JSON.stringify(sm, null, 2);
    const fullMapPath = path.join(smDir, `${cleanVp}.map`);
    fs.mkdirSync(path.dirname(fullMapPath), { recursive: true });
    fs.writeFileSync(fullMapPath, serialized, { encoding: 'utf8', mode: 0o600 });
  }
}

function clampAssetSegment(seg, isLast, suffix) {
  const clean = String(seg || '').replace(/[^a-zA-Z0-9._-]/g, '_');
  const maxLen = isLast ? 100 : 80;
  if (clean.length <= maxLen) return clean;
  const h = crypto.createHash('sha256').update(seg).digest('hex').slice(0, 12);
  if (isLast && suffix && clean.endsWith(suffix)) {
    const stem = clean.slice(0, -suffix.length);
    return `${stem.slice(0, 48)}--${h}${suffix}`;
  }
  return `${clean.slice(0, 48)}--${h}`;
}

function assetVirtualPath(url, base, prefix, claimedPaths) {
  const isStyle = prefix === 'styles' || prefix.endsWith('/styles');
  const rawName = url.pathname.replace(/^\/+/, '').replace(/\.\./g, '_') || (isStyle ? 'site.css' : 'script.js');
  const rawExt = path.posix.extname(rawName);
  const normalized = isStyle
    ? (rawExt.toLowerCase() === '.css' ? rawName : `${rawName}.css`)
    : (/\.(?:m?js|jsx)$/i.test(rawExt) ? rawName.replace(/\.min\.js$/i, '.js') : `${rawName}.js`);
  const suffix = path.posix.extname(normalized);
  const parts = normalized.split('/').filter(Boolean);
  let clamped = parts.map((seg, i) => clampAssetSegment(seg, i === parts.length - 1, suffix)).join('/');
  const identity = crypto.createHash('sha256').update(url.href).digest('hex').slice(0, 12);
  if (clamped.length > 160) {
    const leaf = parts[parts.length - 1] || (isStyle ? 'site.css' : 'script.js');
    clamped = `long/${clampAssetSegment(leaf, true, suffix)}`;
  }
  const initial = `${prefix}/${clamped}`;
  const result = url.search || url.origin !== base.origin || claimedPaths.has(initial)
    ? `${initial.slice(0, -suffix.length)}--${identity}${suffix}`
    : initial;
  claimedPaths.add(result);
  return result;
}

// Many CDNs/WAFs reject Node's default `undici` user agent outright.
const CAPTURE_HEADERS = {
  'User-Agent': process.env.SLIVERBACK_USER_AGENT ||
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Sliverback',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function fastHttpSnapshot(targetUrl, { includeHosts = [], includeSubdomains = true } = {}) {
  let resp;
  try {
    resp = await fetch(targetUrl, {
      headers: { ...CAPTURE_HEADERS, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    const cause = error?.cause?.code || error?.cause?.message || error?.message || String(error);
    throw new Error(`Could not fetch ${targetUrl}: ${error?.name === 'TimeoutError' ? 'timed out after 15s' : cause}`);
  }
  if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${targetUrl}`);
  const html = await resp.text();
  const assets = getHtmlAssets(html);
  const documentUrl = new URL(resp.url || targetUrl);
  let base = documentUrl;
  if (assets.baseHref !== null) {
    try { base = new URL(assets.baseHref, documentUrl); } catch {}
  }
  const scripts = [];
  const styles = [];
  const inlineScripts = {};
  const warnings = [];
  const assetMap = { [targetUrl]: 'index.html' };
  const claimed = new Set();
  const resources = new Map();
  function readAsset(ref) {
    const url = new URL(ref, base);
    url.hash = '';
    if (!['http:', 'https:'].includes(url.protocol)) return [url.href, null];
    if (!isAllowedAssetOrigin(url.href, documentUrl.href, { includeHosts, includeSubdomains })) {
      return [url.href, null];
    }
    if (!resources.has(url.href)) {
      resources.set(url.href, fetch(url, { headers: CAPTURE_HEADERS, signal: AbortSignal.timeout(10000) }).then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.text();
      }).catch((error) => {
        warnings.push({ url: url.href, reason: error.message });
        return null;
      }));
    }
    return [url.href, resources.get(url.href)];
  }
  const styleRefs = assets.styles.map((ref) => {
    try { return readAsset(ref); } catch { return [ref, null]; }
  });
  const scriptRefs = assets.scripts.map((script) => {
    try { return script.src !== undefined ? readAsset(script.src) : null; } catch { return [script.src, null]; }
  });
  for (const [url, pending] of styleRefs) {
    if (assetMap[url]) continue;
    const code = await pending;
    if (code === null) continue;
    const virtualPath = assetVirtualPath(new URL(url), documentUrl, 'styles', claimed);
    assetMap[url] = virtualPath;
    styles.push({ url, virtualPath, code });
  }
  for (const [idx, script] of assets.scripts.entries()) {
    const ref = scriptRefs[idx];
    const srcUrl = ref?.[0];
    if (srcUrl && assetMap[srcUrl]) continue;
    const code = ref ? await ref[1] : script.code;
    if (!code?.trim()) continue;
    const safePath = ref
      ? assetVirtualPath(new URL(srcUrl), documentUrl, 'src', claimed)
      : `src/inline/script_${idx}.js`;
    try {
      // Every script is normalized, whatever its size; one that cannot be is kept as shipped and reported.
      let normalized = null;
      try {
        normalized = await normalizeCapturedScript({ code, filename: safePath });
      } catch (error) {
        warnings.push(normalizeWarning({ url: srcUrl, path: safePath, error }));
      }
      scripts.push(normalized ? {
        url: srcUrl,
        virtualPath: safePath,
        raw_code: code,
        code: normalized.code,
        sourcemap: normalized.sourcemap,
        manifest: { bindings: normalized.preRenames, provenance: 'deterministic-prename', formal_score: 1.0 },
      } : {
        url: srcUrl,
        virtualPath: safePath,
        raw_code: code,
        code,
        sourcemap: null,
        manifest: { bindings: {}, provenance: 'shipped-not-normalized', formal_score: 1.0 },
      });
      if (srcUrl) assetMap[srcUrl] = safePath;
      else inlineScripts[safePath] = idx;
    } catch (error) {
      warnings.push({ url: srcUrl || targetUrl, reason: error.message });
    }
  }

  return { html, scripts, styles, inlineScripts, assetMap, warnings };
}

/**
 * Capture a live website into virtual editable source files and record an immutable snapshot revision
 * in `~/.sliverback/sites/<siteKey>/`, complete with `AGENTS.md`, `.sliverback/symbol_table.json`,
 * and byte-exact `raw_assets/` backups for Mode A Surgical Reverse-Mapped Splicing!
 */
export async function captureSiteSnapshot(
  rawUrl,
  {
    storeDir = null,
    useChrome = process.env.SLIVERBACK_NO_CHROME !== '1',
    exploreLazy = false,
    waitMs = 500,
    manifestsByPath = null,
    privilegedSnapshot = null,
    includeHosts = undefined,
    includeSubdomains = true,
    layout = 'auto',
    speculative = false,
  } = {}
) {
  const distSrcLayout = layout === 'dist_src' || privilegedSnapshot?.layout === 'dist_src';
  const parsed = parseSliverbackUrl(rawUrl, { storeDir });
  const existingHistBefore = loadSiteHistory(parsed.siteKey, storeDir);
  const effectiveIncludeHosts = includeHosts !== undefined
    ? (Array.isArray(includeHosts) ? includeHosts : String(includeHosts || '').split(',')).map((h) => String(h || '').trim()).filter(Boolean)
    : (Array.isArray(existingHistBefore?.include_hosts) ? existingHistBefore.include_hosts : []);
  const siteDir = getSiteDir(parsed.siteKey, storeDir);
  ensurePrivateDirectory(path.dirname(siteDir));
  ensurePrivateDirectory(siteDir);
  const directoryIdentity = fs.statSync(siteDir, { bigint: true });

  const files = {};
  const assetMap = {};
  const rawByPath = {};
  const rawByUrl = {};
  const collectedManifests = {};
  const sourcemapsByPath = {};
  let captureMethod = 'http';
  let liveMeta = {};
  const wasmTargets = {};
  const claimedScriptPaths = new Set();

  // 0. Zero-CDP Auth-Gated Privileged Browser Snapshot (from browser extension capture)
  if (privilegedSnapshot && typeof privilegedSnapshot === 'object' && (privilegedSnapshot.html || (privilegedSnapshot.scripts || []).length > 0)) {
    captureMethod = privilegedSnapshot.browser === 'vitamin-chromagnon' ? 'vitamin_chromagnon_capture' : 'vitamin_wolf_privileged';
    const base = new URL(parsed.targetUrl);
    const htmlVp = distSrcLayout ? 'dist/index.html' : 'index.html';
    if (privilegedSnapshot.html) {
      files[htmlVp] = String(privilegedSnapshot.html);
      assetMap[parsed.targetUrl] = htmlVp;
      rawByUrl[parsed.targetUrl] = files[htmlVp];
    }
    const claimedPrivStyles = new Set();
    const styleRoot = distSrcLayout ? 'src/styles' : 'styles';
    for (const st of privilegedSnapshot.styles || []) {
      const rawHref = st?.url || st?.href || '';
      if (!rawHref || typeof st?.code !== 'string') continue;
      try {
        const absUrl = new URL(rawHref, base).toString();
        if (assetMap[absUrl]) continue;
        const vp = assetVirtualPath(new URL(absUrl), base, styleRoot, claimedPrivStyles);
        files[vp] = st.code;
        assetMap[absUrl] = vp;
        rawByUrl[absUrl] = st.code;
      } catch {}
    }
    let shotPath = null;
    if (typeof privilegedSnapshot.screenshotDataUrl === 'string' && privilegedSnapshot.screenshotDataUrl.startsWith('data:image/png;base64,')) {
      shotPath = path.join(siteDir, 'latest_screenshot.png');
      fs.writeFileSync(shotPath, Buffer.from(privilegedSnapshot.screenshotDataUrl.slice('data:image/png;base64,'.length), 'base64'), { mode: 0o600 });
    }
    const shadows = Array.isArray(privilegedSnapshot.shadows) ? privilegedSnapshot.shadows : [];
    const cssomRules = Array.isArray(privilegedSnapshot.cssomRules) ? privilegedSnapshot.cssomRules : [];
    const wasmHints = Array.isArray(privilegedSnapshot.wasmHints) ? privilegedSnapshot.wasmHints : [];
    for (const hint of wasmHints) {
      try {
        const url = new URL(hint, base);
        const file = path.posix.basename(url.pathname);
        if (file.endsWith('.wasm')) wasmTargets[`src/wasm/${file.slice(0, -5)}`] = { url: url.href };
      } catch {}
    }
    liveMeta = {
      captureMethod,
      title: privilegedSnapshot.title || '',
      screenshot_path: shotPath,
      live_ui: {
        closed_shadow_roots: shadows.length,
        shadows: shadows.slice(0, 30),
        cssom_rules_count: cssomRules.length,
        cssom_sample: cssomRules.slice(0, 30),
        wasm_hints: wasmHints,
      },
    };
    let inlineIdx = 0;
    const inlineSlots = {};
    const healStatusBundles = {};
    const scriptRoot = distSrcLayout ? 'dist' : 'src';
    // The actor concatenates top-frame scripts before child-frame scripts and caps
    // individual inline previews. Match against the complete captured top document.
    const topScripts = files[htmlVp] ? getHtmlAssets(files[htmlVp]).scripts : [];
    for (let i = 0; i < (privilegedSnapshot.scripts || []).length; i++) {
      const sc = privilegedSnapshot.scripts[i];
      let rawCode = '';
      let srcUrl = '';
      let vp = '';
      if (sc && sc.inline && sc.code) {
        rawCode = String(sc.code);
        vp = `${scriptRoot}/inline_${inlineIdx++}.js`;
        const expectedLength = Number.isInteger(sc.length) ? sc.length : rawCode.length;
        const slot = topScripts.findIndex((script, ordinal) =>
          script.inlineOrdinal === inlineIdx - 1 && script.src === undefined &&
          script.code.length === expectedLength && script.code.startsWith(rawCode));
        if (slot >= 0) {
          inlineSlots[vp] = slot;
          rawCode = topScripts[slot].code;
        }
      } else if (sc && sc.src) {
        try {
          srcUrl = new URL(sc.src, base).toString();
          if (assetMap[srcUrl]) continue;
          vp = assetVirtualPath(new URL(srcUrl), base, scriptRoot, claimedScriptPaths);
          if (sc.code) {
            rawCode = String(sc.code);
          } else {
            const sr = await fetch(srcUrl, { signal: AbortSignal.timeout(10000) });
            if (sr.ok) rawCode = await sr.text();
          }
        } catch {}
      }
      if (!rawCode || !vp) continue;
      if (distSrcLayout) {
        // In `dist_src` layout, `dist/` holds the untouched raw shipped bundle (never conflated with
        // healed readable source in `src/`). SourceMedic populates `src/` exclusively with healed modules.
        files[vp] = rawCode;
        rawByPath[vp] = rawCode;
        collectedManifests[vp] = {
          bindings: {},
          prop_renames: {},
          classes: {},
          provenance: 'raw-dist-capture',
          formal_score: 1.0,
        };
        healStatusBundles[vp] = {
          status: 'pending',
          url: srcUrl || null,
          inline: Boolean(sc?.inline),
          sizeBytes: Buffer.byteLength(rawCode, 'utf8'),
          contentHash: crypto.createHash('sha256').update(rawCode).digest('hex'),
          modules: [],
        };
        if (srcUrl) {
          assetMap[srcUrl] = vp;
          rawByUrl[srcUrl] = rawCode;
        }
        continue;
      }
      const extMf = manifestsByPath?.[vp];
      let outCode = rawCode;
      let outSm = null;
      let mergedBindings = { ...(extMf?.bindings || {}) };
      let notNormalized = false;
      try {
        const normalized = await normalizeCapturedScript({
          code: rawCode,
          filename: vp,
          bindings: extMf?.bindings || {},
          applyOptions: {
            propRenames: extMf?.prop_renames || {},
            cssRenames: extMf?.classes || {},
            closureMode: Boolean(extMf?.closure_mode || Object.keys(extMf?.prop_renames || {}).length > 0),
          },
        });
        mergedBindings = normalized.bindings;
        outCode = normalized.code;
        outSm = normalized.sourcemap;
      } catch (error) {
        notNormalized = true;
        outCode = rawCode;
        (liveMeta.capture_warnings ||= []).push(normalizeWarning({ url: srcUrl, path: vp, error }));
      }
      files[vp] = outCode;
      if (outSm) {
        sourcemapsByPath[vp] = outSm;
      }
      rawByPath[vp] = rawCode;
      collectedManifests[vp] = {
        bindings: mergedBindings,
        prop_renames: extMf?.prop_renames || {},
        classes: extMf?.classes || {},
        provenance: extMf ? (extMf.provenance || 'sourcemedic-athelas-26b') : (notNormalized ? 'shipped-not-normalized' : 'vitamin-wolf-privileged'),
        formal_score: extMf?.formal_score ?? 1.0,
      };
      if (srcUrl) {
        assetMap[srcUrl] = vp;
        rawByUrl[srcUrl] = rawCode;
      }
    }
    if (Object.keys(inlineSlots).length) {
      files['.sliverback/inline_scripts.json'] = JSON.stringify(inlineSlots, null, 2) + '\n';
    }
    if (distSrcLayout && Object.keys(healStatusBundles).length) {
      files['.sliverback/heal_status.json'] = JSON.stringify({
        layout: 'dist_src',
        updatedAt: new Date().toISOString(),
        bundles: healStatusBundles,
      }, null, 2) + '\n';
    }
  }

  if (Object.keys(files).length === 0 && useChrome) {
    try {
      const shotPath = path.join(siteDir, 'latest_screenshot.png');
      const site = await ingestLiveUrl(parsed.targetUrl, {
        waitMs,
        exploreLazy,
        screenshotOut: shotPath,
        includeHosts: effectiveIncludeHosts,
        includeSubdomains,
      });
      if (site && site.ok) {
        captureMethod = 'chrome_cdp';
        liveMeta = { stats: site.stats, live_ui: site.live_ui, screenshot_path: site.screenshot_path,
          ...(site.warnings?.length ? { capture_warnings: [...site.warnings] } : {}) };
        // Fetch root HTML so index.html is always editable too
        try {
          const hr = await fetch(parsed.targetUrl);
          if (hr.ok) {
            files['index.html'] = await hr.text();
            assetMap[parsed.targetUrl] = 'index.html';
            rawByUrl[parsed.targetUrl] = files['index.html'];
          }
        } catch {}

        // Stylesheets captured by live ingestor (or referenced from root HTML)
        const claimedStylePaths = new Set();
        for (const st of site.stylesheets || []) {
          if (!st?.url || typeof st.code !== 'string') continue;
          try {
            if (assetMap[st.url]) continue;
            const vp = assetVirtualPath(new URL(st.url), new URL(parsed.targetUrl), 'styles', claimedStylePaths);
            files[vp] = st.code;
            assetMap[st.url] = vp;
            rawByUrl[st.url] = st.code;
          } catch {}
        }

        // Native source maps (0 LLM cost!)
        for (const nf of site.native_files || []) {
          const vp = String(nf.virtualPath || '').replace(/^\/+/, '').replace(/\.\./g, '_');
          if (vp && nf.code) {
            files[vp] = nf.code;
            collectedManifests[vp] = { bindings: {}, provenance: 'native-sourcemap', formal_score: 1.0 };
          }
        }
        // First-party modules (pre-normalized & pre-named deterministically; SourceMedic CLI can enrich with Athelas 26B!)
        for (let i = 0; i < (site.first_party_modules || []).length; i++) {
          const m = site.first_party_modules[i];
          const srcUrl = m.url || m.source_url || '';
          let vp = `src/${String(m.id || `mod_${i}`).replace(/[^A-Za-z0-9_./-]+/g, '_')}.js`;
          if (srcUrl) {
            try {
              if (assetMap[srcUrl]) continue;
              vp = assetVirtualPath(new URL(srcUrl), new URL(parsed.targetUrl), 'src', claimedScriptPaths);
            } catch {}
          }
          const extMf = manifestsByPath?.[vp];
          let mergedBindings = { ...(extMf?.bindings || {}) };
          let notNormalized = false;
          try {
            const normalized = await normalizeCapturedScript({
              code: m.code || '',
              filename: vp,
              bindings: extMf?.bindings || {},
              applyOptions: {
                propRenames: extMf?.prop_renames || {},
                cssRenames: extMf?.classes || {},
                closureMode: Boolean(extMf?.closure_mode || Object.keys(extMf?.prop_renames || {}).length > 0),
              },
            });
            mergedBindings = normalized.bindings;
            files[vp] = normalized.code;
            if (normalized.sourcemap) sourcemapsByPath[vp] = normalized.sourcemap;
          } catch (error) {
            notNormalized = true;
            files[vp] = m.code || '';
            (liveMeta.capture_warnings ||= []).push(normalizeWarning({ url: srcUrl, path: vp, error }));
          }
          rawByPath[vp] = m.code || '';
          collectedManifests[vp] = {
            bindings: mergedBindings,
            prop_renames: extMf?.prop_renames || {},
            classes: extMf?.classes || {},
            provenance: extMf ? (extMf.provenance || 'sourcemedic-athelas-26b') : (notNormalized ? 'shipped-not-normalized' : 'deterministic-prename'),
            formal_score: extMf?.formal_score ?? 1.0,
          };
          if (srcUrl) {
            assetMap[srcUrl] = vp;
            rawByUrl[srcUrl] = m.code || '';
          }
        }
        // Captured WebAssembly modules
        for (const wm of site.wasm_modules || []) {
          const wBase = path.basename(wm.filename || 'module.wasm', '.wasm');
          if (wm.url) wasmTargets[`src/wasm/${wBase}`] = { url: wm.url, sha256: wm.sha256 };
          if (wm.ok && wm.decompiled_code) {
            const wPath = `src/wasm/${wBase}.wasm.c`;
            files[wPath] = wm.decompiled_code;
            if (wm.url) assetMap[wm.url] = wPath;
          }
        }
      }
    } catch {
      captureMethod = 'http_fallback';
    }
  }

  if (Object.keys(files).length === 0) {
    const snap = await fastHttpSnapshot(parsed.targetUrl, { includeHosts: effectiveIncludeHosts, includeSubdomains });
    files['index.html'] = snap.html;
    rawByUrl[parsed.targetUrl] = snap.html;
    Object.assign(assetMap, snap.assetMap);
    for (const style of snap.styles) {
      files[style.virtualPath] = style.code;
      rawByUrl[style.url] = style.code;
    }
    if (Object.keys(snap.inlineScripts).length) {
      files['.sliverback/inline_scripts.json'] = JSON.stringify(snap.inlineScripts, null, 2) + '\n';
    }
    if (snap.warnings.length) liveMeta.capture_warnings = snap.warnings;
    for (const sc of snap.scripts) {
      const extMf = manifestsByPath?.[sc.virtualPath];
      if (extMf) {
        const mergedBindings = { ...(sc.manifest?.bindings || {}), ...(extMf.bindings || {}) };
        try {
          const normalized = await normalizeCapturedScript({
            code: sc.raw_code,
            filename: sc.virtualPath,
            prename: false,
            bindings: mergedBindings,
            applyOptions: {
              propRenames: extMf.prop_renames || {},
              cssRenames: extMf.classes || {},
              closureMode: Boolean(extMf.closure_mode || Object.keys(extMf.prop_renames || {}).length > 0),
            },
          });
          files[sc.virtualPath] = normalized.applied ? normalized.code : sc.code;
          if (normalized.sourcemap) sourcemapsByPath[sc.virtualPath] = normalized.sourcemap;
        } catch (error) {
          files[sc.virtualPath] = sc.code;
          (liveMeta.capture_warnings ||= []).push(normalizeWarning({ url: sc.url, path: sc.virtualPath, error }));
        }
        collectedManifests[sc.virtualPath] = {
          bindings: mergedBindings,
          prop_renames: extMf.prop_renames || {},
          classes: extMf.classes || {},
          provenance: extMf.provenance || 'sourcemedic-athelas-26b',
          formal_score: extMf.formal_score ?? 1.0,
        };
      } else {
        files[sc.virtualPath] = sc.code;
        if (sc.sourcemap) {
          sourcemapsByPath[sc.virtualPath] = sc.sourcemap;
        }
        collectedManifests[sc.virtualPath] = sc.manifest || { bindings: {}, provenance: 'deterministic-prename', formal_score: 1.0 };
      }
      rawByPath[sc.virtualPath] = sc.raw_code;
      if (sc.url) rawByUrl[sc.url] = sc.raw_code;
    }
  }

  const currentDirectory = fs.statSync(siteDir, { bigint: true, throwIfNoEntry: false });
  if (!currentDirectory || currentDirectory.ino !== directoryIdentity.ino ||
      currentDirectory.dev !== directoryIdentity.dev || currentDirectory.birthtimeNs !== directoryIdentity.birthtimeNs) {
    throw new Error('The local workspace was removed during capture.');
  }

  // Persist raw original production assets for Mode A Surgical Reverse-Mapped Splicing!
  const rawDir = path.join(siteDir, 'raw_assets');
  fs.mkdirSync(rawDir, { recursive: true });
  const rawAssetPathsByUrl = {};
  for (const [assetUrl, rawContent] of Object.entries(rawByUrl)) {
    const fname = rawAssetFileName(assetUrl, rawContent);
    writeRawAsset(path.join(rawDir, fname), rawContent);
    rawAssetPathsByUrl[assetUrl] = fname;
  }

  const originMeta = {
    url: parsed.targetUrl,
    origin: parsed.origin,
    hostname: parsed.hostname,
    siteKey: parsed.siteKey,
    captureMethod,
    ...(effectiveIncludeHosts.length ? { includeHosts: effectiveIncludeHosts } : {}),
    capturedAt: new Date().toISOString(),
  };

  // Generate bidirectional `.sliverback/symbol_table.json` AND coding-agent `AGENTS.md`!
  const { symbolTable, agentsMd } = buildSymbolTableAndAgentsMd({
    originMeta,
    files,
    manifestsByPath: collectedManifests,
    assetMap,
    rawAssetPathsByUrl,
    uiSummary: liveMeta?.live_ui || {},
  });
  files['.sliverback/origin.json'] = JSON.stringify(originMeta, null, 2) + '\n';
  if (Object.keys(wasmTargets).length) {
    files['.sliverback/wasm_targets.json'] = JSON.stringify(wasmTargets, null, 2) + '\n';
  }
  files['.sliverback/asset_map.json'] = JSON.stringify(assetMap, null, 2) + '\n';
  files['.sliverback/symbol_table.json'] = JSON.stringify(symbolTable, null, 2) + '\n';
  files['AGENTS.md'] = agentsMd;
  // The map for each shipped script itself (generated: the shipped bytes), served for its live URL.
  for (const [assetUrl, vp] of Object.entries(assetMap)) {
    const readableMap = sourcemapsByPath[vp];
    if (!/\.(?:m|c)?js$/i.test(vp) || typeof files[vp] !== 'string' || typeof rawByUrl[assetUrl] !== 'string' ||
        !readableMap || sourcemapsByPath[`${vp}.shipped`]) continue;
    try {
      let file = 'shipped.js';
      try { file = path.posix.basename(new URL(assetUrl).pathname) || file; } catch {}
      const built = buildShippedMap({ shipped: rawByUrl[assetUrl], file, modules: [{ path: vp, code: files[vp], map: readableMap }] });
      if (built.map && built.report.ok) sourcemapsByPath[`${vp}.shipped`] = built.map;
    } catch (error) {
      if (liveMeta && typeof liveMeta === "object") (liveMeta.capture_warnings ||= []).push({ url: assetUrl, reason: `shipped_source_map: ${error.message}` });
    }
  }
  for (const [vp, sm] of Object.entries(sourcemapsByPath)) {
    const cleanVp = String(vp).replace(/^\/+/, '').replace(/\.\./g, '_');
    files[`.sliverback/sourcemaps/${cleanVp}.map`] = JSON.stringify(sm, null, 2) + '\n';
  }
  persistSiteSourcemaps(siteDir, sourcemapsByPath);

  // Content-addressed deterministic snapshot revision hash (excluding timestamp/rev in origin.json)
  const hashObj = {};
  for (const k of Object.keys(files).sort()) {
    if (k === '.sliverback/origin.json') continue;
    hashObj[k] = files[k];
  }
  const contentHash = crypto.createHash('sha256').update(JSON.stringify(hashObj)).digest('hex').slice(0, 16);
  originMeta.rev = contentHash;
  files['.sliverback/origin.json'] = JSON.stringify(originMeta, null, 2) + '\n';
  const snapDir = path.join(siteDir, 'snapshots', contentHash);
  if (!fs.existsSync(snapDir)) {
    fs.mkdirSync(path.dirname(snapDir), { recursive: true });
    const staging = fs.mkdtempSync(path.join(path.dirname(snapDir), '.capture-'));
    try {
      for (const [rel, content] of Object.entries(files)) {
        const dst = path.join(staging, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, content, { encoding: 'utf8', mode: 0o600 });
      }
      try {
        fs.renameSync(staging, snapDir);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !fs.existsSync(snapDir)) throw error;
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  files['.sliverback/origin.json'] = fs.readFileSync(path.join(snapDir, '.sliverback', 'origin.json'), 'utf8');

  Object.assign(originMeta, JSON.parse(files['.sliverback/origin.json']));
  writeJsonAtomic(path.join(siteDir, 'latest_snapshot_meta.json'), {
    ...originMeta,
    ...liveMeta,
    lastObservedAt: new Date().toISOString(),
  });

  withSiteHistoryLock(parsed.siteKey, storeDir, () => {
    const identity = fs.statSync(siteDir, { bigint: true });
    if (identity.ino !== directoryIdentity.ino || identity.dev !== directoryIdentity.dev) {
      throw new Error('The local workspace was removed during capture.');
    }
    const history = loadSiteHistory(parsed.siteKey, storeDir) ||
      { siteKey: parsed.siteKey, enabled: true, snapshots: [], latest_upstream: null, latest_live_push: null };
    if (!history.snapshots.some((s) => s.rev === contentHash)) {
      history.snapshots.push({
        rev: contentHash, capturedAt: originMeta.capturedAt, captureMethod,
        fileCount: Object.keys(files).length, parent: history.latest_upstream,
      });
    }
    Object.assign(history, {
      url: parsed.targetUrl,
      latest_upstream: contentHash,
      asset_map: assetMap,
      raw_asset_paths: rawAssetPathsByUrl,
      ...(effectiveIncludeHosts.length || includeHosts !== undefined ? { include_hosts: effectiveIncludeHosts } : {}),
    });
    if (speculative) {
      if (!existingHistBefore) history.speculative = true;
    } else if (history.speculative) {
      delete history.speculative;
    }
    writeJsonAtomic(path.join(siteDir, 'history.json'), history);
  });

  return {
    ok: true,
    siteKey: parsed.siteKey,
    url: parsed.targetUrl,
    rev: contentHash,
    captureMethod,
    originMeta,
    files,
    assetMap,
    sourcemapsByPath,
    rawByPath,
    liveMeta,
    siteDir,
    cloneUrl: `sliverback://${parsed.targetUrl.replace(/^https?:\/\//i, (m) => m.slice(0, -3).toLowerCase() + '/')}`,
  };
}

function localFixtureHtml(originalDocument, origin) {
  if (typeof originalDocument?.html !== 'string' || origin.captureMethod !== 'vitamin_wolf_privileged') return null;
  try {
    const served = new URL(originalDocument.url);
    const captured = new URL(origin.url);
    served.hash = '';
    captured.hash = '';
    return served.protocol === 'http:' && served.hostname === '127.0.0.1' && served.href === captured.href
      ? originalDocument.html
      : null;
  } catch {
    return null;
  }
}

// Legacy native daemons cap inline previews. Recover only exact previews. For a
// trusted static fixture, also use the verified response for inline replay so
// the page's programs hydrate the original markup. The hydrated capture stays
// available as the immutable parent.
export function completePrivilegedInlineSnapshot(siteKey, rev, storeDir, originalDocument) {
  const files = loadSnapshotFiles(siteKey, rev, storeDir);
  const capturedHtml = files['index.html'];
  const modules = Object.keys(files).filter(p => /^src\/inline_\d+\.js$/.test(p));
  if (!capturedHtml || !modules.length) return rev;

  const meta = name => JSON.parse(files['.sliverback/' + name + '.json'] || '{}');
  const originalHtml = originalDocument ? localFixtureHtml(originalDocument, meta('origin')) : null;
  const inlineScriptIndex = files['.sliverback/inline_scripts.json'];
  if (inlineScriptIndex && (!originalHtml || originalHtml === capturedHtml)) return rev;
  const indexedSlots = inlineScriptIndex ? meta('inline_scripts') : null;

  const slots = getHtmlAssets(capturedHtml).scripts;
  const servedSlots = originalHtml && originalHtml !== capturedHtml ? getHtmlAssets(originalHtml).scripts : [];
  const symbols = servedSlots.length ? meta('symbol_table').files : null;
  const repaired = {}, manifests = {}, servedIndex = {};
  const sameProgram = (left, right) => left.replace(/\r\n?/g, '\n') === right.replace(/\r\n?/g, '\n');
  for (const file of modules) {
    const ordinal = Number(file.match(/inline_(\d+)/)[1]);
    const slot = indexedSlots ? slots[indexedSlots[file]] : slots.find(script => script.inlineOrdinal === ordinal);
    if (!slot?.code || slot.src !== undefined || slot.inlineOrdinal !== ordinal) continue;
    const raw = slot.code;
    const preview = !indexedSlots && raw.length > 48000 ? raw.slice(0,48000) : null;
    const captured = files[file];
    const matchedPreview = preview && (captured === preview || captured === normalizeJs(preview).code);
    if (matchedPreview) {
      repaired[file] = normalizeJs(raw).code;
      manifests[file] = {bindings:{}, provenance:'vitamin-wolf-privileged', formal_score:1};
    }

    const servedSlot = servedSlots.findIndex(script => script.inlineOrdinal === ordinal && script.src === undefined &&
      sameProgram(script.code, raw));
    if (servedSlot < 0) continue;
    let matched = Boolean(indexedSlots) || matchedPreview || captured === raw;
    if (!matched) {
      const normalized = normalizeJs(raw).code;
      const bindings = symbols?.[file]?.forward?.bindings || {};
      const projected = applyJsManifest(normalized, bindings, {virtualPath:file});
      matched = captured === normalized || (projected.ok && captured === projected.code);
    }
    if (matched) servedIndex[file] = servedSlot;
  }
  if (Object.keys(servedIndex).length) {
    repaired['index.html'] = originalHtml;
    repaired['.sliverback/inline_scripts.json'] = JSON.stringify(servedIndex, null, 2) + '\n';
  }
  if (!Object.keys(repaired).length) return rev;
  if (loadSiteHistory(siteKey,storeDir)?.latest_upstream !== rev) throw Error('Snapshot changed before inline source recovery');
  const next = createImmutableSnapshotRevision(siteKey,repaired,{storeDir,manifestsByPath:manifests,captureMethod:'vitamin_wolf_privileged'});
  if (!next.ok) throw Error('Inline source recovery failed: '+next.error);
  return next.rev;
}

/**
 * Create a NEW immutable content-addressed snapshot revision derived from the current
 * `latest_upstream` snapshot (NEVER mutating existing snapshot directories in place).
 */
export function createImmutableSnapshotRevision(
  siteKey,
  updatedFiles = {},
  {
    storeDir = null,
    manifestsByPath = {},
    sourcemapsByPath = {},
    captureMethod = 'sourcemedic_heal',
    agentsMdOverride = null,
    symbolTableOverride = null,
    extraAssetMap = null,
    extraRawAssetPaths = null,
    extraRoutes = null,
  } = {}
) {
  const siteDir = getSiteDir(siteKey, storeDir);
  const idxPath = path.join(siteDir, 'history.json');
  const history = loadSiteHistory(siteKey, storeDir);
  if (!history || !history.latest_upstream) {
    return { ok: false, error: 'snapshot_not_found' };
  }
  const prevRev = history.latest_upstream;
  const prevFiles = loadSnapshotFiles(siteKey, prevRev, storeDir);
  const nextFiles = { ...prevFiles };

  const writtenFiles = [];
  for (const [rel, content] of Object.entries(updatedFiles || {})) {
    if (typeof content !== 'string') continue;
    const normRel = String(rel).replace(/^\/+/, '');
    if (!normRel || normRel.includes('..')) continue;
    nextFiles[normRel] = content;
    writtenFiles.push(normRel);
  }

  let assetMap = { ...(history.asset_map || {}) };
  try {
    if (prevFiles['.sliverback/asset_map.json']) {
      assetMap = { ...assetMap, ...JSON.parse(prevFiles['.sliverback/asset_map.json']) };
    }
  } catch {}
  if (extraAssetMap && typeof extraAssetMap === 'object') {
    assetMap = { ...assetMap, ...extraAssetMap };
    nextFiles['.sliverback/asset_map.json'] = JSON.stringify(assetMap, null, 2) + '\n';
    writtenFiles.push('.sliverback/asset_map.json');
  }
  let prevOrigin = { url: history.url || '', origin: '', hostname: '', siteKey };
  try {
    if (prevFiles['.sliverback/origin.json']) {
      prevOrigin = { ...prevOrigin, ...JSON.parse(prevFiles['.sliverback/origin.json']) };
    }
  } catch {}
  let prevSymTab = {};
  try {
    if (prevFiles['.sliverback/symbol_table.json']) {
      prevSymTab = JSON.parse(prevFiles['.sliverback/symbol_table.json']);
    }
  } catch {}

  const originMeta = {
    ...prevOrigin,
    siteKey,
    url: prevOrigin.url || history.url || '',
    captureMethod,
    parent: prevRev,
    capturedAt: new Date().toISOString(),
  };

  // Merge prior symbol_table file entries with newly healed manifestsByPath
  const mergedManifests = {};
  for (const [vp, entry] of Object.entries(prevSymTab?.files || {})) {
    mergedManifests[vp] = {
      bindings: entry?.forward?.bindings || {},
      prop_renames: entry?.forward?.prop_renames || {},
      classes: entry?.forward?.classes || {},
      provenance: entry?.provenance || 'deterministic-prename',
      formal_score: entry?.formal_score ?? 1.0,
      summary: entry?.summary || '',
      ...(entry?.parent_asset_url ? { parent_asset_url: entry.parent_asset_url } : {}),
      ...(entry?.parent_virtual_path ? { parent_virtual_path: entry.parent_virtual_path } : {}),
      ...(Array.isArray(entry?.slots) ? { slots: entry.slots } : {}),
      ...(entry?.module_slot ? { module_slot: entry.module_slot } : {}),
      ...(entry?.heal_status ? { heal_status: entry.heal_status } : {}),
    };
  }
  for (const [vp, mf] of Object.entries(manifestsByPath || {})) {
    const prevM = mergedManifests[vp] || {};
    mergedManifests[vp] = {
      bindings: { ...(prevM.bindings || {}), ...(mf?.bindings || {}) },
      prop_renames: { ...(prevM.prop_renames || {}), ...(mf?.prop_renames || {}) },
      classes: { ...(prevM.classes || {}), ...(mf?.classes || {}) },
      provenance: mf?.provenance || 'sourcemedic-athelas-26b',
      formal_score: mf?.formal_score ?? 1.0,
      summary: mf?.summary || prevM.summary || '',
      ...(mf?.parent_asset_url || prevM.parent_asset_url ? { parent_asset_url: mf?.parent_asset_url || prevM.parent_asset_url } : {}),
      ...(mf?.parent_virtual_path || prevM.parent_virtual_path ? { parent_virtual_path: mf?.parent_virtual_path || prevM.parent_virtual_path } : {}),
      ...(Array.isArray(mf?.slots) ? { slots: mf.slots } : (Array.isArray(prevM.slots) ? { slots: prevM.slots } : {})),
      ...(mf?.module_slot || prevM.module_slot ? { module_slot: mf?.module_slot || prevM.module_slot } : {}),
      ...(mf?.heal_status || prevM.heal_status ? { heal_status: mf?.heal_status || prevM.heal_status } : {}),
    };
  }

  const rebuilt = buildSymbolTableAndAgentsMd({
    originMeta,
    files: nextFiles,
    manifestsByPath: mergedManifests,
    assetMap,
    rawAssetPathsByUrl: history.raw_asset_paths || {},
  });

  if (typeof agentsMdOverride === 'string') {
    nextFiles['AGENTS.md'] = agentsMdOverride;
  } else {
    nextFiles['AGENTS.md'] = rebuilt.agentsMd;
  }
  writtenFiles.push('AGENTS.md');

  if (symbolTableOverride && typeof symbolTableOverride === 'object') {
    nextFiles['.sliverback/symbol_table.json'] = JSON.stringify(symbolTableOverride, null, 2) + '\n';
  } else {
    nextFiles['.sliverback/symbol_table.json'] = JSON.stringify(rebuilt.symbolTable, null, 2) + '\n';
  }
  writtenFiles.push('.sliverback/symbol_table.json');

  for (const [vp, sm] of Object.entries(sourcemapsByPath || {})) {
    if (!sm || typeof sm !== 'object') continue;
    const cleanVp = String(vp).replace(/^\/+/, '').replace(/\.\./g, '_');
    nextFiles[`.sliverback/sourcemaps/${cleanVp}.map`] = JSON.stringify(sm, null, 2) + '\n';
  }
  persistSiteSourcemaps(siteDir, sourcemapsByPath);

  const hashObj = {};
  for (const k of Object.keys(nextFiles).sort()) {
    if (k === '.sliverback/origin.json') continue;
    hashObj[k] = nextFiles[k];
  }
  let newRev = crypto.createHash('sha256').update(JSON.stringify(hashObj)).digest('hex').slice(0, 16);
  if (newRev === prevRev) {
    newRev = crypto.createHash('sha256').update(`${prevRev}:${originMeta.capturedAt}:${captureMethod}`).digest('hex').slice(0, 16);
  }
  originMeta.rev = newRev;
  nextFiles['.sliverback/origin.json'] = JSON.stringify(originMeta, null, 2) + '\n';

  // Write to brand new immutable snapshot directory
  const newSnapDir = path.join(siteDir, 'snapshots', newRev);
  const stageSnapDir = path.join(siteDir, 'snapshots', `.stage_${newRev}_${process.pid}_${Date.now()}`);
  fs.mkdirSync(stageSnapDir, { recursive: true });
  try {
    for (const [rel, content] of Object.entries(nextFiles)) {
      const dst = path.join(stageSnapDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, content, { encoding: 'utf8', mode: 0o600 });
    }
    if (!fs.existsSync(newSnapDir)) {
      fs.renameSync(stageSnapDir, newSnapDir);
    } else {
      fs.rmSync(stageSnapDir, { recursive: true, force: true });
    }
  } catch (err) {
    fs.rmSync(stageSnapDir, { recursive: true, force: true });
    throw err;
  }

  const committed = withSiteHistoryLock(siteKey, storeDir, () => {
    const current = loadSiteHistory(siteKey, storeDir);
    if (current?.latest_upstream !== prevRev) return false;
    if (!current.snapshots.some((s) => s.rev === newRev)) {
      current.snapshots.push({
        rev: newRev, capturedAt: originMeta.capturedAt, captureMethod,
        fileCount: Object.keys(nextFiles).length, parent: prevRev,
      });
    }
    current.latest_upstream = newRev;
    if (extraAssetMap && typeof extraAssetMap === 'object') {
      current.asset_map = { ...(current.asset_map || {}), ...extraAssetMap };
    }
    if (extraRawAssetPaths && typeof extraRawAssetPaths === 'object') {
      current.raw_asset_paths = { ...(current.raw_asset_paths || {}), ...extraRawAssetPaths };
    }
    if (Array.isArray(extraRoutes) && extraRoutes.length) {
      const existing = new Set(Array.isArray(current.routes) ? current.routes : [current.url].filter(Boolean));
      for (const r of extraRoutes) if (r) existing.add(r);
      current.routes = [...existing];
    }
    writeJsonAtomic(idxPath, current);
    return true;
  });
  if (!committed) return { ok: false, error: 'snapshot_changed' };

  return {
    ok: true,
    siteKey,
    rev: newRev,
    prevRev,
    snapDir: newSnapDir,
    writtenFiles: [...new Set(writtenFiles)],
    files: nextFiles,
  };
}

function rawAssetFileName(assetUrl, rawContent) {
  return `${crypto.createHash('sha256').update(assetUrl).update('\0').update(rawContent).digest('hex').slice(0, 32)}.raw`;
}

// The name is a content hash, so an existing file is reused, unless an interrupted write left it short.
function writeRawAsset(rawPath, rawContent) {
  if (fs.statSync(rawPath, { throwIfNoEntry: false })?.size === Buffer.byteLength(rawContent, 'utf8')) return;
  const tmp = `${rawPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, rawContent, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, rawPath);
}

function routeVirtualPath(routeUrlObj, primaryUrlObj, existingPaths) {
  if (routeUrlObj.href === primaryUrlObj.href) return 'index.html';
  const cleanPath = routeUrlObj.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  const parts = cleanPath ? cleanPath.split('/').map((s) => s.replace(/[^a-zA-Z0-9._-]/g, '_')).filter(Boolean) : ['index'];
  let base = `routes/${parts.join('/')}`;
  if (!/\.html?$/i.test(base)) base = `${base}.html`;
  if (routeUrlObj.search || existingPaths.has(base)) {
    const h = crypto.createHash('sha256').update(routeUrlObj.href).digest('hex').slice(0, 10);
    base = base.replace(/\.html?$/i, `--${h}.html`);
  }
  return base;
}

/**
 * Capture an additional HTML route (and its newly discovered JS/CSS assets) on an already-mounted
 * site, folding it into a new immutable snapshot revision so `sliverback pull` brings the route
 * into the workspace under `routes/<slug>.html`.
 */
export async function captureAdditionalRoute(
  siteKey,
  rawRouteUrl,
  {
    storeDir = null,
    includeHosts = undefined,
    includeSubdomains = true,
    privilegedSnapshot = null,
    dynamicScripts = null,
  } = {}
) {
  const history = loadSiteHistory(siteKey, storeDir);
  if (!history || !history.latest_upstream || !history.url) {
    return { ok: false, error: 'site_not_found' };
  }
  let primaryUrl;
  let routeUrl;
  try {
    primaryUrl = new URL(history.url);
    routeUrl = new URL(String(rawRouteUrl || '').trim(), primaryUrl);
    routeUrl.hash = '';
  } catch {
    return { ok: false, error: 'invalid_route_url', detail: `Invalid route URL: ${rawRouteUrl}` };
  }
  if (!['http:', 'https:'].includes(routeUrl.protocol)) {
    return { ok: false, error: 'invalid_route_url', detail: 'Route must be http:// or https://' };
  }
  if (routeUrl.origin !== primaryUrl.origin) {
    return {
      ok: false,
      error: 'cross_origin_route',
      detail: `Route ${routeUrl.href} belongs to ${routeUrl.origin}, not mounted origin ${primaryUrl.origin}. Mount it as its own site or use --include-hosts for CDN assets.`,
    };
  }

  const effectiveIncludeHosts = includeHosts !== undefined
    ? (Array.isArray(includeHosts) ? includeHosts : String(includeHosts || '').split(',')).map((h) => String(h || '').trim()).filter(Boolean)
    : (Array.isArray(history.include_hosts) ? history.include_hosts : []);

  const siteDir = getSiteDir(siteKey, storeDir);
  const prevFiles = loadSnapshotFiles(siteKey, history.latest_upstream, storeDir);
  const distSrcLayout = Boolean(prevFiles['dist/index.html']) || privilegedSnapshot?.layout === 'dist_src';
  const stylePrefix = distSrcLayout ? 'src/styles' : 'styles';
  const scriptPrefix = distSrcLayout ? 'dist' : 'src';

  let snap;
  if (privilegedSnapshot && typeof privilegedSnapshot === 'object' &&
      (typeof privilegedSnapshot.html === 'string' || (Array.isArray(privilegedSnapshot.scripts) && privilegedSnapshot.scripts.length > 0))) {
    const privStyles = [];
    const claimedStyles = new Set(Object.keys(prevFiles));
    for (const st of privilegedSnapshot.styles || []) {
      const rawHref = st?.url || st?.href || '';
      if (!rawHref || typeof st?.code !== 'string') continue;
      try {
        const abs = new URL(rawHref, routeUrl);
        if (!isAllowedAssetOrigin(abs, primaryUrl, { includeHosts: effectiveIncludeHosts, includeSubdomains })) continue;
        privStyles.push({
          url: abs.href,
          code: st.code,
          virtualPath: assetVirtualPath(abs, primaryUrl, stylePrefix, claimedStyles),
        });
      } catch {}
    }
    const privScripts = [];
    const claimedScripts = new Set(Object.keys(prevFiles));
    for (const sc of privilegedSnapshot.scripts || []) {
      const rawSrc = sc?.src || sc?.url || '';
      if (!rawSrc || sc?.inline) continue;
      try {
        const abs = new URL(rawSrc, routeUrl);
        if (!isAllowedAssetOrigin(abs, primaryUrl, { includeHosts: effectiveIncludeHosts, includeSubdomains })) continue;
        let code = typeof sc.code === 'string' ? sc.code : '';
        if (!code) {
          try {
            const sr = await fetch(abs.href, { headers: CAPTURE_HEADERS, signal: AbortSignal.timeout(10000) });
            if (sr.ok) code = await sr.text();
          } catch {}
        }
        if (!code) continue;
        privScripts.push({
          url: abs.href,
          code,
          raw_code: code,
          virtualPath: assetVirtualPath(abs, primaryUrl, scriptPrefix, claimedScripts),
        });
      } catch {}
    }
    snap = {
      html: typeof privilegedSnapshot.html === 'string' ? privilegedSnapshot.html : '',
      styles: privStyles,
      scripts: privScripts,
    };
  } else {
    snap = await fastHttpSnapshot(routeUrl.href, {
      includeHosts: effectiveIncludeHosts,
      includeSubdomains,
    });
  }

  // Merge any dynamically loaded SPA chunks (`Debugger.scriptParsed` or live tab probes).
  if (Array.isArray(dynamicScripts) && dynamicScripts.length) {
    const seenScriptUrls = new Set((snap.scripts || []).map((s) => s?.url).filter(Boolean));
    const claimedDyn = new Set(Object.keys(prevFiles));
    for (const ds of dynamicScripts) {
      const rawSrc = ds?.url || ds?.src || '';
      if (!rawSrc || typeof ds?.code !== 'string' || !ds.code) continue;
      try {
        const abs = new URL(rawSrc, routeUrl);
        if (seenScriptUrls.has(abs.href)) continue;
        if (!isAllowedAssetOrigin(abs, primaryUrl, { includeHosts: effectiveIncludeHosts, includeSubdomains })) continue;
        seenScriptUrls.add(abs.href);
        snap.scripts.push({
          url: abs.href,
          code: ds.code,
          raw_code: ds.code,
          virtualPath: assetVirtualPath(abs, primaryUrl, scriptPrefix, claimedDyn),
        });
      } catch {}
    }
  }

  const existingAssetMap = { ...(history.asset_map || {}) };
  const existingPaths = new Set(Object.keys(prevFiles));

  const routeVp = existingAssetMap[routeUrl.href] || routeVirtualPath(routeUrl, primaryUrl, existingPaths);
  const updatedFiles = {};
  const extraAssetMap = {};
  const rawByUrl = {};
  const manifestsByPath = {};
  const sourcemapsByPath = {};
  const addedAssets = [];
  if (snap.html) {
    updatedFiles[routeVp] = snap.html;
    extraAssetMap[routeUrl.href] = routeVp;
    rawByUrl[routeUrl.href] = snap.html;
    addedAssets.push(routeVp);
  }
  // An asset shared with an earlier page and unchanged upstream keeps its (possibly healed) source.
  const alreadyCaptured = (assetUrl, rawContent) => typeof prevFiles[existingAssetMap[assetUrl]] === 'string' &&
    history.raw_asset_paths?.[assetUrl] === rawAssetFileName(assetUrl, rawContent);

  for (const st of snap.styles || []) {
    if (!st?.url || typeof st.code !== 'string') continue;
    const vp = existingAssetMap[st.url] || (existingPaths.has(st.virtualPath) ? assetVirtualPath(new URL(st.url), primaryUrl, stylePrefix, existingPaths) : st.virtualPath);
    existingPaths.add(vp);
    if (alreadyCaptured(st.url, st.code)) continue;
    updatedFiles[vp] = st.code;
    extraAssetMap[st.url] = vp;
    rawByUrl[st.url] = st.code;
    if (!existingAssetMap[st.url]) addedAssets.push(vp);
  }

  for (const sc of snap.scripts || []) {
    if (!sc?.url || typeof sc.code !== 'string') continue;
    const vp = existingAssetMap[sc.url] || (existingPaths.has(sc.virtualPath) ? assetVirtualPath(new URL(sc.url), primaryUrl, scriptPrefix, existingPaths) : sc.virtualPath);
    existingPaths.add(vp);
    if (alreadyCaptured(sc.url, sc.raw_code || sc.code)) continue;
    updatedFiles[vp] = sc.code;
    extraAssetMap[sc.url] = vp;
    rawByUrl[sc.url] = sc.raw_code || sc.code;
    if (sc.manifest) manifestsByPath[vp] = sc.manifest;
    if (sc.sourcemap) sourcemapsByPath[vp] = sc.sourcemap;
    if (!existingAssetMap[sc.url]) addedAssets.push(vp);
  }

  const rawDir = path.join(siteDir, 'raw_assets');
  fs.mkdirSync(rawDir, { recursive: true });
  const extraRawAssetPaths = {};
  for (const [assetUrl, rawContent] of Object.entries(rawByUrl)) {
    const fname = rawAssetFileName(assetUrl, rawContent);
    writeRawAsset(path.join(rawDir, fname), rawContent);
    extraRawAssetPaths[assetUrl] = fname;
  }

  const revRes = createImmutableSnapshotRevision(siteKey, updatedFiles, {
    storeDir,
    manifestsByPath,
    sourcemapsByPath,
    captureMethod: 'route_capture',
    extraAssetMap,
    extraRawAssetPaths,
    extraRoutes: [routeUrl.href],
  });
  if (!revRes.ok) return revRes;

  return {
    ok: true,
    siteKey,
    routeUrl: routeUrl.href,
    virtualPath: routeVp,
    rev: revRes.rev,
    addedFiles: addedAssets,
  };
}

export function loadSiteHistory(siteKey, storeDir = null) {
  if (!isSiteKey(siteKey)) return null;
  const idxPath = path.join(getSiteDir(siteKey, storeDir), 'history.json');
  if (!fs.existsSync(idxPath)) return null;
  try { return JSON.parse(fs.readFileSync(idxPath, 'utf8')); } catch { return null; }
}

export function isSnapshotRev(rev) {
  return typeof rev === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(rev);
}

export function loadSnapshotFiles(siteKey, rev, storeDir = null) {
  if (!isSnapshotRev(rev)) return {};
  const snapDir = path.join(getSiteDir(siteKey, storeDir), 'snapshots', rev);
  if (!fs.existsSync(snapDir)) return {};
  const out = {};
  const walk = (d, prefix = '') => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else out[rel] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(snapDir);
  return out;
}

function isSliverbackMetaPath(relPath) {
  return relPath === 'AGENTS.md' || relPath.startsWith('.sliverback/');
}

/**
 * Materialize an agentically edited workspace (from `git push origin main` or `--watch`),
 * check baseline revision against current upstream (running 3-way AST rebase if upstream advanced),
 * execute Mode C (Pre-Push Syntax/Security Gate) -> auto-select Mode A (Surgical Reverse-Mapped AST Splice)
 * or Mode B (ESM Rebundle + WASM Hot-Swap) inside an isolated staging directory,
 * and activate the complete publication with one history update.
 */
export async function materializeAndPublishPush(
  siteKey,
  editedFiles,
  {
    storeDir = null,
    commitMessage = 'Sliverback live agent update',
    baseRev = null,
    daemonUrl = undefined,
    daemonToken = '',
    allowUnsafe = process.env.SLIVERBACK_ALLOW_UNSAFE === '1',
  } = {}
) {
  const siteDir = getSiteDir(siteKey, storeDir);
  const rawDir = path.join(siteDir, 'raw_assets');

  // Load upstream baseline, asset map, bidirectional symbol table, and byte-exact raw production assets
  const history = loadSiteHistory(siteKey, storeDir);
  if (!history) return { ok: false, error: 'site_not_found' };
  const directoryIdentity = fs.statSync(siteDir, { bigint: true });
  const currentUpstreamRev = history.latest_upstream || null;
  let baseFiles = currentUpstreamRev ? loadSnapshotFiles(siteKey, currentUpstreamRev, storeDir) : {};

  // Determine pushed commit's baseline revision to detect upstream advancement
  let detectedBaseRev = baseRev || null;
  if (!detectedBaseRev && typeof editedFiles?.['.sliverback/origin.json'] === 'string') {
    try {
      const originObj = JSON.parse(editedFiles['.sliverback/origin.json']);
      if (originObj?.rev) {
        detectedBaseRev = String(originObj.rev);
      } else if (originObj?.capturedAt && Array.isArray(history.snapshots)) {
        const matchedSnap = history.snapshots.find((s) => s.capturedAt === originObj.capturedAt);
        if (matchedSnap?.rev) detectedBaseRev = matchedSnap.rev;
      }
    } catch {}
  }

  let effectiveEditedFiles = { ...editedFiles };
  let rebasedFromRev = null;
  if (detectedBaseRev && currentUpstreamRev && detectedBaseRev !== currentUpstreamRev) {
    const oldBaseFiles = loadSnapshotFiles(siteKey, detectedBaseRev, storeDir);
    if (Object.keys(oldBaseFiles).length > 0) {
      // Catch syntax errors in the pushed commit BEFORE 3-way AST rebase so broken syntax
      // reports an exact `file:line:col` Mode C diagnostic instead of a rebase conflict.
      const preGate = runPrePushVerificationGate({ baseFiles: oldBaseFiles, editedFiles, allowUnsafe: true });
      const syntaxDiags = (preGate.diagnostics || []).filter((d) => d.kind === 'syntax_error');
      if (syntaxDiags.length > 0) {
        return {
          ok: false,
          rejected: true,
          mode: 'mode_c_rejected',
          diagnostics: syntaxDiags,
          securityWarnings: [],
        };
      }
      const filterSrc = (map) => {
        const out = {};
        for (const [k, v] of Object.entries(map || {})) {
          if (!isSliverbackMetaPath(k)) out[k] = v;
        }
        return out;
      };
      const rebased = threeWayRebaseSiteFiles(
        filterSrc(oldBaseFiles),
        filterSrc(editedFiles),
        filterSrc(baseFiles)
      );
      if (!rebased.ok) {
        return {
          ok: false,
          rejected: true,
          mode: 'rebase_conflict',
          baseRev: detectedBaseRev,
          upstreamRev: currentUpstreamRev,
          conflicts: rebased.conflicts,
          diagnostics: rebased.conflicts.map((c) => ({
            file: c.path,
            kind: c.reason || 'rebase_conflict',
            line: 0,
            col: 0,
            message: `3-way AST rebase conflict while rebasing ${detectedBaseRev} -> ${currentUpstreamRev}`,
          })),
        };
      }
      // Preserve rebased source files (including deletions) + latest upstream metadata
      effectiveEditedFiles = { ...rebased.mergedFiles };
      for (const [k, v] of Object.entries(baseFiles)) {
        if (isSliverbackMetaPath(k)) effectiveEditedFiles[k] = v;
      }
      rebasedFromRev = detectedBaseRev;
    }
  }

  let assetMap = { ...(history.asset_map || {}) };
  if (effectiveEditedFiles['.sliverback/asset_map.json']) {
    try { assetMap = { ...assetMap, ...JSON.parse(effectiveEditedFiles['.sliverback/asset_map.json']) }; } catch {}
  }
  let symbolTable = null;
  const rawSymJson = effectiveEditedFiles['.sliverback/symbol_table.json'] || baseFiles['.sliverback/symbol_table.json'];
  if (rawSymJson) {
    try { symbolTable = JSON.parse(rawSymJson); } catch {}
  }

  // Older daemons captured inline modules without the slot index. Establish
  // identity against the captured top document before publishing an edit to one.
  const legacyInlineEdits = Object.keys(effectiveEditedFiles).filter(file =>
    /^src\/inline_\d+\.js$/.test(file) && effectiveEditedFiles[file] !== baseFiles[file]);
  if (legacyInlineEdits.length && !baseFiles['.sliverback/inline_scripts.json']) {
    const slots = getHtmlAssets(baseFiles['index.html'] || '').scripts;
    const mapping = {};
    for (const file of legacyInlineEdits) {
      const ordinal = Number(file.match(/inline_(\d+)/)[1]);
      const index = slots.findIndex(slot => slot.inlineOrdinal === ordinal);
      const raw = slots[index]?.code;
      let projected = raw;
      if (raw && raw !== baseFiles[file]) {
        try {
          const normalized = normalizeJs(raw);
          const bindings = symbolTable?.files?.[file]?.forward?.bindings || {};
          const result = applyJsManifest(normalized.code, bindings, {virtualPath:file});
          projected = result.ok ? result.code : normalized.code;
        } catch { projected = null; }
      }
      if (!raw || projected !== baseFiles[file]) return {ok:false, rejected:true,
        gate:{diagnostics:[{file,kind:'inline_script_conflict',message:'Inline source differs from the captured top document. Recapture the page.'}]}};
      mapping[file] = index;
    }
    baseFiles = {...baseFiles, '.sliverback/inline_scripts.json':JSON.stringify(mapping)};
  }

  const rawAssetsByUrl = {};
  for (const [assetUrl, fname] of Object.entries(history.raw_asset_paths || {})) {
    const fp = path.join(rawDir, fname);
    if (fs.existsSync(fp)) rawAssetsByUrl[assetUrl] = fs.readFileSync(fp, 'utf8');
  }

  const stagingRoot = path.join(getSliverbackHome(storeDir), 'publication-staging');
  ensurePrivateDirectory(stagingRoot);
  const stage = fs.mkdtempSync(path.join(stagingRoot, 'revision-'));
  const stageWsDir = path.join(stage, 'workspace');
  const stageOvDir = path.join(stage, 'overrides');
  const publicationId = crypto.randomBytes(16).toString('hex');
  const publications = path.join(siteDir, 'publications');
  const destination = path.join(publications, publicationId);

  try {
    const intRes = await integrateAgentPush({
      siteKey,
      baseFiles,
      editedFiles: effectiveEditedFiles,
      symbolTable,
      rawAssetsByUrl,
      assetMap,
      wsDir: stageWsDir,
      ovDir: stageOvDir,
      allowUnsafe,
    });

    if (!intRes.ok || intRes.rejected) {
      // Reject push cleanly WITHOUT touching existing workspace/ or live_override/overrides.json!
      return {
        ok: false,
        rejected: true,
        mode: intRes.mode,
        diagnostics: intRes.gate?.diagnostics || [],
        securityWarnings: intRes.gate?.securityViolations || [],
      };
    }

    const urlOverrides = intRes.overrides || {};
    const pushRev = crypto.createHash('sha256').update(JSON.stringify(effectiveEditedFiles)).digest('hex').slice(0, 16);
    const ovManifest = {
      siteKey,
      url: history.url || '',
      rev: pushRev,
      pushedAt: new Date().toISOString(),
      commitMessage,
      enabled: history.enabled !== false,
      integrationMode: intRes.mode,
      rebasedFromRev,
      spliceReports: intRes.spliceReports || [],
      rebundle_ok: Boolean(intRes.rebundle_ok),
      rebundle_bytes: intRes.rebundle_bytes || 0,
      wasm_hotswap: intRes.wasm_hotswap || null,
      ...(Array.isArray(intRes.siteInjections) && intRes.siteInjections.length ? { site_injections: intRes.siteInjections } : {}),
      securityWarnings: intRes.gate?.securityViolations || [],
      overrides: urlOverrides,
    };

    writeJsonAtomic(path.join(stageOvDir, 'overrides.json'), ovManifest);
    const activated = withSiteHistoryLock(siteKey, storeDir, () => {
      const current = loadSiteHistory(siteKey, storeDir);
      if (!current || current.latest_upstream !== currentUpstreamRev ||
          current.live_publication !== history.live_publication || current.latest_live_push !== history.latest_live_push) return false;
      const identity = fs.statSync(siteDir, { bigint: true });
      if (identity.ino !== directoryIdentity.ino || identity.dev !== directoryIdentity.dev) return false;
      const previous = publicationRecord(siteDir, current) || { id: 'upstream', rev: null };
      fs.mkdirSync(publications, { recursive: true, mode: 0o700 });
      fs.renameSync(stage, destination);
      activatePublication(siteDir, current, {
        id: publicationId, rev: pushRev, pushedAt: ovManifest.pushedAt, mode: intRes.mode,
        baseRev: currentUpstreamRev, assetMap,
      }, previous);
      return true;
    });
    if (!activated) return { ok: false, error: 'workspace_changed' };
    try { prunePublications(siteKey, storeDir); } catch {}

    const changedEntries = Object.entries(urlOverrides).filter(([, o]) => o && o.changed !== false);
    const changedUrls = changedEntries.map(([u]) => u);
    const cssOnly = changedEntries.length > 0 && changedEntries.every(([u, o]) => {
      const ct = String(o.content_type || o.contentType || '');
      const vp = String(o.virtual_path || o.virtualPath || u);
      return /^text\/css\b/i.test(ct) || /\.css(?:$|[?#])/i.test(vp);
    });

    const notification = await notifyPublication({
      siteKey, rev: pushRev, publicationId, prevRev: history.latest_live_push || currentUpstreamRev,
      prevLivePush: history.latest_live_push || null, commitMessage, mode: intRes.mode,
      overrideCount: Object.keys(urlOverrides).length,
      overrideUrls: changedUrls,
      changedUrls,
      cssOnly,
    }, { storeDir, daemonUrl, daemonToken });

    return {
      ok: true,
      rejected: false,
      siteKey,
      rev: pushRev,
      publication_id: publicationId,
      ...notification,
      mode: intRes.mode,
      css_only: cssOnly,
      changed_urls: changedUrls,
      rebased: Boolean(rebasedFromRev),
      rebasedFromRev,
      upstreamRev: currentUpstreamRev,
      spliceReports: intRes.spliceReports || [],
      override_file: path.join(destination, 'overrides', 'overrides.json'),
      override_count: Object.keys(urlOverrides).length,
      changed_count: Object.values(urlOverrides).filter((o) => o.changed).length,
      rebundle_ok: Boolean(intRes.rebundle_ok),
      has_wasm_hotswap: Boolean(intRes.wasm_hotswap),
      securityWarnings: intRes.gate?.securityViolations || [],
    };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Delete publication directories that are neither live nor reachable via rollback.
 * Each publication stores a full workspace copy, so unbounded growth adds up quickly.
 */
export function prunePublications(siteKey, storeDir = null) {
  return withSiteHistoryLock(siteKey, storeDir, () => {
    const siteDir = getSiteDir(siteKey, storeDir);
    const history = loadSiteHistory(siteKey, storeDir);
    const root = path.join(siteDir, 'publications');
    if (!history || !fs.existsSync(root)) return { removed: [] };
    const keep = new Set([history.live_publication, history.previous_live_publication?.id,
      ...(history.publication_stack || []).map((p) => p?.id)].filter(Boolean));
    const removed = [];
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() || keep.has(ent.name) || !/^[a-f0-9]{32}$/.test(ent.name)) continue;
      fs.rmSync(path.join(root, ent.name), { recursive: true, force: true });
      removed.push(ent.name);
    }
    return { removed };
  });
}

function publicationRecord(siteDir, history) {
  const resolved = resolvePublicationPaths(siteDir, history);
  if (!resolved || !fs.existsSync(resolved.manifest) || !fs.existsSync(resolved.workspace)) return null;
  return {
    id: history.live_publication || 'legacy', rev: history.latest_live_push, pushedAt: history.last_push_at,
    mode: history.last_integration_mode, baseRev: history.last_push_base_rev, assetMap: history.asset_map,
  };
}

const MAX_PUBLICATION_HISTORY = Number(process.env.SLIVERBACK_MAX_PUBLICATIONS || 20);

function activatePublication(siteDir, history, publication, previous, { stack } = {}) {
  // `publication_stack` lets `rollback-publication` walk back more than one step.
  let nextStack = Array.isArray(stack) ? stack : Array.isArray(history.publication_stack) ? history.publication_stack : [];
  if (stack === undefined && previous) nextStack = [...nextStack, previous].slice(-MAX_PUBLICATION_HISTORY);
  const top = nextStack.length ? nextStack[nextStack.length - 1] : null;
  writeJsonAtomic(path.join(siteDir, 'history.json'), {
    ...history,
    live_publication: publication.id,
    publication_stack: nextStack,
    previous_live_publication: stack === undefined ? previous : top,
    latest_live_push: publication.rev,
    last_push_at: publication.pushedAt,
    last_integration_mode: publication.mode,
    last_push_base_rev: publication.baseRev,
    asset_map: publication.assetMap || history.asset_map,
  });
}

export function rollbackPublication(siteKey, { storeDir = null, expectedPublicationId } = {}) {
  return withSiteHistoryLock(siteKey, storeDir, () => {
    const siteDir = getSiteDir(siteKey, storeDir);
    const history = loadSiteHistory(siteKey, storeDir);
    if (!history) return { ok: false, error: 'site_not_found' };
    if (expectedPublicationId && (history.live_publication || 'legacy') !== expectedPublicationId) {
      return { ok: false, error: 'publication_changed' };
    }
    const stack = Array.isArray(history.publication_stack) ? [...history.publication_stack] : [];
    const previous = stack.length ? stack.pop() : history.previous_live_publication;
    if (!previous) return { ok: false, error: 'previous_publication_unavailable', detail: 'Nothing has been published yet, or every earlier publication was already rolled back.' };
    const paths = resolvePublicationPaths(siteDir, { live_publication: previous.id });
    if (previous.id !== 'upstream' && (!paths || !fs.existsSync(paths.manifest) || !fs.existsSync(paths.workspace))) {
      return { ok: false, error: 'previous_publication_unavailable', detail: `Publication ${previous.id} is no longer stored.` };
    }
    activatePublication(siteDir, history, previous, null, { stack });
    return {
      ok: true, siteKey, rev: previous.rev, publication_id: previous.id, published_locally: true,
      restored: previous.id === 'upstream' ? 'upstream' : 'publication', remaining_rollbacks: stack.length,
    };
  });
}

async function notifyPublication(event, { storeDir, daemonUrl, daemonToken }) {
  const endpoint = String(daemonUrl ?? resolveDaemonUrl()).trim();
  const token = resolveSliverbackAuthToken(storeDir, daemonToken);
  const pending = { published_locally: true, daemon_notified: false, browser_loaded: false, daemon_url: endpoint || null };
  if (!endpoint) return pending;
  try {
    const response = await fetch(`${endpoint.replace(/\/$/, '')}/v1/notify-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sliverbackOwnerHeaders(), ...(token ? { 'X-Sliverback-Token': token } : {}) },
      body: JSON.stringify(event),
      // The daemon waits up to ~1.6s for a browser acknowledgement before answering.
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return pending;
    const result = await response.json();
    return {
      ...pending,
      daemon_notified: result.ok === true,
      browser_loaded: result.browser_loaded === true,
      browser_clients: Number(result.clients) || 0,
      recent_errors: Array.isArray(result.recentErrors) ? result.recentErrors : [],
    };
  } catch {
    return pending;
  }
}

/**
 * 3-Way AST Rebase when the live upstream site deploys a new version (`v1 -> v2`) while the coding agent
 * has local edits (`v1 -> agent`). Uses `threeWayAstMerge` on JS files so agent edits survive upstream deploys!
 */
export function threeWayRebaseSiteFiles(baseFiles, agentFiles, newUpstreamFiles) {
  const allPaths = new Set([...Object.keys(baseFiles), ...Object.keys(agentFiles), ...Object.keys(newUpstreamFiles)]);
  const mergedFiles = {};
  const conflicts = [];

  for (const p of [...allPaths].sort()) {
    const b = baseFiles[p];
    const a = agentFiles[p];
    const u = newUpstreamFiles[p];
    if (a === u) {
      if (a !== undefined) mergedFiles[p] = a;
      continue;
    }
    if (a === b) {
      if (u !== undefined) mergedFiles[p] = u;
      continue;
    }
    if (u === b) {
      if (a !== undefined) mergedFiles[p] = a;
      continue;
    }
    // Both agent AND upstream modified this file -> 3-way AST merge for JS!
    if (/\.(?:m?js|jsx)$/i.test(p) && typeof b === 'string' && typeof a === 'string' && typeof u === 'string') {
      const m = threeWayAstMerge(b, a, u);
      const conflicted = !m || m.has_conflicts === true || m.clean === false || (Array.isArray(m.conflicts) && m.conflicts.length > 0);
      if (m && m.ok && !conflicted && typeof m.merged_code === 'string') {
        mergedFiles[p] = m.merged_code;
        continue;
      }
      conflicts.push({ path: p, reason: 'ast_merge_conflict', details: m?.conflicts || [] });
      mergedFiles[p] = a; // Keep agent version on conflict and flag explicitly
    } else {
      conflicts.push({ path: p, reason: 'non_js_both_modified' });
      mergedFiles[p] = a ?? u;
    }
  }

  return { ok: conflicts.length === 0, mergedFiles, conflicts };
}

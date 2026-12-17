/**
 * First-class integration bridge between Sliverback and `@vitamin-browser/sourcemedic`.
 *
 * Uses `createClient`, `mapAssets`, and `extractSources` from `@vitamin-browser/sourcemedic`
 * to recover readable, verified JavaScript sources + Source Map v3 files for a mounted site,
 * reusing prior recoveries across deploys so identifiers stay stable.
 */

import fs from 'node:fs';
import path from 'node:path';

let sourceMedicModule = null;

/**
 * Load named exports of `@vitamin-browser/sourcemedic/app` lazily (browser capture helpers).
 * Throws an Error with code `sourcemedic_unavailable` naming the missing package or exports.
 */
export async function loadSourceMedicApp(names = []) {
  let app;
  try {
    app = await import('@vitamin-browser/sourcemedic/app');
  } catch (error) {
    throw Object.assign(new Error(`@vitamin-browser/sourcemedic/app is unavailable (${error.message}). Install @vitamin-browser/sourcemedic >= 0.1.0-alpha.2.`), { code: 'sourcemedic_unavailable' });
  }
  const missing = names.filter((name) => typeof app[name] !== 'function');
  if (missing.length) {
    throw Object.assign(new Error(`The installed @vitamin-browser/sourcemedic/app lacks ${missing.join(', ')}; upgrade to >= 0.1.0-alpha.2.`), { code: 'sourcemedic_unavailable' });
  }
  return app;
}

/**
 * Load `@vitamin-browser/sourcemedic` lazily so Sliverback keeps working (built-in
 * normalizer, no `heal`) when the package is absent or too old for source recovery.
 */
export async function loadSourceMedic() {
  if (sourceMedicModule) return sourceMedicModule;
  let core;
  let app;
  try {
    core = await import('@vitamin-browser/sourcemedic');
    app = await import('@vitamin-browser/sourcemedic/app');
  } catch (error) {
    const tooOld = error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
    throw Object.assign(new Error(tooOld
      ? 'The installed @vitamin-browser/sourcemedic is too old (no /app entry point); upgrade to >= 0.1.0-alpha.2 to enable `sliverback heal`.'
      : `@vitamin-browser/sourcemedic is not installed (${error.message}). Install it to enable \`sliverback heal\`.`), { code: 'sourcemedic_unavailable' });
  }
  const missing = [['createClient', core.createClient], ['extractSources', core.extractSources], ['mapAssets', app.mapAssets]]
    .filter(([, fn]) => typeof fn !== 'function').map(([name]) => name);
  if (missing.length) {
    throw Object.assign(new Error(`The installed @vitamin-browser/sourcemedic lacks ${missing.join(', ')}; upgrade it to enable \`sliverback heal\`.`), { code: 'sourcemedic_unavailable' });
  }
  sourceMedicModule = { createClient: core.createClient, extractSources: core.extractSources, mapAssets: app.mapAssets };
  return sourceMedicModule;
}
import {
  createImmutableSnapshotRevision,
  getSiteDir,
  loadSiteHistory,
  loadSnapshotFiles,
} from './sliverback_store.mjs';

/** `useEnv: false` resolves only the given overrides (embedders that pin where page data may go). */
export function resolveSourceMedicConfig(overrides = {}, { useEnv = true } = {}) {
  const env = useEnv ? process.env : {};
  const baseUrl = String(
    overrides.baseUrl ||
    env.SOURCEMEDIC_URL ||
    env.SLIVERBACK_SOURCEMEDIC_URL ||
    ''
  ).trim().replace(/\/+$/, '');
  const apiKey = String(
    overrides.apiKey ||
    env.SOURCEMEDIC_API_KEY ||
    env.SLIVERBACK_SOURCEMEDIC_API_KEY ||
    ''
  ).trim();
  const timeoutMs = Number(
    overrides.timeoutMs ||
    process.env.SOURCEMEDIC_TIMEOUT_MS ||
    120_000
  );
  return { baseUrl, apiKey, timeoutMs };
}

/**
 * Look up the newest prior SourceMedic map + pre-heal source for a file in a site's snapshot history.
 */
export function createSnapshotPriorLookup(siteKey, prevRev, { storeDir = null } = {}) {
  const hist = loadSiteHistory(siteKey, storeDir);
  const snapshotsDir = path.join(getSiteDir(siteKey, storeDir), 'snapshots');
  const snaps = [...(hist?.snapshots || [])].reverse();

  return (relPath) => {
    const safe = String(relPath || '').replace(/^\/+/, '').replace(/\.\./g, '_');
    for (const snap of snaps) {
      if (snap.captureMethod !== 'sourcemedic_heal' || !snap.parent || snap.parent === prevRev) continue;
      try {
        const mapPath = path.join(snapshotsDir, snap.rev, '.sliverback', 'sourcemaps', `${safe}.map`);
        const codePath = path.join(snapshotsDir, snap.parent, relPath);
        const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
        const code = fs.readFileSync(codePath, 'utf8');
        if (map?.version === 3 && Array.isArray(map.sourcesContent) && code.trim()) {
          return { code, source_map: map };
        }
      } catch { /* that revision did not map this file */ }
    }
    return null;
  };
}

function selectJsAssetsForHealing(snapFiles, onlySet = null) {
  const distAssets = [];
  const legacyAssets = [];
  for (const [rel, content] of Object.entries(snapFiles || {})) {
    if (rel.startsWith('.sliverback/')) continue;
    if (!/\.(?:m?js|cjs|jsx|ts|tsx)$/i.test(rel)) continue;
    if (onlySet && !onlySet.has(rel)) continue;
    if (typeof content !== 'string' || !content.trim()) continue;
    if (rel.startsWith('dist/')) distAssets.push({ path: rel, code: content });
    else legacyAssets.push({ path: rel, code: content });
  }
  return distAssets.length ? distAssets : legacyAssets;
}

function canonicalBundleSlotKey(relPath, url = '') {
  const inlineMatch = /(?:^|\/)inline_(\d+)\.js$/i.exec(String(relPath || ''));
  if (inlineMatch) return `inline:${inlineMatch[1]}`;
  if (url) {
    try {
      const u = new URL(url);
      const normPath = u.pathname
        .replace(/\/[a-f0-9]{8,}(?=\/|$)/gi, '/<hash>')
        .replace(/[._-][a-f0-9]{7,}(?=\.[a-z0-9]+$|$)/gi, '')
        .replace(/\/rs=[^/]+/gi, '/rs=<hash>')
        .replace(/\/k=[^/]+/gi, '/k=<hash>');
      return `url:${u.origin}${normPath}`;
    } catch {}
  }
  return `path:${String(relPath || '')
    .replace(/\/[a-f0-9]{8,}(?=\/|$)/gi, '/<hash>')
    .replace(/[._-][a-f0-9]{7,}(?=\.[a-z0-9]+$|$)/gi, '')}`;
}

function readModulePlanDoc(snapFiles) {
  try {
    if (typeof snapFiles?.['.sliverback/module_plan.json'] === 'string') {
      const parsed = JSON.parse(snapFiles['.sliverback/module_plan.json']);
      if (parsed && typeof parsed === 'object') {
        return {
          bundles: { ...(parsed.bundles || {}) },
          bundleUrls: { ...(parsed.bundleUrls || {}) },
          byModulePath: { ...(parsed.byModulePath || {}) },
        };
      }
    }
  } catch {}
  return { bundles: {}, bundleUrls: {}, byModulePath: {} };
}

/**
 * Look up the newest prior `.sliverback/module_plan.json` entries for an asset across upstream
 * site deploys (matching exact bundle path OR canonical hash-stripped slot key).
 */
function findPriorModulePlanForAsset(siteKey, prevRev, assetPath, assetUrl = '', { storeDir = null } = {}) {
  const hist = loadSiteHistory(siteKey, storeDir);
  if (!hist?.snapshots?.length) return null;
  const snapshotsDir = path.join(getSiteDir(siteKey, storeDir), 'snapshots');
  const targetSlot = canonicalBundleSlotKey(assetPath, assetUrl);
  const snaps = [...hist.snapshots].reverse();
  for (const snap of snaps) {
    if (!snap?.rev || snap.rev === prevRev) continue;
    const planPath = path.join(snapshotsDir, snap.rev, '.sliverback', 'module_plan.json');
    if (!fs.existsSync(planPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(planPath, 'utf8'));
      const bundles = parsed?.bundles && typeof parsed.bundles === 'object' ? parsed.bundles : {};
      const bundleUrls = parsed?.bundleUrls && typeof parsed.bundleUrls === 'object' ? parsed.bundleUrls : {};
      if (Array.isArray(bundles[assetPath]) && bundles[assetPath].length) {
        return bundles[assetPath];
      }
      for (const [priorPath, entries] of Object.entries(bundles)) {
        if (!Array.isArray(entries) || !entries.length) continue;
        if (canonicalBundleSlotKey(priorPath, bundleUrls[priorPath] || '') === targetSlot) {
          return entries;
        }
      }
    } catch {}
  }
  return null;
}

function readHealStatusDoc(snapFiles) {
  try {
    if (typeof snapFiles?.['.sliverback/heal_status.json'] === 'string') {
      const parsed = JSON.parse(snapFiles['.sliverback/heal_status.json']);
      if (parsed && typeof parsed === 'object') {
        return { layout: parsed.layout || 'dist_src', bundles: { ...(parsed.bundles || {}) } };
      }
    }
  } catch {}
  return { layout: 'dist_src', bundles: {} };
}

function reverseAssetUrlMap(hist) {
  const map = new Map();
  for (const [assetUrl, vp] of Object.entries(hist?.asset_map || {})) {
    map.set(String(vp).replace(/^\/+/, ''), assetUrl);
  }
  return map;
}

/**
 * Fast Phase-1 skeleton for a mounted site (`POST /v1/skeleton`): lifts, partitions, size-balances,
 * and names modules so the target `src/` directory structure is materialized immediately while full
 * semantic healing runs concurrently.
 */
export async function skeletonMountedSite(siteKey, {
  storeDir = null,
  baseUrl,
  apiKey,
  timeoutMs,
  useEnv = true,
  files = null,
  architect = true,
  requestId = '',
  signal,
  fetch: customFetch,
} = {}) {
  const cfg = resolveSourceMedicConfig({ baseUrl, apiKey, timeoutMs }, { useEnv });
  if (!cfg.baseUrl) {
    return { ok: false, status: 503, error: 'sourcemedic_not_configured', siteKey, modules: [] };
  }
  const hist = loadSiteHistory(siteKey, storeDir);
  if (!hist || !hist.latest_upstream) {
    return { ok: false, status: 404, error: 'site_not_found', siteKey, modules: [] };
  }
  const prevRev = hist.latest_upstream;
  const snapFiles = loadSnapshotFiles(siteKey, prevRev, storeDir);
  const onlySet = Array.isArray(files) && files.length ? new Set(files.map((f) => String(f).replace(/^\/+/, ''))) : null;
  const assets = selectJsAssetsForHealing(snapFiles, onlySet);
  if (!assets.length) {
    return { ok: true, status: 200, siteKey, rev: prevRev, modules: [], filesWritten: [] };
  }

  const html = snapFiles['dist/index.html'] || snapFiles['index.html'] || '';
  const page = (html || hist.url) ? { ...(html ? { html } : {}), ...(hist.url ? { url: hist.url } : {}) } : undefined;
  let sm;
  try {
    sm = await loadSourceMedic();
  } catch (error) {
    return { ok: false, status: 501, siteKey, error: 'sourcemedic_unavailable', detail: error.message };
  }
  const client = sm.createClient({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey || undefined,
    timeoutMs: cfg.timeoutMs,
    ...(customFetch ? { fetch: customFetch } : {}),
  });
  if (typeof client.skeleton !== 'function') {
    return { ok: false, status: 501, siteKey, error: 'skeleton_unsupported' };
  }

  const pathToUrl = reverseAssetUrlMap(hist);
  const skelAssets = assets.map((a) => {
    const parentUrl = pathToUrl.get(a.path) || '';
    const priorPlan = findPriorModulePlanForAsset(siteKey, prevRev, a.path, parentUrl, { storeDir });
    return {
      filename: a.path,
      code: a.code,
      ...(Array.isArray(priorPlan) && priorPlan.length ? { prior_module_plan: priorPlan } : {}),
    };
  });

  let response;
  try {
    response = await client.skeleton({
      assets: skelAssets,
      page,
      architect,
    }, { signal, headers: requestId ? { 'X-Request-Id': requestId } : undefined });
  } catch (err) {
    return { ok: false, status: 502, siteKey, error: String(err?.code || 'skeleton_failed'), detail: String(err?.message || err) };
  }

  const healStatus = readHealStatusDoc(snapFiles);
  const modulePlanDoc = readModulePlanDoc(snapFiles);
  const updatedFiles = {};
  const collectedManifests = {};
  const allModules = [];
  const results = Array.isArray(response?.results) ? response.results : [response];
  for (let i = 0; i < Math.min(assets.length, results.length); i++) {
    const asset = assets[i];
    const res = results[i];
    if (!res?.ok || !Array.isArray(res.modules)) continue;
    const parentUrl = pathToUrl.get(asset.path) || null;
    const modPaths = [];
    const lockedEntries = [];
    for (const m of res.modules) {
      if (!m?.path || typeof m.code !== 'string') continue;
      // Don't clobber a file that is already fully healed!
      const existingStatus = healStatus.bundles[asset.path]?.status;
      if (existingStatus === 'healed') continue;
      updatedFiles[m.path] = m.code;
      modPaths.push(m.path);
      const compactClues = m.clues && typeof m.clues === 'object'
        ? {
            ...(Array.isArray(m.clues.endpoints) && m.clues.endpoints.length ? { endpoints: m.clues.endpoints.slice(0, 8) } : {}),
            ...(Array.isArray(m.clues.componentNames) && m.clues.componentNames.length ? { componentNames: m.clues.componentNames.slice(0, 8) } : {}),
            ...(Array.isArray(m.clues.domSelectors) && m.clues.domSelectors.length ? { domSelectors: m.clues.domSelectors.slice(0, 8) } : {}),
            ...(Array.isArray(m.clues.storageKeys) && m.clues.storageKeys.length ? { storageKeys: m.clues.storageKeys.slice(0, 6) } : {}),
          }
        : undefined;
      lockedEntries.push({
        id: m.id,
        path: m.path,
        summary: m.summary || null,
        layer: m.layer || null,
        unitIds: Array.isArray(m.unitIds) ? m.unitIds : [],
        ...(Array.isArray(m.exports) && m.exports.length ? { exports: m.exports.slice(0, 12) } : {}),
        ...(Array.isArray(m.strings) && m.strings.length ? { strings: m.strings.slice(0, 12) } : {}),
        ...(compactClues && Object.keys(compactClues).length ? { clues: compactClues } : {}),
      });
      modulePlanDoc.byModulePath[m.path] = {
        moduleId: m.id,
        parentBundle: asset.path,
        parentUrl,
        summary: m.summary || null,
      };
      allModules.push({ id: m.id, path: m.path, parentAsset: asset.path, summary: m.summary || null, status: 'skeleton', lineCount: m.lineCount || null });
      collectedManifests[m.path] = {
        virtualPath: m.path,
        parent_asset_url: parentUrl,
        parent_virtual_path: asset.path,
        slots: Array.isArray(m.slots) ? m.slots : [],
        summary: m.summary || '',
        heal_status: 'skeleton',
        provenance: 'sourcemedic-skeleton',
      };
    }
    if (modPaths.length) {
      modulePlanDoc.bundles[asset.path] = lockedEntries;
      if (parentUrl) modulePlanDoc.bundleUrls[asset.path] = parentUrl;
      healStatus.bundles[asset.path] = {
        ...(healStatus.bundles[asset.path] || {}),
        status: 'skeleton',
        url: parentUrl,
        modules: modPaths,
        updatedAt: new Date().toISOString(),
      };
    }
  }
  if (!Object.keys(updatedFiles).length) {
    return { ok: true, status: 200, siteKey, rev: prevRev, modules: allModules, filesWritten: [] };
  }
  healStatus.updatedAt = new Date().toISOString();
  modulePlanDoc.updatedAt = healStatus.updatedAt;
  updatedFiles['.sliverback/heal_status.json'] = JSON.stringify(healStatus, null, 2) + '\n';
  updatedFiles['.sliverback/module_plan.json'] = JSON.stringify(modulePlanDoc, null, 2) + '\n';
  if (loadSiteHistory(siteKey, storeDir)?.latest_upstream !== prevRev) {
    return { ok: false, status: 409, error: 'snapshot_changed_during_skeleton', siteKey };
  }
  const revRes = createImmutableSnapshotRevision(siteKey, updatedFiles, {
    storeDir,
    manifestsByPath: collectedManifests,
    captureMethod: 'sourcemedic_skeleton',
  });
  if (!revRes.ok) {
    return { ok: false, status: 500, siteKey, error: revRes.error || 'revision_commit_failed' };
  }
  return {
    ok: true,
    status: 200,
    siteKey,
    rev: revRes.rev,
    prevRev,
    modules: allModules,
    filesWritten: revRes.writtenFiles,
  };
}

/**
 * Heal all JavaScript assets in a mounted site's latest snapshot using `@vitamin-browser/sourcemedic`,
 * committing a new immutable snapshot revision with verified `.map` files and updated `AGENTS.md`.
 */
export async function healMountedSite(siteKey, {
  storeDir = null,
  baseUrl,
  apiKey,
  timeoutMs,
  useEnv = true,
  mode = 'auto',
  clusterMode = '',
  screenshotDataUrl = '',
  files = null,
  modulePath = '',
  priorityModuleId = '',
  requestId = '',
  signal,
  fetch: customFetch,
  onProgress,
} = {}) {
  const cfg = resolveSourceMedicConfig({ baseUrl, apiKey, timeoutMs }, { useEnv });
  if (!cfg.baseUrl) {
    return {
      ok: false,
      status: 503,
      error: 'sourcemedic_not_configured',
      detail: 'Set SOURCEMEDIC_URL (e.g. http://127.0.0.1:47822) or pass --sourcemedic-url.',
      siteKey,
      healedFiles: [],
    };
  }

  const hist = loadSiteHistory(siteKey, storeDir);
  if (!hist || !hist.latest_upstream) {
    return { ok: false, status: 404, error: 'site_not_found', siteKey, healedFiles: [] };
  }
  const prevRev = hist.latest_upstream;
  const snapFiles = loadSnapshotFiles(siteKey, prevRev, storeDir);
  const modulePlanDoc = readModulePlanDoc(snapFiles);
  let effectiveFiles = Array.isArray(files) && files.length ? files : null;
  let effectivePriorityModId = String(priorityModuleId || '').trim();
  if (modulePath) {
    const cleanModPath = String(modulePath).replace(/^\/+/, '');
    const hit = modulePlanDoc.byModulePath[cleanModPath];
    if (hit?.parentBundle) {
      if (!effectiveFiles) effectiveFiles = [hit.parentBundle];
      if (!effectivePriorityModId && hit.moduleId) effectivePriorityModId = hit.moduleId;
    }
  }
  const onlySet = effectiveFiles ? new Set(effectiveFiles.map((f) => String(f).replace(/^\/+/, ''))) : null;

  const assets = selectJsAssetsForHealing(snapFiles, onlySet).map((a) => {
    const locked = modulePlanDoc.bundles[a.path];
    return {
      ...a,
      ...(Array.isArray(locked) && locked.length ? { modulePlan: locked } : {}),
      ...(effectivePriorityModId ? { priorityModuleId: effectivePriorityModId } : {}),
    };
  });
  if (!assets.length) {
    return { ok: true, status: 200, siteKey, rev: prevRev, prevRev, healedFiles: [] };
  }

  let pageHtml = typeof snapFiles['dist/index.html'] === 'string'
    ? snapFiles['dist/index.html']
    : (typeof snapFiles['index.html'] === 'string' ? snapFiles['index.html'] : '');
  if (!pageHtml) {
    const htmlEntry = Object.entries(snapFiles).find(
      ([rel, val]) => !rel.startsWith('.sliverback/') && /\.html?$/i.test(rel) && typeof val === 'string' && val.trim()
    );
    if (htmlEntry) pageHtml = htmlEntry[1];
  }
  const page = (pageHtml || hist.url)
    ? { ...(pageHtml ? { html: pageHtml } : {}), ...(hist.url ? { url: hist.url } : {}) }
    : undefined;

  let sm;
  try {
    sm = await loadSourceMedic();
  } catch (error) {
    return { ok: false, status: 501, siteKey, error: 'sourcemedic_unavailable', detail: error.message };
  }
  const { createClient, extractSources, mapAssets } = sm;
  const client = createClient({
    baseUrl: cfg.baseUrl || 'http://127.0.0.1:47822',
    apiKey: cfg.apiKey || undefined,
    timeoutMs: cfg.timeoutMs,
    ...(customFetch ? { fetch: customFetch } : {}),
  });

  const prior = createSnapshotPriorLookup(siteKey, prevRev, { storeDir });
  const pathToUrl = reverseAssetUrlMap(hist);
  const healStatus = readHealStatusDoc(snapFiles);
  const updatedJsFiles = {};
  const collectedManifests = {};
  const collectedSourcemaps = {};
  const fileErrors = [];
  let completedFiles = 0;

  onProgress?.({ completedFiles: 0, totalFiles: assets.length, currentFile: assets[0].path, healedFiles: [] });

  let results;
  try {
    results = await mapAssets(client, assets, {
      page,
      screenshotDataUrl: screenshotDataUrl || undefined,
      prior,
      signal,
      headers: requestId ? { 'X-Request-Id': requestId } : undefined,
      options: {
        mode,
        ...(clusterMode ? { clusterMode } : {}),
      },
      onResult: (asset, result) => {
        completedFiles++;
        const extracted = extractSources(result, asset.path);
        if (extracted) {
          const isDistAsset = asset.path.startsWith('dist/');
          const parentUrl = pathToUrl.get(asset.path) || null;
          const richModules = Array.isArray(result?.modules)
            ? result.modules.filter((m) => m && typeof m.virtualPath === 'string' && typeof m.code === 'string' && m.code.trim())
            : [];
          collectedSourcemaps[asset.path] = extracted.sourceMap;
          collectedSourcemaps[`${asset.path}.shipped`] = extracted.sourceMap;

          if (richModules.length > 0 && (isDistAsset || richModules.length > 1)) {
            // Write ONLY clean split healed modules into `src/` (never overwriting `dist/` or duplicating a monolith).
            const writtenModPaths = [];
            for (const mod of richModules) {
              const targetPath = mod.virtualPath.startsWith('src/') ? mod.virtualPath : `src/${mod.virtualPath.replace(/^dist\//, '')}`;
              updatedJsFiles[targetPath] = mod.code;
              writtenModPaths.push(targetPath);
              collectedManifests[targetPath] = {
                virtualPath: targetPath,
                parent_asset_url: parentUrl,
                parent_virtual_path: asset.path,
                slots: Array.isArray(mod.slots) ? mod.slots : [],
                summary: mod.summary || '',
                heal_status: 'healed',
                origin: extracted.origin,
                provenance: extracted.provenance,
              };
            }
            healStatus.bundles[asset.path] = {
              ...(healStatus.bundles[asset.path] || {}),
              status: 'healed',
              url: parentUrl,
              modules: writtenModPaths,
              origin: extracted.origin,
              updatedAt: new Date().toISOString(),
            };
          } else if (isDistAsset) {
            // Single-file healed output for a `dist/` bundle -> write to `src/` leaving `dist/` raw.
            const targetPath = extracted.virtualPath.startsWith('src/')
              ? extracted.virtualPath
              : `src/${asset.path.slice('dist/'.length)}`;
            updatedJsFiles[targetPath] = extracted.primaryCode;
            collectedManifests[targetPath] = {
              virtualPath: targetPath,
              parent_asset_url: parentUrl,
              parent_virtual_path: asset.path,
              heal_status: 'healed',
              origin: extracted.origin,
              provenance: extracted.provenance,
            };
            healStatus.bundles[asset.path] = {
              ...(healStatus.bundles[asset.path] || {}),
              status: 'healed',
              url: parentUrl,
              modules: [targetPath],
              origin: extracted.origin,
              updatedAt: new Date().toISOString(),
            };
          } else {
            // Legacy `src/` capture layout (backwards compatible with standalone Sliverback tests)
            updatedJsFiles[asset.path] = extracted.primaryCode;
            if (extracted.sources.length > 1) {
              for (const [sPath, sCode] of Object.entries(extracted.files)) {
                updatedJsFiles[sPath] = sCode;
              }
            }
            collectedManifests[asset.path] = {
              virtualPath: extracted.virtualPath,
              heal_status: 'healed',
              origin: extracted.origin,
              provenance: extracted.provenance,
            };
          }
        } else {
          fileErrors.push({
            file: asset.path,
            error: String(result?.error || 'empty_map_response'),
          });
        }
        onProgress?.({
          completedFiles,
          totalFiles: assets.length,
          currentFile: asset.path,
          healedFiles: Object.keys(updatedJsFiles),
        });
      },
    });
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      return {
        ok: false,
        status: 499,
        cancelled: true,
        error: 'heal_job_cancelled',
        siteKey,
        completedFiles,
        totalFiles: assets.length,
      };
    }
    return {
      ok: false,
      status: 502,
      error: String(err?.code || 'sourcemedic_request_failed'),
      detail: String(err?.message || err),
      siteKey,
      healedFiles: [],
    };
  }

  // SourceMedic maps a page in one whole-page request; when it had to map the files one request each
  // (too large for the service, or a service without whole-page support), say so and why.
  const wholePage = {
    wholePage: results?.wholePage !== false,
    ...(results?.fallbackReason ? { fallbackReason: results.fallbackReason, fallbackDetail: results.fallbackDetail } : {}),
  };

  if (!Object.keys(updatedJsFiles).length) {
    return {
      ok: false,
      status: 502,
      error: 'heal_failed_zero_files',
      siteKey,
      rev: prevRev,
      healedFiles: [],
      errors: fileErrors,
      ...wholePage,
    };
  }

  if (loadSiteHistory(siteKey, storeDir)?.latest_upstream !== prevRev) {
    return { ok: false, status: 409, error: 'snapshot_changed_during_heal', siteKey };
  }

  if (Object.keys(healStatus.bundles).length) {
    healStatus.updatedAt = new Date().toISOString();
    updatedJsFiles['.sliverback/heal_status.json'] = JSON.stringify(healStatus, null, 2) + '\n';
  }

  const revRes = createImmutableSnapshotRevision(siteKey, updatedJsFiles, {
    storeDir,
    manifestsByPath: collectedManifests,
    sourcemapsByPath: collectedSourcemaps,
    captureMethod: 'sourcemedic_heal',
  });
  if (!revRes.ok) {
    return { ok: false, status: 500, error: revRes.error || 'revision_commit_failed', siteKey };
  }

  return {
    ok: true,
    status: 200,
    siteKey,
    rev: revRes.rev,
    prevRev,
    healedFiles: revRes.writtenFiles,
    mappedCount: results.filter((r) => r?.ok).length,
    ...wholePage,
    ...(fileErrors.length ? { warnings: fileErrors } : {}),
  };
}

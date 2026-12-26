#!/usr/bin/env node
/**
 * Sliverback Ephemeral Working-Tree Preview Watcher (`workspace_watcher.mjs`).
 *
 * Watches a local coding-agent workspace directory and pushes debounced text file
 * edits to `POST /v1/preview` in memory (ZERO Git commits touched!), enabling
 * sub-second live browser previewing while iterating. Calling `stop()` closes all
 * file watchers and calls `DELETE /v1/preview` to restore committed overrides cleanly.
 */

import fs from 'node:fs';
import path from 'node:path';
import { sliverbackOwnerHeaders } from './daemon_client.mjs';
import { DEFAULT_MAX_BODY_BYTES } from './daemon_plugins.mjs';
import {
  isSiteKey,
  parseSliverbackUrl,
  resolveSliverbackAuthToken,
} from './sliverback_store.mjs';

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.sliverback', '.sliverback-handoff', '.vitamin-handoff']);
const IGNORED_FILES = new Set(['CLAUDE.md', 'HANDOFF_TASK.md', '.mcp.json']);
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.webm', '.ogg', '.wav',
  '.zip', '.tar', '.gz', '.bz2', '.7z', '.pdf', '.wasm', '.exe', '.bin',
]);

function shouldIgnoreRelPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return true;
  const parts = norm.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  for (let i = 0; i < parts.length; i++) {
    if (IGNORED_DIRS.has(parts[i])) return true;
  }
  const base = parts[parts.length - 1];
  if (IGNORED_FILES.has(base)) return true;
  if (base.endsWith('~') || base.endsWith('.swp') || base.endsWith('.tmp')) return true;
  return false;
}

function isLikelyBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Infer `siteKey` from `.sliverback/config.json`, `.sliverback/origin.json`,
 * or `.git/config` remote URL (`sliverback://...`).
 */
export function inferWorkspaceSiteKey(workspaceDir, { storeDir = null } = {}) {
  const absDir = path.resolve(String(workspaceDir || '.'));

  for (const rel of ['.sliverback/config.json', '.sliverback/origin.json']) {
    const p = path.join(absDir, rel);
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      const direct = String(parsed?.siteKey || parsed?.site_key || '').trim();
      if (direct && isSiteKey(direct)) return direct;
      const rawUrl = String(parsed?.cloneUrl || parsed?.clone_url || parsed?.url || '').trim();
      if (rawUrl) {
        const key = parseSliverbackUrl(rawUrl, { storeDir }).siteKey;
        if (key && isSiteKey(key)) return key;
      }
    } catch {}
  }

  const gitConfigPath = path.join(absDir, '.git', 'config');
  if (fs.existsSync(gitConfigPath)) {
    try {
      const raw = fs.readFileSync(gitConfigPath, 'utf8');
      const m = raw.match(/^\s*url\s*=\s*(sliverback(?:::|:\/\/)\S+)\s*$/m);
      if (m && m[1]) {
        const key = parseSliverbackUrl(m[1].trim(), { storeDir }).siteKey;
        if (key && isSiteKey(key)) return key;
      }
    } catch {}
  }

  return '';
}

/**
 * Recursively collect every editable text file in `workspaceDir` (any number, any size) for
 * ephemeral previewing via `POST /v1/preview`. `maxFiles`/`maxFileBytes` exist for callers that
 * want a bound; by default there is none, so a preview never silently drops part of the tree.
 */
export function collectWorkspacePreviewFiles(workspaceDir, { maxFiles = Infinity, maxFileBytes = Infinity } = {}) {
  const absDir = path.resolve(String(workspaceDir || '.'));
  const files = {};
  const collectedPaths = [];

  function walk(curDir, relPrefix) {
    if (collectedPaths.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (collectedPaths.length >= maxFiles) break;
      if (ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        walk(path.join(curDir, ent.name), rel);
        continue;
      }
      if (!ent.isFile()) continue;
      if (shouldIgnoreRelPath(rel)) continue;
      const ext = path.posix.extname(ent.name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) continue;

      const fullPath = path.join(curDir, ent.name);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile() || st.size > maxFileBytes) continue;
        const buf = fs.readFileSync(fullPath);
        if (isLikelyBinaryBuffer(buf)) continue;
        files[rel] = buf.toString('utf8');
        collectedPaths.push(rel);
      } catch {}
    }
  }

  walk(absDir, '');
  return files;
}

// Room for the rest of the preview request body (siteKey, workspaceDir, origin) next to `files`.
const PREVIEW_ENVELOPE_BYTES = 16 * 1024;

/**
 * Read a site workspace's working tree for `POST /v1/preview`, enforcing the daemon's request body
 * limit (`DEFAULT_MAX_BODY_BYTES`) instead of silently truncating files.
 */
export function readWorkspaceFilesForPreview(workspaceDir, { maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  const root = path.resolve(workspaceDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`workspace_dir_not_found:${root}`);
  }
  const files = collectWorkspacePreviewFiles(root);
  const fileCount = Object.keys(files).length;
  const bytes = Buffer.byteLength(JSON.stringify(files), 'utf8') + PREVIEW_ENVELOPE_BYTES;
  if (bytes > maxBodyBytes) {
    const largest = Object.entries(files)
      .map(([rel, content]) => [rel, Buffer.byteLength(content, 'utf8')])
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);
    const err = new Error(
      `The working tree of ${root} (${fileCount} files, about ${bytes} bytes as a preview request) is over the daemon's `
      + `request limit of ${maxBodyBytes} bytes. Largest files: ${largest.map(([rel, n]) => `${rel} (${n} B)`).join(', ')}. `
      + 'Remove generated or vendored files from the workspace, or start the daemon with a larger SLIVERBACK_MAX_BODY_BYTES.',
    );
    Object.assign(err, { code: 'preview_too_large', bytes, limitBytes: maxBodyBytes, fileCount, largest });
    throw err;
  }
  return { root, files, fileCount, bytes };
}

/**
 * Watch a Sliverback workspace directory and stream debounced working-tree edits
 * to the daemon's ephemeral preview endpoint (`POST /v1/preview`).
 */
export function startWorkspaceWatch({
  workspaceDir,
  daemonUrl = 'http://127.0.0.1:47821',
  daemonToken = '',
  siteKey = '',
  debounceMs = 120,
  onSync = null,
  storeDir = null,
} = {}) {
  if (!workspaceDir) {
    throw new Error('workspaceDir is required');
  }
  const absDir = path.resolve(String(workspaceDir));
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${absDir}`);
  }

  const explicitSiteKey = String(siteKey || '').trim();
  const resolvedSiteKey = explicitSiteKey || inferWorkspaceSiteKey(absDir, { storeDir });
  if (!resolvedSiteKey || !isSiteKey(resolvedSiteKey)) {
    throw new Error(`Unable to determine valid siteKey for workspace: ${absDir}`);
  }

  const baseUrl = String(daemonUrl || 'http://127.0.0.1:47821').trim().replace(/\/+$/, '');
  const resolvedToken = resolveSliverbackAuthToken(storeDir, daemonToken);
  const effectiveDebounce = Math.max(10, Number(debounceMs) || 120);

  function buildHeaders(extra = {}) {
    const h = { ...sliverbackOwnerHeaders(), ...extra };
    if (resolvedToken) {
      h.Authorization = `Bearer ${resolvedToken}`;
      h['X-Sliverback-Token'] = resolvedToken;
    }
    return h;
  }

  let stopped = false;
  let debounceTimer = null;
  let pollTimer = null;
  let syncInFlight = null; // promise of the running sync
  let resyncQueued = false;
  const watchers = new Map(); // absPath -> FSWatcher

  function syncNow() {
    if (syncInFlight || stopped) return runSync();
    syncInFlight = runSync().finally(() => {
      syncInFlight = null;
      if (resyncQueued && !stopped) {
        resyncQueued = false;
        scheduleSync();
      }
    });
    return syncInFlight;
  }

  async function runSync() {
    if (stopped) {
      return { ok: false, error: 'watcher_stopped', siteKey: resolvedSiteKey, fileCount: 0, elapsedMs: 0, paths: [] };
    }
    if (syncInFlight) {
      resyncQueued = true;
      return { ok: true, queued: true, siteKey: resolvedSiteKey, fileCount: 0, elapsedMs: 0, paths: [] };
    }
    const t0 = Date.now();
    try {
      const files = collectWorkspacePreviewFiles(absDir);
      const paths = Object.keys(files).sort();
      const resp = await fetch(`${baseUrl}/v1/preview`, {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ siteKey: resolvedSiteKey, files }),
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10_000) : undefined,
      });
      let data = null;
      try { data = await resp.json(); } catch {}
      const elapsedMs = Date.now() - t0;
      const result = {
        ok: Boolean(resp.ok && data?.ok !== false),
        status: resp.status,
        siteKey: resolvedSiteKey,
        fileCount: data?.fileCount ?? paths.length,
        elapsedMs,
        paths: Array.isArray(data?.paths) ? data.paths : paths,
        ...(data?.updatedAt ? { updatedAt: data.updatedAt } : {}),
        ...(!resp.ok || data?.ok === false ? { error: data?.error || `HTTP_${resp.status}` } : {}),
      };
      if (typeof onSync === 'function') {
        try { onSync(result); } catch {}
      }
      return result;
    } catch (err) {
      const elapsedMs = Date.now() - t0;
      const result = {
        ok: false,
        siteKey: resolvedSiteKey,
        fileCount: 0,
        elapsedMs,
        paths: [],
        error: String(err?.message || err),
      };
      if (typeof onSync === 'function') {
        try { onSync(result); } catch {}
      }
      return result;
    }
  }

  function scheduleSync() {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!stopped) void syncNow();
    }, effectiveDebounce);
    if (typeof debounceTimer.unref === 'function') debounceTimer.unref();
  }

  function onFsEvent(baseRel, _eventType, filename) {
    if (stopped) return;
    if (filename) {
      const rel = baseRel
        ? `${baseRel}/${String(filename).replace(/\\/g, '/')}`
        : String(filename).replace(/\\/g, '/');
      if (shouldIgnoreRelPath(rel)) return;
    }
    scheduleSync();
  }

  function attachFallbackDirectoryWatchers(dirPath, relPrefix = '') {
    if (stopped || watchers.has(dirPath)) return;
    try {
      const w = fs.watch(dirPath, { persistent: true }, (eventType, filename) => {
        onFsEvent(relPrefix, eventType, filename);
        if (filename) {
          const childAbs = path.join(dirPath, String(filename));
          const childRel = relPrefix ? `${relPrefix}/${String(filename)}` : String(filename);
          if (!shouldIgnoreRelPath(childRel)) {
            try {
              if (fs.existsSync(childAbs) && fs.statSync(childAbs).isDirectory()) {
                attachFallbackDirectoryWatchers(childAbs, childRel);
              }
            } catch {}
          }
        }
      });
      w.on('error', () => {
        watchers.delete(dirPath);
      });
      watchers.set(dirPath, w);
    } catch {
      return;
    }

    try {
      for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        if (IGNORED_DIRS.has(ent.name)) continue;
        const nextAbs = path.join(dirPath, ent.name);
        const nextRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        attachFallbackDirectoryWatchers(nextAbs, nextRel);
      }
    } catch {}
  }

  function snapshotFingerprint() {
    const parts = [];
    const scan = (curDir, relPrefix) => {
      let entries;
      try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          if (IGNORED_DIRS.has(ent.name)) continue;
          scan(path.join(curDir, ent.name), rel);
          continue;
        }
        if (!ent.isFile() || shouldIgnoreRelPath(rel)) continue;
        try {
          const st = fs.statSync(path.join(curDir, ent.name));
          parts.push(`${rel}:${st.size}:${st.mtimeMs}`);
        } catch {}
      }
    };
    scan(absDir, '');
    return parts.sort().join('\n');
  }

  function startPollingFallback() {
    if (stopped || pollTimer) return;
    let lastFp = snapshotFingerprint();
    const intervalMs = Math.max(80, Math.min(400, effectiveDebounce));
    pollTimer = setInterval(() => {
      if (stopped) return;
      const nextFp = snapshotFingerprint();
      if (nextFp !== lastFp) {
        lastFp = nextFp;
        scheduleSync();
      }
    }, intervalMs);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  // On Linux, Node's `{ recursive: true }` silently swallows EMFILE/ENOSPC errors inside subdirectories,
  // so prefer explicit per-directory watchers on Linux (which throw EMFILE synchronously and fall back
  // cleanly to polling) and native recursive watch on macOS/Windows.
  if (process.platform === 'linux') {
    attachFallbackDirectoryWatchers(absDir, '');
  } else {
    try {
      const rootWatcher = fs.watch(absDir, { recursive: true, persistent: true }, (eventType, filename) => {
        onFsEvent('', eventType, filename);
      });
      rootWatcher.on('error', () => {
        watchers.delete(absDir);
        if (watchers.size === 0) startPollingFallback();
      });
      watchers.set(absDir, rootWatcher);
    } catch {
      attachFallbackDirectoryWatchers(absDir, '');
    }
  }
  if (watchers.size === 0) {
    startPollingFallback();
  }

  async function stop() {
    stopped = true;
    resyncQueued = false;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const w of watchers.values()) {
      try { w.close(); } catch {}
    }
    watchers.clear();
    // A sync still in flight would re-create the preview after it is cleared.
    if (syncInFlight) await syncInFlight.catch(() => {});
    try {
      const resp = await fetch(`${baseUrl}/v1/preview?siteKey=${encodeURIComponent(resolvedSiteKey)}`, {
        method: 'DELETE',
        headers: buildHeaders(),
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
      });
      let data = null;
      try { data = await resp.json(); } catch {}
      return {
        ok: Boolean(resp.ok && data?.ok !== false),
        siteKey: resolvedSiteKey,
        cleared: Boolean(data?.cleared),
      };
    } catch (err) {
      return { ok: false, siteKey: resolvedSiteKey, error: String(err?.message || err) };
    }
  }

  return {
    siteKey: resolvedSiteKey,
    workspaceDir: absDir,
    syncNow,
    stop,
  };
}

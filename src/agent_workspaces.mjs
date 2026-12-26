/**
 * Opening, syncing, and publishing a site's Git workspace for external coding agents.
 *
 * `resolveAgentSite` finds the saved site for a tab/URL (or captures it via the tab bridge or
 * `/v1/capture`); `stageSiteWorkspace` clones & stages instructions; `syncWorkspace` brings
 * upstream/healed source into a clone without touching uncommitted user edits; `publishWorkspace`
 * commits & pushes `origin HEAD`.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ensurePrivateDirectory,
  getSiteDir,
  isSiteKey,
  loadSiteHistory,
  loadSnapshotFiles,
  parseSliverbackUrl,
  resolvePublicationPaths,
} from './sliverback_store.mjs';
import { listChanges } from './change_history.mjs';
import { prepareAgentHandoffWorkspace } from './agent_handoff.mjs';

const execFileAsync = promisify(execFile);
const CORE_BIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin');

const originOf = (value) => { try { return new URL(value).origin; } catch { return ''; } };

export const cloneUrlFor = (url, siteKey) => (url
  ? `sliverback://${url.replace(/^https?:\/\//i, (m) => `${m.slice(0, -3).toLowerCase()}/`)}`
  : `sliverback://${siteKey}`);

/** Git's environment for a workspace of this owner; `NO_RECAPTURE` uses what is already stored. */
export function workspaceGitEnv(ctx, { extraBinDirs = [], noRecapture = true } = {}) {
  return {
    ...process.env,
    SLIVERBACK_HOME: ctx.ownerDir,
    SLIVERBACK_DAEMON_URL: ctx.api.url,
    SLIVERBACK_AUTH_HOME: ctx.api.baseStoreDir,
    ...(ctx.api.token ? { SLIVERBACK_AUTH_TOKEN: ctx.api.token } : {}),
    SLIVERBACK_CONTAINER: ctx.owner?.containerId || '',
    SLIVERBACK_PROFILE: ctx.owner?.profileId || '',
    ...(noRecapture ? { SLIVERBACK_NO_RECAPTURE: '1' } : {}),
    GIT_TERMINAL_PROMPT: '0',
    PATH: [...extraBinDirs, CORE_BIN_DIR, process.env.PATH || '/usr/bin:/bin'].filter(Boolean).join(path.delimiter),
  };
}

/** Commits need an author. Users without a global Git identity get one for this clone only. */
async function ensureAuthor(git, { authorName = 'Sliverback', authorEmail = 'sliverback@localhost' } = {}) {
  if (await git('config', 'user.email').catch(() => '')) return;
  await git('config', 'user.name', authorName);
  await git('config', 'user.email', authorEmail);
}

/**
 * Bring recovered source into the clone at `dir`. A clean clone is updated, with local commits kept on
 * top. With uncommitted edits only `file` is refreshed, and only if nobody changed it.
 */
export async function syncWorkspace(ctx, siteKey, dir, {
  file = '',
  bin = 'sliverback',
  authorName = 'Sliverback',
  authorEmail = 'sliverback@localhost',
  extraBinDirs = [],
} = {}) {
  if (!fs.existsSync(path.join(dir, '.git'))) return { updated: false, reason: 'not_a_clone' };
  const env = workspaceGitEnv(ctx, { extraBinDirs });
  const git = async (...args) => (await execFileAsync('git', ['-C', dir, ...args],
    { env, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
  try {
    await ensureAuthor(git, { authorName, authorEmail });
    const before = await git('rev-parse', 'HEAD');
    await git('fetch', '-q', 'origin');
    if (!(await git('status', '--porcelain'))) {
      try {
        await git('merge', '-q', '--ff-only', 'origin/main');
      } catch {
        try { await git('rebase', '-q', 'origin/upstream'); } catch {
          await git('rebase', '--abort').catch(() => {});
          return { updated: false, reason: 'conflict', message: `Your commits conflict with the recovered source. Run \`${bin} pull\` to resolve it.` };
        }
      }
      return { updated: (await git('rev-parse', 'HEAD')) !== before };
    }
    if (file) {
      const target = path.resolve(dir, file);
      const inside = path.relative(dir, target);
      if (inside.startsWith('..') || path.isAbsolute(inside) || !inside.startsWith('src')) return { updated: false, reason: 'not_a_source_file' };
      if (await git('status', '--porcelain', '--', file) || await git('diff', '--name-only', 'origin/upstream@{1}...HEAD', '--', file).catch(() => '')) {
        return { updated: false, reason: 'file_has_edits' };
      }
      const rev = loadSiteHistory(siteKey, ctx.ownerDir)?.latest_upstream;
      const source = rev && loadSnapshotFiles(siteKey, rev, ctx.ownerDir)?.[inside.split(path.sep).join('/')];
      if (typeof source !== 'string') return { updated: false, reason: 'file_not_found' };
      const changed = fs.readFileSync(target, 'utf8') !== source;
      if (changed) fs.writeFileSync(target, source);
      return { updated: changed };
    }
    return { updated: false, reason: 'uncommitted_edits', message: `Commit your edits, then run \`${bin} heal\` again to bring in the recovered source.` };
  } catch (error) {
    return { updated: false, reason: 'git_failed', message: String(error.stderr || error.message).trim().slice(0, 400) };
  }
}

export function listTopEditableFiles(workspaceDir, editIn, limit = 12) {
  const base = editIn === '.' ? workspaceDir : path.join(workspaceDir, editIn);
  if (!fs.existsSync(base)) return [];
  const found = [];
  const walk = (dir) => {
    if (found.length >= limit * 3) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(?:m?js|cjs|jsx|tsx?|css|html?)$/i.test(entry.name)) {
        found.push(path.relative(workspaceDir, full).split(path.sep).join('/'));
      }
    }
  };
  try { walk(base); } catch {}
  return found.sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, limit);
}

/** Capture an address without the user's browser session. */
async function captureAddress(ctx, target) {
  const fail = (status, error, message) => ({ failure: { status, body: { ok: false, error, message } } });
  const response = await fetch(`${ctx.api.url}/v1/capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(ctx.api.token ? { Authorization: `Bearer ${ctx.api.token}` } : {}) },
    body: JSON.stringify({ url: target }),
  });
  const captured = await response.json().catch(() => ({}));
  if (!captured.siteKey) return fail(502, 'capture_failed', captured.detail || captured.error || `HTTP ${response.status}`);
  return { siteKey: captured.siteKey, url: captured.url || target, tab: null };
}

function siteHasCapturedRoute(hist, targetUrl) {
  if (!hist || !targetUrl) return false;
  let normTarget = targetUrl;
  try {
    const u = new URL(targetUrl);
    u.hash = '';
    normTarget = u.href;
  } catch {}
  const check = (raw) => {
    if (!raw) return false;
    try {
      const u = new URL(raw);
      u.hash = '';
      return u.href === normTarget;
    } catch {
      return raw === normTarget;
    }
  };
  if (check(hist.url)) return true;
  if (Array.isArray(hist.routes) && hist.routes.some(check)) return true;
  return Object.keys(hist.asset_map || {}).some(check);
}

/**
 * Fold an additional sibling route into an existing origin workspace (preferring a live privileged
 * tab capture so auth-gated HTML and lazy SPA chunks are included, falling back to `/v1/routes/add`).
 */
async function attachRouteToWorkspace(ctx, { siteKey, targetUrl, tab = null, tabBridge = null }) {
  const hist = loadSiteHistory(siteKey, ctx.ownerDir);
  if (!hist || siteHasCapturedRoute(hist, targetUrl)) return { routeAdded: false };
  if (tab && tabBridge) {
    try {
      const res = await tabBridge.ask({
        kind: 'add_route',
        origin: originOf(tab.url || targetUrl),
        tabId: tab.id,
        payload: { siteKey, url: targetUrl },
        broadcast: ctx.broadcast,
        timeoutMs: 60_000,
      });
      if (res?.ok && res.data?.ok !== false) {
        return { routeAdded: true, routeUrl: res.data?.routeUrl || targetUrl, virtualPath: res.data?.virtualPath || '' };
      }
    } catch {}
  }
  try {
    const resp = await fetch(`${ctx.api.url}/v1/routes/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(ctx.api.token ? { Authorization: `Bearer ${ctx.api.token}` } : {}),
        ...(ctx.owner?.containerId ? { 'X-Vitamin-Container': ctx.owner.containerId } : {}),
        ...(ctx.owner?.profileId ? { 'X-Vitamin-Profile': ctx.owner.profileId } : {}),
      },
      body: JSON.stringify({ siteKey, url: targetUrl }),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok && data.ok) {
      return { routeAdded: true, routeUrl: data.routeUrl || targetUrl, virtualPath: data.virtualPath || '' };
    }
  } catch {}
  return { routeAdded: false };
}

/**
 * The saved site an agent means: the tab in front, tab `tabId`, or `url`. A site that is open is saved
 * from the user's own tab; an address that isn't open is captured via `/v1/capture`.
 * By default (`separatePage: false`), opening a sibling path on an origin that already has a workspace
 * folds that path (and its lazy chunks) into the existing origin workspace (`routes/<slug>.html`).
 */
export async function resolveAgentSite(ctx, { tabBridge, url = '', tabId = null, separatePage = false, productName = 'Sliverback' } = {}) {
  const fail = (status, error, message) => ({ failure: { status, body: { ok: false, error, message } } });
  const connected = ctx.api.sseClientCount() > 0;
  let origin = '';
  if (url) {
    try { origin = originOf(parseSliverbackUrl(url, { storeDir: ctx.ownerDir }).targetUrl || url); } catch { return fail(400, 'invalid_page_url', `Not a web address: ${url}`); }
  } else if (!connected) {
    const msg = productName === 'Sliverback'
      ? 'No browser extension is connected. Open your browser with the Sliverback extension, or pass a URL.'
      : `${productName} isn’t connected. Open it, or pass an address.`;
    return fail(503, 'browser_not_connected', msg);
  }

  const tab = connected && tabBridge ? await tabBridge.findTab(ctx, { tabId, origin }).catch(() => null) : null;
  if (!url && !originOf(tab?.url)) return fail(404, 'no_web_page', tabId === null ? 'The tab in front isn’t a web page.' : `Tab ${tabId} isn’t an open web page.`);

  const target = url && /^https?:/i.test(url) ? url : tab?.url || url;
  const sites = ctx.api.listSites(ctx.ownerDir);
  const exactKnown = sites.find((s) => s.url === target)
    || sites.find((s) => siteHasCapturedRoute(loadSiteHistory(s.siteKey, ctx.ownerDir), target));
  if (exactKnown) return { siteKey: exactKnown.siteKey, url: exactKnown.url, tab };

  if (!separatePage) {
    // Prefer an enabled non-speculative workspace on the same origin so edits stay in one repo.
    const sameOrigin = sites.filter((s) => originOf(s.url) === originOf(target) && s.enabled !== false);
    const known = sameOrigin.find((s) => !s.speculative) || sameOrigin[0] || sites.find((s) => originOf(s.url) === originOf(target));
    if (known) {
      const attached = await attachRouteToWorkspace(ctx, { siteKey: known.siteKey, targetUrl: target, tab, tabBridge });
      return {
        siteKey: known.siteKey,
        url: known.url,
        tab,
        ...(attached.routeAdded ? { routeAdded: true, routeUrl: attached.routeUrl, routeVirtualPath: attached.virtualPath } : {}),
      };
    }
  }
  if (tab && tabBridge) {
    const saved = await tabBridge.ask({ kind: 'save_site', origin: originOf(tab.url), tabId: tab.id, broadcast: ctx.broadcast, timeoutMs: 120_000 });
    if (saved.ok && saved.data?.siteKey) return { siteKey: saved.data.siteKey, url: saved.data.url || tab.url, tab };
    // If the extension does not implement `save_site`, fall back to daemon HTTP capture when a URL is known.
    if (saved.error && saved.error !== 'unsupported_kind' && !/^https?:/i.test(target)) {
      return fail(502, 'capture_failed', saved.error || 'The browser could not save this page.');
    }
    if (!saved.ok && saved.error !== 'unsupported_kind') {
      return fail(502, 'capture_failed', saved.error || 'The browser could not save this page.');
    }
  }
  return captureAddress(ctx, target);
}

/** Resolve the site and stage its git workspace: the handoff clone shared by coding agents. */
export async function stageSiteWorkspace(ctx, body, {
  dryRun = false,
  prepareHandoff = prepareAgentHandoffWorkspace,
  stagingDir = '.sliverback-handoff',
  extraPrepareOpts = null,
} = {}) {
  const ownerDir = ctx.ownerDir;
  const rawUrl = String(body.url || '').trim();
  let parsed = null;
  if (rawUrl) {
    try { parsed = parseSliverbackUrl(rawUrl, { storeDir: ownerDir }); } catch { ctx.error(400, 'invalid_page_url'); }
  }
  const siteKey = String(body.siteKey || '').trim() || parsed?.siteKey || '';
  if (!siteKey) return { error: ctx.json(400, { ok: false, error: 'missing_site_key_or_url' }) };
  if (!isSiteKey(siteKey)) return { error: ctx.json(400, { ok: false, error: 'invalid_site_key' }) };
  const siteUrl = loadSiteHistory(siteKey, ownerDir)?.url || parsed?.targetUrl || '';
  const cloneUrl = cloneUrlFor(siteUrl, siteKey);
  const daemonUrl = ctx.api.url;
  const workspacesRoot = path.join(ownerDir, 'workspaces');
  if (!dryRun && !body.targetDir && !body.workspaceDir) ensurePrivateDirectory(workspacesRoot);
  const task = String(body.task || '').trim();
  const env = {
    ...process.env,
    SLIVERBACK_HOME: ownerDir,
    SLIVERBACK_DAEMON_URL: daemonUrl,
    SLIVERBACK_AUTH_HOME: ctx.api.baseStoreDir,
    ...(ctx.owner?.containerId ? { SLIVERBACK_CONTAINER: ctx.owner.containerId } : {}),
    ...(ctx.owner?.profileId ? { SLIVERBACK_PROFILE: ctx.owner.profileId } : {}),
  };
  const extra = typeof extraPrepareOpts === 'function' ? extraPrepareOpts({ siteKey, siteUrl, ownerDir, dryRun }) : (extraPrepareOpts || {});
  const prepared = prepareHandoff({
    siteKey,
    cloneUrl,
    siteUrl,
    url: siteUrl,
    targetDir: body.targetDir || body.workspaceDir ? path.resolve(String(body.targetDir || body.workspaceDir)) : path.join(workspacesRoot, siteKey),
    task,
    daemonUrl,
    stagingDir,
    autoClone: body.autoClone !== false,
    dryRun,
    env,
    ...extra,
  });
  return { siteKey, siteUrl, cloneUrl, daemonUrl, task, env, prepared };
}

/**
 * Commit & push a site workspace: stages edits, commits with a safe default Git author if none is
 * configured globally, pushes `origin HEAD:refs/heads/main`, and returns publication metadata.
 */
export async function publishWorkspace(ctx, siteKey, workspaceDir, {
  message = 'Update website via Sliverback',
  env = null,
  authorName = 'Sliverback',
  authorEmail = 'sliverback@localhost',
  extraBinDirs = [],
} = {}) {
  const cleanMsg = String(message || '').trim().slice(0, 240) || 'Update website via Sliverback';
  const gitEnv = env || workspaceGitEnv(ctx, { extraBinDirs, noRecapture: false });
  const runGit = (args, timeout = 60_000) => execFileAsync('git', ['-C', workspaceDir, ...args], {
    env: gitEnv,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  });

  const porcelain = (await runGit(['status', '--porcelain'], 10_000)).stdout.trim();
  let committed = false;
  if (porcelain) {
    await runGit(['add', '-A'], 15_000);
    await runGit(['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '-m', cleanMsg], 15_000);
    committed = true;
  }

  let pushOutput = '';
  try {
    const push = await runGit(['push', 'origin', 'HEAD:refs/heads/main'], 90_000);
    pushOutput = [push.stdout, push.stderr].map((s) => s.trim()).filter(Boolean).join('\n');
  } catch (err) {
    const detail = [err?.stderr, err?.stdout, err?.message].filter(Boolean).map((s) => String(s).trim()).join('\n').slice(0, 1500);
    return {
      ok: false,
      siteKey,
      committed,
      pushed: false,
      error: detail || 'git_push_failed',
    };
  }

  let commit = '';
  try { commit = (await runGit(['rev-parse', '--short', 'HEAD'], 5_000)).stdout.trim(); } catch {}
  const hist = loadSiteHistory(siteKey, ctx.ownerDir);
  const activePub = hist?.live_publication && hist.live_publication !== 'upstream' ? hist.live_publication : null;
  let integrationModes = [];
  let overrideCount = 0;
  if (activePub) {
    try {
      const ovPath = resolvePublicationPaths(getSiteDir(siteKey, ctx.ownerDir), hist)?.manifest;
      if (ovPath && fs.existsSync(ovPath)) {
        const manifest = JSON.parse(fs.readFileSync(ovPath, 'utf8'));
        const entries = Object.values(manifest?.overrides || {});
        overrideCount = entries.filter((e) => e?.changed !== false).length;
        integrationModes = [...new Set(entries.map((e) => e?.integrationMode).filter(Boolean))];
      }
    } catch {}
  }
  let latestChange = null;
  try {
    latestChange = listChanges(ctx.ownerDir, siteKey, { limit: 1 })[0] || null;
  } catch {}

  return {
    ok: true,
    siteKey,
    committed,
    pushed: true,
    commit,
    message: cleanMsg,
    publicationId: activePub,
    changeId: latestChange?.changeId || null,
    overrideCount,
    integrationModes,
    ...(pushOutput ? { pushOutput: pushOutput.slice(0, 1500) } : {}),
  };
}

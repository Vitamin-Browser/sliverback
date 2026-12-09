/**
 * Sliverback Source Hooks (`src/source_hooks.mjs`).
 *
 * Unifies:
 *   - Pure hook splicing (`resolveHookSplice`, `applyHealedSourceHooks`) from `./source_hooks_core.mjs`
 *   - Direct override compilation (`compileSourceHooksToOverrides`: `applyHealedSourceHooks` -> `integrateAgentPush`)
 *   - Workspace file loading & prompt selection (`loadEditableWorkspaceFiles`, `selectWorkspaceFilesForPrompt`)
 *   - Site-level source hook publishing (`applySourceHooksToSite`) and 1-turn Pre-Push auto-repair loop
 *     (`applySourceHooksWithRepair`)
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveHookSplice, applyHealedSourceHooks } from './source_hooks_core.mjs';
import { integrateAgentPush } from './reverse_splice_engine.mjs';
import {
  getSiteDir,
  loadSiteHistory,
  loadSnapshotFiles,
  materializeAndPublishPush,
  resolvePublicationPaths,
} from './sliverback_store.mjs';

export { resolveHookSplice, applyHealedSourceHooks };

export const SOURCE_HOOK_REPAIR_INSTRUCTION =
  'Retry source_hooks are applied from scratch against the ORIGINAL Healed SourceMedic Workspace Files above (NOT your previous attempt). Fix the virtual_path/find anchor or syntax error, preserve existing function arity (never append extra positional parameters), and return the corrected JSON plan.';

/**
 * Compose `applyHealedSourceHooks` -> `integrateAgentPush` to compile Plane-2 `source_hooks`
 * straight into browser overrides (with full Mode C Pre-Push Verification Gate).
 */
export async function compileSourceHooksToOverrides({
  siteKey,
  baseFiles = {},
  hooks = [],
  symbolTable = null,
  rawAssetsByUrl = {},
  assetMap = {},
  wsDir,
  ovDir,
  allowUnsafe = false,
}) {
  if (!Array.isArray(hooks) || hooks.length === 0) {
    return { ok: true, applied: false, count: 0, editedFiles: { ...baseFiles }, overrides: {} };
  }
  const hooked = applyHealedSourceHooks(baseFiles, hooks);
  if (!hooked.ok) {
    return {
      ok: false,
      error: 'source_hook_apply_failed',
      diagnostics: hooked.diagnostics || [],
      overrides: {},
    };
  }
  const pushed = await integrateAgentPush({
    siteKey,
    baseFiles,
    editedFiles: hooked.editedFiles,
    symbolTable,
    rawAssetsByUrl,
    assetMap,
    wsDir,
    ovDir,
    allowUnsafe,
  });
  if (!pushed.ok) {
    return {
      ...pushed,
      ok: false,
      error: pushed.error || 'pre_push_gate_rejected',
      diagnostics: pushed.diagnostics || pushed.gate?.errors || [],
      overrides: pushed.overrides || {},
    };
  }
  return {
    ...pushed,
    ok: true,
    applied: true,
    count: hooks.length,
    editedFiles: hooked.editedFiles,
  };
}

/** The upstream snapshot overlaid with the live publication's workspace. */
export function loadEditableWorkspaceFiles(siteKey, hist, ownerDir) {
  if (!hist || !hist.latest_upstream || !siteKey) return {};
  const base = loadSnapshotFiles(siteKey, hist.latest_upstream, ownerDir) || {};
  const wsDir = resolvePublicationPaths(getSiteDir(siteKey, ownerDir), hist)?.workspace;
  if (wsDir && fs.existsSync(wsDir)) {
    const walk = (d, pref = '') => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        const rel = pref ? `${pref}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(full, rel);
        else {
          try { base[rel] = fs.readFileSync(full, 'utf8'); } catch {}
        }
      }
    };
    try { walk(wsDir); } catch {}
  }
  return base;
}

/** Select the highest-signal healed workspace files for a model prompt within a char budget. */
export function selectWorkspaceFilesForPrompt(siteCtx, queryText, ownerDir, { maxFiles = 6, maxChars = 12000 } = {}) {
  if (!siteCtx?.hist?.latest_upstream || !siteCtx.siteKey) return {};
  const allFiles = loadEditableWorkspaceFiles(siteCtx.siteKey, siteCtx.hist, ownerDir);
  const tokens = String(queryText || '').toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 3);
  const candidates = [];
  for (const [rel, content] of Object.entries(allFiles)) {
    if (typeof content !== 'string' || !content.trim()) continue;
    if (rel.startsWith('.sliverback/') || rel === 'AGENTS.md') continue;
    if (!/\.(?:m?js|jsx|ts|tsx|css|html?)$/i.test(rel)) continue;
    let score = rel.startsWith('src/') ? 10 : (rel.endsWith('.js') || rel.endsWith('.mjs') ? 6 : 2);
    const hay = `${rel}\n${content.slice(0, 4000)}`.toLowerCase();
    for (const tok of tokens) if (hay.includes(tok)) score += 4;
    if (siteCtx.symbolTable?.files && Object.hasOwn(siteCtx.symbolTable.files, rel)) score += 5;
    candidates.push({ rel, content, score });
  }
  candidates.sort((a, b) => (b.score - a.score) || (a.content.length - b.content.length));
  const selected = {};
  let used = 0;
  for (const c of candidates.slice(0, maxFiles)) {
    if (used >= maxChars) break;
    selected[c.rel] = c.content.slice(0, Math.max(400, Math.min(4000, maxChars - used)));
    used += selected[c.rel].length;
  }
  return selected;
}

/**
 * Apply a plan's `source_hooks` to the healed workspace and publish it like a Git push.
 * Optionally invokes `notifyPublication(siteKey, storeDir, meta, { owner })` so the daemon
 * broadcasts the publication and waits for the browser to load it.
 */
export async function applySourceHooksToSite(
  siteKey,
  sourceHooks,
  { storeDir, ownerDir, summary = 'Sliverback source_hooks update', notifyPublication = null, owner = null } = {},
) {
  if (!Array.isArray(sourceHooks) || sourceHooks.length === 0) {
    return { ok: true, applied: false, count: 0 };
  }
  const dir = storeDir || ownerDir;
  const hist = loadSiteHistory(siteKey, dir);
  if (!hist || !hist.latest_upstream) {
    return {
      ok: false,
      error: 'site_not_captured_or_healed',
      diagnostics: [{ kind: 'site_not_captured_or_healed', message: 'Capture and heal this site with SourceMedic before applying source_hooks.' }],
    };
  }
  const hooked = applyHealedSourceHooks(loadEditableWorkspaceFiles(siteKey, hist, dir), sourceHooks);
  if (!hooked.ok) {
    return { ok: false, error: 'source_hook_apply_failed', diagnostics: hooked.diagnostics || [] };
  }
  const pub = await materializeAndPublishPush(siteKey, hooked.editedFiles, {
    storeDir: dir,
    commitMessage: summary,
    daemonUrl: null,
  });
  if (!pub.ok) {
    return { ok: false, error: pub.error || 'pre_push_gate_rejected', diagnostics: pub.diagnostics || [] };
  }
  const notified = typeof notifyPublication === 'function'
    ? await notifyPublication(siteKey, dir, { source: 'source_hooks', mode: pub.mode }, { owner })
    : null;
  return {
    ok: true,
    applied: true,
    count: sourceHooks.length,
    mode: pub.mode,
    rev: pub.rev,
    changed_count: pub.changed_count,
    browser_loaded: Boolean(notified?.browser_loaded),
  };
}

/**
 * Apply `plan.source_hooks` to a site with an automatic 1-turn Pre-Push / anchor repair loop.
 * When attempt 1 fails and `requestRepair` is provided, calls `requestRepair({ error, diagnostics,
 * instruction, failedPlan, failedReply })` and retries from scratch against the original workspace files.
 */
export async function applySourceHooksWithRepair({
  siteKey,
  plan,
  reply = '',
  summary = '',
  storeDir,
  ownerDir,
  notifyPublication = null,
  owner = null,
  requestRepair = null,
} = {}) {
  if (!Array.isArray(plan?.source_hooks) || plan.source_hooks.length === 0) {
    return { ok: true, applied: false, count: 0, plan, reply, sourceHooksResult: null };
  }
  let sourceHooksResult = await applySourceHooksToSite(siteKey, plan.source_hooks, {
    storeDir,
    ownerDir,
    summary: plan.summary || reply || summary || 'Sliverback source_hooks update',
    notifyPublication,
    owner,
  });
  let nextPlan = plan;
  let nextReply = reply;

  if (!sourceHooksResult.ok && typeof requestRepair === 'function') {
    const repairResult = await requestRepair({
      error: sourceHooksResult.error,
      diagnostics: sourceHooksResult.diagnostics,
      instruction: SOURCE_HOOK_REPAIR_INSTRUCTION,
      failedPlan: plan,
      failedReply: reply,
    });
    if (repairResult?.plan && Array.isArray(repairResult.plan.source_hooks) && repairResult.plan.source_hooks.length > 0) {
      const retryRes = await applySourceHooksToSite(siteKey, repairResult.plan.source_hooks, {
        storeDir,
        ownerDir,
        summary: repairResult.plan.summary || repairResult.reply || summary || 'Sliverback source_hooks repair',
        notifyPublication,
        owner,
      });
      if (retryRes.ok) {
        nextPlan = repairResult.plan;
        nextReply = repairResult.reply ?? reply;
        sourceHooksResult = { ...retryRes, repaired_turn2: true };
      } else {
        sourceHooksResult = { ...retryRes, repaired_turn2_attempted: true };
      }
    }
  }

  return {
    ok: Boolean(sourceHooksResult?.ok),
    applied: Boolean(sourceHooksResult?.ok && sourceHooksResult?.applied),
    plan: nextPlan,
    reply: nextReply,
    sourceHooksResult,
  };
}

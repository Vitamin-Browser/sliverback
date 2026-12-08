/**
 * Durable Shared Change History for Sliverback Companion Daemon.
 *
 * Persists an append-only JSONL ledger under `<siteDir>/change_history.jsonl` (mode 0600),
 * strictly separated from ephemeral AI chat transcripts (`chatSessions`).
 *
 * Every customization mutation (rule add/replace/remove, confirmed cloud plan,
 * Git publish, or rollback) appends an immutable record with baseRevision,
 * resultingRevision, reverseOp, ownerProfile, containerId, requestId, and optional
 * idempotencyKey so any change can be inspected, concurrency-checked, deduplicated,
 * and rolled back cleanly across restarts.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDirectory,
  getSiteDir,
  isSiteKey,
  loadSiteHistory,
} from './sliverback_store.mjs';

const CHANGE_HISTORY_FILENAME = 'change_history.jsonl';

function getChangeHistoryPath(storeDir, siteKey) {
  if (!isSiteKey(siteKey)) throw new TypeError('Invalid Sliverback site key.');
  const siteDir = getSiteDir(siteKey, storeDir);
  return { siteDir, filePath: path.join(siteDir, CHANGE_HISTORY_FILENAME) };
}

function readAllChanges(storeDir, siteKey) {
  if (!isSiteKey(siteKey)) return [];
  const { filePath } = getChangeHistoryPath(storeDir, siteKey);
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return [];
    const out = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && parsed.changeId) {
          out.push(parsed);
        }
      } catch {
        // Skip malformed trailing line defensively
      }
    }
    return out;
  } catch {
    return [];
  }
}

function defaultBaselineRevision(storeDir, siteKey) {
  const hist = loadSiteHistory(siteKey, storeDir);
  if (hist?.latest_live_push) return String(hist.latest_live_push);
  if (hist?.latest_upstream) return String(hist.latest_upstream);
  return 'rev_0';
}

/**
 * Return the latest durable revision state for `siteKey`.
 */
export function getLatestRevisionState(storeDir, siteKey) {
  const records = readAllChanges(storeDir, siteKey);
  const last = records.length > 0 ? records[records.length - 1] : null;
  const activeRevision = last?.resultingRevision
    ? String(last.resultingRevision)
    : defaultBaselineRevision(storeDir, siteKey);
  return {
    siteKey,
    activeRevision,
    latestChangeId: last?.changeId || null,
    latestChange: last || null,
    changeCount: records.length,
  };
}

/**
 * Append a durable change record to `<siteDir>/change_history.jsonl` (0600 permissions).
 */
export function recordChange(storeDir, siteKey, record = {}) {
  const { siteDir, filePath } = getChangeHistoryPath(storeDir, siteKey);
  ensurePrivateDirectory(path.dirname(siteDir));
  ensurePrivateDirectory(siteDir);

  const prevState = getLatestRevisionState(storeDir, siteKey);
  const seq = prevState.changeCount + 1;
  const changeId = String(record.changeId || `chg_${crypto.randomUUID()}`);
  const baseRevision = record.baseRevision !== undefined ? record.baseRevision : prevState.activeRevision;
  const resultingRevision = String(
    record.resultingRevision || `rev_${seq}_${crypto.randomBytes(4).toString('hex')}`
  );

  const entry = {
    changeId,
    siteKey,
    ownerProfile: String(record.ownerProfile || 'default'),
    containerId: String(record.containerId || 'firefox-default'),
    kind: String(record.kind || 'rule_update'),
    actor: String(record.actor || 'user'),
    proposedSummary: String(record.proposedSummary || record.summary || ''),
    summary: String(record.summary || record.proposedSummary || ''),
    approvedBy: String(record.approvedBy || 'user'),
    baseRevision: baseRevision === null || baseRevision === undefined ? null : String(baseRevision),
    resultingRevision,
    reverseOp: record.reverseOp !== undefined ? record.reverseOp : null,
    requestId: record.requestId ? String(record.requestId) : null,
    ...(record.idempotencyKey ? { idempotencyKey: String(record.idempotencyKey) } : {}),
    ts: String(record.ts || new Date().toISOString()),
  };

  fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(filePath, 0o600); } catch {}
  }

  return entry;
}

/**
 * List durable change records for `siteKey` (newest first), optionally filtered
 * by `ownerProfile` and/or `containerId`.
 */
export function listChanges(storeDir, siteKey, { limit = 50, ownerProfile = '', containerId = '' } = {}) {
  const maxItems = Math.max(1, Math.min(500, Number(limit) || 50));
  let records = readAllChanges(storeDir, siteKey);
  const normProfile = String(ownerProfile || '').trim();
  const normContainer = String(containerId || '').trim();
  if (normProfile) {
    records = records.filter((r) => String(r.ownerProfile || 'default') === normProfile);
  }
  if (normContainer) {
    records = records.filter((r) => String(r.containerId || 'firefox-default') === normContainer);
  }
  return records.slice().reverse().slice(0, maxItems);
}

/**
 * Find a specific durable change record by `changeId`.
 */
export function findChangeById(storeDir, siteKey, changeId) {
  const id = String(changeId || '').trim();
  if (!id) return null;
  const records = readAllChanges(storeDir, siteKey);
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].changeId === id) return records[i];
  }
  return null;
}

/**
 * Find an existing durable change record by `idempotencyKey` for retry deduplication.
 */
export function findChangeByIdempotencyKey(storeDir, siteKey, idempotencyKey) {
  const key = String(idempotencyKey || '').trim();
  if (!key) return null;
  const records = readAllChanges(storeDir, siteKey);
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].idempotencyKey === key) return records[i];
  }
  return null;
}

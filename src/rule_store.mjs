/**
 * Unified Sliverback / Vitamin cascading rule store (`src/rule_store.mjs`).
 *
 * Scopes:
 *   - Persisted on disk (with per-file undo stack):
 *       global -> <owner>/global_rules.json
 *       domain -> <owner>/domains/<host>/rules.json
 *       page   -> <owner>/sites/<siteKey>/ux_rules.json
 *   - Ephemeral in-memory (cleared on daemon restart or `clearSessionState()`):
 *       session -> per-owner/site/host in-memory rules
 *
 * Also tracks paused rule IDs (`pauseRules` / `resumeRules`), marking paused IDs in
 * `resolveRulesForTarget` and excluding paused rules from active `merged` rules and
 * `documentRules` while preserving them untouched on disk.
 */

import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDirectory,
  getSiteDir,
  isSiteKey,
  loadSiteHistory,
  matchesPageRule,
  normalizePageUrl,
  writeJsonAtomic,
} from './sliverback_store.mjs';
import { recordChange } from './change_history.mjs';

// =============================================================================
// Per-scope rule file state & undo stack (formerly daemon/rule_state.mjs)
// =============================================================================

const EMPTY_STATE = { rules: [], changes: [], revision: null };
const MAX_UNDO_CHANGES = 20;
const MAX_UNDO_BYTES = 8 * 1024 * 1024;

export function readRuleState(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(data)) return { ...EMPTY_STATE, rules: data };
    if (data?.schema === 1 && Array.isArray(data.rules) && Array.isArray(data.changes)) return data;
    throw new Error('Unrecognized rule state.');
  } catch (error) {
    if (error.code === 'ENOENT') return EMPTY_STATE;
    throw error;
  }
}

export function saveRuleState(file, state, rules, target, summary) {
  if (JSON.stringify(rules) === JSON.stringify(state.rules)) return null;
  // Keep the entire prior scope so replacements and removals can be reversed exactly.
  const change = {
    id: randomUUID(), ...target,
    summary, createdAt: performance.timeOrigin + performance.now(), before: state.rules,
  };
  const changes = [...state.changes, change].slice(-MAX_UNDO_CHANGES);
  while (changes.length > 1 && Buffer.byteLength(JSON.stringify(changes)) > MAX_UNDO_BYTES) changes.shift();
  writeJsonAtomic(file, { schema: 1, revision: randomUUID(), rules, changes });
  return describeRuleChange(change);
}

export function describeRuleChange(change) {
  const { before, ...description } = change;
  return description;
}

export function restoreRuleState(file, state, change) {
  if (state.changes.at(-1)?.id !== change.id) return false;
  writeJsonAtomic(file, {
    schema: 1, revision: randomUUID(), rules: change.before, changes: state.changes.slice(0, -1),
  });
  return true;
}

// =============================================================================
// Cascading scopes, session scope, pause/resume, and rule mutations
// =============================================================================

export const SUB_RULE_KEYS = [
  'dom_css_rules',
  'viewport_analyzers',
  'live_mutators',
  'network_transforms',
  'action_guards',
  'alert_watchers',
];

const NON_MUTATIVE_ACTIONS = new Set([
  'escalate_external_agent',
  'refuse_mutative',
  'noop',
  'keep_existing',
  'clarify',
  'window_reply',
  'window_command',
]);

export function ruleError(statusCode, code, detail) {
  const err = new Error(detail || code);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

export const getRulePrimaryId = (rule) => String(rule?.id || rule?.rule_id || rule?.plan_id || '');

export function extractHost(url = '', explicitHost = '') {
  let host = String(explicitHost || '').toLowerCase().trim();
  if (!host && url) {
    try { host = new URL(url).hostname.toLowerCase(); } catch {}
  }
  return host;
}

export function matchesHostPattern(host, pattern) {
  if (!pattern) return true;
  const h = String(host || '').toLowerCase().trim();
  if (!h) return true;
  if (Array.isArray(pattern)) {
    const list = pattern.map((p) => String(p || '').trim()).filter(Boolean);
    return list.length === 0 || list.some((p) => matchesHostPattern(h, p));
  }
  const pat = String(pattern).toLowerCase().trim();
  if (!pat || pat === '*') return true;
  if (pat.startsWith('*.')) {
    const base = pat.slice(2);
    return Boolean(base) && (h === base || h.endsWith('.' + base));
  }
  if (pat.includes('*')) {
    const esc = pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    try { return new RegExp(`^${esc}$`, 'i').test(h); } catch { return false; }
  }
  return h === pat;
}

export function matchesRuleHost(rule, host = '') {
  if (!rule || typeof rule !== 'object' || !host) return true;
  const inc = rule.host_pattern ?? rule.hostPattern;
  const exc = rule.exclude_host_pattern ?? rule.excludeHostPattern;
  if (inc && !matchesHostPattern(host, inc)) return false;
  if (exc && matchesHostPattern(host, exc)) return false;
  return true;
}

function wildcardBaseFromPattern(hostPattern) {
  if (typeof hostPattern !== 'string') return '';
  const pat = hostPattern.toLowerCase().trim();
  if (!pat.startsWith('*.')) return '';
  const base = pat.slice(2);
  if (!base || base.includes('*') || !base.includes('.')) return '';
  if (/^\d+(?:\.\d+)+$/.test(base)) return '';
  return base;
}

export function parentWildcardBuckets(host = '') {
  const h = String(host || '').toLowerCase().trim();
  if (!h || !h.includes('.') || /^\d+(?:\.\d+)+$/.test(h) || h.includes(':')) return [];
  const parts = h.split('.').filter(Boolean);
  const out = [];
  for (let i = 0; i <= parts.length - 2; i++) {
    out.push(`_wildcard.${parts.slice(i).join('.')}`);
  }
  return out;
}

function extractIdList(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  return [...new Set(arr
    .map((x) => (typeof x === 'string' ? x.trim() : getRulePrimaryId(x).trim()))
    .filter(Boolean))];
}

export function hasPlanContent(plan) {
  if (!plan || typeof plan !== 'object') return false;
  return SUB_RULE_KEYS.some((k) => Array.isArray(plan[k]) && plan[k].length > 0)
    || (Array.isArray(plan.source_hooks) && plan.source_hooks.length > 0)
    || (Array.isArray(plan.page_actions) && plan.page_actions.length > 0);
}

export function planCanChangePage(plan) {
  if (!plan || typeof plan !== 'object') return false;
  if (NON_MUTATIVE_ACTIONS.has(plan.action)) return false;
  if (plan.action === 'pause_rules') {
    return extractIdList(plan.pause_rules ?? plan.rule_ids).length > 0;
  }
  if (plan.action === 'resume_rules') {
    return extractIdList(plan.resume_rules ?? plan.rule_ids).length > 0;
  }
  return Boolean(
    hasPlanContent(plan)
    || plan.remove_rules?.length
    || plan.replace_rules === true
    || plan.replace_rules?.length
    || extractIdList(plan.pause_rules).length > 0
    || extractIdList(plan.resume_rules).length > 0
  );
}

export function stampPageRuleMetadata(rule, url = '') {
  if (!rule || typeof rule !== 'object' || !url) return rule;
  const norm = normalizePageUrl(url);
  if (!norm.pathname) return rule;
  return { ...rule, page_url: norm.url, page_url_exact: true, page_pathname: norm.pathname, page_host: norm.host };
}

export function filterRulesByIdSet(rulesList, idSet) {
  let removedCount = 0;
  const next = [];
  for (const r of rulesList) {
    if (!r || typeof r !== 'object') continue;
    const rid = getRulePrimaryId(r);
    if (rid && idSet.has(rid)) {
      removedCount++;
      continue;
    }
    let subRemoved = 0;
    const cloned = { ...r };
    for (const k of SUB_RULE_KEYS) {
      if (Array.isArray(cloned[k])) {
        const before = cloned[k].length;
        cloned[k] = cloned[k].filter((sub) => !idSet.has(String(sub?.id || sub?.rule_id || '')));
        subRemoved += before - cloned[k].length;
      }
    }
    if (subRemoved > 0) {
      removedCount += subRemoved;
      const stillHasContent = SUB_RULE_KEYS.some((k) => Array.isArray(cloned[k]) && cloned[k].length > 0)
        || (Array.isArray(cloned.page_actions) && cloned.page_actions.length > 0);
      if (stillHasContent) next.push(cloned);
    } else {
      next.push(r);
    }
  }
  return { next, removedCount };
}

export function upsertRules(existing, incoming) {
  const out = [...existing];
  for (const item of incoming) {
    if (!item || typeof item !== 'object') continue;
    const iid = getRulePrimaryId(item);
    if (iid) {
      const idx = out.findIndex((r) => getRulePrimaryId(r) === iid);
      if (idx >= 0) {
        out[idx] = item;
        continue;
      }
    }
    out.push(item);
  }
  return out;
}

/** Rule storage with per-file caches, in-memory `session` scope, and pause/resume tracking. */
export function createRuleScopes() {
  const pageRules = new Map(); // `${ownerDir}::${siteKey}` -> rules
  const sessionRules = new Map(); // `${ownerDir}::${bucket}` -> rules (ephemeral, in-memory only)
  const pausedByOwner = new Map(); // `${ownerDir}` -> Set<string>
  const scopedRuleFiles = new Map(); // file -> { version, rules }
  const pageIndexes = new WeakMap();
  const key = (ownerDir, siteKey) => `${ownerDir || ''}::${siteKey}`;
  const ownerKey = (ownerDir) => String(ownerDir || '');

  function sessionBucketKey(ownerDir, siteKey = '', host = '') {
    const sk = String(siteKey || '').trim();
    if (sk && sk !== 'default' && isSiteKey(sk)) return key(ownerDir, sk);
    const h = String(host || '').toLowerCase().trim();
    if (h) return key(ownerDir, `host:${h}`);
    return key(ownerDir, 'default');
  }

  function getPausedSet(ownerStoreDir = '', create = false) {
    const ok = ownerKey(ownerStoreDir);
    let set = pausedByOwner.get(ok);
    if (!set && create) {
      set = new Set();
      pausedByOwner.set(ok, set);
    }
    return set || null;
  }

  function getPausedRuleIds(ownerStoreDir = '') {
    const set = getPausedSet(ownerStoreDir, false);
    return set ? [...set] : [];
  }

  function pauseRules(ruleIds, { ownerStoreDir = '' } = {}) {
    const ids = extractIdList(ruleIds);
    const set = getPausedSet(ownerStoreDir, true);
    const added = [];
    for (const id of ids) {
      if (!set.has(id)) {
        set.add(id);
        added.push(id);
      }
    }
    const paused = [...set];
    return { paused, pausedIds: paused, added, changed: added.length > 0 };
  }

  function resumeRules(ruleIds, { ownerStoreDir = '' } = {}) {
    const set = getPausedSet(ownerStoreDir, false);
    if (!set || set.size === 0) {
      return { paused: [], pausedIds: [], resumed: [], changed: false };
    }
    const resumed = [];
    if (ruleIds === '*' || ruleIds === 'all' || (Array.isArray(ruleIds) && (ruleIds.includes('*') || ruleIds.includes('all')))) {
      for (const id of set) resumed.push(id);
      set.clear();
    } else {
      const ids = extractIdList(ruleIds);
      for (const id of ids) {
        if (set.delete(id)) resumed.push(id);
      }
    }
    const paused = [...set];
    return { paused, pausedIds: paused, resumed, changed: resumed.length > 0 };
  }

  function clearSessionState({ ownerStoreDir = '', siteKey = '', host = '' } = {}) {
    if (!ownerStoreDir && !siteKey && !host) {
      sessionRules.clear();
      pausedByOwner.clear();
      return { ok: true, cleared: 'all' };
    }
    if (siteKey || host) {
      const bk = sessionBucketKey(ownerStoreDir, siteKey, host);
      sessionRules.delete(bk);
      if (host) sessionRules.delete(key(ownerStoreDir, `host:${String(host).toLowerCase().trim()}`));
      return { ok: true, cleared: 'site' };
    }
    const prefix = `${ownerStoreDir || ''}::`;
    for (const k of [...sessionRules.keys()]) {
      if (k.startsWith(prefix)) sessionRules.delete(k);
    }
    pausedByOwner.delete(ownerKey(ownerStoreDir));
    return { ok: true, cleared: 'owner' };
  }

  // Scope files can also be changed by the CLI: check the file's identity and reuse the parsed
  // rules until it is replaced or rewritten.
  function readScopedFile(file) {
    const cached = scopedRuleFiles.get(file);
    try {
      const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
      if (!stat) { scopedRuleFiles.delete(file); return []; }
      const version = [stat.ino, stat.ctimeNs, stat.size].join(':');
      if (cached?.version === version) return cached.rules;
      const rules = readRuleState(file).rules;
      scopedRuleFiles.set(file, { version, rules });
      return rules;
    } catch { return cached?.rules || []; }
  }

  function indexPageRules(all) {
    if (pageIndexes.has(all)) return pageIndexes.get(all);
    const routes = Object.create(null);
    all.forEach((rule, i) => {
      if (!rule || typeof rule !== 'object') return;
      const normalized = normalizePageUrl(rule.page_url);
      const host = rule.page_pathname ? String(rule.page_host || normalized.host).toLowerCase() : normalized.host;
      const pathname = rule.page_pathname ? String(rule.page_pathname).replace(/\/+$/, '') || '/' : normalized.pathname;
      const k = rule.page_url_exact ? `exact:${normalized.url}` : pathname ? `path:${host}:${pathname}` : '*';
      (routes[k] ||= []).push(i);
    });
    pageIndexes.set(all, routes);
    return routes;
  }

  function pageRulesAt(all, url) {
    const target = normalizePageUrl(url);
    if (!target.pathname) return [];
    if (!target.host) return all.filter((rule) => matchesPageRule(rule, url));
    const routes = indexPageRules(all);
    return ['*', `exact:${target.url}`, `path::${target.pathname}`, `path:${target.host}:${target.pathname}`]
      .flatMap((k) => routes[k] || []).sort((a, b) => a - b).map((i) => all[i]);
  }

  function ruleScopeFile({ scope, siteKey, url, host, hostPattern, ownerStoreDir }) {
    if (scope === 'global') return path.join(ownerStoreDir, 'global_rules.json');
    if (scope === 'domain') {
      const wildcardBase = wildcardBaseFromPattern(hostPattern);
      const rawBucket = wildcardBase
        ? `_wildcard.${wildcardBase}`
        : extractHost(url, host);
      const domain = rawBucket.replace(/[^a-z0-9._-]+/gi, '_');
      if (domain) {
        const domainsRoot = path.join(ownerStoreDir, 'domains');
        ensurePrivateDirectory(domainsRoot);
        return path.join(domainsRoot, domain, 'rules.json');
      }
    }
    return path.join(getSiteDir(siteKey, ownerStoreDir), 'ux_rules.json');
  }

  function readDomainRulesForHost(host, ownerStoreDir, { includeWildcards = true, hostPattern = '' } = {}) {
    const h = extractHost('', host);
    const wildcardBase = wildcardBaseFromPattern(hostPattern);
    if (wildcardBase) {
      const file = path.join(ownerStoreDir, 'domains', `_wildcard.${wildcardBase.replace(/[^a-z0-9._-]+/gi, '_')}`, 'rules.json');
      return readScopedFile(file);
    }
    if (!h) return [];
    const combined = [];
    const seen = new Set();
    const pushAll = (list) => {
      for (const r of list) {
        if (!matchesRuleHost(r, h)) continue;
        const rid = getRulePrimaryId(r);
        if (rid && seen.has(rid)) continue;
        if (rid) seen.add(rid);
        combined.push(r);
      }
    };
    if (includeWildcards) {
      // Parent wildcards first (broader -> more specific), then exact host.
      const buckets = parentWildcardBuckets(h).reverse();
      for (const bucket of buckets) {
        const file = path.join(ownerStoreDir, 'domains', bucket.replace(/[^a-z0-9._-]+/gi, '_'), 'rules.json');
        pushAll(readScopedFile(file));
      }
    }
    const exactFile = path.join(ownerStoreDir, 'domains', h.replace(/[^a-z0-9._-]+/gi, '_'), 'rules.json');
    pushAll(readScopedFile(exactFile));
    return combined;
  }

  function readSessionBucket({ siteKey = '', url = '', host = '', ownerStoreDir = '' }) {
    const h = extractHost(url, host);
    const buckets = [];
    if (siteKey && siteKey !== 'default' && isSiteKey(siteKey)) {
      buckets.push(key(ownerStoreDir, siteKey));
    }
    if (h) {
      const hk = key(ownerStoreDir, `host:${h}`);
      if (!buckets.includes(hk)) buckets.push(hk);
    }
    if (!buckets.length) buckets.push(key(ownerStoreDir, 'default'));
    const combined = [];
    const seenIds = new Set();
    for (const bk of buckets) {
      for (const r of sessionRules.get(bk) || []) {
        const rid = getRulePrimaryId(r);
        if (rid && seenIds.has(rid)) continue;
        if (rid) seenIds.add(rid);
        combined.push(r);
      }
    }
    return { all: combined, matched: url ? pageRulesAt(combined, url) : [...combined] };
  }

  function readScopeRules({ scope = 'page', siteKey = 'default', url = '', host = '', hostPattern = '', includeWildcards = true, ownerStoreDir }) {
    const normScope = String(scope || 'page').toLowerCase();
    const h = extractHost(url, host);
    if (normScope === 'session') {
      const { all, matched } = readSessionBucket({ siteKey, url, host: h, ownerStoreDir });
      return { scope: 'session', host: h, siteKey, rules: matched, all };
    }
    if (normScope === 'global') {
      const raw = readScopedFile(ruleScopeFile({ scope: 'global', ownerStoreDir }));
      return { scope: 'global', host: h, siteKey, rules: h ? raw.filter((r) => matchesRuleHost(r, h)) : raw };
    }
    if (normScope === 'domain' && (h || wildcardBaseFromPattern(hostPattern))) {
      return {
        scope: 'domain', host: h, siteKey,
        rules: readDomainRulesForHost(h, ownerStoreDir, { includeWildcards, hostPattern }),
      };
    }
    if (!siteKey || !isSiteKey(siteKey)) return { scope: 'page', host: h, siteKey, rules: [], all: [] };
    const k = key(ownerStoreDir, siteKey);
    if (!pageRules.has(k)) {
      const rulesPath = path.join(getSiteDir(siteKey, ownerStoreDir), 'ux_rules.json');
      if (fs.existsSync(rulesPath)) {
        try { pageRules.set(k, readRuleState(rulesPath).rules); } catch {}
      }
    }
    const all = pageRules.get(k) || [];
    return { scope: 'page', host: h, siteKey, rules: url ? pageRulesAt(all, url) : [...all], all };
  }

  function resolveRulesForTarget({ url = '', siteKey = '', ownerStoreDir }) {
    const host = extractHost(url);
    const global = readScopeRules({ scope: 'global', host, ownerStoreDir }).rules;
    const domain = host ? readScopeRules({ scope: 'domain', host, ownerStoreDir }).rules : [];
    const page = siteKey ? readScopeRules({ scope: 'page', siteKey, url, ownerStoreDir }).rules : [];
    const session = readScopeRules({ scope: 'session', siteKey, url, host, ownerStoreDir }).rules;
    const pausedSet = getPausedSet(ownerStoreDir, false);
    const paused = pausedSet ? [...pausedSet] : [];
    const combined = [...global, ...domain, ...page, ...session];
    const merged = pausedSet && pausedSet.size > 0
      ? filterRulesByIdSet(combined, pausedSet).next
      : combined;
    return { global, domain, page, session, paused, host, merged };
  }

  /**
   * Enumerate all active unpaused global rules and domain/wildcard-domain rule buckets for an owner.
   * Allows the browser to apply global and domain/subdomain rules even on pages not yet captured.
   */
  function listGlobalAndDomainRules(ownerStoreDir) {
    const pausedSet = getPausedSet(ownerStoreDir, false);
    const filterPaused = (list) => (pausedSet && pausedSet.size > 0 ? filterRulesByIdSet(list, pausedSet).next : list);
    const globalRules = filterPaused(readScopedFile(path.join(ownerStoreDir, 'global_rules.json')));
    const domainHosts = {};
    const domainsRoot = path.join(ownerStoreDir, 'domains');
    try {
      for (const entry of fs.readdirSync(domainsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const file = path.join(domainsRoot, entry.name, 'rules.json');
        const active = filterPaused(readScopedFile(file));
        if (!active.length) continue;
        const hostKey = entry.name.startsWith('_wildcard.') ? '*.' + entry.name.slice('_wildcard.'.length) : entry.name;
        domainHosts[hostKey] = active;
      }
    } catch {}
    return { globalRules, domainHosts };
  }

  /** `{ hasDocumentRules, documentRules? }` for the browser's document-start rule injection. */
  function documentRules(siteKey, ownerStoreDir) {
    const hist = loadSiteHistory(siteKey, ownerStoreDir);
    if (!hist) return null;
    const host = extractHost(hist.url);
    const pausedSet = getPausedSet(ownerStoreDir, false);
    const filterPaused = (list) => (pausedSet && pausedSet.size > 0 ? filterRulesByIdSet(list, pausedSet).next : list);
    const base = filterPaused([
      ...readScopeRules({ scope: 'global', host, ownerStoreDir }).rules,
      ...(host ? readScopeRules({ scope: 'domain', host, ownerStoreDir }).rules : []),
    ]);
    const pageAll = readScopeRules({ siteKey, ownerStoreDir }).all;
    const sessionAll = readScopeRules({ scope: 'session', siteKey, host, ownerStoreDir }).all;
    const all = filterPaused([...pageAll, ...sessionAll]);
    const has = Boolean(base.length || all.length);
    return {
      hasDocumentRules: has,
      ...(has && hist.enabled !== false ? { documentRules: { base, all, routes: indexPageRules(all) } } : {}),
    };
  }

  function cacheScopeRules({ scope, siteKey, host, hostPattern, ownerStoreDir }, rules) {
    if (scope === 'session') {
      sessionRules.set(sessionBucketKey(ownerStoreDir, siteKey, host), rules);
    } else if (scope === 'global' || scope === 'domain') {
      scopedRuleFiles.delete(ruleScopeFile({ scope, host, hostPattern, ownerStoreDir }));
    } else {
      pageRules.set(key(ownerStoreDir, siteKey), rules);
    }
  }

  function writeScopeRules({ scope = 'page', siteKey = 'default', url = '', host = '', hostPattern = '', ownerStoreDir }, rules, summary = '') {
    const normScope = String(scope || 'page').toLowerCase();
    const h = extractHost(url, host);
    const list = Array.isArray(rules) ? rules : [];
    if (normScope === 'session') {
      const bk = sessionBucketKey(ownerStoreDir, siteKey, h);
      const prior = sessionRules.get(bk) || [];
      const stored = url
        ? [...prior.filter((rule) => !(rule?.page_url && matchesPageRule(rule, url))), ...list]
        : [...list];
      const changed = JSON.stringify(stored) !== JSON.stringify(prior);
      sessionRules.set(bk, stored);
      const change = changed ? {
        id: randomUUID(),
        scope: 'session',
        host: h,
        siteKey,
        url,
        summary: String(summary || 'Updated session rules').slice(0, 400),
        createdAt: performance.timeOrigin + performance.now(),
        ephemeral: true,
      } : null;
      return { scope: 'session', host: h, siteKey, count: list.length, ephemeral: true, change };
    }
    const effectiveScope = normScope === 'global' || (normScope === 'domain' && (h || wildcardBaseFromPattern(hostPattern))) ? normScope : 'page';
    if (effectiveScope === 'page' && !isSiteKey(siteKey)) throw ruleError(400, 'invalid_site_key');
    const target = { scope: effectiveScope, host: h, ...(hostPattern ? { hostPattern } : {}), siteKey, url };
    const file = ruleScopeFile({ ...target, ownerStoreDir });
    const prior = readRuleState(file);
    const stored = effectiveScope === 'page' && url
      ? [...prior.rules.filter((rule) => !matchesPageRule(rule, url)), ...list]
      : list;
    const change = saveRuleState(file, prior, stored, target, String(summary || `Updated ${effectiveScope} rules`).slice(0, 400));
    cacheScopeRules({ ...target, ownerStoreDir }, stored);
    return { scope: effectiveScope, host: h, ...(hostPattern ? { hostPattern } : {}), siteKey, count: list.length, change };
  }

  /** The newest rule change (page/domain/wildcard-domain/global file) made for this page, optionally a specific one. */
  function findUndoableRuleChange({ siteKey, url, ownerStoreDir }, changeId = '') {
    if (!isSiteKey(siteKey) || !url) return null;
    const h = extractHost(url);
    const files = [
      ...['page', 'domain', 'global'].map((scope) => ruleScopeFile({ scope, siteKey, url, ownerStoreDir })),
      ...parentWildcardBuckets(h).map((bucket) => path.join(ownerStoreDir, 'domains', bucket.replace(/[^a-z0-9._-]+/gi, '_'), 'rules.json')),
    ];
    const candidates = [...new Set(files)].map((file) => {
      const state = readRuleState(file);
      return { file, state, change: state.changes.at(-1) };
    }).filter(({ change }) => change?.siteKey === siteKey && change.url === url && (!changeId || change.id === changeId));
    candidates.sort((a, b) => b.change.createdAt - a.change.createdAt);
    return candidates[0] || null;
  }

  function restorePersistedRuleChange(target, changeId) {
    const undo = findUndoableRuleChange(target, changeId);
    if (!undo || !restoreRuleState(undo.file, undo.state, undo.change)) {
      throw ruleError(409, 'rule_change_no_longer_undoable');
    }
    const change = describeRuleChange(undo.change);
    cacheScopeRules({ ...change, ownerStoreDir: target.ownerStoreDir }, undo.change.before);
    return { change, count: undo.change.before.length };
  }

  /** A hash of everything a previewed rule was reviewed against (expires the preview when it changes). */
  function reviewRevision(target) {
    const history = loadSiteHistory(target.siteKey, target.ownerStoreDir);
    if (!history) return null;
    const states = ['global', 'domain', 'page'].map((scope) => {
      const state = readRuleState(ruleScopeFile({ ...target, scope }));
      return state.revision || state.rules;
    });
    const session = readScopeRules({ scope: 'session', siteKey: target.siteKey, url: target.url, ownerStoreDir: target.ownerStoreDir }).all;
    const paused = getPausedRuleIds(target.ownerStoreDir);
    return crypto.createHash('sha256').update(JSON.stringify([
      history.latest_upstream, history.latest_live_push, history.live_publication, history.enabled, states, session, paused,
    ])).digest('hex');
  }

  /**
   * Apply a plan's pause/resume/remove/replace/upsert to one scope, record the change and broadcast
   * `sliverback_rules_updated`. `recordMeta` (owner, kind, actor, ...) adds a change-history entry.
   */
  function applyPlanMutationsToScope(target, plan, { upsertSelf = true, recordMeta = null, broadcast = () => {} } = {}) {
    if (!plan || typeof plan !== 'object') return { changed: false, count: 0 };
    const targetUrl = String(target?.url || '');
    const host = extractHost(targetUrl, target?.host || '');
    const ownerStoreDir = target?.ownerStoreDir;

    // Handle pause_rules / resume_rules (either standalone action or attached to apply_plan)
    const pauseIds = extractIdList(plan.pause_rules ?? (plan.action === 'pause_rules' ? plan.rule_ids : null));
    const resumeIds = extractIdList(plan.resume_rules ?? (plan.action === 'resume_rules' ? plan.rule_ids : null));
    let pauseChanged = false;
    let resumeChanged = false;
    if (pauseIds.length > 0) {
      pauseChanged = pauseRules(pauseIds, { ownerStoreDir }).changed;
    }
    if (resumeIds.length > 0) {
      resumeChanged = resumeRules(resumeIds, { ownerStoreDir }).changed;
    }

    if (plan.action === 'pause_rules' || plan.action === 'resume_rules') {
      const paused = getPausedRuleIds(ownerStoreDir);
      const changed = pauseChanged || resumeChanged;
      if (changed) {
        broadcast('sliverback_rules_updated', {
          scope: target?.scope || 'page',
          siteKey: target?.siteKey || '',
          host,
          paused,
          pausedIds: pauseIds,
          resumedIds: resumeIds,
        });
      }
      return {
        changed,
        paused,
        pausedIds: pauseIds,
        resumedIds: resumeIds,
        count: readScopeRules(target).rules.length,
      };
    }

    const planHostPattern = typeof (plan.host_pattern ?? plan.hostPattern) === 'string'
      ? String(plan.host_pattern ?? plan.hostPattern).trim()
      : '';
    const effectiveTarget = target?.scope === 'domain' && wildcardBaseFromPattern(planHostPattern)
      ? { ...target, hostPattern: planHostPattern }
      : target;
    const { rules: cur } = readScopeRules({ ...effectiveTarget, includeWildcards: false });
    const previousRules = JSON.parse(JSON.stringify(cur || []));
    let next = [...cur];
    let changed = false;

    if (Array.isArray(plan.remove_rules) && plan.remove_rules.length > 0) {
      const rmIds = new Set(plan.remove_rules.map((x) => (typeof x === 'string' ? x : getRulePrimaryId(x))).filter(Boolean));
      if (rmIds.size > 0) {
        const filtered = filterRulesByIdSet(next, rmIds);
        next = filtered.next;
        if (filtered.removedCount > 0) changed = true;
      }
    }

    const normScope = String(target?.scope || 'page').toLowerCase();
    const isPage = normScope === 'page';
    const maybeStamp = (r) => (isPage && targetUrl ? stampPageRuleMetadata(r, targetUrl) : r);

    let replacedViaObjectList = false;
    // A non-mutative plan (noop / clarify / refusal ...) may remove rules but never installs content: it has
    // not been through the apply_plan audit, so `replace_rules` must not store it or its rule objects.
    const mayInstall = !NON_MUTATIVE_ACTIONS.has(plan.action) && plan.action !== 'pause_rules' && plan.action !== 'resume_rules';
    if (!mayInstall) {
      // fall through to removals only
    } else if (plan.replace_rules === true) {
      const normalized = maybeStamp({ ...plan });
      delete normalized.remove_rules;
      delete normalized.replace_rules;
      if (!getRulePrimaryId(normalized)) normalized.id = `plan_${Date.now()}`;
      next = hasPlanContent(normalized) ? [normalized] : [];
      changed = true;
      replacedViaObjectList = true;
    } else if (Array.isArray(plan.replace_rules) && plan.replace_rules.length > 0) {
      const strIds = new Set();
      const repObjs = [];
      for (const rep of plan.replace_rules) {
        if (typeof rep === 'string') {
          if (rep) strIds.add(rep);
        } else if (rep && typeof rep === 'object') {
          const targetId = String(rep.replaces_id || rep.target_id || getRulePrimaryId(rep) || '');
          if (targetId) strIds.add(targetId);
          const cleanRep = maybeStamp({ ...rep });
          delete cleanRep.replaces_id;
          delete cleanRep.target_id;
          if (!getRulePrimaryId(cleanRep)) cleanRep.id = targetId || `plan_${Date.now()}`;
          repObjs.push(cleanRep);
        }
      }
      if (strIds.size > 0) {
        const filtered = filterRulesByIdSet(next, strIds);
        next = filtered.next;
        if (filtered.removedCount > 0) changed = true;
      }
      if (repObjs.length > 0) {
        next = upsertRules(next, repObjs);
        changed = true;
        replacedViaObjectList = true;
      }
    }

    if (upsertSelf && !replacedViaObjectList && !NON_MUTATIVE_ACTIONS.has(plan.action) && hasPlanContent(plan)) {
      const cleanPlan = maybeStamp({ ...plan });
      delete cleanPlan.remove_rules;
      delete cleanPlan.replace_rules;
      delete cleanPlan.pause_rules;
      delete cleanPlan.resume_rules;
      if (!getRulePrimaryId(cleanPlan)) cleanPlan.id = `plan_${Date.now()}`;
      next = upsertRules(next, [cleanPlan]);
      changed = true;
    }

    if (!changed && !pauseChanged && !resumeChanged) return { changed: false, count: next.length };
    if (!changed) {
      const paused = getPausedRuleIds(ownerStoreDir);
      broadcast('sliverback_rules_updated', { scope: normScope, siteKey: target?.siteKey || '', host, paused });
      return { changed: true, paused, count: next.length };
    }
    const saved = writeScopeRules(effectiveTarget, next, plan.summary);
    const changeRecord = normScope !== 'session' && recordMeta && saved.change && isSiteKey(target.siteKey)
      ? recordRuleChange(ownerStoreDir, target.siteKey, saved, { ...recordMeta, url: targetUrl, previousRules })
      : null;
    broadcast('sliverback_rules_updated', {
      ...saved,
      ...(changeRecord ? { changeId: changeRecord.changeId, activeRevision: changeRecord.resultingRevision } : {}),
    });
    return {
      changed: Boolean(saved.change || pauseChanged || resumeChanged),
      change: saved.change,
      count: saved.count,
      changeRecord,
      activeRevision: changeRecord?.resultingRevision || null,
    };
  }

  function forgetSite(siteKey, ownerDir) {
    pageRules.delete(key(ownerDir, siteKey));
    sessionRules.delete(key(ownerDir, siteKey));
  }

  return {
    readScopeRules,
    resolveRulesForTarget,
    listGlobalAndDomainRules,
    documentRules,
    writeScopeRules,
    ruleScopeFile,
    findUndoableRuleChange,
    restorePersistedRuleChange,
    reviewRevision,
    applyPlanMutationsToScope,
    indexPageRules,
    forgetSite,
    pauseRules,
    resumeRules,
    getPausedRuleIds,
    clearSessionState,
  };
}

export const createRuleStore = createRuleScopes;

/**
 * Record a rule change in the site's change history. The change id is the rule-state change id,
 * so `/v1/sliverback/undo-rule-change { changeId }` undoes exactly this entry.
 */
export function recordRuleChange(ownerDir, siteKey, saved, meta) {
  return recordChange(ownerDir, siteKey, {
    changeId: saved.change.id,
    ownerProfile: meta.ownerProfile || 'default',
    containerId: meta.containerId || 'firefox-default',
    kind: meta.kind || 'rule_apply',
    actor: meta.actor || 'user',
    proposedSummary: meta.proposedSummary || `Updated ${saved.scope} rules`,
    approvedBy: meta.approvedBy || 'user',
    baseRevision: meta.baseRevision,
    requestId: meta.requestId || null,
    idempotencyKey: meta.idempotencyKey || undefined,
    reverseOp: {
      type: 'restore_rules',
      scope: saved.scope,
      host: saved.host,
      url: meta.url || '',
      ruleChangeId: saved.change.id,
      previousRules: meta.previousRules,
    },
  });
}

export function reviewTarget(siteKey, url, scope, policy, ownerStoreDir) {
  let page;
  try { page = new URL(url); } catch { throw ruleError(400, 'invalid_page_url'); }
  if (!['http:', 'https:'].includes(page.protocol) || page.username || page.password) throw ruleError(400, 'invalid_page_url');
  if (!['page', 'domain', 'global', 'session'].includes(scope)) throw ruleError(400, 'invalid_rule_scope');
  return { siteKey, url: page.href, scope, policy: policy === 'autonomous' ? policy : 'readonly', ownerStoreDir };
}

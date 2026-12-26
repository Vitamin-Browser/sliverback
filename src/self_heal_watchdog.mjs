/**
 * Self-Healing Customization Watchdog (`self_heal_watchdog.mjs`).
 *
 * Monitors live page health (`zero_match_selectors`, `covering_overlays`, `scroll_locked`,
 * `content_root_hidden`, DOM parity drift via `isAlikeSummary`) and automatically invokes
 * `diagnoseCustomizationHealth` + `planSelfHeal` with per-site cooldown and hourly retry caps
 * so upstream site deploys don't silently break user customizations.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  diagnoseCustomizationHealth,
  planSelfHeal,
} from './self_healer.mjs';

const HOUR_MS = 60 * 60_000;
const MAX_UNDO_PER_SITE = 20;

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function createSelfHealWatchdog({
  homeDir = '',
  cooldownMs = 60_000,
  maxAttemptsPerHour = 6,
  nowFn = () => Date.now(),
  onAutoHeal = null,
  onUndoRepair = null,
  routePrefix = '/v1/self-heal',
} = {}) {
  const prefix = String(routePrefix || '/v1/self-heal').replace(/\/+$/, '');
  /** @type {Map<string, { lastCheckedAt: number, lastHealAt: number, attempts: number[], lastHealth: object|null, lastHeal: object|null }>} */
  const sites = new Map();
  /** @type {Map<string, Map<string, { url: string, routePath: string, matchedSelectors: string[], zeroMatchSelectors: string[], checkedAt: number }>>} */
  const routeHealth = new Map();
  /** @type {Map<string, object[]>} */
  const undoStacks = new Map();
  const anchorsPath = homeDir ? path.join(homeDir, 'self_heal_anchors.json') : '';
  /** @type {Record<string, Record<string, object>>} */
  let anchorsStore = {};
  let attachedApi = null;

  if (anchorsPath && fs.existsSync(anchorsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(anchorsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        anchorsStore = parsed;
      }
    } catch {}
  }

  function persistAnchors() {
    if (anchorsPath) writeJsonAtomic(anchorsPath, anchorsStore);
  }

  function attach(api) {
    attachedApi = api || null;
  }

  function emitSse(event, data, ctx = null) {
    try {
      if (ctx && typeof ctx.broadcast === 'function') {
        ctx.broadcast(event, data);
      } else if (attachedApi && typeof attachedApi.broadcast === 'function') {
        attachedApi.broadcast(event, data);
      }
    } catch {}
  }

  function getEntry(siteKey) {
    const key = String(siteKey || 'default');
    let entry = sites.get(key);
    if (!entry) {
      entry = { lastCheckedAt: 0, lastHealAt: 0, attempts: [], lastHealth: null, lastHeal: null };
      sites.set(key, entry);
    }
    return entry;
  }

  function saveAnchors(siteKey, anchors = {}) {
    const key = String(siteKey || 'default');
    const incoming = anchors && typeof anchors === 'object' && !Array.isArray(anchors) ? anchors : {};
    const existing = anchorsStore[key] && typeof anchorsStore[key] === 'object' ? anchorsStore[key] : {};
    const merged = { ...existing, ...incoming };
    anchorsStore[key] = merged;
    persistAnchors();
    return { ok: true, siteKey: key, count: Object.keys(merged).length, anchors: { ...merged } };
  }

  function getSavedAnchors(siteKey) {
    const key = String(siteKey || 'default');
    const stored = anchorsStore[key];
    return stored && typeof stored === 'object' ? { ...stored } : {};
  }

  function recordAutoRepair(siteKey, undoRecord = {}) {
    const key = String(siteKey || 'default');
    let stack = undoStacks.get(key);
    if (!stack) {
      stack = [];
      undoStacks.set(key, stack);
    }
    const record = {
      id: undoRecord.id || `heal-undo-${nowFn()}-${crypto.randomBytes(4).toString('hex')}`,
      siteKey: key,
      recordedAt: nowFn(),
      ...undoRecord,
    };
    stack.push(record);
    if (stack.length > MAX_UNDO_PER_SITE) {
      stack.splice(0, stack.length - MAX_UNDO_PER_SITE);
    }
    return record;
  }

  function undoLastRepair(siteKey) {
    const key = String(siteKey || 'default');
    const stack = undoStacks.get(key);
    if (!stack || stack.length === 0) {
      return { ok: false, error: 'nothing_to_undo', siteKey: key, remaining: 0 };
    }
    const undone = stack.pop();
    return {
      ok: true,
      siteKey: key,
      undone,
      undoSnapshot: undone.undoSnapshot || null,
      remaining: stack.length,
    };
  }

  function evaluateAndHeal({
    siteKey = 'default',
    pageUrl = 'https://example.com/',
    observation = null,
    visualHealth = null,
    beforeSummary = null,
    afterSummary = null,
    activeSelectors = [],
    baselineFiles = {},
    currentFiles = {},
    userEditedFiles = {},
    savedAnchors = {},
    candidateElements = [],
    autoRepair = true,
    force = false,
  } = {}) {
    const now = nowFn();
    const key = String(siteKey || 'default');
    const entry = getEntry(key);
    const mergedAnchors = {
      ...getSavedAnchors(key),
      ...(savedAnchors && typeof savedAnchors === 'object' ? savedAnchors : {}),
    };
    const effectiveActiveSelectors = Array.isArray(activeSelectors) && activeSelectors.length > 0
      ? activeSelectors
      : Object.keys(mergedAnchors);

    const health = diagnoseCustomizationHealth({
      observation,
      visualHealth,
      beforeSummary,
      afterSummary,
      activeSelectors: effectiveActiveSelectors,
    });
    entry.lastCheckedAt = now;
    entry.lastHealth = health;

    if (health.healthy) {
      return { ok: true, siteKey: key, status: 'healthy', health, heal: null };
    }
    if (!autoRepair) {
      return { ok: true, siteKey: key, status: 'degraded', health, heal: null };
    }

    entry.attempts = entry.attempts.filter((ts) => now - ts < HOUR_MS);
    if (!force) {
      if (entry.lastHealAt && now - entry.lastHealAt < cooldownMs) {
        return { ok: true, siteKey: key, status: 'throttled_cooldown', health, heal: entry.lastHeal };
      }
      if (entry.attempts.length >= maxAttemptsPerHour) {
        return { ok: true, siteKey: key, status: 'throttled_rate_limit', health, heal: entry.lastHeal };
      }
    }

    entry.lastHealAt = now;
    entry.attempts.push(now);
    const heal = planSelfHeal({
      siteKey: key,
      healthReport: health,
      baselineFiles,
      currentFiles,
      userEditedFiles,
      savedAnchors: mergedAnchors,
      candidateElements,
      pageUrl,
    });
    entry.lastHeal = heal;
    return { ok: true, siteKey: key, status: heal.status, health, heal };
  }

  async function handleTelemetry(body = {}, ctx = null) {
    const siteKey = String(body.siteKey || 'default').trim() || 'default';
    if (body.savedAnchors && typeof body.savedAnchors === 'object' && Object.keys(body.savedAnchors).length > 0 && body.persistAnchors !== false) {
      saveAnchors(siteKey, body.savedAnchors);
    }

    const res = evaluateAndHeal({ ...body, siteKey });
    const hasRepairs = Boolean(
      res.heal &&
      (res.heal.status === 'healed' || res.heal.status === 'partial') &&
      (
        (Array.isArray(res.heal.selectorRepairs) && res.heal.selectorRepairs.some((r) => r.healed)) ||
        Object.keys(res.heal.mergedFiles || {}).length > 0
      ),
    );

    if (!hasRepairs || typeof onAutoHeal !== 'function') {
      return { ...res, autoApplied: false };
    }

    const applied = await onAutoHeal({
      siteKey,
      pageUrl: body.pageUrl || 'https://example.com/',
      health: res.health,
      heal: res.heal,
      ctx,
    });

    const autoApplied = Boolean(applied && applied.ok !== false && applied.applied !== false);
    let undoRecord = null;
    if (autoApplied) {
      const candidateUndo = applied.undoRecord || {
        summary: applied.summary || res.heal.summary,
        undoSnapshot: applied.undoSnapshot || null,
        appliedFiles: applied.appliedFiles || [],
        selectorRepairs: res.heal.selectorRepairs || [],
      };
      if (!applied.recorded) {
        undoRecord = recordAutoRepair(siteKey, candidateUndo);
      } else {
        undoRecord = candidateUndo;
      }
      emitSse('self_heal_applied', {
        siteKey,
        pageUrl: body.pageUrl || '',
        undoId: undoRecord?.id || null,
        summary: applied.summary || res.heal.summary,
        selectorRepairs: res.heal.selectorRepairs || [],
        ts: nowFn(),
      }, ctx);
    }

    return {
      ...res,
      autoApplied,
      undoId: undoRecord?.id || null,
      appliedResult: applied || null,
    };
  }

  function statusFor(siteKey) {
    const key = String(siteKey || 'default');
    const entry = sites.get(key);
    const savedAnchorCount = Object.keys(getSavedAnchors(key)).length;
    const undoDepth = (undoStacks.get(key) || []).length;
    if (!entry) {
      return {
        tracked: false,
        lastCheckedAt: 0,
        lastHealth: null,
        lastHeal: null,
        savedAnchorCount,
        undoDepth,
      };
    }
    return {
      tracked: true,
      lastCheckedAt: entry.lastCheckedAt,
      lastHealAt: entry.lastHealAt,
      recentAttempts: entry.attempts.length,
      savedAnchorCount,
      undoDepth,
      lastHealth: entry.lastHealth,
      lastHeal: entry.lastHeal,
    };
  }

  function summary() {
    const out = {};
    const keys = new Set([...sites.keys(), ...Object.keys(anchorsStore)]);
    for (const k of keys) out[k] = statusFor(k);
    return out;
  }

  function normalizeRoutePath(pageUrl) {
    try {
      const u = new URL(String(pageUrl || ''));
      return u.pathname.replace(/\/+$/, '') || '/';
    } catch {
      return String(pageUrl || '/').split(/[?#]/)[0].replace(/\/+$/, '') || '/';
    }
  }

  /**
   * Compute cross-route selector drift for a site: selectors that matched on at least one route
   * (e.g. `/home`) but zero-matched on another route (e.g. `/settings`).
   */
  function routeDriftFor(siteKey) {
    const key = String(siteKey || 'default');
    const byRoute = routeHealth.get(key);
    if (!byRoute || byRoute.size === 0) {
      return { siteKey: key, routesTracked: 0, driftedSelectors: [], routes: {} };
    }
    const matchedBySelector = new Map();
    const zeroBySelector = new Map();
    const routes = {};
    for (const [rp, rec] of byRoute.entries()) {
      routes[rp] = rec;
      for (const sel of rec.matchedSelectors) {
        if (!matchedBySelector.has(sel)) matchedBySelector.set(sel, []);
        matchedBySelector.get(sel).push(rp);
      }
      for (const sel of rec.zeroMatchSelectors) {
        if (!zeroBySelector.has(sel)) zeroBySelector.set(sel, []);
        zeroBySelector.get(sel).push(rp);
      }
    }
    const driftedSelectors = [];
    for (const [sel, zeroRoutes] of zeroBySelector.entries()) {
      const matchedRoutes = matchedBySelector.get(sel) || [];
      if (matchedRoutes.length > 0) {
        driftedSelectors.push({ selector: sel, matchedRoutes, zeroMatchRoutes: zeroRoutes });
      }
    }
    return { siteKey: key, routesTracked: byRoute.size, driftedSelectors, routes };
  }

  /**
   * Record per-route selector health for a `domain`-scoped customization and trigger self-healing
   * when selectors that worked on one route zero-match on a sibling route.
   */
  async function handleRouteTelemetry(body = {}, ctx = null) {
    const siteKey = String(body.siteKey || 'default').trim() || 'default';
    if (body.savedAnchors && typeof body.savedAnchors === 'object' && Object.keys(body.savedAnchors).length > 0 && body.persistAnchors !== false) {
      saveAnchors(siteKey, body.savedAnchors);
    }
    const pageUrl = String(body.pageUrl || body.url || 'https://example.com/');
    const routePath = normalizeRoutePath(pageUrl);
    const matchedSelectors = [...new Set((Array.isArray(body.matchedSelectors) ? body.matchedSelectors : []).map(String).filter(Boolean))];
    const zeroMatchSelectors = [...new Set((Array.isArray(body.zeroMatchSelectors) ? body.zeroMatchSelectors : []).map(String).filter(Boolean))];

    if (!routeHealth.has(siteKey)) routeHealth.set(siteKey, new Map());
    routeHealth.get(siteKey).set(routePath, {
      url: pageUrl,
      routePath,
      matchedSelectors,
      zeroMatchSelectors,
      checkedAt: nowFn(),
    });

    const drift = routeDriftFor(siteKey);
    const driftedHere = drift.driftedSelectors.filter((d) => d.zeroMatchRoutes.includes(routePath));
    let healResult = null;
    if (zeroMatchSelectors.length > 0 && (driftedHere.length > 0 || body.autoRepair !== false)) {
      healResult = await handleTelemetry({
        ...body,
        siteKey,
        pageUrl,
        activeSelectors: [...new Set([...matchedSelectors, ...zeroMatchSelectors])],
        visualHealth: {
          ...(body.visualHealth || {}),
          zero_match_selectors: zeroMatchSelectors,
        },
      }, ctx);
    }
    if (driftedHere.length > 0) {
      emitSse('self_heal_route_drift', {
        siteKey,
        pageUrl,
        routePath,
        driftedSelectors: driftedHere,
        autoApplied: Boolean(healResult?.autoApplied),
        ts: nowFn(),
      }, ctx);
    }
    return {
      ok: true,
      siteKey,
      routePath,
      drift,
      driftedHere,
      healResult,
    };
  }

  function forgetSite(siteKey) {
    const key = String(siteKey || 'default');
    sites.delete(key);
    routeHealth.delete(key);
    undoStacks.delete(key);
    if (Object.prototype.hasOwnProperty.call(anchorsStore, key)) {
      delete anchorsStore[key];
      persistAnchors();
    }
  }

  function routesFor(customPrefix = prefix) {
    const p = String(customPrefix || prefix).replace(/\/+$/, '');
    return [
      {
        method: 'GET',
        path: `${p}/status`,
        handler: (ctx) => {
          const siteKey = String(ctx.url.searchParams.get('siteKey') || '').trim();
          return siteKey ? { ok: true, siteKey, ...statusFor(siteKey) } : { ok: true, sites: summary() };
        },
      },
      {
        method: 'POST',
        path: `${p}/diagnose`,
        handler: async (ctx) => {
          const body = await ctx.readJsonBody();
          const siteKey = String(body.siteKey || 'default').trim();
          return evaluateAndHeal({ ...body, siteKey });
        },
      },
      {
        method: 'POST',
        path: `${p}/telemetry`,
        handler: async (ctx) => {
          const body = await ctx.readJsonBody();
          return handleTelemetry(body, ctx);
        },
      },
      {
        method: 'GET',
        path: `${p}/route-drift`,
        handler: (ctx) => {
          const siteKey = String(ctx.url.searchParams.get('siteKey') || '').trim();
          if (siteKey) return { ok: true, ...routeDriftFor(siteKey) };
          const all = {};
          for (const k of routeHealth.keys()) all[k] = routeDriftFor(k);
          return { ok: true, sites: all };
        },
      },
      {
        method: 'POST',
        path: `${p}/route-telemetry`,
        handler: async (ctx) => {
          const body = await ctx.readJsonBody();
          return handleRouteTelemetry(body, ctx);
        },
      },
      {
        method: 'POST',
        path: `${p}/undo`,
        handler: async (ctx) => {
          const body = await ctx.readJsonBody();
          const siteKey = String(body.siteKey || 'default').trim() || 'default';
          const res = undoLastRepair(siteKey);
          if (res.ok) {
            if (typeof onUndoRepair === 'function') {
              await onUndoRepair({ siteKey, undoRecord: res.undone, ctx });
            }
            emitSse('self_heal_undone', {
              siteKey,
              undoId: res.undone?.id || null,
              summary: res.undone?.summary || 'Rolled back last self-heal repair',
              ts: nowFn(),
            }, ctx);
          }
          return res;
        },
      },
    ];
  }

  return {
    attach,
    evaluateAndHeal,
    handleTelemetry,
    handleRouteTelemetry,
    routeDriftFor,
    saveAnchors,
    getSavedAnchors,
    recordAutoRepair,
    undoLastRepair,
    statusFor,
    summary,
    forgetSite,
    routesFor,
    routes: routesFor(prefix),
  };
}

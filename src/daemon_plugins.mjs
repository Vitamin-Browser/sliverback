/**
 * Small, generic extension surface for the Sliverback daemon (`createSliverbackDaemon({ plugins })`).
 *
 * A plugin is a plain object:
 *
 *   {
 *     name: 'my-plugin',
 *     routes: [{ method: 'GET' | 'POST' | ['GET', 'POST'] | '*', path: '/v1/my/x' | prefix: '/v1/my/',
 *                auth: 'token' | 'public', maxBodyBytes, handler: async (ctx) => {} }],
 *     eventAliases: { push_published: 'my_event' | ['a', 'b'] | (data) => ({ event, data }) },
 *     onStart: async (api) => {},
 *     onStop: async (api) => {},
 *   }
 *
 * Plugin routes may not shadow core routes (start() throws). Everything here is optional and
 * independent of the core handlers; see docs/ARCHITECTURE.md ("Daemon plugins").
 */

// Only a guard against a body that would take the daemon down, not a policy limit: a body becomes one
// V8 string (at most ~512 MiB, `buffer.constants.MAX_STRING_LENGTH`) and is then parsed next to it, so
// 256 MiB is about the most one request can hold. A push or preview of a whole site (tens of MiB of
// bundles) is far below it. Beyond it: a 413 naming the limit, the size and the remedy.
export const DEFAULT_MAX_BODY_BYTES = Number(process.env.SLIVERBACK_MAX_BODY_BYTES || 256 * 1024 * 1024);

const ROUTE_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', '*']);

/** An error a route handler can throw; the daemon turns it into `{ ok: false, error: code, detail, ...extra }`. */
export function makeHttpError(statusCode, code, detail, extra = undefined) {
  const err = new Error(detail || code);
  err.statusCode = statusCode;
  err.code = code;
  if (detail) err.detail = String(detail);
  if (extra && typeof extra === 'object') err.payload = extra;
  return err;
}

/** Read a JSON object body, enforcing `maxBytes` (413 `payload_too_large`) and an object shape. */
export function readJsonBody(req, { maxBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length'] || 0);
    const tooLarge = (atLeast) => makeHttpError(413, 'payload_too_large',
      `Request body of ${atLeast ? `more than ${maxBytes}` : contentLength} bytes exceeds this route's limit of ${maxBytes} bytes.`,
      {
        limitBytes: maxBytes,
        ...(atLeast ? { actualBytesAtLeast: maxBytes + 1 } : { actualBytes: contentLength }),
        remedy: 'Send less per request, or raise SLIVERBACK_MAX_BODY_BYTES (the daemon-wide default) when starting the daemon.',
      });
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.resume();
      reject(tooLarge(false));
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
        chunks.length = 0;
        req.resume();
        reject(tooLarge(true));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        reject(makeHttpError(400, 'invalid_json', 'Request body must be valid JSON'));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(makeHttpError(400, 'json_body_must_be_object', 'JSON body must be an object'));
        return;
      }
      resolve(parsed);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/** `Idempotency-Key` header, else `body.idempotencyKey` (max 128 chars). */
export function extractIdempotencyKey(req, body) {
  const hdr = String(req?.headers?.['idempotency-key'] || '').trim();
  if (hdr) return hdr.slice(0, 128);
  if (body && typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()) {
    return body.idempotencyKey.trim().slice(0, 128);
  }
  return '';
}

/** `body.expectedRevision`, else an `If-Match` header (weak/quoted ETags unwrapped, `*` ignored). */
export function extractExpectedRevision(req, body) {
  if (body && body.expectedRevision !== undefined && body.expectedRevision !== null && String(body.expectedRevision).trim()) {
    return String(body.expectedRevision).trim();
  }
  const ifMatch = String(req?.headers?.['if-match'] || '').trim();
  if (!ifMatch || ifMatch === '*') return '';
  return ifMatch.replace(/^W\//i, '').replace(/^"(.*)"$/, '$1').trim();
}

function normalizeMethods(method) {
  const list = (Array.isArray(method) ? method : [method || 'GET']).map((m) => String(m).toUpperCase());
  for (const m of list) {
    if (!ROUTE_METHODS.has(m)) throw new TypeError(`Unsupported route method "${m}"`);
  }
  return list.includes('*') ? new Set(['*']) : new Set(list);
}

function methodsOverlap(a, b) {
  if (a.has('*') || b.has('*')) return true;
  for (const m of a) if (b.has(m)) return true;
  return false;
}

function pathsOverlap(a, b) {
  if (a.path && b.path) return a.path === b.path;
  if (a.path && b.prefix) return a.path.startsWith(b.prefix);
  if (a.prefix && b.path) return b.path.startsWith(a.prefix);
  return a.prefix.startsWith(b.prefix) || b.prefix.startsWith(a.prefix);
}

function describeRoute(r) {
  const methods = [...r.methods].join('|');
  return `${methods} ${r.path || `${r.prefix}*`}`;
}

/**
 * Normalize one route definition. Exported for the daemon's own core route table.
 */
export function normalizeRoute(route, { pluginName = '', core = false } = {}) {
  if (!route || typeof route !== 'object') throw new TypeError(`Plugin "${pluginName}": route must be an object`);
  if (typeof route.handler !== 'function') throw new TypeError(`Plugin "${pluginName}": route ${route.path || route.prefix} needs a handler(ctx)`);
  const hasPath = typeof route.path === 'string' && route.path;
  const hasPrefix = typeof route.prefix === 'string' && route.prefix;
  if (Boolean(hasPath) === Boolean(hasPrefix)) {
    throw new TypeError(`Plugin "${pluginName}": a route needs exactly one of "path" or "prefix"`);
  }
  const p = hasPath ? route.path : route.prefix;
  if (!p.startsWith('/')) throw new TypeError(`Plugin "${pluginName}": route path "${p}" must start with "/"`);
  const auth = route.auth === undefined ? 'token' : route.auth;
  if (!(auth === 'token' || auth === 'public' || (core && typeof auth === 'function'))) {
    throw new TypeError(`Plugin "${pluginName}": route ${p} has invalid auth "${auth}" (use "token" or "public")`);
  }
  if (route.maxBodyBytes !== undefined && !(Number(route.maxBodyBytes) > 0)) {
    throw new TypeError(`Plugin "${pluginName}": route ${p} maxBodyBytes must be a positive number`);
  }
  return {
    methods: normalizeMethods(route.method),
    path: hasPath ? route.path : null,
    prefix: hasPrefix ? route.prefix : null,
    auth,
    maxBodyBytes: route.maxBodyBytes !== undefined ? Number(route.maxBodyBytes) : undefined,
    handler: route.handler,
    plugin: pluginName,
    core,
  };
}

/** Normalize `{ plugins, extraRoutes, onStart, onStop }` into a list of plugin records. */
export function normalizePlugins({ plugins = [], extraRoutes = null, onStart = null, onStop = null } = {}) {
  if (!Array.isArray(plugins)) throw new TypeError('`plugins` must be an array');
  const out = [];
  // Legacy options are sugar for one anonymous plugin registered first.
  if (extraRoutes || onStart || onStop) {
    out.push({
      name: 'extraRoutes',
      routes: Array.isArray(extraRoutes) ? extraRoutes : [],
      middleware: typeof extraRoutes === 'function' ? extraRoutes : null,
      onStart: typeof onStart === 'function' ? onStart : null,
      onStop: typeof onStop === 'function' ? onStop : null,
    });
  }
  plugins.forEach((plugin, i) => {
    if (!plugin || typeof plugin !== 'object') throw new TypeError(`plugins[${i}] must be an object`);
    const name = String(plugin.name || `plugin_${i}`);
    if (plugin.routes !== undefined && !Array.isArray(plugin.routes)) throw new TypeError(`Plugin "${name}": routes must be an array`);
    for (const legacy of ['decorate', 'reverseChange', 'heal', 'onSiteRemoved']) {
      if (plugin[legacy] !== undefined) {
        throw new TypeError(`Plugin "${name}": "${legacy}" is not part of the plugin API (see docs/ARCHITECTURE.md, "Daemon plugins")`);
      }
    }
    out.push({ ...plugin, name, routes: plugin.routes || [] });
  });
  return out;
}

/**
 * Build the plugin router. Throws when a plugin route overlaps a core route or another
 * plugin's route (same method and path, or a prefix covering it).
 * Matching: exact paths first, then prefixes, longest first.
 */
export function compilePluginRoutes(plugins, coreRoutes = []) {
  const compiled = [];
  for (const plugin of plugins) {
    for (const raw of plugin.routes || []) {
      if (raw && raw.override !== undefined) {
        throw new TypeError(`Plugin "${plugin.name}": route overrides are not supported; core routes cannot be replaced`);
      }
      const route = normalizeRoute(raw, { pluginName: plugin.name });
      const coreHit = coreRoutes.find((c) => methodsOverlap(c.methods, route.methods) && pathsOverlap(c, route));
      if (coreHit) {
        throw new Error(`Plugin "${plugin.name}" route ${describeRoute(route)} collides with core route ${describeRoute(coreHit)}; use a namespaced path (e.g. /v1/${plugin.name}/...).`);
      }
      const dup = compiled.find((c) => methodsOverlap(c.methods, route.methods)
        && c.path === route.path && c.prefix === route.prefix);
      if (dup) {
        throw new Error(`Plugin "${plugin.name}" route ${describeRoute(route)} duplicates plugin "${dup.plugin}" route.`);
      }
      compiled.push(route);
    }
  }
  const exact = compiled.filter((r) => r.path);
  const prefixes = compiled.filter((r) => r.prefix).sort((a, b) => b.prefix.length - a.prefix.length);
  return createRouter([...exact, ...prefixes]);
}

/** A tiny router over normalized routes (first match wins). */
export function createRouter(routes) {
  return {
    routes,
    match(method, pathname) {
      const m = String(method || 'GET').toUpperCase();
      for (const r of routes) {
        const pathOk = r.path ? r.path === pathname : pathname.startsWith(r.prefix);
        if (!pathOk) continue;
        if (r.methods.has('*') || r.methods.has(m) || (m === 'HEAD' && r.methods.has('GET'))) return r;
      }
      return null;
    },
  };
}

/** Map core event name -> list of alias specs from every plugin's `eventAliases`. */
export function buildEventAliases(plugins) {
  const map = new Map();
  for (const plugin of plugins) {
    for (const [event, spec] of Object.entries(plugin.eventAliases || {})) {
      const specs = Array.isArray(spec) ? spec : [spec];
      for (const s of specs) {
        if (!(typeof s === 'string' && s) && typeof s !== 'function') {
          throw new TypeError(`Plugin "${plugin.name}": eventAliases.${event} must be a string, string[] or function`);
        }
        if (!map.has(event)) map.set(event, []);
        map.get(event).push(s);
      }
    }
  }
  return map;
}

/**
 * Expand one broadcast into `[eventName, data]` frames: the original plus every alias.
 * A function alias receives `(data, event)` and returns `{ event, data }`, `[event, data]` or null.
 */
export function expandEventAliases(aliases, event, data) {
  const frames = [[event, data]];
  const seen = new Set([event]);
  for (const spec of aliases.get(event) || []) {
    let name = null;
    let payload = data;
    if (typeof spec === 'string') {
      name = spec;
    } else {
      let out = null;
      try { out = spec(data, event); } catch { out = null; }
      if (Array.isArray(out)) [name, payload = data] = out;
      else if (out && typeof out === 'object') { name = out.event; payload = out.data ?? data; }
    }
    if (!name || seen.has(name)) continue;
    seen.add(name);
    frames.push([String(name), payload]);
  }
  return frames;
}

/**
 * Minimal in-process event bus behind `api.on(event, fn)`: `fn(data, { event, owner })` runs for every
 * daemon broadcast (`'*'` = all). Listener errors are swallowed so a plugin can never break a core
 * request; `on` returns an unsubscribe function.
 */
export function createEventBus() {
  const listeners = new Map();
  return {
    on(event, fn) {
      if (typeof fn !== 'function') throw new TypeError('api.on(event, fn) needs a function');
      const key = String(event || '*');
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(fn);
      return () => listeners.get(key)?.delete(fn);
    },
    emit(event, data, meta = {}) {
      for (const key of [event, '*']) {
        for (const fn of [...(listeners.get(key) || [])]) {
          try {
            const out = fn(data, { ...meta, event });
            if (out && typeof out.catch === 'function') out.catch(() => {});
          } catch {}
        }
      }
    },
    clear() { listeners.clear(); },
  };
}

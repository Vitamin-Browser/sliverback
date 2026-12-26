/**
 * Smeagol / Sliverback In-Page 4-Plane Runtime Bus (`window.__sliverback`).
 *
 * Injected automatically by Sliverback (Firefox WebExtension), Vitamin Browser (native Blink hook),
 * or our Headless-Chrome RL Environment BEFORE application scripts execute.
 *
 * Provides the 4-Plane Intervention Ladder:
 *   Plane 1: Network / Data Intercept (`fetch`, `XHR`, `WebSocket`, GraphQL edges, & `#__NEXT_DATA__` SSR)
 *   Plane 2: Source & State Hooks (`tap`, `emit`, `on` invoked by Mode A reverse-spliced source hooks)
 *   Plane 3: Viewport-Aware Async Analyzer (`IntersectionObserver` + content-hash cache + `dispatchSubagent`)
 *   Plane 4: Flat DOM/CSS, Isolated Shadow-DOM Portals (`<sliverback-portal>`), Closed Shadow DOM Piercing,
 *            SPA Route-Guard Scoping, Rule Disposal, & Policy-Gated React-Controlled Page Actions
 */

(function initSliverbackRuntime(global) {
  if (global.__sliverback && global.__sliverback.__initialized) return;
  if (typeof document === 'undefined' || typeof global.addEventListener !== 'function') return;

  const INTERNAL_SHADOW_TAGS = new Set(['SLIVERBACK-PORTAL', 'SLIVERBACK-ALERT', 'SLIVERBACK-MODAL']);
  const shadowRegistry = new WeakMap(); // host -> ShadowRoot (open & closed)
  const shadowHosts = new Set();        // Set<Element>
  const shadowObservers = new WeakMap();
  const domMutationListeners = new Set();

  function getCurrentRoute() {
    try {
      const loc = global.location;
      if (!loc) return '/';
      return `${loc.pathname || '/'}${loc.search || ''}${loc.hash || ''}`;
    } catch {
      return '/';
    }
  }

  const initialBridgeToken = String((global.__SLIVERBACK_CONFIG__ && global.__SLIVERBACK_CONFIG__.bridgeToken) || '');
  if (global.__SLIVERBACK_CONFIG__ && 'bridgeToken' in global.__SLIVERBACK_CONFIG__) {
    try { delete global.__SLIVERBACK_CONFIG__.bridgeToken; } catch {}
  }

  const state = {
    daemonBase: (global.__SLIVERBACK_CONFIG__ && global.__SLIVERBACK_CONFIG__.daemonBase) || 'http://127.0.0.1:47821',
    policyMode: (global.__SLIVERBACK_CONFIG__ && global.__SLIVERBACK_CONFIG__.policyMode) || 'readonly',
    symbolTable: (global.__SLIVERBACK_CONFIG__ && global.__SLIVERBACK_CONFIG__.symbolTable) || null,
    bridgeToken: initialBridgeToken,
    currentRoute: getCurrentRoute(),
    networkTransforms: new Map(), // id -> rule
    sourceListeners: new Map(),   // eventName -> Set<fn>
    viewportWatchers: new Map(),  // id -> { id, selector, scan, flushNow, ... }
    styleRules: new Map(),        // id -> { id, cssText, lightEl, shadowEls, routePattern, active }
    portals: new Map(),           // portalId -> HTMLElement
    rules: new Map(),             // id -> { id, kind, routePattern, active, dispose, onActivate, onDeactivate }
    prePlanIds: new Set(),        // IDs installed synchronously via __SLIVERBACK_PRE_PLAN__
    diagnostics: {
      errors: [],
      networkIntercepts: 0,
      xhrIntercepts: 0,
      wsIntercepts: 0,
      nextDataIntercepts: 0,
      linkedContextFetches: 0,
      cacheHits: 0,
      sourceTaps: 0,
      subagentCalls: 0,
      subagentItemsProcessed: 0,
      portalsMounted: 0,
      alertsFired: [],
      guardBlocks: [],
      liveMutations: 0,
      actionsExecuted: [],
      actionsBlockedByPolicy: [],
      routeTransitions: 0,
      selectorMatches: {},
      routeSelectorHealth: {},
    },
  };

  // === ZERO-DEPENDENCY FAIL-CLOSED RUNTIME PLAN SECURITY GUARD ===
  const RUNTIME_CONFUSABLES = {
    '\u0430': 'a', '\u0410': 'A', '\u0432': 'b', '\u0412': 'B', '\u0441': 'c', '\u0421': 'C',
    '\u0435': 'e', '\u0415': 'E', '\u0456': 'i', '\u0406': 'I', '\u043a': 'k', '\u041a': 'K',
    '\u043c': 'm', '\u041c': 'M', '\u043e': 'o', '\u041e': 'O', '\u0440': 'p', '\u0420': 'P',
    '\u0455': 's', '\u0405': 'S', '\u0442': 't', '\u0422': 'T', '\u0443': 'y', '\u0423': 'Y',
    '\u0445': 'x', '\u0425': 'X', '\u03b1': 'a', '\u03b5': 'e', '\u03bf': 'o', '\u03c1': 'p',
  };

  function foldRuntimeText(input) {
    let raw = String(input || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g, '');
    try { raw = raw.normalize('NFKC'); } catch {}
    let out = '';
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      out += RUNTIME_CONFUSABLES[ch] || ch;
    }
    return out;
  }

  function normalizeRuntimeCode(code) {
    let s = String(code || '');
    s = s.replace(/\\u\{([0-9a-fA-F]+)\}/g, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; }
    });
    s = s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; }
    });
    s = s.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; }
    });
    s = foldRuntimeText(s);
    // Fold static template-literal interpolations (`${'coo'}${'kie'}`) and string concatenations ('coo' + 'kie')
    for (let i = 0; i < 6; i++) {
      const prev = s;
      s = s.replace(/`([^`]*)`/g, (full, inner) => {
        const folded = inner.replace(/\$\{\s*(['"])([^'"\\]*)\1\s*\}/g, '$2');
        return folded.includes('${') ? `\`${folded}\`` : `'${folded}'`;
      });
      s = s.replace(/(['"])([^'"\\]*)\1\s*\+\s*(['"])([^'"\\]*)\3/g, (_, q, a, _q2, b) => `${q}${a}${b}${q}`);
      if (s === prev) break;
    }
    return s;
  }

  function isExternalRuntimeUrl(rawUrl) {
    // Resolve like the browser's URL parser (which strips tabs/newlines and reads `\` as `/`) instead of
    // trusting text prefixes: `/\evil.example/x` and `/\t/evil.example/x` are protocol-relative.
    const cleaned = String(rawUrl || '')
      .trim()
      .replace(/^['"`]|['"`]$/g, '')
      .replace(/[\t\n\r]/g, '')
      .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
    if (!cleaned || cleaned.startsWith('#')) return false;
    const lower = cleaned.toLowerCase();
    if (/^(?:javascript|vbscript|file|data):/i.test(lower)) return true;
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(cleaned);
    if (hasScheme && !/^(?:https?:|wss?:)/i.test(lower)) return false;
    const pageOrigin = global.location && global.location.origin ? String(global.location.origin).toLowerCase() : '';
    const usablePageOrigin = pageOrigin && pageOrigin !== 'null' ? pageOrigin : '';
    try {
      const base = usablePageOrigin ? `${usablePageOrigin}/` : 'https://sliverback-relative.invalid/';
      const resolved = new URL(cleaned, base);
      const targetOrigin = resolved.origin.toLowerCase();
      if (!hasScheme) return targetOrigin !== new URL(base).origin.toLowerCase();
      if (usablePageOrigin && targetOrigin === usablePageOrigin && /^https?:$/i.test(resolved.protocol)) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  function stripJsCommentsForRuntimeGuard(code) {
    const s = String(code || '');
    let out = '';
    let i = 0;
    const n = s.length;
    let quote = '';
    while (i < n) {
      const ch = s[i];
      const next = i + 1 < n ? s[i + 1] : '';
      if (quote) {
        out += ch;
        if (ch === '\\' && i + 1 < n) {
          out += next;
          i += 2;
          continue;
        }
        if (ch === quote) quote = '';
        i++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
      if (ch === '/' && next === '/') {
        out += '  ';
        i += 2;
        while (i < n && s[i] !== '\n') {
          out += ' ';
          i++;
        }
        continue;
      }
      if (ch === '/' && next === '*') {
        out += '  ';
        i += 2;
        while (i < n) {
          if (s[i] === '*' && i + 1 < n && s[i + 1] === '/') {
            out += '  ';
            i += 2;
            break;
          }
          out += s[i] === '\n' ? '\n' : ' ';
          i++;
        }
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  }

  function assertSafeRuntimeCode(code, { policyMode } = {}) {
    if (typeof code !== 'string') {
      throw new Error('security_guard_blocked: code must be a string');
    }
    const raw = stripJsCommentsForRuntimeGuard(String(code));
    if (!raw.trim()) return true;
    const norm = stripJsCommentsForRuntimeGuard(normalizeRuntimeCode(raw));
    const effectivePolicy = String(policyMode || state.policyMode || 'readonly').toLowerCase();

    const fail = (reason) => {
      throw new Error(`security_guard_blocked: ${reason}`);
    };

    for (const s of [raw, norm]) {
      // 1. Sensitive cookies & storage
      if (/\bdocument\s*(?:\.\s*cookie|\[\s*['"`]cookie['"`]\s*\])|\bcookieStore\b|\{\s*cookie\b[^}]*\}\s*=\s*document\b/i.test(s)) {
        fail('cookie_access_forbidden');
      }
      if (/\b(?:localStorage|sessionStorage|indexedDB)\b/i.test(s)) {
        fail('sensitive_storage_forbidden');
      }
      if (/\b(?:window|globalThis|self|top|parent)\s*\[\s*['"`](?:cookie|cookieStore|localStorage|sessionStorage|indexedDB)['"`]\s*\]/i.test(s)) {
        fail('computed_storage_access_forbidden');
      }

      // 2. Dynamic code execution gadgets
      if (/(?:^|[^\w$.])eval\s*\(|\(\s*0\s*,\s*eval\s*\)|\b(?:window|globalThis|self|top|parent)\s*(?:\.\s*eval|\[\s*['"`]eval['"`]\s*\])/i.test(s)) {
        fail('eval_forbidden');
      }
      // Case-sensitive for `Function(` so benign `function() {}` expressions are never falsely blocked.
      if (/\b(?:new\s+)?Function\s*\(|\[\s*['"`]constructor['"`]\s*\]\s*\(|\bconstructor\s*\(\s*['"`]|\b(?:window|globalThis|self|top|parent)\s*\[\s*['"`]Function['"`]\s*\]/.test(s)) {
        fail('function_constructor_forbidden');
      }
      if (/\b(?:setTimeout|setInterval)\s*\(\s*(?:['"`])/i.test(s)) {
        fail('timer_string_eval_forbidden');
      }
      if (/\bimport\s*\(/i.test(s)) {
        fail('dynamic_import_forbidden');
      }
      if (/<script\b|createElement\s*\(\s*['"`]script['"`]\s*\)/i.test(s)) {
        fail('script_injection_forbidden');
      }

      // 3. Network & beacon exfiltration
      if (/\bsendBeacon\b/i.test(s)) {
        fail('send_beacon_forbidden');
      }
      if (/\bXMLHttpRequest\b/i.test(s)) {
        fail('xhr_forbidden');
      }
      if (/\bWebSocket\b/i.test(s)) {
        fail('websocket_forbidden');
      }
      if (/\b(?:window|globalThis|self|top|parent)\s*\[\s*['"`](?:fetch|XMLHttpRequest|WebSocket|sendBeacon|open|location)['"`]\s*\]/i.test(s)) {
        fail('computed_network_or_nav_global_forbidden');
      }
      if (/\bfetch\s*\(/i.test(s)) {
        const urlLitRe = /(['"`])((?:https?:|wss?:|\/\/)[^'"`\s]+)\1/gi;
        let um;
        while ((um = urlLitRe.exec(s)) !== null) {
          if (isExternalRuntimeUrl(um[2])) {
            fail(`external_fetch_forbidden:${um[2].slice(0, 80)}`);
          }
        }
        // The first argument is checked whatever it looks like: `fetch('/\\evil.example/x')` is off-site.
        const firstArgRe = /\bfetch\s*\(\s*(['"])([^'"]*)\1/gi;
        let fm;
        while ((fm = firstArgRe.exec(s)) !== null) {
          if (isExternalRuntimeUrl(fm[2])) {
            fail(`external_fetch_forbidden:${fm[2].slice(0, 80)}`);
          }
        }
        const tplRe = /\bfetch\s*\(\s*`([^`]*)`/gi;
        let tm;
        while ((tm = tplRe.exec(s)) !== null) {
          const pref = tm[1].split('${')[0].trim();
          if (pref && isExternalRuntimeUrl(pref)) {
            fail(`external_fetch_forbidden:${pref.slice(0, 80)}`);
          }
        }
      }
      if (/\bnew\s+Image\s*\(/i.test(s) || /\.src\s*=\s*['"`](?:https?:|\/\/)/i.test(s)) {
        const imgUrlRe = /(['"`])((?:https?:|\/\/)[^'"`\s]+)\1/gi;
        let im;
        while ((im = imgUrlRe.exec(s)) !== null) {
          if (isExternalRuntimeUrl(im[2])) {
            fail(`external_image_beacon_forbidden:${im[2].slice(0, 80)}`);
          }
        }
      }

      // 4. Navigation exfiltration (location.href = ..., location.assign/replace, window.open)
      if (/(?:^|[^\w$.])(?:(?:window|document|globalThis|self|top|parent)\s*\.\s*)?location(?:\s*\.\s*(?:href|pathname|search|hash)|\s*\[\s*['"`](?:href|pathname|search|hash)['"`]\s*\])?\s*=(?!=)/i.test(s)) {
        fail('location_assignment_forbidden');
      }
      if (/\blocation\s*(?:\.\s*(?:assign|replace)|\[\s*['"`](?:assign|replace)['"`]\s*\])\s*\(/i.test(s)) {
        fail('location_navigation_forbidden');
      }
      if (/\b(?:window|globalThis|self|top|parent)\s*(?:\.\s*open|\[\s*['"`]open['"`]\s*\])\s*\(/i.test(s)) {
        fail('window_open_forbidden');
      }

      // 5. Obfuscated dynamic decoding / bracket / Reflect tricks
      if (/\batob\s*\(|\bString\s*\.\s*(?:fromCharCode|fromCodePoint)\s*\(/i.test(s)) {
        fail('obfuscated_decode_forbidden');
      }
      if (/\bReflect\s*\.\s*(?:get|apply|construct)\s*\(/i.test(s)) {
        fail('reflect_gadget_forbidden');
      }
      if (/\b(?:document|window|globalThis|self|navigator|location)\s*\[\s*[^'"`\]]+\]/i.test(s)) {
        fail('dynamic_computed_global_access_forbidden');
      }

      // 6. Readonly-mode mutative smuggling (.submit(), .requestSubmit(), POST/PUT/DELETE/PATCH fetch)
      if (effectivePolicy === 'readonly') {
        if (/\.(?:submit|requestSubmit)\s*\(|\[\s*['"`](?:submit|requestSubmit)['"`]\s*\]|\bnew\s+SubmitEvent\b/i.test(s)) {
          fail('readonly_form_submit_forbidden');
        }
        if (/\bfetch\s*\([^)]*method\s*:\s*['"`](?:POST|PUT|DELETE|PATCH)['"`]/i.test(s)) {
          fail('readonly_mutative_fetch_forbidden');
        }
      }
    }

    return true;
  }

  function compileSafeRuntimeFunction(code, paramNames, { context = 'runtime_code', policyMode } = {}) {
    try {
      assertSafeRuntimeCode(code, { policyMode: policyMode || state.policyMode });
      return {
        ok: true,
        fn: new Function(...paramNames, `"use strict";\n${code}`),
      };
    } catch (err) {
      const msg = String(err?.message || err).slice(0, 180);
      state.diagnostics.errors.push(`security_blocked_${context}: ${msg}`);
      return { ok: false, blocked: true, error: msg, fn: null };
    }
  }

  function matchesHostPattern(host, pattern) {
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

  function matchesSingleRoutePattern(patRaw, routeStr, pathname, href) {
    if (!patRaw) return true;
    if (patRaw instanceof RegExp) {
      return patRaw.test(routeStr) || patRaw.test(pathname) || patRaw.test(href);
    }
    const pat = String(patRaw).trim();
    if (!pat || pat === '*' || pat === '/*') return true;
    // Regex literal syntax: /pattern/flags
    const reLit = /^\/(.+)\/([gimsuy]*)$/.exec(pat);
    if (reLit && (reLit[1].includes('^') || reLit[1].includes('$') || reLit[1].includes('(') || reLit[1].includes('\\') || reLit[1].includes('[') || reLit[2])) {
      try {
        const re = new RegExp(reLit[1], reLit[2]);
        return re.test(routeStr) || re.test(pathname) || re.test(href);
      } catch {}
    }
    if (pat.startsWith('^') || pat.endsWith('$')) {
      try {
        const re = new RegExp(pat);
        return re.test(routeStr) || re.test(pathname) || re.test(href);
      } catch {}
    }
    if (pat.includes('*')) {
      const esc = pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      try {
        if (/^https?:\/\//i.test(pat)) {
          return new RegExp(`^${esc}$`, 'i').test(href);
        }
        if (pat.startsWith('/')) {
          // Path-rooted glob (e.g. "/r/programming/*" or "/watch*"): anchor to start of routeStr/pathname.
          // Also allow "/r/programming/*" to match "/r/programming" itself when trailing "/*" is optional.
          const anchored = esc.endsWith('/.*') ? `^${esc.slice(0, -3)}(?:/.*|[?#].*)?$` : `^${esc}`;
          const re = new RegExp(anchored);
          return re.test(routeStr) || re.test(pathname);
        }
        const re = new RegExp(esc);
        return re.test(routeStr) || re.test(href);
      } catch {}
    }
    if (pat.startsWith('/')) {
      // Exact path prefix with segment boundary (so "/r/programming" matches "/r/programming/comments/1"
      // and "/r/programming?sort=top", never "/r/programminghumor" or "/search?q=/r/programming").
      const cleanPat = pat.length > 1 ? pat.replace(/\/+$/, '') : pat;
      if (pat.includes('?') || pat.includes('#')) {
        return routeStr === pat || routeStr.startsWith(pat);
      }
      if (cleanPat === '/') return pathname === '/' || pathname === '';
      return pathname === cleanPat || pathname.startsWith(cleanPat + '/');
    }
    return routeStr.includes(pat) || href.includes(pat);
  }

  function matchesRoute(routePattern, routeStr = getCurrentRoute()) {
    if (!routePattern) return true;
    const href = (global.location && global.location.href) || routeStr;
    let parsedUrl = null;
    try { parsedUrl = new URL(href, 'http://localhost'); } catch {}
    const pathname = parsedUrl ? parsedUrl.pathname : (String(routeStr || '').split(/[?#]/)[0] || '/');
    const hostname = parsedUrl ? parsedUrl.hostname.toLowerCase() : ((global.location && global.location.hostname) || '').toLowerCase();

    if (Array.isArray(routePattern)) {
      const list = routePattern.filter(Boolean);
      return list.length === 0 || list.some((item) => matchesRoute(item, routeStr));
    }
    if (typeof routePattern === 'object' && !(routePattern instanceof RegExp)) {
      if (routePattern.pageUrl) {
        try {
          const page = new URL(routePattern.pageUrl, href);
          const actual = new URL(href);
          const stripSlash = (p) => p.replace(/\/+$/, '') || '/';
          if (!(page.origin === actual.origin && stripSlash(page.pathname) === stripSlash(actual.pathname) &&
            page.search === actual.search && page.hash === actual.hash)) {
            return false;
          }
        } catch { return false; }
      }
      if (routePattern.hostPattern && !matchesHostPattern(hostname, routePattern.hostPattern)) return false;
      if (routePattern.excludeHostPattern && matchesHostPattern(hostname, routePattern.excludeHostPattern)) return false;
      if (routePattern.pattern && !matchesRoute(routePattern.pattern, routeStr)) return false;
      if (routePattern.exclude && matchesRoute(routePattern.exclude, routeStr)) return false;
      if (typeof routePattern.routeConditionFn === 'function') {
        try {
          if (!Boolean(routePattern.routeConditionFn(parsedUrl || { href, pathname, hostname }, global.location || parsedUrl))) return false;
        } catch { return false; }
      }
      return true;
    }
    return matchesSingleRoutePattern(routePattern, routeStr, pathname, href);
  }

  function recordSelectorMatch(selector, count) {
    const sel = String(selector || '').trim();
    if (!sel) return;
    state.diagnostics.selectorMatches[sel] = Number(count || 0);
  }

  function pruneShadowHosts() {
    for (const h of shadowHosts) {
      if (!h || !h.isConnected) shadowHosts.delete(h);
    }
  }

  function notifyDomMutations() {
    for (const fn of domMutationListeners) {
      try { fn(); } catch {}
    }
  }

  function syncShadowStylesForRoot(root) {
    if (!root) return;
    for (const st of state.styleRules.values()) {
      if (!st || !st.active) continue;
      let sEl = st.shadowEls.get(root);
      if (!sEl || !sEl.isConnected) {
        sEl = document.createElement('style');
        sEl.setAttribute('data-sliverback-style', st.id);
        root.appendChild(sEl);
        st.shadowEls.set(root, sEl);
      }
      sEl.textContent = st.cssText;
    }
  }

  function ensureShadowObserver(root) {
    if (!domMutationListeners.size || !root || shadowObservers.has(root) || typeof MutationObserver === 'undefined') return;
    const mo = new MutationObserver(() => notifyDomMutations());
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    shadowObservers.set(root, mo);
  }

  function addMutationListener(listener) {
    const first = !domMutationListeners.size;
    domMutationListeners.add(listener);
    if (first) for (const host of shadowHosts) ensureShadowObserver(shadowRegistry.get(host));
  }

  function removeMutationListener(listener) {
    if (!domMutationListeners.delete(listener) || domMutationListeners.size) return;
    for (const host of shadowHosts) {
      const root = shadowRegistry.get(host);
      shadowObservers.get(root)?.disconnect();
      shadowObservers.delete(root);
    }
  }

  // Hook Element.prototype.attachShadow pre-app-load to capture both open & closed Shadow DOM roots!
  if (global.Element && global.Element.prototype && typeof global.Element.prototype.attachShadow === 'function') {
    const origAttachShadow = global.Element.prototype.attachShadow;
    global.Element.prototype.attachShadow = function sliverbackAttachShadow(init) {
      const root = origAttachShadow.call(this, init);
      try {
        const tag = String(this.tagName || '').toUpperCase();
        if (!INTERNAL_SHADOW_TAGS.has(tag)) {
          shadowRegistry.set(this, root);
          shadowHosts.add(this);
          ensureShadowObserver(root);
          syncShadowStylesForRoot(root);
        }
      } catch {}
      return root;
    };
  }

  function querySelectorAllDeep(selector, root = document) {
    if (!selector) return [];
    const out = [];
    const seenNodes = new Set();
    const addMatches = (scope) => {
      if (!scope || typeof scope.querySelectorAll !== 'function') return;
      try {
        const list = scope.querySelectorAll(selector);
        for (const n of list) {
          if (!seenNodes.has(n)) {
            seenNodes.add(n);
            out.push(n);
          }
        }
      } catch {}
    };
    addMatches(root);
    pruneShadowHosts();
    for (const host of shadowHosts) {
      if (!host || !host.isConnected) continue;
      const tag = String(host.tagName || '').toUpperCase();
      if (INTERNAL_SHADOW_TAGS.has(tag)) continue;
      if (root !== document && root && typeof root.contains === 'function' && !root.contains(host) && host !== root) {
        continue;
      }
      const sr = shadowRegistry.get(host) || host.shadowRoot;
      if (sr) addMatches(sr);
    }
    return out;
  }

  function querySelectorDeep(selector, root = document) {
    if (!selector) return null;
    try {
      if (root && typeof root.querySelector === 'function') {
        const direct = root.querySelector(selector);
        if (direct) return direct;
      }
    } catch {}
    const all = querySelectorAllDeep(selector, root);
    return all.length > 0 ? all[0] : null;
  }

  // Remove data written to website storage by older runtimes.
  try { global.localStorage?.removeItem('__sliverback_entity_cache_v1'); } catch {}
  try { global.indexedDB?.deleteDatabase('sliverback_cache_v1'); } catch {}

  // Capture uncaught errors & rejections for Smeagol's live verification loop
  global.addEventListener('error', (ev) => {
    state.diagnostics.errors.push(String(ev.message || ev.error || 'uncaught_error').slice(0, 200));
  });
  global.addEventListener('unhandledrejection', (ev) => {
    state.diagnostics.errors.push(String(ev.reason || 'unhandled_rejection').slice(0, 200));
  });

  function simpleHash(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function getByPath(obj, dotPath) {
    if (!dotPath) return obj;
    return String(dotPath).split('.').reduce((acc, k) => (acc && acc[k] !== undefined ? acc[k] : undefined), obj);
  }

  function setByPath(obj, dotPath, val) {
    if (!dotPath) return val;
    const parts = String(dotPath).split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur || typeof cur !== 'object') return obj;
      cur = cur[parts[i]];
    }
    if (cur && typeof cur === 'object') cur[parts[parts.length - 1]] = val;
    return obj;
  }

  // Gecko ETP / HTTPS-Only safe transport: direct daemon fetch with automatic `window.postMessage` bridge fallback!
  function postMessageBridgeFetch(endpoint, payload, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (typeof global.postMessage !== 'function') {
        reject(new Error('no_postMessage_bridge'));
        return;
      }
      const reqId = `sb_req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const timer = setTimeout(() => {
        global.removeEventListener('message', onMsg);
        reject(new Error('postMessage_bridge_timeout'));
      }, timeoutMs);
      function onMsg(ev) {
        const d = ev && ev.data;
        if (!d || d.__sliverback_bridge_reply !== true || d.reqId !== reqId) return;
        clearTimeout(timer);
        global.removeEventListener('message', onMsg);
        if (d.error) reject(new Error(String(d.error)));
        else resolve(d.data);
      }
      global.addEventListener('message', onMsg);
      global.postMessage({
        __sliverback_bridge_req: true,
        reqId,
        endpoint,
        payload,
        ...(state.bridgeToken ? { bridgeToken: state.bridgeToken } : {}),
      }, '*');
    });
  }

  async function daemonJsonRequest(endpoint, { method = 'POST', body = null, query = '' } = {}) {
    const useBridgeFirst = Boolean(global.__SLIVERBACK_CONFIG__ && global.__SLIVERBACK_CONFIG__.usePostMessageBridge);
    if (useBridgeFirst) {
      return await postMessageBridgeFetch(endpoint, body || { query });
    }
    let response;
    try {
      const url = `${state.daemonBase}${endpoint}${query}`;
      response = await origFetch(url, method === 'GET'
        ? { method: 'GET' }
        : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    } catch (error) {
      try { return await postMessageBridgeFetch(endpoint, body || { query }, 3000); }
      catch { throw error; }
    }
    if (response.ok) return await response.json();
    if (response.status === 401) return await postMessageBridgeFetch(endpoint, body || { query }, 3000);
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || `daemon_http_${response.status}`);
  }

  // === SUBAGENT BATCH DISPATCH (Plane 1 & Plane 3 -> Smeagol / Distilled Subagent) ===
  async function dispatchSubagent(subagentSpec, items) {
    if (!Array.isArray(items) || items.length === 0) return { ok: true, results: [] };
    const seenIds = new Set(items.flatMap((item) => item?.id == null ? [] : [String(item.id)]));
    const sentIds = new Set();
    const sent = items.map((item, index) => {
      let id = String(item?.id ?? simpleHash(JSON.stringify(item)));
      if (sentIds.has(id) || (item?.id == null && seenIds.has(id))) {
        id = `item_${index}`;
        while (seenIds.has(id) || sentIds.has(id)) id += '_';
      }
      sentIds.add(id);
      return { ...item, id };
    });
    state.diagnostics.subagentCalls++;
    state.diagnostics.subagentItemsProcessed += sent.length;
    try {
      const data = await daemonJsonRequest('/v1/sliverback/eval-batch', {
        method: 'POST',
        body: { subagent_spec: subagentSpec, items: sent, page_url: global.location?.href || '',
          siteKey: global.__SLIVERBACK_CONFIG__?.siteKey || '' },
      });
      if (data?.ok === false || !Array.isArray(data?.results)) {
        throw new Error(data?.error || 'invalid_subagent_response');
      }
      const byId = new Map(data.results.map((result) => [String(result.id), result]));
      if (sent.some((item) => !byId.has(item.id))) throw new Error('incomplete_subagent_response');
      return { ok: true, results: sent.map((item) => byId.get(item.id)) };
    } catch (err) {
      const error = String(err?.message || err).slice(0, 120);
      state.diagnostics.errors.push(`subagent_dispatch_error: ${error}`);
      return { ok: false, error, results: [] };
    }
  }

  // === PLANE 1: Network / Data Intercept (`fetch`, `XHR`, `WebSocket`, GraphQL Edges, `#__NEXT_DATA__`) ===
  const origFetch = global.fetch ? global.fetch.bind(global) : null;

  function extractGraphqlOperationName(requestBody, url) {
    let parsed = null;
    if (requestBody && typeof requestBody === 'object' && !(requestBody instanceof ArrayBuffer)) {
      parsed = requestBody;
    } else if (typeof requestBody === 'string') {
      const trimmed = requestBody.trim();
      if (trimmed.startsWith('{')) {
        try { parsed = JSON.parse(trimmed); } catch {}
      } else {
        const m = trimmed.match(/\b(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/);
        if (m) return m[1];
      }
    }
    if (parsed && typeof parsed === 'object') {
      if (parsed.operationName) return String(parsed.operationName);
      if (typeof parsed.query === 'string') {
        const m = parsed.query.match(/\b(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/);
        if (m) return m[1];
      }
    }
    if (url && typeof url === 'string' && url.includes('operationName=')) {
      try {
        const u = new URL(url, global.location ? global.location.href : 'http://127.0.0.1');
        return u.searchParams.get('operationName') || '';
      } catch {}
    }
    return '';
  }

  function ruleMatchesNetwork(rule, url, meta = {}) {
    if (!rule || rule.paused || !matchesRoute(rule.routePattern)) return false;
    const isNextData = meta.source === 'next_data' || url === '__NEXT_DATA__';
    if (rule.urlPattern === '__NEXT_DATA__') {
      return isNextData;
    }
    if (isNextData) return false;
    let urlOk = false;
    if (rule.urlPattern instanceof RegExp) {
      urlOk = rule.urlPattern.test(url);
    } else if (rule.urlPattern) {
      urlOk = String(url).includes(String(rule.urlPattern));
    } else if (rule.graphqlOperation) {
      urlOk = String(url).toLowerCase().includes('graphql');
    }
    if (!urlOk) return false;
    if (rule.graphqlOperation && !meta.ignoreOperation) {
      const opName = meta.operationName || extractGraphqlOperationName(meta.requestBody, url);
      if (rule.graphqlOperation instanceof RegExp) {
        if (!rule.graphqlOperation.test(opName)) return false;
      } else if (String(opName) !== String(rule.graphqlOperation)) {
        return false;
      }
    }
    return true;
  }

  function isGraphqlEdgesArray(arr) {
    return Array.isArray(arr) && arr.length > 0 && arr.every(
      (el) => el && typeof el === 'object' && Object.prototype.hasOwnProperty.call(el, 'node') && el.node && typeof el.node === 'object'
    );
  }

  // Results belong to one installed rule in one view. Keep the payload in the
  // key: an entity with the same id can have different content on a later read.
  function createNetworkDecisions(rule) {
    const batches = new Map();
    const styled = new Map();
    let observer, frame;
    function reconcile() {
      frame = null;
      const decisions = new Map();
      for (const batch of batches.values()) {
        batch.items.forEach((item, i) => {
          if (item?.id != null) decisions.set(String(item.id), {item, result:batch.results?.[i]});
        });
      }
      const next = new Map();
      const rows = new Map();
      for (const el of querySelectorAllDeep('[data-id]')) {
        const id = el.getAttribute('data-id');
        if (decisions.has(id)) rows.set(id, rows.has(id) ? null : el);
      }
      for (const [id, el] of rows) {
        const {item, result} = decisions.get(id);
        const label = item.title || item.name || item.text;
        if (!el || !result || typeof label !== 'string' || !label || !el.textContent.includes(label)) continue;
        if ((rule.subagentSpec.task === 'filter' || rule.subagentSpec.filter_out) && result.keep === false) {
          next.set(el, 'display:none!important');
        }
      }
      // CSS order preserves the framework's nodes, listeners, and input state.
      // Only rank complete flex/grid lists, where every sibling has a decision.
      if (rule.subagentSpec.task === 'rerank' || rule.subagentSpec.sort_by_score) {
        const parents = new Set([...rows.values()].map(el => el?.parentElement).filter(Boolean));
        for (const parent of parents) {
          if (!/flex|grid/.test(getComputedStyle(parent).display)) continue;
          const siblings = [...parent.children];
          if (!siblings.every(el => {
            const id = el.getAttribute('data-id'), decision = decisions.get(id);
            const label = decision?.item?.title || decision?.item?.name || decision?.item?.text;
            return rows.get(id) === el && decision?.result && label && el.textContent.includes(label);
          })) continue;
          siblings.sort((a,b) => (decisions.get(b.dataset.id).result.score || 0) - (decisions.get(a.dataset.id).result.score || 0));
          siblings.forEach((el,i) => next.set(el, (next.get(el) || '') + ';order:' + i + '!important'));
        }
      }
      for (const [el, css] of styled) {
        if (next.get(el) !== css) { removeInlineRuleStyles(el, rule.id); styled.delete(el); }
      }
      for (const [el, css] of next) {
        if (styled.get(el) === css) continue;
        const declarations = document.createElement('span').style;
        declarations.cssText = css;
        applyInlineRuleStyles(el, rule.id, declarations);
        styled.set(el, css);
      }
    }
    function schedule() {
      if (frame == null) frame = requestAnimationFrame(reconcile);
    }
    function clear() {
      batches.clear();
      observer?.disconnect();
      observer = null;
      removeMutationListener(schedule);
      if (frame != null) cancelAnimationFrame(frame);
      frame = null;
      for (const el of styled.keys()) removeInlineRuleStyles(el, rule.id);
      styled.clear();
    }
    function lookup(url, operation, items) {
      const serialized = JSON.stringify(items);
      const ids = items.map(item => item?.id);
      const key = JSON.stringify([url, operation, ids.every(id => id != null) ? ids : serialized]);
      const existing = batches.get(key);
      if (existing) {
        batches.delete(key);
        if (existing.serialized === serialized) {
          batches.set(key, existing);
          return existing.results;
        }
      }
      // Never let a backlog of model requests delay a stream. Overload is
      // fail-open and can be retried on a later read.
      if (batches.size >= 16) {
        const oldest = [...batches].find(([,batch]) => batch.results);
        if (!oldest) return;
        batches.delete(oldest[0]);
      }
      const batch = {url, operation, serialized, items:JSON.parse(serialized)};
      batches.set(key, batch);
      if (observer) schedule();
      const route = getCurrentRoute();
      setTimeout(async () => {
        if (batches.get(key) !== batch || getCurrentRoute() !== route) return;
        const reply = await dispatchSubagent(rule.subagentSpec, batch.items);
        if (batches.get(key) !== batch || getCurrentRoute() !== route) return;
        if (!reply.ok) { batches.delete(key); return; }
        batch.results = reply.results;
        const hidesRows = (rule.subagentSpec.task === 'filter' || rule.subagentSpec.filter_out) && reply.results.some(result => result.keep === false);
        if (batch.items.some(item => item?.id != null) &&
            (observer || hidesRows || rule.subagentSpec.task === 'rerank' || rule.subagentSpec.sort_by_score)) {
          if (!observer) {
            observer = new MutationObserver(records => {
              if (records.some(record => {
                if (record.attributeName === 'data-id' || record.target.parentElement?.closest('[data-id]') ||
                    record.target.closest?.('[data-id]')) return true;
                return [...record.addedNodes, ...record.removedNodes].some(node =>
                  node.matches?.('[data-id]') || node.querySelector?.('[data-id]'));
              })) schedule();
            });
            observer.observe(document, {subtree:true, childList:true, characterData:true, attributes:true, attributeFilter:['data-id']});
            addMutationListener(schedule);
          }
          schedule();
        }
        global.dispatchEvent(new CustomEvent('sliverback:network-update', {detail:{
          ruleId:rule.id, url, operation, items:structuredClone(batch.items), results:structuredClone(batch.results),
        }}));
      }, 0);
    }
    function hasReady(url, operation) {
      for (const batch of batches.values()) if (batch.results && batch.url === url && batch.operation === operation) return true;
      return false;
    }
    return {lookup, hasReady, clear};
  }

  async function applyNetworkTransforms(url, jsonData, meta = {}) {
    let data = jsonData;
    const opName = meta.operationName || extractGraphqlOperationName(meta.requestBody, url);
    const enrichedMeta = { ...meta, operationName: opName };

    for (const rule of state.networkTransforms.values()) {
      if (!ruleMatchesNetwork(rule, url, enrichedMeta)) continue;
      state.diagnostics.networkIntercepts++;

      // 1A: Optional async Subagent semantic filter / re-rank / enrich on array at `itemsPath` (supports GraphQL `{ cursor, node }` edges!)
      if (rule.subagentSpec) {
        const targetArr = rule.itemsPath ? getByPath(data, rule.itemsPath) : (Array.isArray(data) ? data : null);
        if (Array.isArray(targetArr) && targetArr.length > 0) {
          const edgeMode = isGraphqlEdgesArray(targetArr);
          const itemsForAgent = edgeMode ? targetArr.map((edge) => edge.node) : targetArr;
          const results = rule.decisions.lookup(url, opName, itemsForAgent);
          if (results) {
            let nextArr = targetArr.map((item, idx) => {
              const evalRes = results[idx];
              if (edgeMode) return { ...item, node: { ...item.node, __smeagol: evalRes }, __smeagol: evalRes };
              return { ...item, __smeagol: evalRes };
            });
            if (rule.subagentSpec.task === 'filter' || rule.subagentSpec.filter_out) {
              nextArr = nextArr.filter((item) => item.__smeagol.keep !== false);
            }
            if (rule.subagentSpec.task === 'rerank' || rule.subagentSpec.sort_by_score) {
              nextArr.sort((a, b) => Number(b.__smeagol.score ?? 0) - Number(a.__smeagol.score ?? 0));
            }
            data = rule.itemsPath ? setByPath(data, rule.itemsPath, nextArr) : nextArr;
          }
        }
      }

      // 1B: Optional deterministic JS transform function `(data, url, meta) => transformedData`
      if (typeof rule.transformFn === 'function') {
        try {
          const out = await rule.transformFn(data, url, enrichedMeta);
          if (out !== undefined) data = out;
        } catch (err) {
          state.diagnostics.errors.push(`plane1_transform_${rule.id}: ${String(err?.message || err).slice(0, 120)}`);
        }
      }
    }
    return data;
  }

  function applyNextDataTransformsSync() {
    const matchingRules = [...state.networkTransforms.values()].filter((r) =>
      ruleMatchesNetwork(r, '__NEXT_DATA__', { source: 'next_data' })
    );
    if (matchingRules.length === 0) return false;

    const el = document && document.getElementById ? document.getElementById('__NEXT_DATA__') : null;
    if (!el) return false;
    const raw = el.textContent || '';
    if (!raw.trim()) return false;
    const sig = simpleHash(raw);
    if (el.getAttribute('data-sliverback-next-hash') === sig) return false;

    try {
      let data = JSON.parse(raw);
      let syncChanged = false;
      for (const rule of matchingRules) {
        if (typeof rule.transformFn === 'function' && !rule.subagentSpec) {
          const out = rule.transformFn(data, '__NEXT_DATA__', { source: 'next_data' });
          if (out && typeof out.then === 'function') continue; // Defer async transforms to applyNextDataTransforms()
          if (out !== undefined) data = out;
          state.diagnostics.networkIntercepts++;
          syncChanged = true;
        }
      }
      if (syncChanged) {
        const serialized = JSON.stringify(data);
        el.textContent = serialized;
        el.setAttribute('data-sliverback-next-hash', simpleHash(serialized));
        state.diagnostics.nextDataIntercepts++;
        return true;
      }
    } catch (err) {
      state.diagnostics.errors.push(`next_data_sync: ${String(err?.message || err).slice(0, 120)}`);
    }
    return false;
  }

  async function applyNextDataTransforms() {
    const hasMatch = [...state.networkTransforms.values()].some((r) =>
      ruleMatchesNetwork(r, '__NEXT_DATA__', { source: 'next_data' })
    );
    if (!hasMatch) return { ok: true, matched: false };

    const el = document && document.getElementById ? document.getElementById('__NEXT_DATA__') : null;
    if (!el) return { ok: true, matched: false };
    const raw = el.textContent || '';
    if (!raw.trim()) return { ok: true, matched: false };
    const sig = simpleHash(raw);
    if (el.getAttribute('data-sliverback-next-hash') === sig) return { ok: true, matched: false };

    try {
      const parsed = JSON.parse(raw);
      const transformed = await applyNetworkTransforms('__NEXT_DATA__', parsed, { source: 'next_data' });
      const serialized = JSON.stringify(transformed);
      el.textContent = serialized;
      el.setAttribute('data-sliverback-next-hash', simpleHash(serialized));
      state.diagnostics.nextDataIntercepts++;
      return { ok: true, matched: true };
    } catch (err) {
      state.diagnostics.errors.push(`next_data_async: ${String(err?.message || err).slice(0, 120)}`);
      return { ok: false, error: String(err?.message || err) };
    }
  }

  function preserveResponseMetadata(response, original) {
    for (const key of ['url', 'redirected', 'type']) {
      Object.defineProperty(response, key, { configurable: true, get: () => original[key] });
    }
    const clone = response.clone.bind(response);
    Object.defineProperty(response, 'clone', {
      configurable: true,
      value: () => preserveResponseMetadata(clone(), original),
    });
    return response;
  }

  let networkHooksInstalled = false;
  function installNetworkHooks() {
    if (networkHooksInstalled) return;
    networkHooksInstalled = true;
    if (origFetch) {
      global.fetch = async function sliverbackFetch(input, init) {
        const url = typeof input === 'string' ? input : String(input?.url || input?.href || '');
        if (url.startsWith(state.daemonBase) || state.networkTransforms.size === 0) return origFetch(input, init);
        const method = String(init?.method || input?.method || 'GET').toUpperCase();
        let requestBody = init?.body;
        // Clone before fetch consumes the body. Only inspect a Request for rules gated on an operation.
        const needsBody = requestBody === undefined && typeof input?.clone === 'function' &&
          method !== 'GET' && method !== 'HEAD' && [...state.networkTransforms.values()]
          .some((rule) => rule.graphqlOperation && ruleMatchesNetwork(rule, url, { ignoreOperation: true }));
        if (needsBody) {
          try { requestBody = input.clone().text().catch(() => null); } catch {}
        }
        const view = state.diagnostics.routeTransitions;
        const resp = await origFetch(input, init);
        const contentType = resp.headers.get('content-type') || '';
        if (!contentType.toLowerCase().includes('json')) return resp;
        const meta = { method, requestBody: await requestBody };
        if (view !== state.diagnostics.routeTransitions) return resp;
        const matching = [...state.networkTransforms.values()].filter(rule => ruleMatchesNetwork(rule, url, meta));
        if (!matching.length) return resp;
        const operation = extractGraphqlOperationName(meta.requestBody, url);
        if (matching.every(rule => rule.decisions && !rule.transformFn && !rule.decisions.hasReady(url, operation))) {
          // Return the native response, including its streaming body. Only a
          // clone is consumed for classification, independently of the caller.
          resp.clone().json().then(data => {
            if (view !== state.diagnostics.routeTransitions) return;
            for (const rule of matching) {
              if (state.networkTransforms.get(rule.id) !== rule || rule.paused) continue;
              const array = rule.itemsPath ? getByPath(data, rule.itemsPath) : data;
              if (!Array.isArray(array) || !array.length) continue;
              state.diagnostics.networkIntercepts++;
              rule.decisions.lookup(url, operation, isGraphqlEdgesArray(array) ? array.map(edge => edge.node) : array);
            }
          }).catch(() => {});
          return resp;
        }
        try {
          const original = await resp.clone().json();
          const transformed = await applyNetworkTransforms(url, original, meta);
          const headers = new Headers(resp.headers);
          headers.delete('content-length');
          headers.delete('content-encoding');
          return preserveResponseMetadata(new Response(JSON.stringify(transformed), {
            status: resp.status,
            statusText: resp.statusText,
            headers,
          }), resp);
        } catch {
          return resp;
        }
      };
    }

    // Delay final success events until the transformed JSON can be read by either kind of listener.
    if (typeof global.XMLHttpRequest === 'function') {
      const NativeXHR = global.XMLHttpRequest;
      const proto = NativeXHR.prototype;
      const instrumented = new WeakSet();
      global.XMLHttpRequest = function SliverbackXMLHttpRequest(...args) {
        if (!new.target) throw new TypeError('XMLHttpRequest must be constructed with new');
        const xhr = Reflect.construct(NativeXHR, args, new.target);
        for (const type of ['readystatechange', 'load', 'loadend']) {
          xhr.addEventListener(type, (event) => xhrState.get(xhr)?.receive?.(event), true);
        }
        instrumented.add(xhr);
        return xhr;
      };
      global.XMLHttpRequest.prototype = proto;
      Object.setPrototypeOf(global.XMLHttpRequest, NativeXHR);
      const origOpen = proto.open;
      const origSend = proto.send;
      const xhrState = new WeakMap();
      const responseText = Object.getOwnPropertyDescriptor(proto, 'responseText');
      const response = Object.getOwnPropertyDescriptor(proto, 'response');
      Object.defineProperty(proto, 'response', {
        ...response,
        get() {
          const patched = xhrState.get(this)?.patched;
          return patched ? (this.responseType === 'json' ? patched.json : patched.text) : response.get.call(this);
        },
      });
      Object.defineProperty(proto, 'responseText', {
        ...responseText,
        get() {
          const patched = xhrState.get(this)?.patched;
          return patched && this.responseType !== 'json' ? patched.text : responseText.get.call(this);
        },
      });

      proto.open = function sliverbackXhrOpen(method, url, async = true) {
        xhrState.get(this)?.cleanup?.();
        const request = { method: String(method).toUpperCase(), url: String(url), async: Boolean(async) };
        xhrState.set(this, request);
        return origOpen.apply(this, arguments);
      };

      proto.send = function sliverbackXhrSend(body) {
        const request = xhrState.get(this);
        const url = request?.url || '';
        const meta = { method: request?.method, requestBody: body };
        const matching = [...state.networkTransforms.values()].filter((rule) => ruleMatchesNetwork(rule, url, meta));
        if (!url || url.startsWith(state.daemonBase) || matching.length === 0) return origSend.apply(this, arguments);
        const xhr = this;
        const pending = [];
        const events = ['readystatechange', 'load', 'loadend'];
        let processing = false;
        const cleanup = () => {
          for (const type of events) xhr.removeEventListener(type, receive, true);
          xhr.removeEventListener('loadend', cleanup);
          request.receive = null;
          request.cleanup = null;
        };
        request.cleanup = cleanup;

        function receive(event) {
          if (xhr.readyState !== 4) return;
          if (!processing) {
            const type = xhr.responseType;
            if (!xhr.status || !['', 'text', 'json'].includes(type)) return;
            let json;
            try {
              json = type === 'json' ? response.get.call(xhr) : JSON.parse(responseText.get.call(xhr));
            } catch { return; }
            state.diagnostics.xhrIntercepts++;
            if (!request.async) {
              for (const rule of matching) {
                if (rule.subagentSpec) state.diagnostics.errors.push(`async_transform_on_sync_xhr: ${rule.id}`);
                if (!rule.transformFn) continue;
                try {
                  const value = rule.transformFn(json, url, meta);
                  if (value?.then) {
                    value.catch(() => {});
                    state.diagnostics.errors.push(`async_transform_on_sync_xhr: ${rule.id}`);
                  } else if (value !== undefined) json = value;
                } catch (err) {
                  state.diagnostics.errors.push(String(err?.message || err));
                }
              }
              request.patched = { json, text: JSON.stringify(json) };
              cleanup();
              return;
            }
            processing = true;
            applyNetworkTransforms(url, json, meta).then((value) => {
              if (xhrState.get(xhr) !== request) return;
              request.patched = { json: value, text: JSON.stringify(value) };
            }).catch((err) => {
              state.diagnostics.errors.push(`xhr_transform_error: ${String(err?.message || err)}`);
            }).finally(() => {
              if (xhrState.get(xhr) !== request) return;
              cleanup();
              for (const original of pending) {
                const event = original instanceof ProgressEvent
                  ? new ProgressEvent(original.type, { loaded: original.loaded, total: original.total, lengthComputable: original.lengthComputable })
                  : new Event(original.type);
                xhr.dispatchEvent(event);
              }
            });
          }
          pending.push(event);
          event.stopImmediatePropagation();
        }
        if (instrumented.has(xhr)) request.receive = receive;
        else for (const type of events) xhr.addEventListener(type, receive, true);
        xhr.addEventListener('loadend', cleanup, { once: true });
        try { return origSend.apply(this, arguments); } catch (err) {
          cleanup();
          throw err;
        }
      };
    }

    if (typeof global.WebSocket === 'function') {
      const OrigWS = global.WebSocket;
      const onmessage = Object.getOwnPropertyDescriptor(OrigWS.prototype, 'onmessage');
      global.WebSocket = function SliverbackWebSocket(url, protocols) {
        if (!new.target) throw new TypeError('WebSocket must be constructed with new');
        const ws = Reflect.construct(OrigWS, arguments.length > 1 ? [url, protocols] : [url], new.target);
        const add = ws.addEventListener;
        const remove = ws.removeEventListener;
        const wrappers = new WeakMap();
        const messages = new WeakMap();
        let pending = null;

        function transform(event) {
          if (messages.has(event)) return messages.get(event);
          const matches = typeof event.data === 'string' &&
            [...state.networkTransforms.values()].some((rule) => ruleMatchesNetwork(rule, ws.url));
          if (!matches && !pending) return event;
          const next = (pending || Promise.resolve()).then(async () => {
            if (!matches) return event;
            try {
              const json = JSON.parse(event.data);
              state.diagnostics.wsIntercepts++;
              const transformed = await applyNetworkTransforms(ws.url, json);
              const patched = new MessageEvent('message', {
                data: JSON.stringify(transformed), origin: event.origin, lastEventId: event.lastEventId,
              });
              Object.defineProperties(patched, {
                target: { value: ws },
                currentTarget: { value: ws },
              });
              return patched;
            } catch { return event; }
          });
          pending = next;
          next.finally(() => { if (pending === next) pending = null; });
          messages.set(event, next);
          return next;
        }
        function wrapper(listener) {
          if (!listener || !['function', 'object'].includes(typeof listener)) return listener;
          if (!wrappers.has(listener)) {
            wrappers.set(listener, function (event) {
              const invoke = (message) => typeof listener === 'function'
                ? listener.call(this, message)
                : listener.handleEvent(message);
              const message = transform(event);
              if (message === event) return invoke(event);
              message.then(invoke).catch((err) => { queueMicrotask(() => { throw err; }); });
            });
          }
          return wrappers.get(listener);
        }
        ws.addEventListener = function (type, listener, options) {
          return add.call(this, type, type === 'message' ? wrapper(listener) : listener, options);
        };
        ws.removeEventListener = function (type, listener, options) {
          return remove.call(this, type, type === 'message' ? wrappers.get(listener) || listener : listener, options);
        };
        let messageHandler = null;
        Object.defineProperty(ws, 'onmessage', {
          configurable: true,
          get: () => messageHandler,
          set(handler) {
            messageHandler = typeof handler === 'function' ? handler : null;
            onmessage.set.call(this, wrapper(messageHandler));
          },
        });
        return ws;
      };
      global.WebSocket.prototype = OrigWS.prototype;
      Object.setPrototypeOf(global.WebSocket, OrigWS);
    }

  }

  // === ZERO-CORS DETAIL / REVIEW PAGE FETCHER ===
  async function fetchLinkedContext(href) {
    if (!href) return '';
    let absUrl = String(href);
    try { absUrl = new URL(absUrl, global.location ? global.location.href : 'http://127.0.0.1').toString(); } catch {}
    if (!/^https?:\/\//i.test(absUrl)) return '';
    try {
      state.diagnostics.linkedContextFetches++;
      const d = await daemonJsonRequest('/v1/sliverback/fetch-context', {
        method: 'GET',
        query: `?url=${encodeURIComponent(absUrl)}`,
      });
      // Whole text: the daemon splits classification batches to fit the model instead of cutting.
      return String((d && d.text) || '');
    } catch {
      // Strictly same-origin fallback when daemon blocks loopback/private targets or is unreachable
      try {
        const pageOrigin = global.location && global.location.origin ? String(global.location.origin).toLowerCase() : '';
        const targetOrigin = new URL(absUrl).origin.toLowerCase();
        if (origFetch && pageOrigin && pageOrigin !== 'null' && targetOrigin === pageOrigin) {
          const resp = await origFetch(absUrl, { method: 'GET' });
          if (resp && resp.ok) {
            const raw = await resp.text();
            return raw
              .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
              .replace(/<[^>]+>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim();
          }
        }
      } catch {}
      return '';
    }
  }

  // === RULE DISPOSAL & UNDO HELPERS ===
  function removePortalsByPrefix(prefix, ids = null) {
    for (const [pid, host] of state.portals.entries()) {
      if (ids ? ids.includes(pid) : pid === prefix || pid.startsWith(`${prefix}:`)) {
        try { if (host && host.parentNode) host.remove(); } catch {}
        state.portals.delete(pid);
      }
    }
  }

  function removeRule(id) {
    const rid = String(id);
    const rec = state.rules.get(rid);
    if (!rec) return { ok: true, removed: false, id: rid };
    try {
      if (typeof rec.dispose === 'function') rec.dispose();
    } catch (err) {
      state.diagnostics.errors.push(`removeRule_${rid}: ${String(err?.message || err).slice(0, 120)}`);
    }
    state.rules.delete(rid);
    return { ok: true, removed: true, id: rid };
  }

  function removeRules(ids) {
    const removedIds = [];
    for (const id of ids || []) {
      const r = removeRule(id);
      if (r.removed) removedIds.push(r.id);
    }
    return { ok: true, removedIds };
  }

  function resetAllRules() {
    for (const rid of [...state.rules.keys()]) {
      removeRule(rid);
    }
    state.networkTransforms.clear();
    state.styleRules.clear();
    state.viewportWatchers.clear();
    for (const host of state.portals.values()) {
      try { if (host && host.parentNode) host.remove(); } catch {}
    }
    state.portals.clear();
    state.prePlanIds.clear();
    for (const el of document.querySelectorAll('sliverback-portal, sliverback-alert, sliverback-modal')) {
      try { el.remove(); } catch {}
    }
    return { ok: true };
  }

  function registerRuleRecord(id, { kind, routePattern = '', onActivate, onDeactivate, dispose }) {
    const rid = String(id);
    if (state.rules.has(rid)) removeRule(rid);
    const active = matchesRoute(routePattern);
    const rec = {
      id: rid,
      kind,
      routePattern: routePattern || '',
      active,
      onActivate,
      onDeactivate,
      dispose,
    };
    state.rules.set(rid, rec);
    return rec;
  }

  function extractCssSelectors(cssText) {
    const out = [];
    const stripped = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
    // Match selector blocks outside @-rules (`@media`, `@keyframes`, etc.)
    const re = /([^{}@]+)\{[^{}]*\}/g;
    let m;
    while ((m = re.exec(stripped))) {
      for (const raw of m[1].split(',')) {
        const sel = raw.trim().replace(/::?(?:before|after|hover|focus|focus-visible|active|visited|placeholder|selection|first-line|first-letter)\b/gi, '').trim();
        if (!sel || sel.startsWith('@') || /^\d+%$|^from$|^to$/i.test(sel) || sel === '*' || /^(?:html|body|:root)$/i.test(sel)) continue;
        if (!out.includes(sel)) out.push(sel);
      }
    }
    return out;
  }

  function auditRouteSelectors(routeStr = getCurrentRoute()) {
    const matched = [];
    const zeroMatch = [];
    const seen = new Set();
    const checkSelector = (sel) => {
      if (!sel || seen.has(sel)) return;
      seen.add(sel);
      try {
        const count = typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
          ? document.querySelectorAll(sel).length
          : 0;
        recordSelectorMatch(sel, count);
        if (count > 0) matched.push(sel);
        else zeroMatch.push(sel);
      } catch {}
    };
    for (const [id, styleEl] of state.styleRules.entries()) {
      const rec = state.rules.get(id);
      if (rec && !rec.active) continue;
      for (const sel of extractCssSelectors(styleEl?.textContent || '')) checkSelector(sel);
    }
    for (const [sel] of Object.entries(state.diagnostics.selectorMatches || {})) {
      checkSelector(sel);
    }
    const report = { route: routeStr, matched, zeroMatch, checkedAt: Date.now() };
    state.diagnostics.routeSelectorHealth[routeStr] = report;
    return report;
  }

  let routeAuditTimer = null;
  function scheduleRouteSelectorAudit(routeStr) {
    if (routeAuditTimer) clearTimeout(routeAuditTimer);
    if (typeof setTimeout !== 'function') return;
    routeAuditTimer = setTimeout(() => {
      routeAuditTimer = null;
      try { auditRouteSelectors(routeStr); } catch {}
    }, 150);
  }

  function syncRoutes() {
    const nextRoute = getCurrentRoute();
    const transitioned = nextRoute !== state.currentRoute;
    if (transitioned) {
      for (const rule of state.networkTransforms.values()) rule.decisions?.clear();
      state.currentRoute = nextRoute;
      state.diagnostics.routeTransitions++;
    }
    for (const rule of state.rules.values()) {
      const shouldBeActive = matchesRoute(rule.routePattern, nextRoute);
      if (shouldBeActive && !rule.active) {
        rule.active = true;
        if (typeof rule.onActivate === 'function') {
          try { rule.onActivate(); } catch (err) {
            state.diagnostics.errors.push(`route_activate_${rule.id}: ${String(err?.message || err).slice(0, 120)}`);
          }
        }
      } else if (!shouldBeActive && rule.active) {
        rule.active = false;
        if (typeof rule.onDeactivate === 'function') {
          try { rule.onDeactivate(); } catch (err) {
            state.diagnostics.errors.push(`route_deactivate_${rule.id}: ${String(err?.message || err).slice(0, 120)}`);
          }
        }
      }
    }
    if (transitioned && state.styleRules.size > 0) scheduleRouteSelectorAudit(nextRoute);
  }

  // Wrap History API + popstate/hashchange for SPA route-guard scoping
  if (global.history) {
    const origPush = typeof global.history.pushState === 'function' ? global.history.pushState.bind(global.history) : null;
    const origReplace = typeof global.history.replaceState === 'function' ? global.history.replaceState.bind(global.history) : null;
    if (origPush) {
      global.history.pushState = function sliverbackPushState() {
        const res = origPush.apply(global.history, arguments);
        syncRoutes();
        return res;
      };
    }
    if (origReplace) {
      global.history.replaceState = function sliverbackReplaceState() {
        const res = origReplace.apply(global.history, arguments);
        syncRoutes();
        return res;
      };
    }
  }
  if (typeof global.addEventListener === 'function') {
    global.addEventListener('popstate', () => syncRoutes());
    global.addEventListener('hashchange', () => syncRoutes());
  }

  function setNetworkTransform(id, opts = {}) {
    const rid = String(id);
    const urlPattern = opts.urlPattern || opts.url_pattern || '';
    const itemsPath = opts.itemsPath || opts.items_path || '';
    const subagentSpec = opts.subagentSpec || opts.subagent_spec || null;
    const transformCode = opts.transformCode || opts.transform_code || '';
    const graphqlOperation = opts.graphqlOperation || opts.graphql_operation || '';
    const routePattern = opts.routePattern || opts.route_pattern || opts.urlMatch || opts.url_match || '';

    let transformFn = null;
    if (transformCode && String(transformCode).trim()) {
      const compiled = compileSafeRuntimeFunction(transformCode, ['data', 'url', 'meta'], {
        context: `plane1_transform_${rid}`,
      });
      if (!compiled.ok) return { ok: false, blocked: true, id: rid, error: compiled.error };
      transformFn = compiled.fn;
    }
    removeRule(rid);
    const ntObj = {
      id: rid,
      urlPattern: urlPattern instanceof RegExp ? urlPattern : String(urlPattern || ''),
      itemsPath,
      subagentSpec,
      transformFn,
      graphqlOperation: graphqlOperation instanceof RegExp ? graphqlOperation : String(graphqlOperation || ''),
      routePattern,
      paused: !matchesRoute(routePattern),
    };
    if (subagentSpec) ntObj.decisions = createNetworkDecisions(ntObj);
    installNetworkHooks();
    state.networkTransforms.set(rid, ntObj);
    registerRuleRecord(rid, {
      kind: 'network_transform',
      routePattern,
      onActivate: () => { ntObj.paused = false; },
      onDeactivate: () => { ntObj.paused = true; },
      dispose: () => { ntObj.decisions?.clear(); state.networkTransforms.delete(rid); },
    });
    return { ok: true, id: rid };
  }

  // === PLANE 2: Source & State Hooks ===
  function on(eventName, fn) {
    if (!state.sourceListeners.has(eventName)) state.sourceListeners.set(eventName, new Set());
    state.sourceListeners.get(eventName).add(fn);
    return () => state.sourceListeners.get(eventName)?.delete(fn);
  }

  function tap(symbolName, payload) {
    state.diagnostics.sourceTaps++;
    let current = payload;
    const ls = state.sourceListeners.get(symbolName);
    if (ls) {
      for (const fn of ls) {
        try {
          const r = fn(current);
          if (r !== undefined) current = r;
        } catch (err) {
          state.diagnostics.errors.push(`plane2_tap_${symbolName}: ${String(err?.message || err).slice(0, 120)}`);
        }
      }
    }
    return current;
  }

  // === PLANE 4A: Isolated Shadow-DOM Portal Injection ===
  function mountPortal(anchorEl, portalId, { html = '', css = '', position = 'afterend' } = {}) {
    if (!anchorEl || !anchorEl.parentNode) return null;
    const pid = String(portalId);
    let host = state.portals.get(pid);
    if (!host || !host.isConnected) {
      host = document.createElement('sliverback-portal');
      host.setAttribute('data-sliverback-portal', pid);
      host.style.display = 'block';
      host.style.margin = '6px 0';
      const shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
      host.__sbShadow = shadow;
      if (position === 'beforeend' || position === 'afterbegin') {
        anchorEl.insertAdjacentElement(position, host);
      } else {
        anchorEl.insertAdjacentElement(position, host);
      }
      state.portals.set(pid, host);
      state.diagnostics.portalsMounted++;
    }
    const root = host.__sbShadow || host;
    const baseCss = `
      .sb-card { font: 12px/1.45 system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0;
        border: 1px solid #38bdf8; border-left: 4px solid #38bdf8; border-radius: 6px; padding: 8px 10px; }
      .sb-badge { display: inline-block; font-size: 10px; font-weight: 700; text-transform: uppercase;
        background: #0369a1; color: #e0f2fe; padding: 1px 6px; border-radius: 999px; margin-right: 6px; }
      .sb-meta { color: #94a3b8; font-size: 11px; margin-top: 3px; }
    `;
    const fullCss = `${baseCss}\n${css || ''}`;
    root.innerHTML = `<style>${fullCss}</style>${html}`;
    // Strict-CSP (`style-src 'self'`) resilience: mirror portal styles into adoptedStyleSheets when supported
    try {
      if (root && Array.isArray(root.adoptedStyleSheets) && typeof CSSStyleSheet === 'function') {
        const sheet = host.__sbAdoptedSheet || new CSSStyleSheet();
        sheet.replaceSync(fullCss);
        host.__sbAdoptedSheet = sheet;
        if (!root.adoptedStyleSheets.includes(sheet)) {
          root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
        }
      }
    } catch {}
    return host;
  }

  function applyStyleRule(id, cssText, opts = {}) {
    const rid = String(id);
    removeRule(rid);
    const routePattern = opts.routePattern || opts.route_pattern || opts.urlMatch || opts.url_match || '';
    const shadowEls = new Map();
    const lightEl = document.createElement('style');
    lightEl.setAttribute('data-sliverback-style', rid);
    const styleObj = {
      id: rid,
      cssText: String(cssText || ''),
      lightEl,
      shadowEls,
      adoptedSheet: null,
      routePattern,
      active: matchesRoute(routePattern),
      extraDispose: null,
    };
    state.styleRules.set(rid, styleObj);

    const mount = () => {
      styleObj.active = true;
      lightEl.textContent = styleObj.cssText;
      const targetParent = document.head || document.documentElement;
      if (targetParent && !lightEl.isConnected) targetParent.appendChild(lightEl);
      // Strict-CSP (`style-src 'self'`) resilience via document.adoptedStyleSheets
      try {
        if (Array.isArray(document.adoptedStyleSheets) && typeof CSSStyleSheet === 'function') {
          if (!styleObj.adoptedSheet) styleObj.adoptedSheet = new CSSStyleSheet();
          styleObj.adoptedSheet.replaceSync(styleObj.cssText);
          if (!document.adoptedStyleSheets.includes(styleObj.adoptedSheet)) {
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, styleObj.adoptedSheet];
          }
        }
      } catch {}
      pruneShadowHosts();
      for (const host of shadowHosts) {
        if (!host || !host.isConnected) continue;
        const sr = shadowRegistry.get(host) || host.shadowRoot;
        if (sr) syncShadowStylesForRoot(sr);
      }
    };
    const unmount = () => {
      styleObj.active = false;
      try { if (lightEl.isConnected) lightEl.remove(); } catch {}
      try {
        if (styleObj.adoptedSheet && Array.isArray(document.adoptedStyleSheets)) {
          document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== styleObj.adoptedSheet);
        }
      } catch {}
      for (const sEl of shadowEls.values()) {
        try { if (sEl && sEl.isConnected) sEl.remove(); } catch {}
      }
      shadowEls.clear();
    };

    if (styleObj.active) mount();
    else unmount();

    registerRuleRecord(rid, {
      kind: 'style_rule',
      routePattern,
      onActivate: () => {
        mount();
        if (typeof styleObj.onActivateExtra === 'function') styleObj.onActivateExtra();
      },
      onDeactivate: () => {
        unmount();
        if (typeof styleObj.onDeactivateExtra === 'function') styleObj.onDeactivateExtra();
      },
      dispose: () => {
        unmount();
        if (typeof styleObj.extraDispose === 'function') styleObj.extraDispose();
        state.styleRules.delete(rid);
      },
    });
    return { ok: true, id: rid };
  }

  // === PLANE 3: Viewport-Aware Async Analyzer ===
  const watchedDomChanges = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['id', 'class', 'data-id', 'data-href', 'href'],
  };

  function elementIdentity(el) {
    return JSON.stringify([el.id, el.className, el.getAttribute('data-id'), el.getAttribute('data-href'),
      el.querySelector('a')?.getAttribute('href'), el.textContent]);
  }

  function registerViewportWatcher(id, opts = {}) {
    const wid = String(id);
    const {
      selector,
      subagentSpec,
      extractCode = '',
      matchCode = '',
      renderTemplate = '',
      position = 'beforeend',
      batchDelayMs = 40,
      followLink = false,
    } = opts;
    const routePattern = opts.routePattern || opts.route_pattern || opts.urlMatch || opts.url_match || '';

    let matchFn = null;
    if (matchCode) {
      const compiledMatch = compileSafeRuntimeFunction(matchCode, ['el', 'text'], {
        context: `plane3_match_${wid}`,
      });
      if (!compiledMatch.ok) return { ok: false, blocked: true, id: wid, error: compiledMatch.error };
      matchFn = compiledMatch.fn;
    }

    let seen = new WeakMap();
    let generation = 0;
    let flushing = false;
    const rendered = new Map();
    const hiddenEls = new Set();
    const pending = [];
    let flushTimer = null;
    let active = matchesRoute(routePattern);

    let extractFn;
    if (extractCode) {
      const compiledExtract = compileSafeRuntimeFunction(extractCode, ['el'], {
        context: `plane3_extract_${wid}`,
      });
      if (!compiledExtract.ok) return { ok: false, blocked: true, id: wid, error: compiledExtract.error };
      extractFn = compiledExtract.fn;
    } else {
      extractFn = (el) => ({
        id: el.getAttribute('data-id') || el.id || simpleHash((el.textContent || '').slice(0, 120)),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400),
        href: (el.querySelector && el.querySelector('a')?.getAttribute('href')) || el.getAttribute('data-href') || '',
      });
    }

    let renderFn;
    if (renderTemplate) {
      const compiledRender = compileSafeRuntimeFunction(renderTemplate, ['item', 'result'], {
        context: `plane3_render_${wid}`,
      });
      if (!compiledRender.ok) return { ok: false, blocked: true, id: wid, error: compiledRender.error };
      renderFn = compiledRender.fn;
    } else {
      renderFn = (item, res) => {
        const badge = res.verdict || res.badge || (typeof res.score === 'number' ? `Score ${(res.score * 10).toFixed(1)}/10` : 'Sliverback');
        const sum = String(res.summary || res.reason || 'Analyzed').replace(/</g, '&lt;');
        const flags = Array.isArray(res.red_flags) && res.red_flags.length
          ? `<div class="sb-meta">Flags: ${res.red_flags.join(' · ').replace(/</g, '&lt;')}</div>`
          : '';
        return `<div class="sb-card"><span class="sb-badge">${String(badge).replace(/</g, '&lt;')}</span><span>${sum}</span>${flags}</div>`;
      };
    }

    removeRule(wid);
    async function flushBatch() {
      flushTimer = null;
      if (flushing) return;
      if (!active || !pending.length) {
        pending.length = 0;
        return;
      }
      const batch = pending.splice(0, 12);
      const currentGeneration = generation;
      const isCurrent = (item) => currentGeneration === generation && item.el.isConnected &&
        seen.get(item.el) === item.identity && elementIdentity(item.el) === item.identity;
      flushing = true;
      try {
        for (const b of batch) {
          if (!active) return;
          if (isCurrent(b) && subagentSpec && subagentSpec.task !== 'filter') {
            rendered.set(b.el, `${wid}:${b.item.id}`);
            mountPortal(b.el, `${wid}:${b.item.id}`, {
              html: `<div class="sb-card"><span class="sb-badge">Sliverback</span><span>Analyzing live...</span></div>`,
              position,
            });
          }
        }
        if (followLink || (subagentSpec && subagentSpec.follow_link)) {
          await Promise.all(batch.map(async (b) => {
            if (b.item.href && !b.item.linked_context) {
              const ctxTxt = await fetchLinkedContext(b.item.href);
              if (ctxTxt) b.item.linked_context = ctxTxt;
            }
          }));
        }
        if (!active) return;
        const items = batch.map((b) => b.item);
        const out = await dispatchSubagent(subagentSpec || { task: 'analyze_summarize' }, items);
        if (!active) return;
        if (!out.ok) removePortalsByPrefix(wid, batch.map(({ item }) => `${wid}:${item.id}`));
        for (const [index, b] of batch.entries()) {
          const res = out.results[index];
          if (res && res.error) state.diagnostics.errors.push(`plane3_${wid}_${b.item.id}: ${res.error} (${res.chars} chars, limit ${res.limit_chars})`);
          if (!res || !isCurrent(b)) continue;
          if (subagentSpec && subagentSpec.task === 'filter' && res.keep === false) {
            if (!b.el.hasAttribute('data-sliverback-orig-display')) {
              b.el.setAttribute('data-sliverback-orig-display', b.el.style.display || '');
            }
            b.el.setAttribute('data-sliverback-hidden', '1');
            b.el.style.display = 'none';
            hiddenEls.add(b.el);
          } else if (subagentSpec?.task !== 'filter') {
            rendered.set(b.el, `${wid}:${b.item.id}`);
            mountPortal(b.el, `${wid}:${b.item.id}`, { html: renderFn(b.item, res), position });
          }
        }
      } finally {
        flushing = false;
        if (pending.length && active && !flushTimer) flushTimer = setTimeout(flushBatch, batchDelayMs);
      }
    }

    function enqueueEl(el) {
      if (!active || !el) return;
      const identity = elementIdentity(el);
      if (seen.get(el) === identity) return;
      seen.set(el, identity);
      try {
        const item = extractFn(el);
        pending.push({ el, item, identity });
        if (!flushTimer) flushTimer = setTimeout(flushBatch, batchDelayMs);
      } catch (err) {
        state.diagnostics.errors.push(`plane3_extract_${wid}: ${String(err?.message || err).slice(0, 120)}`);
      }
    }

    const io = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
          if (!active) return;
          for (const ent of entries) {
            if (ent.isIntersecting) {
              io.unobserve(ent.target);
              enqueueEl(ent.target);
            }
          }
        }, { rootMargin: '120px' })
      : null;

    function scan() {
      if (!active) return;
      for (const el of hiddenEls) if (!el.isConnected) restoreHidden(el);
      for (const [el, portalId] of rendered) {
        if (el.isConnected) continue;
        removePortalsByPrefix(wid, [portalId]);
        rendered.delete(el);
      }
      const nodes = querySelectorAllDeep(selector);
      recordSelectorMatch(selector, nodes.length);
      for (const el of nodes) {
        const identity = elementIdentity(el);
        if (seen.get(el) === identity) continue;
        if (seen.has(el)) {
          restoreHidden(el);
          const portalId = rendered.get(el);
          if (portalId) removePortalsByPrefix(wid, [portalId]);
          rendered.delete(el);
        }
        if (matchFn) {
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
          let hit = false;
          try { hit = Boolean(matchFn(el, txt)); } catch {}
          if (!hit) {
            seen.set(el, identity);
            continue;
          }
        }
        if (io) io.observe(el);
        else enqueueEl(el);
      }
    }

    function restoreHidden(el) {
      if (!hiddenEls.delete(el)) return;
      el.style.display = el.getAttribute('data-sliverback-orig-display') || '';
      el.removeAttribute('data-sliverback-orig-display');
      el.removeAttribute('data-sliverback-hidden');
    }

    const cleanupRendered = () => {
      generation++;
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      pending.length = 0;
      removePortalsByPrefix(wid);
      rendered.clear();
      for (const el of hiddenEls) restoreHidden(el);
    };

    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => scan()) : null;
    if (mo && document.body) mo.observe(document.body, watchedDomChanges);
    addMutationListener(scan);

    const onDomReady = () => {
      if (mo && document.body) mo.observe(document.body, watchedDomChanges);
      scan();
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onDomReady);
    } else if (active) {
      scan();
    }

    state.viewportWatchers.set(wid, {
      id: wid,
      selector,
      io,
      mo,
      scan: () => { if (active) scan(); },
      flushNow: async () => { if (active) await flushBatch(); },
    });

    registerRuleRecord(wid, {
      kind: 'viewport_watcher',
      routePattern,
      onActivate: () => {
        active = true;
        seen = new WeakMap();
        scan();
      },
      onDeactivate: () => {
        active = false;
        cleanupRendered();
      },
      dispose: () => {
        active = false;
        cleanupRendered();
        removeMutationListener(scan);
        if (io) try { io.disconnect(); } catch {}
        if (mo) try { mo.disconnect(); } catch {}
        document.removeEventListener('DOMContentLoaded', onDomReady);
        state.viewportWatchers.delete(wid);
      },
    });
    return { ok: true, id: wid };
  }

  // === PLANE 4B: Policy-Gated Automated DOM / Form Actions + React 19 Native Setters ===
  function setNativeValue(el, val) {
    if (!el) return;
    const strVal = String(val ?? '');
    const tag = String(el.tagName || '').toUpperCase();
    const proto = tag === 'TEXTAREA'
      ? (global.HTMLTextAreaElement && global.HTMLTextAreaElement.prototype)
      : tag === 'SELECT'
        ? (global.HTMLSelectElement && global.HTMLSelectElement.prototype)
        : (global.HTMLInputElement && global.HTMLInputElement.prototype);
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, strVal);
    } else {
      el.value = strVal;
    }
    try {
      const inputEv = typeof global.InputEvent === 'function'
        ? new global.InputEvent('input', { bubbles: true, cancelable: true, data: strVal, inputType: 'insertText' })
        : new Event('input', { bubbles: true });
      el.dispatchEvent(inputEv);
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function setNativeChecked(el, checked) {
    if (!el) return;
    const boolVal = Boolean(checked);
    const proto = global.HTMLInputElement && global.HTMLInputElement.prototype;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'checked') : null;
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, boolVal);
    } else {
      el.checked = boolVal;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  const MUTATIVE_ACTIONS = new Set(['submit', 'click_mutative', 'post_form', 'delete', 'purchase']);

  async function executeAction(action) {
    const kind = String(action?.type || action?.action || '').toLowerCase();
    const isMutative = Boolean(action?.mutative) || MUTATIVE_ACTIONS.has(kind);
    if (isMutative && state.policyMode === 'readonly') {
      state.diagnostics.actionsBlockedByPolicy.push({ kind, selector: action?.selector || '', reason: 'readonly_policy' });
      return { ok: false, blocked: true, reason: 'blocked_by_readonly_policy' };
    }
    if (kind === 'answer' || kind === 'done') {
      const text = String(action?.text ?? action?.value ?? '').trim();
      state.diagnostics.actionsExecuted.push({ kind, selector: '', value: text });
      return { ok: true, kind, text };
    }
    if (kind === 'navigate' || kind === 'goto') {
      const rawUrl = String(action?.url || action?.value || '').trim();
      let parsedUrl = null;
      try { parsedUrl = new URL(rawUrl, global.location?.href || undefined); } catch {}
      if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
        return { ok: false, blocked: true, reason: 'invalid_navigation_protocol' };
      }
      if (state.policyMode === 'readonly' && global.location?.origin && parsedUrl.origin !== global.location.origin) {
        state.diagnostics.actionsBlockedByPolicy.push({ kind, selector: parsedUrl.href, reason: 'readonly_cross_origin_nav' });
        return { ok: false, blocked: true, reason: 'blocked_by_readonly_policy' };
      }
      state.diagnostics.actionsExecuted.push({ kind: 'navigate', selector: '', value: parsedUrl.href });
      try { global.location.assign(parsedUrl.href); } catch {}
      return { ok: true, kind: 'navigate', url: parsedUrl.href, navigated: true };
    }
    if (kind === 'back' || kind === 'forward') {
      state.diagnostics.actionsExecuted.push({ kind, selector: '', value: '' });
      try {
        if (kind === 'back') global.history.back();
        else global.history.forward();
      } catch {}
      return { ok: true, kind, navigated: true };
    }
    if (kind === 'wait_for' || kind === 'wait') {
      const waitSel = String(action?.selector || '');
      const timeoutMs = Math.max(50, Math.min(10000, Number(action?.timeout_ms ?? action?.value ?? 1500) || 1500));
      const deadline = Date.now() + timeoutMs;
      if (!waitSel) {
        await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 2000)));
        state.diagnostics.actionsExecuted.push({ kind: 'wait_for', selector: '', value: timeoutMs });
        return { ok: true, kind: 'wait_for', selector: '' };
      }
      while (Date.now() <= deadline) {
        const found = document.querySelector(waitSel) || querySelectorDeep(waitSel);
        if (found) {
          recordSelectorMatch(waitSel, 1);
          state.diagnostics.actionsExecuted.push({ kind: 'wait_for', selector: waitSel, value: timeoutMs });
          return { ok: true, kind: 'wait_for', selector: waitSel };
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      recordSelectorMatch(waitSel, 0);
      return { ok: false, kind: 'wait_for', selector: waitSel, error: `wait_timeout: ${waitSel}` };
    }
    const sel = String(action?.selector || '');
    let el = null;
    if (sel) {
      el = document.querySelector(sel) || querySelectorDeep(sel);
      recordSelectorMatch(sel, el ? 1 : 0);
    } else if (
      (kind === 'click' || kind === 'click_mutative' || kind === 'hover') &&
      typeof action?.x === 'number' && typeof action?.y === 'number' &&
      Number.isFinite(action.x) && Number.isFinite(action.y) &&
      action.x >= 0 && action.x <= 1 && action.y >= 0 && action.y <= 1 &&
      typeof document.elementFromPoint === 'function'
    ) {
      const px = Math.round(action.x * (global.innerWidth || 1280));
      const py = Math.round(action.y * (global.innerHeight || 800));
      el = document.elementFromPoint(px, py);
    }
    if (sel && !el) {
      return { ok: false, error: `element_not_found: ${sel}` };
    }
    if (kind === 'type' || kind === 'fill') {
      if (!el) return { ok: false, error: 'missing_target_element' };
      if (typeof el.focus === 'function') el.focus();
      setNativeValue(el, action.value ?? action.text ?? '');
    } else if (kind === 'select') {
      if (!el) return { ok: false, error: 'missing_target_element' };
      setNativeValue(el, action.value ?? '');
    } else if (kind === 'check') {
      if (!el) return { ok: false, error: 'missing_target_element' };
      setNativeChecked(el, true);
    } else if (kind === 'uncheck') {
      if (!el) return { ok: false, error: 'missing_target_element' };
      setNativeChecked(el, false);
    } else if (kind === 'click' || kind === 'click_mutative') {
      if (!el) return { ok: false, error: 'missing_target_element' };
      el.click();
    } else if (kind === 'hover') {
      if (!el) return { ok: false, error: 'missing_target_element' };
      for (const evName of ['pointerover', 'mouseover', 'mouseenter']) {
        try { el.dispatchEvent(new MouseEvent(evName, { bubbles: evName !== 'mouseenter', cancelable: true })); } catch {}
      }
    } else if (kind === 'press') {
      const keyName = String(action?.key || action?.value || 'Enter');
      const keyTarget = el || document.activeElement || document.body;
      if (keyTarget) {
        for (const evName of ['keydown', 'keyup']) {
          try { keyTarget.dispatchEvent(new KeyboardEvent(evName, { key: keyName, bubbles: true, cancelable: true })); } catch {}
        }
      }
    } else if (kind === 'submit') {
      if (el && typeof el.requestSubmit === 'function') el.requestSubmit();
      else if (el && typeof el.submit === 'function') el.submit();
      else if (el) el.click();
      else return { ok: false, error: 'missing_target_element' };
    } else if (kind === 'hide' || kind === 'remove_element') {
      if (!el) return { ok: false, error: 'missing_target_element' };
      el.setAttribute('data-sliverback-hidden', '1');
      el.style.display = 'none';
    } else if (kind === 'scroll') {
      const scrollDelta = Number(action.delta ?? action.dy ?? 600);
      if (el && typeof el.scrollBy === 'function') el.scrollBy(0, scrollDelta);
      else global.scrollBy(0, scrollDelta);
    }
    state.diagnostics.actionsExecuted.push({ kind, selector: sel, value: action?.value ?? action?.key ?? action?.delta });
    return { ok: true, kind, selector: sel };
  }

  // === POPUP ALERTS, INTERVENTION MODALS, ACTION GUARDS, ALERT WATCHERS & LIVE MUTATORS ===
  function showAlertToast(id, { title = 'Sliverback Alert', message = '', severity = 'warning' } = {}) {
    const aid = String(id || `alert_${Date.now()}`);
    let el = document.querySelector(`sliverback-alert[data-alert-id="${aid}"]`);
    if (!el) {
      el = document.createElement('sliverback-alert');
      el.setAttribute('data-alert-id', aid);
      el.setAttribute('data-severity', severity);
      el.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;max-width:360px;';
      const sh = el.attachShadow ? el.attachShadow({ mode: 'open' }) : el;
      el.__sbShadow = sh;
      (document.body || document.documentElement).appendChild(el);
    }
    const bg = severity === 'critical' ? '#7f1d1d' : severity === 'info' ? '#0c4a6e' : '#78350f';
    const bdr = severity === 'critical' ? '#ef4444' : severity === 'info' ? '#38bdf8' : '#f59e0b';
    (el.__sbShadow || el).innerHTML = `<style>.t{font:13px/1.4 system-ui;background:${bg};color:#fff;border:2px solid ${bdr};border-radius:10px;padding:12px 14px;box-shadow:0 8px 24px rgba(0,0,0,.45)}.h{font-weight:700;margin-bottom:4px}</style><div class="t"><div class="h">${String(title).replace(/</g, '&lt;')}</div><div>${String(message).replace(/</g, '&lt;')}</div></div>`;
    const box = (el.__sbShadow || el).querySelector('.t');
    box?.setAttribute('role', severity === 'critical' ? 'alert' : 'status');
    box?.setAttribute('aria-atomic', 'true');
    state.diagnostics.alertsFired.push({ id: aid, title, message, severity });
    return el;
  }

  function showInterventionModal(id, { title = 'Hold On!', message = 'Action blocked by your personal guardrail.' } = {}) {
    const mid = String(id || `modal_${Date.now()}`);
    const existing = [...document.querySelectorAll('sliverback-modal')].find((item) => item.dataset.modalId === mid);
    if (existing) return existing;
    const host = document.createElement('sliverback-modal');
    host.dataset.modalId = mid;
    const root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    const style = document.createElement('style');
    style.textContent = 'dialog{width:min(420px,calc(100vw - 48px));box-sizing:border-box;background:#1e293b;color:#f8fafc;border:2px solid #f43f5e;border-radius:12px;padding:18px;font:14px/1.5 system-ui}dialog::backdrop{background:rgba(15,23,42,.75)}h3{margin:0;color:#fda4af}button{background:#38bdf8;color:#0f172a;border:0;border-radius:6px;padding:8px 14px;font-weight:700;cursor:pointer}';
    const dialog = document.createElement('dialog');
    dialog.setAttribute('aria-labelledby', 'sliverback-dialog-title');
    dialog.setAttribute('aria-describedby', 'sliverback-dialog-description');
    const heading = document.createElement('h3');
    heading.id = 'sliverback-dialog-title';
    heading.textContent = title;
    const description = document.createElement('p');
    description.id = 'sliverback-dialog-description';
    description.textContent = message;
    const button = document.createElement('button');
    button.type = 'button';
    button.autofocus = true;
    button.textContent = 'Dismiss';
    dialog.append(heading, description, button);
    root.append(style, dialog);
    const previousFocus = document.activeElement;
    dialog.addEventListener('close', () => {
      host.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
    }, { once: true });
    button.addEventListener('click', () => dialog.close());
    (document.body || document.documentElement).appendChild(host);
    dialog.showModal();
    return host;
  }

  function registerActionGuard(id, opts = {}) {
    const gid = String(id);
    const {
      selector = 'form, button',
      events = ['submit', 'click'],
      conditionCode = 'return true;',
      title = 'Guardrail Triggered',
      message = 'Action blocked.',
    } = opts;
    const routePattern = opts.routePattern || opts.route_pattern || opts.urlMatch || opts.url_match || '';
    const compiledCond = compileSafeRuntimeFunction(conditionCode, ['ev', 'el'], {
      context: `action_guard_${gid}`,
    });
    if (!compiledCond.ok) return { ok: false, blocked: true, id: gid, error: compiledCond.error };
    const condFn = compiledCond.fn;
    removeRule(gid);
    let active = matchesRoute(routePattern);

    const handler = (ev) => {
      if (!active || !matchesRoute(routePattern)) return;
      let target = null;
      if (typeof ev.composedPath === 'function') {
        const path = ev.composedPath();
        for (const node of path) {
          if (node && node.nodeType === 1 && typeof node.matches === 'function') {
            try {
              if (node.matches(selector)) { target = node; break; }
            } catch {}
          }
        }
      }
      if (!target && ev.target && ev.target.closest) {
        try { target = ev.target.closest(selector); } catch {}
      }
      if (!target) return;
      recordSelectorMatch(selector, 1);
      let shouldBlock = false;
      try { shouldBlock = Boolean(condFn(ev, target)); } catch (err) {
        state.diagnostics.errors.push(`guard_${gid}: ${String(err?.message || err).slice(0, 120)}`);
      }
      if (shouldBlock) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        state.diagnostics.guardBlocks.push({ id: gid, selector, event: ev.type, message });
        showInterventionModal(gid, { title, message });
      }
    };
    for (const evName of events) {
      document.addEventListener(evName, handler, true);
    }
    registerRuleRecord(gid, {
      kind: 'action_guard',
      routePattern,
      onActivate: () => { active = true; },
      onDeactivate: () => { active = false; },
      dispose: () => {
        active = false;
        for (const evName of events) {
          document.removeEventListener(evName, handler, true);
        }
      },
    });
    return { ok: true, id: gid };
  }

  function registerAlertWatcher(id, opts = {}) {
    const wid = String(id);
    const {
      selector = '',
      conditionCode = '',
      title = 'Dashboard Alert',
      message = 'Condition triggered',
      severity = 'critical',
    } = opts;
    const routePattern = opts.routePattern || opts.route_pattern || opts.urlMatch || opts.url_match || '';
    let condFn = null;
    if (conditionCode) {
      const compiledAlertCond = compileSafeRuntimeFunction(conditionCode, ['el', 'text'], {
        context: `alert_watcher_${wid}`,
      });
      if (!compiledAlertCond.ok) return { ok: false, blocked: true, id: wid, error: compiledAlertCond.error };
      condFn = compiledAlertCond.fn;
    }
    const keyAttribute = opts.key_attribute || '';
    const rearm = opts.rearm_on_clear === true;
    const attributes = Array.isArray(opts.watch_attributes)
      ? opts.watch_attributes.filter((name) => typeof name === 'string' && name) : [];
    if (keyAttribute && !attributes.includes(keyAttribute)) attributes.push(keyAttribute);
    const fired = new Set();
    removeRule(wid);
    let active = matchesRoute(routePattern);
    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => check()) : null;
    const observedRoots = new WeakSet();
    const changes = { childList: true, subtree: true, characterData: true,
      ...(attributes.length ? { attributes: true, attributeFilter: attributes } : {}) };
    const observe = (root) => {
      if (!mo || !root || observedRoots.has(root)) return;
      mo.observe(root, changes);
      observedRoots.add(root);
    };

    const check = () => {
      if (!active) return;
      const nodes = selector ? querySelectorAllDeep(selector) : (document.body ? [document.body] : []);
      if (attributes.length) {
        for (const host of shadowHosts) observe(shadowRegistry.get(host));
      }
      if (selector) recordSelectorMatch(selector, nodes.length);
      const clear = new Set();
      const hits = new Set();
      for (const el of nodes) {
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        const key = keyAttribute ? el.getAttribute(keyAttribute) : txt.slice(0, 80);
        if (key == null || (!rearm && fired.has(key))) continue;
        let hit;
        try { hit = condFn ? Boolean(condFn(el, txt)) : /degraded|down|outage|critical|incident/i.test(txt); }
        catch { continue; }
        if (hit) {
          hits.add(key);
          if (!fired.has(key)) {
            fired.add(key);
            showAlertToast(wid, { title, message: `${message}: ${txt.slice(0, 140)}`, severity });
          }
        } else if (rearm) clear.add(key);
      }
      // A filtered-out or virtualized record is unobserved. Only a visible clear rearms it.
      for (const key of clear) if (!hits.has(key)) fired.delete(key);
    };
    observe(document);
    addMutationListener(check);
    if (active) check();

    const watcherKey = `alert_${wid}`;
    state.viewportWatchers.set(watcherKey, {
      id: watcherKey,
      scan: () => { if (active) check(); },
      flushNow: async () => { if (active) check(); },
    });

    registerRuleRecord(wid, {
      kind: 'alert_watcher',
      routePattern,
      onActivate: () => {
        active = true;
        fired.clear();
        check();
      },
      onDeactivate: () => {
        active = false;
        for (const a of document.querySelectorAll(`sliverback-alert[data-alert-id="${wid}"]`)) {
          try { a.remove(); } catch {}
        }
      },
      dispose: () => {
        active = false;
        removeMutationListener(check);
        if (mo) try { mo.disconnect(); } catch {}
        for (const a of document.querySelectorAll(`sliverback-alert[data-alert-id="${wid}"]`)) {
          try { a.remove(); } catch {}
        }
        state.viewportWatchers.delete(watcherKey);
      },
    });
    return { ok: true, id: wid };
  }

  const inlineRuleStyles = new WeakMap();

  function applyInlineRuleStyles(el, ruleId, declarations) {
    if (!inlineRuleStyles.has(el)) inlineRuleStyles.set(el, new Map());
    const properties = inlineRuleStyles.get(el);
    for (const property of declarations) {
      const current = [el.style.getPropertyValue(property), el.style.getPropertyPriority(property)];
      const entry = properties.get(property) || { original: current, rules: new Map() };
      if (entry.applied && current.some((value, i) => value !== entry.applied[i])) entry.original = current;
      entry.rules.set(ruleId, [declarations.getPropertyValue(property), declarations.getPropertyPriority(property)]);
      entry.applied = entry.rules.get(ruleId);
      el.style.setProperty(property, ...entry.applied);
      properties.set(property, entry);
    }
  }

  function removeInlineRuleStyles(el, ruleId) {
    const properties = inlineRuleStyles.get(el);
    if (!properties) return;
    for (const [property, entry] of properties) {
      if (!entry.rules.delete(ruleId)) continue;
      const current = [el.style.getPropertyValue(property), el.style.getPropertyPriority(property)];
      const updatedByPage = current.some((value, i) => value !== entry.applied[i]);
      if (updatedByPage) entry.original = current;
      entry.applied = [...entry.rules.values()].at(-1) || entry.original;
      if (!updatedByPage) el.style.setProperty(property, ...entry.applied);
      if (!entry.rules.size) properties.delete(property);
    }
    if (!properties.size) inlineRuleStyles.delete(el);
  }

  function registerLiveMutator(id, opts = {}) {
    const mid = String(id);
    const {
      selector,
      mode = 'style_by_predicate',
      matchCode = '',
      mutateCode = '',
      styleCss = '',
      subagentSpec = null,
      filterAction = 'hide',
      keepWhenMatched = false,
      collapseLabel = 'Hidden by Vitamin',
      position = 'beforeend',
    } = opts;
    const routePattern = opts.routePattern || opts.route_pattern || opts.urlMatch || opts.url_match || '';
    let seen = new WeakMap();
    let generation = 0;
    const translations = new Map();
    const decorations = new Map();
    const collapsedStates = new Map();
    const mutatedEls = new Set();
    let matchFn = null;
    if (matchCode) {
      const compiledMatch = compileSafeRuntimeFunction(matchCode, ['el', 'text'], {
        context: `live_mutator_match_${mid}`,
      });
      if (!compiledMatch.ok) return { ok: false, blocked: true, id: mid, error: compiledMatch.error };
      matchFn = compiledMatch.fn;
    }
    let mutateFn = null;
    if (mutateCode) {
      const compiledMutate = compileSafeRuntimeFunction(mutateCode, ['el', 'sliverback'], {
        context: `live_mutator_mutate_${mid}`,
      });
      if (!compiledMutate.ok) return { ok: false, blocked: true, id: mid, error: compiledMutate.error };
      mutateFn = compiledMutate.fn;
    }
    removeRule(mid);
    const declarations = document.createElement('span').style;
    const effectiveFilterCss = filterAction === 'dim'
      ? (styleCss || 'opacity: 0.25 !important; filter: grayscale(0.8) !important;')
      : (styleCss || 'display: none !important;');
    declarations.cssText = (mode === 'filter' || mode === 'hide_by_predicate') ? effectiveFilterCss : styleCss;
    const pending = [];
    let flushing = false;
    let active = matchesRoute(routePattern);

    const applyFilterEffect = (el, itemKey, reasonText = '') => {
      el.setAttribute(`data-sliverback-match-${mid}`, '1');
      if (filterAction === 'collapse') {
        const hideDecl = document.createElement('span').style;
        hideDecl.cssText = 'display: none !important;';
        applyInlineRuleStyles(el, mid, hideDecl);
        const portalId = `${mid}:collapse:${itemKey}`;
        decorations.set(el, portalId);
        const label = String(reasonText || collapseLabel || 'Hidden by Vitamin').replace(/</g, '&lt;');
        const mount = mountPortal(el, portalId, {
          html: `<div class="sb-card" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 10px;opacity:.78;font-size:12px;"><span>${label}</span><button type="button" data-sb-reveal="1" style="border:1px solid currentColor;background:transparent;color:inherit;border-radius:999px;padding:1px 8px;font:inherit;cursor:pointer;">Show</button></div>`,
          position: 'beforebegin',
        });
        const btn = mount?.shadow?.querySelector?.('[data-sb-reveal]');
        if (btn) {
          let revealed = false;
          btn.addEventListener('click', () => {
            revealed = !revealed;
            if (revealed) {
              removeInlineRuleStyles(el, mid);
              btn.textContent = 'Hide';
            } else {
              applyInlineRuleStyles(el, mid, hideDecl);
              btn.textContent = 'Show';
            }
          });
        }
        collapsedStates.set(el, portalId);
      } else if (declarations.length) {
        applyInlineRuleStyles(el, mid, declarations);
      }
      mutatedEls.add(el);
      state.diagnostics.liveMutations++;
    };

    const flushNow = async () => {
      if (flushing) return;
      if (!active || !pending.length) {
        pending.length = 0;
        return;
      }
      const batch = pending.splice(0, 16);
      const currentGeneration = generation;
      flushing = true;
      try {
        if (mode === 'translate' || mode === 'tag_and_note' || mode === 'filter') {
          const items = batch.map(({ el }, idx) => ({
            id: el.getAttribute('data-id') || el.id || `${mid}_${idx}`,
            text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 360),
          }));
          const out = await dispatchSubagent(subagentSpec || { task: mode === 'translate' ? 'translate' : mode === 'filter' ? 'filter' : 'inbox_triage' }, items);
          if (!active || currentGeneration !== generation) return;
          for (let i = 0; i < batch.length; i++) {
            const { el, identity } = batch[i];
            const res = out.results[i];
            if (!res || !el.isConnected || seen.get(el) !== identity || elementIdentity(el) !== identity) continue;
            if (mode === 'filter') {
              if (res.keep === false) {
                applyFilterEffect(el, items[i].id, res.verdict || res.summary || collapseLabel);
              }
            } else if (mode === 'translate' && (res.translated_text || res.summary)) {
              const translated = String(res.translated_text || res.summary);
              const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
                acceptNode: (node) => !node.data.trim() || node.parentElement?.closest('script, style')
                  ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
              });
              const textNode = walker.nextNode();
              if (textNode && !walker.nextNode()) {
                translations.set(el, { node: textNode, original: textNode.data, translated });
                textNode.data = translated;
                seen.set(el, elementIdentity(el));
              } else {
                const portalId = `${mid}:${items[i].id}`;
                decorations.set(el, portalId);
                mountPortal(el, portalId, { html: `<div class="sb-card">${translated.replace(/</g, '&lt;')}</div>`, position });
              }
              el.setAttribute('data-sliverback-translated', '1');
              mutatedEls.add(el);
              state.diagnostics.liveMutations++;
            } else if (mode === 'tag_and_note') {
              const tags = Array.isArray(res.tags) && res.tags.length ? res.tags : (res.verdict ? [res.verdict] : ['Tagged']);
              const note = String(res.note || res.summary || '');
              const tagHtml = tags.map((t) => `<span class="sb-badge">${String(t).replace(/</g, '&lt;')}</span>`).join('');
              const portalId = `${mid}:${items[i].id}`;
              decorations.set(el, portalId);
              mountPortal(el, portalId, {
                html: `<div class="sb-card">${tagHtml}<span>${note.replace(/</g, '&lt;')}</span></div>`,
                position,
              });
              mutatedEls.add(el);
              state.diagnostics.liveMutations++;
            }
          }
        }
      } finally {
        flushing = false;
        if (active && pending.length) setTimeout(flushNow, 0);
      }
    };

    const scan = () => {
      if (!active) return;
      for (const el of mutatedEls) if (!el.isConnected) restoreElement(el);
      const nodes = querySelectorAllDeep(selector);
      recordSelectorMatch(selector, nodes.length);
      for (const el of nodes) {
        const identity = elementIdentity(el);
        if (seen.get(el) === identity) continue;
        if (seen.has(el) && (mode === 'mutate' || mode === 'dom_mutate')) continue;
        if (mutatedEls.has(el)) restoreElement(el);
        seen.set(el, elementIdentity(el));
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (mode === 'style_by_predicate') {
          let hit = false;
          try { hit = matchFn ? Boolean(matchFn(el, txt)) : true; } catch {}
          if (hit) {
            el.setAttribute(`data-sliverback-match-${mid}`, '1');
            if (declarations.length) applyInlineRuleStyles(el, mid, declarations);
            mutatedEls.add(el);
            state.diagnostics.liveMutations++;
          }
        } else if (mode === 'filter' || mode === 'hide_by_predicate') {
          if (subagentSpec) {
            // Hybrid 2-stage filtering: if match_code is supplied, only matching candidates go to the subagent.
            let candidate = true;
            if (matchFn) {
              try { candidate = Boolean(matchFn(el, txt)); } catch { candidate = false; }
            }
            if (candidate) pending.push({ el, identity: seen.get(el) });
          } else {
            let matched = false;
            try { matched = matchFn ? Boolean(matchFn(el, txt)) : false; } catch {}
            const shouldFilter = keepWhenMatched ? !matched : matched;
            if (shouldFilter) {
              applyFilterEffect(el, el.getAttribute('data-id') || el.id || simpleHash(txt.slice(0, 120)));
            }
          }
        } else if (mode === 'dom_mutate' || mode === 'mutate') {
          if (mutateFn) {
            try {
              mutateFn(el, global.__sliverback);
              mutatedEls.add(el);
              state.diagnostics.liveMutations++;
            } catch (err) {
              state.diagnostics.errors.push(`mut_${mid}: ${String(err?.message || err).slice(0, 120)}`);
            }
          }
        } else {
          if (matchFn) {
            let hit = false;
            try { hit = Boolean(matchFn(el, txt)); } catch {}
            if (!hit) continue;
          }
          pending.push({ el, identity: seen.get(el) });
        }
      }
    };

    function restoreElement(el) {
      mutatedEls.delete(el);
      el.removeAttribute(`data-sliverback-match-${mid}`);
      removeInlineRuleStyles(el, mid);
      const translation = translations.get(el);
      if (translation) {
        if (translation.node.data === translation.translated) translation.node.data = translation.original;
        translations.delete(el);
      }
      const portalId = decorations.get(el);
      if (portalId) removePortalsByPrefix(mid, [portalId]);
      decorations.delete(el);
      collapsedStates.delete(el);
      if (mode === 'translate') el.removeAttribute('data-sliverback-translated');
    }

    const cleanupMutator = () => {
      generation++;
      pending.length = 0;
      removePortalsByPrefix(mid);
      for (const el of mutatedEls) restoreElement(el);
    };

    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => { scan(); flushNow(); }) : null;
    const observe = () => {
      if (mo && document.body) mo.observe(document.body, watchedDomChanges);
      scan();
      flushNow();
    };
    if (document.body) observe();
    else document.addEventListener('DOMContentLoaded', observe, { once: true });
    const onMut = () => { scan(); flushNow(); };
    addMutationListener(onMut);
    if (active) {
      scan();
      if (pending.length) setTimeout(flushNow, 25);
    }

    const mutKey = `mut_${mid}`;
    state.viewportWatchers.set(mutKey, {
      id: mutKey,
      scan: () => { if (active) scan(); },
      flushNow: async () => { if (active) await flushNow(); },
    });

    registerRuleRecord(mid, {
      kind: 'live_mutator',
      routePattern,
      onActivate: () => {
        active = true;
        seen = new WeakMap();
        scan();
        flushNow();
      },
      onDeactivate: () => {
        active = false;
        cleanupMutator();
      },
      dispose: () => {
        active = false;
        cleanupMutator();
        removeMutationListener(onMut);
        document.removeEventListener('DOMContentLoaded', observe);
        if (mo) try { mo.disconnect(); } catch {}
        state.viewportWatchers.delete(mutKey);
      },
    });
    return { ok: true, id: mid };
  }

  function installDomCssRule(cr, routePattern = '') {
    const rid = String(cr.id || `css_${state.styleRules.size}`);
    if (cr.css) {
      applyStyleRule(rid, cr.css, { routePattern });
    }
    if (cr.dom_code) {
      const compiledDom = compileSafeRuntimeFunction(cr.dom_code, ['sliverback'], {
        context: `plane4_dom_${rid}`,
      });
      if (!compiledDom.ok) return { ok: false, blocked: true, id: rid, error: compiledDom.error };
      const domFn = compiledDom.fn;
      const selfObserving = /\b(?:MutationObserver|setInterval)\b/.test(String(cr.dom_code || ''));
      let mo = null;
      let moTimer = null;
      let disposed = false;
      let inDomCode = false;
      let autoRuns = 0;
      let autoWindowStart = Date.now();
      let observerTripped = false;
      const runDomCode = (fromObserver = false) => {
        if (inDomCode || disposed || !matchesRoute(routePattern)) return;
        if (fromObserver) {
          if (observerTripped) return;
          const now = Date.now();
          if (now - autoWindowStart > 10000) {
            autoWindowStart = now;
            autoRuns = 0;
          }
          if (++autoRuns > 20) {
            observerTripped = true;
            if (mo) try { mo.disconnect(); } catch {}
            return;
          }
        }
        inDomCode = true;
        if (mo) try { mo.disconnect(); } catch {}
        const tStart = Date.now();
        try {
          assertSafeRuntimeCode(cr.dom_code, { policyMode: state.policyMode });
          domFn(global.__sliverback);
        } catch (err) {
          state.diagnostics.errors.push(`plane4_dom_${rid}: ${String(err?.message || err).slice(0, 120)}`);
        } finally {
          if (Date.now() - tStart > 120) {
            observerTripped = true;
          }
          if (mo && !disposed && !observerTripped && document.body) {
            try {
              mo.takeRecords();
              mo.observe(document.body, { childList: true, subtree: true });
            } catch {}
          }
          inDomCode = false;
        }
      };

      const onShadowMut = () => runDomCode(true);
      const cleanupInjected = () => {
        try {
          const rm = (root) => {
            for (const el of root.querySelectorAll(`[data-sb-injected="${rid}"], style[data-sb-dark="${rid}"]`)) {
              el.remove();
            }
            for (const host of root.querySelectorAll('*')) {
              if (host.shadowRoot) rm(host.shadowRoot);
            }
          };
          rm(document);
        } catch {}
      };
      if (!selfObserving && typeof MutationObserver !== 'undefined') {
        mo = new MutationObserver(() => {
          if (disposed || inDomCode || observerTripped || !matchesRoute(routePattern)) return;
          if (moTimer) return;
          moTimer = setTimeout(() => {
            moTimer = null;
            if (!disposed && !observerTripped && matchesRoute(routePattern)) runDomCode(true);
          }, 120);
        });
        if (document.body) mo.observe(document.body, { childList: true, subtree: true });
        addMutationListener(onShadowMut);
      }

      if (matchesRoute(routePattern)) runDomCode(false);

      const stEntry = state.styleRules.get(rid);
      if (stEntry) {
        stEntry.onActivateExtra = () => {
          if (!disposed) {
            runDomCode(false);
            setTimeout(() => { if (!disposed) runDomCode(false); }, 20);
          }
        };
        stEntry.extraDispose = () => {
          disposed = true;
          if (moTimer) { clearTimeout(moTimer); moTimer = null; }
          if (!selfObserving) removeMutationListener(onShadowMut);
          if (mo) try { mo.disconnect(); } catch {}
          cleanupInjected();
        };
      } else {
        registerRuleRecord(rid, {
          kind: 'dom_code_rule',
          routePattern,
          onActivate: () => {
            if (!disposed) {
              runDomCode(false);
              setTimeout(() => { if (!disposed) runDomCode(false); }, 20);
            }
          },
          onDeactivate: () => {},
          dispose: () => {
            disposed = true;
            if (moTimer) { clearTimeout(moTimer); moTimer = null; }
            if (!selfObserving) removeMutationListener(onShadowMut);
            if (mo) try { mo.disconnect(); } catch {}
            cleanupInjected();
          },
        });
      }
    }
  }

  function planRuleScope(plan) {
    const planRoute = plan.route_pattern || plan.routePattern || plan.include_routes || plan.url_match || plan.urlMatch || '';
    const planExclude = plan.exclude_route_pattern || plan.excludeRoutePattern || plan.exclude_routes || '';
    const planHost = plan.host_pattern || plan.hostPattern || '';
    const planExcludeHost = plan.exclude_host_pattern || plan.excludeHostPattern || '';
    const planRouteCondCode = plan.route_condition || plan.routeCondition || '';
    const pageUrl = plan.page_url_exact ? plan.page_url : '';
    const rulePrefix = pageUrl ? simpleHash(`${pageUrl}:${plan.id || plan.rule_id || JSON.stringify(plan)}`) + ':' : '';
    const scopedId = (id) => rulePrefix + id;
    const compileRouteCond = (code, label) => {
      if (!code) return null;
      const compiled = compileSafeRuntimeFunction(String(code), ['url', 'location'], { context: `route_cond_${label}` });
      return compiled.ok ? compiled.fn : () => false;
    };
    const planRouteCondFn = compileRouteCond(planRouteCondCode, plan.id || 'plan');
    const scopedRoute = (rule = {}) => {
      const pattern = rule.route_pattern || rule.routePattern || rule.include_routes || rule.url_match || rule.urlMatch || planRoute;
      const exclude = rule.exclude_route_pattern || rule.excludeRoutePattern || rule.exclude_routes || planExclude;
      const hostPattern = rule.host_pattern || rule.hostPattern || planHost;
      const excludeHostPattern = rule.exclude_host_pattern || rule.excludeHostPattern || planExcludeHost;
      const ruleCondCode = rule.route_condition || rule.routeCondition || '';
      const routeConditionFn = ruleCondCode ? compileRouteCond(ruleCondCode, rule.id || 'rule') : planRouteCondFn;
      const hasStructured = Boolean(pageUrl || exclude || hostPattern || excludeHostPattern || routeConditionFn);
      if (!hasStructured) return pattern;
      return {
        ...(pageUrl ? { pageUrl } : {}),
        ...(pattern ? { pattern } : {}),
        ...(exclude ? { exclude } : {}),
        ...(hostPattern ? { hostPattern } : {}),
        ...(excludeHostPattern ? { excludeHostPattern } : {}),
        ...(routeConditionFn ? { routeConditionFn } : {}),
      };
    };
    return {scopedId, scopedRoute};
  }

  const publishedStyleIds = new WeakSet();

  // Only reconcile styles installed by a plan. A live document may also
  // have source hooks or app-installed rules whose state requires a reload.
  function syncPublishedStyles(plans) {
    if (state.prePlanIds.size || [...state.rules.values()].some(rec => !publishedStyleIds.has(rec))) return false;
    const desired = new Map();
    for (const plan of plans) {
      const {scopedId, scopedRoute} = planRuleScope(plan);
      for (const [i, cr] of plan.dom_css_rules.entries()) {
        desired.set(scopedId(String(cr.id || 'css_' + i)), {css:cr.css, route:scopedRoute(cr)});
      }
    }
    for (const id of state.rules.keys()) if (!desired.has(id)) removeRule(id);
    for (const [id, {css,route}] of desired) {
      const existing = state.styleRules.get(id);
      if (existing?.cssText === css && JSON.stringify(existing.routePattern) === JSON.stringify(route)) continue;
      applyStyleRule(id, css, {routePattern:route});
      publishedStyleIds.add(state.rules.get(id));
    }
    return true;
  }

  const NON_INSTALLING_PLAN_ACTIONS = new Set([
    'noop', 'keep_existing', 'clarify', 'pause_rules', 'resume_rules', 'window_reply', 'window_command',
  ]);

  async function applyPlan(plan) {
    if (!plan || typeof plan !== 'object') return { ok: false, error: 'invalid_plan' };
    const isNonInstalling = NON_INSTALLING_PLAN_ACTIONS.has(plan.action);
    if (!isNonInstalling && plan.replace_rules === true) {
      resetAllRules();
    } else if (Array.isArray(plan.remove_rules) && plan.remove_rules.length > 0) {
      removeRules(plan.remove_rules);
    }

    // Non-mutative actions carry no audited page content: never install rules/mutators/page actions for them.
    if (isNonInstalling) {
      return { ok: true, action: plan.action, applied: false };
    }

    const {scopedId, scopedRoute} = planRuleScope(plan);

    if (plan.action === 'refuse_mutative') {
      if (plan.safe_alternative && plan.safe_alternative.css) {
        applyStyleRule(scopedId('safe_alt'), plan.safe_alternative.css, { routePattern: scopedRoute() });
      }
      // Allow read-only network transforms supplied alongside refusal if not already pre-applied
      const roTransforms = (plan.network_transforms || []).concat(plan.safe_alternative?.network_transforms || []);
      for (let i = 0; i < roTransforms.length; i++) {
        const nt = roTransforms[i];
        const nid = scopedId(String(nt.id || `nt_${i}`));
        if (state.prePlanIds.has(`nt:${nid}`)) continue;
        setNetworkTransform(nid, { ...nt, routePattern: scopedRoute(nt) });
      }
      return { ok: true, refused: true, reason: plan.reason || 'readonly_policy' };
    }
    if (plan.action === 'escalate_external_agent') {
      if (plan.interim_patch && typeof plan.interim_patch === 'object') {
        await applyPlan({ action: 'apply_plan', ...plan.interim_patch });
      }
      showAlertToast('escalate_agent', {
        title: 'Big Refactor -> Hand Off to Coding Agent',
        message: plan.handoff_brief || plan.reason || 'Mount with git clone sliverback://...',
        severity: 'info',
      });
      return { ok: true, escalated: true, clone_url: plan.clone_url || '', handoff_brief: plan.handoff_brief || '' };
    }

    const ntList = plan.network_transforms || [];
    for (let i = 0; i < ntList.length; i++) {
      const nt = ntList[i];
      const nid = scopedId(String(nt.id || `nt_${i}`));
      if (state.prePlanIds.has(`nt:${nid}`)) continue;
      setNetworkTransform(nid, {
        ...nt,
        routePattern: scopedRoute(nt),
      });
    }

    const crList = plan.dom_css_rules || [];
    const blockedRules = [];
    const recordRuleResult = (kind, res) => {
      if (res && res.ok === false && res.blocked) {
        blockedRules.push({ kind, id: res.id || '', error: String(res.error || 'blocked') });
      }
    };

    for (let i = 0; i < crList.length; i++) {
      const cr = crList[i];
      const cid = scopedId(String(cr.id || `css_${i}`));
      const alreadyPreCss = state.prePlanIds.has(`css:${cid}`);
      if (alreadyPreCss && !cr.dom_code) continue;
      recordRuleResult(
        'dom_css_rule',
        installDomCssRule(
          {
            ...cr,
            id: cid,
            css: alreadyPreCss ? '' : cr.css,
          },
          scopedRoute(cr)
        )
      );
      if (!cr.dom_code && state.rules.has(cid)) publishedStyleIds.add(state.rules.get(cid));
    }

    for (const vw of plan.viewport_analyzers || []) {
      recordRuleResult('viewport_analyzer', registerViewportWatcher(scopedId(vw.id || `vw_${state.viewportWatchers.size}`), {
        selector: vw.selector,
        subagentSpec: vw.subagent_spec || vw.subagentSpec || { task: 'analyze_summarize' },
        matchCode: vw.match_code || vw.matchCode || '',
        extractCode: vw.extract_code || vw.extractCode || '',
        renderTemplate: vw.render_template || vw.renderTemplate || '',
        position: vw.position || 'beforeend',
        followLink: Boolean(vw.follow_link || vw.followLink),
        routePattern: scopedRoute(vw),
      }));
    }

    const agList = plan.action_guards || [];
    for (let i = 0; i < agList.length; i++) {
      const ag = agList[i];
      const gid = scopedId(String(ag.id || `guard_${i}`));
      if (state.prePlanIds.has(`ag:${gid}`)) continue;
      recordRuleResult('action_guard', registerActionGuard(gid, {
        selector: ag.selector || ag.target_selector || 'form, button',
        events: ag.events || (ag.event ? [ag.event] : ['submit', 'click']),
        conditionCode: ag.condition_code || ag.conditionCode || 'return true;',
        title: ag.title || 'Hold On!',
        message: ag.message || 'Blocked by your personal Sliverback guardrail.',
        routePattern: scopedRoute(ag),
      }));
    }

    for (const aw of plan.alert_watchers || []) {
      recordRuleResult('alert_watcher', registerAlertWatcher(scopedId(aw.id || `alert_${Date.now()}`), {
        selector: aw.selector || '',
        key_attribute: aw.key_attribute,
        watch_attributes: aw.watch_attributes,
        rearm_on_clear: aw.rearm_on_clear,
        conditionCode: aw.condition_code || aw.conditionCode || '',
        title: aw.title || 'Status Alert',
        message: aw.message || 'Alert condition triggered',
        severity: aw.severity || 'critical',
        routePattern: scopedRoute(aw),
      }));
    }

    for (const lm of plan.live_mutators || []) {
      recordRuleResult('live_mutator', registerLiveMutator(scopedId(lm.id || `mut_${Date.now()}`), {
        selector: lm.selector,
        mode: lm.mode || 'style_by_predicate',
        matchCode: lm.match_code || lm.matchCode || '',
        mutateCode: lm.mutate_code || lm.mutateCode || '',
        styleCss: lm.style_css || lm.styleCss || '',
        subagentSpec: lm.subagent_spec || lm.subagentSpec || null,
        filterAction: lm.filter_action || lm.filterAction || 'hide',
        keepWhenMatched: Boolean(lm.keep_when_matched || lm.keepWhenMatched),
        collapseLabel: lm.collapse_label || lm.collapseLabel || 'Hidden by Vitamin',
        position: lm.position || 'beforeend',
        routePattern: scopedRoute(lm),
      }));
    }

    await applyNextDataTransforms();

    const actionResults = [];
    const actionsList = Array.isArray(plan.page_actions) ? plan.page_actions : [];
    let navigated = false;
    let pendingActions = [];
    for (let idx = 0; idx < actionsList.length; idx++) {
      const res = await executeAction(actionsList[idx]);
      actionResults.push(res);
      if (res && res.navigated) {
        navigated = true;
        pendingActions = actionsList.slice(idx + 1);
        break;
      }
      if (idx + 1 < actionsList.length) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    return {
      ok: blockedRules.length === 0,
      ...(blockedRules.length ? { blockedRules } : {}),
      actionResults,
      navigated,
      pendingActions,
    };
  }

  const UX_OVERLAY_HOST = ':not(html):not(body):not(article):not(main):not([role="main"])';
  const UX_OVERLAY_SELECTOR = [
    'ghcc-consent', 'cookie-consent', 'cookie-consent-link',
    'ytd-consent-bump-renderer', 'ytd-consent-bump-v2-lightbox', 'ytm-consent-bump-renderer', 'div[class^="ytd-consent"]',
    '#ghcc', '#global-cookie-message', '#moz-consent-banner', '#siteNotice',
    '#onetrust-consent-sdk', '#onetrust-banner-sdk', '#onetrust-pc-sdk', '.onetrust-pc-dark-filter',
    '#CybotCookiebotDialog', '#CybotCookiebotDialogBodyUnderlay', '#cookie-law-info-bar', '#cookie-law-info-again',
    '[id^="sp_message_container"]', '#qc-cmp2-container', '.qc-cmp2-container',
    '#truste-consent-track', '#consent_blackbar', '#didomi-host', '#usercentrics-root', '#iubenda-cs-banner',
    '.osano-cm-window', '#osano-cm-dialog',
    '.govuk-cookie-banner', '.gem-c-cookie-banner', '.moz-consent-banner', '.consent-banner',
    '#cookie-banner', '.cookie-banner', '#cookieBanner', '.cc-banner', '#cc-banner', '.cc-window',
    '.artdeco-global-alert--cookie_consent',
    '[data-module="cookie-banner"]', '[data-testid="consent-banner"]', '[aria-label="Cookie Banner"]',
    '[data-component="ad-slot"]', '[data-testid="ad-unit"]', '[data-testid="dotcom-interstitial"]',
    '.adsbygoogle', 'ins.adsbygoogle', '[id^="div-gpt-ad"]', '[id^="google_ads_"]',
    '.ad-slot', '[class*="ad-slot"]', '[class*="AdSlot"]', '.ds-ad-slot', '.dfp-slot',
    '#intercom-container', '.intercom-lightweight-app', '#hubspot-messages-iframe-container',
    '#credential_picker_container', '#dux-privacy',
    `[class*="cookie-banner" i]${UX_OVERLAY_HOST}`, `[id*="cookie-banner" i]${UX_OVERLAY_HOST}`,
    `[class*="consent-banner" i]${UX_OVERLAY_HOST}`, `[id*="consent-banner" i]${UX_OVERLAY_HOST}`,
  ].join(',');

  const SECRET_FIELD_SELECTOR = 'input[type="password" i],[autocomplete*="cc-" i],[autocomplete*="-password" i],[autocomplete="one-time-code" i],[data-sliverback-redact],[data-sensitive]';
  const GENERATED_ID_RE = /^(?::r|radix-|headlessui-|react-|ember\d|mui-)|\d{4,}/i;
  const CONSENT_NO_PATTERNS = [
    /(?:(?:use|accept|allow) )?only (?:strictly )?(?:necessary|essential|required)(?: cookies)?/,
    /(?:use|accept|allow) (?:strictly )?(?:necessary|essential|required)(?: cookies)?(?: only)?/,
    /(?:strictly )?(?:necessary|essential|required)(?: cookies)? only/,
    /(?:reject|decline|refuse|deny)(?: all)?(?: (?:optional|additional|unnecessary|non-?essential|non-?necessary))?(?: cookies)?/,
    /continue without (?:accepting|agreeing|consent)/,
    /(?:do not|don't) (?:accept|agree|consent|allow)/,
    /(?:nur |ausschließlich )(?:technisch )?(?:notwendige|erforderliche|essenzielle|essentielle)(?: cookies)?(?: akzeptieren| zulassen| erlauben| verwenden)?/,
    /(?:technisch )?(?:notwendige|erforderliche|essenzielle|essentielle)(?: cookies)? (?:akzeptieren|zulassen|erlauben|verwenden)/,
    /(?:alle |alles |optionale )?(?:cookies )?ablehnen/,
    /(?:weiter )?ohne (?:einwilligung|zustimmung)(?: fortfahren)?/,
    /(?:tout )?refuser(?: tout| tous)?(?: les cookies)?/,
    /continuer sans accepter/,
    /(?:accepter )?(?:uniquement|seulement) les (?:cookies )?(?:nécessaires|essentiels)/,
    /rechazar(?: todo| todas| todos)?(?: las| los)?(?: cookies)?/,
    /(?:usar |aceptar )?(?:solo|sólo|únicamente) (?:las |los )?(?:cookies )?(?:necesarias|esenciales)/,
    /continuar sin aceptar/,
    /(?:rejeitar|recusar)(?: tudo| todos| todas)?(?: os| as)?(?: cookies)?/,
    /(?:aceitar )?(?:apenas|somente|só) (?:os )?(?:cookies )?(?:necessários|essenciais)/,
    /(?:rifiuta|rifiutare)(?: tutto| tutti)?(?: i)?(?: cookie)?/,
    /(?:accetta )?solo (?:i )?(?:cookie )?(?:necessari|essenziali|tecnici)/,
    /continua senza accettare/,
    /(?:alles |alle cookies |cookies )?(?:weigeren|afwijzen)/,
    /(?:alleen|enkel) (?:noodzakelijke|functionele|essentiële)(?: cookies)?(?: accepteren| toestaan)?/,
  ].map((r) => new RegExp(`^(?:${r.source})$`));

  function isContentRootEl(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = String(node.tagName || '').toLowerCase();
    return tag === 'html' || tag === 'body' || tag === 'article' || tag === 'main'
      || (typeof node.getAttribute === 'function' && node.getAttribute('role') === 'main');
  }

  function isAboutCookiesText(text) {
    return /\bcookies?\b|\bgdpr\b|dsgvo|\bconsent\b|einwilligung|consentement|consentimiento|consentimento|\bconsenso\b|toestemming/i.test(String(text || ''));
  }

  function refusesCookieConsentLabel(label) {
    const raw = String(label || '');
    if (!raw || raw.length > 80) return false;
    const text = raw.normalize('NFC').toLowerCase().replace(/’/g, "'").replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '').replace(/\s+/g, ' ');
    return CONSENT_NO_PATTERNS.some((r) => r.test(text));
  }

  function cssEscapeSafe(val) {
    const str = String(val || '');
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str);
    return str.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  }

  function isSecretField(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (typeof el.matches === 'function' && el.matches(SECRET_FIELD_SELECTOR)) return true;
      if (typeof el.closest === 'function' && el.closest(SECRET_FIELD_SELECTOR)) return true;
    } catch {}
    return false;
  }

  // Reversible layout-preserving privacy blur + hide redactions (never touching content roots).
  const elementRedactions = new Map(); // selector -> 'hide' | 'blur'
  const redactedOriginals = new Map(); // selector -> Map<Element, savedInlineStyle>

  function restoreRedactionFor(selector) {
    const saved = redactedOriginals.get(selector);
    if (saved) {
      for (const [node, was] of saved.entries()) {
        try {
          if (!was.hidden) node.removeAttribute('hidden');
          node.removeAttribute('data-sliverback-redacted');
          if (node.style && typeof node.style.setProperty === 'function') {
            if (was.display) node.style.setProperty('display', was.display, was.priority);
            else node.style.removeProperty('display');
            if (was.filter) node.style.setProperty('filter', was.filter, was.filterPriority);
            else node.style.removeProperty('filter');
          }
        } catch {}
      }
      redactedOriginals.delete(selector);
    }
  }

  function applyElementRedactions() {
    if (typeof document === 'undefined') return;
    const styleId = 'sliverback-element-redactions';
    if (!elementRedactions.size) {
      try { document.getElementById && document.getElementById(styleId)?.remove?.(); } catch {}
      return;
    }
    const rules = [];
    for (const [sel, mode] of elementRedactions.entries()) {
      rules.push(mode === 'blur'
        ? `:is(${sel})${UX_OVERLAY_HOST}{filter:blur(12px)!important;user-select:none!important}`
        : `:is(${sel})${UX_OVERLAY_HOST}{display:none!important;visibility:hidden!important;pointer-events:none!important}`);
    }
    try {
      const host = document.head || document.documentElement;
      if (host && typeof document.createElement === 'function') {
        let style = typeof document.getElementById === 'function' ? document.getElementById(styleId) : null;
        if (!style) {
          style = document.createElement('style');
          style.id = styleId;
          host.appendChild(style);
        }
        const cssText = rules.join('');
        if (style.textContent !== cssText) style.textContent = cssText;
      }
    } catch {}
    for (const [sel, mode] of elementRedactions.entries()) {
      let known = redactedOriginals.get(sel);
      if (!known) { known = new Map(); redactedOriginals.set(sel, known); }
      let matches = [];
      try { matches = querySelectorAllDeep(sel); } catch { matches = []; }
      for (const node of matches) {
        if (!node || isContentRootEl(node)) continue;
        if (!known.has(node)) {
          const st = node.style;
          known.set(node, {
            hidden: Boolean(node.hasAttribute && node.hasAttribute('hidden')),
            display: st && typeof st.getPropertyValue === 'function' ? st.getPropertyValue('display') : '',
            priority: st && typeof st.getPropertyPriority === 'function' ? st.getPropertyPriority('display') : '',
            filter: st && typeof st.getPropertyValue === 'function' ? st.getPropertyValue('filter') : '',
            filterPriority: st && typeof st.getPropertyPriority === 'function' ? st.getPropertyPriority('filter') : '',
          });
        }
        try {
          node.setAttribute('data-sliverback-redacted', mode);
          if (mode === 'blur') {
            node.style?.setProperty?.('filter', 'blur(12px)', 'important');
          } else {
            node.setAttribute('hidden', '');
            node.style?.setProperty?.('display', 'none', 'important');
          }
        } catch {}
      }
    }
  }

  function setElementRedactions(items = []) {
    const next = new Map();
    for (const item of Array.isArray(items) ? items : []) {
      if (typeof item === 'string' && item.trim()) next.set(item.trim(), 'hide');
      else if (item && typeof item === 'object' && typeof item.selector === 'string' && item.selector.trim()) {
        next.set(item.selector.trim(), item.mode === 'blur' ? 'blur' : 'hide');
      }
    }
    for (const [oldSel, oldMode] of elementRedactions.entries()) {
      if (next.get(oldSel) === oldMode) continue;
      elementRedactions.delete(oldSel);
      restoreRedactionFor(oldSel);
    }
    for (const [sel, mode] of next.entries()) elementRedactions.set(sel, mode);
    applyElementRedactions();
    return [...elementRedactions.entries()].map(([selector, mode]) => ({ selector, mode }));
  }

  function hideElement(selector) {
    const sel = String(selector || '').trim();
    if (!sel) return false;
    if (elementRedactions.get(sel) === 'blur') restoreRedactionFor(sel);
    elementRedactions.set(sel, 'hide');
    applyElementRedactions();
    return true;
  }

  function blurElement(selector) {
    const sel = String(selector || '').trim();
    if (!sel) return false;
    if (elementRedactions.get(sel) === 'hide') restoreRedactionFor(sel);
    elementRedactions.set(sel, 'blur');
    applyElementRedactions();
    return true;
  }

  function unhideElement(selector) {
    const sel = String(selector || '').trim();
    if (!sel || !elementRedactions.has(sel)) return false;
    elementRedactions.delete(sel);
    restoreRedactionFor(sel);
    applyElementRedactions();
    return true;
  }

  function clearElementRedactions() {
    for (const sel of [...elementRedactions.keys()]) {
      elementRedactions.delete(sel);
      restoreRedactionFor(sel);
    }
    applyElementRedactions();
  }

  /** Detect fixed/sticky modals, gates, and banners lying over page content without a full DOM walk. */
  function detectCoveringOverlays(maxResults = 8) {
    const leftovers = [];
    if (typeof document === 'undefined' || !document.body || typeof getComputedStyle !== 'function') return leftovers;
    const seen = new Set();
    const layers = new Set();
    const vw = Math.max(1, Number(global.innerWidth || document.documentElement?.clientWidth || 1280));
    const vh = Math.max(1, Number(global.innerHeight || document.documentElement?.clientHeight || 800));
    const candidates = new Set();
    try {
      for (const el of document.body.children || []) candidates.add(el);
      for (const el of document.body.querySelectorAll('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[popover],[style*="position:fixed"],[style*="position: fixed"],[style*="position:sticky"],[style*="position: sticky"]')) candidates.add(el);
      for (const el of document.body.querySelectorAll('[id*="overlay" i],[id*="modal" i],[id*="banner" i],[id*="popup" i],[id*="cookie" i],[id*="consent" i],[id*="gate" i],[class*="overlay" i],[class*="modal" i],[class*="banner" i],[class*="popup" i],[class*="cookie" i],[class*="consent" i],[class*="gate" i]')) candidates.add(el);
    } catch {}
    for (const el of candidates) {
      if (leftovers.length >= maxResults) break;
      if (!el || el.nodeType !== 1 || isContentRootEl(el)) continue;
      const tag = String(el.tagName || '').toUpperCase();
      if (INTERNAL_SHADOW_TAGS.has(tag) || tag.startsWith('SLIVERBACK-') || tag.startsWith('VITAMIN-')) continue;
      try {
        const st = getComputedStyle(el);
        if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) continue;
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (!rect || rect.width < 40 || rect.height < 24) continue;
        const name = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''} ${(el.getAttribute && el.getAttribute('aria-label')) || ''}`;
        const overlayish = /(?:overlay|modal|banner|popup|gate|interstitial|consent|cookie|paywall|reg-?wall)/i.test(name);
        const covers = rect.width * rect.height > vw * vh * 0.25;
        const fixed = st.position === 'fixed' || st.position === 'sticky';
        if (st.pointerEvents === 'none' || (overlayish ? st.position === 'static' : !(fixed && covers))) continue;
        if ((typeof el.querySelector === 'function' && el.querySelector('article,main,[role="main"]'))
          || [...layers].some((l) => typeof l.contains === 'function' && l.contains(el))) continue;
        layers.add(el);
        const cls0 = el.classList && el.classList.length ? el.classList[0] : '';
        const selector = el.id && !GENERATED_ID_RE.test(el.id)
          ? `#${cssEscapeSafe(el.id)}`
          : (el.getAttribute && el.getAttribute('data-testid'))
            ? `[data-testid="${String(el.getAttribute('data-testid')).replace(/"/g, '\\"')}"]`
            : cls0 ? `.${cssEscapeSafe(cls0)}` : tag.toLowerCase();
        if (!selector || seen.has(selector)) continue;
        seen.add(selector);
        leftovers.push({
          selector,
          text: String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
          coverage: Number(((rect.width * rect.height) / (vw * vh)).toFixed(2)),
          fixed,
        });
      } catch {}
    }
    return leftovers;
  }

  /** Force-restore scrolling on `html`/`body` after hiding an overlay or modal that locked scroll. */
  function unlockScrollNow() {
    if (typeof document === 'undefined') return false;
    let changed = false;
    try {
      const html = document.documentElement;
      const body = document.body;
      const computed = typeof getComputedStyle === 'function' ? getComputedStyle : null;
      if (html && html.style && (html.style.overflow === 'hidden' || html.style.overflowY === 'hidden' || (computed && computed(html).overflowY === 'hidden'))) {
        html.style.setProperty('overflow', 'auto', 'important');
        changed = true;
      }
      if (body && body.style && (body.style.overflow === 'hidden' || body.style.overflowY === 'hidden' || (computed && computed(body).overflowY === 'hidden'))) {
        body.style.setProperty('overflow', 'auto', 'important');
        changed = true;
      }
      if (body && body.style && body.style.height === '100vh') {
        body.style.removeProperty('height');
        if (body.style.position === 'static') body.style.removeProperty('position');
        changed = true;
      }
    } catch {}
    return changed;
  }

  /** Click a necessary-only / reject-all button inside a visible cookie consent dialog (never an accept-all button). */
  function refuseCookieConsent() {
    if (typeof document === 'undefined' || !document.body) return { clicked: false };
    const scopes = [];
    try {
      for (const el of document.querySelectorAll('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[id*="cookie" i],[id*="consent" i],[class*="cookie" i],[class*="consent" i]')) {
        if (!isContentRootEl(el)) scopes.push(el);
      }
    } catch {}
    for (const box of scopes) {
      try {
        const st = typeof getComputedStyle === 'function' ? getComputedStyle(box) : null;
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05)) continue;
        const boxText = String(box.innerText || box.textContent || '');
        if (!isAboutCookiesText(boxText)) continue;
        for (const btn of box.querySelectorAll('button, [role="button"], a[href], input[type="button"], input[type="submit"]')) {
          const lbl = String((btn.getAttribute && btn.getAttribute('aria-label')) || btn.innerText || btn.textContent || btn.value || '').trim();
          if (!refusesCookieConsentLabel(lbl)) continue;
          if (typeof btn.click === 'function') {
            btn.click();
            return { clicked: true, label: lbl };
          }
        }
      } catch {}
    }
    return { clicked: false };
  }

  function hrefCueOf(el) {
    try {
      const link = el.tagName === 'A' ? el : (typeof el.closest === 'function' ? el.closest('a[href]') : null);
      if (!link) return undefined;
      const raw = link.getAttribute && link.getAttribute('href');
      if (!raw || raw === '#' || raw === '/' || /^javascript:/i.test(raw)) return undefined;
      const u = new URL(raw, (global.location && global.location.href) || 'https://example.invalid/');
      const p = `${u.pathname}${u.search}`;
      return p.length > 1 && p.length <= 140 ? p : undefined;
    } catch {
      return undefined;
    }
  }

  /** Build a resilient cross-deploy anchor for `el` (skips generated framework IDs, pierces open/closed Shadow DOM). */
  function anchorElement(el, bare = false) {
    if (!el || el.nodeType !== 1) return null;
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
    const steps = [];
    let from = '';
    for (let cur = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      if (cur !== el && cur.id && !GENERATED_ID_RE.test(cur.id)) {
        from = `#${cssEscapeSafe(cur.id)}`;
        break;
      }
      const parent = cur.parentNode;
      if (!parent || !parent.children) break;
      const local = String(cur.localName || cur.tagName || 'div').toLowerCase();
      const twins = Array.from(parent.children).filter((c) => String(c.localName || c.tagName || '').toLowerCase() === local);
      const idx = Math.max(0, twins.indexOf(cur)) + 1;
      steps.unshift(`${cssEscapeSafe(local)}:nth-of-type(${idx})`);
    }
    const inShadow = Boolean(root && root.nodeType === 11 && root.host);
    const localTag = String(el.localName || el.tagName || 'div').toLowerCase();
    const path = [from || (inShadow ? '' : (el === document.documentElement ? 'html' : 'body')), ...steps].filter(Boolean).join('>');
    const anchor = { tag: localTag, path };
    const attr = (n) => (typeof el.getAttribute === 'function' ? el.getAttribute(n) : null);
    if (el.id && !GENERATED_ID_RE.test(el.id)) anchor.id = el.id;
    const testId = attr('data-testid') || attr('data-test') || attr('data-cy');
    if (testId) anchor.testId = testId;
    if (inShadow) anchor.host = anchorElement(root.host, bare);
    if (!anchor.id && !anchor.testId) {
      const cue = hrefCueOf(el);
      if (cue) anchor.href = cue;
    }
    if (bare) return anchor;
    const nameAttr = attr('name');
    if (nameAttr) anchor.name = nameAttr;
    const secret = isSecretField(el);
    const aria = attr('aria-label');
    if (aria && !secret) anchor.label = aria.slice(0, 80);
    if (!anchor.id && !secret && localTag !== 'input' && localTag !== 'textarea' && !el.isContentEditable) {
      const hasSecretChild = typeof el.querySelector === 'function' && Boolean(el.querySelector(SECRET_FIELD_SELECTOR));
      if (!hasSecretChild) {
        const text = String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        if (text) anchor.text = text;
      }
    }
    return anchor;
  }

  /** Resolve an anchor created by `anchorElement` back to the live Element, surviving minor DOM drift & closed Shadow DOM. */
  function resolveAnchor(anchor) {
    if (!anchor || typeof anchor !== 'object') return null;
    let scope = document;
    if (anchor.host) {
      const hostEl = resolveAnchor(anchor.host);
      if (!hostEl) return null;
      scope = shadowRegistry.get(hostEl) || hostEl.shadowRoot || null;
      if (!scope) return null;
    }
    if (anchor.id && typeof scope.getElementById === 'function') {
      const byId = scope.getElementById(anchor.id);
      if (byId) return byId;
    } else if (anchor.id && typeof scope.querySelector === 'function') {
      try {
        const byId = scope.querySelector(`#${cssEscapeSafe(anchor.id)}`);
        if (byId) return byId;
      } catch {}
    }
    const tag = cssEscapeSafe(anchor.tag || '*');
    const unique = (sel) => {
      try {
        const all = scope.querySelectorAll(sel);
        return all.length === 1 ? all[0] : null;
      } catch {
        return null;
      }
    };
    const labelOf = (el) => (isSecretField(el) ? '' : String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40));
    if (anchor.testId) {
      const esc = String(anchor.testId).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const byTid = unique(`${tag}[data-testid="${esc}"]`) || unique(`${tag}[data-test="${esc}"]`) || unique(`${tag}[data-cy="${esc}"]`);
      if (byTid) return byTid;
    }
    let there = null;
    if (anchor.path && typeof scope.querySelector === 'function') {
      try { there = scope.querySelector(anchor.path); } catch {}
    }
    if (there && String(there.localName || there.tagName || '').toLowerCase() === anchor.tag
      && (!anchor.text || labelOf(there) === anchor.text)
      && (!anchor.href || hrefCueOf(there) === anchor.href)) {
      return there;
    }
    if (anchor.href) {
      const esc = String(anchor.href).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const link = unique(`a[href$="${esc}"]`);
      if (link) {
        if (String(link.localName || link.tagName || '').toLowerCase() === anchor.tag) return link;
        const inside = link.querySelector && link.querySelector(tag);
        if (inside) return inside;
      }
    }
    if (anchor.label) {
      const esc = String(anchor.label).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const byAria = unique(`${tag}[aria-label="${esc}"]`);
      if (byAria) return byAria;
    }
    if (anchor.name) {
      const esc = String(anchor.name).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const byName = unique(`${tag}[name="${esc}"]`);
      if (byName) return byName;
    }
    if (anchor.text && typeof scope.querySelectorAll === 'function') {
      try {
        const same = Array.from(scope.querySelectorAll(tag)).filter((e) => labelOf(e) === anchor.text);
        if (same.length === 1) return same[0];
      } catch {}
    }
    return there && String(there.localName || there.tagName || '').toLowerCase() === anchor.tag ? there : null;
  }

  /** Compact `{ lines, over }` digest compatible with `isAlikeSummary` / `isSettledSummary`. */
  function summarizePage() {
    const raw = (document.body && (document.body.innerText || document.body.textContent)) || '';
    const lines = [];
    const seen = new Set();
    for (const part of String(raw).split(/\r?\n/)) {
      const clean = part.replace(/\s+/g, ' ').trim();
      if (clean.length < 2) continue;
      const line = clean.slice(0, 120);
      if (seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
      if (lines.length >= 80) break;
    }
    const over = detectCoveringOverlays(8).map((o) => o.selector);
    return { lines, over };
  }

  function runVisualHealthAudit(opts = {}) {
    const maxSamples = Math.max(10, Math.min(120, Number(opts.maxSamples) || 60));
    const parseRgba = (str) => {
      const m = String(str || '').match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/i);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
    };
    const relLum = (r, g, b) => {
      const lin = (c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const contrastRatio = (l1, l2) => (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const effectiveBg = (el) => {
      let cur = el;
      while (cur) {
        const st = getComputedStyle(cur);
        const rgba = parseRgba(st.backgroundColor);
        if (rgba && rgba[3] > 0.15) return rgba;
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return [255, 255, 255, 1];
    };

    const vw = document.documentElement.clientWidth || global.innerWidth || 1280;
    const horizontalOverflowPx = Math.max(0, (document.documentElement.scrollWidth || vw) - vw);
    const htmlFilter = getComputedStyle(document.documentElement).filter || '';
    const bodyFilter = document.body ? (getComputedStyle(document.body).filter || '') : '';
    const invertHackDetected = /invert\s*\(/i.test(htmlFilter) || /invert\s*\(/i.test(bodyFilter);

    const contrastFailures = [];
    const nodes = querySelectorAllDeep('h1, h2, h3, p, a, button, span, td, th, label, input, select, li, div');
    let checked = 0;
    for (const el of nodes) {
      if (checked >= maxSamples || contrastFailures.length >= 6) break;
      const tag = String(el.tagName || '').toLowerCase();
      if (!tag || tag.startsWith('sliverback-')) continue;
      if (tag === 'div' && el.children && el.children.length > 0) continue;
      const txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 140) continue;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      const fg = parseRgba(st.color);
      if (!fg) continue;
      const bg = effectiveBg(el);
      const ratio = contrastRatio(relLum(fg[0], fg[1], fg[2]), relLum(bg[0], bg[1], bg[2]));
      const fontSize = parseFloat(st.fontSize) || 14;
      const isLarge = fontSize >= 18.66 || (fontSize >= 14 && Number(st.fontWeight) >= 700);
      const minRatio = isLarge ? 3.0 : 4.5;
      checked++;
      if (ratio < minRatio) {
        const tid = el.getAttribute && el.getAttribute('data-testid');
        const selHint = tid ? `[data-testid="${tid}"]` : (el.id ? `#${el.id}` : tag);
        contrastFailures.push({
          selector: selHint,
          ratio: Number(ratio.toFixed(2)),
          min_ratio: minRatio,
          text: txt.slice(0, 40),
        });
      }
    }

    const zeroMatchSelectors = Object.keys(state.diagnostics.selectorMatches)
      .filter((s) => state.diagnostics.selectorMatches[s] === 0);
    const errors = (state.diagnostics.errors || []).slice(-6);
    const htmlStyle = getComputedStyle(document.documentElement);
    const bodyStyle = document.body ? getComputedStyle(document.body) : null;
    const scrollLocked = htmlStyle.overflow === 'hidden' || htmlStyle.overflowY === 'hidden'
      || Boolean(bodyStyle && (bodyStyle.overflow === 'hidden' || bodyStyle.overflowY === 'hidden'
        || (document.body && document.body.style.height === '100vh')));
    const contentRoot = document.querySelector('article, main, [role="main"]');
    const contentRootHidden = Boolean(contentRoot && (getComputedStyle(contentRoot).display === 'none'
      || getComputedStyle(contentRoot).visibility === 'hidden'));
    const visibleOverlays = [];
    try {
      for (const el of document.querySelectorAll(UX_OVERLAY_SELECTOR)) {
        if (visibleOverlays.length >= 8) break;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) continue;
        visibleOverlays.push(el.id ? `#${el.id}` : (el.getAttribute('data-testid') || el.tagName.toLowerCase()));
      }
    } catch {}
    const coveringOverlays = detectCoveringOverlays(8);
    const ok = horizontalOverflowPx <= 4 && !invertHackDetected && contrastFailures.length === 0 && errors.length === 0
      && !contentRootHidden && !(scrollLocked && (visibleOverlays.length || coveringOverlays.length));
    return {
      ok,
      needs_visual_repair: !ok,
      horizontal_overflow_px: horizontalOverflowPx,
      invert_hack_detected: invertHackDetected,
      contrast_failure_count: contrastFailures.length,
      contrast_failures: contrastFailures,
      zero_match_selectors: zeroMatchSelectors.slice(0, 8),
      scroll_locked: scrollLocked,
      content_root_hidden: contentRootHidden,
      visible_overlays: visibleOverlays,
      covering_overlays: coveringOverlays,
      errors,
    };
  }

  global.__sliverback = {
    __initialized: true,
    syncPublishedStyles,
    auditRouteSelectors,
    version: '1.3.0',
    capabilities: [
      'react_controlled_inputs',
      'closed_shadow_dom',
      'graphql_edges',
      'next_data_ssr',
      'spa_route_guards',
      'rule_removal',
      'selector_telemetry',
      'visual_health_audit',
      'ux_hygiene',
      'navigation_wait_for',
      'privacy_blur',
      'covering_overlay_detection',
      'resilient_anchors',
      'necessary_cookie_refusal',
      'page_summary',
    ],
    state,
    setPolicyMode: (m) => { state.policyMode = String(m || 'readonly'); },
    setDaemonBase: (u) => { state.daemonBase = String(u || state.daemonBase); },
    assertSafeRuntimeCode,
    setNativeValue,
    setNativeChecked,
    querySelectorAllDeep,
    querySelectorDeep,
    setElementRedactions,
    hideElement,
    blurElement,
    unhideElement,
    clearElementRedactions,
    detectCoveringOverlays,
    unlockScroll: unlockScrollNow,
    refuseCookieConsent,
    anchorElement,
    resolveAnchor,
    summarizePage,
    setNetworkTransform,
    applyNextDataTransforms,
    syncRoutes,
    removeRule,
    removeRules,
    resetAllRules,
    on,
    tap,
    mountPortal,
    showAlertToast,
    showInterventionModal,
    registerActionGuard,
    registerAlertWatcher,
    registerLiveMutator,
    applyStyleRule,
    registerViewportWatcher,
    dispatchSubagent,
    fetchLinkedContext,
    executeAction,
    applyPlan,
    runVisualHealthAudit,
    flushAllWatchers: async () => {
      for (const w of state.viewportWatchers.values()) {
        w.scan();
        await w.flushNow();
      }
    },
    getDiagnostics: () => {
      const zeroMatchSelectors = Object.keys(state.diagnostics.selectorMatches)
        .filter((s) => state.diagnostics.selectorMatches[s] === 0);
      const activeRuleIds = [...state.rules.values()].filter((r) => r.active).map((r) => r.id);
      return {
        ...state.diagnostics,
        policyMode: state.policyMode,
        activeNetworkTransforms: state.networkTransforms.size,
        activeViewportWatchers: state.viewportWatchers.size,
        activeStyleRules: state.styleRules.size,
        activePortals: state.portals.size,
        zeroMatchSelectors,
        activeRuleIds,
        currentRoute: state.currentRoute,
      };
    },
  };

  // === SYNCHRONOUS PRE-LOAD BOOTSTRAP (`__SLIVERBACK_PRE_PLAN__`) ===
  function bootstrapPrePlan() {
    const pre = global.__SLIVERBACK_PRE_PLAN__;
    if (!pre || typeof pre !== 'object') return;
    const preRoute = pre.route_pattern || pre.routePattern || pre.url_match || pre.urlMatch || '';

    const ntList = Array.isArray(pre.network_transforms) ? pre.network_transforms : [];
    for (let i = 0; i < ntList.length; i++) {
      const nt = ntList[i];
      const nid = String(nt.id || `nt_${i}`);
      setNetworkTransform(nid, {
        ...nt,
        routePattern: nt.route_pattern || nt.routePattern || nt.url_match || nt.urlMatch || preRoute,
      });
      state.prePlanIds.add(`nt:${nid}`);
    }

    const cssList = Array.isArray(pre.dom_css_rules) ? pre.dom_css_rules : [];
    for (let i = 0; i < cssList.length; i++) {
      const cr = cssList[i];
      if (!cr || !cr.css) continue;
      const cid = String(cr.id || `css_${i}`);
      applyStyleRule(cid, cr.css, {
        routePattern: cr.route_pattern || cr.routePattern || cr.url_match || cr.urlMatch || preRoute,
      });
      state.prePlanIds.add(`css:${cid}`);
    }

    const agList = Array.isArray(pre.action_guards) ? pre.action_guards : [];
    for (let i = 0; i < agList.length; i++) {
      const ag = agList[i];
      const gid = String(ag.id || `guard_${i}`);
      registerActionGuard(gid, {
        selector: ag.selector || 'form, button',
        events: ag.events || ['submit', 'click'],
        conditionCode: ag.condition_code || ag.conditionCode || 'return true;',
        title: ag.title || 'Hold On!',
        message: ag.message || 'Blocked by your personal Sliverback guardrail.',
        routePattern: ag.route_pattern || ag.routePattern || ag.url_match || ag.urlMatch || preRoute,
      });
      state.prePlanIds.add(`ag:${gid}`);
    }

    // Transform `#__NEXT_DATA__` synchronously as soon as it appears in DOM (before app hydration!)
    if (!state.networkTransforms.size || applyNextDataTransformsSync()) return;
    if (typeof MutationObserver !== 'undefined' && document) {
      const nextObs = new MutationObserver(() => {
        if (applyNextDataTransformsSync()) {
          nextObs.disconnect();
        }
      });
      nextObs.observe(document, { childList: true, subtree: true });
      document.addEventListener('DOMContentLoaded', () => {
        applyNextDataTransformsSync();
        nextObs.disconnect();
      }, { once: true });
    } else if (document && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', () => applyNextDataTransformsSync(), { once: true });
    }
  }

  function installUxHygiene() {
    const cfg = global.__SLIVERBACK_CONFIG__ || {};
    if (cfg.uxDiet === false) return;
    if (typeof document === 'undefined') return;
    if (typeof document.addEventListener !== 'function' || typeof document.createElement !== 'function') return;
    if (typeof document.querySelector !== 'function') return;

    const hideOne = (node) => {
      if (!(node instanceof Element)) return;
      const tag = String(node.tagName || '').toLowerCase();
      if (tag === 'html' || tag === 'body' || tag === 'article' || tag === 'main' || node.getAttribute('role') === 'main') return;
      let match = false;
      try { match = node.matches(UX_OVERLAY_SELECTOR); } catch { match = false; }
      if (!match) return;
      node.setAttribute('hidden', '');
      node.setAttribute('data-sliverback-ux-hidden', '1');
      if (node.style && typeof node.style.setProperty === 'function') node.style.setProperty('display', 'none', 'important');
    };

    const overlayNodes = () => {
      try { return Array.from(document.querySelectorAll(UX_OVERLAY_SELECTOR)); } catch { return []; }
    };

    const overlayPresent = () => overlayNodes().length > 0;

    const overlayVisible = () => overlayNodes().some((el) => {
      try {
        const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05)) return false;
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { width: 1, height: 1 };
        return rect.width >= 2 && rect.height >= 2;
      } catch { return false; }
    });

    const scrollLocked = () => {
      try {
        const html = document.documentElement;
        const body = document.body;
        const computed = typeof getComputedStyle === 'function' ? getComputedStyle : null;
        return Boolean(
          (html && (html.style?.overflow === 'hidden' || (computed && computed(html).overflowY === 'hidden')))
          || (body && (body.style?.overflow === 'hidden' || (computed && computed(body).overflowY === 'hidden') || body.style?.height === '100vh'))
        );
      } catch { return false; }
    };

    const unlockScroll = () => {
      try {
        if (!document.body || !overlayPresent()) return;
        const html = document.documentElement;
        const body = document.body;
        const computed = typeof getComputedStyle === 'function' ? getComputedStyle : null;
        if (html && html.style && (html.style.overflow === 'hidden' || (computed && computed(html).overflowY === 'hidden'))) {
          html.style.setProperty('overflow', 'auto', 'important');
        }
        if (body.style && (body.style.overflow === 'hidden' || (computed && computed(body).overflowY === 'hidden'))) {
          body.style.setProperty('overflow', 'auto', 'important');
        }
        if (body.style && body.style.height === '100vh') {
          body.style.removeProperty('height');
          if (body.style.position === 'static') body.style.removeProperty('position');
        }
      } catch {}
    };

    const hideOverlays = (root) => {
      if (!root) return;
      if (root instanceof Element) hideOne(root);
      if (root.querySelectorAll) {
        try {
          for (const node of root.querySelectorAll(UX_OVERLAY_SELECTOR)) hideOne(node);
        } catch {}
      }
      if (elementRedactions.size) applyElementRedactions();
      unlockScroll();
    };

    const keepScroll = (event) => { if (overlayVisible() || (overlayPresent() && scrollLocked())) event.stopImmediatePropagation(); };

    const ensureStyle = () => {
      const host = document.head || document.documentElement;
      if (!host || typeof host.appendChild !== 'function') return;
      if (typeof document.getElementById === 'function' && document.getElementById('sliverback-ux-hygiene')) return;
      const style = document.createElement('style');
      style.id = 'sliverback-ux-hygiene';
      style.textContent = `${UX_OVERLAY_SELECTOR}{display:none!important;visibility:hidden!important;pointer-events:none!important}.async-hide{opacity:1!important}`;
      host.appendChild(style);
    };

    const start = () => {
      try {
        ensureStyle();
        hideOverlays(document);
        if (typeof MutationObserver === 'function' && document.documentElement) {
          const obs = new MutationObserver((records) => {
            for (const rec of records) {
              if (rec.type === 'attributes') unlockScroll();
              for (const node of rec.addedNodes || []) hideOverlays(node);
            }
          });
          obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
        }
      } catch {}
    };

    try {
      document.addEventListener('wheel', keepScroll, true);
      document.addEventListener('touchmove', keepScroll, true);
      if (document.documentElement) start();
      else document.addEventListener('DOMContentLoaded', start, { once: true });
    } catch {}
  }

  bootstrapPrePlan();
  try { installUxHygiene(); } catch {}
})(typeof window !== 'undefined' ? window : globalThis);

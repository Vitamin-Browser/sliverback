#!/usr/bin/env node
/**
 * Shared DOM & accessibility observation collector (`src/browser_observation_collector.mjs`).
 *
 * Defines the single structured page-observation schema (`browser_observation_v1`) that the Sliverback
 * browser driver (`src/browser_driver.mjs`) produces and formats for agents, so every code path
 * (ephemeral sessions, persistent sessions, trace recording/replay) sees identical observations.
 *
 * Exports:
 *   - `COLLECT_OBSERVATION_PAGE_FN_SOURCE`: Pure self-contained JS function source runnable inside any
 *     browser page, content script, CDP `Runtime.evaluate`, or WebDriver BiDi `script.evaluate`.
 *   - `formatObservationForPrompt(obs, { maxChars = 4200, maxElements = 60 })`: Compact, high-signal
 *     prompt representation with route, viewport, frames, diagnostics, and semantic interactive elements
 *     (strictly filtering noisy hashed CSS-in-JS class dumps).
 *   - `isHashedCssClass(cls)`: Utility to detect Emotion/StyleX/CSS-Modules/styled-components hashed classes.
 */

export const HASHED_CSS_CLASS_PATTERNS = [
  /^css-[a-z0-9]{5,}$/i,
  /^_[a-zA-Z0-9]{4,}_$/,
  /^x[0-9a-z]{6,}$/,
  /^sc-[a-zA-Z]{5,}$/,
  /^[A-Za-z]+_[a-zA-Z0-9]+__[a-zA-Z0-9]{4,}$/,
  /^[a-z]{1,3}-[0-9a-f]{6,}$/i,
];

export function isHashedCssClass(cls) {
  const s = String(cls || '').trim();
  if (!s) return true;
  return HASHED_CSS_CLASS_PATTERNS.some((re) => re.test(s));
}

/**
 * Pure JS function expression source string runnable inside ANY browser page / content script / CDP evaluate.
 * Usage inside browser evaluate: `(${COLLECT_OBSERVATION_PAGE_FN_SOURCE})({ maxElements: 60 })`
 */
export const COLLECT_OBSERVATION_PAGE_FN_SOURCE = `(function collectBrowserObservation(opts) {
  opts = opts || {};
  const maxElements = Math.max(1, Math.min(120, Number(opts.maxElements) || 60));

  const HASHED_RE = [
    /^css-[a-z0-9]{5,}$/i,
    /^_[a-zA-Z0-9]{4,}_$/,
    /^x[0-9a-z]{6,}$/,
    /^sc-[a-zA-Z]{5,}$/,
    /^[A-Za-z]+_[a-zA-Z0-9]+__[a-zA-Z0-9]{4,}$/,
    /^[a-z]{1,3}-[0-9a-f]{6,}$/i,
  ];
  function isHashedClass(c) {
    const s = String(c || '').trim();
    if (!s || s.length > 48) return true;
    for (let i = 0; i < HASHED_RE.length; i++) {
      if (HASHED_RE[i].test(s)) return true;
    }
    return false;
  }

  function safeStr(val, maxLen) {
    const s = String(val == null ? '' : val).replace(/\\s+/g, ' ').trim();
    return maxLen ? s.slice(0, maxLen) : s;
  }

  function readSliverbackApi() {
    try {
      if (typeof window !== 'undefined' && window.wrappedJSObject && window.wrappedJSObject.__sliverback) {
        return window.wrappedJSObject.__sliverback;
      }
    } catch {}
    try {
      if (typeof window !== 'undefined' && window.__sliverback) {
        return window.__sliverback;
      }
    } catch {}
    return null;
  }

  function readDiagnosticsObj() {
    const api = readSliverbackApi();
    if (api && typeof api.getDiagnostics === 'function') {
      try {
        const raw = api.getDiagnostics();
        if (raw) {
          const xrayWin = typeof window !== 'undefined' ? window.wrappedJSObject : null;
          if (xrayWin && xrayWin.JSON && typeof xrayWin.JSON.stringify === 'function') {
            return JSON.parse(xrayWin.JSON.stringify(raw));
          }
          return JSON.parse(JSON.stringify(raw));
        }
      } catch {}
    }
    return null;
  }

  const INTERNAL_TAGS = new Set(['SLIVERBACK-PORTAL', 'SLIVERBACK-ALERT', 'SLIVERBACK-MODAL', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'META', 'LINK', 'HEAD', 'TITLE', 'BR', 'HR']);

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      const cs = window.getComputedStyle(el);
      if (!cs) return false;
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.02) return false;
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true' && Number(cs.fontSize?.replace('px', '')) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    } catch {
      return false;
    }
  }

  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'DETAILS']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'option', 'textbox', 'combobox', 'searchbox', 'slider', 'spinbutton']);
  const LANDMARK_TAGS = new Set(['MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'ARTICLE', 'SECTION', 'FORM', 'H1', 'H2', 'H3', 'DIALOG']);

  function isElementInteractive(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'A') return Boolean(el.getAttribute('href') || el.getAttribute('role') === 'button');
    if (INTERACTIVE_TAGS.has(tag)) return true;
    const role = safeStr(el.getAttribute && el.getAttribute('role'), 32).toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    const tabIdx = el.getAttribute && el.getAttribute('tabindex');
    if (tabIdx !== null && tabIdx !== '' && Number(tabIdx) >= 0) return true;
    if (el.getAttribute && el.getAttribute('contenteditable') === 'true') return true;
    return false;
  }

  function inferRole(el) {
    const explicit = safeStr(el.getAttribute && el.getAttribute('role'), 32).toLowerCase();
    if (explicit) return explicit;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.getAttribute('href')) return 'link';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'header') return 'banner';
    if (tag === 'footer') return 'contentinfo';
    if (tag === 'aside') return 'complementary';
    if (tag === 'article') return 'article';
    if (tag === 'form') return 'form';
    if (tag === 'h1' || tag === 'h2' || tag === 'h3') return 'heading';
    if (tag === 'input') {
      const t = safeStr(el.getAttribute('type'), 20).toLowerCase() || 'text';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button') return 'button';
      return 'textbox';
    }
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    return '';
  }

  function computeAccessibleName(el) {
    if (!el || el.nodeType !== 1) return '';
    const ariaLabel = safeStr(el.getAttribute && el.getAttribute('aria-label'), 96);
    if (ariaLabel) return ariaLabel;
    const labelledBy = safeStr(el.getAttribute && el.getAttribute('aria-labelledby'), 64);
    if (labelledBy && document.getElementById) {
      const parts = labelledBy.split(/\\s+/).map((id) => {
        const ref = document.getElementById(id);
        return ref ? safeStr(ref.innerText || ref.textContent, 64) : '';
      }).filter(Boolean);
      if (parts.length) return safeStr(parts.join(' '), 96);
    }
    const tag = String(el.tagName || '').toLowerCase();
    if ((tag === 'input' || tag === 'select' || tag === 'textarea') && el.id) {
      try {
        const lbl = document.querySelector('label[for="' + String(el.id).replace(/"/g, '') + '"]');
        if (lbl) {
          const lt = safeStr(lbl.innerText || lbl.textContent, 96);
          if (lt) return lt;
        }
      } catch {}
    }
    if (tag === 'input' || tag === 'textarea') {
      const ph = safeStr(el.getAttribute('placeholder') || el.getAttribute('title'), 80);
      if (ph) return ph;
    }
    const titleAttr = safeStr(el.getAttribute && el.getAttribute('title'), 80);
    const altAttr = safeStr(el.getAttribute && el.getAttribute('alt'), 80);
    if (altAttr) return altAttr;
    const ownText = safeStr(el.innerText || el.textContent, 96);
    return ownText || titleAttr || '';
  }

  function extractSemanticAttrs(el) {
    const get = (k, lim) => safeStr(el.getAttribute && el.getAttribute(k), lim || 48);
    const id = safeStr(el.id, 48);
    const testid = get('data-testid', 48) || get('data-test', 48) || get('data-cy', 48);
    const ariaLabel = get('aria-label', 64);
    const slot = get('data-slot', 48) || get('slot', 32);
    const dataPromoted = get('data-promoted', 16) || get('data-ad-slot', 16) || get('data-upsell', 16) || get('data-category', 24) || '';
    const name = get('name', 40);
    const type = get('type', 24);
    const part = get('part', 32);
    const rawStyle = safeStr(el.getAttribute && el.getAttribute('style'), 90);
    const inlineStyle = /(?:background|color|width|min-width|max-width|display|z-index|overflow)/i.test(rawStyle)
      ? rawStyle
      : '';
    const dataAttrs = {};
    let dataCount = 0;
    if (el.attributes) {
      for (let i = 0; i < el.attributes.length && dataCount < 6; i++) {
        const a = el.attributes[i];
        if (!a || !a.name || !a.name.startsWith('data-') || a.name === 'data-testid') continue;
        const val = safeStr(a.value, 32);
        if (val) {
          dataAttrs[a.name.slice(5)] = val;
          dataCount++;
        }
      }
    }
    const attrs = {
      id: id || null,
      testid: testid || null,
      ariaLabel: ariaLabel || null,
      slot: slot || null,
      part: part || null,
      dataPromoted: dataPromoted || null,
      name: name || null,
      type: type || null,
      inlineStyle: inlineStyle || null,
      ...(dataCount > 0 ? { data: dataAttrs } : {}),
    };
    // Optional clean (non-hashed) semantic classes only
    if (el.classList && el.classList.length > 0) {
      const cleanClasses = [];
      for (let i = 0; i < el.classList.length && cleanClasses.length < 3; i++) {
        const c = String(el.classList[i] || '');
        if (!isHashedClass(c)) cleanClasses.push(c.slice(0, 32));
      }
      if (cleanClasses.length) attrs.classes = cleanClasses;
    }
    return attrs;
  }

  // Count iframes and shadow hosts (both open shadowRoot and closed via sliverback registry)
  let iframeCount = 0;
  try { iframeCount = document.querySelectorAll('iframe').length; } catch {}

  const shadowHostsSet = new Set();
  try {
    const allDom = document.querySelectorAll('*');
    for (let i = 0; i < allDom.length; i++) {
      const el = allDom[i];
      const tag = String(el.tagName || '').toUpperCase();
      if (INTERNAL_TAGS.has(tag)) continue;
      if (el.shadowRoot) shadowHostsSet.add(el);
      else if (tag.includes('-')) {
        // Custom element potentially owning a closed shadow root
        shadowHostsSet.add(el);
      }
    }
  } catch {}

  const api = readSliverbackApi();
  // Purely generic, production-realistic structural/semantic/interactive selectors (NO synthetic test-world classes!)
  const candidateSelector = [
    'header', 'nav', 'main', 'aside', 'footer', 'article', 'section', 'form', 'dialog',
    'h1', 'h2', 'h3', 'button', 'a[href]', 'input', 'select', 'textarea',
    '[role]', '[id]', '[aria-label]', '[data-testid]', '[data-test]', '[data-cy]',
    '[data-slot]', '[data-id]', '[tabindex]',
  ].join(', ');

  function collectDeep(sel) {
    let out = [];
    try {
      if (api && typeof api.querySelectorAllDeep === 'function') {
        out = api.querySelectorAllDeep(sel);
      } else {
        out = Array.from(document.querySelectorAll(sel));
        for (const host of shadowHostsSet) {
          if (host.shadowRoot && host.shadowRoot.querySelectorAll) {
            try {
              const inside = host.shadowRoot.querySelectorAll(sel);
              for (const n of inside) out.push(n);
            } catch {}
          }
        }
      }
    } catch {
      try { out = Array.from(document.querySelectorAll(sel)); } catch {}
    }
    return out;
  }

  const rawNodes = collectDeep(candidateSelector);

  // Discover visible large containers/cards/banners (rect.height >= 40) and sticky/fixed elements generically
  // across light DOM and open/closed shadow roots without relying on any hardcoded class names.
  const genericContainers = collectDeep('div, figure, li, span');
  const maxContainerScan = Math.min(genericContainers.length, 600);
  for (let i = 0; i < maxContainerScan; i++) {
    const el = genericContainers[i];
    if (!el || el.nodeType !== 1) continue;
    const tag = String(el.tagName || '').toUpperCase();
    if (!tag || INTERNAL_TAGS.has(tag) || tag.startsWith('SLIVERBACK-')) continue;
    try {
      const cs = window.getComputedStyle(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.02) continue;
      const pos = String(cs.position || '').toLowerCase();
      const isStickyOrFixed = pos === 'fixed' || pos === 'sticky';
      const r = el.getBoundingClientRect();
      const inShadow = Boolean(el.getRootNode && el.getRootNode() instanceof ShadowRoot);
      const isLargeVisible = r.height >= 40 && r.width >= 80;
      const hasDataAttr = Boolean(el.attributes && Array.from(el.attributes).some((a) => a && a.name && a.name.startsWith('data-')));
      if (isStickyOrFixed || isLargeVisible || hasDataAttr || (inShadow && r.height >= 16 && r.width >= 40)) {
        rawNodes.push(el);
      }
    } catch {}
  }

  // Also include custom element hosts explicitly so closed shadow component tags appear
  for (const host of shadowHostsSet) {
    rawNodes.push(host);
  }

  const seen = new Set();
  const scored = [];
  let orderIdx = 0;

  for (const el of rawNodes) {
    if (!el || el.nodeType !== 1 || seen.has(el)) continue;
    seen.add(el);
    const tag = String(el.tagName || '').toUpperCase();
    if (!tag || INTERNAL_TAGS.has(tag) || tag.startsWith('SLIVERBACK-')) continue;
    if (el.getAttribute && el.getAttribute('type') === 'hidden') continue;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') continue;

    const visible = isElementVisible(el);
    const interactive = isElementInteractive(el);
    const role = inferRole(el);
    const semanticAttrs = extractSemanticAttrs(el);
    const hasSemanticAnchor = Boolean(
      semanticAttrs.id || semanticAttrs.testid || semanticAttrs.slot ||
      semanticAttrs.dataPromoted || semanticAttrs.ariaLabel || semanticAttrs.name ||
      role || tag.includes('-')
    );

    let rect = [0, 0, 0, 0];
    let isStickyOrFixed = false;
    try {
      const r = el.getBoundingClientRect();
      rect = [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
      const cs = window.getComputedStyle(el);
      const pos = cs ? String(cs.position || '').toLowerCase() : '';
      isStickyOrFixed = pos === 'fixed' || pos === 'sticky';
    } catch {}

    const isLargeVisibleBox = visible && rect[3] >= 40 && rect[2] >= 80;
    const inShadow = Boolean(el.getRootNode && el.getRootNode() instanceof ShadowRoot);

    // Keep visible high-signal elements, or interactive/semantic/landmark elements even if currently hidden (useful for post_observation)
    if (!visible && !interactive && !hasSemanticAnchor && !LANDMARK_TAGS.has(tag)) continue;

    const accessibleName = computeAccessibleName(el);

    // Generic production-realistic priority ordering:
    // visible elements, interactive controls, sticky/fixed overlays/headers, semantic anchors,
    // landmarks/headings, large visible containers/banners (rect.height >= 40), and shadow DOM nodes.
    let priority = 0;
    if (visible) priority += 40;
    if (interactive) priority += 25;
    if (isStickyOrFixed) priority += 22;
    if (hasSemanticAnchor) priority += 20;
    if (LANDMARK_TAGS.has(tag)) priority += 15;
    if (isLargeVisibleBox) priority += 12;
    if (inShadow) priority += 8;

    scored.push({
      priority,
      order: orderIdx++,
      record: {
        tag: tag.toLowerCase(),
        role,
        accessibleName,
        visible,
        interactive,
        rect,
        semanticAttrs,
        ...(isStickyOrFixed ? { stickyOrFixed: true } : {}),
        ...(inShadow ? { inShadow: true } : {}),
      },
    });
  }

  // Sort stably: prioritize visible high-signal elements while preserving document order among ties
  scored.sort((a, b) => (b.priority - a.priority) || (a.order - b.order));
  const elements = scored.slice(0, maxElements).map((s) => s.record);

  const diag = readDiagnosticsObj() || {};
  const pageConsoleErrors = [];
  try {
    const xrayWin = typeof window !== 'undefined' ? window.wrappedJSObject : null;
    const rawErrs = (xrayWin && Array.isArray(xrayWin.__v3ConsoleErrors) ? Array.from(xrayWin.__v3ConsoleErrors) : null)
      || (typeof window !== 'undefined' && Array.isArray(window.__v3ConsoleErrors) ? window.__v3ConsoleErrors : []);
    for (const e of rawErrs) pageConsoleErrors.push(safeStr(e, 180));
  } catch {}

  const diagErrors = Array.isArray(diag.errors) ? diag.errors.map((e) => safeStr(e, 180)) : [];
  const consoleErrors = Array.from(new Set(pageConsoleErrors.concat(diagErrors))).slice(0, 20);
  const zeroMatchSelectors = Array.isArray(diag.zeroMatchSelectors)
    ? diag.zeroMatchSelectors.map((s) => safeStr(s, 100)).filter(Boolean).slice(0, 20)
    : [];
  const activeRuleIds = Array.isArray(diag.activeRuleIds)
    ? diag.activeRuleIds.map((r) => safeStr(r, 80)).filter(Boolean).slice(0, 30)
    : [];

  let hydrationErrors = 0;
  try {
    const xrayWin = typeof window !== 'undefined' ? window.wrappedJSObject : null;
    hydrationErrors = Number((xrayWin && xrayWin.__hydrationErrors) || (typeof window !== 'undefined' && window.__hydrationErrors) || 0) || 0;
  } catch {}

  const loc = typeof window !== 'undefined' && window.location ? window.location : {};
  const vw = Math.round(Number(document.documentElement?.clientWidth || window.innerWidth || 0));
  const horizontalOverflowPx = Math.max(0, Math.round(Number((document.documentElement?.scrollWidth || vw) - vw)));
  const shadowHostSummaries = [];
  for (const host of shadowHostsSet) {
    if (shadowHostSummaries.length >= 12) break;
    const parts = host.shadowRoot
      ? Array.from(host.shadowRoot.querySelectorAll('[part]')).map((p) => safeStr(p.getAttribute('part'), 32)).filter(Boolean).slice(0, 8)
      : [];
    const innerSelSet = new Set();
    if (host.shadowRoot) {
      try {
        for (const innerEl of host.shadowRoot.querySelectorAll('*')) {
          if (innerSelSet.size >= 8) break;
          const itag = String(innerEl.tagName || '').toLowerCase();
          if (!itag || itag === 'style' || itag === 'slot' || itag === 'script') continue;
          const itid = safeStr(innerEl.getAttribute && innerEl.getAttribute('data-testid'), 40);
          const ipart = safeStr(innerEl.getAttribute && innerEl.getAttribute('part'), 32);
          const iid = safeStr(innerEl.id, 32);
          const icls = Array.from(innerEl.classList || []).find((c) => c && !isHashedClass(c));
          if (itid) innerSelSet.add('[data-testid="' + itid + '"]');
          else if (ipart) innerSelSet.add(itag + '[part="' + ipart + '"]');
          else if (iid) innerSelSet.add(itag + '#' + iid);
          else if (icls) innerSelSet.add(itag + '.' + icls);
        }
      } catch {}
    }
    const innerSelectors = Array.from(innerSelSet);
    shadowHostSummaries.push({
      tag: String(host.tagName || '').toLowerCase(),
      id: safeStr(host.id, 32) || undefined,
      parts,
      ...(innerSelectors.length ? { innerSelectors } : {}),
    });
  }
  let visualHealth = null;
  if (api && typeof api.runVisualHealthAudit === 'function') {
    try {
      const rawVh = api.runVisualHealthAudit();
      if (rawVh) {
        const xrayWin = typeof window !== 'undefined' ? window.wrappedJSObject : null;
        visualHealth = (xrayWin && xrayWin.JSON && typeof xrayWin.JSON.stringify === 'function')
          ? JSON.parse(xrayWin.JSON.stringify(rawVh))
          : JSON.parse(JSON.stringify(rawVh));
      }
    } catch {}
  }
  return {
    schema_version: 'browser_observation_v1',
    route: {
      pathname: safeStr(loc.pathname || '/', 160),
      hash: safeStr(loc.hash || '', 80),
      title: safeStr(typeof document !== 'undefined' ? document.title : '', 120),
      origin: safeStr(loc.origin || '', 120),
    },
    viewport: {
      width: vw,
      height: Math.round(Number(window.innerHeight || 0)),
      scrollY: Math.round(Number(window.scrollY || window.pageYOffset || 0)),
      horizontalOverflowPx,
    },
    frames: {
      iframeCount,
      shadowHostCount: shadowHostsSet.size,
      shadowHosts: shadowHostSummaries,
    },
    elements,
    activeRuleIds,
    visualHealth,
    liveDiagnostics: {
      zeroMatchSelectors,
      consoleErrors,
      hydrationErrors,
    },
  };
})`;

/**
 * Format a structured observation object into a concise, high-signal prompt string
 * (default budget: maxChars = 4200, maxElements = 60).
 */
export function formatObservationForPrompt(obs, { maxChars = 4200, maxElements = 60 } = {}) {
  if (!obs || typeof obs !== 'object') return '';
  const limitChars = Math.max(200, Number(maxChars) || 4200);
  const limitEls = Math.max(1, Number(maxElements) || 60);

  const route = obs.route || {};
  const viewport = obs.viewport || {};
  const frames = obs.frames || {};
  const diag = obs.liveDiagnostics || {};
  const activeRules = Array.isArray(obs.activeRuleIds) ? obs.activeRuleIds : [];

  const headerLines = [
    `Route: ${route.origin || ''}${route.pathname || '/'}${route.hash || ''} | Title: ${JSON.stringify(String(route.title || ''))}`,
    `Viewport: ${viewport.width || 0}x${viewport.height || 0} scrollY=${viewport.scrollY || 0} overflowX=${viewport.horizontalOverflowPx || 0}px | Frames: iframes=${frames.iframeCount || 0} shadowHosts=${frames.shadowHostCount || 0}`,
  ];
  if (Array.isArray(frames.shadowHosts) && frames.shadowHosts.length) {
    const shTxt = frames.shadowHosts
      .slice(0, 8)
      .map((h) => {
        const p = h.parts && h.parts.length ? `::part(${h.parts.join(',')})` : '';
        const ins = h.innerSelectors && h.innerSelectors.length ? `{${h.innerSelectors.slice(0, 5).join(',')}}` : '';
        return `${h.tag}${p}${ins}`;
      })
      .join(', ');
    headerLines.push(`ShadowHosts: ${shTxt}`);
  }
  if (obs.visualHealth && obs.visualHealth.needs_visual_repair) {
    headerLines.push(
      `VisualHealth: needs_visual_repair=true overflow=${obs.visualHealth.horizontal_overflow_px || 0}px contrastFails=${obs.visualHealth.contrast_failure_count || 0} invertHack=${Boolean(obs.visualHealth.invert_hack_detected)}`
    );
  }

  const diagParts = [];
  if (activeRules.length) diagParts.push(`activeRules=[${activeRules.slice(0, 12).join(', ')}]`);
  if (Array.isArray(diag.zeroMatchSelectors) && diag.zeroMatchSelectors.length) {
    diagParts.push(`zeroMatch=[${diag.zeroMatchSelectors.slice(0, 8).join(', ')}]`);
  }
  if (Array.isArray(diag.consoleErrors) && diag.consoleErrors.length) {
    diagParts.push(`consoleErrors=${diag.consoleErrors.length}`);
  }
  if (Number(diag.hydrationErrors || 0) > 0) {
    diagParts.push(`hydrationErrors=${Number(diag.hydrationErrors)}`);
  }
  if (diagParts.length) {
    headerLines.push(`Diagnostics: ${diagParts.join(' | ')}`);
  }

  headerLines.push('Elements:');

  const lines = [...headerLines];
  let totalLen = lines.join('\n').length;

  const elements = Array.isArray(obs.elements) ? obs.elements.slice(0, limitEls) : [];
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    const sa = el.semanticAttrs || {};
    let desc = String(el.tag || 'div').toLowerCase();
    if (sa.id) desc += `#${String(sa.id).slice(0, 36)}`;

    if (Array.isArray(sa.classes) && sa.classes.length) {
      const cleanCls = sa.classes.filter((c) => !isHashedCssClass(c)).slice(0, 2);
      if (cleanCls.length) desc += cleanCls.map((c) => `.${c}`).join('');
    }

    const attrs = [];
    if (el.role) attrs.push(`role="${el.role}"`);
    if (sa.testid) attrs.push(`data-testid="${sa.testid}"`);
    if (sa.part) attrs.push(`part="${sa.part}"`);
    if (sa.slot) attrs.push(`data-slot="${sa.slot}"`);
    if (sa.dataPromoted) attrs.push(`data-flag="${sa.dataPromoted}"`);
    if (sa.name) attrs.push(`name="${sa.name}"`);
    if (sa.type) attrs.push(`type="${sa.type}"`);
    if (sa.ariaLabel) attrs.push(`aria-label="${String(sa.ariaLabel).slice(0, 44)}"`);
    if (sa.inlineStyle) attrs.push(`style="${String(sa.inlineStyle).slice(0, 60)}"`);
    if (attrs.length) desc += `[${attrs.join(' ')}]`;

    const flags = [];
    if (el.visible === false) flags.push('hidden');
    if (el.interactive) flags.push('interactive');
    if (el.stickyOrFixed) flags.push('sticky');
    if (el.inShadow) flags.push('shadow');
    if (flags.length) desc += ` (${flags.join(',')})`;

    if (Array.isArray(el.rect) && el.rect.length === 4) {
      desc += ` @[${el.rect[0]},${el.rect[1]},${el.rect[2]}x${el.rect[3]}]`;
    }

    const name = String(el.accessibleName || '').replace(/\s+/g, ' ').trim().slice(0, 64);
    if (name) desc += ` "${name}"`;

    if (totalLen + desc.length + 1 > limitChars) break;
    lines.push(desc);
    totalLen += desc.length + 1;
  }

  return lines.join('\n').slice(0, limitChars);
}

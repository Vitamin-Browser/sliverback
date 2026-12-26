/**
 * Sliverback observation core: the one browser-side implementation of the structured page
 * observation (`browser_observation_v1`): what is collected from the page (route, viewport,
 * frames and shadow hosts, scored element snapshots with roles, accessible names, semantic
 * attributes and ids, runtime diagnostics, visual health), accessibility auditing, and how
 * observations are formatted for a prompt.
 *
 * It is a plain classic script with no imports, so it loads the same way everywhere:
 *   - Content scripts: list it before the script that uses it in `content_scripts[].js`, or inject
 *     it first with `tabs.executeScript({ file })` / `scripting.executeScript({ files })`
 *   - Node (the `sliverback/observation` export): `src/browser_observation_collector.mjs` reads
 *     this file and builds `COLLECT_OBSERVATION_PAGE_FN_SOURCE` from its text, so CDP
 *     `Runtime.evaluate` and WebDriver BiDi `script.evaluate` run exactly this code
 *   - ES module / vm tests: import or evaluate the file for its side effect, then read the namespace
 * and publishes one frozen namespace, `globalThis.SliverbackObservationCore`. Nothing here touches
 * extension APIs; it only reads the page it runs in.
 *
 * Downstream extensions copy this file from the `sliverback/observation-core` package export at
 * build time instead of forking it. Product-specific behaviour is passed in as `collectBrowserObservation`
 * options (`internalTagPrefixes`, `internalSelector`, `extraSelectors`, `diagnostics`), never by editing
 * this file.
 */
(() => {
  'use strict';

  const SCHEMA_VERSION = 'browser_observation_v1';

  // Emotion / StyleX / CSS-Modules / styled-components hashed class names carry no meaning.
  const HASHED_CSS_CLASS_PATTERNS = Object.freeze([
    /^css-[a-z0-9]{5,}$/i,
    /^_[a-zA-Z0-9]{4,}_$/,
    /^x[0-9a-z]{6,}$/,
    /^sc-[a-zA-Z]{5,}$/,
    /^[A-Za-z]+_[a-zA-Z0-9]+__[a-zA-Z0-9]{4,}$/,
    /^[a-z]{1,3}-[0-9a-f]{6,}$/i,
  ]);

  function isHashedCssClass(cls) {
    const s = String(cls || '').trim();
    if (!s || s.length > 48) return true;
    for (let i = 0; i < HASHED_CSS_CLASS_PATTERNS.length; i++) {
      if (HASHED_CSS_CLASS_PATTERNS[i].test(s)) return true;
    }
    return false;
  }

  /** Whitespace-collapsed, trimmed string, optionally cut to `maxLen`. */
  function safeStr(val, maxLen) {
    const s = String(val == null ? '' : val).replace(/\s+/g, ' ').trim();
    return maxLen ? s.slice(0, maxLen) : s;
  }

  // ---- Page-world runtime access (`window.__sliverback`, injected by the Sliverback runtime) ----
  // A Firefox content script lives in an isolated world: the page's globals are only reachable
  // through `window.wrappedJSObject`, and page objects must be JSON-cloned to cross the boundary.

  function xrayWindow() {
    try {
      return typeof window !== 'undefined' && window.wrappedJSObject ? window.wrappedJSObject : null;
    } catch {
      return null;
    }
  }

  function readSliverbackApi() {
    try {
      const x = xrayWindow();
      if (x && x.__sliverback) return x.__sliverback;
    } catch {}
    try {
      if (typeof window !== 'undefined' && window.__sliverback) return window.__sliverback;
    } catch {}
    return null;
  }

  function clonePageValue(raw) {
    const x = xrayWindow();
    const json = x && x.JSON && typeof x.JSON.stringify === 'function' ? x.JSON : JSON;
    const serialized = json.stringify(raw);
    return serialized ? JSON.parse(serialized) : null;
  }

  /** Synchronous `__sliverback.getDiagnostics()` as a plain object, or null. */
  function readDiagnostics() {
    const candidates = [];
    try {
      const x = xrayWindow();
      if (x && x.__sliverback) candidates.push(x.__sliverback);
    } catch {}
    try {
      if (typeof window !== 'undefined' && window.__sliverback) candidates.push(window.__sliverback);
    } catch {}
    for (const api of candidates) {
      if (!api || typeof api.getDiagnostics !== 'function') continue;
      try {
        const raw = api.getDiagnostics();
        if (raw) {
          const plain = clonePageValue(raw);
          if (plain) return plain;
        }
      } catch {}
    }
    return null;
  }

  /**
   * `readDiagnostics()`, then a `postMessage` round trip (`__sliverback_diag_req` ->
   * `__sliverback_diag_reply`, answered by a page-world responder) for isolated worlds that cannot
   * reach the API directly. Resolves null after `timeoutMs`.
   */
  async function readPageDiagnostics({ timeoutMs = 250 } = {}) {
    const direct = readDiagnostics();
    if (direct) return direct;
    if (typeof window === 'undefined' || typeof window.postMessage !== 'function') return null;
    return new Promise((resolve) => {
      const reqId = `diag_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const timer = setTimeout(() => {
        window.removeEventListener('message', onReply);
        resolve(null);
      }, timeoutMs);
      function onReply(ev) {
        if (ev.source !== window) return;
        const d = ev.data;
        if (!d || d.__sliverback_diag_reply !== true || d.reqId !== reqId) return;
        clearTimeout(timer);
        window.removeEventListener('message', onReply);
        resolve(d.diagnostics || null);
      }
      window.addEventListener('message', onReply);
      try {
        window.postMessage({ __sliverback_diag_req: true, reqId }, '*');
      } catch {
        clearTimeout(timer);
        window.removeEventListener('message', onReply);
        resolve(null);
      }
    });
  }

  // ---- Element facts ----

  const INTERNAL_TAGS = new Set(['SLIVERBACK-PORTAL', 'SLIVERBACK-ALERT', 'SLIVERBACK-MODAL', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'META', 'LINK', 'HEAD', 'TITLE', 'BR', 'HR']);
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'DETAILS']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'option', 'textbox', 'combobox', 'searchbox', 'slider', 'spinbutton']);
  const LANDMARK_TAGS = new Set(['MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'ARTICLE', 'SECTION', 'FORM', 'H1', 'H2', 'H3', 'DIALOG', 'TABLE']);
  const LANDMARK_ROLES = new Set(['banner', 'navigation', 'main', 'complementary', 'contentinfo', 'dialog', 'alertdialog', 'alert', 'form', 'search', 'table']);

  // High-signal `data-*` attribute suffixes prioritized during extraction and prompt rendering.
  const PRIORITY_DATA_KEYS = Object.freeze([
    'thread-id', 'clutter', 'col', 'status', 'item-id', 'row-id',
    'promoted', 'ad-slot', 'upsell', 'category', 'id', 'kind', 'type', 'state', 'action', 'key',
  ]);
  const PRIORITY_DATA_INDEX = new Map(PRIORITY_DATA_KEYS.map((k, i) => [k, i]));

  // Generic structural/semantic/interactive selectors; product-specific ones come in via `extraSelectors`.
  const CANDIDATE_SELECTORS = Object.freeze([
    'header', 'nav', 'main', 'aside', 'footer', 'article', 'section', 'form', 'dialog',
    'table', 'tr',
    'h1', 'h2', 'h3', 'button', 'a[href]', 'input', 'select', 'textarea',
    '[role]', '[role="dialog"]', '[role="alert"]',
    '[id]', '[aria-label]', '[data-testid]', '[data-test]', '[data-cy]',
    '[data-thread-id]', '[data-clutter]', '[data-col]',
    '[data-slot]', '[data-id]', '[tabindex]',
  ]);

  function escapeCssAttrVal(val) {
    return String(val || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function escapeCssIdent(val) {
    const str = String(val || '');
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return str.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  }

  function isAutoGeneratedId(id) {
    const s = String(id || '').trim();
    if (!s || s.length > 64) return true;
    if (/^:r[0-9a-z]+:$/i.test(s)) return true;
    if (/^(?:ember|react|mui|radix|headlessui|chakra)[-_:]?[0-9a-f]{3,}$/i.test(s)) return true;
    if (/^(?::r|radix-|headlessui-|react-|ember\d|mui-)|\d{4,}/i.test(s)) return true;
    if (isHashedCssClass(s)) return true;
    return false;
  }

  function safeQueryCount(selector) {
    try {
      return document.querySelectorAll(selector).length;
    } catch {
      return 0;
    }
  }

  // The element's first `maxCount` class names that are not build-hashed (stable enough for a selector).
  function getCleanClasses(el, maxCount = 2) {
    const out = [];
    if (!el || !el.classList) return out;
    for (let i = 0; i < el.classList.length && out.length < maxCount; i++) {
      const c = String(el.classList[i] || '').trim();
      if (c && !isHashedCssClass(c)) out.push(c);
    }
    return out;
  }

  function computeCompactSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    const tag = String(el.tagName || 'div').toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-cy']) {
      const val = safeStr(el.getAttribute && el.getAttribute(attr), 64);
      if (val) {
        const sel = `[${attr}="${escapeCssAttrVal(val)}"]`;
        if (safeQueryCount(sel) === 1) return sel;
        const tagged = `${tag}${sel}`;
        if (safeQueryCount(tagged) === 1) return tagged;
      }
    }
    const id = safeStr(el.id, 64);
    if (id && !isAutoGeneratedId(id)) {
      const idSel = `#${escapeCssIdent(id)}`;
      if (safeQueryCount(idSel) === 1) return idSel;
      return `${tag}${idSel}`;
    }
    const ariaLabel = safeStr(el.getAttribute && el.getAttribute('aria-label'), 64);
    if (ariaLabel) {
      const sel = `${tag}[aria-label="${escapeCssAttrVal(ariaLabel)}"]`;
      if (safeQueryCount(sel) === 1) return sel;
    }
    if (tag === 'a') {
      const rawHref = safeStr(el.getAttribute && el.getAttribute('href'), 140);
      if (rawHref && rawHref !== '#' && rawHref !== '/' && !/^javascript:/i.test(rawHref)) {
        try {
          const u = new URL(rawHref, (typeof window !== 'undefined' && window.location && window.location.href) || 'https://example.invalid/');
          const cue = `${u.pathname}${u.search}`;
          if (cue.length > 1 && cue.length <= 120) {
            const hrefSel = `a[href$="${escapeCssAttrVal(cue)}"]`;
            if (safeQueryCount(hrefSel) === 1) return hrefSel;
          }
        } catch {}
      }
    }
    const cleanCls = getCleanClasses(el, 2);
    if (cleanCls.length) {
      return `${tag}${cleanCls.map((c) => `.${escapeCssIdent(c)}`).join('')}`;
    }
    const role = safeStr(el.getAttribute && el.getAttribute('role'), 32);
    if (role) return `${tag}[role="${escapeCssAttrVal(role)}"]`;
    return tag;
  }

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
    if (tag === 'dialog') return 'dialog';
    if (tag === 'table') return 'table';
    if (tag === 'tr') return 'row';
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

  const SECRET_FIELD_SELECTOR = 'input[type="password" i],[autocomplete*="cc-" i],[autocomplete*="-password" i],[autocomplete="one-time-code" i],[data-sliverback-redact],[data-sensitive]';

  function isSecretFieldEl(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (typeof el.matches === 'function' && el.matches(SECRET_FIELD_SELECTOR)) return true;
      if (typeof el.closest === 'function' && el.closest(SECRET_FIELD_SELECTOR)) return true;
    } catch {}
    return false;
  }

  /** aria-label > aria-labelledby > `<label for>` > placeholder/title (fields) > alt > own text > title. */
  function computeAccessibleName(el) {
    if (!el || el.nodeType !== 1) return '';
    const secret = isSecretFieldEl(el);
    const ariaLabel = safeStr(el.getAttribute && el.getAttribute('aria-label'), 96);
    if (ariaLabel) return ariaLabel;
    const labelledBy = safeStr(el.getAttribute && el.getAttribute('aria-labelledby'), 64);
    if (labelledBy && document.getElementById) {
      const parts = labelledBy.split(/\s+/).map((id) => {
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
      if (secret) return '';
    }
    if (secret) return '';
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
    const rawDataEntries = [];
    if (el.attributes) {
      for (let i = 0; i < el.attributes.length; i++) {
        const a = el.attributes[i];
        if (!a || !a.name || !a.name.startsWith('data-') || a.name === 'data-testid') continue;
        const val = safeStr(a.value, 32);
        if (val) {
          const suffix = a.name.slice(5);
          const rank = PRIORITY_DATA_INDEX.has(suffix) ? PRIORITY_DATA_INDEX.get(suffix) : 100 + i;
          rawDataEntries.push({ suffix, val, rank });
        }
      }
    }
    rawDataEntries.sort((a, b) => a.rank - b.rank);
    const dataAttrs = {};
    let dataCount = 0;
    for (let i = 0; i < rawDataEntries.length && dataCount < 6; i++) {
      dataAttrs[rawDataEntries[i].suffix] = rawDataEntries[i].val;
      dataCount++;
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
        if (!isHashedCssClass(c)) cleanClasses.push(c.slice(0, 32));
      }
      if (cleanClasses.length) attrs.classes = cleanClasses;
    }
    return attrs;
  }

  function isInShadowRoot(el) {
    try {
      const root = el.getRootNode && el.getRootNode();
      return Boolean(root && root.nodeType === 11 && root.host);
    } catch {
      return false;
    }
  }

  // ---- Anti-starvation deduplication for repeated identical sibling elements ----

  const DEDUP_KEEP_LIMIT = 3;

  function computeDedupSignature(rec) {
    if (!rec || typeof rec !== 'object') return null;
    const tag = String(rec.tag || 'div').toLowerCase();
    const role = String(rec.role || '').toLowerCase();
    const sa = rec.semanticAttrs || {};

    // Never collapse landmarks, dialogs, alerts, tables, sticky overlays, or custom shadow hosts
    if (LANDMARK_TAGS.has(tag.toUpperCase()) || LANDMARK_ROLES.has(role) || tag.includes('-') || rec.stickyOrFixed) {
      return null;
    }

    // Never collapse elements with a non-numeric unique semantic ID (e.g., #ledger-scroll, #upsell-banner)
    const rawId = sa.id ? String(sa.id).trim() : '';
    if (rawId && !/\d+$/.test(rawId)) {
      return null;
    }

    const cleanClasses = Array.isArray(sa.classes)
      ? sa.classes.filter((c) => !isHashedCssClass(c)).slice(0, 2)
      : [];
    const dataKeys = sa.data && typeof sa.data === 'object'
      ? Object.keys(sa.data).sort().slice(0, 3).join(',')
      : '';
    const normId = rawId ? rawId.replace(/\d+/g, '#') : '';
    const normTid = sa.testid ? String(sa.testid).replace(/\d+/g, '#') : '';
    const shadowFlag = rec.inShadow ? '1' : '0';

    // Repeated table rows / list items / options collapse by structural shape even when each row has unique text
    if (tag === 'tr' || tag === 'li' || role === 'row' || role === 'listitem' || role === 'option') {
      return {
        key: `row|${tag}|${role}|${cleanClasses.join('.')}|${normId}|${normTid}|${dataKeys}|${shadowFlag}`,
        label: `${tag}${cleanClasses.length ? '.' + cleanClasses.join('.') : ''}`,
      };
    }

    // Repeated sibling controls/cards (e.g., 40 `button.inspect-row-btn` with "Inspect" or "Inspect #1")
    const normName = safeStr(rec.accessibleName || '', 48).toLowerCase().replace(/\d+/g, '#');
    return {
      key: `el|${tag}|${role}|${cleanClasses.join('.')}|${normId}|${normTid}|${sa.slot || ''}|${sa.part || ''}|${dataKeys}|${normName}|${shadowFlag}`,
      label: `${tag}${cleanClasses.length ? '.' + cleanClasses.join('.') : ''}`,
    };
  }

  // ---- Collector ----

  /**
   * Collect one `browser_observation_v1` object from the current document. Options (all optional,
   * all JSON-serializable except `diagnostics`' value, so the same call works over CDP/BiDi):
   *   - `maxElements`: element cap, 1..120 (default 60)
   *   - `diagnostics`: an already-read `getDiagnostics()` object (e.g. from `readPageDiagnostics()`);
   *     when given (even null) the synchronous page read is skipped
   *   - `internalTagPrefixes`: tag-name prefixes (e.g. `['MYAPP-']`) of the embedder's own overlay
   *     hosts, excluded from elements and shadow-host counts
   *   - `internalSelector`: CSS selector matching the embedder's own injected elements, excluded
   *   - `extraSelectors`: additional candidate selectors for product-specific hooks
   */
  function collectBrowserObservation(opts) {
    opts = opts || {};
    const maxElements = Math.max(1, Math.min(120, Number(opts.maxElements) || 60));
    const internalPrefixes = (Array.isArray(opts.internalTagPrefixes) ? opts.internalTagPrefixes : [])
      .map((p) => String(p || '').toUpperCase()).filter(Boolean);
    const internalSelector = typeof opts.internalSelector === 'string' ? opts.internalSelector : '';
    const isInternalTag = (tag) => INTERNAL_TAGS.has(tag) || internalPrefixes.some((p) => tag.startsWith(p));
    const isInternalElement = (el) => {
      if (!internalSelector) return false;
      try { return Boolean(el.matches && el.matches(internalSelector)); } catch { return false; }
    };

    // Count iframes and shadow hosts (open shadowRoot, and custom elements that may own a closed one)
    let iframeCount = 0;
    try { iframeCount = document.querySelectorAll('iframe').length; } catch {}

    const shadowHostsSet = new Set();
    try {
      const allDom = document.querySelectorAll('*');
      for (let i = 0; i < allDom.length; i++) {
        const el = allDom[i];
        const tag = String(el.tagName || '').toUpperCase();
        if (isInternalTag(tag)) continue;
        if (el.shadowRoot || tag.includes('-')) shadowHostsSet.add(el);
      }
    } catch {}

    const api = readSliverbackApi();
    const extraSelectors = (Array.isArray(opts.extraSelectors) ? opts.extraSelectors : [])
      .map((s) => String(s || '').trim()).filter((s) => {
        if (!s) return false;
        try { document.querySelector(s); return true; } catch { return false; }
      });
    const candidateSelector = CANDIDATE_SELECTORS.concat(extraSelectors).join(', ');

    function collectDeep(sel) {
      let out = [];
      try {
        if (api && typeof api.querySelectorAllDeep === 'function') {
          out = Array.from(api.querySelectorAllDeep(sel));
        } else {
          out = Array.from(document.querySelectorAll(sel));
          for (const host of shadowHostsSet) {
            if (host.shadowRoot && host.shadowRoot.querySelectorAll) {
              try {
                for (const n of host.shadowRoot.querySelectorAll(sel)) out.push(n);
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

    // Visible large containers/cards/banners (rect.height >= 40) and sticky/fixed elements, found
    // generically across light DOM and open/closed shadow roots without relying on class names.
    const genericContainers = collectDeep('div, figure, li, span');
    const maxContainerScan = Math.min(genericContainers.length, 600);
    for (let i = 0; i < maxContainerScan; i++) {
      const el = genericContainers[i];
      if (!el || el.nodeType !== 1) continue;
      const tag = String(el.tagName || '').toUpperCase();
      if (!tag || isInternalTag(tag) || tag.startsWith('SLIVERBACK-')) continue;
      try {
        const cs = window.getComputedStyle(el);
        if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.02) continue;
        const pos = String(cs.position || '').toLowerCase();
        const isStickyOrFixed = pos === 'fixed' || pos === 'sticky';
        const r = el.getBoundingClientRect();
        const inShadow = isInShadowRoot(el);
        const isLargeVisible = r.height >= 40 && r.width >= 80;
        const hasDataAttr = Boolean(el.attributes && Array.from(el.attributes).some((a) => a && a.name && a.name.startsWith('data-')));
        if (isStickyOrFixed || isLargeVisible || hasDataAttr || (inShadow && r.height >= 16 && r.width >= 40)) {
          rawNodes.push(el);
        }
      } catch {}
    }

    // Custom element hosts explicitly, so closed shadow component tags appear
    for (const host of shadowHostsSet) rawNodes.push(host);

    const seen = new Set();
    const scored = [];
    let orderIdx = 0;

    for (const el of rawNodes) {
      if (!el || el.nodeType !== 1 || seen.has(el)) continue;
      seen.add(el);
      const tag = String(el.tagName || '').toUpperCase();
      if (!tag || isInternalTag(tag) || tag.startsWith('SLIVERBACK-')) continue;
      if (isInternalElement(el)) continue;
      if (el.getAttribute && el.getAttribute('type') === 'hidden') continue;
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') continue;

      const visible = isElementVisible(el);
      const interactive = isElementInteractive(el);
      const role = inferRole(el);
      const semanticAttrs = extractSemanticAttrs(el);
      const hasSemanticAnchor = Boolean(
        semanticAttrs.id || semanticAttrs.testid || semanticAttrs.slot ||
        semanticAttrs.dataPromoted || semanticAttrs.ariaLabel || semanticAttrs.name ||
        semanticAttrs.data || role || tag.includes('-')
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
      const inShadow = isInShadowRoot(el);

      // Keep visible high-signal elements, or interactive/semantic/landmark elements even if currently hidden
      if (!visible && !interactive && !hasSemanticAnchor && !LANDMARK_TAGS.has(tag)) continue;

      const accessibleName = computeAccessibleName(el);

      // Priority: visible, interactive controls, sticky/fixed overlays/headers, semantic anchors,
      // landmarks/headings/dialogs/alerts, large visible containers/banners, and shadow DOM nodes.
      let priority = 0;
      if (visible) priority += 40;
      if (interactive) priority += 25;
      if (isStickyOrFixed) priority += 22;
      if (hasSemanticAnchor) priority += 20;
      if (LANDMARK_TAGS.has(tag) || LANDMARK_ROLES.has(role)) priority += 18;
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

    // Stable sort: highest-signal first, document order among ties
    scored.sort((a, b) => (b.priority - a.priority) || (a.order - b.order));

    // Anti-starvation cap: keep at most DEDUP_KEEP_LIMIT (3) representatives of any repeated
    // sibling group in the primary slice so landmarks, `#ledger-scroll`, upsell banners, dialogs,
    // and shadow hosts are NEVER starved out by dozens of identical rows or row buttons.
    const primary = [];
    const groupSeen = new Map(); // dedupKey -> { count, thirdRecord }
    for (const item of scored) {
      const sig = computeDedupSignature(item.record);
      if (!sig) {
        primary.push(item.record);
        continue;
      }
      let g = groupSeen.get(sig.key);
      if (!g) {
        g = { count: 0, thirdRecord: null };
        groupSeen.set(sig.key, g);
      }
      g.count++;
      if (g.count <= DEDUP_KEEP_LIMIT) {
        primary.push(item.record);
        if (g.count === DEDUP_KEEP_LIMIT) g.thirdRecord = item.record;
      } else if (g.thirdRecord) {
        g.thirdRecord.similarExtraCount = (g.thirdRecord.similarExtraCount || 0) + 1;
      }
    }
    const elements = primary.slice(0, maxElements);

    const diag = (opts.diagnostics !== undefined ? opts.diagnostics : readDiagnostics()) || {};
    const x = xrayWindow();
    const pageConsoleErrors = [];
    try {
      const rawErrs = (x && Array.isArray(x.__v3ConsoleErrors) ? Array.from(x.__v3ConsoleErrors) : null)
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
      hydrationErrors = Number((x && x.__hydrationErrors) || (typeof window !== 'undefined' && window.__hydrationErrors) || 0) || 0;
    } catch {}

    const loc = typeof window !== 'undefined' && window.location ? window.location : {};
    const vw = Math.round(Number(document.documentElement?.clientWidth || window.innerWidth || 0));
    const horizontalOverflowPx = Math.max(0, Math.round(Number((document.documentElement?.scrollWidth || vw) - vw)));

    // Detect horizontally overflowing containers/elements (e.g., wide tables, `#ledger-scroll`)
    const overflowingElements = [];
    const overflowSeenSel = new Set();
    try {
      const ovCandidates = document.querySelectorAll('div, section, main, table, aside, article, nav, header, footer, ul, pre');
      const maxOvScan = Math.min(ovCandidates.length, 400);
      for (let i = 0; i < maxOvScan && overflowingElements.length < 6; i++) {
        const el = ovCandidates[i];
        if (!el || el.nodeType !== 1) continue;
        const tag = String(el.tagName || '').toUpperCase();
        if (isInternalTag(tag) || isInternalElement(el)) continue;
        if (!isElementVisible(el)) continue;
        const sw = Number(el.scrollWidth || 0);
        const cw = Number(el.clientWidth || 0);
        const r = el.getBoundingClientRect();
        const internalOv = cw > 0 ? Math.round(sw - cw) : 0;
        const viewportOv = vw > 0 ? Math.round(r.right - vw) : 0;
        const overflowPx = Math.max(internalOv, viewportOv);
        if (overflowPx > 4) {
          const sel = computeCompactSelector(el);
          if (sel && !overflowSeenSel.has(sel)) {
            overflowSeenSel.add(sel);
            overflowingElements.push({
              selector: sel,
              overflowPx,
              scrollWidth: Math.round(sw),
              clientWidth: Math.round(cw),
            });
          }
        }
      }
    } catch {}

    const shadowHostSummaries = [];
    for (const host of shadowHostsSet) {
      if (shadowHostSummaries.length >= 12) break;
      const hostTag = String(host.tagName || '').toLowerCase();
      const hostId = safeStr(host.id, 32) || undefined;
      const hostTid = safeStr(host.getAttribute && host.getAttribute('data-testid'), 40);
      const hostCls = Array.from(host.classList || []).find((c) => c && !isHashedCssClass(c));
      const hostSelector = hostId
        ? `${hostTag}#${hostId}`
        : (hostTid ? `${hostTag}[data-testid="${hostTid}"]` : (hostCls ? `${hostTag}.${hostCls}` : hostTag));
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
            const icls = Array.from(innerEl.classList || []).find((c) => c && !isHashedCssClass(c));
            if (itid) innerSelSet.add('[data-testid="' + itid + '"]');
            else if (ipart) innerSelSet.add(itag + '[part="' + ipart + '"]');
            else if (iid) innerSelSet.add(itag + '#' + iid);
            else if (icls) innerSelSet.add(itag + '.' + icls);
          }
        } catch {}
      }
      const innerSelectors = Array.from(innerSelSet);
      shadowHostSummaries.push({
        tag: hostTag,
        id: hostId,
        hostSelector,
        parts,
        ...(innerSelectors.length ? { innerSelectors } : {}),
      });
    }

    let visualHealth = null;
    if (api && typeof api.runVisualHealthAudit === 'function') {
      try {
        visualHealth = clonePageValue(api.runVisualHealthAudit());
      } catch {}
    }

    return {
      schema_version: SCHEMA_VERSION,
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
        ...(overflowingElements.length ? { overflowingElements } : {}),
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
  }

  // ---- Canonical Accessibility Audit ----

  /**
   * Audit the current document for high-signal accessibility defects:
   *   1. Non-semantic clickable `<div>`/`<span>` missing role or keyboard tabindex
   *   2. Buttons (`<button>`, `[role="button"]`) missing accessible name
   *   3. Form inputs missing linked `<label>` or `aria-label`
   *   4. Content images missing `alt` attribute
   */
  function auditPageAccessibility(maxIssues = 25, opts = {}) {
    const issues = [];
    const cap = Math.max(1, Math.min(50, Number(maxIssues) || 25));
    const internalSelector = typeof opts?.internalSelector === 'string'
      ? opts.internalSelector
      : '[data-sliverback-internal="1"]';
    const isInternal = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = String(el.tagName || '').toUpperCase();
      if (INTERNAL_TAGS.has(tag) || tag.startsWith('SLIVERBACK-')) return true;
      if (internalSelector) {
        try { if (el.matches && el.matches(internalSelector)) return true; } catch {}
      }
      return false;
    };
    const push = (defect, el, detail) => {
      if (issues.length >= cap) return;
      const sel = computeCompactSelector(el) || String(el?.tagName || 'el').toLowerCase();
      issues.push({
        defect,
        tag: String(el?.tagName || '').toLowerCase(),
        selector: sel,
        detail: safeStr(detail, 140),
      });
    };
    try {
      // 1. Non-semantic clickable <div> / <span> missing role or keyboard tabindex
      for (const el of document.querySelectorAll('div[onclick], span[onclick], div.btn, span.btn, div.button, span.link')) {
        if (issues.length >= cap) break;
        if (isInternal(el)) continue;
        const role = (el.getAttribute('role') || '').trim().toLowerCase();
        const tabAttr = el.getAttribute('tabindex');
        const hasRole = role === 'button' || role === 'link';
        const focusable = tabAttr !== null && Number(tabAttr) >= 0;
        if (!hasRole || !focusable) {
          const defect = el.tagName.toLowerCase() === 'span' ? 'span_not_link' : 'div_not_button';
          push(defect, el, safeStr(el.innerText || el.textContent || 'clickable element', 80));
        }
      }
      // 2. Buttons with no accessible name (icon_no_name / img_no_alt)
      for (const btn of document.querySelectorAll('button, [role="button"]')) {
        if (issues.length >= cap) break;
        if (isInternal(btn)) continue;
        const name = computeAccessibleName(btn);
        if (!name) {
          const hasImg = Boolean(btn.querySelector('img'));
          push(hasImg ? 'img_no_alt' : 'icon_no_name', btn, hasImg ? 'Button image missing alt/aria-label' : 'Icon button missing aria-label');
        }
      }
      // 3. Form inputs missing linked label or aria-label
      for (const inp of document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select')) {
        if (issues.length >= cap) break;
        if (isInternal(inp)) continue;
        const hasAria = Boolean((inp.getAttribute('aria-label') || '').trim() || (inp.getAttribute('aria-labelledby') || '').trim());
        const id = (inp.getAttribute('id') || '').trim();
        const linkedLabel = id ? document.querySelector(`label[for="${escapeCssAttrVal(id)}"]`) : null;
        const wrappedLabel = typeof inp.closest === 'function' ? inp.closest('label') : null;
        if (!hasAria && !linkedLabel && !wrappedLabel) {
          const ph = (inp.getAttribute('placeholder') || '').trim();
          push(ph ? 'placeholder_only' : 'no_label', inp, ph ? `Placeholder only: "${ph}"` : 'Input missing accessible label');
        }
      }
      // 4. Content images missing alt attribute
      for (const img of document.querySelectorAll('img:not([alt])')) {
        if (issues.length >= cap) break;
        if (isInternal(img)) continue;
        if (img.getAttribute('aria-hidden') === 'true' || img.getAttribute('role') === 'presentation') continue;
        push('img_no_alt', img, safeStr(img.getAttribute('src') || 'image', 80));
      }
    } catch {}
    return { ok: true, count: issues.length, issues };
  }

  // ---- Prompt formatting ----

  /**
   * Format a structured observation object into a concise, high-signal prompt string
   * (default budget: maxChars = 4200, maxElements = 60).
   */
  function formatObservationForPrompt(obs, { maxChars = 4200, maxElements = 60 } = {}) {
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
    if (Array.isArray(viewport.overflowingElements) && viewport.overflowingElements.length) {
      const ovTxt = viewport.overflowingElements
        .slice(0, 6)
        .map((o) => `${o.selector}(+${o.overflowPx}px)`)
        .join(', ');
      headerLines.push(`Overflow: ${ovTxt}`);
    }
    if (Array.isArray(frames.shadowHosts) && frames.shadowHosts.length) {
      const shTxt = frames.shadowHosts
        .slice(0, 8)
        .map((h) => {
          const hostLabel = h.hostSelector || h.tag;
          const p = h.parts && h.parts.length ? `::part(${h.parts.join(',')})` : '';
          const ins = h.innerSelectors && h.innerSelectors.length ? `{${h.innerSelectors.slice(0, 5).join(',')}}` : '';
          return `${hostLabel}${p}${ins}`;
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

    const rawElements = Array.isArray(obs.elements) ? obs.elements : [];

    // Pre-pass: count total instances per repeated sibling group so we can keep 3 and summarize `(and N more similar)`
    // without letting repeated siblings consume element or char budget before landmarks/dialogs/banners.
    const groupTotals = new Map(); // dedupKey -> { total, label }
    for (const el of rawElements) {
      if (!el || typeof el !== 'object') continue;
      const sig = computeDedupSignature(el);
      if (!sig) continue;
      const cur = groupTotals.get(sig.key) || { total: 0, label: sig.label };
      cur.total += 1 + (Number(el.similarExtraCount) || 0);
      groupTotals.set(sig.key, cur);
    }

    const groupEmitted = new Map();
    let emittedCount = 0;

    for (const el of rawElements) {
      if (emittedCount >= limitEls) break;
      if (!el || typeof el !== 'object') continue;

      const sig = computeDedupSignature(el);
      let summaryAfter = '';
      if (sig) {
        const seenCnt = (groupEmitted.get(sig.key) || 0) + 1;
        groupEmitted.set(sig.key, seenCnt);
        if (seenCnt > DEDUP_KEEP_LIMIT) continue;
        if (seenCnt === DEDUP_KEEP_LIMIT) {
          const tot = groupTotals.get(sig.key)?.total || seenCnt;
          const extra = tot - DEDUP_KEEP_LIMIT;
          if (extra > 0) {
            summaryAfter = `... (and ${extra} more similar ${sig.label})`;
          }
        }
      }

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
      if (sa.data && typeof sa.data === 'object') {
        const dataKeys = Object.keys(sa.data)
          .filter((k) => {
            if (!k || k === 'testid') return false;
            if (k === 'slot' && sa.slot) return false;
            return true;
          })
          .sort((a, b) => {
            const ra = PRIORITY_DATA_INDEX.has(a) ? PRIORITY_DATA_INDEX.get(a) : 100;
            const rb = PRIORITY_DATA_INDEX.has(b) ? PRIORITY_DATA_INDEX.get(b) : 100;
            return ra - rb;
          })
          .slice(0, 4);
        for (const dk of dataKeys) {
          const dv = safeStr(sa.data[dk], 24);
          if (dv) attrs.push(`data-${dk}="${dv}"`);
        }
      }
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
      emittedCount++;

      if (summaryAfter && totalLen + summaryAfter.length + 1 <= limitChars) {
        lines.push(summaryAfter);
        totalLen += summaryAfter.length + 1;
      }
    }

    return lines.join('\n').slice(0, limitChars);
  }

  globalThis.SliverbackObservationCore = Object.freeze({
    SCHEMA_VERSION,
    HASHED_CSS_CLASS_PATTERNS,
    isHashedCssClass,
    safeStr,
    escapeCssAttrVal,
    escapeCssIdent,
    isAutoGeneratedId,
    safeQueryCount,
    getCleanClasses,
    computeAccessibleName,
    readDiagnostics,
    readPageDiagnostics,
    collectBrowserObservation,
    auditPageAccessibility,
    formatObservationForPrompt,
  });
})();

/**
 * Shared browser-extension agent bridge (`sliverback_agent_bridge.js`).
 *
 * Powers `tabs`, `tab <action>`, and `browser <api.method>` across Firefox (MV2/MV3) and
 * Chromium (MV3) extensions. External coding agents get full access to signed-in tabs unless
 * the user turns off `agentFullAccess` in extension storage. Private/incognito windows are
 * always excluded.
 *
 * Classic script (loaded via manifest `background.scripts` or `importScripts`), publishing
 * `globalThis.SliverbackAgentBridge`.
 */
(function initSliverbackAgentBridge(root) {
  'use strict';

  const MAX_CHARS = 64000;

  function defaultOriginOf(raw) {
    try {
      const u = new URL(String(raw || ''));
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
    } catch {
      return '';
    }
  }

  /** Safe extension API RPC for standalone extensions (`tabs`, `windows`), excluding private windows. */
  function createExtensionRpc(browser, { allowedNamespaces = ['tabs', 'windows'] } = {}) {
    const allowed = new Set(allowedNamespaces);
    const SAFE_METHODS = {
      tabs: new Set(['query', 'get', 'create', 'update', 'reload', 'remove', 'duplicate']),
      windows: new Set(['getAll', 'get', 'getCurrent', 'getLastFocused', 'update', 'create']),
    };
    const isIncognito = (item) => Boolean(item && (item.incognito === true || item.cookieStoreId === 'firefox-private'));
    return async function rpc({ namespace = '', method = '', args = [] } = {}) {
      if (namespace === 'meta' && method === 'describe') {
        const out = {};
        for (const ns of allowed) {
          if (!browser?.[ns]) continue;
          const safe = SAFE_METHODS[ns];
          out[ns] = Object.keys(browser[ns]).filter((m) => typeof browser[ns][m] === 'function' && (!safe || safe.has(m))).sort();
        }
        return { namespaces: out };
      }
      if (!allowed.has(namespace) || !browser?.[namespace]) {
        throw Error(`Unsupported browser namespace: ${namespace}`);
      }
      if (SAFE_METHODS[namespace] && !SAFE_METHODS[namespace].has(method)) {
        throw Error(`Unsupported method: ${namespace}.${method}`);
      }
      const fn = browser[namespace][method];
      if (typeof fn !== 'function') throw Error(`Unknown method: ${namespace}.${method}`);
      const list = Array.isArray(args) ? args : [];
      if (namespace === 'tabs' && method === 'create' && list[0]?.url) {
        const u = new URL(String(list[0].url));
        if (!/^https?:$/.test(u.protocol)) throw Error('Only http(s) URLs can be opened.');
      }
      const result = await fn.apply(browser[namespace], list);
      if (Array.isArray(result)) return result.filter((item) => !isIncognito(item));
      if (isIncognito(result)) throw Error('Private windows are excluded.');
      return result === undefined ? null : JSON.parse(JSON.stringify(result));
    };
  }

  /**
   * Create the extension-side agent bridge handler.
   *
   * Optional callbacks (`onSnapshot`, `onScreenshot`, `onConsole`, `onSaveSite`, `onEval`) let
   * standalone extensions handle every kind directly; omitting `onSnapshot`/`onScreenshot`/`onConsole`
   * returns `undefined` so embedders with custom background handlers can take over cleanly.
   */
  function createAgentBridge({
    browser,
    isPrivate = (t) => Boolean(t?.incognito || t?.cookieStoreId === 'firefox-private'),
    originOf = defaultOriginOf,
    rpc = null,
    using = null,
    markTag = 'sliverback-agent-mark',
    internalAttr = 'data-sliverback-internal',
    accentColor = '#10b981',
    accentGlow = 'rgba(16,185,129,.25)',
    onSnapshot = null,
    onScreenshot = null,
    onConsole = null,
    onSaveSite = null,
    onEval = null,
  } = {}) {
    const DELEGATED_KINDS = ['snapshot', 'screenshot', 'console'];
    const rpcHandler = rpc || createExtensionRpc(browser);
    const allowed = async () => (await browser.storage?.local?.get('agentFullAccess').catch(() => ({})))?.agentFullAccess !== false;

    // The window in front: a popup or another app in between doesn't change it.
    let frontWindow = null;
    try {
      browser.windows?.onFocusChanged?.addListener(async (id) => {
        const win = id >= 0 ? await browser.windows.get(id).catch(() => null) : null;
        if (win?.type === 'normal') frontWindow = id;
      });
    } catch {}

    async function listTabs() {
      let windows = [];
      try {
        windows = (await browser.windows.getAll({})).filter((w) => w.type === 'normal' && !w.incognito);
      } catch {
        windows = [];
      }
      if (windows.length) {
        if (!windows.some((w) => w.id === frontWindow)) frontWindow = (windows.find((w) => w.focused) || windows[0])?.id ?? null;
        const ids = new Set(windows.map((w) => w.id));
        return (await browser.tabs.query({}))
          .filter((tab) => !isPrivate(tab) && ids.has(tab.windowId) && originOf(tab.url))
          .map((tab) => ({
            id: tab.id,
            title: tab.title || '',
            url: tab.url,
            windowId: tab.windowId,
            active: tab.active && tab.windowId === frontWindow,
            visible: tab.active,
            loaded: !tab.discarded,
          }));
      }
      return (await browser.tabs.query({}))
        .filter((tab) => !isPrivate(tab) && originOf(tab.url))
        .map((tab) => ({
          id: tab.id,
          title: tab.title || '',
          url: tab.url,
          windowId: tab.windowId,
          active: Boolean(tab.active),
          visible: Boolean(tab.active),
          loaded: !tab.discarded,
        }));
    }

    // ---- In the page -------------------------------------------------------------------------------
    // Each function is self-contained so it can run via scripting.executeScript OR tabs.executeScript.

    const pageTools = {
      show: ({ selector = '', label = '', tagName = 'sliverback-agent-mark', attrName = 'data-sliverback-internal', color = '#10b981', glow = 'rgba(16,185,129,.25)' }) => {
        globalThis.__sliverbackAgentMark?.remove();
        const el = selector && document.querySelector(selector);
        if (!el) return true;
        el.scrollIntoView({ block: 'nearest' });
        const box = el.getBoundingClientRect();
        const mark = globalThis.__sliverbackAgentMark = document.createElement(tagName);
        mark.setAttribute(attrName, '1');
        mark.setAttribute('aria-hidden', 'true');
        mark.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647';
        const ring = document.createElement('div');
        ring.style.cssText = `position:fixed;left:${box.x - 4}px;top:${box.y - 4}px;width:${box.width + 4}px;height:${box.height + 4}px;border:2px solid ${color};border-radius:8px;box-shadow:0 0 0 4px ${glow}`;
        const name = document.createElement('div');
        name.textContent = label;
        name.style.cssText = `position:fixed;left:${Math.max(4, box.x - 4)}px;top:${box.y > 30 ? box.y - 28 : box.bottom + 6}px;font:600 11px system-ui;color:#fff;background:#1c1917;border-radius:6px;padding:3px 7px`;
        mark.attachShadow({ mode: 'closed' }).append(ring, ...(label ? [name] : []));
        document.documentElement.append(mark);
        ring.animate?.([{ opacity: 0 }, { opacity: 1 }], 120);
        setTimeout(() => mark.remove(), 1400);
        return true;
      },
      network: ({ limit = 40 } = {}) => {
        const nav = performance.getEntriesByType('navigation')[0];
        const all = performance.getEntriesByType('resource').map((e) => ({
          url: e.name.slice(0, 300),
          type: e.initiatorType,
          status: e.responseStatus || null,
          ms: Math.round(e.duration),
          bytes: e.transferSize || e.encodedBodySize || 0,
        }));
        const failed = (e) => e.status >= 400;
        return {
          url: location.href,
          title: document.title,
          total: all.length,
          failed: all.filter(failed).length,
          documentMs: nav ? Math.round(nav.duration) : null,
          requests: all.sort((a, b) => failed(b) - failed(a) || b.ms - a.ms).slice(0, limit),
          note: 'status is null where the other site hides it from the page.',
        };
      },
      overlays: () => {
        const htmlSt = document.documentElement ? getComputedStyle(document.documentElement) : null;
        const bodySt = document.body ? getComputedStyle(document.body) : null;
        const scrollLocked = Boolean(
          (htmlSt && (htmlSt.overflow === 'hidden' || htmlSt.overflowY === 'hidden'))
          || (bodySt && (bodySt.overflow === 'hidden' || bodySt.overflowY === 'hidden' || document.body.style.height === '100vh')),
        );
        let overlays = [];
        if (typeof window.__sliverback?.detectCoveringOverlays === 'function') {
          overlays = window.__sliverback.detectCoveringOverlays(8);
        } else if (document.body) {
          const vw = Math.max(1, innerWidth || document.documentElement?.clientWidth || 1280);
          const vh = Math.max(1, innerHeight || document.documentElement?.clientHeight || 800);
          const seen = new Set();
          for (const el of document.body.querySelectorAll('dialog,[role="dialog"],[aria-modal="true"],[id*="overlay" i],[id*="modal" i],[id*="cookie" i],[id*="consent" i],[class*="overlay" i],[class*="modal" i],[class*="cookie" i],[class*="consent" i]')) {
            if (overlays.length >= 8) break;
            const tag = el.localName;
            if (tag === 'article' || tag === 'main' || el.getAttribute('role') === 'main' || el.querySelector('article,main,[role="main"]')) continue;
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05 || st.pointerEvents === 'none') continue;
            const r = el.getBoundingClientRect();
            const fixed = st.position === 'fixed' || st.position === 'sticky';
            if (r.width < 40 || r.height < 24 || (!fixed && r.width * r.height <= vw * vh * 0.25)) continue;
            const sel = el.id ? `#${el.id}` : el.classList[0] ? `.${el.classList[0]}` : tag;
            if (seen.has(sel)) continue;
            seen.add(sel);
            overlays.push({ selector: sel, text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80), coverage: Number(((r.width * r.height) / (vw * vh)).toFixed(2)), fixed });
          }
        }
        return { url: location.href, title: document.title, scrollLocked, overlays };
      },
      summary: () => {
        if (typeof window.__sliverback?.summarizePage === 'function') {
          return { url: location.href, title: document.title, ...window.__sliverback.summarizePage() };
        }
        const lines = [];
        const seen = new Set();
        for (const part of String(document.body?.innerText || '').split(/\r?\n/)) {
          const clean = part.replace(/\s+/g, ' ').trim();
          if (clean.length < 2) continue;
          const line = clean.slice(0, 120);
          if (seen.has(line)) continue;
          seen.add(line);
          lines.push(line);
          if (lines.length >= 80) break;
        }
        return { url: location.href, title: document.title, lines, over: [] };
      },
      inspect: ({ selector, limit = 3 }) => {
        const found = [...document.querySelectorAll(selector)];
        const wanted = ['display', 'position', 'z-index', 'width', 'height', 'margin', 'padding', 'overflow', 'color', 'background-color',
          'font-family', 'font-size', 'font-weight', 'line-height', 'flex', 'grid-template-columns', 'gap', 'border', 'border-radius', 'opacity', 'visibility'];
        return {
          url: location.href,
          title: document.title,
          selector,
          matches: found.length,
          elements: found.slice(0, limit).map((el) => {
            const style = getComputedStyle(el);
            const box = el.getBoundingClientRect();
            return {
              tag: el.localName,
              text: (el.innerText || '').trim().slice(0, 200),
              box: { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) },
              styles: Object.fromEntries(wanted.map((name) => [name, style.getPropertyValue(name)])),
              html: el.outerHTML.slice(0, 3000),
            };
          }),
        };
      },
      wait: async ({ selector, timeoutMs = 10000 }) => {
        const end = Date.now() + Math.min(timeoutMs, 20000);
        for (;;) {
          const count = document.querySelectorAll(selector).length;
          if (count) return { url: location.href, title: document.title, selector, matches: count };
          if (Date.now() > end) throw Error(`Nothing matched ${selector} in time.`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      },
      click: ({ selector }) => {
        const el = document.querySelector(selector);
        if (!el) throw Error(`Nothing matches ${selector}.`);
        el.scrollIntoView({ block: 'center' });
        const box = el.getBoundingClientRect();
        const at = { bubbles: true, cancelable: true, composed: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
        setTimeout(() => {
          el.dispatchEvent(new PointerEvent('pointerdown', at));
          el.dispatchEvent(new MouseEvent('mousedown', at));
          el.focus?.();
          el.dispatchEvent(new PointerEvent('pointerup', at));
          el.dispatchEvent(new MouseEvent('mouseup', at));
          el.click();
        }, 0);
        return { url: location.href, title: document.title, clicked: el.outerHTML.slice(0, 200), matches: document.querySelectorAll(selector).length };
      },
      type: ({ selector, text, submit }) => {
        const el = document.querySelector(selector);
        if (!el) throw Error(`Nothing matches ${selector}.`);
        el.focus();
        if (el.isContentEditable) {
          getSelection().selectAllChildren(el);
          document.execCommand('insertText', false, text);
        } else if ('value' in el) {
          el.value = text;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else throw Error(`${selector} isn’t a text field.`);
        if (submit) setTimeout(() => {
          const key = { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true };
          const go = el.dispatchEvent(new KeyboardEvent('keydown', key));
          el.dispatchEvent(new KeyboardEvent('keyup', key));
          if (go && el.localName === 'input') el.form?.requestSubmit();
        }, 0);
        return { url: location.href, title: document.title, typed: text.length, submitted: Boolean(submit) };
      },
    };

    /** Run `source`, a call or an async function body, and bring its value (or error) back as JSON. */
    async function inPage(tabId, call) {
      const code = `(async () => {
        const show = (key, value) => value instanceof Node ? (value.outerHTML || value.textContent || '').slice(0, 3000)
          : value instanceof NodeList || value instanceof HTMLCollection ? [...value]
          : typeof value === 'bigint' ? String(value) : typeof value === 'function' ? '[function]' : value;
        try {
          const value = await (${call});
          const text = JSON.stringify(value === undefined ? null : value, show);
          return text.length > ${MAX_CHARS} ? { text: JSON.stringify(text.slice(0, ${MAX_CHARS})), truncated: text.length } : { text };
        } catch (error) { return { error: String(error?.message || error) }; }
      })()`;
      const [answer] = await browser.tabs.executeScript(tabId, { code, frameId: 0 });
      if (!answer) throw Error('The page gave no answer.');
      if (answer.error) throw Error(answer.error);
      return { value: JSON.parse(answer.text), truncated: answer.truncated };
    }

    async function loaded(tabId, timeoutMs = 15000) {
      const end = Date.now() + timeoutMs;
      await new Promise((resolve) => setTimeout(resolve, 250));
      for (;;) {
        const tab = await browser.tabs.get(tabId);
        if (tab.status === 'complete' || Date.now() > end) return { url: tab.url, title: tab.title, complete: tab.status === 'complete' };
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    async function run(tab, tool, payload) {
      if (browser.tabs?.runPageTool) {
        return browser.tabs.runPageTool(tab.id, pageTools[tool], payload);
      }
      if (browser.scripting?.executeScript && !browser.tabs?.executeScript) {
        const [answer] = await browser.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] },
          func: pageTools[tool],
          args: [payload || {}],
        });
        if (answer?.error) throw Error(answer.error.message || String(answer.error));
        return answer?.result;
      }
      return (await inPage(tab.id, `(${pageTools[tool]})(${JSON.stringify(payload || {})})`)).value;
    }

    async function useTab(kind, origin, tabId, payload, by) {
      const tabs = (await listTabs()).filter((t) => originOf(t.url) === origin);
      const tab = Number.isInteger(tabId) ? tabs.find((t) => t.id === tabId) : tabs.find((t) => t.active) || tabs.find((t) => t.visible) || tabs[0];
      if (!tab) throw Error('no_matching_tab');
      using?.(tab, by);
      if (kind === 'focus') {
        await browser.tabs.update(tab.id, { active: true });
        if (browser.windows?.update && tab.windowId != null) await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
        return { url: tab.url, title: tab.title };
      }
      if (kind === 'reload') { await browser.tabs.reload(tab.id); return loaded(tab.id); }
      if (kind === 'goto') {
        const next = new URL(String(payload.url || ''), tab.url);
        if (!/^https?:$/.test(next.protocol)) throw Error('Only web pages can be opened.');
        await browser.tabs.update(tab.id, { url: next.href });
        return loaded(tab.id);
      }
      if (!tab.loaded) throw Error('tab_not_loaded');
      if (kind === 'eval') {
        if (typeof onEval === 'function') {
          return onEval(tab, String(payload.body || ''));
        }
        // MV3 extensions cannot evaluate arbitrary source strings unless tabs.executeScript or a debugger hook is provided.
        if (browser.tabs?.runPageTool || !browser.tabs?.executeScript) throw Error('eval_not_supported_in_this_browser');
        const { value, truncated } = await inPage(tab.id, `(async () => {${String(payload.body || '')}\n})()`);
        return { url: tab.url, title: tab.title, result: value, ...(truncated ? { truncatedFrom: truncated } : {}) };
      }
      if (['click', 'type'].includes(kind)) {
        await run(tab, 'show', { selector: payload.selector, label: by, tagName: markTag, attrName: internalAttr, color: accentColor, glow: accentGlow }).catch(() => {});
      }
      if (DELEGATED_KINDS.includes(kind)) {
        if (kind === 'screenshot') await run(tab, 'show', { tagName: markTag, attrName: internalAttr }).catch(() => {});
        if (kind === 'snapshot' && typeof onSnapshot === 'function') return onSnapshot(tab, payload);
        if (kind === 'screenshot' && typeof onScreenshot === 'function') return onScreenshot(tab, payload);
        if (kind === 'console' && typeof onConsole === 'function') return onConsole(tab, payload);
        return undefined;
      }
      return run(tab, kind, payload);
    }

    /** Answer a `tab_bridge_request` this bridge handles; `undefined` for kinds delegated to the host extension. */
    async function handle({ kind, origin, tabId = null, payload = null, agent = false, by = '' }) {
      try {
        if (agent) {
          if (kind === 'agent_tabs') {
            if (payload?.forAgent && !(await allowed())) return { ok: false, error: 'agent_access_off' };
            return { ok: true, data: { tabs: await listTabs() } };
          }
          if (kind === 'save_site' && typeof onSaveSite === 'function') {
            const tabs = (await listTabs()).filter((t) => !origin || originOf(t.url) === origin);
            const tab = (Number.isInteger(tabId) && tabs.find((t) => t.id === tabId)) || tabs.find((t) => t.active) || tabs[0];
            if (!tab) return { ok: false, error: 'no_matching_tab' };
            return { ok: true, data: await onSaveSite(tab, payload) };
          }
          return undefined;
        }
        if (!(await allowed())) return { ok: false, error: 'agent_access_off' };
        if (kind === 'browser') return { ok: true, data: await rpcHandler(payload || {}) };
        if (kind === 'open') {
          const url = new URL(String(payload?.url || ''));
          if (!/^https?:$/.test(url.protocol)) throw Error('Only web pages can be opened.');
          let win = null;
          try {
            win = (await browser.windows.getAll({})).filter((w) => w.type === 'normal' && !w.incognito).sort((a, b) => (b.id === frontWindow) - (a.id === frontWindow))[0];
          } catch {}
          const tab = await browser.tabs.create({ url: url.href, ...(win ? { windowId: win.id } : {}) });
          using?.(tab, by);
          return { ok: true, data: { tabId: tab.id, ...(await loaded(tab.id)) } };
        }
        const data = await useTab(kind, origin, tabId, payload || {}, by);
        return data === undefined ? undefined : { ok: true, data };
      } catch (error) {
        return { ok: false, error: String(error?.message || error) };
      }
    }

    return { handle, listTabs, allowed };
  }

  root.SliverbackAgentBridge = {
    createAgentBridge,
    createExtensionRpc,
  };
})(globalThis);

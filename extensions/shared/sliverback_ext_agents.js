/**
 * Shared standalone-extension agent controller (`sliverback_ext_agents.js`).
 *
 * Bridges the Sliverback daemon's live tab bridge (`/v1/tab-bridge/*`) and external coding-agent
 * session/composer APIs (`/v1/agents/*`) for both Chrome MV3 and Firefox MV3 extensions.
 *
 * Requires `sliverback_ext_core.js` and `sliverback_agent_bridge.js` to be loaded first.
 * Publishes `globalThis.SliverbackExtAgents`.
 */
(function initSliverbackExtAgents(root) {
  'use strict';

  function defaultOriginOf(raw) {
    try {
      const u = new URL(String(raw || ''));
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
    } catch {
      return '';
    }
  }

  function createExtensionAgents({
    browser,
    daemonFetch,
    readDaemonJson,
    refreshStatus = async () => {},
    captureSiteDom = null,
    evalInTab = null,
    isPrivate = (t) => Boolean(t?.incognito || t?.cookieStoreId === 'firefox-private'),
    originOf = defaultOriginOf,
  } = {}) {
    let sessions = [];
    const AgentBridge = root.SliverbackAgentBridge;

    async function ensurePageTools(tabId) {
      if (!browser?.scripting?.executeScript) throw Error('scripting_unavailable');
      await browser.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        files: ['sliverback_observation_core.js', 'sliverback_agent_composer.js'],
      });
    }

    async function runSnapshot(tab, payload = {}) {
      await ensurePageTools(tab.id);
      const [res] = await browser.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: (opts) => globalThis.SliverbackAgentComposer.collectPageSnapshot(opts || {}),
        args: [payload || {}],
      });
      if (res?.error) throw Error(res.error.message || String(res.error));
      return res?.result || { ok: false, error: 'snapshot_empty' };
    }

    async function captureTabScreenshot(tab) {
      if (tab.discarded) throw Error('tab_not_loaded');
      if (typeof browser.tabs?.captureTab === 'function') {
        const dataUrl = await browser.tabs.captureTab(tab.id, { format: 'png' });
        return { url: tab.url || '', title: tab.title || '', dataUrl, format: 'png' };
      }
      if (tab.active && typeof browser.tabs?.captureVisibleTab === 'function') {
        const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
        return { url: tab.url || '', title: tab.title || '', dataUrl, format: 'png' };
      }
      throw Error('capture_tab_unavailable');
    }

    async function runConsole(tab) {
      const snap = await runSnapshot(tab, { maxElements: 20, maxChars: 1000 });
      return {
        ok: true,
        url: snap.url || tab.url || '',
        title: snap.title || tab.title || '',
        consoleErrors: Array.isArray(snap.consoleErrors) ? snap.consoleErrors : [],
      };
    }

    async function saveSiteFromTab(tab) {
      let body = { url: tab.url };
      if (typeof captureSiteDom === 'function') {
        try {
          const domSnap = await captureSiteDom(tab.id);
          if (domSnap) body = { ...body, privilegedCapture: domSnap };
        } catch {}
      } else if (browser.scripting?.executeScript) {
        try {
          const [res] = await browser.scripting.executeScript({
            target: { tabId: tab.id, frameIds: [0] },
            func: () => ({
              url: location.href,
              html: document.documentElement.outerHTML,
              scripts: [...document.scripts].map((s) => ({ src: s.src || '', inline: !s.src, code: s.src ? '' : s.textContent })),
            }),
          });
          if (res?.result?.html) body = { ...body, privilegedCapture: res.result };
        } catch {}
      }
      const resp = await daemonFetch('/v1/capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, 30000);
      const data = await readDaemonJson(resp);
      await refreshStatus();
      if (!data?.ok || !data.siteKey) throw Error(data?.error || 'capture_failed');
      return { siteKey: data.siteKey, url: data.url || tab.url };
    }

    const bridge = AgentBridge?.createAgentBridge({
      browser,
      isPrivate,
      originOf,
      onSnapshot: runSnapshot,
      onScreenshot: captureTabScreenshot,
      onConsole: runConsole,
      onSaveSite: saveSiteFromTab,
      onEval: evalInTab,
    });

    async function handleTabBridgeEvent(payload) {
      if (!payload?.requestId || !bridge) return;
      const answer = await bridge.handle(payload);
      if (!answer) return;
      await daemonFetch('/v1/tab-bridge/respond', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: payload.requestId, ...answer }),
      }, 10000).catch(() => {});
    }

    function handleSessionsEvent(payload) {
      if (Array.isArray(payload?.sessions)) {
        sessions = payload.sessions;
        try {
          Promise.resolve(browser.runtime?.sendMessage?.({ type: 'AGENT_SESSIONS_CHANGED', sessions })).catch(() => {});
        } catch {}
      }
    }

    async function preferences() {
      const saved = await browser.storage?.local?.get?.(['agentFullAccess', 'defaultAgent', 'preferredTerminal', 'handoffPrefer']).catch(() => ({})) || {};
      return {
        agentFullAccess: saved.agentFullAccess !== false,
        defaultAgent: String(saved.defaultAgent || ''),
        preferredTerminal: String(saved.preferredTerminal || ''),
        prefer: saved.handoffPrefer === 'desktop' ? 'desktop' : 'cli',
      };
    }

    async function readPageErrors(tabId) {
      if (!browser.scripting?.executeScript) return { errors: [], networkErrors: [] };
      try {
        const [res] = await browser.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          func: () => ({
            errors: (globalThis.__sliverbackPageErrors || []).slice(-5),
            networkErrors: (performance?.getEntriesByType?.('resource') || [])
              .filter((e) => e.responseStatus >= 400)
              .slice(0, 5)
              .map((e) => `${e.responseStatus} ${String(e.name || '').slice(0, 200)}`),
          }),
        });
        return res?.result || { errors: [], networkErrors: [] };
      } catch {
        return { errors: [], networkErrors: [] };
      }
    }

    async function sendToAgent({ tabId, text = '', agent = '', element = null, elements = null, fresh = false, session = '', shoot = false }) {
      const tab = await browser.tabs.get(tabId);
      if (!tab || isPrivate(tab)) return { ok: false, error: 'Agents can’t be used in private windows.' };
      if (!originOf(tab.url)) return { ok: false, error: 'Open a web page first.' };
      const prefs = await preferences();
      if (agent) await browser.storage?.local?.set?.({ defaultAgent: agent }).catch(() => {});
      const pageInfo = await readPageErrors(tab.id);
      const primary = element || (Array.isArray(elements) ? elements[0] : null);
      let screenshot = '';
      if (shoot || primary) {
        try {
          screenshot = (await captureTabScreenshot(tab))?.dataUrl || '';
        } catch {}
      }
      const resp = await daemonFetch('/v1/agents/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tabId: tab.id,
          url: tab.url,
          text,
          agent: agent || prefs.defaultAgent || 'auto',
          prefer: prefs.prefer,
          terminal: prefs.preferredTerminal,
          fullAccess: prefs.agentFullAccess,
          fresh,
          session,
          ...(primary ? { element: primary } : {}),
          ...(Array.isArray(elements) && elements.length > 1 ? { elements } : {}),
          ...(screenshot ? { screenshot } : {}),
          errors: Array.isArray(pageInfo.errors) ? pageInfo.errors : [],
          ...(Array.isArray(pageInfo.networkErrors) && pageInfo.networkErrors.length ? { networkErrors: pageInfo.networkErrors } : {}),
        }),
      }, 30000);
      return readDaemonJson(resp);
    }

    async function composeForTab(tab, { initialText = '', wholePage = false } = {}) {
      if (!tab || isPrivate(tab) || !originOf(tab.url)) return { ok: false, error: 'no_web_page' };
      const [prefs, detResp] = await Promise.all([
        preferences(),
        daemonFetch('/v1/agents/detected', { cache: 'no-store' }, 5000).catch(() => null),
      ]);
      const detected = detResp ? await readDaemonJson(detResp).catch(() => ({ ok: false })) : { ok: false };
      const agents = (detected?.agents || []).filter((a) => a?.installed).map((a) => ({ id: a.id, name: a.name }));
      let host = '';
      try { host = new URL(tab.url).host; } catch {}
      const current = sessions.find((s) => s.host === host && s.state !== 'ended');
      await ensurePageTools(tab.id);
      const [res] = await browser.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: (opts) => globalThis.SliverbackAgentComposer.composeForAgent(opts),
        args: [{
          agents,
          agent: current?.agent || prefs.defaultAgent || agents[0]?.id || '',
          busyWith: current?.agent || '',
          daemonOffline: detected?.ok === false,
          initialText,
          wholePage,
        }],
      });
      const answer = res?.result;
      if (!answer?.ok) return answer || { ok: false, error: 'page_unavailable' };
      return sendToAgent({
        tabId: tab.id,
        text: answer.text,
        agent: answer.agent,
        element: answer.element || null,
        elements: Array.isArray(answer.elements) ? answer.elements : null,
        shoot: Boolean(!answer.element && answer.wholePage),
      });
    }

    async function handleMessage(msg) {
      if (msg?.type === 'GET_AGENT_STATE') {
        const [prefs, setupResp, sessResp] = await Promise.all([
          preferences(),
          daemonFetch('/v1/agents/setup', { cache: 'no-store' }, 8000).catch(() => null),
          daemonFetch('/v1/agents/sessions', { cache: 'no-store' }, 5000).catch(() => null),
        ]);
        const setup = setupResp ? await readDaemonJson(setupResp).catch(() => null) : null;
        const sess = sessResp ? await readDaemonJson(sessResp).catch(() => null) : null;
        if (Array.isArray(sess?.sessions)) sessions = sess.sessions;
        return {
          ok: true,
          preferences: prefs,
          setup: setup?.ok ? setup : null,
          sessions,
        };
      }
      if (msg?.type === 'SAVE_AGENT_PREFS') {
        const update = {};
        if (typeof msg.agentFullAccess === 'boolean') update.agentFullAccess = msg.agentFullAccess;
        if (typeof msg.defaultAgent === 'string') update.defaultAgent = msg.defaultAgent;
        if (typeof msg.preferredTerminal === 'string') update.preferredTerminal = msg.preferredTerminal;
        if (msg.prefer === 'cli' || msg.prefer === 'desktop') update.handoffPrefer = msg.prefer;
        await browser.storage?.local?.set?.(update).catch(() => {});
        return { ok: true, preferences: await preferences() };
      }
      if (msg?.type === 'AGENT_CONNECTION') {
        const resp = await daemonFetch('/v1/agents/connection', msg.action
          ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: msg.action }) }
          : { cache: 'no-store' }, 15000);
        return readDaemonJson(resp);
      }
      if (msg?.type === 'AGENT_SESSION_ACTION') {
        const resp = await daemonFetch('/v1/agents/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: msg.id, action: msg.action, text: msg.text || '' }),
        }, 60000);
        const out = await readDaemonJson(resp);
        if (out?.ok && ['preview-clear', 'undo'].includes(msg.action)) {
          const s = sessions.find((item) => item.id === msg.id);
          if (Number.isInteger(s?.tabId)) {
            await browser.tabs?.reload?.(s.tabId, { bypassCache: true })?.catch?.(() => {});
          }
        }
        return out;
      }
      if (msg?.type === 'SEND_TO_AGENT') {
        const tabId = Number.isInteger(msg.tabId) ? msg.tabId : (await browser.tabs.query({ active: true, currentWindow: true }))[0]?.id;
        if (!Number.isInteger(tabId)) return { ok: false, error: 'no_web_page' };
        return sendToAgent({ ...msg, tabId });
      }
      if (msg?.type === 'COMPOSE_FOR_AGENT') {
        const tab = Number.isInteger(msg.tabId)
          ? await browser.tabs.get(msg.tabId).catch(() => null)
          : (await browser.tabs.query({ active: true, currentWindow: true }))[0];
        return composeForTab(tab, { initialText: msg.initialText || '', wholePage: Boolean(msg.wholePage) });
      }
      return null;
    }

    // Wire context menu and keyboard shortcut when supported by the runtime.
    const menus = browser?.contextMenus || browser?.menus;
    try {
      menus?.create?.({
        id: 'sliverback-send-to-agent',
        title: 'Send to my coding agent…',
        contexts: ['page', 'selection', 'link', 'image', 'editable', 'video'],
        documentUrlPatterns: ['http://*/*', 'https://*/*'],
      }, () => void browser?.runtime?.lastError);
      menus?.onClicked?.addListener?.((info, tab) => {
        if (info.menuItemId === 'sliverback-send-to-agent') void composeForTab(tab).catch(() => {});
      });
    } catch {}
    try {
      browser?.commands?.onCommand?.addListener?.(async (command) => {
        if (command !== 'send-to-agent') return;
        const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
        if (tab) void composeForTab(tab).catch(() => {});
      });
    } catch {}

    return {
      bridge,
      handleTabBridgeEvent,
      handleSessionsEvent,
      handleMessage,
      composeForTab,
      sendToAgent,
      preferences,
      listSessions: () => sessions,
    };
  }

  root.SliverbackExtAgents = {
    createExtensionAgents,
  };
})(globalThis);

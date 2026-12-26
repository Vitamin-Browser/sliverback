/**
 * Shared popup controller for the Coding Agents section (`sliverback_popup_agents.js`),
 * used by both the Chrome and Firefox Sliverback extension popups.
 */
(function initSliverbackPopupAgents(root) {
  'use strict';

  function mountPopupAgents({ sendMessage, getCurrentTab, setFeedback, elements }) {
    const {
      connectBtn,
      connectStatus,
      pointSendBtn,
      agentPromptInput,
      sendPageBtn,
      sessionsList,
      agentFullAccessInput,
      defaultAgentSelect,
      preferredTerminalSelect,
      saveAgentPrefsBtn,
    } = elements;

    let cachedState = null;

    function renderSessions(sessions) {
      if (!sessionsList) return;
      const active = (sessions || []).filter((s) => s && (s.state !== 'ended' || Date.now() - (s.updatedAt || 0) < 300_000)).slice(0, 5);
      if (!active.length) {
        sessionsList.textContent = 'No active coding agents.';
        return;
      }
      sessionsList.innerHTML = '';
      for (const s of active) {
        const box = document.createElement('div');
        box.className = 'site';
        box.style.cssText = 'flex-direction:column;align-items:stretch;gap:5px;padding:7px 0;';

        const top = document.createElement('div');
        top.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:6px;';
        const name = document.createElement('div');
        name.style.cssText = 'font-weight:600;';
        name.textContent = `${s.name || s.agent}${s.host ? ` · ${s.host}` : ''}`;
        const pill = document.createElement('span');
        pill.className = `badge ${s.state === 'working' || s.state === 'starting' ? 'ok' : ''}`;
        pill.textContent = s.state;
        top.append(name, pill);

        const label = document.createElement('div');
        label.className = 'muted';
        label.textContent = s.label || s.task || '';

        const actions = document.createElement('div');
        actions.className = 'row';
        actions.style.marginTop = '2px';

        const addBtn = (text, action, extra = {}) => {
          const b = document.createElement('button');
          b.className = extra.primary ? '' : 'secondary';
          b.textContent = text;
          b.onclick = async () => {
            const res = await sendMessage({ type: 'AGENT_SESSION_ACTION', id: s.id, action, text: extra.text || '' });
            setFeedback(res?.ok ? `${text}: done.` : `Error: ${res?.error || 'failed'}`);
            await refresh();
          };
          actions.appendChild(b);
        };

        if (s.previewActive) {
          addBtn('Publish', 'publish', { primary: true });
          addBtn('Show original', 'preview-clear');
        } else if (s.published) {
          addBtn('Undo publish', 'undo');
        }
        if (s.state === 'working' || s.state === 'starting') {
          addBtn('Stop', 'stop');
        } else if (s.canResume) {
          addBtn('Resume', 'resume');
        }
        addBtn('Dismiss', 'dismiss');

        box.append(top, label);
        if (s.state !== 'ended' || s.canResume) {
          const replyRow = document.createElement('div');
          replyRow.className = 'row';
          replyRow.style.marginTop = '2px';
          const replyInput = document.createElement('input');
          replyInput.placeholder = s.state === 'working' ? 'Queue follow-up…' : 'Reply to agent…';
          replyInput.style.cssText = 'flex:1;margin-top:0;';
          const sendReply = async () => {
            const text = replyInput.value.trim();
            if (!text) return;
            replyInput.value = '';
            const res = await sendMessage({ type: 'AGENT_SESSION_ACTION', id: s.id, action: 'message', text });
            setFeedback(res?.ok ? `Sent to ${s.name || s.agent}.` : `Error: ${res?.error || 'failed'}`);
            await refresh();
          };
          replyInput.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); void sendReply(); }
          });
          const sendBtn = document.createElement('button');
          sendBtn.className = 'secondary';
          sendBtn.textContent = 'Send';
          sendBtn.onclick = () => { void sendReply(); };
          replyRow.append(replyInput, sendBtn);
          box.append(replyRow);
        }
        box.append(actions);
        sessionsList.appendChild(box);
      }
    }

    async function refresh() {
      const state = await sendMessage({ type: 'GET_AGENT_STATE' }).catch(() => null);
      if (!state?.ok) return;
      cachedState = state;
      const conn = state.setup?.connection;
      if (connectStatus) {
        if (!state.setup) connectStatus.textContent = 'Daemon offline — start `sliverback start -d` to connect coding agents.';
        else if (conn?.connected) connectStatus.textContent = conn.onPath ? 'Connected: Claude Code, Codex, Antigravity, …' : `Connected (add ${conn.binDir} to PATH for manual CLI use).`;
        else connectStatus.textContent = 'Install the `sliverback` skill & CLI launchers for your coding agents.';
      }
      if (connectBtn) {
        connectBtn.disabled = !state.setup;
        connectBtn.textContent = conn?.connected ? 'Disconnect Agents' : 'Connect Agents';
      }
      if (agentFullAccessInput) {
        agentFullAccessInput.checked = state.preferences?.agentFullAccess !== false;
      }
      if (defaultAgentSelect) {
        const agents = state.setup?.agents || [];
        defaultAgentSelect.innerHTML = '';
        defaultAgentSelect.append(Object.assign(document.createElement('option'), { value: '', textContent: 'Auto (first installed)' }));
        for (const a of agents) {
          const suffix = a.signedIn === false ? ' (sign in)' : '';
          defaultAgentSelect.append(Object.assign(document.createElement('option'), { value: a.id, textContent: `${a.name}${suffix}` }));
        }
        defaultAgentSelect.value = state.preferences?.defaultAgent || '';
      }
      if (preferredTerminalSelect) {
        const terms = state.setup?.terminals || [];
        preferredTerminalSelect.innerHTML = '';
        preferredTerminalSelect.append(Object.assign(document.createElement('option'), { value: '', textContent: 'System default' }));
        for (const t of terms) {
          preferredTerminalSelect.append(Object.assign(document.createElement('option'), { value: t.id, textContent: t.name }));
        }
        preferredTerminalSelect.value = state.preferences?.preferredTerminal || '';
      }
      const tab = getCurrentTab();
      const canPage = Boolean(tab?.url && /^https?:\/\//i.test(tab.url) && state.setup);
      if (pointSendBtn) pointSendBtn.disabled = !canPage;
      if (sendPageBtn) sendPageBtn.disabled = !canPage;
      renderSessions(state.sessions || []);
    }

    if (connectBtn) {
      connectBtn.onclick = async () => {
        const connected = Boolean(cachedState?.setup?.connection?.connected);
        setFeedback(connected ? 'Disconnecting coding agents…' : 'Connecting coding agents…');
        const res = await sendMessage({ type: 'AGENT_CONNECTION', action: connected ? 'disconnect' : 'connect' });
        setFeedback(res?.ok ? (connected ? 'Disconnected coding agents.' : 'Connected coding agents!') : `Error: ${res?.error || 'failed'}`);
        await refresh();
      };
    }

    if (pointSendBtn) {
      pointSendBtn.onclick = async () => {
        const tab = getCurrentTab();
        if (!tab?.id) return;
        const text = agentPromptInput?.value?.trim() || '';
        setFeedback('Click an element on the page…');
        void sendMessage({ type: 'COMPOSE_FOR_AGENT', tabId: tab.id, initialText: text });
        window.close();
      };
    }

    if (sendPageBtn) {
      sendPageBtn.onclick = async () => {
        const tab = getCurrentTab();
        if (!tab?.id) return;
        const text = agentPromptInput?.value?.trim() || '';
        setFeedback('Sending page to coding agent…');
        const res = await sendMessage({ type: 'SEND_TO_AGENT', tabId: tab.id, text, shoot: true });
        if (agentPromptInput && res?.ok) agentPromptInput.value = '';
        setFeedback(res?.ok ? `Sent to ${res.session?.name || 'coding agent'}.` : `Error: ${res?.message || res?.error || 'failed'}`);
        await refresh();
      };
    }

    if (saveAgentPrefsBtn) {
      saveAgentPrefsBtn.onclick = async () => {
        await sendMessage({
          type: 'SAVE_AGENT_PREFS',
          agentFullAccess: Boolean(agentFullAccessInput?.checked),
          defaultAgent: defaultAgentSelect?.value || '',
          preferredTerminal: preferredTerminalSelect?.value || '',
        });
        setFeedback('Agent settings saved.');
        await refresh();
      };
    }

    return { refresh, renderSessions };
  }

  root.SliverbackPopupAgents = { mountPopupAgents };
})(globalThis);

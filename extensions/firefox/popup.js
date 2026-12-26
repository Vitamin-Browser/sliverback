const $ = (id) => document.getElementById(id);
let currentTab = null;
let currentState = null;
const popupAgents = globalThis.SliverbackPopupAgents?.mountPopupAgents({
  sendMessage: (msg) => browser.runtime.sendMessage(msg),
  getCurrentTab: () => currentTab,
  setFeedback: (text) => { $('feedback').textContent = text; },
  elements: {
    connectBtn: $('connectBtn'),
    connectStatus: $('connectStatus'),
    pointSendBtn: $('pointSendBtn'),
    agentPromptInput: $('agentPromptInput'),
    sendPageBtn: $('sendPageBtn'),
    sessionsList: $('sessionsList'),
    agentFullAccessInput: $('agentFullAccess'),
    defaultAgentSelect: $('defaultAgent'),
    preferredTerminalSelect: $('preferredTerminal'),
    saveAgentPrefsBtn: $('saveAgentPrefsBtn'),
  },
});
browser.runtime.onMessage?.addListener((msg) => {
  if (msg?.type === 'AGENT_SESSIONS_CHANGED') popupAgents?.renderSessions(msg.sessions);
});

// Token / daemon problems get an actionable message instead of a bare "Offline".
function describeHealth(state) {
  if (state.connected) return { badge: 'Daemon Online', cls: 'ok', hint: '' };
  if (!state.reachable) {
    return { badge: 'Daemon Offline', cls: 'err', hint: 'Daemon not reachable. Start it with `sliverback start`.' };
  }
  if (!state.tokenRejected) {
    return { badge: 'Daemon Error', cls: 'err', hint: `Daemon answered with an error (${state.healthError || 'unknown'}). Restart it with \`sliverback stop && sliverback start\`.` };
  }
  if (state.tokenState === 'missing' || !state.hasToken) {
    return {
      badge: 'Token missing',
      cls: 'err',
      hint: 'No token configured. Run `sliverback token` in a terminal and paste the output into Daemon Settings below.',
    };
  }
  return {
    badge: 'Token rejected',
    cls: 'err',
    hint: 'Token rejected \u2014 run `sliverback token` and paste it into Daemon Settings below.',
  };
}

function siteForTab(sites, tabUrl) {
  let tabOrigin = '';
  try { tabOrigin = new URL(tabUrl || '').origin; } catch { return null; }
  return (sites || []).find((s) => {
    for (const raw of [s.origin, s.url]) {
      if (!raw) continue;
      try { if (new URL(raw).origin === tabOrigin) return true; } catch {}
    }
    return false;
  }) || null;
}

async function refresh() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  $('tabUrl').textContent = currentTab?.url || 'No active HTTP(S) tab';
  const canMount = Boolean(currentTab?.url && /^https?:\/\//i.test(currentTab.url));
  $('mountBtn').disabled = !canMount;
  $('copyBtn').disabled = !canMount;

  const state = await browser.runtime.sendMessage({ type: 'GET_STATE' });
  currentState = state;
  const badge = $('statusBadge');
  const health = describeHealth(state);
  badge.textContent = health.badge;
  badge.className = `badge ${health.cls}`;
  $('hint').textContent = health.hint;
  $('hint').style.display = health.hint ? 'block' : 'none';
  if (state.tokenState === 'missing' || state.tokenState === 'rejected') $('settings').open = true;
  $('daemonBase').value = state.daemonBase || 'http://127.0.0.1:47821';
  $('daemonToken').placeholder = state.hasToken
    ? 'Token configured (leave blank to keep). New one: `sliverback token`'
    : 'No token set. Run `sliverback token` and paste it here';
  $('tokenStatus').textContent = state.hasToken ? 'Token: configured' : 'Token: not configured';
  $('killSwitch').checked = Boolean(state.killSwitch);

  if (canMount) {
    const cloneUrl = `sliverback://${currentTab.url.replace('://', '/')}`;
    $('cloneCmd').textContent = `git clone ${cloneUrl}`;
    $('cloneCmd').style.display = 'block';
  }

  const list = $('sitesList');
  const sites = state.sites || [];
  if (!sites.length) {
    list.textContent = state.connected ? 'No mounted sites yet.' : 'Start daemon: sliverback start';
  } else {
    list.innerHTML = '';
    for (const s of sites) {
      const row = document.createElement('div');
      row.className = 'site';
      const info = document.createElement('div');
      const title = document.createElement('div');
      title.textContent = s.siteKey;
      const meta = document.createElement('div');
      meta.className = 'muted';
      meta.textContent = `${s.overrideCount} overrides`;
      if (s.drift?.detected) {
        const chip = document.createElement('span');
        chip.textContent = ' · redeployed';
        chip.title = s.drift.hint || 'Upstream redeployed — run git pull --rebase';
        chip.style.cssText = 'color:#f59e0b;font-weight:600;cursor:help;';
        meta.appendChild(chip);
      }
      if (s.errorCount > 0) {
        const err = document.createElement('span');
        err.textContent = ` · ${s.errorCount} err`;
        err.title = `Run: sliverback logs ${s.siteKey}`;
        err.style.cssText = 'color:#ef4444;font-weight:600;';
        meta.appendChild(err);
      }
      info.append(title, meta);
      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:5px;align-items:center;';
      if (s.overrideCount > 0) {
        const rbBtn = document.createElement('button');
        rbBtn.className = 'secondary';
        rbBtn.textContent = 'Undo';
        rbBtn.title = 'Roll back latest live publication';
        rbBtn.onclick = async () => {
          const res = await browser.runtime.sendMessage({ type: 'ROLLBACK_SITE', siteKey: s.siteKey });
          $('feedback').textContent = res?.ok ? `Rolled back ${s.siteKey}` : `Rollback: ${res?.error || 'unavailable'}`;
          await refresh();
        };
        actions.appendChild(rbBtn);
      }
      const btn = document.createElement('button');
      btn.className = 'secondary';
      btn.textContent = s.enabled ? 'Active' : 'Paused';
      btn.onclick = async () => {
        await browser.runtime.sendMessage({ type: 'TOGGLE_SITE', siteKey: s.siteKey, enabled: !s.enabled });
        await refresh();
      };
      actions.appendChild(btn);
      row.append(info, actions);
      list.appendChild(row);
    }
  }
  await popupAgents?.refresh();
}

$('mountBtn').onclick = async () => {
  if (!currentTab?.url) return;
  $('feedback').textContent = 'Mounting site…';
  const res = await browser.runtime.sendMessage({ type: 'MOUNT_URL', url: currentTab.url });
  $('feedback').textContent = res?.ok ? `Mounted ${res.siteKey} (${res.files?.length || 0} files)` : `Error: ${res?.error || 'failed'}`;
  await refresh();
};

$('copyBtn').onclick = async () => {
  const txt = $('cloneCmd').textContent;
  if (!txt) return;
  await navigator.clipboard.writeText(txt);
  $('feedback').textContent = 'Copied git clone command.';
};

$('healBtn').onclick = async () => {
  const site = siteForTab(currentState?.sites, currentTab?.url);
  if (!site) { $('feedback').textContent = 'Mount the current site first.'; return; }
  $('feedback').textContent = `Healing ${site.siteKey} with SourceMedic…`;
  const res = await browser.runtime.sendMessage({ type: 'HEAL_SITE', siteKey: site.siteKey });
  $('feedback').textContent = res?.ok ? `Healed ${res.healedFiles?.length || 0} files` : `Heal error: ${res?.error || 'failed'}`;
  await refresh();
};

$('saveBtn').onclick = async () => {
  await browser.runtime.sendMessage({
    type: 'SAVE_CONFIG',
    daemonBase: $('daemonBase').value,
    daemonToken: $('daemonToken').value,
    killSwitch: $('killSwitch').checked,
  });
  $('daemonToken').value = ''; // never keep the secret sitting in the field
  $('feedback').textContent = 'Settings saved.';
  await refresh();
};

void refresh();

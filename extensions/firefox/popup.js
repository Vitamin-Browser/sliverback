const $ = (id) => document.getElementById(id);
let currentTab = null;
let currentState = null;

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
  badge.textContent = state.connected ? 'Daemon Online' : 'Daemon Offline';
  badge.className = `badge ${state.connected ? 'ok' : 'err'}`;
  $('daemonBase').value = state.daemonBase || 'http://127.0.0.1:47821';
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
      row.innerHTML = `<div><div>${s.siteKey}</div><div class="muted">${s.overrideCount} overrides</div></div>`;
      const btn = document.createElement('button');
      btn.className = 'secondary';
      btn.textContent = s.enabled ? 'Active' : 'Paused';
      btn.onclick = async () => {
        await browser.runtime.sendMessage({ type: 'TOGGLE_SITE', siteKey: s.siteKey, enabled: !s.enabled });
        await refresh();
      };
      row.appendChild(btn);
      list.appendChild(row);
    }
  }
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
  const site = (currentState?.sites || []).find((s) => currentTab?.url?.startsWith(s.origin || ''));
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
  $('feedback').textContent = 'Settings saved.';
  await refresh();
};

void refresh();

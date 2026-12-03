import { apiFetch, getStatsStreamUrl } from '../shared/bridge.js';
import {
  normalizeSiteKey,
  resolveSiteLevel,
  SITE_LEVEL_META
} from '../shared/site-profile.js';

const $ = (id) => document.getElementById(id);

let activeTab = null;
let currentMode = 'scrub';
let currentQuality = 1080;
let meetActive = false;
let currentSiteLevel = 'aggressive';
let currentSiteKey = '';
let eventSource = null;
let mediaPollHandle = null;

function setMessage(text) {
  const el = $('popup-msg');
  if (el) el.textContent = text || '';
}

function setSwitch(el, on) {
  if (!el) return;
  el.classList.toggle('on', Boolean(on));
  el.setAttribute('aria-checked', on ? 'true' : 'false');
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

function getHostname(urlStr) {
  try {
    const u = new URL(urlStr);
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

/* Fluent Pivot Tabs */
for (const tabBtn of document.querySelectorAll('.pivot-tab')) {
  tabBtn.addEventListener('click', () => {
    const target = tabBtn.dataset.tab;
    for (const btn of document.querySelectorAll('.pivot-tab')) {
      const isSelected = btn === tabBtn;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    }
    for (const pane of document.querySelectorAll('.tab-pane')) {
      const show = pane.id === `tab-${target}`;
      pane.classList.toggle('active', show);
      pane.hidden = !show;
    }
  });
}

function renderPageSecurity() {
  const titleEl = $('site-title');
  const protoEl = $('page-proto');
  const host = getHostname(activeTab?.url);
  if (titleEl) {
    titleEl.textContent = host || 'Edgia Control Center';
  }
  try {
    const u = new URL(activeTab?.url || '');
    if (u.protocol === 'https:') {
      protoEl.textContent = `HTTPS · ${u.hostname}`;
      protoEl.className = 'diag-val ok';
    } else if (u.protocol === 'http:') {
      protoEl.textContent = `HTTP · ${u.hostname}`;
      protoEl.className = 'diag-val warn';
    } else {
      protoEl.textContent = u.protocol.replace(':', '').toUpperCase();
      protoEl.className = 'diag-val';
    }
  } catch {
    protoEl.textContent = 'Internal';
    protoEl.className = 'diag-val';
  }
}

function renderScrubSwitch(mode) {
  const isScrub = mode === 'scrub';
  setSwitch($('toggle-mode'), isScrub);
  const sub = $('toggle-mode-sub');
  if (sub) {
    sub.textContent = isScrub
      ? 'Stripping tracking scripts and pixels'
      : 'Passthrough (scrubbing paused)';
  }
}

function renderMeetSwitch(active) {
  meetActive = Boolean(active);
  setSwitch($('meet-qos-btn'), meetActive);
  const sub = $('meet-qos-sub');
  if (sub) {
    sub.textContent = meetActive
      ? 'Boosting call priority, background prefetch paused'
      : 'Auto-boosts active Google Meet calls';
  }
}

async function refreshMeetPill() {
  const res = await chrome.runtime.sendMessage({ type: 'EDGIER_GET_MEET_QOS' }).catch(() => null);
  if (res) renderMeetSwitch(Boolean(res.active));
}

$('meet-qos-btn')?.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'EDGIER_TOGGLE_MEET_QOS' }).catch(() => null);
  if (res) renderMeetSwitch(Boolean(res.active));
});

function renderStatsPayload(stats) {
  if (!stats) return;
  if (typeof stats.meet_priority_active === 'boolean') {
    renderMeetSwitch(stats.meet_priority_active);
  }
  currentMode = stats.proxy_mode || currentMode;
  renderScrubSwitch(currentMode);

  const caEl = $('ca-badge');
  if (stats.ca_trusted) {
    caEl.textContent = 'Trusted';
    caEl.className = 'diag-val ok';
  } else {
    caEl.textContent = 'Untrusted';
    caEl.className = 'diag-val warn';
  }

  $('s-blocked').textContent = String(stats.blocked_total ?? 0);
  $('s-ads').textContent = String(stats.ads_blocked ?? 0);
  $('s-trackers').textContent = String(stats.trackers_blocked ?? 0);
  $('s-cnames').textContent = String(stats.cnames_uncloaked ?? 0);
  $('s-scrubbed').textContent = String(stats.shadow_scripts_stripped ?? 0);
  $('s-quarantined').textContent = String(stats.quarantined_total ?? 0);
  $('s-saved').textContent = ((stats.bytes_saved || 0) / 1024).toFixed(1);

  const list = $('events-list');
  const events = Array.isArray(stats.recent_events) ? stats.recent_events.slice(0, 5) : [];
  if (events.length === 0) {
    list.innerHTML = '<li class="muted-row">No blocked activity in this session yet.</li>';
    return;
  }
  list.replaceChildren();
  for (const ev of events) {
    const li = document.createElement('li');
    const top = document.createElement('div');
    top.className = 'ev-top';
    const hostSpan = document.createElement('span');
    hostSpan.textContent = ev.host || '-';
    const kindSpan = document.createElement('span');
    kindSpan.className = 'ev-kind';
    kindSpan.textContent = ev.kind || '';
    top.append(hostSpan, kindSpan);

    const detail = document.createElement('div');
    detail.className = 'ev-detail';
    detail.textContent = ev.detail || '';
    li.append(top, detail);
    list.appendChild(li);
  }
}

async function refreshShieldAndStats() {
  const health = await apiFetch('/health', { skipAuth: true });
  const dot = $('shield-dot');
  if (!health.ok || !health.data) {
    $('shield-status').textContent = 'Shield Offline';
    if (dot) dot.className = 'status-dot offline';
    return;
  }
  currentMode = health.data.proxy_mode || 'scrub';
  renderScrubSwitch(currentMode);
  if (dot) dot.className = 'status-dot online';
  $('shield-status').textContent = `Online • v${health.data.version || '0.1.0'} • ${currentMode}`;

  const stats = await apiFetch('/v1/stats');
  if (stats.ok && stats.data) {
    renderStatsPayload(stats.data);
  }
}

async function connectStatsStream() {
  try {
    const streamUrl = await getStatsStreamUrl();
    if (!streamUrl.includes('token=')) return;
    eventSource = new EventSource(streamUrl);
    eventSource.onmessage = (ev) => {
      try {
        renderStatsPayload(JSON.parse(ev.data));
      } catch {
        // Ignore parse error
      }
    };
  } catch {
    // Fallback to single fetch
  }
}

async function refreshCdpBadge() {
  const el = $('cdp-badge');
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 900);
    const resp = await fetch('http://127.0.0.1:9222/json/version', { signal: ctrl.signal });
    clearTimeout(timer);
    if (resp.ok) {
      el.textContent = 'Active (:9222)';
      el.className = 'diag-val ok';
      return;
    }
  } catch {
    // Offline
  }
  el.textContent = 'Off';
  el.className = 'diag-val';
}

async function refreshVaultStatus() {
  const res = await apiFetch('/v1/vault/status');
  const statusEl = $('vault-status-text');
  const lockBtn = $('vault-lock-btn');
  const unlockForm = $('vault-unlock-form');

  if (!res.ok || !res.data) {
    statusEl.textContent = 'Shield offline or unauthenticated';
    lockBtn.classList.add('hidden');
    unlockForm.classList.add('hidden');
    return;
  }
  const st = res.data;
  if (!st.initialized) {
    statusEl.textContent = 'Not initialized (set up in Settings)';
    lockBtn.classList.add('hidden');
    unlockForm.classList.add('hidden');
  } else if (st.locked) {
    statusEl.textContent = `Locked · ${st.count ?? 0} saved entries`;
    lockBtn.classList.add('hidden');
    unlockForm.classList.remove('hidden');
  } else {
    statusEl.textContent = `Unlocked · ${st.count ?? 0} saved entries`;
    lockBtn.classList.remove('hidden');
    unlockForm.classList.add('hidden');
  }
}

async function refreshGoogleSummary() {
  const local = await chrome.storage.local.get(['edgier_google_config']);
  const cfg = local.edgier_google_config || {};
  $('google-email').textContent = cfg.defaultEmail || 'Not set';
}

async function refreshDarkToggle() {
  const host = getHostname(activeTab?.url);
  const sw = $('dark-toggle');
  const sub = $('dark-toggle-sub');
  if (!host) {
    sw.disabled = true;
    setSwitch(sw, true);
    if (sub) sub.textContent = 'Unavailable on internal browser pages';
    return;
  }
  sw.disabled = false;
  const local = await chrome.storage.local.get(['darkExcludedDomains', 'edgier_dark_excluded']);
  const list = local.darkExcludedDomains || local.edgier_dark_excluded || [];
  const excluded = Array.isArray(list) && list.includes(host);
  setSwitch(sw, !excluded);
  if (sub) {
    sub.textContent = excluded
      ? `Light mode override active on ${host}`
      : `Dark mode active on ${host}`;
  }
}

async function refreshPrivateState() {
  if (!activeTab) return;
  const res = await chrome.runtime.sendMessage({
    type: 'EDGIER_GET_WINDOW_PRIVATE_STATE',
    windowId: activeTab.windowId
  });
  const markBtn = $('mark-private');
  const info = $('private-info');
  if (!res) return;
  if (res.isIncognito) {
    markBtn.textContent = 'InPrivate Window';
    markBtn.disabled = true;
    markBtn.classList.remove('active');
    info.textContent = 'Auto-tracked InPrivate';
  } else if (res.isMarked) {
    markBtn.textContent = 'Unmark Private';
    markBtn.disabled = false;
    markBtn.classList.add('active');
    info.textContent = 'Window marked Private';
  } else {
    markBtn.textContent = 'Mark Window Private';
    markBtn.disabled = false;
    markBtn.classList.remove('active');
    info.textContent = 'Normal window';
  }
}

let currentStartupBoost = true;
let currentBackgroundMode = true;

async function refreshStartupPinned() {
  const info = $('startup-pinned-info');
  const [pinnedRes, sysRes] = await Promise.all([
    chrome.runtime.sendMessage({ type: 'EDGIER_GET_STARTUP_PINNED' }).catch(() => null),
    apiFetch('/v1/system/startup')
  ]);
  if (info && pinnedRes?.ok) {
    info.textContent = `${pinnedRes.count} pinned · In memory`;
  }
  if (sysRes.ok && sysRes.data) {
    currentStartupBoost = sysRes.data.startup_boost_enabled !== false;
    currentBackgroundMode = sysRes.data.background_mode_enabled !== false;
    setSwitch($('startup-boost-btn'), currentStartupBoost);
    setSwitch($('bg-mode-btn'), currentBackgroundMode);
    if ($('startup-boost-sub')) {
      $('startup-boost-sub').textContent = currentStartupBoost
        ? 'Pre-warm Edgia & pinned apps at sign-in'
        : 'Startup pre-warming disabled';
    }
    if ($('bg-mode-sub')) {
      $('bg-mode-sub').textContent = currentBackgroundMode
        ? 'Stay warm when windows close'
        : 'Exit completely when last window closes';
    }
  }
}

$('startup-boost-btn')?.addEventListener('click', async () => {
  const next = !currentStartupBoost;
  const res = await apiFetch('/v1/system/startup', {
    method: 'PATCH',
    body: { startup_boost_enabled: next }
  });
  if (res.ok) {
    await refreshStartupPinned();
    setMessage(next ? 'Edgia Startup Boost enabled.' : 'Edgia Startup Boost disabled.');
  } else {
    setMessage(res.error || 'Shield offline.');
  }
});

$('bg-mode-btn')?.addEventListener('click', async () => {
  const next = !currentBackgroundMode;
  const res = await apiFetch('/v1/system/startup', {
    method: 'PATCH',
    body: { background_mode_enabled: next }
  });
  if (res.ok) {
    await refreshStartupPinned();
    setMessage(next ? 'Background mode enabled.' : 'Background mode off (exits cleanly on close).');
  } else {
    setMessage(res.error || 'Shield offline.');
  }
});

$('save-startup-pinned')?.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({
    type: 'EDGIER_SAVE_CURRENT_PINNED_AS_STARTUP',
    windowId: activeTab?.windowId
  }).catch(() => null);
  if (res?.ok) {
    await refreshStartupPinned();
    setMessage(`Saved ${res.count} pinned startup tab(s).`);
  }
});

$('restore-startup-pinned')?.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'EDGIER_RESTORE_STARTUP_PINNED' }).catch(() => null);
  if (res?.ok) {
    await refreshStartupPinned();
    setMessage(res.opened > 0
      ? `Preloaded ${res.opened} missing tab(s) and locked ${res.protectedCount} in memory.`
      : `All ${res.protectedCount} pinned tab(s) prewarmed and kept in memory.`);
  }
});

$('open-options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

$('toggle-mode').addEventListener('click', async () => {
  const next = currentMode === 'scrub' ? 'passthrough' : 'scrub';
  const res = await apiFetch('/v1/config', { method: 'PATCH', body: { proxy_mode: next } });
  if (res.ok && res.data?.proxy_mode) {
    currentMode = res.data.proxy_mode;
    renderScrubSwitch(currentMode);
    $('shield-status').textContent = `Online • v0.1.0 • ${currentMode}`;
  } else {
    setMessage(res.error || 'Failed to switch mode');
  }
});

$('zap-btn').addEventListener('click', async () => {
  if (!activeTab?.id) return;
  try {
    await chrome.tabs.sendMessage(activeTab.id, { type: 'EDGIER_START_ZAP' });
    window.close();
  } catch {
    setMessage('Cannot run Zap on this page.');
  }
});

$('dark-toggle').addEventListener('click', async () => {
  const host = getHostname(activeTab?.url);
  if (!host) return;
  const local = await chrome.storage.local.get(['darkExcludedDomains', 'edgier_dark_excluded']);
  const cur = Array.isArray(local.darkExcludedDomains)
    ? local.darkExcludedDomains
    : (Array.isArray(local.edgier_dark_excluded) ? local.edgier_dark_excluded : []);
  const isLight = !cur.includes(host);
  const next = isLight ? [...cur, host] : cur.filter((d) => d !== host);
  await chrome.storage.local.set({ darkExcludedDomains: next, edgier_dark_excluded: next });
  await apiFetch('/v1/config', { method: 'PATCH', body: { dark_excluded: next } });
  chrome.runtime.sendMessage('pijldokhmiahkjjkamcikbjacejpeaan', {
    type: 'EDGIER_SYNC_DARK_ICON',
    tabId: activeTab?.id,
    host,
    isLight
  }).catch(() => {});
  await refreshDarkToggle();
});

$('mark-private').addEventListener('click', async () => {
  if (!activeTab) return;
  await chrome.runtime.sendMessage({
    type: 'EDGIER_MARK_WINDOW_PRIVATE',
    windowId: activeTab.windowId
  });
  await refreshPrivateState();
});

$('lock-private').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({
    type: 'EDGIER_LOCK_PRIVATE_NOW',
    windowId: activeTab?.windowId
  });
  setMessage(res?.lockedCount > 0 ? `Locked ${res.lockedCount} private tab(s).` : 'No Private/InPrivate tabs to lock.');
});

$('vault-unlock-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = $('vault-pw').value;
  if (!pw) return;
  const res = await apiFetch('/v1/vault/unlock', {
    method: 'POST',
    body: { master_password: pw }
  });
  $('vault-pw').value = '';
  if (res.ok) {
    setMessage('Vault unlocked.');
    await refreshVaultStatus();
  } else {
    setMessage(res.error || 'Unlock failed.');
  }
});

$('vault-lock-btn').addEventListener('click', async () => {
  await apiFetch('/v1/vault/lock', { method: 'POST', body: {} });
  await refreshVaultStatus();
});

$('shot-visible').addEventListener('click', async () => {
  if (!activeTab?.id) return;
  try {
    await chrome.runtime.sendMessage({ type: 'EDGIER_CAPTURE_VISIBLE', tabId: activeTab.id });
    window.close();
  } catch (e) {
    setMessage(e?.message || 'Visible capture failed.');
  }
});

$('shot-area').addEventListener('click', async () => {
  if (!activeTab?.id) return;
  try {
    await chrome.runtime.sendMessage({ type: 'EDGIER_START_AREA_SHOT', tabId: activeTab.id });
    window.close();
  } catch {
    setMessage('Cannot capture area on internal browser pages.');
  }
});

$('shot-full').addEventListener('click', async () => {
  if (!activeTab?.id) return;
  try {
    setMessage('Capturing full page...');
    await chrome.runtime.sendMessage({ type: 'EDGIER_CAPTURE_FULL_PAGE', tabId: activeTab.id });
    window.close();
  } catch {
    setMessage('Cannot full-page capture internal browser pages.');
  }
});

$('open-recorder').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'EDGIER_OPEN_RECORDER' });
  window.close();
});

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return 'stream';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

async function refreshMediaPipeline() {
  const host = getHostname(activeTab?.url);
  const q = host ? `?host=${encodeURIComponent(host)}` : '';
  const [detRes, dlRes] = await Promise.all([
    apiFetch(`/v1/media/detected${q}`),
    apiFetch('/v1/media/downloads')
  ]);

  const mediaList = $('media-list');
  if (detRes.ok && Array.isArray(detRes.data?.items)) {
    const items = detRes.data.items.slice(0, 4);
    if (items.length === 0) {
      mediaList.innerHTML = '<li class="muted-row">No streams captured on recent tabs yet.</li>';
    } else {
      mediaList.replaceChildren();
      for (const item of items) {
        const li = document.createElement('li');
        const row = document.createElement('div');
        row.className = 'media-row';

        const meta = document.createElement('div');
        meta.className = 'media-meta';
        const nameEl = document.createElement('span');
        nameEl.className = 'media-name';
        nameEl.textContent = item.filename_hint || item.host;
        const subEl = document.createElement('span');
        subEl.className = 'media-sub';
        subEl.textContent = `${String(item.kind || 'mp4').toUpperCase()} · ${item.host} · ${formatBytes(item.content_length)}`;
        meta.append(nameEl, subEl);

        const btn = document.createElement('button');
        if (item.drm) {
          btn.className = 'btn-xs';
          btn.disabled = true;
          btn.textContent = 'DRM';
          btn.title = 'DRM-protected stream (download disabled)';
        } else {
          btn.className = 'btn-xs primary';
          btn.textContent = 'Download (6x)';
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            btn.textContent = 'Starting...';
            const r = await apiFetch('/v1/media/download', {
              method: 'POST',
              body: { media_id: item.id }
            });
            if (!r.ok) {
              setMessage(r.error || 'Download failed.');
            }
            await refreshMediaPipeline();
          });
        }
        row.append(meta, btn);
        li.appendChild(row);
        mediaList.appendChild(li);
      }
    }
  }

  const dlList = $('downloads-list');
  let hasActiveJob = false;
  if (dlRes.ok && Array.isArray(dlRes.data?.jobs) && dlRes.data.jobs.length > 0) {
    dlList.classList.remove('hidden');
    dlList.replaceChildren();
    for (const job of dlRes.data.jobs.slice(0, 4)) {
      if (job.status === 'queued' || job.status === 'downloading' || job.status === 'remuxing') {
        hasActiveJob = true;
      }
      const li = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'media-row';

      const meta = document.createElement('div');
      meta.className = 'media-meta';
      const nameEl = document.createElement('span');
      nameEl.className = 'media-name';
      nameEl.textContent = job.filename;
      const subEl = document.createElement('span');
      subEl.className = 'media-sub';
      if (job.status === 'completed') {
        subEl.textContent = `Completed · ${formatBytes(job.bytes_done)} · Scarlet ready`;
      } else if (job.status === 'failed') {
        subEl.textContent = `Failed: ${job.error || 'error'}`;
      } else {
        subEl.textContent = `${job.status} · ${Number(job.pct || 0).toFixed(0)}% · ${Number(job.speed_mbps || 0).toFixed(1)} Mbps`;
      }
      meta.append(nameEl, subEl);
      row.appendChild(meta);

      if (job.status === 'completed' && job.saved_path) {
        const copyBtn = document.createElement('button');
        copyBtn.className = 'btn-xs';
        copyBtn.textContent = 'Copy Path';
        copyBtn.addEventListener('click', async () => {
          await navigator.clipboard.writeText(job.saved_path);
          copyBtn.textContent = 'Copied';
          setTimeout(() => { copyBtn.textContent = 'Copy Path'; }, 1200);
        });
        row.appendChild(copyBtn);
      }
      li.appendChild(row);
      dlList.appendChild(li);
    }
  } else {
    dlList.classList.add('hidden');
  }

  if (hasActiveJob && !mediaPollHandle) {
    mediaPollHandle = setInterval(() => refreshMediaPipeline(), 1000);
  } else if (!hasActiveJob && mediaPollHandle) {
    clearInterval(mediaPollHandle);
    mediaPollHandle = null;
  }
}

$('media-refresh').addEventListener('click', () => refreshMediaPipeline());

function renderQualitySegment(h) {
  currentQuality = Number(h);
  for (const btn of document.querySelectorAll('#quality-segment .seg-btn')) {
    btn.classList.toggle('active', Number(btn.dataset.height) === currentQuality);
  }
}

async function refreshQualityToggle() {
  const local = await chrome.storage.local.get(['preferredVideoHeight']);
  let h = local.preferredVideoHeight;
  if (h === undefined) {
    const cfg = await apiFetch('/v1/config');
    if (cfg.ok && typeof cfg.data?.preferred_video_height === 'number') {
      h = cfg.data.preferred_video_height;
    } else {
      h = 1080;
    }
  }
  renderQualitySegment(h);
}

for (const segBtn of document.querySelectorAll('#quality-segment .seg-btn')) {
  segBtn.addEventListener('click', async () => {
    const next = Number(segBtn.dataset.height);
    renderQualitySegment(next);
    await chrome.storage.local.set({ preferredVideoHeight: next });
    await apiFetch('/v1/config', { method: 'PATCH', body: { preferred_video_height: next } });
  });
}

async function refreshNavGuardPill() {
  const sw = $('nav-guard-btn');
  const sub = $('nav-guard-sub');
  if (!sw) return;
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'EDGIER_GET_NAV_GUARD',
      windowId: activeTab?.windowId
    });
    const enabled = resp?.enabled !== false;
    const isPriv = Boolean(resp?.isPrivate);
    const allowCount = Array.isArray(resp?.allowlist) ? resp.allowlist.length : 0;
    const denyCount = Array.isArray(resp?.denylist) ? resp.denylist.length : 0;
    setSwitch(sw, enabled);
    if (sub) {
      sub.textContent = !enabled
        ? 'Popup and redirect guard paused'
        : (isPriv ? 'Prompts on InPrivate new tabs; allows trusted apps' : 'Blocks unsolicited popups; allows clicks & trusted apps');
    }
    const permSub = $('nav-perms-summary');
    if (permSub) {
      permSub.textContent = `${allowCount} allowed \u00b7 ${denyCount} denied`;
    }
  } catch {
    setSwitch(sw, true);
  }
}

$('nav-guard-btn')?.addEventListener('click', async () => {
  const resp = await chrome.runtime.sendMessage({ type: 'EDGIER_TOGGLE_NAV_GUARD' }).catch(() => null);
  if (resp?.ok) {
    await refreshNavGuardPill();
  }
});

$('manage-nav-perms')?.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'EDGIER_OPEN_NAV_SETTINGS' }).catch(() => {
    chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html#nav-permissions') });
  });
});

let gesturesEnabled = true;
let minimalMenuEnabled = true;

async function refreshUxToggles() {
  const local = await chrome.storage.local.get([
    'edgier_gestures_enabled',
    'edgier_minimal_menu_enabled'
  ]);
  gesturesEnabled = local.edgier_gestures_enabled !== false;
  minimalMenuEnabled = local.edgier_minimal_menu_enabled !== false;
  setSwitch($('gestures-toggle'), gesturesEnabled);
  setSwitch($('minmenu-toggle'), minimalMenuEnabled);
  if ($('gestures-sub')) {
    $('gestures-sub').textContent = gesturesEnabled
      ? 'Flick \u2198 close \u00B7 \u2196 reopen \u00B7 \u2190/\u2192 nav'
      : 'Right-click gestures disabled';
  }
  if ($('minmenu-sub')) {
    $('minmenu-sub').textContent = minimalMenuEnabled
      ? 'Clean Fluent menu (Shift+click for Edge)'
      : 'Native Edge right-click menu active';
  }
}

$('gestures-toggle')?.addEventListener('click', async () => {
  gesturesEnabled = !gesturesEnabled;
  await chrome.storage.local.set({ edgier_gestures_enabled: gesturesEnabled });
  await refreshUxToggles();
  setMessage(gesturesEnabled ? 'Right-click gestures enabled.' : 'Right-click gestures disabled.');
});

$('minmenu-toggle')?.addEventListener('click', async () => {
  minimalMenuEnabled = !minimalMenuEnabled;
  await chrome.storage.local.set({ edgier_minimal_menu_enabled: minimalMenuEnabled });
  await refreshUxToggles();
  setMessage(minimalMenuEnabled ? 'Minimal Fluent context menu enabled.' : 'Native Edge right-click menu restored.');
});

$('pick-media-btn')?.addEventListener('click', async () => {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'EDGIER_START_MEDIA_PICKER',
      tabId: tab.id
    });
    if (resp?.ok) {
      window.close();
    } else {
      setMessage(resp?.error || 'Cannot pick media on internal pages.');
    }
  } catch {
    setMessage('Cannot pick media on internal browser pages.');
  }
});

async function refreshIncognitoBanner() {
  const banner = $('inprivate-banner');
  if (!banner) return;
  try {
    let allowed = null;
    if (chrome.extension?.isAllowedIncognitoAccess) {
      allowed = await new Promise((resolve) => {
        try {
          const maybePromise = chrome.extension.isAllowedIncognitoAccess((res) => resolve(res));
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise.then(resolve, () => resolve(null));
          }
        } catch {
          resolve(null);
        }
      });
    }
    banner.classList.toggle('hidden', allowed !== false);
  } catch {
    banner.classList.add('hidden');
  }
}

$('enable-inprivate-btn')?.addEventListener('click', () => {
  if (chrome.tabs?.create && chrome.runtime?.id) {
    chrome.tabs.create({ url: `edge://extensions/?id=${chrome.runtime.id}` });
    window.close();
  }
});

function renderSiteTuning(host, profiles) {
  const pill = $('site-key-pill');
  const desc = $('site-level-desc');
  const btns = document.querySelectorAll('#site-level-segment .seg-btn');
  currentSiteKey = normalizeSiteKey(host);

  if (!currentSiteKey) {
    currentSiteLevel = 'aggressive';
    if (pill) pill.textContent = 'Browser page';
    for (const btn of btns) {
      btn.disabled = true;
      btn.classList.remove('active', 'native-active');
      if (btn.dataset.level === 'aggressive') btn.classList.add('active');
    }
    if (desc) desc.textContent = 'Per-site tuning applies to http/https pages.';
    return;
  }

  currentSiteLevel = resolveSiteLevel(host, profiles);
  if (pill) pill.textContent = currentSiteKey;
  for (const btn of btns) {
    btn.disabled = false;
    const isThis = btn.dataset.level === currentSiteLevel;
    btn.classList.toggle('active', isThis && currentSiteLevel !== 'native');
    btn.classList.toggle('native-active', isThis && currentSiteLevel === 'native');
  }
  const meta = SITE_LEVEL_META[currentSiteLevel] || SITE_LEVEL_META.aggressive;
  if (desc) desc.textContent = meta.description;
}

async function refreshSiteTuning() {
  const host = getHostname(activeTab?.url);
  const local = await chrome.storage.local.get(['edgier_site_profiles']);
  let profiles = local.edgier_site_profiles && typeof local.edgier_site_profiles === 'object'
    ? local.edgier_site_profiles
    : {};
  renderSiteTuning(host, profiles);

  const cfgRes = await apiFetch('/v1/config');
  if (cfgRes.ok && cfgRes.data && typeof cfgRes.data.site_profiles === 'object') {
    const shieldProfiles = cfgRes.data.site_profiles || {};
    if (Object.keys(shieldProfiles).length > 0) {
      profiles = shieldProfiles;
      await chrome.storage.local.set({ edgier_site_profiles: profiles }).catch(() => {});
      renderSiteTuning(host, profiles);
    }
  }
}

for (const segBtn of document.querySelectorAll('#site-level-segment .seg-btn')) {
  segBtn.addEventListener('click', async () => {
    const host = getHostname(activeTab?.url);
    if (!host) return;
    const nextLevel = segBtn.dataset.level;
    const prevLevel = currentSiteLevel;
    const res = await chrome.runtime.sendMessage({
      type: 'EDGIER_SET_SITE_PROFILE',
      host,
      level: nextLevel
    }).catch(() => null);
    if (res?.ok) {
      renderSiteTuning(host, res.profiles || {});
      const reloadBtn = $('site-reload-btn');
      if (reloadBtn) {
        reloadBtn.classList.toggle('hidden', nextLevel === prevLevel);
      }
      await Promise.all([refreshDarkToggle(), refreshNavGuardPill()]);
      setMessage(`Set ${res.siteKey} to ${SITE_LEVEL_META[nextLevel]?.label || nextLevel}.`);
    } else {
      setMessage(res?.error || 'Could not update site setting.');
    }
  });
}

$('site-reload-btn')?.addEventListener('click', async () => {
  if (activeTab?.id != null) {
    await chrome.tabs.reload(activeTab.id).catch(() => {});
  }
  $('site-reload-btn')?.classList.add('hidden');
});

let windowIsolatePromptEnabled = true;

async function refreshAccountIsolation() {
  const badge = $('account-current-badge');
  const toggle = $('window-isolate-toggle');
  const sub = $('window-isolate-sub');
  const pillsWrap = $('account-pills');
  const res = await chrome.runtime.sendMessage({ type: 'EDGIER_GET_ACCOUNTS' }).catch(() => null);
  if (!res?.ok) return;

  windowIsolatePromptEnabled = res.promptEnabled !== false;
  setSwitch(toggle, windowIsolatePromptEnabled);
  if (sub) {
    sub.textContent = windowIsolatePromptEnabled
      ? 'Prompt to separate account on new window'
      : 'Keep sign-ins automatically on torn-out tabs';
  }
  if (badge) {
    badge.textContent = res.currentAccount?.label
      ? res.currentAccount.label
      : 'Primary';
  }
  if (pillsWrap) {
    pillsWrap.replaceChildren();
    const accounts = Array.isArray(res.accounts) ? res.accounts : [];
    for (const acct of accounts) {
      if (!acct || acct.id === res.currentAccount?.id) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'account-pill-btn';
      btn.textContent = `Open in "${acct.label}"`;
      btn.addEventListener('click', async () => {
        const openRes = await chrome.runtime.sendMessage({
          type: 'EDGIER_ISOLATE_WINDOW_TO_ACCOUNT',
          url: activeTab?.url || '',
          accountId: acct.id,
          createNew: false
        }).catch(() => null);
        if (openRes?.ok) {
          window.close();
        } else {
          setMessage(openRes?.error || 'Could not open separate account window.');
        }
      });
      pillsWrap.appendChild(btn);
    }
  }
}

$('window-isolate-toggle')?.addEventListener('click', async () => {
  const next = !windowIsolatePromptEnabled;
  const res = await chrome.runtime.sendMessage({
    type: 'EDGIER_SET_WINDOW_ISOLATE_PROMPT',
    enabled: next
  }).catch(() => null);
  if (res?.ok) {
    await refreshAccountIsolation();
    setMessage(next ? 'Window account isolation prompt enabled.' : 'Window account isolation prompt muted.');
  }
});

$('account-new-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('account-new-label');
  const label = (input?.value || '').trim();
  const res = await chrome.runtime.sendMessage({
    type: 'EDGIER_ISOLATE_WINDOW_TO_ACCOUNT',
    url: activeTab?.url || '',
    label: label || null,
    createNew: true
  }).catch(() => null);
  if (res?.ok) {
    if (input) input.value = '';
    window.close();
  } else {
    setMessage(res?.error || 'Could not open separate account window (is Shield running?).');
  }
});

async function init() {
  activeTab = await getActiveTab();
  renderPageSecurity();
  await Promise.all([
    refreshIncognitoBanner(),
    refreshShieldAndStats(),
    refreshSiteTuning(),
    refreshAccountIsolation(),
    refreshCdpBadge(),
    refreshVaultStatus(),
    refreshGoogleSummary(),
    refreshDarkToggle(),
    refreshPrivateState(),
    refreshStartupPinned(),
    refreshQualityToggle(),
    refreshMeetPill(),
    refreshNavGuardPill(),
    refreshUxToggles(),
    refreshMediaPipeline()
  ]);
  connectStatsStream();
}

window.addEventListener('unload', () => {
  if (eventSource) eventSource.close();
  if (mediaPollHandle) clearInterval(mediaPollHandle);
});

init();

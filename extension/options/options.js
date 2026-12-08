import {
  apiFetch,
  bootstrapFromNativeHost,
  getBridgeState,
  setApiBase,
  setSessionToken
} from '../shared/bridge.js';
import {
  normalizeSiteKey,
  SITE_LEVEL_META
} from '../shared/site-profile.js';
import {
  NEWTAB_SETTINGS_KEY,
  NEWTAB_IMAGE_DATA_KEY,
  NEWTAB_FAST_CACHE_KEY,
  SEARCH_ENGINES,
  COLOR_SWATCHES,
  TEXTURE_PRESETS,
  DEFAULT_NEWTAB_SETTINGS,
  normalizeNewTabSettings,
  normalizeHexColor,
  getSearchPlaceholder,
  buildBackgroundStyles,
  isSafeImageSource
} from '../shared/newtab-settings.js';
import { compressImageFileToDataUrl } from '../shared/newtab-image.js';
import {
  buildSettingsBackupPayload,
  validateSettingsBackupPayload
} from '../shared/settings-backup.js';

const $ = (id) => document.getElementById(id);

function showMsg(id, text, isErr = false) {
  const el = $(id);
  el.textContent = text || '';
  el.style.color = isErr ? '#f87171' : '#38bdf8';
}

function parseLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function serializeCustomHosts(customHosts) {
  if (!customHosts || typeof customHosts !== 'object') return '';
  return Object.entries(customHosts)
    .map(([host, email]) => (email ? `${host}=${email}` : host))
    .join('\n');
}

function parseCustomHosts(text) {
  const map = {};
  for (const line of parseLines(text)) {
    const idx = line.indexOf('=');
    if (idx === -1) {
      map[line.toLowerCase()] = '';
    } else {
      const host = line.slice(0, idx).trim().toLowerCase();
      const email = line.slice(idx + 1).trim();
      if (host) map[host] = email;
    }
  }
  return map;
}

async function loadSystemStartupSettings() {
  const local = await chrome.storage.local.get([
    'edgier_startup_pinned_urls',
    'edgier_gestures_enabled',
    'edgier_minimal_menu_enabled'
  ]);
  $('sys-gestures-enabled').checked = local.edgier_gestures_enabled !== false;
  $('sys-minimal-menu-enabled').checked = local.edgier_minimal_menu_enabled !== false;
  let urls = Array.isArray(local.edgier_startup_pinned_urls)
    ? local.edgier_startup_pinned_urls
    : [];
  const res = await apiFetch('/v1/system/startup');
  if (res.ok && res.data) {
    $('sys-startup-boost').checked = res.data.startup_boost_enabled !== false;
    $('sys-background-mode').checked = res.data.background_mode_enabled !== false;
    if (Array.isArray(res.data.startup_pinned_urls) && res.data.startup_pinned_urls.length > 0) {
      urls = res.data.startup_pinned_urls;
      await chrome.storage.local.set({ edgier_startup_pinned_urls: urls });
    }
  } else {
    const fallback = await chrome.runtime.sendMessage({ type: 'EDGIER_GET_STARTUP_PINNED' }).catch(() => null);
    if (fallback?.ok && Array.isArray(fallback.urls)) {
      urls = fallback.urls;
    }
  }
  $('sys-startup-urls').value = urls.join('\n');
}

async function loadNavPermissions() {
  const res = await chrome.runtime.sendMessage({ type: 'EDGIER_GET_NAV_GUARD' }).catch(() => null);
  const local = await chrome.storage.local.get([
    'edgier_nav_guard_enabled',
    'edgier_nav_guard_allowlist',
    'edgier_nav_guard_denylist'
  ]);
  const enabled = res?.ok ? res.enabled !== false : local.edgier_nav_guard_enabled !== false;
  const allowlist = Array.isArray(res?.allowlist)
    ? res.allowlist
    : (Array.isArray(local.edgier_nav_guard_allowlist) ? local.edgier_nav_guard_allowlist : []);
  const denylist = Array.isArray(res?.denylist)
    ? res.denylist
    : (Array.isArray(local.edgier_nav_guard_denylist) ? local.edgier_nav_guard_denylist : []);

  $('nav-enabled').checked = enabled;
  renderNavPermList('nav-allow-list', allowlist, 'No saved Always Allow sites.');
  renderNavPermList('nav-deny-list', denylist, 'No saved Always Deny sites.');
}

function renderNavPermList(containerId, list, emptyText) {
  const container = $(containerId);
  if (!container) return;
  container.innerHTML = '';
  if (!list || list.length === 0) {
    container.innerHTML = `<div class="list-item"><span>${escapeHtml(emptyText)}</span></div>`;
    return;
  }
  for (const host of list) {
    const row = document.createElement('div');
    row.className = 'list-item';
    const left = document.createElement('div');
    left.innerHTML = `<strong>${escapeHtml(host)}</strong>`;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn danger';
    del.textContent = 'Remove';
    del.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ type: 'EDGIER_NAV_GUARD_REMOVE_HOST', host }).catch(() => {});
      await loadNavPermissions();
      showMsg('nav-msg', `Removed ${host}.`);
    });
    row.append(left, del);
    container.appendChild(row);
  }
}

$('nav-enabled')?.addEventListener('change', async () => {
  const enabled = $('nav-enabled').checked;
  await chrome.runtime.sendMessage({ type: 'EDGIER_TOGGLE_NAV_GUARD', enabled }).catch(() => {});
  showMsg('nav-msg', enabled ? 'Popup & Redirect Guard enabled.' : 'Popup & Redirect Guard paused.');
});

function normalizeHostInput(raw) {
  let clean = String(raw || '').trim().toLowerCase();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) {
    try { clean = new URL(clean).hostname.toLowerCase(); } catch {}
  } else {
    clean = clean.split('/')[0].split(':')[0].trim();
  }
  return clean;
}

$('nav-add-allow')?.addEventListener('click', async () => {
  const host = normalizeHostInput($('nav-add-host').value);
  if (!host) return showMsg('nav-msg', 'Enter a hostname first.', true);
  await chrome.runtime.sendMessage({ type: 'EDGIER_NAV_GUARD_ALLOW_HOST', host }).catch(() => {});
  $('nav-add-host').value = '';
  await loadNavPermissions();
  showMsg('nav-msg', `Added ${host} to Always Allow.`);
});

$('nav-add-deny')?.addEventListener('click', async () => {
  const host = normalizeHostInput($('nav-add-host').value);
  if (!host) return showMsg('nav-msg', 'Enter a hostname first.', true);
  await chrome.runtime.sendMessage({ type: 'EDGIER_NAV_GUARD_DENY_HOST', host }).catch(() => {});
  $('nav-add-host').value = '';
  await loadNavPermissions();
  showMsg('nav-msg', `Added ${host} to Always Deny.`);
});

async function loadSiteProfiles() {
  const local = await chrome.storage.local.get(['edgier_site_profiles']);
  let profiles = local.edgier_site_profiles && typeof local.edgier_site_profiles === 'object'
    ? { ...local.edgier_site_profiles }
    : {};
  const res = await chrome.runtime.sendMessage({ type: 'EDGIER_GET_SITE_PROFILES' }).catch(() => null);
  if (res?.ok && res.profiles && typeof res.profiles === 'object') {
    profiles = res.profiles;
  }
  renderSiteProfileList(profiles);
}

function renderSiteProfileList(profiles) {
  const container = $('site-tune-list');
  if (!container) return;
  container.innerHTML = '';
  const entries = Object.entries(profiles || {}).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    container.innerHTML = '<div class="list-item"><span>All sites use Aggressive (Default).</span></div>';
    return;
  }
  for (const [host, level] of entries) {
    const row = document.createElement('div');
    row.className = 'list-item';
    const left = document.createElement('div');
    const meta = SITE_LEVEL_META[level] || SITE_LEVEL_META.aggressive;
    left.innerHTML = `<strong>${escapeHtml(host)}</strong> <span style="opacity:0.72;font-size:12px;">(${escapeHtml(meta.label)})</span>`;

    const controls = document.createElement('div');
    controls.className = 'inline';

    const sel = document.createElement('select');
    for (const [val, label] of [
      ['lighter', 'Lighter'],
      ['normal', 'Normal (Ads Only)'],
      ['native', 'Native (No Restrictions)']
    ]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      opt.selected = val === level;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', async () => {
      await chrome.runtime.sendMessage({
        type: 'EDGIER_SET_SITE_PROFILE',
        host,
        level: sel.value
      }).catch(() => {});
      await loadSiteProfiles();
      showMsg('site-tune-msg', `Updated ${host} to ${SITE_LEVEL_META[sel.value]?.label || sel.value}.`);
    });

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn danger';
    resetBtn.textContent = 'Reset';
    resetBtn.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({
        type: 'EDGIER_SET_SITE_PROFILE',
        host,
        level: 'aggressive'
      }).catch(() => {});
      await loadSiteProfiles();
      showMsg('site-tune-msg', `Reset ${host} to Aggressive (Default).`);
    });

    controls.append(sel, resetBtn);
    row.append(left, controls);
    container.appendChild(row);
  }
}

$('site-tune-add')?.addEventListener('click', async () => {
  const host = normalizeSiteKey(normalizeHostInput($('site-tune-host').value));
  const level = $('site-tune-level').value;
  if (!host) return showMsg('site-tune-msg', 'Enter a hostname first.', true);
  await chrome.runtime.sendMessage({
    type: 'EDGIER_SET_SITE_PROFILE',
    host,
    level
  }).catch(() => {});
  $('site-tune-host').value = '';
  await loadSiteProfiles();
  showMsg('site-tune-msg', `Set ${host} to ${SITE_LEVEL_META[level]?.label || level}.`);
});

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.edgier_site_profiles) {
    loadSiteProfiles();
  }
  if (changes.edgier_nav_guard_enabled || changes.edgier_nav_guard_allowlist || changes.edgier_nav_guard_denylist) {
    loadNavPermissions();
  }
  if (changes[NEWTAB_SETTINGS_KEY] || changes[NEWTAB_IMAGE_DATA_KEY]) {
    loadNewTabSettings();
  }
});

let optNtpSettings = { ...DEFAULT_NEWTAB_SETTINGS };
let optNtpUploadedImage = '';

function initNewTabControls() {
  const engSel = $('opt-ntp-engine');
  const texSel = $('opt-ntp-texture');
  const swatchWrap = $('opt-ntp-swatches');
  if (!engSel || !texSel || !swatchWrap) return;

  if (engSel.options.length === 0) {
    for (const eng of SEARCH_ENGINES) {
      const opt = document.createElement('option');
      opt.value = eng.id;
      opt.textContent = eng.label;
      engSel.appendChild(opt);
    }
  }

  if (texSel.options.length === 0) {
    for (const tex of TEXTURE_PRESETS) {
      const opt = document.createElement('option');
      opt.value = tex.id;
      opt.textContent = tex.label;
      texSel.appendChild(opt);
    }
  }

  if (swatchWrap.children.length === 0) {
    for (const hex of COLOR_SWATCHES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ntp-swatch';
      btn.dataset.color = hex;
      btn.style.backgroundColor = hex;
      btn.title = hex;
      btn.setAttribute('aria-label', `Colour ${hex}`);
      btn.addEventListener('click', () => {
        optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgColor: hex });
        syncNewTabForm();
      });
      swatchWrap.appendChild(btn);
    }
  }
}

function renderNewTabPreview() {
  const preview = $('opt-ntp-preview');
  const bg = $('opt-ntp-preview-bg');
  const scrim = $('opt-ntp-preview-scrim');
  const bar = $('opt-ntp-preview-bar');
  if (!preview || !bg || !scrim || !bar) return;

  const styles = buildBackgroundStyles(optNtpSettings, optNtpUploadedImage);
  preview.dataset.tone = styles.tone;
  bg.style.backgroundColor = styles.backgroundColor;
  bg.style.backgroundImage = styles.backgroundImage;
  bg.style.backgroundSize = styles.backgroundSize;
  bg.style.backgroundRepeat = styles.backgroundRepeat;
  bg.style.backgroundPosition = styles.backgroundPosition;
  bg.style.filter = styles.hasImage && styles.blurPx > 0 ? `blur(${Math.min(styles.blurPx, 10)}px)` : 'none';
  scrim.style.opacity = styles.hasImage ? String(styles.overlayOpacity) : '0';
  bar.textContent = getSearchPlaceholder(optNtpSettings);
}

function syncNewTabForm() {
  const s = optNtpSettings;
  $('opt-ntp-engine').value = s.searchEngine;
  $('opt-ntp-custom-wrap').hidden = s.searchEngine !== 'custom';
  $('opt-ntp-custom-url').value = s.customSearchUrl;

  for (const btn of $('opt-ntp-bg-type').querySelectorAll('.ntp-seg-btn')) {
    btn.classList.toggle('active', btn.dataset.bgType === s.bgType);
  }

  $('opt-ntp-color-wrap').hidden = s.bgType === 'image';
  $('opt-ntp-texture-wrap').hidden = s.bgType !== 'texture';
  $('opt-ntp-image-wrap').hidden = s.bgType !== 'image';

  $('opt-ntp-color').value = s.bgColor;
  $('opt-ntp-color-hex').value = s.bgColor;
  for (const sw of $('opt-ntp-swatches').querySelectorAll('.ntp-swatch')) {
    sw.classList.toggle('active', sw.dataset.color === s.bgColor);
  }

  $('opt-ntp-texture').value = s.bgTexture;
  $('opt-ntp-image-url').value = s.bgImageUrl;
  $('opt-ntp-image-fit').value = s.bgImageFit;

  const overlayPct = Math.round(s.bgOverlayOpacity * 100);
  $('opt-ntp-overlay').value = String(overlayPct);
  $('opt-ntp-overlay-val').textContent = `${overlayPct}%`;
  $('opt-ntp-blur').value = String(s.bgBlur);
  $('opt-ntp-blur-val').textContent = `${s.bgBlur}px`;

  renderNewTabPreview();
}

async function loadNewTabSettings() {
  initNewTabControls();
  const local = await chrome.storage.local.get([NEWTAB_SETTINGS_KEY, NEWTAB_IMAGE_DATA_KEY]);
  optNtpSettings = normalizeNewTabSettings(local[NEWTAB_SETTINGS_KEY]);
  optNtpUploadedImage = isSafeImageSource(local[NEWTAB_IMAGE_DATA_KEY]) ? local[NEWTAB_IMAGE_DATA_KEY] : '';
  syncNewTabForm();
}

$('opt-ntp-engine')?.addEventListener('change', () => {
  optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, searchEngine: $('opt-ntp-engine').value });
  syncNewTabForm();
});

$('opt-ntp-custom-url')?.addEventListener('input', () => {
  optNtpSettings = { ...optNtpSettings, customSearchUrl: $('opt-ntp-custom-url').value.trim() };
  renderNewTabPreview();
});

$('opt-ntp-bg-type')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.ntp-seg-btn');
  if (!btn || !btn.dataset.bgType) return;
  optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgType: btn.dataset.bgType });
  syncNewTabForm();
});

$('opt-ntp-color')?.addEventListener('input', () => {
  const hex = normalizeHexColor($('opt-ntp-color').value, optNtpSettings.bgColor);
  optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgColor: hex });
  $('opt-ntp-color-hex').value = hex;
  renderNewTabPreview();
});

$('opt-ntp-color-hex')?.addEventListener('change', () => {
  const hex = normalizeHexColor($('opt-ntp-color-hex').value, '');
  if (!hex) {
    $('opt-ntp-color-hex').value = optNtpSettings.bgColor;
    return showMsg('ntp-msg', 'Enter valid #rrggbb hex colour.', true);
  }
  optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgColor: hex });
  syncNewTabForm();
});

$('opt-ntp-texture')?.addEventListener('change', () => {
  optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgTexture: $('opt-ntp-texture').value });
  renderNewTabPreview();
});

$('opt-ntp-image-file')?.addEventListener('change', async () => {
  const file = $('opt-ntp-image-file').files?.[0];
  $('opt-ntp-image-file').value = '';
  if (!file) return;
  showMsg('ntp-msg', 'Optimizing wallpaper...');
  try {
    const dataUrl = await compressImageFileToDataUrl(file);
    optNtpUploadedImage = dataUrl;
    optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgType: 'image', bgImageUrl: '' });
    syncNewTabForm();
    showMsg('ntp-msg', 'Image ready — click Save New Tab Settings to apply.');
  } catch (err) {
    showMsg('ntp-msg', err?.message || 'Failed to read image.', true);
  }
});

$('opt-ntp-image-url')?.addEventListener('change', () => {
  const raw = $('opt-ntp-image-url').value.trim();
  if (raw && !isSafeImageSource(raw)) {
    return showMsg('ntp-msg', 'Enter a valid http:// or https:// image URL.', true);
  }
  optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgType: 'image', bgImageUrl: raw });
  if (raw) optNtpUploadedImage = '';
  renderNewTabPreview();
});

$('opt-ntp-image-fit')?.addEventListener('change', () => {
  optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgImageFit: $('opt-ntp-image-fit').value });
  renderNewTabPreview();
});

$('opt-ntp-overlay')?.addEventListener('input', () => {
  const pct = Number($('opt-ntp-overlay').value);
  $('opt-ntp-overlay-val').textContent = `${pct}%`;
  optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgOverlayOpacity: pct / 100 });
  renderNewTabPreview();
});

$('opt-ntp-blur')?.addEventListener('input', () => {
  const px = Number($('opt-ntp-blur').value);
  $('opt-ntp-blur-val').textContent = `${px}px`;
  optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgBlur: px });
  renderNewTabPreview();
});

$('opt-ntp-image-clear')?.addEventListener('click', () => {
  optNtpUploadedImage = '';
  optNtpSettings = normalizeNewTabSettings({ ...optNtpSettings, bgType: 'color', bgImageUrl: '' });
  syncNewTabForm();
  showMsg('ntp-msg', 'Image cleared (click Save to persist).');
});

$('save-newtab')?.addEventListener('click', async () => {
  const customUrlRaw = $('opt-ntp-custom-url').value.trim();
  const imgUrlRaw = $('opt-ntp-image-url').value.trim();
  const candidate = normalizeNewTabSettings({
    ...optNtpSettings,
    searchEngine: $('opt-ntp-engine').value,
    customSearchUrl: customUrlRaw,
    bgTexture: $('opt-ntp-texture').value,
    bgImageUrl: imgUrlRaw,
    bgImageFit: $('opt-ntp-image-fit').value,
    bgOverlayOpacity: Number($('opt-ntp-overlay').value) / 100,
    bgBlur: Number($('opt-ntp-blur').value)
  });

  if (candidate.searchEngine === 'custom' && customUrlRaw && !candidate.customSearchUrl) {
    return showMsg('ntp-msg', 'Custom search URL must start with http:// or https://.', true);
  }
  if (imgUrlRaw && !candidate.bgImageUrl) {
    return showMsg('ntp-msg', 'Image URL must be http:// or https://.', true);
  }

  optNtpSettings = candidate;
  const savedUpload = imgUrlRaw ? '' : (isSafeImageSource(optNtpUploadedImage) ? optNtpUploadedImage : '');
  optNtpUploadedImage = savedUpload;

  try {
    await chrome.storage.local.set({
      [NEWTAB_SETTINGS_KEY]: optNtpSettings,
      [NEWTAB_IMAGE_DATA_KEY]: savedUpload
    });
    try {
      localStorage.setItem(NEWTAB_FAST_CACHE_KEY, JSON.stringify(optNtpSettings));
    } catch {}
    syncNewTabForm();
    showMsg('ntp-msg', 'New Tab settings saved & synced.');
  } catch (err) {
    showMsg('ntp-msg', err?.message || 'Storage quota exceeded while saving.', true);
  }
});

$('reset-newtab')?.addEventListener('click', async () => {
  optNtpSettings = { ...DEFAULT_NEWTAB_SETTINGS };
  optNtpUploadedImage = '';
  await chrome.storage.local.set({
    [NEWTAB_SETTINGS_KEY]: optNtpSettings,
    [NEWTAB_IMAGE_DATA_KEY]: ''
  });
  try {
    localStorage.setItem(NEWTAB_FAST_CACHE_KEY, JSON.stringify(optNtpSettings));
  } catch {}
  syncNewTabForm();
  showMsg('ntp-msg', 'Reset New Tab settings to defaults.');
});

async function loadAgentBridgeStatus() {
  const statusEl = $('agent-bridge-status');
  const urlEl = $('agent-mcp-url');
  if (!statusEl || !urlEl) return;
  const res = await apiFetch('/v1/agent/capabilities');
  if (res.ok && res.data?.server) {
    const connected = Boolean(res.data.server.extension_bridge_connected);
    urlEl.textContent = res.data.server.mcp_endpoint || 'http://127.0.0.1:18421/v1/agent/mcp';
    statusEl.textContent = connected
      ? 'Bridge: Extension Online (5 MCP tools)'
      : 'Bridge: Shield Online (reload extension to attach)';
  } else {
    statusEl.textContent = 'Bridge: Shield Offline / Unauthenticated';
  }
}

$('refresh-agent-status')?.addEventListener('click', loadAgentBridgeStatus);

$('copy-agent-mcp')?.addEventListener('click', async () => {
  const { apiBase } = await getBridgeState();
  const snippet = JSON.stringify({
    mcpServers: {
      edgia: {
        url: `${apiBase}/v1/agent/mcp`,
        headers: {
          Authorization: 'Bearer <READ_FROM_%LOCALAPPDATA%/Edgier/auth.token>'
        }
      }
    }
  }, null, 2);
  try {
    await navigator.clipboard.writeText(snippet);
    showMsg('agent-msg', 'Copied MCP server config JSON.');
  } catch {
    showMsg('agent-msg', 'Clipboard blocked; see %LOCALAPPDATA%\\Edgier\\auth.token.', true);
  }
});

async function loadGoogleSettings() {
  const res = await chrome.storage.local.get(['edgier_google_config']);
  const cfg = res.edgier_google_config || {};
  $('g-enabled').checked = cfg.enabled !== false;
  $('g-default-email').value = cfg.defaultEmail || '';
  const svc = cfg.services || {};
  $('g-mail').value = svc['mail.google.com'] || '';
  $('g-drive').value = svc['drive.google.com'] || '';
  $('g-docs').value = svc['docs.google.com'] || '';
  $('g-calendar').value = svc['calendar.google.com'] || '';
  $('g-youtube').value = svc['www.youtube.com'] || '';
  $('g-custom-hosts').value = serializeCustomHosts(cfg.customHosts);
}

async function loadBridgeSettings() {
  const { apiBase, token } = await getBridgeState();
  $('api-base').value = apiBase;
  $('api-token').value = token;
}

async function loadLlmAndZapSettings() {
  const local = await chrome.storage.local.get(['edgier_llm_config', 'edgier_zap_rules', 'zapRules']);
  const llm = local.edgier_llm_config || {};
  $('llm-provider').value = llm.provider || 'none';
  $('llm-model').value = llm.model || '';
  $('llm-endpoint').value = llm.endpoint || '';
  $('llm-key').value = llm.apiKey || '';

  let rules = Array.isArray(local.edgier_zap_rules)
    ? local.edgier_zap_rules
    : (Array.isArray(local.zapRules) ? local.zapRules : []);

  const remote = await apiFetch('/v1/rules/zap');
  if (remote.ok && Array.isArray(remote.data?.rules)) {
    rules = remote.data.rules;
    await chrome.storage.local.set({ edgier_zap_rules: rules, zapRules: rules });
  }
  renderZapRules(rules);
}

function renderZapRules(rules) {
  const container = $('zap-list');
  container.innerHTML = '';
  if (!rules || rules.length === 0) {
    container.innerHTML = '<div class="list-item"><span>No Zap rules saved.</span></div>';
    return;
  }
  for (const r of rules) {
    const row = document.createElement('div');
    row.className = 'list-item';
    const info = document.createElement('div');
    info.innerHTML = `<strong>${escapeHtml(r.domain)}</strong> <code>${escapeHtml(r.selector || r.url_pattern || '')}</code> <small>(${escapeHtml(r.source || 'heuristic')})</small>`;
    const del = document.createElement('button');
    del.className = 'btn danger';
    del.textContent = 'Delete';
    del.addEventListener('click', async () => {
      await apiFetch(`/v1/rules/zap/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
      const cur = await chrome.storage.local.get(['edgier_zap_rules']);
      const next = (cur.edgier_zap_rules || []).filter((x) => x.id !== r.id);
      await chrome.storage.local.set({ edgier_zap_rules: next, zapRules: next });
      renderZapRules(next);
    });
    row.append(info, del);
    container.appendChild(row);
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadVault() {
  const st = await apiFetch('/v1/vault/status');
  const entriesDiv = $('v-entries');
  entriesDiv.innerHTML = '';
  if (!st.ok || !st.data) {
    $('v-status').textContent = 'Status: Shield Offline / Unauthenticated';
    return;
  }
  const data = st.data;
  if (!data.initialized) {
    $('v-status').textContent = 'Status: Uninitialized';
    return;
  }
  if (data.locked) {
    $('v-status').textContent = `Status: Locked (${data.count ?? 0} entries)`;
    return;
  }
  $('v-status').textContent = `Status: Unlocked (${data.count ?? 0} entries)`;
  const exp = await apiFetch('/v1/vault/export?format=json');
  if (exp.ok && exp.data) {
    let parsed = exp.data.data;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch { parsed = []; }
    }
    const list = Array.isArray(parsed) ? parsed : (parsed?.entries || []);
    if (list.length === 0) {
      entriesDiv.innerHTML = '<div class="list-item"><span>Vault is empty.</span></div>';
      return;
    }
    for (const entry of list) {
      const row = document.createElement('div');
      row.className = 'list-item';
      const left = document.createElement('div');
      left.innerHTML = `<strong>${escapeHtml(entry.origin)}</strong> — ${escapeHtml(entry.username)}`;
      const del = document.createElement('button');
      del.className = 'btn danger';
      del.textContent = 'Delete';
      del.addEventListener('click', async () => {
        await apiFetch(`/v1/vault/entry/${encodeURIComponent(entry.id)}`, { method: 'DELETE' });
        await loadVault();
      });
      row.append(left, del);
      entriesDiv.appendChild(row);
    }
  }
}

async function loadPrivateLockState() {
  const st = await chrome.runtime.sendMessage({ type: 'EDGIER_GET_PRIVATE_LOCK_STATE' }).catch(() => null);
  const enabled = Boolean(st?.enabled && st?.pinConfigured);
  const statusEl = $('pin-lock-status');
  if (statusEl) {
    statusEl.textContent = enabled ? 'Status: Enabled (PIN required to disable)' : 'Status: Off (disabled by default)';
  }
  if ($('pin-enable-panel')) $('pin-enable-panel').hidden = enabled;
  if ($('pin-manage-panel')) $('pin-manage-panel').hidden = !enabled;
  if (st) {
    if ($('pin-idle')) $('pin-idle').value = Math.max(15, Number(st.idleSeconds) || 120);
    if ($('pin-minimize')) $('pin-minimize').checked = st.lockOnMinimize !== false;
  }
}

async function loadShieldConfigAndHealth() {
  const health = await apiFetch('/health', { skipAuth: true });
  $('status-line').textContent = health.ok && health.data
    ? `Shield Online • Proxy :${health.data.proxy_port} (${health.data.proxy_mode})`
    : 'Shield Offline (local extension settings still editable)';

  const local = await chrome.storage.local.get([
    'edgier_pin_config',
    'edgier_dark_mode_pref',
    'edgier_dark_remember_per_site',
    'darkExcludedDomains',
    'edgier_dark_excluded',
    'edgier_bypass_mitm'
  ]);
  const pinCfg = local.edgier_pin_config || {};
  if ($('pin-idle')) $('pin-idle').value = Math.max(15, Number(pinCfg.idleSeconds) || 120);
  if ($('pin-minimize')) $('pin-minimize').checked = pinCfg.lockOnMinimize !== false;
  await loadPrivateLockState();
  if ($('cfg-dark-mode-pref')) {
    const rawPref = String(local.edgier_dark_mode_pref || 'dark').toLowerCase();
    $('cfg-dark-mode-pref').value = ['system', 'dark', 'light'].includes(rawPref) ? rawPref : 'dark';
  }
  if ($('cfg-dark-remember-per-site')) {
    $('cfg-dark-remember-per-site').checked = local.edgier_dark_remember_per_site !== false;
  }

  let darkList = local.darkExcludedDomains || local.edgier_dark_excluded || [];
  let bypassList = local.edgier_bypass_mitm || [];

  const cfgRes = await apiFetch('/v1/config');
  if (cfgRes.ok && cfgRes.data) {
    const c = cfgRes.data;
    if (Array.isArray(c.bypass_mitm)) bypassList = c.bypass_mitm;
    if (Array.isArray(c.dark_excluded)) {
      darkList = c.dark_excluded;
      await chrome.storage.local.set({ darkExcludedDomains: darkList, edgier_dark_excluded: darkList });
    }
    if (typeof c.pin_idle_seconds === 'number') {
      $('pin-idle').value = Math.max(15, c.pin_idle_seconds);
    }
    if (typeof c.pin_lock_on_minimize === 'boolean') {
      $('pin-minimize').checked = c.pin_lock_on_minimize;
    }
  }
  $('cfg-bypass').value = (bypassList || []).join('\n');
  $('cfg-dark-excluded').value = (darkList || []).join('\n');
}

function triggerDownload(filename, content, mime = 'text/plain') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// --- Event Handlers ---

$('save-startup-system').addEventListener('click', async () => {
  const startupBoost = $('sys-startup-boost').checked;
  const backgroundMode = $('sys-background-mode').checked;
  const gesturesOn = $('sys-gestures-enabled').checked;
  const minimalMenuOn = $('sys-minimal-menu-enabled').checked;
  const rawUrls = parseLines($('sys-startup-urls').value).filter((u) => /^https?:\/\//i.test(u));
  await chrome.storage.local.set({
    edgier_startup_pinned_urls: rawUrls,
    edgier_gestures_enabled: gesturesOn,
    edgier_minimal_menu_enabled: minimalMenuOn
  });
  const res = await apiFetch('/v1/system/startup', {
    method: 'PATCH',
    body: {
      startup_boost_enabled: startupBoost,
      background_mode_enabled: backgroundMode,
      startup_pinned_urls: rawUrls
    }
  });
  if (res.ok) {
    showMsg('sys-msg', 'Saved & applied to registry (Edge applies Background Mode within seconds or on restart).');
  } else {
    showMsg('sys-msg', 'Pinned URLs saved locally (Shield offline for registry sync).', true);
  }
});

$('pull-current-pinned').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'EDGIER_SAVE_CURRENT_PINNED_AS_STARTUP' }).catch(() => null);
  if (res?.ok && Array.isArray(res.urls)) {
    $('sys-startup-urls').value = res.urls.join('\n');
    showMsg('sys-msg', `Loaded ${res.urls.length} pinned tab(s) and synced.`);
  } else {
    showMsg('sys-msg', 'No pinned http/https tabs found.', true);
  }
});

$('prewarm-startup-now').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'EDGIER_RESTORE_STARTUP_PINNED' }).catch(() => null);
  if (res?.ok) {
    showMsg('sys-msg', res.opened > 0
      ? `Opened ${res.opened} missing app(s) & locked ${res.protectedCount} pinned tab(s) in memory.`
      : `All ${res.protectedCount} pinned tab(s) prewarmed and kept in memory.`);
  } else {
    showMsg('sys-msg', 'Preload trigger failed.', true);
  }
});

$('save-google').addEventListener('click', async () => {
  const config = {
    enabled: $('g-enabled').checked,
    defaultEmail: $('g-default-email').value.trim(),
    services: {
      'mail.google.com': $('g-mail').value.trim(),
      'drive.google.com': $('g-drive').value.trim(),
      'docs.google.com': $('g-docs').value.trim(),
      'calendar.google.com': $('g-calendar').value.trim(),
      'www.youtube.com': $('g-youtube').value.trim()
    },
    customHosts: parseCustomHosts($('g-custom-hosts').value)
  };
  await chrome.storage.local.set({ edgier_google_config: config });
  showMsg('g-msg', 'Google account rules saved.');
});

$('v-init').addEventListener('click', async () => {
  const pw = $('v-master').value;
  if (!pw) return showMsg('v-msg', 'Enter a master password first.', true);
  const res = await apiFetch('/v1/vault/init', { method: 'POST', body: { master_password: pw } });
  $('v-master').value = '';
  if (res.ok) {
    showMsg('v-msg', 'Vault initialized and unlocked.');
    await loadVault();
  } else {
    showMsg('v-msg', res.error || 'Vault init failed.', true);
  }
});

$('v-unlock').addEventListener('click', async () => {
  const pw = $('v-master').value;
  if (!pw) return showMsg('v-msg', 'Enter master password.', true);
  const res = await apiFetch('/v1/vault/unlock', { method: 'POST', body: { master_password: pw } });
  $('v-master').value = '';
  if (res.ok) {
    showMsg('v-msg', 'Vault unlocked.');
    await loadVault();
  } else {
    showMsg('v-msg', res.error || 'Vault unlock failed.', true);
  }
});

$('v-lock').addEventListener('click', async () => {
  const res = await apiFetch('/v1/vault/lock', { method: 'POST', body: {} });
  if (res.ok) {
    showMsg('v-msg', 'Vault locked.');
    await loadVault();
  } else {
    showMsg('v-msg', res.error || 'Failed to lock vault.', true);
  }
});

$('v-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  let origin = $('v-origin').value.trim();
  try {
    origin = new URL(origin).origin;
  } catch {
    return showMsg('v-msg', 'Invalid origin URL.', true);
  }
  const res = await apiFetch('/v1/vault/entry', {
    method: 'POST',
    body: {
      origin,
      username: $('v-user').value.trim(),
      password: $('v-pass').value
    }
  });
  if (res.ok) {
    $('v-pass').value = '';
    showMsg('v-msg', 'Entry saved.');
    await loadVault();
  } else {
    showMsg('v-msg', res.error || 'Failed to save entry.', true);
  }
});

$('v-import-btn').addEventListener('click', async () => {
  const file = $('v-import-file').files?.[0];
  if (!file) return showMsg('v-msg', 'Select a CSV or JSON file first.', true);
  const format = $('v-import-fmt').value;
  const data = await file.text();
  const res = await apiFetch('/v1/vault/import', {
    method: 'POST',
    body: { format, data }
  });
  if (res.ok) {
    showMsg('v-msg', `Imported ${res.data?.imported ?? 0} entry(ies).`);
    await loadVault();
  } else {
    showMsg('v-msg', res.error || 'Import failed.', true);
  }
});

$('v-export-json').addEventListener('click', async () => {
  const res = await apiFetch('/v1/vault/export?format=json');
  if (!res.ok || !res.data) return showMsg('v-msg', res.error || 'Export failed.', true);
  const content = typeof res.data.data === 'string' ? res.data.data : JSON.stringify(res.data.data, null, 2);
  triggerDownload('edgia-vault.json', content, 'application/json');
});

$('v-export-csv').addEventListener('click', async () => {
  const res = await apiFetch('/v1/vault/export?format=csv');
  if (!res.ok || !res.data) return showMsg('v-msg', res.error || 'Export failed.', true);
  const content = typeof res.data.data === 'string' ? res.data.data : String(res.data.data || '');
  triggerDownload('edgia-vault.csv', content, 'text/csv');
});

$('enable-pin-lock')?.addEventListener('click', async () => {
  const pin = $('pin-input')?.value || '';
  const confirm = $('pin-confirm')?.value || '';
  if (pin.length < 4) {
    return showMsg('pin-msg', 'PIN must be at least 4 characters.', true);
  }
  if (pin !== confirm) {
    return showMsg('pin-msg', 'PINs do not match.', true);
  }
  const res = await chrome.runtime.sendMessage({
    type: 'EDGIER_ENABLE_PRIVATE_LOCK',
    pin,
    idleSeconds: Math.max(15, Number($('pin-idle')?.value) || 120),
    lockOnMinimize: $('pin-minimize') ? Boolean($('pin-minimize').checked) : true
  }).catch(() => null);
  if (!res?.ok) {
    return showMsg('pin-msg', res?.error || 'Could not enable Private Lock.', true);
  }
  if ($('pin-input')) $('pin-input').value = '';
  if ($('pin-confirm')) $('pin-confirm').value = '';
  await loadPrivateLockState();
  showMsg('pin-msg', res.shieldSynced ? 'Private Session Lock enabled (PIN saved to Shield + offline).' : 'Private Session Lock enabled (offline PBKDF2).');
});

$('save-pin-settings')?.addEventListener('click', async () => {
  const idleSeconds = Math.max(15, Number($('pin-idle')?.value) || 120);
  const lockOnMinimize = $('pin-minimize') ? Boolean($('pin-minimize').checked) : true;
  const res = await chrome.runtime.sendMessage({
    type: 'EDGIER_UPDATE_PRIVATE_LOCK_SETTINGS',
    idleSeconds,
    lockOnMinimize
  }).catch(() => null);
  if (res?.ok) {
    showMsg('pin-msg', 'Idle & minimize lock settings saved.');
  } else {
    showMsg('pin-msg', res?.error || 'Could not save lock settings.', true);
  }
});

$('disable-pin-lock')?.addEventListener('click', async () => {
  const pin = $('pin-disable-input')?.value || '';
  if (!pin) {
    return showMsg('pin-msg', 'Enter your current PIN to disable Private Lock.', true);
  }
  const res = await chrome.runtime.sendMessage({
    type: 'EDGIER_DISABLE_PRIVATE_LOCK',
    pin
  }).catch(() => null);
  if ($('pin-disable-input')) $('pin-disable-input').value = '';
  if (!res?.ok) {
    return showMsg('pin-msg', res?.error || 'Incorrect PIN. Private Lock remains enabled.', true);
  }
  await loadPrivateLockState();
  showMsg('pin-msg', 'Private Session Lock disabled and all private tabs unlocked.');
});

$('change-pin-btn')?.addEventListener('click', async () => {
  const currentPin = $('pin-change-current')?.value || '';
  const newPin = $('pin-change-new')?.value || '';
  const confirm = $('pin-change-confirm')?.value || '';
  if (!currentPin) {
    return showMsg('pin-msg', 'Enter your current PIN.', true);
  }
  if (newPin.length < 4) {
    return showMsg('pin-msg', 'New PIN must be at least 4 characters.', true);
  }
  if (newPin !== confirm) {
    return showMsg('pin-msg', 'New PINs do not match.', true);
  }
  const res = await chrome.runtime.sendMessage({
    type: 'EDGIER_CHANGE_PRIVATE_PIN',
    currentPin,
    newPin
  }).catch(() => null);
  if ($('pin-change-current')) $('pin-change-current').value = '';
  if ($('pin-change-new')) $('pin-change-new').value = '';
  if ($('pin-change-confirm')) $('pin-change-confirm').value = '';
  if (!res?.ok) {
    return showMsg('pin-msg', res?.error || 'Could not update PIN.', true);
  }
  showMsg('pin-msg', 'Private-Session PIN updated.');
});

$('save-llm').addEventListener('click', async () => {
  const cfg = {
    provider: $('llm-provider').value,
    model: $('llm-model').value.trim(),
    endpoint: $('llm-endpoint').value.trim(),
    apiKey: $('llm-key').value.trim()
  };
  await chrome.storage.local.set({ edgier_llm_config: cfg });
  showMsg('llm-msg', 'LLM settings saved.');
});

$('save-lists').addEventListener('click', async () => {
  const bypass = parseLines($('cfg-bypass').value);
  const darkExcluded = parseLines($('cfg-dark-excluded').value).map((d) => d.toLowerCase());
  const darkModePref = $('cfg-dark-mode-pref')?.value || 'system';
  const rememberPerSite = $('cfg-dark-remember-per-site') ? Boolean($('cfg-dark-remember-per-site').checked) : true;
  await chrome.storage.local.set({
    edgier_dark_mode_pref: darkModePref,
    edgier_dark_remember_per_site: rememberPerSite,
    edgier_bypass_mitm: bypass,
    darkExcludedDomains: darkExcluded,
    edgier_dark_excluded: darkExcluded
  });
  const res = await apiFetch('/v1/config', {
    method: 'PATCH',
    body: {
      bypass_mitm: bypass,
      dark_excluded: darkExcluded
    }
  });
  showMsg('lists-msg', res.ok ? 'Dark mode & lists synced to Shield and storage.' : 'Saved locally (Shield offline).');
});

$('save-bridge').addEventListener('click', async () => {
  const base = await setApiBase($('api-base').value);
  $('api-base').value = base;
  const tok = $('api-token').value.trim();
  if (tok) {
    await setSessionToken(tok);
  }
  showMsg('bridge-msg', 'Bridge settings updated.');
  await refreshAll();
});

$('bootstrap-native').addEventListener('click', async () => {
  const res = await bootstrapFromNativeHost();
  if (res.ok) {
    await loadBridgeSettings();
    showMsg('bridge-msg', 'Bootstrapped from Native Host.');
    await refreshAll();
  } else {
    showMsg('bridge-msg', `Native bootstrap unavailable: ${res.error}`, true);
  }
});

$('refresh-all').addEventListener('click', refreshAll);

async function loadIsolatedAccounts() {
  const local = await chrome.storage.local.get(['edgier_isolate_on_logout']);
  if ($('acct-prompt-toggle')) {
    $('acct-prompt-toggle').checked = local.edgier_isolate_on_logout !== false;
  }
  const container = $('acct-list');
  if (!container) return;
  container.innerHTML = '';

  const res = await apiFetch('/v1/accounts');
  if (!res.ok) {
    container.innerHTML = '<div class="empty">Start Edgia Shield to manage isolated account windows.</div>';
    return;
  }
  const accounts = Array.isArray(res.data?.accounts) ? res.data.accounts : [];
  if (!accounts.length) {
    container.innerHTML = '<div class="empty">No extra isolated accounts yet. Create one above or pull any tab out into a new window.</div>';
    return;
  }
  for (const acct of accounts) {
    const row = document.createElement('div');
    row.className = 'list-item';

    const left = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = acct.label || acct.profile_dir;
    const sub = document.createElement('div');
    sub.className = 'hint';
    sub.textContent = `Profile: ${acct.profile_dir}`;
    left.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'inline';

    const openBtn = document.createElement('button');
    openBtn.className = 'btn';
    openBtn.textContent = 'Open';
    openBtn.addEventListener('click', async () => {
      const r = await apiFetch('/v1/accounts/open', {
        method: 'POST',
        body: { account_id: acct.id }
      });
      showMsg('acct-msg', r.ok ? `Opened ${acct.label}.` : (r.error || 'Could not open account.'), !r.ok);
    });

    const renameBtn = document.createElement('button');
    renameBtn.className = 'btn';
    renameBtn.textContent = 'Rename';
    renameBtn.addEventListener('click', async () => {
      const next = window.prompt('Rename isolated account:', acct.label || '');
      if (next == null) return;
      const trimmed = next.trim();
      if (!trimmed) return showMsg('acct-msg', 'Account name cannot be empty.', true);
      const r = await apiFetch(`/v1/accounts/${encodeURIComponent(acct.id)}`, {
        method: 'PATCH',
        body: { label: trimmed }
      });
      if (r.ok) {
        showMsg('acct-msg', `Renamed to "${r.data?.account?.label || trimmed}".`);
        await loadIsolatedAccounts();
      } else {
        showMsg('acct-msg', r.error || 'Rename failed.', true);
      }
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'btn danger';
    delBtn.textContent = 'Remove';
    delBtn.addEventListener('click', async () => {
      if (!window.confirm(`Remove "${acct.label}" from the saved account switcher?`)) return;
      const r = await apiFetch(`/v1/accounts/${encodeURIComponent(acct.id)}`, { method: 'DELETE' });
      if (r.ok) {
        showMsg('acct-msg', `Removed ${acct.label}.`);
        await loadIsolatedAccounts();
      } else {
        showMsg('acct-msg', r.error || 'Remove failed.', true);
      }
    });

    actions.append(openBtn, renameBtn, delBtn);
    row.append(left, actions);
    container.appendChild(row);
  }
}

$('acct-prompt-toggle')?.addEventListener('change', async () => {
  const enabled = Boolean($('acct-prompt-toggle').checked);
  await chrome.storage.local.set({ edgier_isolate_on_logout: enabled });
  showMsg('acct-msg', enabled ? 'Sign-out window isolation enabled.' : 'Sign-out window isolation disabled.');
});

$('acct-create-btn')?.addEventListener('click', async () => {
  const label = ($('acct-new-label')?.value || '').trim();
  const res = await apiFetch('/v1/accounts/open', {
    method: 'POST',
    body: { label: label || null, create_new: true }
  });
  if (res.ok) {
    if ($('acct-new-label')) $('acct-new-label').value = '';
    showMsg('acct-msg', `Opened isolated window "${res.data?.account?.label || 'New Account'}".`);
    await loadIsolatedAccounts();
  } else {
    showMsg('acct-msg', res.error || 'Could not create isolated account window.', true);
  }
});

function formatBytes(n) {
  const b = Number(n) || 0;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

async function loadFilterListsStatus() {
  const container = $('filter-lists-status');
  if (!container) return;
  container.innerHTML = '';
  const res = await apiFetch('/v1/rules/lists/status');
  if (!res.ok) {
    container.innerHTML = '<div class="empty">Start Edgia Shield to inspect or update filter lists.</div>';
    return;
  }
  const lists = Array.isArray(res.data?.lists) ? res.data.lists : [];
  if (!lists.length) {
    container.innerHTML = '<div class="empty">Only bundled core rules are loaded. Click "Update Filter Lists Now" to fetch community lists.</div>';
    return;
  }
  for (const item of lists) {
    const row = document.createElement('div');
    row.className = 'list-item';
    const dt = item.modified_ms ? new Date(item.modified_ms).toLocaleString() : 'Unknown';
    row.innerHTML = `<div><strong>${item.name}</strong><div class="hint">${formatBytes(item.bytes)} &middot; Updated ${dt}</div></div>`;
    container.appendChild(row);
  }
}

$('update-filter-lists-btn')?.addEventListener('click', async () => {
  const btn = $('update-filter-lists-btn');
  btn.disabled = true;
  showMsg('filter-lists-msg', 'Downloading & hot-reloading filter lists...');
  try {
    const res = await apiFetch('/v1/rules/lists/update', { method: 'POST', timeoutMs: 45000 });
    if (res.ok && res.data) {
      const u = Array.isArray(res.data.updated) ? res.data.updated.length : 0;
      const f = Array.isArray(res.data.failed) ? res.data.failed.length : 0;
      showMsg(
        'filter-lists-msg',
        f > 0 ? `Updated ${u} list(s), ${f} failed.` : `Updated & hot-reloaded ${u} filter list(s).`,
        u === 0 && f > 0
      );
      await loadFilterListsStatus();
    } else {
      showMsg('filter-lists-msg', res.error || 'Filter list update failed.', true);
    }
  } finally {
    btn.disabled = false;
  }
});

$('export-settings-btn')?.addEventListener('click', async () => {
  const [storageLocal, cfgRes, zapRes] = await Promise.all([
    chrome.storage.local.get(null),
    apiFetch('/v1/config'),
    apiFetch('/v1/rules/zap')
  ]);
  const payload = buildSettingsBackupPayload({
    storageLocal,
    shieldConfig: cfgRes.ok ? cfgRes.data : null,
    zapRules: zapRes.ok && Array.isArray(zapRes.data) ? zapRes.data : []
  });
  triggerDownload('edgia-settings-backup.json', JSON.stringify(payload, null, 2), 'application/json');
  showMsg('backup-msg', 'Exported settings backup (zero secrets included).');
});

$('import-settings-btn')?.addEventListener('click', async () => {
  const file = $('import-settings-file')?.files?.[0];
  if (!file) return showMsg('backup-msg', 'Select an edgia-settings-backup.json file first.', true);
  const text = await file.text();
  const validated = validateSettingsBackupPayload(text);
  if (!validated.ok) {
    return showMsg('backup-msg', validated.error || 'Invalid backup file.', true);
  }
  await chrome.storage.local.set(validated.localPatch);
  const cfgRes = await apiFetch('/v1/config', {
    method: 'PATCH',
    body: validated.shieldPatch
  });
  let zapImported = 0;
  for (const r of validated.zapRules) {
    const zr = await apiFetch('/v1/rules/zap', { method: 'POST', body: r });
    if (zr.ok) zapImported += 1;
  }
  showMsg(
    'backup-msg',
    cfgRes.ok
      ? `Settings restored & synced to Shield (${zapImported} zap rule(s)).`
      : 'Settings restored locally (Shield offline).'
  );
  await refreshAll();
});

function pad2(n) {
  return String(Math.max(0, Number(n) || 0)).padStart(2, '0');
}

function syncUpdateControlsVisibility() {
  const mode = $('upd-mode')?.value || 'automatic';
  const cadence = $('upd-cadence')?.value || 'daily';
  const isScheduled = mode === 'scheduled';
  if ($('upd-schedule-wrap')) $('upd-schedule-wrap').hidden = !isScheduled;
  if ($('upd-interval-wrap')) $('upd-interval-wrap').hidden = isScheduled;
  if ($('upd-day-wrap')) $('upd-day-wrap').hidden = !isScheduled || cadence !== 'weekly';
}

function renderUpdateStatus(data) {
  if (!data) return;
  const installed = data.installed_version || chrome.runtime.getManifest?.().version || '0.0.0';
  const st = data.state || {};
  const cfg = data.config || {};
  const latest = st.latest_version || null;

  if ($('upd-version-line')) {
    $('upd-version-line').textContent = latest
      ? `Installed: v${installed}  ·  Latest: v${latest}`
      : `Installed: v${installed}`;
  }

  const pill = $('upd-status-pill');
  if (pill) {
    let label = 'Idle';
    let tone = 'info';
    if (data.staged_ready) {
      label = `Staged v${st.staged_version} — applies on restart`;
      tone = 'ok';
    } else if (st.status === 'downloading') {
      label = 'Downloading & verifying...';
      tone = 'info';
    } else if (st.status === 'checking') {
      label = 'Checking GitHub Releases...';
      tone = 'info';
    } else if (data.update_available) {
      label = `Update available (v${latest})`;
      tone = 'warn';
    } else if (st.status === 'up_to_date') {
      label = 'Up to date';
      tone = 'ok';
    } else if (st.status === 'error') {
      label = 'Check failed';
      tone = 'err';
    } else if (!cfg.enabled) {
      label = 'Auto-updates paused';
      tone = 'warn';
    }
    pill.textContent = label;
    pill.dataset.tone = tone;
  }

  if ($('upd-meta-line')) {
    const parts = [];
    if (st.last_checked_at) {
      parts.push(`Last checked: ${new Date(st.last_checked_at).toLocaleString()}`);
    }
    if (st.last_applied_version) {
      parts.push(`Last applied: v${st.last_applied_version}`);
    }
    if (st.last_error) {
      parts.push(`Error: ${st.last_error}`);
    }
    if (data.staged_ready) {
      parts.push('SHA-256 verified and ready — will apply automatically next time Edgia starts.');
    } else if (!parts.length) {
      parts.push('Updates stage safely in the background and apply on next restart — never interrupting active calls.');
    }
    $('upd-meta-line').textContent = parts.join(' · ');
  }

  if ($('upd-enabled')) $('upd-enabled').checked = cfg.enabled !== false;
  if ($('upd-mode') && cfg.mode) $('upd-mode').value = cfg.mode;
  if ($('upd-interval-hours') && cfg.check_interval_hours) {
    const allowed = ['1', '6', '12', '24'];
    const val = String(cfg.check_interval_hours);
    $('upd-interval-hours').value = allowed.includes(val) ? val : '6';
  }
  if ($('upd-cadence') && cfg.schedule_cadence) $('upd-cadence').value = cfg.schedule_cadence;
  if ($('upd-day') && cfg.schedule_day != null) $('upd-day').value = String(cfg.schedule_day);
  if ($('upd-time') && cfg.schedule_hour != null && cfg.schedule_minute != null) {
    $('upd-time').value = `${pad2(cfg.schedule_hour)}:${pad2(cfg.schedule_minute)}`;
  }
  if ($('upd-git-wrap')) $('upd-git-wrap').hidden = !data.is_git_checkout;
  if ($('upd-allow-git')) $('upd-allow-git').checked = Boolean(cfg.allow_update_git_checkout);

  if ($('upd-stage-btn')) $('upd-stage-btn').hidden = !(data.update_available && !data.staged_ready);
  if ($('upd-apply-btn')) $('upd-apply-btn').hidden = !data.staged_ready;
  if ($('upd-cancel-btn')) $('upd-cancel-btn').hidden = !data.staged_ready;

  syncUpdateControlsVisibility();
}

async function loadUpdateSettings() {
  const res = await apiFetch('/v1/updates/status');
  if (!res.ok || !res.data) {
    const manifestVer = chrome.runtime.getManifest?.().version || '—';
    if ($('upd-version-line')) $('upd-version-line').textContent = `Installed: v${manifestVer}`;
    if ($('upd-status-pill')) {
      $('upd-status-pill').textContent = 'Shield offline';
      $('upd-status-pill').dataset.tone = 'warn';
    }
    syncUpdateControlsVisibility();
    return;
  }
  renderUpdateStatus(res.data);
}

$('upd-mode')?.addEventListener('change', syncUpdateControlsVisibility);
$('upd-cadence')?.addEventListener('change', syncUpdateControlsVisibility);

$('upd-save-btn')?.addEventListener('click', async () => {
  const timeVal = ($('upd-time')?.value || '03:00').split(':');
  const hour = Math.min(23, Math.max(0, Number.parseInt(timeVal[0], 10) || 0));
  const minute = Math.min(59, Math.max(0, Number.parseInt(timeVal[1], 10) || 0));
  const body = {
    enabled: Boolean($('upd-enabled')?.checked),
    mode: $('upd-mode')?.value || 'automatic',
    check_interval_hours: Number.parseInt($('upd-interval-hours')?.value || '6', 10) || 6,
    schedule_cadence: $('upd-cadence')?.value || 'daily',
    schedule_day: Number.parseInt($('upd-day')?.value || '0', 10) || 0,
    schedule_hour: hour,
    schedule_minute: minute,
    allow_update_git_checkout: Boolean($('upd-allow-git')?.checked)
  };
  const res = await apiFetch('/v1/updates/config', { method: 'PATCH', body });
  if (res.ok && res.data?.status) {
    renderUpdateStatus(res.data.status);
    showMsg('upd-msg', 'Update preferences saved.');
  } else {
    showMsg('upd-msg', res.error || 'Could not save update settings.', true);
  }
});

$('upd-check-btn')?.addEventListener('click', async () => {
  const btn = $('upd-check-btn');
  btn.disabled = true;
  showMsg('upd-msg', 'Checking GitHub Releases...');
  try {
    const res = await apiFetch('/v1/updates/check', { method: 'POST', body: {}, timeoutMs: 60000 });
    if (res.ok && res.data) {
      renderUpdateStatus(res.data);
      if (res.data.staged_ready) {
        showMsg('upd-msg', `v${res.data.state.staged_version} downloaded, SHA-256 verified, and staged for next restart.`);
      } else if (res.data.update_available) {
        showMsg('upd-msg', `Edgia v${res.data.state.latest_version} is available.`);
      } else {
        showMsg('upd-msg', `You are on the latest version (v${res.data.installed_version}).`);
      }
    } else {
      if (res.data?.status) renderUpdateStatus(res.data.status);
      showMsg('upd-msg', res.error || 'Update check failed.', true);
    }
  } finally {
    btn.disabled = false;
  }
});

$('upd-stage-btn')?.addEventListener('click', async () => {
  const btn = $('upd-stage-btn');
  btn.disabled = true;
  showMsg('upd-msg', 'Downloading & verifying SHA-256 checksum...');
  try {
    const res = await apiFetch('/v1/updates/stage', { method: 'POST', timeoutMs: 120000 });
    if (res.ok && res.data) {
      renderUpdateStatus(res.data);
      showMsg('upd-msg', `v${res.data.state?.staged_version || ''} staged. It will apply cleanly on next restart.`);
    } else {
      if (res.data?.status) renderUpdateStatus(res.data.status);
      showMsg('upd-msg', res.error || 'Download/stage failed.', true);
    }
  } finally {
    btn.disabled = false;
  }
});

$('upd-apply-btn')?.addEventListener('click', async () => {
  if (!window.confirm('Close Edgia, apply the staged update, and relaunch now?')) return;
  const btn = $('upd-apply-btn');
  btn.disabled = true;
  showMsg('upd-msg', 'Applying update and restarting Edgia...');
  const res = await apiFetch('/v1/updates/apply-restart', { method: 'POST' });
  if (!res.ok) {
    btn.disabled = false;
    showMsg('upd-msg', res.error || 'Could not trigger restart.', true);
  }
});

$('upd-cancel-btn')?.addEventListener('click', async () => {
  const res = await apiFetch('/v1/updates/cancel', { method: 'POST' });
  if (res.ok && res.data) {
    renderUpdateStatus(res.data);
    showMsg('upd-msg', 'Staged update discarded.');
  } else {
    showMsg('upd-msg', res.error || 'Could not discard staged update.', true);
  }
});

async function refreshAll() {
  await loadBridgeSettings();
  await Promise.all([
    loadSystemStartupSettings(),
    loadUpdateSettings(),
    loadNewTabSettings(),
    loadAgentBridgeStatus(),
    loadSiteProfiles(),
    loadNavPermissions(),
    loadGoogleSettings(),
    loadLlmAndZapSettings(),
    loadShieldConfigAndHealth(),
    loadIsolatedAccounts(),
    loadFilterListsStatus(),
    loadVault()
  ]);
}

refreshAll();

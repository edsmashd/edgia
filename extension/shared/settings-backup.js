export const BACKUP_FORMAT = 'edgia-settings-backup';
export const BACKUP_VERSION = 1;

const FORBIDDEN_KEYS = new Set([
  'auth_token',
  'token',
  'master_password',
  'password',
  'vault',
  'pin',
  'pin_hash_phc',
  'edgier_pin_hash',
  'edgier_offline_pin',
  'apiKey',
  'api_key',
  'secret'
]);

function cleanStringList(input, lower = false) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const trimmed = lower ? item.trim().toLowerCase() : item.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function cleanHttpUrlList(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!/^https?:\/\//i.test(trimmed)) continue;
    try {
      const u = new URL(trimmed);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && !out.includes(u.href)) {
        out.push(u.href);
      }
    } catch {
      // Ignore invalid URL
    }
  }
  return out;
}

function cleanSiteProfiles(input) {
  const validLevels = new Set(['aggressive', 'lighter', 'normal', 'native']);
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [k, v] of Object.entries(input)) {
    const key = String(k || '').trim().toLowerCase();
    const lvl = String(v || '').trim().toLowerCase();
    if (key && validLevels.has(lvl) && lvl !== 'aggressive') {
      out[key] = lvl;
    }
  }
  return out;
}

function cleanLlmConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const provider = typeof input.provider === 'string' ? input.provider.trim() : 'none';
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim() : '';
  // Intentionally omit apiKey so secrets are never exported in plaintext backups.
  return { provider, model, endpoint };
}

function cleanZapRules(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const r of input) {
    if (!r || typeof r !== 'object') continue;
    const host = String(r.host || '').trim().toLowerCase();
    const selector = String(r.selector || '').trim();
    const url_pattern = typeof r.url_pattern === 'string' ? r.url_pattern.trim() : null;
    if (!host || !selector) continue;
    out.push({ host, selector, url_pattern: url_pattern || null });
  }
  return out;
}

export function buildSettingsBackupPayload({ storageLocal = {}, shieldConfig = null, zapRules = [] } = {}) {
  const darkExcluded = cleanStringList(
    storageLocal.darkExcludedDomains || storageLocal.edgier_dark_excluded || shieldConfig?.dark_excluded || [],
    true
  );
  const bypassMitm = cleanStringList(
    storageLocal.edgier_bypass_mitm || shieldConfig?.bypass_mitm || [],
    false
  );
  const siteProfiles = cleanSiteProfiles(
    storageLocal.edgier_site_profiles || shieldConfig?.site_profiles || {}
  );

  const settings = {
    site_profiles: siteProfiles,
    dark_excluded: darkExcluded,
    bypass_mitm: bypassMitm,
    nav_guard_enabled: storageLocal.edgier_nav_guard_enabled !== false,
    nav_guard_allowlist: cleanStringList(storageLocal.edgier_nav_guard_allowlist || [], true),
    nav_guard_denylist: cleanStringList(storageLocal.edgier_nav_guard_denylist || [], true),
    isolate_on_logout: storageLocal.edgier_isolate_on_logout !== false,
    dark_mode_pref: ['dark', 'system', 'light'].includes(storageLocal.edgier_dark_mode_pref)
      ? storageLocal.edgier_dark_mode_pref
      : 'dark',
    dark_remember_per_site: storageLocal.edgier_dark_remember_per_site !== false,
    dark_site_overrides: storageLocal.edgier_dark_site_overrides && typeof storageLocal.edgier_dark_site_overrides === 'object'
      ? { ...storageLocal.edgier_dark_site_overrides }
      : {},
    window_fullscreen_mode: ['auto', 'always', 'off'].includes(storageLocal.edgier_window_fullscreen_mode)
      ? storageLocal.edgier_window_fullscreen_mode
      : 'auto'
  };

  if (storageLocal.edgier_google_config && typeof storageLocal.edgier_google_config === 'object') {
    const g = storageLocal.edgier_google_config;
    settings.google_config = {
      enabled: g.enabled !== false,
      defaultEmail: typeof g.defaultEmail === 'string' ? g.defaultEmail.trim() : '',
      services: g.services && typeof g.services === 'object' ? { ...g.services } : {},
      customHosts: g.customHosts && typeof g.customHosts === 'object' ? { ...g.customHosts } : {}
    };
  }

  if (storageLocal.edgier_pin_config && typeof storageLocal.edgier_pin_config === 'object') {
    settings.pin_config = {
      idleSeconds: Math.max(15, Number(storageLocal.edgier_pin_config.idleSeconds) || 120),
      lockOnMinimize: storageLocal.edgier_pin_config.lockOnMinimize !== false
    };
  }

  if (storageLocal.edgier_newtab_settings && typeof storageLocal.edgier_newtab_settings === 'object') {
    const nt = { ...storageLocal.edgier_newtab_settings };
    for (const k of Object.keys(nt)) {
      if (FORBIDDEN_KEYS.has(k)) delete nt[k];
    }
    settings.newtab_settings = nt;
  }

  const llmClean = cleanLlmConfig(storageLocal.edgier_llm_config);
  if (llmClean) {
    settings.llm_config = llmClean;
  }

  const shield = {
    proxy_mode: shieldConfig?.proxy_mode === 'passthrough' ? 'passthrough' : 'scrub',
    nrd_threshold_days: Math.max(1, Number(shieldConfig?.nrd_threshold_days) || 30),
    preferred_video_height: Number(shieldConfig?.preferred_video_height) || 2160,
    startup_pinned_urls: cleanHttpUrlList(shieldConfig?.startup_pinned_urls || [])
  };

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    settings,
    shield,
    zapRules: cleanZapRules(zapRules)
  };
}

export function validateSettingsBackupPayload(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'Invalid JSON file.' };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Backup payload must be a JSON object.' };
  }
  if (parsed.format !== BACKUP_FORMAT) {
    return { ok: false, error: `Unsupported backup format (expected "${BACKUP_FORMAT}").` };
  }
  if (parsed.version !== BACKUP_VERSION) {
    return { ok: false, error: `Unsupported backup version (expected ${BACKUP_VERSION}).` };
  }
  if (!parsed.settings || typeof parsed.settings !== 'object' || Array.isArray(parsed.settings)) {
    return { ok: false, error: 'Backup file is missing the "settings" section.' };
  }

  const s = parsed.settings;
  const darkExcluded = cleanStringList(s.dark_excluded || [], true);
  const bypassMitm = cleanStringList(s.bypass_mitm || [], false);
  const siteProfiles = cleanSiteProfiles(s.site_profiles || {});

  const localPatch = {
    edgier_site_profiles: siteProfiles,
    darkExcludedDomains: darkExcluded,
    edgier_dark_excluded: darkExcluded,
    edgier_bypass_mitm: bypassMitm,
    edgier_nav_guard_enabled: s.nav_guard_enabled !== false,
    edgier_nav_guard_allowlist: cleanStringList(s.nav_guard_allowlist || [], true),
    edgier_nav_guard_denylist: cleanStringList(s.nav_guard_denylist || [], true),
    edgier_isolate_on_logout: s.isolate_on_logout !== false,
    edgier_dark_mode_pref: ['dark', 'system', 'light'].includes(s.dark_mode_pref) ? s.dark_mode_pref : 'dark',
    edgier_dark_remember_per_site: s.dark_remember_per_site !== false,
    edgier_dark_site_overrides: s.dark_site_overrides && typeof s.dark_site_overrides === 'object'
      ? { ...s.dark_site_overrides }
      : {},
    edgier_window_fullscreen_mode: ['auto', 'always', 'off'].includes(s.window_fullscreen_mode)
      ? s.window_fullscreen_mode
      : 'auto'
  };

  if (s.google_config && typeof s.google_config === 'object') {
    localPatch.edgier_google_config = {
      enabled: s.google_config.enabled !== false,
      defaultEmail: typeof s.google_config.defaultEmail === 'string' ? s.google_config.defaultEmail.trim() : '',
      services: s.google_config.services && typeof s.google_config.services === 'object' ? { ...s.google_config.services } : {},
      customHosts: s.google_config.customHosts && typeof s.google_config.customHosts === 'object' ? { ...s.google_config.customHosts } : {}
    };
  }

  if (s.pin_config && typeof s.pin_config === 'object') {
    localPatch.edgier_pin_config = {
      enabled: false,
      idleSeconds: Math.max(15, Number(s.pin_config.idleSeconds) || 120),
      lockOnMinimize: s.pin_config.lockOnMinimize !== false
    };
  }

  if (s.newtab_settings && typeof s.newtab_settings === 'object' && !Array.isArray(s.newtab_settings)) {
    const nt = { ...s.newtab_settings };
    for (const k of Object.keys(nt)) {
      if (FORBIDDEN_KEYS.has(k)) delete nt[k];
    }
    localPatch.edgier_newtab_settings = nt;
  }

  if (s.llm_config && typeof s.llm_config === 'object') {
    const llmClean = cleanLlmConfig(s.llm_config);
    if (llmClean) {
      localPatch.edgier_llm_config = { ...llmClean, apiKey: '' };
    }
  }

  const sh = parsed.shield && typeof parsed.shield === 'object' ? parsed.shield : {};
  const shieldPatch = {
    proxy_mode: sh.proxy_mode === 'passthrough' ? 'passthrough' : 'scrub',
    bypass_mitm: bypassMitm,
    dark_excluded: darkExcluded,
    site_profiles: siteProfiles,
    nrd_threshold_days: Math.max(1, Number(sh.nrd_threshold_days) || 30),
    preferred_video_height: Number(sh.preferred_video_height) || 2160,
    startup_pinned_urls: cleanHttpUrlList(sh.startup_pinned_urls || [])
  };

  if (localPatch.edgier_pin_config) {
    shieldPatch.pin_idle_seconds = localPatch.edgier_pin_config.idleSeconds;
    shieldPatch.pin_lock_on_minimize = localPatch.edgier_pin_config.lockOnMinimize;
  }

  const zapRules = cleanZapRules(parsed.zapRules || []);
  return { ok: true, localPatch, shieldPatch, zapRules };
}

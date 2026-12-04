export const DARK_MODE_PREF_KEY = 'edgier_dark_mode_pref';
export const DARK_REMEMBER_PER_SITE_KEY = 'edgier_dark_remember_per_site';
export const DARK_SITE_OVERRIDES_KEY = 'edgier_dark_site_overrides';
export const DARK_SESSION_OVERRIDES_KEY = 'edgier_dark_session_overrides';

export function normalizeDarkModePref(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'light' || v === 'system' || v === 'dark') return v;
  return 'system';
}

export function hostMatchesDarkPattern(host, pattern) {
  const h = String(host || '').trim().toLowerCase();
  const p = String(pattern || '').trim().toLowerCase();
  if (!h || !p) return false;
  if (p.startsWith('*.')) {
    const suffix = p.slice(2);
    return h === suffix || h.endsWith(`.${suffix}`);
  }
  return h === p || h.endsWith(`.${p}`);
}

export function resolveEffectiveDarkState({
  globalMode = 'system',
  systemPrefersDark = true,
  rememberPerSite = true,
  siteOverrides = {},
  sessionOverrides = {},
  legacyExcludedHosts = [],
  siteProfileTier = 'aggressive',
  host = ''
} = {}) {
  const normMode = normalizeDarkModePref(globalMode);
  const cleanHost = String(host || '').trim().toLowerCase();

  if (siteProfileTier === 'native') {
    return { active: false, isLight: true, source: 'native-profile', hasSiteOverride: false, globalMode: normMode };
  }

  if (cleanHost && sessionOverrides && typeof sessionOverrides === 'object') {
    const sess = sessionOverrides[cleanHost];
    if (sess === 'light' || sess === 'dark') {
      const active = sess === 'dark';
      return { active, isLight: !active, source: 'session-override', hasSiteOverride: true, globalMode: normMode };
    }
  }

  if (cleanHost && rememberPerSite !== false) {
    if (siteOverrides && typeof siteOverrides === 'object') {
      const saved = siteOverrides[cleanHost];
      if (saved === 'light' || saved === 'dark') {
        const active = saved === 'dark';
        return { active, isLight: !active, source: 'site-override', hasSiteOverride: true, globalMode: normMode };
      }
    }
    if (Array.isArray(legacyExcludedHosts) && legacyExcludedHosts.some((pat) => hostMatchesDarkPattern(cleanHost, pat))) {
      return { active: false, isLight: true, source: 'site-override', hasSiteOverride: true, globalMode: normMode };
    }
  }

  if (normMode === 'light') {
    return { active: false, isLight: true, source: 'global-light', hasSiteOverride: false, globalMode: normMode };
  }
  if (normMode === 'system') {
    const active = Boolean(systemPrefersDark);
    return { active, isLight: !active, source: 'global-system', hasSiteOverride: false, globalMode: normMode };
  }
  return { active: true, isLight: false, source: 'global-dark', hasSiteOverride: false, globalMode: normMode };
}

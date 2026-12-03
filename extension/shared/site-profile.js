export const SITE_LEVELS = Object.freeze(['aggressive', 'lighter', 'normal', 'native']);

export const SITE_LEVEL_META = Object.freeze({
  aggressive: {
    label: 'Aggressive',
    shortLabel: 'Default',
    description: 'Full Shield: ad/tracker blocking, HTML scrub, CNAME & Cookie Hybrid'
  },
  lighter: {
    label: 'Lighter',
    shortLabel: 'Lighter',
    description: 'Blocks 3rd-party ads/trackers; skips HTML scrub, cookie banner clicks & 1st-party telemetry'
  },
  normal: {
    label: 'Normal',
    shortLabel: 'Ads Only',
    description: 'Ad blocking only (no tracker blocking, HTML scrub, or Popup Guard)'
  },
  native: {
    label: 'Native',
    shortLabel: 'No Restrictions',
    description: 'Zero restrictions: bypasses MITM & all Edgia scripts (native Edge experience)'
  }
});

/** Normalizes a host into a site-profile key (`www.example.com` -> `example.com`). */
export function normalizeSiteKey(raw) {
  let s = String(raw || '')
    .trim()
    .replace(/^\[+|\]+$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  while (s.startsWith('*.')) {
    s = s.slice(2);
  }
  if (!s) return '';
  if (s.startsWith('www.')) {
    const rest = s.slice(4);
    if (rest.includes('.')) {
      return rest;
    }
  }
  return s;
}

/** Resolves the configured protection level for a hostname (default `'aggressive'`). */
export function resolveSiteLevel(hostname, profiles) {
  if (!profiles || typeof profiles !== 'object') {
    return 'aggressive';
  }
  const norm = String(hostname || '')
    .trim()
    .replace(/^\[+|\]+$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!norm) return 'aggressive';

  const valid = (v) => (SITE_LEVELS.includes(v) ? v : null);
  const direct = valid(profiles[norm]);
  if (direct) return direct;

  const canonical = normalizeSiteKey(norm);
  if (canonical) {
    const canonHit = valid(profiles[canonical]);
    if (canonHit) return canonHit;
  }

  let cur = norm;
  while (true) {
    const dot = cur.indexOf('.');
    if (dot === -1) break;
    cur = cur.slice(dot + 1);
    if (!cur.includes('.')) break;
    const parentHit = valid(profiles[cur]);
    if (parentHit) return parentHit;
  }
  return 'aggressive';
}

/** Returns feature flags active at a given site protection level. */
export function siteCapabilities(level) {
  switch (level) {
    case 'lighter':
      return {
        networkBlocking: 'third_party_all',
        htmlScrub: false,
        cnameQuarantine: false,
        paramStrip: false,
        cookieHybrid: false,
        cosmeticZap: true,
        popupGuard: true,
        ytAdblock: true,
        forceLight: false,
        forceQualityAuto: false,
        customContextMenu: true
      };
    case 'normal':
      return {
        networkBlocking: 'third_party_ads',
        htmlScrub: false,
        cnameQuarantine: false,
        paramStrip: false,
        cookieHybrid: false,
        cosmeticZap: true,
        popupGuard: false,
        ytAdblock: true,
        forceLight: false,
        forceQualityAuto: false,
        customContextMenu: true
      };
    case 'native':
      return {
        networkBlocking: 'none',
        htmlScrub: false,
        cnameQuarantine: false,
        paramStrip: false,
        cookieHybrid: false,
        cosmeticZap: false,
        popupGuard: false,
        ytAdblock: false,
        forceLight: true,
        forceQualityAuto: true,
        customContextMenu: false
      };
    case 'aggressive':
    default:
      return {
        networkBlocking: 'all',
        htmlScrub: true,
        cnameQuarantine: true,
        paramStrip: true,
        cookieHybrid: true,
        cosmeticZap: true,
        popupGuard: true,
        ytAdblock: true,
        forceLight: false,
        forceQualityAuto: false,
        customContextMenu: true
      };
  }
}

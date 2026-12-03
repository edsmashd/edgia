(() => {
  const DEFAULT_HEIGHT = 1080;
  let configuredHeight = DEFAULT_HEIGHT;
  let currentSiteLevel = 'aggressive';

  function resolveSiteLevel(hostname, profiles) {
    if (!profiles || typeof profiles !== 'object') return 'aggressive';
    const norm = String(hostname || '').trim().replace(/^\[+|\]+$/g, '').replace(/\.+$/, '').toLowerCase();
    if (!norm) return 'aggressive';
    const valid = (v) => (v === 'aggressive' || v === 'lighter' || v === 'normal' || v === 'native' ? v : null);
    if (valid(profiles[norm])) return profiles[norm];
    if (norm.startsWith('www.')) {
      const rest = norm.slice(4);
      if (rest.includes('.') && valid(profiles[rest])) return profiles[rest];
    }
    let cur = norm;
    while (cur.includes('.')) {
      cur = cur.slice(cur.indexOf('.') + 1);
      if (!cur.includes('.')) break;
      if (valid(profiles[cur])) return profiles[cur];
    }
    return 'aggressive';
  }

  function publishEffective() {
    const effective = currentSiteLevel === 'native' ? 0 : configuredHeight;
    if (document.documentElement) {
      document.documentElement.dataset.edgierPreferredHeight = String(effective);
    }
  }

  function setConfigured(val) {
    const num = Number(val);
    configuredHeight = Number.isFinite(num) && num >= 0 ? num : DEFAULT_HEIGHT;
    publishEffective();
  }

  publishEffective();

  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    chrome.storage.local.get(['preferredVideoHeight', 'edgier_site_profiles']).then((res) => {
      if (res.edgier_site_profiles) {
        currentSiteLevel = resolveSiteLevel(window.location.hostname, res.edgier_site_profiles);
      }
      if (res.preferredVideoHeight !== undefined) {
        setConfigured(res.preferredVideoHeight);
      } else {
        publishEffective();
      }
    }).catch(() => {});

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.edgier_site_profiles) {
        currentSiteLevel = resolveSiteLevel(window.location.hostname, changes.edgier_site_profiles.newValue);
        publishEffective();
      }
      if (changes.preferredVideoHeight) {
        setConfigured(changes.preferredVideoHeight.newValue);
      }
    });
  }
})();

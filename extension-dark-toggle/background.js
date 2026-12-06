const COMPANION_ID = 'ednpmdiblmigkopkilpfnmmokcdpeiin';

let cachedLightHosts = new Set();
let cacheHydrated = false;
let hydratePromise = null;
let toggleGeneration = 0;
const lightTabIds = new Map(); // tabId -> host (only tabs currently displaying sun icon)

function hostFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

async function hydrateLightHostsCache(force = false) {
  if (cacheHydrated && !force) return cachedLightHosts;
  if (hydratePromise && !force) return hydratePromise;
  const genAtStart = toggleGeneration;
  hydratePromise = (async () => {
    try {
      const res = await chrome.storage.local.get(['lightModeHosts']).catch(() => ({}));
      if (genAtStart === toggleGeneration) {
        const list = Array.isArray(res?.lightModeHosts) ? res.lightModeHosts : [];
        cachedLightHosts = new Set(list.map((h) => String(h).toLowerCase()));
      }
      cacheHydrated = true;
    } catch {
      cacheHydrated = true;
    }
    // Reconcile with Companion asynchronously after initial tab startup settles
    setTimeout(async () => {
      try {
        const resp = await chrome.runtime.sendMessage(COMPANION_ID, {
          type: 'EDGIER_DARK_GET_HOSTS',
          host: ''
        });
        if (genAtStart !== toggleGeneration) return;
        if (resp?.ok && Array.isArray(resp.hosts)) {
          cachedLightHosts = new Set(resp.hosts.map((h) => String(h).toLowerCase()));
          await chrome.storage.local.set({ lightModeHosts: resp.hosts }).catch(() => {});
        }
      } catch {
        // Companion waking up or unavailable; local cache already active
      }
      if (genAtStart !== toggleGeneration) return;
      if (chrome.tabs?.query && (cachedLightHosts.size > 0 || lightTabIds.size > 0)) {
        const tabs = await chrome.tabs.query({}).catch(() => []);
        for (const t of tabs) {
          if (!t?.id) continue;
          const h = hostFromUrl(t.url);
          const isLight = Boolean(h && cachedLightHosts.has(h));
          if (isLight) {
            syncIcon(t.id, true, h, true);
          } else if (lightTabIds.has(t.id)) {
            syncIcon(t.id, false, h, true);
          }
        }
      }
    }, 2500);
    return cachedLightHosts;
  })().finally(() => {
    hydratePromise = null;
  });
  return hydratePromise;
}

async function toggleCompanionHost(host, tabId = null) {
  toggleGeneration += 1;
  try {
    const resp = await chrome.runtime.sendMessage(COMPANION_ID, {
      type: 'EDGIER_DARK_TOGGLE_HOST',
      host,
      tabId
    });
    if (resp?.ok && Array.isArray(resp.hosts)) {
      cachedLightHosts = new Set(resp.hosts.map((h) => String(h).toLowerCase()));
      cacheHydrated = true;
      await chrome.storage.local.set({ lightModeHosts: resp.hosts }).catch(() => {});
      return { isLight: Boolean(resp.isLight), hosts: resp.hosts };
    }
  } catch {
    // Fallback to local state if Companion is temporarily unavailable
  }
  await hydrateLightHostsCache();
  const isLight = !cachedLightHosts.has(host);
  if (isLight) cachedLightHosts.add(host);
  else cachedLightHosts.delete(host);
  const hosts = Array.from(cachedLightHosts);
  await chrome.storage.local.set({ lightModeHosts: hosts }).catch(() => {});
  return { isLight, hosts };
}

async function syncIcon(tabId, isLight, host, force = false) {
  if (!tabId) return;
  const wasLight = lightTabIds.has(tabId);
  // Default manifest icon/title is already Night Mode (moon); zero Chrome API calls needed
  // unless forced (explicit toggle/external sync/post-SW-restart transition back to dark)
  if (!force && !isLight && !wasLight) return;
  if (!force && isLight && wasLight && lightTabIds.get(tabId) === (host || '')) return;

  if (isLight) {
    lightTabIds.set(tabId, host || '');
  } else {
    lightTabIds.delete(tabId);
  }

  const iconSet = isLight
    ? { 16: 'icons/sun16.png', 48: 'icons/sun48.png' }
    : { 16: 'icons/moon16.png', 48: 'icons/moon48.png' };
  const title = isLight
    ? `Day Mode (Light) active on ${host || 'this site'} (click for Dark)`
    : `Night Mode (Dark) active on ${host || 'this site'} (click for Light)`;
  try {
    await chrome.action.setIcon({ tabId, path: iconSet });
    await chrome.action.setTitle({ tabId, title });
  } catch {
    lightTabIds.delete(tabId);
  }
}

hydrateLightHostsCache();

chrome.action.onClicked.addListener(async (tab) => {
  const host = hostFromUrl(tab?.url);
  if (!host || !tab?.id) return;
  const { isLight } = await toggleCompanionHost(host, tab.id);
  // Always force icon update on explicit toggle so MV3 SW idle restarts never strand a sun icon
  await syncIcon(tab.id, isLight, host, true);
  // Keep any sibling tabs on the same host in sync without an onActivated listener
  try {
    const siblings = await chrome.tabs.query({ url: [`http://${host}/*`, `https://${host}/*`] });
    for (const s of siblings) {
      if (s?.id && s.id !== tab.id) syncIcon(s.id, isLight, host, true);
    }
  } catch {
    // Ignore
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  if (cacheHydrated && cachedLightHosts.size === 0 && !lightTabIds.has(tabId)) return;
  const host = hostFromUrl(changeInfo.url || tab?.url);
  if (!host) {
    if (lightTabIds.has(tabId)) syncIcon(tabId, false, '', true);
    return;
  }
  const apply = () => {
    const isLight = cachedLightHosts.has(host);
    // Always force repaint on committed navigation/reload because Chromium resets per-tab
    // action icons back to manifest defaults (moon) on every PrimaryPageChanged event.
    if (isLight || lightTabIds.has(tabId)) {
      syncIcon(tabId, isLight, host, true);
    }
  };
  if (cacheHydrated) {
    apply();
    return;
  }
  hydrateLightHostsCache().then(apply);
});

chrome.tabs.onRemoved?.addListener((tabId) => {
  lightTabIds.delete(tabId);
});

chrome.runtime.onMessageExternal.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'EDGIER_SYNC_DARK_ICON' && msg.tabId) {
      toggleGeneration += 1;
      const host = String(msg.host || '').toLowerCase();
      const isLight = Boolean(msg.isLight);
      if (host) {
        if (isLight) cachedLightHosts.add(host);
        else cachedLightHosts.delete(host);
        chrome.storage.local.set({ lightModeHosts: Array.from(cachedLightHosts) }).catch(() => {});
      }
      await syncIcon(msg.tabId, isLight, host, true);
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ ok: false });
  })();
  return true;
});

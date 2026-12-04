const COMPANION_ID = 'ednpmdiblmigkopkilpfnmmokcdpeiin';
const ONLY_LIGHT_CSS = ':root, html, body, * { color-scheme: only light !important; }';
const LEGACY_INVERT_CSS = [
  'html { filter: invert(1) hue-rotate(180deg) !important; background: #ffffff !important; }',
  'img, video, picture, svg, canvas, iframe { filter: invert(1) hue-rotate(180deg) !important; }'
].join('\n');

function hostFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

async function queryCompanionHostState(host) {
  try {
    const resp = await chrome.runtime.sendMessage(COMPANION_ID, {
      type: 'EDGIER_DARK_GET_HOSTS',
      host: host || ''
    });
    if (resp?.ok) {
      if (Array.isArray(resp.hosts)) {
        await chrome.storage.local.set({ lightModeHosts: resp.hosts });
      }
      if (typeof resp.isLight === 'boolean') {
        return resp.isLight;
      }
      if (Array.isArray(resp.hosts)) {
        return Boolean(host && resp.hosts.includes(host));
      }
    }
  } catch {
    // Companion waking up or unavailable; fall back to local cache
  }
  const res = await chrome.storage.local.get(['lightModeHosts']);
  const list = Array.isArray(res.lightModeHosts) ? res.lightModeHosts : [];
  return Boolean(host && list.includes(host));
}

async function toggleCompanionHost(host, tabId = null) {
  try {
    const resp = await chrome.runtime.sendMessage(COMPANION_ID, {
      type: 'EDGIER_DARK_TOGGLE_HOST',
      host,
      tabId
    });
    if (resp?.ok && Array.isArray(resp.hosts)) {
      await chrome.storage.local.set({ lightModeHosts: resp.hosts });
      return { isLight: Boolean(resp.isLight), hosts: resp.hosts };
    }
  } catch {
    // Fallback to local state if Companion is temporarily unavailable
  }
  const res = await chrome.storage.local.get(['lightModeHosts']);
  const cur = Array.isArray(res.lightModeHosts) ? res.lightModeHosts : [];
  const isLight = !cur.includes(host);
  const hosts = isLight ? [...cur, host] : cur.filter((h) => h !== host);
  await chrome.storage.local.set({ lightModeHosts: hosts });
  return { isLight, hosts };
}

async function clearLegacyInvertCss(tabId) {
  if (!tabId) return;
  try {
    await chrome.scripting.removeCSS({ target: { tabId }, css: LEGACY_INVERT_CSS });
  } catch {
    // Ignore internal pages or non-injected tabs
  }
}

async function applyTabColorScheme(tabId, isLight) {
  if (!tabId) return;
  await clearLegacyInvertCss(tabId);
  try {
    await chrome.scripting.removeCSS({ target: { tabId }, css: ONLY_LIGHT_CSS });
  } catch {
    // Restricted internal pages
  }
}

async function syncIcon(tabId, isLight, host) {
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
    // Ignore closed tab
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  const host = hostFromUrl(tab?.url);
  if (!host || !tab?.id) return;
  const { isLight } = await toggleCompanionHost(host, tab.id);
  await applyTabColorScheme(tab.id, isLight);
  await syncIcon(tab.id, isLight, host);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'loading' && changeInfo.status !== 'complete') return;
  const host = hostFromUrl(tab?.url);
  if (!host) {
    await syncIcon(tabId, false, '');
    return;
  }
  const isLight = await queryCompanionHostState(host);
  await applyTabColorScheme(tabId, isLight);
  await syncIcon(tabId, isLight, host);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    const host = hostFromUrl(tab?.url);
    const isLight = host ? await queryCompanionHostState(host) : false;
    await syncIcon(tabId, isLight, host);
  } catch {
    // Ignore
  }
});

chrome.runtime.onMessageExternal.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'EDGIER_SYNC_DARK_ICON' && msg.tabId) {
      await applyTabColorScheme(msg.tabId, Boolean(msg.isLight));
      await syncIcon(msg.tabId, Boolean(msg.isLight), msg.host || '');
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ ok: false });
  })();
  return true;
});

export function computePinToggleState(tab) {
  const pinned = Boolean(tab && tab.pinned);
  return {
    nextPinned: !pinned,
    icon: pinned
      ? { 16: 'icons/unpin16.png', 48: 'icons/unpin48.png' }
      : { 16: 'icons/pin16.png', 48: 'icons/pin48.png' },
    title: pinned ? 'Unpin tab (Click to unpin)' : 'Pin tab (Click to pin)'
  };
}

async function syncIcon(tab) {
  if (!tab || typeof tab.id !== 'number') return;
  const st = computePinToggleState(tab);
  try {
    await chrome.action.setIcon({ tabId: tab.id, path: st.icon });
    await chrome.action.setTitle({ tabId: tab.id, title: st.title });
  } catch {
    // Ignore closed tab
  }
}

async function syncAllActiveTabs() {
  if (!chrome.tabs?.query) return;
  try {
    const tabs = await chrome.tabs.query({ active: true });
    for (const tab of tabs) {
      await syncIcon(tab);
    }
  } catch {
    // Ignore
  }
}

if (typeof chrome !== 'undefined' && chrome.action && chrome.tabs) {
  chrome.runtime.onInstalled.addListener(() => {
    syncAllActiveTabs();
  });
  chrome.runtime.onStartup.addListener(() => {
    syncAllActiveTabs();
  });

  chrome.action.onClicked.addListener(async (tab) => {
    if (!tab || typeof tab.id !== 'number') return;
    const nextPinned = !Boolean(tab.pinned);
    try {
      const updated = await chrome.tabs.update(tab.id, { pinned: nextPinned });
      await syncIcon(updated || { ...tab, pinned: nextPinned });
    } catch {
      // Ignore restricted tab
    }
  });

  chrome.tabs.onActivated.addListener(async ({ tabId }) => {
    try {
      const tab = await chrome.tabs.get(tabId);
      await syncIcon(tab);
    } catch {
      // Ignore closed tab
    }
  });

  chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
    if (changeInfo.pinned !== undefined || changeInfo.status === 'complete') {
      await syncIcon(tab);
    }
  });

  syncAllActiveTabs();
}

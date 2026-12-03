export function shouldCloseOnActionClick(tab) {
  return Boolean(tab && typeof tab.id === 'number' && !tab.pinned);
}

export function selectOtherUnpinnedTabs(tabs, activeTabId) {
  return (Array.isArray(tabs) ? tabs : [])
    .filter((t) => t && typeof t.id === 'number' && !t.pinned && t.id !== activeTabId)
    .map((t) => t.id);
}

export function selectTabsBelowUnpinned(tabs, activeTab) {
  const activeIdx = typeof activeTab?.index === 'number' ? activeTab.index : -1;
  if (activeIdx < 0) return [];
  return (Array.isArray(tabs) ? tabs : [])
    .filter((t) => t && typeof t.id === 'number' && !t.pinned && typeof t.index === 'number' && t.index > activeIdx)
    .map((t) => t.id);
}

export function selectAllUnpinnedTabs(tabs) {
  return (Array.isArray(tabs) ? tabs : [])
    .filter((t) => t && typeof t.id === 'number' && !t.pinned)
    .map((t) => t.id);
}

const MENU_ITEMS = [
  { id: 'edgier-close-others', title: 'Close other unpinned tabs' },
  { id: 'edgier-close-below', title: 'Close tabs below' },
  { id: 'edgier-close-all-unpinned', title: 'Close all unpinned tabs' },
  { id: 'edgier-reopen-closed', title: 'Reopen last closed tab' },
  { id: 'edgier-force-close-pinned', title: 'Close this pinned tab' }
];

function registerContextMenus() {
  if (!chrome.contextMenus?.removeAll || !chrome.contextMenus?.create) return;
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime?.lastError;
    for (const item of MENU_ITEMS) {
      chrome.contextMenus.create(
        {
          id: item.id,
          title: item.title,
          contexts: ['action']
        },
        () => {
          void chrome.runtime?.lastError;
        }
      );
    }
  });
}

async function syncIcon(tab) {
  if (!tab || typeof tab.id !== 'number') return;
  const pinned = Boolean(tab.pinned);
  const iconSet = { 16: 'icons/close16.png', 48: 'icons/close48.png' };
  const title = pinned
    ? 'Pinned tab protected (Right-click \u2192 "Close this pinned tab" or cleanup)'
    : 'Close tab (Click to close \u00B7 Right-click for cleanup)';
  try {
    await chrome.action.setIcon({ tabId: tab.id, path: iconSet });
    await chrome.action.setTitle({ tabId: tab.id, title });
  } catch {
    // Ignore closed tab
  }
}

async function flashPinnedProtectionBadge(tabId) {
  if (typeof tabId !== 'number') return;
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#4CC2FF' });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ tabId, color: '#0F1720' });
    }
    await chrome.action.setBadgeText({ tabId, text: 'PIN' });
    setTimeout(() => {
      chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    }, 1200);
  } catch {
    // Ignore closed tab
  }
}

if (typeof chrome !== 'undefined' && chrome.action) {
  chrome.runtime.onInstalled.addListener(() => {
    registerContextMenus();
  });
  chrome.runtime.onStartup.addListener(() => {
    registerContextMenus();
  });

  chrome.action.onClicked.addListener(async (tab) => {
    if (shouldCloseOnActionClick(tab)) {
      await chrome.tabs.remove(tab.id).catch(() => {});
    } else if (tab && typeof tab.id === 'number') {
      await flashPinnedProtectionBadge(tab.id);
    }
  });

  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    const winId = tab?.windowId;
    if (info.menuItemId === 'edgier-reopen-closed') {
      if (chrome.sessions?.restore) {
        await chrome.sessions.restore().catch(() => {});
      }
      return;
    }
    if (info.menuItemId === 'edgier-force-close-pinned') {
      if (typeof tab?.id === 'number') {
        await chrome.tabs.remove(tab.id).catch(() => {});
      }
      return;
    }
    const queryOpts = typeof winId === 'number' ? { windowId: winId } : { currentWindow: true };
    const tabs = await chrome.tabs.query(queryOpts).catch(() => []);
    let targetIds = [];
    if (info.menuItemId === 'edgier-close-others') {
      targetIds = selectOtherUnpinnedTabs(tabs, tab?.id);
    } else if (info.menuItemId === 'edgier-close-below') {
      targetIds = selectTabsBelowUnpinned(tabs, tab);
    } else if (info.menuItemId === 'edgier-close-all-unpinned') {
      targetIds = selectAllUnpinnedTabs(tabs);
    }
    if (targetIds.length > 0) {
      await chrome.tabs.remove(targetIds).catch(() => {});
    }
  });

  chrome.tabs.onActivated.addListener(async ({ tabId }) => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    await syncIcon(tab);
  });

  chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
    if ('pinned' in changeInfo || changeInfo.status === 'complete') {
      await syncIcon(tab);
    }
  });
}

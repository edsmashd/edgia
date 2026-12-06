const COMPANION_ID = 'ednpmdiblmigkopkilpfnmmokcdpeiin';
const PINNED_CONFIRM_WINDOW_MS = 4000;

export function shouldCloseOnActionClick(tab) {
  return Boolean(tab && typeof tab.id === 'number' && !tab.pinned);
}

export function evaluateActionClick(tab, pendingConfirmAt, now = Date.now(), confirmWindowMs = PINNED_CONFIRM_WINDOW_MS) {
  if (!tab || typeof tab.id !== 'number') return 'ignore';
  if (!tab.pinned) return 'close';
  if (typeof pendingConfirmAt === 'number' && pendingConfirmAt > 0 && (now - pendingConfirmAt) <= confirmWindowMs) {
    return 'confirm_close';
  }
  return 'prompt_pinned';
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

const pinnedTitleTabIds = new Set();

async function syncIcon(tab, force = false) {
  if (!tab || typeof tab.id !== 'number') return;
  const pinned = Boolean(tab.pinned);
  const hadPinnedTitle = pinnedTitleTabIds.has(tab.id);
  // Default manifest title is already exact for unpinned tabs; zero Chrome API calls needed
  // unless forced (explicit unpin transition after MV3 SW idle restart)
  if (!force && !pinned && !hadPinnedTitle) return;
  if (!force && pinned && hadPinnedTitle) return;
  if (pinned) pinnedTitleTabIds.add(tab.id);
  else pinnedTitleTabIds.delete(tab.id);
  const title = pinned
    ? 'Close pinned tab (Click to confirm \u00B7 Right-click for cleanup)'
    : 'Close tab (Click to close \u00B7 Right-click for cleanup)';
  try {
    await chrome.action.setTitle({ tabId: tab.id, title });
  } catch {
    pinnedTitleTabIds.delete(tab.id);
  }
}

const pendingPinnedConfirm = new Map();

function clearPendingPinnedConfirm(tabId) {
  const rec = pendingPinnedConfirm.get(tabId);
  if (!rec) return;
  if (rec.timer) clearTimeout(rec.timer);
  pendingPinnedConfirm.delete(tabId);
  if (typeof tabId === 'number' && chrome.action?.setBadgeText) {
    chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  }
}

async function promptPinnedCloseConfirmation(tab) {
  const tabId = tab?.id;
  if (typeof tabId !== 'number') return;
  clearPendingPinnedConfirm(tabId);

  const timer = setTimeout(() => {
    clearPendingPinnedConfirm(tabId);
  }, PINNED_CONFIRM_WINDOW_MS);
  pendingPinnedConfirm.set(tabId, { at: Date.now(), timer });

  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#FCE100' });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ tabId, color: '#14161A' });
    }
    await chrome.action.setBadgeText({ tabId, text: '?' });
    await chrome.action.setTitle({
      tabId,
      title: 'Click X again (or confirm on page) to close pinned tab'
    });
  } catch {
    // Ignore closed tab
  }

  chrome.runtime.sendMessage(COMPANION_ID, {
    type: 'EDGIER_CONFIRM_CLOSE_PINNED_TAB',
    tabId,
    title: tab.title || ''
  }).catch(() => {});
}

if (typeof chrome !== 'undefined' && chrome.action) {
  chrome.runtime.onInstalled.addListener(() => {
    registerContextMenus();
  });
  chrome.runtime.onStartup.addListener(() => {
    registerContextMenus();
  });

  chrome.action.onClicked.addListener(async (tab) => {
    const tabId = tab?.id;
    const pendingAt = typeof tabId === 'number' ? pendingPinnedConfirm.get(tabId)?.at : undefined;
    const verdict = evaluateActionClick(tab, pendingAt, Date.now(), PINNED_CONFIRM_WINDOW_MS);
    if (verdict === 'close' || verdict === 'confirm_close') {
      if (typeof tabId === 'number') clearPendingPinnedConfirm(tabId);
      await chrome.tabs.remove(tabId).catch(() => {});
    } else if (verdict === 'prompt_pinned') {
      await promptPinnedCloseConfirmation(tab);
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

  chrome.tabs.query?.({ pinned: true }).then((tabs) => {
    for (const t of tabs || []) syncIcon(t);
  }).catch(() => {});

  chrome.tabs.onCreated?.addListener((tab) => {
    if (tab?.pinned) syncIcon(tab, true);
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if ('pinned' in changeInfo) {
      if (changeInfo.pinned === false) clearPendingPinnedConfirm(tabId);
      // Force update on explicit pinned transitions so MV3 SW idle restarts never strand stale tooltips
      syncIcon(tab, true);
      return;
    }
    // Chromium resets per-tab action titles on committed navigations/reloads; restore only for pinned tabs (0 work on unpinned tabs)
    if (changeInfo.status === 'complete' && tab?.pinned) {
      syncIcon(tab, true);
    }
  });

  chrome.tabs.onRemoved?.addListener((tabId) => {
    pinnedTitleTabIds.delete(tabId);
    clearPendingPinnedConfirm(tabId);
  });
}

(() => {
  'use strict';

  const DEFAULT_ENABLED = true;

  if (window.__edgierNavBridgeAbort) {
    try {
      window.__edgierNavBridgeAbort.abort();
    } catch {}
  }
  const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
  if (abortCtrl) {
    window.__edgierNavBridgeAbort = abortCtrl;
  }

  let globalNavEnabled = DEFAULT_ENABLED;
  let globalNoAutoNewTabs = true;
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

  function publishDataset({ enabled, noAutoNewTabs, isPrivate, isPinned, allowlist, denylist, siteLevel }) {
    const root = document.documentElement;
    if (!root) return;
    if (typeof enabled === 'boolean') {
      globalNavEnabled = enabled;
    }
    if (typeof noAutoNewTabs === 'boolean') {
      globalNoAutoNewTabs = noAutoNewTabs;
    }
    if (typeof siteLevel === 'string') {
      currentSiteLevel = siteLevel;
    }
    root.dataset.edgierSiteLevel = currentSiteLevel;
    const effectiveNav = globalNavEnabled && currentSiteLevel !== 'normal' && currentSiteLevel !== 'native';
    root.dataset.edgierNavGuard = effectiveNav ? '1' : '0';
    root.dataset.edgierNoAutoNewTabs = globalNoAutoNewTabs && currentSiteLevel !== 'native' ? '1' : '0';
    if (typeof isPrivate === 'boolean') {
      root.dataset.edgierPrivate = isPrivate ? '1' : '0';
    }
    if (typeof isPinned === 'boolean') {
      root.dataset.edgierTabPinned = isPinned ? '1' : '0';
    }
    if (Array.isArray(allowlist)) {
      root.dataset.edgierNavAllowlist = JSON.stringify(allowlist);
    }
    if (Array.isArray(denylist)) {
      root.dataset.edgierNavDenylist = JSON.stringify(denylist);
    }
  }

  const initialIncognito =
    typeof chrome !== 'undefined' && Boolean(chrome.extension?.inIncognitoContext);
  publishDataset({
    enabled: DEFAULT_ENABLED,
    noAutoNewTabs: true,
    isPrivate: initialIncognito,
    allowlist: [],
    denylist: [],
    siteLevel: 'aggressive',
  });

  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    chrome.storage.local
      .get(['edgier_nav_guard_enabled', 'edgier_no_auto_new_tabs', 'edgier_nav_guard_allowlist', 'edgier_nav_guard_denylist', 'edgier_site_profiles', 'edgier_has_marked_private_windows'])
      .then((res) => {
        const enabled =
          typeof res.edgier_nav_guard_enabled === 'boolean'
            ? res.edgier_nav_guard_enabled
            : DEFAULT_ENABLED;
        const noAutoNewTabs = res.edgier_no_auto_new_tabs !== false;
        const allowlist = Array.isArray(res.edgier_nav_guard_allowlist)
          ? res.edgier_nav_guard_allowlist
          : [];
        const denylist = Array.isArray(res.edgier_nav_guard_denylist)
          ? res.edgier_nav_guard_denylist
          : [];
        const siteLevel = resolveSiteLevel(window.location.hostname, res.edgier_site_profiles);
        publishDataset({ enabled, noAutoNewTabs, allowlist, denylist, siteLevel });
        // Only query SW when a window has been marked private; avoids per-frame SW wakeup on normal tabs
        if (
          !initialIncognito &&
          res.edgier_has_marked_private_windows === true &&
          chrome.runtime?.sendMessage
        ) {
          chrome.runtime
            .sendMessage({ type: 'EDGIER_GET_NAV_GUARD' })
            .then((resp) => {
              if (!resp || !resp.ok) return;
              publishDataset({
                enabled: resp.enabled !== false,
                isPrivate: Boolean(resp.isPrivate || initialIncognito),
                allowlist: Array.isArray(resp.allowlist) ? resp.allowlist : [],
                denylist: Array.isArray(resp.denylist) ? resp.denylist : [],
              });
            })
            .catch(() => {});
        }
      })
      .catch(() => {});

    const onStorageChanged = (changes, area) => {
      if (area !== 'local') return;
      if (changes.edgier_nav_guard_enabled) {
        publishDataset({
          enabled: changes.edgier_nav_guard_enabled.newValue !== false,
        });
      }
      if (changes.edgier_no_auto_new_tabs) {
        publishDataset({
          noAutoNewTabs: changes.edgier_no_auto_new_tabs.newValue !== false,
        });
      }
      if (changes.edgier_site_profiles) {
        publishDataset({
          siteLevel: resolveSiteLevel(window.location.hostname, changes.edgier_site_profiles.newValue),
        });
      }
      if (changes.edgier_nav_guard_allowlist) {
        publishDataset({
          allowlist: Array.isArray(changes.edgier_nav_guard_allowlist.newValue)
            ? changes.edgier_nav_guard_allowlist.newValue
            : [],
        });
      }
      if (changes.edgier_nav_guard_denylist) {
        publishDataset({
          denylist: Array.isArray(changes.edgier_nav_guard_denylist.newValue)
            ? changes.edgier_nav_guard_denylist.newValue
            : [],
        });
      }
    };
    chrome.storage.onChanged.addListener(onStorageChanged);
    if (abortCtrl) {
      abortCtrl.signal.addEventListener('abort', () => {
        try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch {}
      }, { once: true });
    }
  }

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    const onRuntimeMessage = (msg) => {
      if (!msg) return;
      if (msg.type === 'EDGIER_NAV_GUARD_SHOW_PROMPT' || msg.type === 'EDGIER_NAV_GUARD_SHOW_BLOCKED_TOAST') {
        try {
          if (window.top === window) {
            window.postMessage(
              {
                source: 'edgier-nav-guard-bridge',
                type: 'EDGIER_NAV_GUARD_SHOW_BLOCKED_TOAST',
                targetUrl: msg.targetUrl,
                kindLabel: msg.kindLabel,
                reasonLabel: msg.reasonLabel || msg.kindLabel,
                reasonCode: msg.reasonCode || 'background_guard',
                isSuspicious: msg.isSuspicious !== false,
              },
              '*'
            );
          }
        } catch {}
        return;
      }
      if (msg.type !== 'EDGIER_NAV_GUARD_SYNC') return;
      publishDataset({
        enabled: typeof msg.enabled === 'boolean' ? msg.enabled : undefined,
        isPrivate:
          typeof msg.isPrivate === 'boolean'
            ? Boolean(msg.isPrivate || initialIncognito)
            : undefined,
        isPinned: typeof msg.isPinned === 'boolean' ? msg.isPinned : undefined,
        allowlist: Array.isArray(msg.allowlist) ? msg.allowlist : undefined,
        denylist: Array.isArray(msg.denylist) ? msg.denylist : undefined,
      });
    };
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    if (abortCtrl) {
      abortCtrl.signal.addEventListener('abort', () => {
        try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch {}
      }, { once: true });
    }
  }

  window.addEventListener(
    'message',
    (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'edgier-nav-guard-main') return;
      if (data.type === 'EDGIER_NAV_GUARD_ALLOW_HOST' && typeof data.host === 'string') {
        chrome.runtime
          ?.sendMessage({ type: 'EDGIER_NAV_GUARD_ALLOW_HOST', host: data.host })
          .catch(() => {});
      } else if (data.type === 'EDGIER_NAV_GUARD_DENY_HOST' && typeof data.host === 'string') {
        chrome.runtime
          ?.sendMessage({ type: 'EDGIER_NAV_GUARD_DENY_HOST', host: data.host })
          .catch(() => {});
      } else if (data.type === 'EDGIER_OPEN_NAV_SETTINGS') {
        chrome.runtime
          ?.sendMessage({ type: 'EDGIER_OPEN_NAV_SETTINGS' })
          .catch(() => {});
      } else if (data.type === 'EDGIER_NAV_GUARD_PERMIT_NEXT') {
        const ack = () => {
          window.postMessage(
            {
              source: 'edgier-nav-guard-bridge',
              type: 'EDGIER_NAV_GUARD_PERMIT_ACK',
              reqId: data.reqId,
            },
            '*'
          );
        };
        try {
          const p = chrome.runtime?.sendMessage({
            type: 'EDGIER_NAV_GUARD_PERMIT_NEXT',
            targetHost: data.targetHost || '*',
            ttlMs: typeof data.ttlMs === 'number' ? data.ttlMs : 3500,
          });
          if (p && typeof p.then === 'function') {
            p.then(ack, ack);
          } else {
            ack();
          }
        } catch {
          ack();
        }
      } else if (data.type === 'EDGIER_NAV_GUARD_SUBFRAME_PROMPT' && typeof data.targetUrl === 'string') {
        chrome.runtime
          ?.sendMessage({
            type: 'EDGIER_NAV_GUARD_SUBFRAME_PROMPT',
            targetUrl: data.targetUrl,
            kindLabel: data.kindLabel,
            reasonLabel: data.reasonLabel,
            reasonCode: data.reasonCode,
            isSuspicious: data.isSuspicious,
          })
          .catch(() => {});
      }
    },
    abortCtrl ? { signal: abortCtrl.signal } : false
  );
})();

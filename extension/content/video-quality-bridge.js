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

  // Forward Active-Video / Fullscreen state from MAIN world to Service Worker -> native Win32 QoS daemon
  // Debounced (350ms) so fast scrolling past auto-playing feed videos on X/YouTube never spams IPC/QoS sweeps.
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    let lastSentState = 'idle';
    let videoStateTimer = null;
    const flushVideoState = (clean) => {
      if (clean === lastSentState) return;
      lastSentState = clean;
      try {
        chrome.runtime.sendMessage({ type: 'EDGIER_VIDEO_STATE_UPDATE', state: clean }, () => {
          void chrome.runtime?.lastError;
        });
      } catch {}
    };
    const reportVideoState = (nextState, immediate = false) => {
      const clean = nextState === 'fullscreen' || nextState === 'playing' ? nextState : 'idle';
      if (videoStateTimer) {
        clearTimeout(videoStateTimer);
        videoStateTimer = null;
      }
      if (immediate) {
        flushVideoState(clean);
      } else {
        // Debounce all playing/fullscreen transitions (400ms) so DWM fullscreen-exit
        // swapchain transitions and feed scrolling never contend with IPC/QoS sweeps.
        videoStateTimer = setTimeout(() => {
          videoStateTimer = null;
          flushVideoState(clean);
        }, 400);
      }
    };
    window.addEventListener('message', (ev) => {
      if (ev.source !== window || !ev.data) return;
      if (ev.data.type === 'EDGIER_VIDEO_STATE') {
        reportVideoState(ev.data.state, false);
        return;
      }
      if (ev.data.type === 'EDGIER_PRELOAD_BUDGET_REQ') {
        const reqId = ev.data.id;
        try {
          chrome.runtime.sendMessage({ type: 'EDGIER_CAN_PRELOAD_VIDEO' }, (resp) => {
            void chrome.runtime?.lastError;
            const allowed = resp && typeof resp.allowed === 'boolean' ? resp.allowed : true;
            try {
              window.postMessage({ type: 'EDGIER_PRELOAD_BUDGET_RES', id: reqId, allowed }, '*');
            } catch {}
          });
        } catch {
          try {
            window.postMessage({ type: 'EDGIER_PRELOAD_BUDGET_RES', id: reqId, allowed: true }, '*');
          } catch {}
        }
      }
    });
    // Cancel any pending debounce timer on pagehide WITHOUT firing synchronous close-time IPC
    // (service-worker chrome.tabs.onRemoved already clears activeVideoTabs cleanly after window close).
    window.addEventListener('pagehide', () => {
      if (videoStateTimer) {
        clearTimeout(videoStateTimer);
        videoStateTimer = null;
      }
    }, { passive: true });
  }
})();

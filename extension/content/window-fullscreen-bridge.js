(() => {
  'use strict';

  const DEFAULT_MODE = 'auto';
  const VALID_MODES = new Set(['auto', 'always', 'off']);

  function normalizeMode(raw) {
    const val = String(raw || '').trim().toLowerCase();
    return VALID_MODES.has(val) ? val : DEFAULT_MODE;
  }

  function publishMode(mode) {
    const clean = normalizeMode(mode);
    if (document.documentElement) {
      document.documentElement.dataset.edgierWinFsMode = clean;
    }
  }

  publishMode(DEFAULT_MODE);

  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    chrome.storage.local.get(['edgier_window_fullscreen_mode']).then((res) => {
      publishMode(res.edgier_window_fullscreen_mode);
    }).catch(() => {});

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.edgier_window_fullscreen_mode) {
        publishMode(changes.edgier_window_fullscreen_mode.newValue);
      }
    });
  }

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'EDGIER_TOGGLE_WINDOW_FULLSCREEN') {
        window.dispatchEvent(new CustomEvent('edgier-winfs-toggle'));
      }
    });
  }
})();

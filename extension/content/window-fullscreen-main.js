(() => {
  'use strict';

  const VALID_MODES = new Set(['auto', 'always', 'off']);
  const DEFAULT_MODE = 'auto';
  const TILED_RATIO_THRESHOLD = 0.88;
  const SHIFT_INTENT_WINDOW_MS = 450;
  const STYLE_ID = 'edgier-winfs-style';
  const HUD_ID = 'edgier-winfs-hud';
  const ATTR_ROOT = 'data-edgier-winfs';
  const ATTR_TARGET = 'data-edgier-winfs-target';
  const ATTR_ANCESTOR = 'data-edgier-winfs-ancestor';
  const ATTR_PICK = 'data-edgier-winfs-pick';
  const MSG_KEY = '__edgierWinFs';

  const KNOWN_PLAYER_SELECTORS = [
    '#movie_player',
    '.html5-video-player',
    '[data-a-target="video-player"]',
    '.video-player__container',
    '.watch-video',
    '.watch-video--player-view',
    '.video-js',
    '.plyr',
    '.jwplayer',
    '.vp-player-ui-container',
    '[data-testid="videoPlayer"]',
    '[data-testid="videoComponent"]',
    'shreddit-player'
  ];

  function normalizeWindowFullscreenMode(raw) {
    const val = String(raw || '').trim().toLowerCase();
    return VALID_MODES.has(val) ? val : DEFAULT_MODE;
  }

  function isWindowTiled(metrics) {
    if (!metrics || typeof metrics !== 'object') return false;
    const outerW = Number(metrics.outerWidth) || 0;
    const outerH = Number(metrics.outerHeight) || 0;
    const availW = Number(metrics.availWidth) || 0;
    const availH = Number(metrics.availHeight) || 0;
    if (availW <= 0 || availH <= 0 || outerW <= 0 || outerH <= 0) {
      return false;
    }
    const widthRatio = outerW / availW;
    const heightRatio = outerH / availH;
    return widthRatio < TILED_RATIO_THRESHOLD || heightRatio < TILED_RATIO_THRESHOLD;
  }

  function shouldUseWindowFullscreen({ mode = DEFAULT_MODE, isTiled = false, shiftKey = false } = {}) {
    const norm = normalizeWindowFullscreenMode(mode);
    let useWinFs = false;
    if (norm === 'always') {
      useWinFs = true;
    } else if (norm === 'auto') {
      useWinFs = Boolean(isTiled);
    } else {
      useWinFs = false;
    }
    return shiftKey ? !useWinFs : useWinFs;
  }

  function pickPlayerContainer(videoEl) {
    if (!videoEl || typeof videoEl !== 'object') return null;
    const docBody = typeof document !== 'undefined' ? document.body : null;
    const docEl = typeof document !== 'undefined' ? document.documentElement : null;
    if (typeof videoEl.closest === 'function') {
      for (const sel of KNOWN_PLAYER_SELECTORS) {
        try {
          const match = videoEl.closest(sel);
          if (match && match !== docBody && match !== docEl) {
            return match;
          }
        } catch {
          // Ignore invalid selector
        }
      }
    }

    const vRect = typeof videoEl.getBoundingClientRect === 'function'
      ? videoEl.getBoundingClientRect()
      : null;
    if (!vRect || vRect.width <= 0 || vRect.height <= 0) {
      return videoEl;
    }

    let best = videoEl;
    let cur = videoEl.parentElement;
    let depth = 0;
    while (cur && cur !== docBody && cur !== docEl && depth < 6) {
      depth += 1;
      const r = typeof cur.getBoundingClientRect === 'function' ? cur.getBoundingClientRect() : null;
      if (!r || r.width <= 0 || r.height <= 0) break;
      const sameBounds =
        r.width <= vRect.width * 1.18 + 24 &&
        r.height <= vRect.height * 1.25 + 64;
      if (!sameBounds) break;
      best = cur;
      cur = cur.parentElement;
    }
    return best;
  }

  function pickBestVideoOnPage(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const videos = Array.from(doc.querySelectorAll('video'));
    let best = null;
    let bestScore = -1;
    for (const v of videos) {
      const r = typeof v.getBoundingClientRect === 'function' ? v.getBoundingClientRect() : null;
      if (!r || r.width < 80 || r.height < 60) continue;
      const area = r.width * r.height;
      const playingBonus = (!v.paused && !v.ended && v.readyState >= 2) ? 10 : 1;
      const score = area * playingBonus;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best ? pickPlayerContainer(best) : null;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      VALID_MODES,
      DEFAULT_MODE,
      TILED_RATIO_THRESHOLD,
      normalizeWindowFullscreenMode,
      isWindowTiled,
      shouldUseWindowFullscreen,
      pickPlayerContainer,
      pickBestVideoOnPage
    };
  }

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  if (window.__edgierWinFsInstalled) {
    return;
  }
  window.__edgierWinFsInstalled = true;

  const nativeReqFs = Element.prototype.requestFullscreen;
  const nativeWebkitReqFs = Element.prototype.webkitRequestFullscreen;
  const nativeWebkitReqFS = Element.prototype.webkitRequestFullScreen;
  const nativeExitFs = Document.prototype.exitFullscreen;
  const nativeWebkitExitFs = Document.prototype.webkitExitFullscreen;
  const nativeWebkitCancelFs = Document.prototype.webkitCancelFullScreen;

  const fsElDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'fullscreenElement');
  const webkitFsElDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'webkitFullscreenElement');
  const webkitCurFsDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'webkitCurrentFullScreenElement');
  const fsBoolDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'fullscreen');
  const webkitIsFsDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'webkitIsFullScreen');

  let activeTarget = null;
  let markedAncestors = [];
  let activeChildIframe = null;
  let hudTimer = null;
  let shiftHeld = false;
  let lastShiftEventAt = 0;

  function recordShiftIntent(e) {
    if (!e) return;
    if (e.key === 'Shift') {
      shiftHeld = e.type === 'keydown';
      if (shiftHeld) lastShiftEventAt = Date.now();
      return;
    }
    if (e.shiftKey) {
      shiftHeld = true;
      lastShiftEventAt = Date.now();
    } else if (e.type === 'keyup' || e.type === 'pointerup' || e.type === 'mouseup') {
      shiftHeld = false;
    }
  }

  function hasRecentShiftIntent() {
    if (shiftHeld) return true;
    return (Date.now() - lastShiftEventAt) <= SHIFT_INTENT_WINDOW_MS;
  }

  function getConfiguredMode() {
    const raw = document.documentElement?.dataset?.edgierWinFsMode;
    return normalizeWindowFullscreenMode(raw);
  }

  function getCurrentTiledState() {
    try {
      return isWindowTiled({
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        availWidth: window.screen?.availWidth,
        availHeight: window.screen?.availHeight
      });
    } catch {
      return false;
    }
  }

  function ensureStyleElement() {
    let style = document.getElementById(STYLE_ID);
    if (style) return style;
    style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      `html[${ATTR_ROOT}="1"],`,
      `html[${ATTR_ROOT}="1"] body {`,
      '  overflow: hidden !important;',
      '  overscroll-behavior: none !important;',
      '}',
      `[${ATTR_TARGET}="1"] {`,
      '  position: fixed !important;',
      '  inset: 0 !important;',
      '  top: 0 !important;',
      '  left: 0 !important;',
      '  right: 0 !important;',
      '  bottom: 0 !important;',
      '  width: 100vw !important;',
      '  height: 100vh !important;',
      '  max-width: 100vw !important;',
      '  max-height: 100vh !important;',
      '  min-width: 100vw !important;',
      '  min-height: 100vh !important;',
      '  margin: 0 !important;',
      '  padding: 0 !important;',
      '  border: 0 !important;',
      '  border-radius: 0 !important;',
      '  z-index: 2147483647 !important;',
      '  background: #000 !important;',
      '  box-sizing: border-box !important;',
      '  transform: none !important;',
      '  contain: none !important;',
      '  clip-path: none !important;',
      '  filter: none !important;',
      '}',
      `[${ATTR_ANCESTOR}="1"] {`,
      '  transform: none !important;',
      '  perspective: none !important;',
      '  filter: none !important;',
      '  backdrop-filter: none !important;',
      '  contain: none !important;',
      '  clip-path: none !important;',
      '  mask: none !important;',
      '  -webkit-mask: none !important;',
      '  will-change: auto !important;',
      '  overflow: visible !important;',
      '  z-index: auto !important;',
      '  isolation: auto !important;',
      '}',
      `video[${ATTR_TARGET}="1"] {`,
      '  object-fit: contain !important;',
      '}',
      `#${HUD_ID} {`,
      '  position: fixed !important;',
      '  top: 14px !important;',
      '  left: 50% !important;',
      '  transform: translateX(-50%) !important;',
      '  z-index: 2147483647 !important;',
      '  pointer-events: none !important;',
      '  padding: 6px 12px !important;',
      '  border-radius: 999px !important;',
      '  background: rgba(15, 18, 24, 0.86) !important;',
      '  color: #e6ebf2 !important;',
      '  border: 1px solid rgba(255, 255, 255, 0.14) !important;',
      '  font: 500 12px/1.3 "Segoe UI", system-ui, sans-serif !important;',
      '  letter-spacing: 0.01em !important;',
      '  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45) !important;',
      '  opacity: 0;',
      '  transition: opacity 180ms ease !important;',
      '}',
      `#${HUD_ID}[data-show="1"] {`,
      '  opacity: 1 !important;',
      '}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
    return style;
  }

  function showHud(text) {
    if (window.self !== window.top) return;
    try {
      ensureStyleElement();
      let hud = document.getElementById(HUD_ID);
      if (!hud) {
        hud = document.createElement('div');
        hud.id = HUD_ID;
        (document.body || document.documentElement).appendChild(hud);
      }
      hud.textContent = text;
      hud.setAttribute('data-show', '1');
      if (hudTimer) clearTimeout(hudTimer);
      hudTimer = setTimeout(() => {
        hudTimer = null;
        if (hud) hud.removeAttribute('data-show');
      }, 1700);
    } catch {
      // Ignore HUD errors
    }
  }

  function dispatchFullscreenEvents(target) {
    try {
      if (target && typeof target.dispatchEvent === 'function') {
        target.dispatchEvent(new Event('fullscreenchange', { bubbles: true }));
        target.dispatchEvent(new Event('webkitfullscreenchange', { bubbles: true }));
      } else {
        document.dispatchEvent(new Event('fullscreenchange', { bubbles: true }));
        document.dispatchEvent(new Event('webkitfullscreenchange', { bubbles: true }));
      }
    } catch {
      // Ignore
    }
    try {
      window.dispatchEvent(new Event('resize'));
      requestAnimationFrame(() => {
        try { window.dispatchEvent(new Event('resize')); } catch {}
      });
    } catch {
      // Ignore
    }
  }

  function clearAncestors() {
    for (const anc of markedAncestors) {
      try { anc.removeAttribute(ATTR_ANCESTOR); } catch {}
    }
    markedAncestors = [];
  }

  function markAncestors(el) {
    clearAncestors();
    let cur = el;
    while (cur) {
      let parent = cur.parentElement;
      if (!parent) {
        const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
        if (root && root.host) {
          parent = root.host;
        }
      }
      if (!parent || parent === document.body || parent === document.documentElement) {
        break;
      }
      try {
        parent.setAttribute(ATTR_ANCESTOR, '1');
        markedAncestors.push(parent);
      } catch {
        // Ignore
      }
      cur = parent;
    }
  }

  function enterWindowFullscreen(el, opts = {}) {
    if (!el || !(el instanceof Element)) {
      return Promise.reject(new TypeError('Invalid fullscreen target'));
    }
    if (activeTarget === el) {
      return Promise.resolve();
    }
    if (activeTarget) {
      exitWindowFullscreen({ notifyParent: false, notifyChild: false });
    }

    ensureStyleElement();
    activeTarget = el;
    if (opts.fromChildIframe) {
      activeChildIframe = el;
    } else {
      activeChildIframe = null;
    }

    try {
      document.documentElement.setAttribute(ATTR_ROOT, '1');
      el.setAttribute(ATTR_TARGET, '1');
      markAncestors(el);
    } catch {
      // Ignore DOM attribute errors
    }

    if (window.self !== window.top && opts.notifyParent !== false) {
      try {
        window.parent.postMessage({ [MSG_KEY]: 'ENTER' }, '*');
      } catch {
        // Ignore cross-origin postMessage restrictions
      }
    }

    if (window.self === window.top && !opts.silentHud) {
      showHud('Window Fullscreen  |  Esc to exit  |  Shift+click for monitor');
    }

    dispatchFullscreenEvents(el);
    window.dispatchEvent(new CustomEvent('edgier-winfs-state', { detail: { active: true } }));
    return Promise.resolve();
  }

  function exitWindowFullscreen(opts = {}) {
    const prev = activeTarget;
    const prevChild = activeChildIframe;
    if (!prev) return Promise.resolve();

    activeTarget = null;
    activeChildIframe = null;

    try { prev.removeAttribute(ATTR_TARGET); } catch {}
    clearAncestors();
    try { document.documentElement.removeAttribute(ATTR_ROOT); } catch {}

    if (window.self !== window.top && opts.notifyParent !== false) {
      try {
        window.parent.postMessage({ [MSG_KEY]: 'EXIT' }, '*');
      } catch {
        // Ignore
      }
    }

    if (prevChild && prevChild.contentWindow && opts.notifyChild !== false) {
      try {
        prevChild.contentWindow.postMessage({ [MSG_KEY]: 'EXIT_FROM_PARENT' }, '*');
      } catch {
        // Ignore
      }
    }

    dispatchFullscreenEvents(prev);
    window.dispatchEvent(new CustomEvent('edgier-winfs-state', { detail: { active: false } }));
    return Promise.resolve();
  }

  function defineDocGetter(prop, originalDesc, getter) {
    if (!originalDesc || typeof originalDesc.get !== 'function') return;
    try {
      Object.defineProperty(Document.prototype, prop, {
        configurable: true,
        enumerable: originalDesc.enumerable,
        get() {
          if (activeTarget) return getter.call(this);
          return originalDesc.get.call(this);
        }
      });
    } catch {
      // Ignore non-configurable property
    }
  }

  defineDocGetter('fullscreenElement', fsElDesc, () => activeTarget);
  defineDocGetter('webkitFullscreenElement', webkitFsElDesc, () => activeTarget);
  defineDocGetter('webkitCurrentFullScreenElement', webkitCurFsDesc, () => activeTarget);
  defineDocGetter('fullscreen', fsBoolDesc, () => true);
  defineDocGetter('webkitIsFullScreen', webkitIsFsDesc, () => true);

  function interceptRequestFullscreen(nativeFn) {
    return function edgierRequestFullscreen(...args) {
      const mode = getConfiguredMode();
      const isTiled = getCurrentTiledState();
      const shiftKey = hasRecentShiftIntent();

      if (shouldUseWindowFullscreen({ mode, isTiled, shiftKey })) {
        return enterWindowFullscreen(this);
      }

      if (activeTarget) {
        exitWindowFullscreen({ notifyParent: true, notifyChild: true });
      }
      return nativeFn.apply(this, args);
    };
  }

  if (typeof nativeReqFs === 'function') {
    Element.prototype.requestFullscreen = interceptRequestFullscreen(nativeReqFs);
  }
  if (typeof nativeWebkitReqFs === 'function') {
    Element.prototype.webkitRequestFullscreen = interceptRequestFullscreen(nativeWebkitReqFs);
  }
  if (typeof nativeWebkitReqFS === 'function') {
    Element.prototype.webkitRequestFullScreen = interceptRequestFullscreen(nativeWebkitReqFS);
  }

  function interceptExitFullscreen(nativeFn) {
    return function edgierExitFullscreen(...args) {
      if (activeTarget) {
        return exitWindowFullscreen();
      }
      return nativeFn.apply(this, args);
    };
  }

  if (typeof nativeExitFs === 'function') {
    Document.prototype.exitFullscreen = interceptExitFullscreen(nativeExitFs);
  }
  if (typeof nativeWebkitExitFs === 'function') {
    Document.prototype.webkitExitFullscreen = interceptExitFullscreen(nativeWebkitExitFs);
  }
  if (typeof nativeWebkitCancelFs === 'function') {
    Document.prototype.webkitCancelFullScreen = interceptExitFullscreen(nativeWebkitCancelFs);
  }

  function toggleManualWindowFullscreen() {
    if (activeTarget) {
      exitWindowFullscreen();
      return;
    }
    const picked = document.querySelector(`[${ATTR_PICK}="1"]`);
    if (picked) {
      picked.removeAttribute(ATTR_PICK);
      const container = pickPlayerContainer(picked) || picked;
      enterWindowFullscreen(container);
      return;
    }
    const best = pickBestVideoOnPage(document);
    if (best) {
      enterWindowFullscreen(best);
    } else if (window.self === window.top) {
      showHud('No visible video found on this page');
    }
  }

  // Track Shift modifier intent before click/keydown triggers requestFullscreen
  window.addEventListener('pointerdown', recordShiftIntent, true);
  window.addEventListener('mousedown', recordShiftIntent, true);
  window.addEventListener('click', recordShiftIntent, true);
  window.addEventListener('pointerup', recordShiftIntent, true);
  window.addEventListener('mouseup', recordShiftIntent, true);
  window.addEventListener('keyup', recordShiftIntent, true);

  window.addEventListener('keydown', (e) => {
    recordShiftIntent(e);
    if (e.key === 'Escape' && activeTarget) {
      e.preventDefault();
      e.stopImmediatePropagation();
      exitWindowFullscreen();
      return;
    }
    if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && String(e.code || '').toLowerCase() === 'keyf') {
      e.preventDefault();
      e.stopImmediatePropagation();
      toggleManualWindowFullscreen();
    }
  }, true);

  // Cross-frame iframe cascade
  window.addEventListener('message', (e) => {
    const data = e?.data;
    if (!data || typeof data !== 'object' || !data[MSG_KEY]) return;
    const action = data[MSG_KEY];
    if (action === 'EXIT_FROM_PARENT') {
      if (activeTarget) {
        exitWindowFullscreen({ notifyParent: false, notifyChild: true });
      }
      return;
    }
    if (action === 'ENTER' || action === 'EXIT') {
      const iframes = document.querySelectorAll('iframe');
      let matched = null;
      for (const frame of iframes) {
        try {
          if (frame.contentWindow === e.source) {
            matched = frame;
            break;
          }
        } catch {
          // Ignore
        }
      }
      if (!matched) return;
      if (action === 'ENTER') {
        enterWindowFullscreen(matched, { fromChildIframe: true });
      } else if (activeTarget === matched) {
        exitWindowFullscreen({ notifyParent: true, notifyChild: false });
      }
    }
  });

  // Trigger from Edgia right-click menu or bridge
  window.addEventListener('edgier-winfs-toggle', () => {
    toggleManualWindowFullscreen();
  });

  // Clean up if SPA navigation removes the active fullscreen element
  window.addEventListener('popstate', () => {
    if (activeTarget && !activeTarget.isConnected) {
      exitWindowFullscreen();
    }
  });
})();

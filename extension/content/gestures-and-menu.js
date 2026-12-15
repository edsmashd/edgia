(function (root) {
  'use strict';

  const TRACKER_PARAM_NAMES = new Set([
    'fbclid',
    'gclid',
    'dclid',
    'yclid',
    'msclkid',
    'mc_cid',
    'mc_eid',
    'igshid',
    'si',
    'ref_src',
    'ref_url',
    'spm'
  ]);

  function stripTrackingParams(urlStr) {
    const raw = String(urlStr || '').trim();
    if (!raw) return '';
    let u;
    try {
      u = new URL(raw);
    } catch {
      return raw;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return raw;
    }
    const keys = [...u.searchParams.keys()];
    for (const k of keys) {
      const low = k.toLowerCase();
      if (low.startsWith('utm_') || TRACKER_PARAM_NAMES.has(low)) {
        u.searchParams.delete(k);
      }
    }
    return u.toString();
  }

  function classifyGesture(points) {
    if (!Array.isArray(points) || points.length < 2) return null;
    const first = points[0];
    const last = points[points.length - 1];
    const totalDx = last.x - first.x;
    const totalDy = last.y - first.y;
    const hypot = Math.hypot(totalDx, totalDy);

    let pathLen = 0;
    const dirs = [];
    for (let i = 1; i < points.length; i++) {
      const dx = points[i].x - points[i - 1].x;
      const dy = points[i].y - points[i - 1].y;
      const segLen = Math.hypot(dx, dy);
      pathLen += segLen;
      if (segLen < 8) continue;
      const d = Math.abs(dx) >= Math.abs(dy)
        ? (dx > 0 ? 'R' : 'L')
        : (dy > 0 ? 'D' : 'U');
      if (dirs[dirs.length - 1] !== d) {
        dirs.push(d);
      }
    }

    if (hypot < 26 && pathLen < 36) {
      return null;
    }

    const seq = dirs.join('');
    if (seq === 'DR') return 'close_tab';
    if (seq === 'UL') return 'reopen_tab';

    const ax = Math.abs(totalDx);
    const ay = Math.abs(totalDy);

    // Clean diagonal Down-Right -> close tab
    if (totalDx > 20 && totalDy > 20) {
      const ratio = ax / ay;
      if (ratio >= 0.35 && ratio <= 2.8) return 'close_tab';
    }
    // Clean diagonal Up-Left -> reopen closed tab
    if (totalDx < -20 && totalDy < -20) {
      const ratio = ax / ay;
      if (ratio >= 0.35 && ratio <= 2.8) return 'reopen_tab';
    }

    // Horizontal single strokes
    if (totalDx < -32 && ay < ax * 0.45 && (seq === 'L' || dirs.length <= 2)) {
      return 'back';
    }
    if (totalDx > 32 && ay < ax * 0.45 && (seq === 'R' || dirs.length <= 2)) {
      return 'forward';
    }

    return null;
  }

  function getSelectedText(target, win) {
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
      const t = String(target.type || 'text').toLowerCase();
      if (target.tagName === 'TEXTAREA' || !['password', 'hidden'].includes(t)) {
        const s = target.selectionStart;
        const e = target.selectionEnd;
        if (typeof s === 'number' && typeof e === 'number' && e > s && typeof target.value === 'string') {
          const slice = target.value.slice(s, e).trim();
          if (slice) return slice;
        }
      }
    }
    const sel = String(win?.getSelection?.()?.toString() || '').trim();
    return sel;
  }

  const INLINE_TEXT_TAGS = new Set([
    'A', 'P', 'SPAN', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'LI', 'TD', 'TH', 'CODE', 'PRE', 'LABEL', 'BUTTON',
    'BLOCKQUOTE', 'DD', 'DT', 'FIGCAPTION', 'STRONG', 'EM', 'SMALL'
  ]);
  const SKIP_TEXT_TAGS = new Set(['BODY', 'HTML', 'MAIN', 'INPUT', 'TEXTAREA', 'IMG', 'VIDEO', 'CANVAS', 'SVG']);

  function extractTargetCopyText(target) {
    if (!target || target.nodeType !== 1) return '';
    const tag = String(target.tagName || '').toUpperCase();
    if (!tag || SKIP_TEXT_TAGS.has(tag)) return '';
    const childCount = target.children ? target.children.length : 0;
    if (!INLINE_TEXT_TAGS.has(tag) && childCount > 3) return '';
    const txt = String(target.innerText || target.textContent || '').trim();
    if (!txt || txt.length > 2000) return '';
    return txt;
  }

  const exported = {
    classifyGesture,
    stripTrackingParams,
    getSelectedText,
    extractTargetCopyText
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
  root.__edgierGesturesAndMenu = exported;

  if (typeof document === 'undefined' || typeof chrome === 'undefined' || !chrome.runtime) {
    return;
  }
  if (window.__edgierGesturesMenuMounted) {
    return;
  }
  window.__edgierGesturesMenuMounted = true;

  const GESTURE_LABELS = {
    close_tab: '\u2198 Close Tab',
    reopen_tab: '\u2196 Reopen Closed Tab',
    back: '\u2190 Back',
    forward: '\u2192 Forward'
  };

  let gesturesPref = true;
  let minimalMenuPref = true;
  let siteIsNative = false;
  let gesturesEnabled = true;
  let minimalMenuEnabled = true;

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

  function recomputeEffective() {
    gesturesEnabled = !siteIsNative && gesturesPref;
    minimalMenuEnabled = !siteIsNative && minimalMenuPref;
    if (!minimalMenuEnabled && typeof closeContextMenu === 'function') {
      closeContextMenu();
    }
  }

  function loadSettings() {
    if (!chrome.storage?.local) return;
    chrome.storage.local.get(['edgier_gestures_enabled', 'edgier_minimal_menu_enabled', 'edgier_site_profiles'], (res) => {
      if (chrome.runtime?.lastError) return;
      gesturesPref = res?.edgier_gestures_enabled !== false;
      minimalMenuPref = res?.edgier_minimal_menu_enabled !== false;
      siteIsNative = resolveSiteLevel(window.location.hostname, res?.edgier_site_profiles) === 'native';
      recomputeEffective();
    });
  }
  loadSettings();

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    let dirty = false;
    if (changes.edgier_gestures_enabled) {
      gesturesPref = changes.edgier_gestures_enabled.newValue !== false;
      dirty = true;
    }
    if (changes.edgier_minimal_menu_enabled) {
      minimalMenuPref = changes.edgier_minimal_menu_enabled.newValue !== false;
      dirty = true;
    }
    if (changes.edgier_site_profiles) {
      siteIsNative = resolveSiteLevel(window.location.hostname, changes.edgier_site_profiles.newValue) === 'native';
      dirty = true;
    }
    if (dirty) {
      recomputeEffective();
    }
  });

  // --- Brief Fluent Toast ---
  function showToast(text) {
    let host = document.getElementById('edgier-gesture-toast');
    if (host) host.remove();
    host = document.createElement('div');
    host.id = 'edgier-gesture-toast';
    Object.assign(host.style, {
      position: 'fixed',
      top: '16px',
      right: '16px',
      zIndex: '2147483647',
      padding: '8px 14px',
      borderRadius: '8px',
      background: 'rgba(32, 32, 32, 0.92)',
      backdropFilter: 'blur(16px)',
      border: '1px solid rgba(255, 255, 255, 0.12)',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
      color: '#F3F3F3',
      font: '500 12.5px/1.3 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
      pointerEvents: 'none',
      opacity: '1',
      transition: 'opacity 180ms ease'
    });
    host.textContent = text;
    (document.documentElement || document.body).appendChild(host);
    setTimeout(() => {
      host.style.opacity = '0';
      setTimeout(() => host.remove(), 200);
    }, 1300);
  }

  // --- Quick Confirmation Card for Pinned Tab Close ---
  let closePinnedTimer = null;

  function dismissClosePinnedConfirm() {
    if (closePinnedTimer) {
      clearTimeout(closePinnedTimer);
      closePinnedTimer = null;
    }
    const existing = document.getElementById('edgier-close-pinned-confirm');
    if (existing) existing.remove();
  }

  function showClosePinnedConfirm({ tabId = null, title = '' } = {}) {
    dismissClosePinnedConfirm();
    const rootParent = document.documentElement || document.body;
    if (!rootParent) return;

    const host = document.createElement('div');
    host.id = 'edgier-close-pinned-confirm';
    host.style.cssText =
      'position:fixed;top:14px;right:14px;z-index:2147483647;width:300px;max-width:calc(100vw - 28px);';
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; }
      .card {
        background: #202020;
        color: #f3f3f3;
        border: 1px solid rgba(252, 225, 0, 0.35);
        border-radius: 9px;
        padding: 12px 13px;
        font: 12.5px/1.35 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.56);
      }
      .hdr {
        display: flex;
        align-items: center;
        gap: 8px;
        font-weight: 600;
        font-size: 13px;
        margin-bottom: 4px;
      }
      .dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #fce100;
        flex-shrink: 0;
      }
      .sub {
        color: #b4b8c2;
        font-size: 11.5px;
        margin: 0 0 10px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .actions {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
      }
      .btn {
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.06);
        color: #f3f3f3;
        border-radius: 6px;
        padding: 6px 10px;
        font: 500 12px/1.2 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
        cursor: pointer;
      }
      .btn:hover { background: rgba(255, 255, 255, 0.12); }
      .btn.confirm {
        background: #d94646;
        border-color: #d94646;
        color: #ffffff;
        font-weight: 600;
      }
      .btn.confirm:hover { background: #ef5350; border-color: #ef5350; }
      .btn:focus-visible { outline: 2px solid #4cc2ff; outline-offset: 1px; }
    `;

    const card = document.createElement('div');
    card.className = 'card';

    const hdr = document.createElement('div');
    hdr.className = 'hdr';
    const dot = document.createElement('span');
    dot.className = 'dot';
    const hdrText = document.createElement('span');
    hdrText.textContent = 'Close pinned tab?';
    hdr.append(dot, hdrText);

    const sub = document.createElement('p');
    sub.className = 'sub';
    sub.textContent = title || window.location.hostname || 'This tab is pinned.';

    const actions = document.createElement('div');
    actions.className = 'actions';

    const keepBtn = document.createElement('button');
    keepBtn.className = 'btn';
    keepBtn.type = 'button';
    keepBtn.textContent = 'Keep';
    keepBtn.addEventListener('click', dismissClosePinnedConfirm);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'btn confirm';
    closeBtn.type = 'button';
    closeBtn.textContent = 'Close tab';
    closeBtn.addEventListener('click', () => {
      dismissClosePinnedConfirm();
      chrome.runtime.sendMessage({
        type: 'EDGIER_CLOSE_ACTIVE_TAB',
        tabId: typeof tabId === 'number' ? tabId : undefined,
        force: true
      }, () => {
        void chrome.runtime?.lastError;
      });
    });

    card.addEventListener('mouseenter', () => {
      if (closePinnedTimer) {
        clearTimeout(closePinnedTimer);
        closePinnedTimer = null;
      }
    });
    card.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        dismissClosePinnedConfirm();
      }
    });

    actions.append(closeBtn, keepBtn);
    card.append(hdr, sub, actions);
    shadow.append(style, card);
    rootParent.appendChild(host);
    try { closeBtn.focus(); } catch {}

    closePinnedTimer = setTimeout(dismissClosePinnedConfirm, 5000);
  }

  chrome.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'EDGIER_SHOW_CLOSE_PINNED_CONFIRM') {
      showClosePinnedConfirm({
        tabId: msg.tabId,
        title: msg.title || document.title || ''
      });
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  // --- Right-Click Flick Gesture Engine ---
  let tracking = false;
  let drawActive = false;
  let points = [];
  let suppressMenuUntil = 0;
  let canvas = null;
  let ctx = null;
  let hud = null;

  function teardownGestureOverlay() {
    if (canvas) {
      canvas.remove();
      canvas = null;
      ctx = null;
    }
    if (hud) {
      hud.remove();
      hud = null;
    }
  }

  function ensureGestureOverlay() {
    const parent = document.documentElement || document.body;
    if (!parent) return;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.id = 'edgier-gesture-canvas';
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.floor(window.innerWidth * dpr));
      canvas.height = Math.max(1, Math.floor(window.innerHeight * dpr));
      Object.assign(canvas.style, {
        position: 'fixed',
        inset: '0',
        width: '100vw',
        height: '100vh',
        zIndex: '2147483647',
        pointerEvents: 'none'
      });
      parent.appendChild(canvas);
      ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.scale(dpr, dpr);
      }
    }
    if (!hud) {
      hud = document.createElement('div');
      hud.id = 'edgier-gesture-hud';
      Object.assign(hud.style, {
        position: 'fixed',
        zIndex: '2147483647',
        padding: '6px 12px',
        borderRadius: '999px',
        background: 'rgba(28, 28, 28, 0.92)',
        backdropFilter: 'blur(16px)',
        border: '1px solid rgba(76, 194, 255, 0.45)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.48)',
        color: '#F3F3F3',
        font: '600 12px/1.25 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
        pointerEvents: 'none',
        whiteSpace: 'nowrap'
      });
      parent.appendChild(hud);
    }
  }

  function renderGestureOverlay(lastPt, action) {
    ensureGestureOverlay();
    if (ctx && canvas) {
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      if (points.length >= 2) {
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = 3;
        ctx.strokeStyle = action ? '#4CC2FF' : 'rgba(255, 255, 255, 0.45)';
        ctx.shadowColor = action ? 'rgba(76, 194, 255, 0.7)' : 'transparent';
        ctx.shadowBlur = action ? 8 : 0;
        ctx.beginPath();
        ctx.moveTo(points[0].x, points[0].y);
        for (let i = 1; i < points.length; i++) {
          ctx.lineTo(points[i].x, points[i].y);
        }
        ctx.stroke();
        ctx.restore();
      }
    }
    if (hud && lastPt) {
      const label = action ? GESTURE_LABELS[action] : 'Release to cancel';
      hud.textContent = label;
      hud.style.borderColor = action ? 'rgba(76, 194, 255, 0.65)' : 'rgba(255, 255, 255, 0.16)';
      hud.style.color = action ? '#FFFFFF' : '#A6A6A6';
      const left = Math.min(window.innerWidth - 170, Math.max(10, lastPt.x + 14));
      const top = Math.min(window.innerHeight - 40, Math.max(10, lastPt.y - 34));
      hud.style.left = `${left}px`;
      hud.style.top = `${top}px`;
    }
  }

  function executeGesture(action) {
    if (!action) return;
    if (action === 'close_tab') {
      chrome.runtime.sendMessage({ type: 'EDGIER_CLOSE_ACTIVE_TAB' }, (res) => {
        void chrome.runtime?.lastError;
        if (res?.protected) {
          showClosePinnedConfirm({
            tabId: res.tabId,
            title: res.title || document.title || ''
          });
        }
      });
    } else if (action === 'reopen_tab') {
      chrome.runtime.sendMessage({ type: 'EDGIER_REOPEN_CLOSED_TAB' }, () => {
        void chrome.runtime?.lastError;
      });
    } else if (action === 'back') {
      window.history.back();
    } else if (action === 'forward') {
      window.history.forward();
    }
  }

  function onGestureMouseMove(e) {
    if (!tracking) return;
    const pt = { x: e.clientX, y: e.clientY };
    const last = points[points.length - 1];
    if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 4) {
      points.push(pt);
    }
    const travel = Math.hypot(pt.x - points[0].x, pt.y - points[0].y);
    if (!drawActive && travel >= 22) {
      drawActive = true;
      closeContextMenu();
    }
    if (drawActive) {
      const action = classifyGesture(points);
      renderGestureOverlay(pt, action);
    }
  }

  function stopGestureTracking() {
    if (!tracking) return;
    tracking = false;
    window.removeEventListener('mousemove', onGestureMouseMove, true);
  }

  window.addEventListener('mousedown', (e) => {
    if (!gesturesEnabled || e.button !== 2 || e.shiftKey) return;
    // Never create a gesture canvas over fullscreen video (preserves DirectComposition MPO)
    if (document.fullscreenElement || document.documentElement?.dataset?.edgierVideoState === 'fullscreen') return;
    tracking = true;
    drawActive = false;
    points = [{ x: e.clientX, y: e.clientY }];
    window.addEventListener('mousemove', onGestureMouseMove, { capture: true, passive: true });
  }, true);

  window.addEventListener('mouseup', (e) => {
    if (!tracking || e.button !== 2) return;
    stopGestureTracking();
    const wasActive = drawActive;
    drawActive = false;
    const action = wasActive ? classifyGesture(points) : null;
    points = [];
    teardownGestureOverlay();
    if (wasActive) {
      suppressMenuUntil = Date.now() + 450;
      executeGesture(action);
    }
  }, true);

  window.addEventListener('blur', () => {
    stopGestureTracking();
    drawActive = false;
    points = [];
    teardownGestureOverlay();
    closeContextMenu();
  });

  // --- Edgier Minimal Fluent Context Menu ---
  let menuHost = null;

  let scrollDismissAttached = false;
  function onMenuScrollDismiss() {
    closeContextMenu();
  }

  function closeContextMenu() {
    if (menuHost) {
      menuHost.remove();
      menuHost = null;
    }
    if (scrollDismissAttached) {
      window.removeEventListener('scroll', onMenuScrollDismiss, { capture: true });
      scrollDismissAttached = false;
    }
  }

  function isEditableTarget(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return !el.readOnly && !el.disabled;
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return !el.readOnly && !el.disabled && ['text', 'search', 'url', 'email', 'tel', 'password', 'number'].includes(t);
    }
    return false;
  }

  async function writeClipboard(text) {
    const val = String(text || '');
    if (!val) return false;
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(val);
        return true;
      } catch {
        // Fallback below
      }
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = val;
      ta.setAttribute('readonly', '');
      Object.assign(ta.style, {
        position: 'fixed',
        top: '-9999px',
        left: '-9999px',
        opacity: '0',
        pointerEvents: 'none'
      });
      (document.body || document.documentElement).appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, val.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function extractCssBgImageUrl(el) {
    try {
      const bg = window.getComputedStyle(el)?.backgroundImage || '';
      const m = bg.match(/url\(\s*(['"]?)((?:https?:|data:image\/)[^'")]+)\1\s*\)/i);
      if (!m || !m[2]) return '';
      const rect = el.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 24) return '';
      return m[2];
    } catch {
      return '';
    }
  }

  function findContextMedia(target, x, y) {
    const els = [target];
    if (document.elementsFromPoint) {
      for (const el of document.elementsFromPoint(x, y)) {
        if (!els.includes(el)) els.push(el);
      }
    }
    for (const el of els) {
      if (!el || el.nodeType !== 1) continue;
      if (el.tagName === 'VIDEO') {
        const src = el.currentSrc || el.src || el.querySelector('source')?.src || '';
        return { kind: 'video', src, isBlob: src.startsWith('blob:'), el };
      }
      if (el.tagName === 'IMG') {
        const src = el.currentSrc || el.src || '';
        if (src) return { kind: 'image', src, isBlob: src.startsWith('blob:') || src.startsWith('data:'), el };
      }
      if (el.tagName === 'CANVAS' && el.width > 0 && el.height > 0) {
        return { kind: 'image', src: '', isBlob: true, isCanvas: true, el };
      }
      if (el.tagName !== 'HTML' && el.tagName !== 'BODY') {
        const bgUrl = extractCssBgImageUrl(el);
        if (bgUrl) {
          return { kind: 'image', src: bgUrl, isBlob: bgUrl.startsWith('data:') };
        }
      }
    }
    return null;
  }

  function imageElementToPngBlob(img) {
    return new Promise((resolve, reject) => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) return reject(new Error('Image has no dimensions'));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const c2d = c.getContext('2d');
        if (!c2d) return reject(new Error('No 2D context'));
        c2d.drawImage(img, 0, 0, w, h);
        c.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('toBlob failed'));
        }, 'image/png');
      } catch (err) {
        reject(err);
      }
    });
  }

  function dataUrlToPngBlob(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => imageElementToPngBlob(img).then(resolve, reject);
      img.onerror = () => reject(new Error('Image decode failed'));
      img.src = dataUrl;
    });
  }

  async function buildPngBlobForMedia(media) {
    if (!media) throw new Error('No media');
    if (media.isCanvas && media.el) {
      return new Promise((resolve, reject) => {
        media.el.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Canvas export failed'));
        }, 'image/png');
      });
    }
    if (media.el && media.el.tagName === 'IMG' && media.el.complete && media.el.naturalWidth > 0) {
      try {
        return await imageElementToPngBlob(media.el);
      } catch {
        // Cross-origin canvas taint -> fall through to extension background fetch
      }
    }
    const src = String(media.src || '').trim();
    if (!src) throw new Error('No image source');
    if (src.startsWith('data:')) {
      return dataUrlToPngBlob(src);
    }
    if (src.startsWith('blob:')) {
      const resp = await fetch(src);
      const raw = await resp.blob();
      const objUrl = URL.createObjectURL(raw);
      try {
        return await dataUrlToPngBlob(objUrl);
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    }
    const res = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'EDGIER_FETCH_IMAGE_DATA_URL', url: src }, (r) => {
        void chrome.runtime?.lastError;
        resolve(r);
      });
    });
    if (!res?.ok || !res.dataUrl) {
      throw new Error(res?.error || 'Could not fetch image');
    }
    return dataUrlToPngBlob(res.dataUrl);
  }

  function copyImageToClipboard(media) {
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      if (media?.src && /^https?:\/\//i.test(media.src)) {
        writeClipboard(media.src).then((ok) => {
          showToast(ok ? 'Image link copied' : 'Could not copy image');
        });
      } else {
        showToast('Clipboard image copy unavailable');
      }
      return;
    }
    try {
      const item = new ClipboardItem({ 'image/png': buildPngBlobForMedia(media) });
      navigator.clipboard.write([item]).then(
        () => showToast('Image copied'),
        () => showToast('Could not copy image')
      );
    } catch {
      showToast('Could not copy image');
    }
  }

  function buildSvgIcon(pathD) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', pathD);
    svg.appendChild(p);
    return svg;
  }

  function openMinimalContextMenu(e) {
    closeContextMenu();
    const target = e.target;
    const selText = getSelectedText(target, window);
    const anchor = target?.closest?.('a[href]');
    const linkHref = anchor?.href && /^https?:\/\//i.test(anchor.href) ? anchor.href : '';
    const editable = isEditableTarget(target);
    const targetText = !selText && !editable ? extractTargetCopyText(target) : '';
    const media = findContextMedia(target, e.clientX, e.clientY);

    menuHost = document.createElement('div');
    menuHost.id = 'edgier-context-menu-host';
    Object.assign(menuHost.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      zIndex: '2147483647',
      pointerEvents: 'none'
    });
    const shadow = menuHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .menu {
        position: fixed;
        pointer-events: auto;
        min-width: 224px;
        max-width: 280px;
        padding: 5px;
        border-radius: 8px;
        background: rgba(34, 34, 34, 0.94);
        backdrop-filter: blur(20px) saturate(150%);
        border: 1px solid rgba(255, 255, 255, 0.11);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
        color: #F3F3F3;
        font: 12.5px/1.3 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
        user-select: none;
        box-sizing: border-box;
      }
      .bar {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 3px;
        padding-bottom: 5px;
        margin-bottom: 4px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      }
      .bar-btn {
        height: 28px;
        border: none;
        border-radius: 5px;
        background: transparent;
        color: #E6E6E6;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
      }
      .bar-btn:hover { background: rgba(255, 255, 255, 0.09); }
      .bar-btn.close:hover { background: rgba(196, 43, 28, 0.85); color: #FFFFFF; }
      .sep {
        height: 1px;
        background: rgba(255, 255, 255, 0.08);
        margin: 4px 6px;
      }
      .item {
        width: 100%;
        box-sizing: border-box;
        border: none;
        border-radius: 5px;
        background: transparent;
        color: #F3F3F3;
        font: inherit;
        padding: 6px 9px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        text-align: left;
        cursor: pointer;
      }
      .item:hover { background: rgba(255, 255, 255, 0.08); }
      .item-label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .hint {
        color: #8E8E8E;
        font-size: 11px;
        flex-shrink: 0;
      }
      .footer {
        padding: 4px 8px 2px;
        color: #7D7D7D;
        font-size: 10.5px;
      }
    `;

    const menu = document.createElement('div');
    menu.className = 'menu';
    menu.setAttribute('role', 'menu');

    // Top compact nav bar
    const bar = document.createElement('div');
    bar.className = 'bar';
    const navButtons = [
      { title: 'Back (\u2190)', icon: 'M15 18l-6-6 6-6', fn: () => window.history.back() },
      { title: 'Forward (\u2192)', icon: 'M9 18l6-6-6-6', fn: () => window.history.forward() },
      { title: 'Reload', icon: 'M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5', fn: () => window.location.reload() },
      {
        title: 'Close Tab (\u2198)',
        cls: 'close',
        icon: 'M18 6L6 18M6 6l12 12',
        fn: () => executeGesture('close_tab')
      }
    ];
    for (const nb of navButtons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `bar-btn${nb.cls ? ' ' + nb.cls : ''}`;
      btn.title = nb.title;
      btn.appendChild(buildSvgIcon(nb.icon));
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeContextMenu();
        nb.fn();
      });
      bar.appendChild(btn);
    }
    menu.appendChild(bar);

    function addItem(label, hint, fn) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'item';
      const lbl = document.createElement('span');
      lbl.className = 'item-label';
      lbl.textContent = label;
      btn.appendChild(lbl);
      if (hint) {
        const h = document.createElement('span');
        h.className = 'hint';
        h.textContent = hint;
        btn.appendChild(h);
      }
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeContextMenu();
        fn();
      });
      menu.appendChild(btn);
    }

    function addSep() {
      const s = document.createElement('div');
      s.className = 'sep';
      menu.appendChild(s);
    }

    let addedContextGroup = false;
    if (selText) {
      addedContextGroup = true;
      addItem('Copy', 'Ctrl+C', () => {
        writeClipboard(selText).then((ok) => {
          if (ok) showToast('Copied');
        });
      });
      const shortSel = selText.length > 22 ? `${selText.slice(0, 22)}\u2026` : selText;
      addItem(`Search web for "${shortSel}"`, '', () => {
        const q = `https://www.google.com/search?q=${encodeURIComponent(selText)}`;
        chrome.runtime.sendMessage({ type: 'EDGIER_OPEN_NEW_TAB', url: q, active: true }, () => {
          void chrome.runtime?.lastError;
        });
      });
    } else if (targetText) {
      addedContextGroup = true;
      addItem('Copy text', '', () => {
        writeClipboard(targetText).then((ok) => {
          if (ok) showToast('Text copied');
        });
      });
    }

    if (editable) {
      if (addedContextGroup) addSep();
      addedContextGroup = true;
      addItem('Cut', 'Ctrl+X', () => {
        try { target.focus(); document.execCommand('cut'); } catch {}
      });
      if (!selText) {
        addItem('Copy', 'Ctrl+C', () => {
          const val = 'value' in target ? String(target.value || '') : '';
          if (val) {
            writeClipboard(val).then((ok) => {
              if (ok) showToast('Copied');
            });
          } else {
            try { target.focus(); document.execCommand('copy'); } catch {}
          }
        });
      }
      addItem('Paste', 'Ctrl+V', async () => {
        try {
          target.focus();
          const txt = await navigator.clipboard.readText();
          if (!document.execCommand('insertText', false, txt)) {
            if ('value' in target && typeof target.selectionStart === 'number') {
              const s = target.selectionStart;
              const end = target.selectionEnd ?? s;
              target.setRangeText(txt, s, end, 'end');
              target.dispatchEvent(new Event('input', { bubbles: true }));
            }
          }
        } catch {
          try { document.execCommand('paste'); } catch {}
        }
      });
      addItem('Select all', 'Ctrl+A', () => {
        try { target.focus(); document.execCommand('selectAll'); } catch {}
      });
    }

    if (linkHref) {
      if (addedContextGroup) addSep();
      addedContextGroup = true;
      addItem('Open link in new tab', '', () => {
        chrome.runtime.sendMessage({ type: 'EDGIER_OPEN_NEW_TAB', url: linkHref, active: false }, () => {
          void chrome.runtime?.lastError;
        });
      });
      addItem('Copy clean link', 'No trackers', () => {
        writeClipboard(stripTrackingParams(linkHref)).then((ok) => {
          if (ok) showToast('Clean link copied');
        });
      });
    }

    if (media) {
      if (addedContextGroup) addSep();
      addedContextGroup = true;
      if (media.kind === 'image') {
        addItem('Copy image', '', () => copyImageToClipboard(media));
        if (media.src && /^https?:\/\//i.test(media.src)) {
          addItem('Copy image address', '', () => {
            writeClipboard(media.src).then((ok) => {
              if (ok) showToast('Image link copied');
            });
          });
        }
        addItem(
          'Save image (Edgia)',
          'Scarlet',
          () => {
            chrome.runtime.sendMessage({
              type: 'EDGIER_PICKED_MEDIA',
              mediaType: media.kind,
              src: media.src,
              isBlob: media.isBlob,
              pageUrl: window.location.href,
              referer: window.location.href
            }, (res) => {
              void chrome.runtime?.lastError;
              showToast(res?.ok ? 'Queued in Edgia downloads' : (res?.error || 'Could not queue media'));
            });
          }
        );
      } else {
        const isWinFsActive = document.documentElement?.getAttribute('data-edgier-winfs') === '1';
        addItem(
          isWinFsActive ? 'Exit Window Fullscreen' : 'Fullscreen in Window',
          'Alt+Shift+F',
          () => {
            if (!isWinFsActive && media.el && typeof media.el.setAttribute === 'function') {
              media.el.setAttribute('data-edgier-winfs-pick', '1');
            }
            window.dispatchEvent(new CustomEvent('edgier-winfs-toggle'));
          }
        );
        addItem(
          'Save video (Edgia)',
          'Scarlet',
          () => {
            chrome.runtime.sendMessage({
              type: 'EDGIER_PICKED_MEDIA',
              mediaType: media.kind,
              src: media.src,
              isBlob: media.isBlob,
              pageUrl: window.location.href,
              referer: window.location.href
            }, (res) => {
              void chrome.runtime?.lastError;
              showToast(res?.ok ? 'Queued in Edgia downloads' : (res?.error || 'Could not queue media'));
            });
          }
        );
        if (media.src && /^https?:\/\//i.test(media.src)) {
          addItem('Copy video address', '', () => {
            writeClipboard(media.src).then((ok) => {
              if (ok) showToast('Video link copied');
            });
          });
        }
      }
    }

    if (addedContextGroup) addSep();
    addItem('Reopen closed tab', '\u2196', () => executeGesture('reopen_tab'));
    addItem('Zap this element', '', () => {
      chrome.runtime.sendMessage({ type: 'EDGIER_START_ZAP_ON_TAB' }, () => {
        void chrome.runtime?.lastError;
      });
    });

    const footer = document.createElement('div');
    footer.className = 'footer';
    footer.textContent = 'Shift + Right-click for Edge menu';
    menu.appendChild(footer);

    shadow.append(style, menu);
    (document.documentElement || document.body).appendChild(menuHost);

    // Clamp to viewport
    const rect = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - rect.height - 8));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    if (!scrollDismissAttached) {
      window.addEventListener('scroll', onMenuScrollDismiss, { passive: true, capture: true });
      scrollDismissAttached = true;
    }
  }

  document.addEventListener('contextmenu', (e) => {
    if (Date.now() < suppressMenuUntil) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!minimalMenuEnabled || e.shiftKey || e.defaultPrevented) {
      return;
    }
    e.preventDefault();
    openMinimalContextMenu(e);
  }, false);

  document.addEventListener('mousedown', (e) => {
    if (!menuHost) return;
    const path = e.composedPath?.() || [];
    if (!path.includes(menuHost)) {
      closeContextMenu();
    }
  }, true);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menuHost) {
      closeContextMenu();
    }
  }, true);

  window.addEventListener('resize', () => closeContextMenu(), { passive: true });
})(typeof globalThis !== 'undefined' ? globalThis : this);

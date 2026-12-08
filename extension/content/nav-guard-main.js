(function (rootScope) {
  'use strict';

  const TRUSTED_APP_DOMAINS = [
    'google.com',
    'youtube.com',
    'chatgpt.com',
    'openai.com',
    'x.com',
    'twitter.com',
    'github.com',
    'microsoft.com',
    'microsoftonline.com',
    'live.com',
    'office.com',
    'apple.com',
    'icloud.com',
    'zoom.us',
    'notion.so',
    'figma.com',
    'slack.com',
    'discord.com',
    'linear.app',
    'loom.com',
    'stripe.com',
    'calendly.com',
    'cal.com',
    'claude.ai',
    'anthropic.com',
    't.co',
    'youtu.be',
    'lnkd.in',
    'g.co',
    'goo.gl',
    'aka.ms',
    'redd.it',
    'out.reddit.com',
    'bit.ly',
    'tinyurl.com',
    'amzn.to',
    'l.instagram.com',
    'l.facebook.com',
    'lm.facebook.com',
    'l.threads.net'
  ];

  const POPUP_AUTH_HOSTS = [
    'accounts.google.com',
    'login.microsoftonline.com',
    'login.live.com',
    'appleid.apple.com',
    'checkout.stripe.com',
    'paypal.com',
    'auth0.com',
    'okta.com',
    'clerk.accounts.dev'
  ];

  function hostMatchesList(host, list) {
    const clean = String(host || '').trim().toLowerCase();
    if (!clean || !Array.isArray(list)) return false;
    return list.some((entry) => {
      const d = String(entry || '').trim().toLowerCase();
      return d && (clean === d || clean.endsWith(`.${d}`));
    });
  }

  function isTrustedAppHost(host) {
    return hostMatchesList(host, TRUSTED_APP_DOMAINS);
  }

  function isPopupAuthOrCheckout(urlStr) {
    try {
      const u = new URL(String(urlStr || ''), 'http://localhost/');
      const host = u.hostname.toLowerCase();
      if (hostMatchesList(host, POPUP_AUTH_HOSTS)) return true;
      const p = (u.pathname + u.search).toLowerCase();
      if (/\/(oauth2?|authorize|sso|saml|signin|login\/oauth|checkout)\b/.test(p)) return true;
    } catch {}
    return false;
  }

  function hasModalPopupFeatures(features) {
    const f = String(features || '');
    return /\b(width|height|popup)\s*=/i.test(f);
  }

  /**
   * Generalizable same-tab vs new-tab policy.
   * Never overrides explicit user new-tab gestures (middle-click, Ctrl/Cmd/Shift),
   * live calls/media sessions, pinned workspace tabs, dirty editors, OAuth modals,
   * or genuine cross-origin links explicitly opening another app/site.
   * When enabled, keeps noisy same-origin forced `_blank` tabs in the current tab.
   */
  function shouldKeepInCurrentTab(opts) {
    if (!opts?.noAutoNewTabs) return false;
    if (opts?.userRequestedNewTab) return false;
    if (opts?.preserveCurrentTab) return false;
    if (opts?.hasDownload) return false;
    if (hasModalPopupFeatures(opts?.features)) return false;
    const raw = String(opts?.targetUrl || '').trim();
    if (!raw) return false;
    let cur;
    let tgt;
    try {
      cur = new URL(String(opts?.currentUrl || 'http://localhost/'));
      tgt = new URL(raw, cur.href);
    } catch {
      return false;
    }
    if (tgt.protocol !== 'http:' && tgt.protocol !== 'https:') return false;
    if (isPopupAuthOrCheckout(tgt.href)) return false;
    // Preserve current tab for genuine cross-origin links (e.g. Calendar -> Meet,
    // chat -> external link, email -> doc) unless caller explicitly passes sameOriginOnly: false.
    const sameOriginOnly = opts?.sameOriginOnly !== false;
    if (sameOriginOnly && cur.origin !== tgt.origin) {
      return false;
    }
    return true;
  }

  /**
   * Generalizable DOM-intent & click-hijack classifier.
   * Distinguishes legitimate user link/button clicks from transparent ad overlays,
   * detached synthetic anchors, non-link click-hijacks, and redirect mismatches.
   */
  function classifyClickIntent(ctx) {
    const isTrusted = ctx?.isTrusted !== false;
    const isNewTab = Boolean(ctx?.isNewTab);
    const userRequestedNewTab = Boolean(ctx?.userRequestedNewTab);

    let cur = null;
    let tgt = null;
    try {
      cur = new URL(String(ctx?.currentUrl || 'http://localhost/'));
      const rawT = String(ctx?.targetUrl || '').trim();
      if (rawT && !rawT.toLowerCase().startsWith('javascript:') && rawT.toLowerCase() !== 'about:blank') {
        tgt = new URL(rawT, cur.href);
      }
    } catch {}
    const crossOrigin = Boolean(cur && tgt && cur.origin !== tgt.origin);

    if (ctx?.isTransparentOverlay) {
      return {
        suspicious: true,
        reasonCode: 'hidden_overlay',
        reasonLabel: 'Suspected hidden overlay (attention grabber)'
      };
    }

    if (ctx?.isDetachedElement && (crossOrigin || !isTrusted)) {
      return {
        suspicious: true,
        reasonCode: 'detached_link_hijack',
        reasonLabel: 'Suspected click-hijack script'
      };
    }

    if (ctx?.isMultiSpawn) {
      return {
        suspicious: true,
        reasonCode: 'multi_spawn',
        reasonLabel: 'Rapid multi-tab popup burst'
      };
    }

    if (!isTrusted && isNewTab) {
      return {
        suspicious: true,
        reasonCode: 'unsolicited_popup',
        reasonLabel: 'Unsolicited popup script'
      };
    }

    if (ctx?.isScriptedBlank && !ctx?.isInsideInteractiveControl && !userRequestedNewTab) {
      return {
        suspicious: true,
        reasonCode: 'blank_popunder',
        reasonLabel: 'Suspected popunder script'
      };
    }

    // Target mismatch: user clicked a real visible <a href="https://a.com/...">,
    // yet a JS handler tried to pop an unrelated cross-origin destination.
    if (crossOrigin && ctx?.clickedHref && tgt) {
      try {
        const clickedUrl = new URL(String(ctx.clickedHref), cur ? cur.href : 'http://localhost/');
        if (
          (clickedUrl.protocol === 'http:' || clickedUrl.protocol === 'https:') &&
          clickedUrl.origin !== tgt.origin &&
          !ctx?.allowRedirectMismatch
        ) {
          return {
            suspicious: true,
            reasonCode: 'link_hijack',
            reasonLabel: 'Suspected link hijack (redirect mismatch)'
          };
        }
      } catch {}
    }

    // Non-interactive surface click (e.g. <video>, <canvas>, <body>, giant <div>)
    // spawning a cross-origin new tab via window.open / synthetic click.
    if (
      isNewTab &&
      crossOrigin &&
      ctx?.isInsideInteractiveControl === false &&
      !userRequestedNewTab
    ) {
      return {
        suspicious: true,
        reasonCode: 'click_hijack',
        reasonLabel: 'Suspected click-hijack / popunder'
      };
    }

    return {
      suspicious: false,
      reasonCode: 'user_intent',
      reasonLabel: 'Verified user click'
    };
  }

  function evaluateNavAction(opts) {
    const enabled = opts?.enabled !== false;
    if (!enabled) return 'allow';

    const isPrivate = Boolean(opts?.isPrivate);
    const currentUrl = String(opts?.currentUrl || '');
    const rawTarget = String(opts?.targetUrl || '').trim();
    const isNewTab = Boolean(opts?.isNewTab);
    const isTrusted = opts?.isTrusted !== false;
    const suspicious = Boolean(opts?.suspicious);
    const reasonCode = String(opts?.reasonCode || '');
    const verifiedLinkClick = opts?.verifiedLinkClick;
    const allowlist = Array.isArray(opts?.allowlist) ? opts.allowlist : [];
    const denylist = Array.isArray(opts?.denylist) ? opts.denylist : [];

    let cur;
    try {
      cur = new URL(currentUrl || 'http://localhost/');
    } catch {
      return 'allow';
    }
    const curHost = cur.hostname.toLowerCase();

    if (isNewTab && hostMatchesList(curHost, denylist)) {
      return 'block';
    }

    const rawLower = rawTarget.toLowerCase();
    const isBlankOrJsNewTab =
      isNewTab &&
      (rawTarget === '' || rawLower === 'about:blank' || rawLower.startsWith('javascript:'));
    if (
      isBlankOrJsNewTab &&
      (suspicious || isPrivate) &&
      !hostMatchesList(curHost, allowlist) &&
      !isTrustedAppHost(curHost)
    ) {
      return 'block';
    }

    let tgt;
    try {
      tgt = new URL(rawTarget || cur.href, cur.href);
    } catch {
      return 'allow';
    }

    if (tgt.protocol !== 'http:' && tgt.protocol !== 'https:') {
      return 'allow';
    }
    if (tgt.origin === cur.origin && !suspicious) {
      return 'allow';
    }

    const tgtHost = tgt.hostname.toLowerCase();

    // Explicit Deny Always takes precedence even over built-in trusted domains.
    if (hostMatchesList(curHost, denylist) || hostMatchesList(tgtHost, denylist)) {
      return 'block';
    }
    // Explicit Allow Always permits cross-site tabs/popups.
    if (hostMatchesList(curHost, allowlist) || hostMatchesList(tgtHost, allowlist)) {
      return 'allow';
    }

    // High-confidence click-hijacks (hidden overlays, link mismatches, detached scripts, multi-spawns)
    // are blocked EVERYWHERE — even on trusted domains — unless explicitly allowlisted by the user.
    const isHardHijack =
      suspicious &&
      reasonCode !== 'unsolicited_popup' &&
      reasonCode !== 'blank_popunder';
    if (isHardHijack) {
      return 'block';
    }

    // Trusted productivity/call apps (e.g. Meet, Calendar, Zoom, Teams, Slack) and installed
    // extensions running inside them (e.g. meeting notetakers) are allowed to open clean tabs;
    // Shield's /v1/nav/classify Reputation Gate still kills any ad/scam destination.
    if (isTrustedAppHost(curHost) || isTrustedAppHost(tgtHost)) {
      return 'allow';
    }

    if (suspicious) {
      return 'block';
    }

    // Normal mode: allow verified intentional clicks; block unsolicited scripts with toast.
    if (!isPrivate && isTrusted) {
      return 'allow';
    }
    // InPrivate: allow same-tab clicks and verified direct link / middle-clicks cleanly
    // (Shield Reputation backstop still kills any ad/scam domain); block unverified spawns.
    if (isPrivate && !isNewTab && isTrusted) {
      return 'allow';
    }
    if (isPrivate && isNewTab && isTrusted) {
      if (verifiedLinkClick === true) {
        return 'allow';
      }
      return 'block';
    }

    return 'block';
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { evaluateNavAction, shouldKeepInCurrentTab, classifyClickIntent };
  }
  if (!rootScope || typeof rootScope.document === 'undefined') {
    return;
  }

  const doc = rootScope.document;

  // Support safe re-injection on extension reload so already-open tabs upgrade immediately.
  if (rootScope.__edgierNavGuardAbort) {
    try {
      rootScope.__edgierNavGuardAbort.abort();
    } catch {}
  }
  const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
  if (abortCtrl) {
    rootScope.__edgierNavGuardAbort = abortCtrl;
  }
  rootScope.__edgierNavGuardInstalled = true;

  const extraAllowedHosts = new Set();
  const extraDeniedHosts = new Set();
  let bypassNext = false;
  let lastTrustedGestureAt = 0;
  let activeWebRtcCount = 0;
  let userEditedContent = false;
  let lastSpawnAt = 0;
  let lastSpawnCount = 0;
  let activeToastHost = null;
  let toastDismissTimer = null;

  // Rich pointer/keyboard intent snapshot captured at pointerdown/mousedown/click
  let lastIntent = {
    ts: 0,
    button: 0,
    userRequestedNewTab: false,
    isInsideInteractiveControl: false,
    isTransparentOverlay: false,
    clickedHref: '',
    clickedTag: '',
    isTrusted: false,
  };

  // Passive WebRTC call detector (zero polling, catches Meet/Zoom/Teams/Discord/Huddles
  // without touching navigator.mediaDevices.getUserMedia/getDisplayMedia so meeting note-takers
  // and screen recorders never see their media hooks replaced).
  try {
    if (typeof rootScope.RTCPeerConnection === 'function' && !rootScope.__edgierRtcHooked) {
      const OrigRTC = rootScope.RTCPeerConnection;
      const WrappedRTC = function (...args) {
        const pc = new OrigRTC(...args);
        activeWebRtcCount += 1;
        let decremented = false;
        const dec = () => {
          if (decremented) return;
          decremented = true;
          activeWebRtcCount = Math.max(0, activeWebRtcCount - 1);
        };
        try {
          const origClose = pc.close.bind(pc);
          pc.close = function (...cArgs) {
            dec();
            return origClose(...cArgs);
          };
          pc.addEventListener('connectionstatechange', () => {
            if (pc.connectionState === 'closed' || pc.connectionState === 'failed') {
              dec();
            }
          });
        } catch {}
        return pc;
      };
      WrappedRTC.prototype = OrigRTC.prototype;
      Object.setPrototypeOf(WrappedRTC, OrigRTC);
      rootScope.RTCPeerConnection = WrappedRTC;
      rootScope.__edgierRtcHooked = true;
    }
  } catch {}

  // Passive dirty-editor signal (fires at most once per page load)
  doc.addEventListener(
    'input',
    (ev) => {
      if (!ev.isTrusted) return;
      const el = ev.target instanceof Element ? ev.target : null;
      if (!el) return;
      const tag = el.tagName;
      if (tag === 'TEXTAREA' || el.isContentEditable) {
        userEditedContent = true;
      }
    },
    abortCtrl ? { capture: true, passive: true, signal: abortCtrl.signal } : true
  );

  function hasActiveMediaPlayback() {
    try {
      if (rootScope.navigator?.mediaSession?.playbackState === 'playing') {
        return true;
      }
      const mediaEls = doc.querySelectorAll('video, audio');
      for (let i = 0; i < mediaEls.length && i < 12; i += 1) {
        const m = mediaEls[i];
        if (!m.paused && !m.ended && m.readyState > 1 && !m.muted) {
          return true;
        }
      }
    } catch {}
    return false;
  }

  function shouldPreserveCurrentTab(state) {
    if (state?.isPinned) return true;
    if (activeWebRtcCount > 0) return true;
    if (userEditedContent) return true;
    if (hasActiveMediaPlayback()) return true;
    return false;
  }

  function isElementTransparentOverlay(el) {
    if (!(el instanceof Element)) return false;
    try {
      let cur = el;
      const vw = Math.max(1, rootScope.innerWidth || 1280);
      const vh = Math.max(1, rootScope.innerHeight || 720);
      for (let depth = 0; depth < 3 && cur && cur !== doc.documentElement && cur !== doc.body; depth += 1) {
        const style = rootScope.getComputedStyle(cur);
        if (!style) break;
        const rect = cur.getBoundingClientRect();
        const areaRatio = (rect.width * rect.height) / (vw * vh);
        const opacity = Number.parseFloat(style.opacity);
        const isPositionedCover =
          (style.position === 'fixed' || style.position === 'absolute') && areaRatio >= 0.35;
        const hasVisibleText = (cur.textContent || '').trim().length > 0;
        const hasVisualChild = Boolean(cur.querySelector && cur.querySelector('img, svg, picture, canvas'));
        const tinyFont = Number.parseFloat(style.fontSize) === 0;
        const isTransparent = !Number.isNaN(opacity) && opacity < 0.15;
        const isBgTransparent =
          style.backgroundColor === 'rgba(0, 0, 0, 0)' || style.backgroundColor === 'transparent';
        if (isPositionedCover && (isTransparent || (isBgTransparent && !hasVisibleText && !hasVisualChild) || tinyFont)) {
          return true;
        }
        // Smaller decoy invisible link sitting directly over video/media
        if (cur.tagName === 'A' && (isTransparent || (tinyFont && !hasVisualChild))) {
          return true;
        }
        cur = cur.parentElement;
      }
    } catch {}
    return false;
  }

  function inspectInteractiveElement(targetEl) {
    if (!(targetEl instanceof Element)) {
      return { isInsideInteractiveControl: false, clickedHref: '', isTransparentOverlay: false };
    }
    const overlay = isElementTransparentOverlay(targetEl);
    if (overlay) {
      return { isInsideInteractiveControl: false, clickedHref: '', isTransparentOverlay: true };
    }

    const anchor = targetEl.closest ? targetEl.closest('a[href]') : null;
    if (anchor) {
      if (isElementTransparentOverlay(anchor)) {
        return { isInsideInteractiveControl: false, clickedHref: '', isTransparentOverlay: true };
      }
      return {
        isInsideInteractiveControl: true,
        clickedHref: anchor.href || anchor.getAttribute('href') || '',
        isTransparentOverlay: false,
      };
    }

    const interactive = targetEl.closest
      ? targetEl.closest('button, input[type="button"], input[type="submit"], [role="link"], [role="button"], [role="menuitem"], [role="option"]')
      : null;
    if (interactive) {
      if (isElementTransparentOverlay(interactive)) {
        return { isInsideInteractiveControl: false, clickedHref: '', isTransparentOverlay: true };
      }
      return {
        isInsideInteractiveControl: true,
        clickedHref: '',
        isTransparentOverlay: false,
      };
    }

    // Heuristic for custom SPA buttons (non-semantic divs with cursor:pointer, visible label/icon, normal size)
    try {
      const style = rootScope.getComputedStyle(targetEl);
      const rect = targetEl.getBoundingClientRect();
      const vw = Math.max(1, rootScope.innerWidth || 1280);
      const vh = Math.max(1, rootScope.innerHeight || 720);
      const reasonableSize = rect.width > 8 && rect.height > 8 && rect.width < vw * 0.7 && rect.height < vh * 0.4;
      const hasContent =
        (targetEl.textContent || '').trim().length > 0 ||
        Boolean(targetEl.querySelector && targetEl.querySelector('svg, img'));
      const nonMedia = targetEl.tagName !== 'VIDEO' && targetEl.tagName !== 'CANVAS' && targetEl.tagName !== 'BODY';
      if (nonMedia && style?.cursor === 'pointer' && reasonableSize && hasContent) {
        return { isInsideInteractiveControl: true, clickedHref: '', isTransparentOverlay: false };
      }
    } catch {}

    return { isInsideInteractiveControl: false, clickedHref: '', isTransparentOverlay: false };
  }

  function recordPointerIntent(ev) {
    if (!ev.isTrusted) return;
    const now = Date.now();
    lastTrustedGestureAt = now;
    const targetEl = ev.target instanceof Element ? ev.target : null;
    const isMiddle = ev.button === 1;
    const userRequestedNewTab = Boolean(isMiddle || ev.ctrlKey || ev.metaKey || ev.shiftKey);
    // Zero-reflow capture: store lightweight pointer metadata only; run getComputedStyle /
    // getBoundingClientRect lazily ONLY if a popup/new-tab navigation actually triggers!
    lastIntent = {
      ts: now,
      button: typeof ev.button === 'number' ? ev.button : 0,
      userRequestedNewTab,
      targetEl,
      inspected: null,
      isInsideInteractiveControl: false,
      isTransparentOverlay: false,
      clickedHref: '',
      clickedTag: targetEl ? targetEl.tagName : '',
      isTrusted: true,
    };

    // Race-free pre-stamping at pointerdown ONLY when directly clicking a real <a href>
    // that requests a new tab (middle/Ctrl/Shift or target="_blank") — zero work on <video>/buttons!
    if (
      (ev.type === 'pointerdown' || ev.type === 'mousedown') &&
      targetEl &&
      typeof targetEl.closest === 'function'
    ) {
      const anchor = targetEl.closest('a[href]');
      if (anchor) {
        const tAttr = (anchor.getAttribute('target') || '').trim().toLowerCase();
        if (userRequestedNewTab || isNewTabTarget(tAttr)) {
          const info = inspectInteractiveElement(targetEl);
          lastIntent.inspected = info;
          lastIntent.isInsideInteractiveControl = info.isInsideInteractiveControl;
          lastIntent.isTransparentOverlay = info.isTransparentOverlay;
          lastIntent.clickedHref = info.clickedHref;
          if (info.isInsideInteractiveControl && !info.isTransparentOverlay && info.clickedHref) {
            emitPermitAsync(info.clickedHref, 4000);
          }
        }
      }
    }
  }

  for (const evtName of ['pointerdown', 'mousedown', 'click', 'auxclick']) {
    doc.addEventListener(
      evtName,
      recordPointerIntent,
      abortCtrl ? { capture: true, passive: true, signal: abortCtrl.signal } : { capture: true, passive: true }
    );
  }

  doc.addEventListener(
    'keydown',
    (ev) => {
      if (!ev.isTrusted) return;
      const now = Date.now();
      lastTrustedGestureAt = now;
      if (ev.key === 'Enter' || ev.key === ' ') {
        const active = doc.activeElement instanceof Element ? doc.activeElement : null;
        lastIntent = {
          ts: now,
          button: 0,
          userRequestedNewTab: Boolean(ev.ctrlKey || ev.metaKey || ev.shiftKey),
          targetEl: active,
          inspected: null,
          isInsideInteractiveControl: false,
          isTransparentOverlay: false,
          clickedHref: '',
          clickedTag: active ? active.tagName : '',
          isTrusted: true,
        };
        if (active && active.tagName === 'A' && active.hasAttribute('href')) {
          const info = inspectInteractiveElement(active);
          lastIntent.inspected = info;
          lastIntent.isInsideInteractiveControl = info.isInsideInteractiveControl;
          lastIntent.isTransparentOverlay = info.isTransparentOverlay;
          lastIntent.clickedHref = info.clickedHref;
          if (info.isInsideInteractiveControl && !info.isTransparentOverlay && info.clickedHref) {
            emitPermitAsync(info.clickedHref, 4000);
          }
        }
      }
    },
    abortCtrl ? { capture: true, passive: true, signal: abortCtrl.signal } : { capture: true, passive: true }
  );

  // Pre-stamp context menu ("Right-click -> Open link in new tab") cleanly for 12s
  doc.addEventListener(
    'contextmenu',
    (ev) => {
      if (!ev.isTrusted) return;
      const targetEl = ev.target instanceof Element ? ev.target : null;
      const anchor = targetEl?.closest ? targetEl.closest('a[href]') : null;
      if (!anchor) return;
      const info = inspectInteractiveElement(targetEl);
      if (info.isInsideInteractiveControl && !info.isTransparentOverlay && info.clickedHref) {
        emitPermitAsync(info.clickedHref, 12000);
      }
    },
    abortCtrl ? { capture: true, passive: true, signal: abortCtrl.signal } : { capture: true, passive: true }
  );

  function hasRecentUserActivation() {
    return Date.now() - lastTrustedGestureAt <= 1200;
  }

  function getRecentIntent() {
    if (Date.now() - lastIntent.ts <= 1200) {
      if (!lastIntent.inspected && lastIntent.targetEl) {
        const info = inspectInteractiveElement(lastIntent.targetEl);
        lastIntent.inspected = info;
        lastIntent.isInsideInteractiveControl = info.isInsideInteractiveControl;
        lastIntent.isTransparentOverlay = info.isTransparentOverlay;
        lastIntent.clickedHref = info.clickedHref;
      }
      return lastIntent;
    }
    return {
      ts: 0,
      button: 0,
      userRequestedNewTab: false,
      isInsideInteractiveControl: false,
      isTransparentOverlay: false,
      clickedHref: '',
      clickedTag: '',
      isTrusted: false,
    };
  }

  function isRapidMultiSpawn() {
    const now = Date.now();
    if (now - lastSpawnAt <= 600) {
      lastSpawnCount += 1;
      lastSpawnAt = now;
      return lastSpawnCount >= 2;
    }
    lastSpawnAt = now;
    lastSpawnCount = 1;
    return false;
  }

  function parseDatasetList(raw) {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function readBridgeState() {
    const ds = doc.documentElement?.dataset || {};
    const enabled = ds.edgierNavGuard !== '0';
    const noAutoNewTabs = ds.edgierNoAutoNewTabs !== '0';
    const isPrivate = ds.edgierPrivate === '1';
    const isPinned = ds.edgierTabPinned === '1';

    const allowlist = parseDatasetList(ds.edgierNavAllowlist).filter(
      (h) => !extraDeniedHosts.has(String(h || '').toLowerCase())
    );
    for (const h of extraAllowedHosts) {
      if (!allowlist.includes(h)) allowlist.push(h);
    }

    const denylist = parseDatasetList(ds.edgierNavDenylist).filter(
      (h) => !extraAllowedHosts.has(String(h || '').toLowerCase())
    );
    for (const h of extraDeniedHosts) {
      if (!denylist.includes(h)) denylist.push(h);
    }

    return { enabled, noAutoNewTabs, isPrivate, isPinned, allowlist, denylist };
  }

  function runWithBypass(fn) {
    bypassNext = true;
    try {
      return fn();
    } finally {
      bypassNext = false;
    }
  }

  let permitSeq = 0;

  function resolveTargetHost(targetUrl) {
    try {
      const u = new URL(String(targetUrl || ''), rootScope.location.href);
      return u.hostname ? u.hostname.toLowerCase() : '*';
    } catch {
      return '*';
    }
  }

  function emitPermitAsync(targetUrl, ttlMs) {
    try {
      permitSeq += 1;
      rootScope.postMessage(
        {
          source: 'edgier-nav-guard-main',
          type: 'EDGIER_NAV_GUARD_PERMIT_NEXT',
          reqId: `ngp-${Date.now()}-${permitSeq}`,
          targetHost: resolveTargetHost(targetUrl),
          ttlMs: typeof ttlMs === 'number' ? ttlMs : 3500,
        },
        '*'
      );
    } catch {}
  }

  function requestPermit(targetUrl) {
    return new Promise((resolve) => {
      permitSeq += 1;
      const reqId = `ngp-${Date.now()}-${permitSeq}`;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        try {
          rootScope.removeEventListener('message', onAck);
        } catch {}
        resolve();
      };
      const onAck = (event) => {
        if (event.source !== rootScope) return;
        const d = event.data;
        if (d && d.source === 'edgier-nav-guard-bridge' && d.type === 'EDGIER_NAV_GUARD_PERMIT_ACK' && d.reqId === reqId) {
          done();
        }
      };
      rootScope.addEventListener('message', onAck);
      rootScope.setTimeout(done, 60);
      try {
        rootScope.postMessage(
          {
            source: 'edgier-nav-guard-main',
            type: 'EDGIER_NAV_GUARD_PERMIT_NEXT',
            reqId,
            targetHost: resolveTargetHost(targetUrl),
            ttlMs: 4000,
          },
          '*'
        );
      } catch {
        done();
      }
    });
  }

  function formatHost(urlStr) {
    try {
      const u = new URL(urlStr, rootScope.location.href);
      return u.hostname || String(urlStr || '').slice(0, 48);
    } catch {
      return String(urlStr || '').slice(0, 48);
    }
  }

  function formatRedirectPreview(urlStr) {
    try {
      const u = new URL(urlStr, rootScope.location.href);
      const pathAndQuery = `${u.pathname}${u.search}`;
      const suffix = pathAndQuery.length > 44 ? `${pathAndQuery.slice(0, 44)}...` : pathAndQuery;
      return `${u.hostname}${suffix === '/' ? '' : suffix}`;
    } catch {
      const raw = String(urlStr || '');
      return raw.length > 64 ? `${raw.slice(0, 64)}...` : raw || 'about:blank';
    }
  }

  function closeBlockedToast() {
    if (toastDismissTimer) {
      rootScope.clearTimeout(toastDismissTimer);
      toastDismissTimer = null;
    }
    const existing = activeToastHost || doc.getElementById('edgier-nav-toast-host');
    if (existing) {
      existing.remove();
      activeToastHost = null;
    }
  }

  /**
   * Non-blocking, transparent Fluent blocked-popup toast.
   * Always displays:
   *  - Why it was blocked (e.g. "Suspected hidden overlay (attention grabber)")
   *  - Exact redirect destination host/path so the user never mistakes it for what they clicked
   *  - Explicit "Open <host> once" button
   *  - "Allow <site>" button that expands an inline warning showing the redirect + threat reason
   *    before allowlisting any suspected click-hijack / overlay / ad-scam site.
   */
  function showBlockedToast({ targetUrl, reasonLabel, reasonCode, isSuspicious, onOpenOnce }) {
    if (!doc.documentElement) return;
    closeBlockedToast();

    const curHost = (rootScope.location.hostname || '').toLowerCase();
    const tgtHost = formatHost(targetUrl);
    const preview = formatRedirectPreview(targetUrl);
    const labelText = String(reasonLabel || 'Blocked unsolicited popup');
    const warnBeforeAllow = Boolean(isSuspicious);

    const host = doc.createElement('div');
    host.id = 'edgier-nav-toast-host';
    host.style.cssText =
      'position:fixed;bottom:16px;right:16px;z-index:2147483647;width:390px;max-width:calc(100vw - 28px);';
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = doc.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; }
      .toast {
        background: #202020;
        color: #f3f3f3;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 9px;
        padding: 12px 13px;
        font: 12.5px/1.4 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
      }
      .hdr {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-bottom: 6px;
      }
      .badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 11.5px;
        font-weight: 600;
        color: #fde047;
        flex: 1;
        min-width: 0;
      }
      .badge.danger { color: #fca5a5; }
      .dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: currentColor;
        flex-shrink: 0;
      }
      .close-x {
        width: 22px;
        height: 22px;
        border: none;
        border-radius: 5px;
        background: transparent;
        color: #a6a6a6;
        cursor: pointer;
        font-size: 15px;
        line-height: 1;
      }
      .close-x:hover { background: rgba(255,255,255,0.08); color: #fff; }
      .redir {
        font-size: 11.5px;
        color: #cbd5e1;
        background: rgba(0, 0, 0, 0.32);
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 6px;
        padding: 6px 8px;
        margin-bottom: 9px;
        word-break: break-all;
      }
      .redir-label {
        color: #94a3b8;
        font-size: 10.5px;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        display: block;
        margin-bottom: 2px;
      }
      .redir-url {
        font-family: ui-monospace, Consolas, monospace;
        color: #f8fafc;
        font-size: 11.5px;
      }
      .actions {
        display: flex;
        gap: 6px;
        flex-wrap: wrap;
      }
      .btn {
        border: 1px solid rgba(255,255,255,0.12);
        border-radius: 6px;
        padding: 5px 10px;
        font: 500 11.5px/1.25 inherit;
        background: rgba(255,255,255,0.06);
        color: #f3f3f3;
        cursor: pointer;
      }
      .btn:hover { background: rgba(255,255,255,0.12); }
      .btn.primary {
        background: rgba(76, 194, 255, 0.16);
        border-color: rgba(76, 194, 255, 0.35);
        color: #7dd3fc;
      }
      .btn.primary:hover { background: rgba(76, 194, 255, 0.24); }
      .btn.warn {
        background: rgba(248, 113, 113, 0.18);
        border-color: rgba(248, 113, 113, 0.4);
        color: #fca5a5;
      }
      .btn.warn:hover { background: rgba(248, 113, 113, 0.28); }
      .confirm-box {
        margin-top: 8px;
        padding: 8px 9px;
        border-radius: 6px;
        background: rgba(250, 204, 21, 0.1);
        border: 1px solid rgba(250, 204, 21, 0.32);
        color: #fef08a;
        font-size: 11.5px;
      }
      .confirm-box p { margin: 0 0 7px; }
      .confirm-box strong { color: #fff; }
      .confirm-box[hidden] { display: none; }
    `;

    const card = doc.createElement('div');
    card.className = 'toast';

    const hdr = doc.createElement('div');
    hdr.className = 'hdr';
    const badge = doc.createElement('div');
    badge.className = warnBeforeAllow ? 'badge danger' : 'badge';
    const dot = doc.createElement('span');
    dot.className = 'dot';
    const title = doc.createElement('span');
    title.textContent = `Blocked · ${labelText}`;
    badge.append(dot, title);

    const closeBtn = doc.createElement('button');
    closeBtn.className = 'close-x';
    closeBtn.type = 'button';
    closeBtn.title = 'Dismiss';
    closeBtn.textContent = '\u00d7';
    closeBtn.addEventListener('click', closeBlockedToast);
    hdr.append(badge, closeBtn);

    const redirBox = doc.createElement('div');
    redirBox.className = 'redir';
    const redirLabel = doc.createElement('span');
    redirLabel.className = 'redir-label';
    redirLabel.textContent = 'Blocked redirect destination (not the button you clicked)';
    const redirUrl = doc.createElement('span');
    redirUrl.className = 'redir-url';
    redirUrl.textContent = preview;
    redirUrl.title = String(targetUrl || '');
    redirBox.append(redirLabel, redirUrl);

    const actions = doc.createElement('div');
    actions.className = 'actions';

    const openOnceBtn = doc.createElement('button');
    openOnceBtn.className = 'btn primary';
    openOnceBtn.type = 'button';
    const shortHost = tgtHost.length > 26 ? `${tgtHost.slice(0, 26)}...` : tgtHost;
    openOnceBtn.textContent = targetUrl ? `Open ${shortHost} once` : 'Open redirect once';
    openOnceBtn.title = `Open blocked redirect: ${String(targetUrl || 'about:blank')}`;
    openOnceBtn.addEventListener('click', () => {
      closeBlockedToast();
      requestPermit(targetUrl).then(() => {
        runWithBypass(() => {
          if (typeof onOpenOnce === 'function') {
            onOpenOnce();
          } else if (targetUrl) {
            origOpen(targetUrl, '_blank', 'noopener');
          }
        });
      });
    });

    const allowSiteBtn = doc.createElement('button');
    allowSiteBtn.className = 'btn';
    allowSiteBtn.type = 'button';
    allowSiteBtn.textContent = curHost ? `Allow ${curHost}` : 'Allow Site';

    const confirmBox = doc.createElement('div');
    confirmBox.className = 'confirm-box';
    confirmBox.hidden = true;

    const confirmText = doc.createElement('p');
    confirmText.textContent = '';
    const strongReason = doc.createElement('strong');
    strongReason.textContent = labelText;
    const strongDest = doc.createElement('strong');
    strongDest.textContent = preview;
    confirmText.append(
      'Warning: ',
      strongReason,
      ' tried to redirect to ',
      strongDest,
      `. Always allow popups & redirects from ${curHost || 'this site'}?`
    );

    const confirmActions = doc.createElement('div');
    confirmActions.className = 'actions';
    const confirmAllowBtn = doc.createElement('button');
    confirmAllowBtn.className = 'btn warn';
    confirmAllowBtn.type = 'button';
    confirmAllowBtn.textContent = `Confirm Allow ${curHost || 'Site'}`;
    const cancelAllowBtn = doc.createElement('button');
    cancelAllowBtn.className = 'btn';
    cancelAllowBtn.type = 'button';
    cancelAllowBtn.textContent = 'Cancel';

    function commitAllowSite() {
      if (curHost) {
        extraDeniedHosts.delete(curHost);
        extraAllowedHosts.add(curHost);
        try {
          rootScope.postMessage(
            {
              source: 'edgier-nav-guard-main',
              type: 'EDGIER_NAV_GUARD_ALLOW_HOST',
              host: curHost,
              reasonCode: reasonCode || 'user_confirmed',
            },
            '*'
          );
        } catch {}
      }
      closeBlockedToast();
      requestPermit(targetUrl).then(() => {
        runWithBypass(() => {
          if (typeof onOpenOnce === 'function') {
            onOpenOnce();
          } else if (targetUrl) {
            origOpen(targetUrl, '_blank', 'noopener');
          }
        });
      });
    }

    confirmAllowBtn.addEventListener('click', commitAllowSite);
    cancelAllowBtn.addEventListener('click', () => {
      confirmBox.hidden = true;
      scheduleAutoDismiss(5500);
    });
    confirmActions.append(confirmAllowBtn, cancelAllowBtn);
    confirmBox.append(confirmText, confirmActions);

    allowSiteBtn.addEventListener('click', () => {
      if (warnBeforeAllow && confirmBox.hidden) {
        if (toastDismissTimer) {
          rootScope.clearTimeout(toastDismissTimer);
          toastDismissTimer = null;
        }
        confirmBox.hidden = false;
        return;
      }
      commitAllowSite();
    });

    actions.append(openOnceBtn, allowSiteBtn);
    card.append(hdr, redirBox, actions, confirmBox);
    shadow.append(style, card);

    function scheduleAutoDismiss(ms) {
      if (toastDismissTimer) rootScope.clearTimeout(toastDismissTimer);
      toastDismissTimer = rootScope.setTimeout(() => {
        closeBlockedToast();
      }, ms);
    }

    card.addEventListener('mouseenter', () => {
      if (toastDismissTimer) {
        rootScope.clearTimeout(toastDismissTimer);
        toastDismissTimer = null;
      }
    });
    card.addEventListener('mouseleave', () => {
      if (confirmBox.hidden) {
        scheduleAutoDismiss(3500);
      }
    });

    doc.documentElement.appendChild(host);
    activeToastHost = host;
    scheduleAutoDismiss(6000);
  }

  function requestBlockedToast({ targetUrl, reasonLabel, reasonCode, isSuspicious, onOpenOnce }) {
    try {
      if (rootScope.top && rootScope.top !== rootScope) {
        rootScope.postMessage(
          {
            source: 'edgier-nav-guard-main',
            type: 'EDGIER_NAV_GUARD_SUBFRAME_PROMPT',
            targetUrl,
            reasonLabel,
            reasonCode,
            isSuspicious: Boolean(isSuspicious),
          },
          '*'
        );
        return;
      }
    } catch {}
    showBlockedToast({ targetUrl, reasonLabel, reasonCode, isSuspicious, onOpenOnce });
  }

  function decideAndHandle({
    targetUrl,
    isNewTab,
    isTrusted,
    intentOverride,
    isDetachedElement,
    isScriptedBlank,
    onAllow,
  }) {
    if (bypassNext) return onAllow();
    const state = readBridgeState();
    const recent = intentOverride || getRecentIntent();
    const multiSpawn = isNewTab ? isRapidMultiSpawn() : false;
    const intentEval = classifyClickIntent({
      currentUrl: rootScope.location.href,
      targetUrl,
      isNewTab,
      isTrusted,
      userRequestedNewTab: recent.userRequestedNewTab,
      isInsideInteractiveControl: recent.isInsideInteractiveControl,
      isTransparentOverlay: recent.isTransparentOverlay,
      clickedHref: recent.clickedHref,
      isDetachedElement: Boolean(isDetachedElement),
      isMultiSpawn: multiSpawn,
      isScriptedBlank: Boolean(isScriptedBlank),
    });

    const verifiedLinkClick =
      isTrusted &&
      !intentEval.suspicious &&
      (recent.isInsideInteractiveControl || recent.userRequestedNewTab);

    const verdict = evaluateNavAction({
      enabled: state.enabled,
      isPrivate: state.isPrivate,
      currentUrl: rootScope.location.href,
      targetUrl,
      isNewTab,
      isTrusted,
      suspicious: intentEval.suspicious,
      reasonCode: intentEval.reasonCode,
      verifiedLinkClick,
      allowlist: state.allowlist,
      denylist: state.denylist,
    });

    if (verdict === 'allow') {
      if (isNewTab) {
        emitPermitAsync(targetUrl, 4000);
      }
      return onAllow();
    }

    requestBlockedToast({
      targetUrl,
      reasonLabel: intentEval.suspicious ? intentEval.reasonLabel : 'Blocked unverified new tab',
      reasonCode: intentEval.reasonCode,
      isSuspicious: intentEval.suspicious,
      onOpenOnce: onAllow,
    });
    return null;
  }

  const origOpen = rootScope.__edgierOrigOpen || rootScope.open.bind(rootScope);
  rootScope.__edgierOrigOpen = origOpen;
  rootScope.open = function edgierGuardedOpen(url, target, features) {
    const resolved = url ? String(url) : '';
    const rawLower = resolved.trim().toLowerCase();
    const isScriptedBlank = rawLower === '' || rawLower === 'about:blank' || rawLower.startsWith('javascript:');
    const recent = getRecentIntent();
    const isTrusted = Boolean(rootScope.event?.isTrusted) || hasRecentUserActivation();
    const userRequestedNewTab = Boolean(
      rootScope.event?.button === 1 ||
        rootScope.event?.ctrlKey ||
        rootScope.event?.metaKey ||
        rootScope.event?.shiftKey ||
        recent.userRequestedNewTab
    );
    const state = readBridgeState();
    const keepSameTab =
      isTrusted &&
      shouldKeepInCurrentTab({
        noAutoNewTabs: state.noAutoNewTabs,
        userRequestedNewTab,
        preserveCurrentTab: shouldPreserveCurrentTab(state),
        features,
        targetUrl: resolved,
        currentUrl: rootScope.location.href,
      });

    return decideAndHandle({
      targetUrl: resolved,
      isNewTab: true,
      isTrusted,
      intentOverride: { ...recent, userRequestedNewTab },
      isScriptedBlank,
      onAllow: () => {
        if (keepSameTab) {
          rootScope.location.assign(new URL(resolved, rootScope.location.href).href);
          return rootScope;
        }
        return origOpen(url, target, features);
      },
    });
  };

  try {
    const locProto = rootScope.Location && rootScope.Location.prototype;
    if (locProto && typeof locProto.assign === 'function') {
      const origAssign = rootScope.__edgierOrigAssign || locProto.assign;
      rootScope.__edgierOrigAssign = origAssign;
      locProto.assign = function edgierGuardedAssign(url) {
        const userActive = Boolean(rootScope.event?.isTrusted) || hasRecentUserActivation();
        return decideAndHandle({
          targetUrl: String(url || ''),
          isNewTab: false,
          isTrusted: userActive,
          onAllow: () => origAssign.call(this, url),
        });
      };
    }
    if (locProto && typeof locProto.replace === 'function') {
      const origReplace = rootScope.__edgierOrigReplace || locProto.replace;
      rootScope.__edgierOrigReplace = origReplace;
      locProto.replace = function edgierGuardedReplace(url) {
        const userActive = Boolean(rootScope.event?.isTrusted) || hasRecentUserActivation();
        return decideAndHandle({
          targetUrl: String(url || ''),
          isNewTab: false,
          isTrusted: userActive,
          onAllow: () => origReplace.call(this, url),
        });
      };
    }
  } catch {
    // Location prototype properties may be locked on some origins.
  }

  function isNewTabTarget(targetVal) {
    const t = String(targetVal || '').trim().toLowerCase();
    return Boolean(t && t !== '_self' && t !== '_parent' && t !== '_top');
  }

  try {
    const anchorProto = rootScope.HTMLAnchorElement && rootScope.HTMLAnchorElement.prototype;
    if (anchorProto && typeof anchorProto.click === 'function') {
      const origAnchorClick = rootScope.__edgierOrigAnchorClick || anchorProto.click;
      rootScope.__edgierOrigAnchorClick = origAnchorClick;
      anchorProto.click = function edgierGuardedAnchorClick(...args) {
        if (bypassNext || !this.href) {
          return origAnchorClick.apply(this, args);
        }
        const targetAttr = (this.getAttribute('target') || '').trim().toLowerCase();
        const isBlank = isNewTabTarget(targetAttr);
        const isDetached = !this.isConnected;
        const state = readBridgeState();
        if (isBlank || state.isPrivate || isDetached) {
          const isNewTab = isBlank || isDetached;
          const recent = getRecentIntent();
          const userRequestedNewTab = Boolean(
            rootScope.event?.button === 1 ||
              rootScope.event?.ctrlKey ||
              rootScope.event?.metaKey ||
              rootScope.event?.shiftKey ||
              recent.userRequestedNewTab
          );
          const keepSameTab =
            isBlank &&
            !isDetached &&
            shouldKeepInCurrentTab({
              noAutoNewTabs: state.noAutoNewTabs,
              userRequestedNewTab,
              preserveCurrentTab: shouldPreserveCurrentTab(state),
              hasDownload: this.hasAttribute('download'),
              targetUrl: this.href,
              currentUrl: rootScope.location.href,
            });
          return decideAndHandle({
            targetUrl: this.href,
            isNewTab,
            isTrusted: Boolean(rootScope.event?.isTrusted) || hasRecentUserActivation(),
            intentOverride: { ...recent, userRequestedNewTab },
            isDetachedElement: isDetached && !this.hasAttribute('download'),
            onAllow: () => {
              if (keepSameTab) {
                rootScope.location.assign(this.href);
                return;
              }
              return origAnchorClick.apply(this, args);
            },
          });
        }
        return origAnchorClick.apply(this, args);
      };
    }
  } catch {
    // Anchor prototype may be locked on some origins.
  }

  let origFormSubmit = null;
  try {
    const formProto = rootScope.HTMLFormElement && rootScope.HTMLFormElement.prototype;
    if (formProto && typeof formProto.submit === 'function') {
      origFormSubmit = rootScope.__edgierOrigFormSubmit || formProto.submit;
      rootScope.__edgierOrigFormSubmit = origFormSubmit;
      formProto.submit = function edgierGuardedFormSubmit(...args) {
        if (!bypassNext && isNewTabTarget(this.target || this.getAttribute('target'))) {
          const actionUrl = String(this.action || rootScope.location.href || '');
          return decideAndHandle({
            targetUrl: actionUrl,
            isNewTab: true,
            isTrusted: Boolean(rootScope.event?.isTrusted) || hasRecentUserActivation(),
            onAllow: () => origFormSubmit.apply(this, args),
          });
        }
        return origFormSubmit.apply(this, args);
      };
    }
  } catch {
    // Form prototype may be locked on some origins.
  }

  doc.addEventListener(
    'submit',
    (event) => {
      if (bypassNext) return;
      const form = event.target instanceof rootScope.HTMLFormElement ? event.target : null;
      if (!form) return;
      const submitter = event.submitter || null;
      const rawTarget =
        (submitter && typeof submitter.getAttribute === 'function' ? submitter.getAttribute('formtarget') : '') ||
        form.target ||
        form.getAttribute('target') ||
        '';
      if (!isNewTabTarget(rawTarget)) return;

      const actionUrl = String(
        (submitter && typeof submitter.getAttribute === 'function' && submitter.getAttribute('formaction')
          ? submitter.formAction
          : form.action) || rootScope.location.href || ''
      );
      const state = readBridgeState();
      const recent = getRecentIntent();
      const userRequestedNewTab = Boolean(
        event.ctrlKey || event.metaKey || event.shiftKey || recent.userRequestedNewTab
      );
      const intentEval = classifyClickIntent({
        currentUrl: rootScope.location.href,
        targetUrl: actionUrl,
        isNewTab: true,
        isTrusted: Boolean(event.isTrusted),
        userRequestedNewTab,
        isInsideInteractiveControl: true,
        isTransparentOverlay: false,
      });
      const verdict = evaluateNavAction({
        enabled: state.enabled,
        isPrivate: state.isPrivate,
        currentUrl: rootScope.location.href,
        targetUrl: actionUrl,
        isNewTab: true,
        isTrusted: Boolean(event.isTrusted),
        suspicious: intentEval.suspicious,
        reasonCode: intentEval.reasonCode,
        verifiedLinkClick: Boolean(event.isTrusted) && !intentEval.suspicious,
        allowlist: state.allowlist,
        denylist: state.denylist,
      });
      if (verdict === 'allow') {
        if (
          shouldKeepInCurrentTab({
            noAutoNewTabs: state.noAutoNewTabs,
            userRequestedNewTab,
            preserveCurrentTab: shouldPreserveCurrentTab(state),
            targetUrl: actionUrl,
            currentUrl: rootScope.location.href,
          })
        ) {
          if (submitter && typeof submitter.setAttribute === 'function' && submitter.hasAttribute('formtarget')) {
            submitter.setAttribute('formtarget', '_self');
          } else {
            form.setAttribute('target', '_self');
          }
          return;
        }
        emitPermitAsync(actionUrl, 4000);
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      requestBlockedToast({
        targetUrl: actionUrl,
        reasonLabel: intentEval.suspicious ? intentEval.reasonLabel : 'Blocked form new tab',
        reasonCode: intentEval.reasonCode,
        isSuspicious: intentEval.suspicious,
        onOpenOnce: () => {
          if (origFormSubmit) {
            origFormSubmit.call(form);
          } else {
            form.submit();
          }
        },
      });
    },
    abortCtrl ? { capture: true, signal: abortCtrl.signal } : true
  );

  doc.addEventListener(
    'click',
    (event) => {
      if (bypassNext) return;
      const targetEl = event.target instanceof Element ? event.target : null;
      const anchor = targetEl?.closest ? targetEl.closest('a[href]') : null;
      if (!anchor) return;
      const href = anchor.getAttribute('href');
      if (!href) return;

      const targetAttr = (anchor.getAttribute('target') || '').trim().toLowerCase();
      const userRequestedNewTab = Boolean(
        event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey
      );
      const isForcedNewTab = isNewTabTarget(targetAttr);
      const isNewTab = isForcedNewTab || userRequestedNewTab;
      const overlay = isElementTransparentOverlay(targetEl) || isElementTransparentOverlay(anchor);

      const intentEval = classifyClickIntent({
        currentUrl: rootScope.location.href,
        targetUrl: anchor.href,
        isNewTab,
        isTrusted: Boolean(event.isTrusted),
        userRequestedNewTab,
        isInsideInteractiveControl: !overlay,
        isTransparentOverlay: overlay,
        clickedHref: anchor.href,
      });

      const state = readBridgeState();
      const verdict = evaluateNavAction({
        enabled: state.enabled,
        isPrivate: state.isPrivate,
        currentUrl: rootScope.location.href,
        targetUrl: anchor.href,
        isNewTab,
        isTrusted: Boolean(event.isTrusted),
        suspicious: intentEval.suspicious,
        reasonCode: intentEval.reasonCode,
        verifiedLinkClick: Boolean(event.isTrusted) && !overlay,
        allowlist: state.allowlist,
        denylist: state.denylist,
      });
      if (verdict === 'allow') {
        if (
          isForcedNewTab &&
          event.button === 0 &&
          shouldKeepInCurrentTab({
            noAutoNewTabs: state.noAutoNewTabs,
            userRequestedNewTab,
            preserveCurrentTab: shouldPreserveCurrentTab(state),
            hasDownload: anchor.hasAttribute('download'),
            targetUrl: anchor.href,
            currentUrl: rootScope.location.href,
          })
        ) {
          event.preventDefault();
          rootScope.location.assign(anchor.href);
          return;
        }
        if (isNewTab) {
          emitPermitAsync(anchor.href, 4000);
        }
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      requestBlockedToast({
        targetUrl: anchor.href,
        reasonLabel: intentEval.suspicious ? intentEval.reasonLabel : 'Blocked unverified link',
        reasonCode: intentEval.reasonCode,
        isSuspicious: intentEval.suspicious,
        onOpenOnce: () => {
          if (isNewTab) {
            origOpen(anchor.href, '_blank', 'noopener');
          } else {
            rootScope.location.href = anchor.href;
          }
        },
      });
    },
    abortCtrl ? { capture: true, signal: abortCtrl.signal } : true
  );

  doc.addEventListener(
    'auxclick',
    (event) => {
      if (bypassNext || event.button !== 1) return;
      const targetEl = event.target instanceof Element ? event.target : null;
      const anchor = targetEl?.closest ? targetEl.closest('a[href]') : null;
      if (!anchor) return;
      const href = anchor.getAttribute('href');
      if (!href) return;

      const overlay = isElementTransparentOverlay(targetEl) || isElementTransparentOverlay(anchor);
      const intentEval = classifyClickIntent({
        currentUrl: rootScope.location.href,
        targetUrl: anchor.href,
        isNewTab: true,
        isTrusted: Boolean(event.isTrusted),
        userRequestedNewTab: true,
        isInsideInteractiveControl: !overlay,
        isTransparentOverlay: overlay,
        clickedHref: anchor.href,
      });

      const state = readBridgeState();
      const verdict = evaluateNavAction({
        enabled: state.enabled,
        isPrivate: state.isPrivate,
        currentUrl: rootScope.location.href,
        targetUrl: anchor.href,
        isNewTab: true,
        isTrusted: Boolean(event.isTrusted),
        suspicious: intentEval.suspicious,
        reasonCode: intentEval.reasonCode,
        verifiedLinkClick: Boolean(event.isTrusted) && !overlay,
        allowlist: state.allowlist,
        denylist: state.denylist,
      });
      if (verdict === 'allow') {
        emitPermitAsync(anchor.href, 4000);
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      requestBlockedToast({
        targetUrl: anchor.href,
        reasonLabel: intentEval.suspicious ? intentEval.reasonLabel : 'Blocked middle-click popup',
        reasonCode: intentEval.reasonCode,
        isSuspicious: intentEval.suspicious,
        onOpenOnce: () => {
          origOpen(anchor.href, '_blank', 'noopener');
        },
      });
    },
    abortCtrl ? { capture: true, signal: abortCtrl.signal } : true
  );

  let isTopFrame = true;
  try {
    isTopFrame = !rootScope.top || rootScope.top === rootScope;
  } catch {
    isTopFrame = false;
  }
  if (isTopFrame) {
    rootScope.addEventListener(
      'message',
      (event) => {
        if (event.source !== rootScope) return;
        const d = event.data;
        if (!d || d.source !== 'edgier-nav-guard-bridge') {
          return;
        }
        if (d.type === 'EDGIER_NAV_GUARD_SHOW_PROMPT' || d.type === 'EDGIER_NAV_GUARD_SHOW_BLOCKED_TOAST') {
          const targetUrl = String(d.targetUrl || '');
          if (!targetUrl) return;
          showBlockedToast({
            targetUrl,
            reasonLabel: String(d.reasonLabel || d.kindLabel || 'Blocked popup redirect'),
            reasonCode: String(d.reasonCode || 'background_guard'),
            isSuspicious: d.isSuspicious !== false,
            onOpenOnce: () => origOpen(targetUrl, '_blank', 'noopener'),
          });
        }
      },
      abortCtrl ? { signal: abortCtrl.signal } : false
    );
  }
})(typeof window !== 'undefined' ? window : globalThis);

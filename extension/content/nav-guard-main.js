(function (rootScope) {
  'use strict';

  const TRUSTED_APP_DOMAINS = [
    'google.com',
    'youtube.com',
    'chatgpt.com',
    'openai.com',
    'x.com',
    'twitter.com',
    'example.com',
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
    'example.com',
    'example.net',
    'example.org',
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

  function shouldKeepInCurrentTab(opts) {
    if (!opts?.noAutoNewTabs) return false;
    if (opts?.userRequestedNewTab) return false;
    if (opts?.hasDownload) return false;
    if (hasModalPopupFeatures(opts?.features)) return false;
    const raw = String(opts?.targetUrl || '').trim();
    if (!raw) return false;
    let tgt;
    try {
      tgt = new URL(raw, String(opts?.currentUrl || 'http://localhost/'));
    } catch {
      return false;
    }
    if (tgt.protocol !== 'http:' && tgt.protocol !== 'https:') return false;
    if (isPopupAuthOrCheckout(tgt.href)) return false;
    return true;
  }

  function evaluateNavAction(opts) {
    const enabled = opts?.enabled !== false;
    if (!enabled) return 'allow';

    const isPrivate = Boolean(opts?.isPrivate);
    const currentUrl = String(opts?.currentUrl || '');
    const rawTarget = String(opts?.targetUrl || '').trim();
    const isNewTab = Boolean(opts?.isNewTab);
    const isTrusted = opts?.isTrusted !== false;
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
    if (isBlankOrJsNewTab && isPrivate && !hostMatchesList(curHost, allowlist) && !isTrustedAppHost(curHost)) {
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
    if (tgt.origin === cur.origin) {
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
    if (isTrustedAppHost(curHost) || isTrustedAppHost(tgtHost)) {
      return 'allow';
    }

    // Normal mode: allow intentional user clicks/actions; prompt on unsolicited programmatic popups.
    if (!isPrivate && isTrusted) {
      return 'allow';
    }
    // InPrivate: allow normal same-tab clicks; prompt (4-button notification) on user-clicked new tabs;
    // block silent/unsolicited background popups unless explicitly allowlisted.
    if (isPrivate && !isNewTab && isTrusted) {
      return 'allow';
    }
    if (isPrivate && isNewTab && isTrusted) {
      return 'prompt';
    }

    return isPrivate ? 'block' : 'prompt';
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { evaluateNavAction, shouldKeepInCurrentTab };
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
  let toastTimer = null;
  let activePromptHost = null;

  for (const evtName of ['pointerdown', 'click', 'keydown']) {
    doc.addEventListener(
      evtName,
      (ev) => {
        if (ev.isTrusted) {
          lastTrustedGestureAt = Date.now();
        }
      },
      abortCtrl ? { capture: true, signal: abortCtrl.signal } : true
    );
  }

  function hasRecentUserActivation() {
    return Date.now() - lastTrustedGestureAt <= 1200;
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

    return { enabled, noAutoNewTabs, isPrivate, allowlist, denylist };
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

  function emitPermitAsync(targetUrl) {
    try {
      permitSeq += 1;
      rootScope.postMessage(
        {
          source: 'edgier-nav-guard-main',
          type: 'EDGIER_NAV_GUARD_PERMIT_NEXT',
          reqId: `ngp-${Date.now()}-${permitSeq}`,
          targetHost: resolveTargetHost(targetUrl),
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
      return new URL(urlStr, rootScope.location.href).hostname || urlStr;
    } catch {
      return String(urlStr || '').slice(0, 48);
    }
  }

  function showToast(text) {
    if (!doc.documentElement) return;
    let host = doc.getElementById('edgier-nav-toast-host');
    if (!host) {
      host = doc.createElement('div');
      host.id = 'edgier-nav-toast-host';
      host.style.cssText =
        'position:fixed;bottom:16px;right:16px;z-index:2147483647;pointer-events:none;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const pill = doc.createElement('div');
      pill.className = 'toast';
      pill.style.cssText =
        'display:flex;align-items:center;gap:8px;background:#202020;color:#f3f3f3;' +
        'border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:9px 13px;' +
        'font:500 12px/1.35 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;' +
        'box-shadow:0 8px 24px rgba(0,0,0,0.45);max-width:340px;';
      const dot = doc.createElement('span');
      dot.style.cssText =
        'width:6px;height:6px;border-radius:50%;background:#4cc2ff;flex-shrink:0;';
      const label = doc.createElement('span');
      pill.append(dot, label);
      shadow.appendChild(pill);
      host._label = label;
      doc.documentElement.appendChild(host);
    }
    host._label.textContent = text;
    if (toastTimer) rootScope.clearTimeout(toastTimer);
    toastTimer = rootScope.setTimeout(() => {
      host?.remove();
    }, 3200);
  }

  function closePrompt() {
    const existing = activePromptHost || doc.getElementById('edgier-nav-confirm-host');
    if (existing) {
      existing.remove();
      activePromptHost = null;
    }
  }

  function showConfirmPrompt({ targetUrl, kindLabel, onAllow }) {
    if (!doc.documentElement) return;
    closePrompt();

    const curHost = rootScope.location.hostname.toLowerCase();
    const tgtHost = formatHost(targetUrl);

    const host = doc.createElement('div');
    host.id = 'edgier-nav-confirm-host';
    host.style.cssText =
      'position:fixed;top:14px;right:14px;z-index:2147483647;width:360px;max-width:calc(100vw - 28px);';
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = doc.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; }
      .card {
        background: #202020;
        color: #f3f3f3;
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 9px;
        padding: 14px;
        font: 12.5px/1.4 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
      }
      .hdr {
        display: flex;
        align-items: center;
        gap: 9px;
        margin-bottom: 6px;
      }
      .glyph {
        width: 24px;
        height: 24px;
        border-radius: 5px;
        background: rgba(255, 255, 255, 0.05);
        border: 1px solid rgba(255, 255, 255, 0.08);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .title {
        font-weight: 600;
        font-size: 13px;
        color: #f3f3f3;
        flex: 1;
        min-width: 0;
      }
      .close-x {
        width: 24px;
        height: 24px;
        padding: 0;
        border: none;
        border-radius: 5px;
        background: transparent;
        color: #a6a6a6;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
      }
      .close-x:hover {
        background: rgba(255, 255, 255, 0.08);
        color: #f3f3f3;
      }
      .desc {
        color: #a6a6a6;
        font-size: 12px;
        margin: 0 0 8px;
        word-break: break-word;
      }
      .desc strong {
        color: #e5e5e5;
        font-weight: 500;
      }
      .url {
        background: rgba(255, 255, 255, 0.04);
        border: 1px solid rgba(255, 255, 255, 0.07);
        border-radius: 5px;
        padding: 6px 8px;
        color: #cfcfcf;
        font-family: ui-monospace, Consolas, monospace;
        font-size: 11px;
        margin-bottom: 11px;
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
        border: 1px solid rgba(255, 255, 255, 0.1);
        background: rgba(255, 255, 255, 0.06);
        color: #f3f3f3;
        border-radius: 6px;
        padding: 7px 10px;
        font: 500 12px/1.2 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
        cursor: pointer;
        white-space: nowrap;
        transition: background 120ms ease;
      }
      .btn:hover { background: rgba(255, 255, 255, 0.11); }
      .btn.allow {
        background: #4cc2ff;
        border-color: #4cc2ff;
        color: #0f1720;
        font-weight: 600;
      }
      .btn.allow:hover { background: #60cdff; border-color: #60cdff; }
      .btn.deny-always {
        color: #ff99a4;
        border-color: rgba(255, 153, 164, 0.25);
        background: rgba(255, 153, 164, 0.06);
      }
      .btn.deny-always:hover {
        background: rgba(255, 153, 164, 0.15);
      }
      .foot {
        margin-top: 9px;
        display: flex;
        justify-content: flex-end;
      }
      .manage-link {
        border: none;
        background: transparent;
        color: #8f9bb3;
        font: 500 11px/1.2 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
        cursor: pointer;
        padding: 2px 0;
        text-decoration: underline;
      }
      .manage-link:hover {
        color: #4cc2ff;
      }
    `;

    const card = doc.createElement('div');
    card.className = 'card';

    const hdr = doc.createElement('div');
    hdr.className = 'hdr';
    const glyph = doc.createElement('span');
    glyph.className = 'glyph';
    glyph.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none">' +
      '<path d="M12 2.4L19.6 5.5V11.3C19.6 16.3 16.4 20.1 12 21.7C7.6 20.1 4.4 16.3 4.4 11.3V5.5Z" stroke="#E6E6E6" stroke-width="1.9" stroke-linejoin="round"/>' +
      '<rect x="8.4" y="11.2" width="7.2" height="5.2" rx="1.2" fill="#4CC2FF"/>' +
      '</svg>';
    const title = doc.createElement('span');
    title.className = 'title';
    title.textContent = kindLabel || 'New tab or popup permission';
    const closeX = doc.createElement('button');
    closeX.className = 'close-x';
    closeX.type = 'button';
    closeX.title = 'Deny and close';
    closeX.innerHTML =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>';
    closeX.addEventListener('click', () => closePrompt());
    hdr.append(glyph, title, closeX);

    const desc = doc.createElement('p');
    desc.className = 'desc';
    const fromStrong = doc.createElement('strong');
    fromStrong.textContent = curHost || 'This page';
    const toStrong = doc.createElement('strong');
    toStrong.textContent = tgtHost;
    desc.append(fromStrong, doc.createTextNode(' wants to open '), toStrong);

    const urlBox = doc.createElement('div');
    urlBox.className = 'url';
    urlBox.title = targetUrl;
    urlBox.textContent = targetUrl;

    const actions = doc.createElement('div');
    actions.className = 'actions';

    const allowOnceBtn = doc.createElement('button');
    allowOnceBtn.className = 'btn allow';
    allowOnceBtn.type = 'button';
    allowOnceBtn.textContent = 'Allow this time';
    allowOnceBtn.addEventListener('click', async () => {
      closePrompt();
      await requestPermit(targetUrl);
      runWithBypass(onAllow);
    });

    const alwaysBtn = doc.createElement('button');
    alwaysBtn.className = 'btn';
    alwaysBtn.type = 'button';
    alwaysBtn.textContent = 'Allow Always';
    alwaysBtn.title = `Always allow ${curHost || 'this site'}`;
    alwaysBtn.addEventListener('click', async () => {
      if (curHost) {
        extraAllowedHosts.add(curHost);
        extraDeniedHosts.delete(curHost);
        rootScope.postMessage(
          {
            source: 'edgier-nav-guard-main',
            type: 'EDGIER_NAV_GUARD_ALLOW_HOST',
            host: curHost,
          },
          '*'
        );
      }
      closePrompt();
      await requestPermit(targetUrl);
      runWithBypass(onAllow);
    });

    const denyBtn = doc.createElement('button');
    denyBtn.className = 'btn';
    denyBtn.type = 'button';
    denyBtn.textContent = 'Deny';
    denyBtn.addEventListener('click', () => {
      closePrompt();
    });

    const denyAlwaysBtn = doc.createElement('button');
    denyAlwaysBtn.className = 'btn deny-always';
    denyAlwaysBtn.type = 'button';
    denyAlwaysBtn.textContent = 'Deny Always';
    denyAlwaysBtn.title = `Always deny popups & new tabs from ${curHost || 'this site'}`;
    denyAlwaysBtn.addEventListener('click', () => {
      if (curHost) {
        extraDeniedHosts.add(curHost);
        extraAllowedHosts.delete(curHost);
        rootScope.postMessage(
          {
            source: 'edgier-nav-guard-main',
            type: 'EDGIER_NAV_GUARD_DENY_HOST',
            host: curHost,
          },
          '*'
        );
      }
      closePrompt();
      showToast(`Always denying popups from ${curHost || 'this site'}`);
    });

    const foot = doc.createElement('div');
    foot.className = 'foot';
    const manageLink = doc.createElement('button');
    manageLink.className = 'manage-link';
    manageLink.type = 'button';
    manageLink.textContent = 'Manage saved permissions';
    manageLink.addEventListener('click', () => {
      rootScope.postMessage(
        {
          source: 'edgier-nav-guard-main',
          type: 'EDGIER_OPEN_NAV_SETTINGS',
        },
        '*'
      );
    });
    foot.appendChild(manageLink);

    actions.append(allowOnceBtn, alwaysBtn, denyBtn, denyAlwaysBtn);
    card.append(hdr, desc, urlBox, actions, foot);
    shadow.append(style, card);

    doc.documentElement.appendChild(host);
    activePromptHost = host;
  }

  function requestPrompt({ targetUrl, kindLabel, onAllow }) {
    try {
      if (rootScope.top && rootScope.top !== rootScope) {
        rootScope.postMessage(
          {
            source: 'edgier-nav-guard-main',
            type: 'EDGIER_NAV_GUARD_SUBFRAME_PROMPT',
            targetUrl,
            kindLabel,
          },
          '*'
        );
        return;
      }
    } catch {}
    showConfirmPrompt({ targetUrl, kindLabel, onAllow });
  }

  function decideAndHandle({ targetUrl, isNewTab, isTrusted, kindLabel, onAllow }) {
    if (bypassNext) return onAllow();
    const state = readBridgeState();
    const verdict = evaluateNavAction({
      enabled: state.enabled,
      isPrivate: state.isPrivate,
      currentUrl: rootScope.location.href,
      targetUrl,
      isNewTab,
      isTrusted,
      allowlist: state.allowlist,
      denylist: state.denylist,
    });
    if (verdict === 'allow') {
      if (isNewTab) {
        emitPermitAsync(targetUrl);
      }
      return onAllow();
    }
    if (verdict === 'block') {
      showToast(`Blocked popup to ${formatHost(targetUrl)}`);
      return null;
    }
    requestPrompt({ targetUrl, kindLabel, onAllow });
    return null;
  }

  const origOpen = rootScope.__edgierOrigOpen || rootScope.open.bind(rootScope);
  rootScope.__edgierOrigOpen = origOpen;
  rootScope.open = function edgierGuardedOpen(url, target, features) {
    const resolved = url ? String(url) : '';
    const isPopupTrigger = true;
    const isTrusted = Boolean(rootScope.event?.isTrusted) || hasRecentUserActivation();
    const state = readBridgeState();
    const keepSameTab =
      isTrusted &&
      shouldKeepInCurrentTab({
        noAutoNewTabs: state.noAutoNewTabs,
        userRequestedNewTab: Boolean(rootScope.event?.ctrlKey || rootScope.event?.metaKey || rootScope.event?.shiftKey),
        features,
        targetUrl: resolved,
        currentUrl: rootScope.location.href,
      });
    return decideAndHandle({
      targetUrl: resolved,
      isNewTab: isPopupTrigger,
      isTrusted,
      kindLabel: 'Allow new tab?',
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
          isNewTab: true,
          isTrusted: userActive,
          kindLabel: 'Allow redirect?',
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
          isNewTab: true,
          isTrusted: userActive,
          kindLabel: 'Allow redirect?',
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
        const state = readBridgeState();
        if (isBlank || state.isPrivate || !this.isConnected) {
          const isNewTab = isBlank || !this.isConnected;
          const keepSameTab =
            isBlank &&
            shouldKeepInCurrentTab({
              noAutoNewTabs: state.noAutoNewTabs,
              userRequestedNewTab: Boolean(rootScope.event?.ctrlKey || rootScope.event?.metaKey || rootScope.event?.shiftKey),
              hasDownload: this.hasAttribute('download'),
              targetUrl: this.href,
              currentUrl: rootScope.location.href,
            });
          return decideAndHandle({
            targetUrl: this.href,
            isNewTab,
            isTrusted: Boolean(rootScope.event?.isTrusted) || hasRecentUserActivation(),
            kindLabel: isNewTab ? 'Allow new tab?' : 'Allow external redirect?',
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
            kindLabel: 'Allow new tab?',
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
      const verdict = evaluateNavAction({
        enabled: state.enabled,
        isPrivate: state.isPrivate,
        currentUrl: rootScope.location.href,
        targetUrl: actionUrl,
        isNewTab: true,
        isTrusted: Boolean(event.isTrusted),
        allowlist: state.allowlist,
        denylist: state.denylist,
      });
      if (verdict === 'allow') {
        if (
          shouldKeepInCurrentTab({
            noAutoNewTabs: state.noAutoNewTabs,
            userRequestedNewTab: Boolean(event.ctrlKey || event.metaKey || event.shiftKey),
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
        emitPermitAsync(actionUrl);
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      if (verdict === 'block') {
        showToast(`Blocked new tab to ${formatHost(actionUrl)}`);
        return;
      }

      requestPrompt({
        targetUrl: actionUrl,
        kindLabel: 'Allow new tab?',
        onAllow: () => {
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
      const userRequestedNewTab = Boolean(event.ctrlKey || event.metaKey || event.shiftKey);
      const isForcedNewTab = isNewTabTarget(targetAttr);
      const isNewTab = isForcedNewTab || userRequestedNewTab;

      const state = readBridgeState();
      const verdict = evaluateNavAction({
        enabled: state.enabled,
        isPrivate: state.isPrivate,
        currentUrl: rootScope.location.href,
        targetUrl: anchor.href,
        isNewTab,
        isTrusted: Boolean(event.isTrusted),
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
          emitPermitAsync(anchor.href);
        }
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      if (verdict === 'block') {
        showToast(`Blocked new tab to ${formatHost(anchor.href)}`);
        return;
      }

      requestPrompt({
        targetUrl: anchor.href,
        kindLabel: isNewTab ? 'Allow new tab?' : 'Allow external redirect?',
        onAllow: () => {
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

      const state = readBridgeState();
      const verdict = evaluateNavAction({
        enabled: state.enabled,
        isPrivate: state.isPrivate,
        currentUrl: rootScope.location.href,
        targetUrl: anchor.href,
        isNewTab: true,
        isTrusted: Boolean(event.isTrusted),
        allowlist: state.allowlist,
        denylist: state.denylist,
      });
      if (verdict === 'allow') {
        emitPermitAsync(anchor.href);
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      if (verdict === 'block') {
        showToast(`Blocked new tab to ${formatHost(anchor.href)}`);
        return;
      }

      requestPrompt({
        targetUrl: anchor.href,
        kindLabel: 'Allow new tab?',
        onAllow: () => {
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
        if (!d || d.source !== 'edgier-nav-guard-bridge' || d.type !== 'EDGIER_NAV_GUARD_SHOW_PROMPT') {
          return;
        }
        const targetUrl = String(d.targetUrl || '');
        if (!targetUrl) return;
        showConfirmPrompt({
          targetUrl,
          kindLabel: String(d.kindLabel || 'Allow new tab?'),
          onAllow: () => origOpen(targetUrl, '_blank', 'noopener'),
        });
      },
      abortCtrl ? { signal: abortCtrl.signal } : false
    );
  }
})(typeof window !== 'undefined' ? window : globalThis);

(function () {
  'use strict';

  const BUNDLED_COSMETIC_SELECTORS = [
    '.ad-banner',
    '.ad-slot',
    '.ad-unit',
    '.ad-wrapper',
    '.ad-container',
    '.ad-box',
    '.ad-placeholder',
    '.ad-slot-placeholder',
    '.ad-leaderboard',
    '.ad-skyscraper',
    '.ad-billboard',
    '.leaderboard-ad',
    '.billboard-ad',
    '.top-ad-container',
    '.top-ads-container',
    '.top_leaderboard',
    '.advertisement',
    '.advert-container',
    '.sponsored-box',
    '.gpt-ad',
    '.dfp-ad',
    '.dfp-leaderboard-container',
    '.dfp-ad-unit',
    '.leaderboard-container',
    '.billboard-container',
    '.zad',
    '[data-zadtype]',
    '[id^="sp_message_container"]',
    '#mainLeaderboard',
    '[id^="div-gpt-ad"]',
    '[id^="google_ads_iframe"]',
    'ins.adsbygoogle',
    '[data-google-query-id]',
    '[data-ad-slot]',
    '[data-ad-unit]',
    '[data-ad-container]',
    '[data-ad-type]',
    '[data-edgier-ad-banner]',
    '[data-testid="ad-unit"]',
    '[data-testid="ad-slot"]',
    '[data-testid*="advertisement" i]',
    '[data-component="ad-slot"]',
    '[data-component="ad"]',
    '[aria-label="Advertisement" i]',
    '[aria-label="advertisement" i]',
    '[id*="taboola" i]',
    '.trc_related_container',
    '.OUTBRAIN',
    'iframe[src*="doubleclick.net"]',
    'iframe[src*="googlesyndication.com"]',
    'iframe[src*="amazon-adsystem.com"]',
    'iframe[src*="adnxs.com"]',
    'iframe[src*="taboola.com"]',
    'iframe[src*="outbrain.com"]',
    'iframe[src*="criteo.com"]',
    'iframe[src*="pubmatic.com"]',
    'iframe[src*="rubiconproject.com"]',
    'iframe[src*="openx.net"]',
    'iframe[title*="Advertisement" i]',
    '[data-ad-region]',
    '[data-ad-name]',
    '[data-google-av-adk]',
    '[data-edgier-collapsed="1"]',
    'ytd-ad-slot-renderer',
    'ytd-in-feed-ad-layout-renderer',
    'ytd-banner-promo-renderer',
    'ytd-promoted-sparkles-web-renderer',
    'ytd-display-ad-renderer',
    'ytd-companion-slot-renderer',
    'ytd-action-companion-ad-renderer',
    'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"]',
    'ytd-player-legacy-desktop-watch-ads-renderer',
    'ytd-companion-legal-text-renderer',
    'ad-avatar-lockup-view-model',
    'ytw-ad-slot-view-model',
    'ytd-promoted-video-renderer',
    'ytd-statement-banner-renderer',
    'ytd-brand-video-singleton-renderer',
    'ytd-brand-video-shelf-renderer',
    'ytd-rich-item-renderer:has(> #content > ytd-ad-slot-renderer)',
    '#masthead-ad',
    '#player-ads'
  ];

  const STYLE_BUNDLED_ID = 'edgier-cosmetic-bundled';
  const STYLE_ZAP_ID = 'edgier-cosmetic-zap';

  function injectStyle(id, cssText) {
    const root = document.documentElement || document.head;
    if (!root) return false;
    let styleEl = document.getElementById(id);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = id;
      styleEl.setAttribute('data-edgier', '1');
      root.appendChild(styleEl);
    }
    styleEl.textContent = cssText;
    return true;
  }

  function buildHideCss(selectors) {
    if (!selectors || selectors.length === 0) return '';
    const valid = selectors.filter((s) => typeof s === 'string' && s.trim().length > 0);
    if (valid.length === 0) return '';
    return `${valid.join(',\n')} {\n  display: none !important;\n  height: 0 !important;\n  min-height: 0 !important;\n  margin: 0 !important;\n  padding: 0 !important;\n  visibility: hidden !important;\n}\n`;
  }

  const CMP_TOKEN_RE = /(cookie|consent|onetrust|cookiebot|didomi|qc-cmp|sp_message|privacy-modal|gdpr|cmp-container)/i;

  function hasCmpClassOrId(id, className) {
    if (id && CMP_TOKEN_RE.test(String(id))) return true;
    const raw = typeof className === 'string' ? className : '';
    if (!raw) return false;
    for (const tok of raw.split(/\s+/)) {
      if (!tok) continue;
      // Skip Tailwind arbitrary values like pb-[...var(--x-cookie-banner-clearance)...]
      if (tok.includes('[') || tok.includes(']') || tok.includes('--')) continue;
      if (CMP_TOKEN_RE.test(tok)) return true;
    }
    return false;
  }

  const REALTIME_APP_SKIP_HOSTS = [
    'meet.google.com',
    'zoom.us',
    'teams.microsoft.com',
    'discord.com',
    'slack.com',
    'docs.google.com',
    'sheets.google.com',
    'slides.google.com',
    'calendar.google.com',
    'figma.com',
    'linear.app'
  ];

  function isRealtimeAppHost(hostname) {
    const h = String(hostname || '').trim().toLowerCase();
    if (!h) return false;
    return REALTIME_APP_SKIP_HOSTS.some((d) => h === d || h.endsWith(`.${d}`));
  }

  function isOnlyAdLabelText(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return true;
    if (clean.length > 28) return false;
    return /^(advertisement|advert|sponsored|sponsored content|ad|ads|promoted|continue reading below|remove ads|skip ad)$/i.test(clean);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { hasCmpClassOrId, isOnlyAdLabelText, isRealtimeAppHost };
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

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

  let currentSiteLevel = 'aggressive';
  let latestZapRules = [];

  function removeStyle(id) {
    const el = document.getElementById(id);
    if (el) el.remove();
  }

  function applyBundledCosmetics() {
    if (currentSiteLevel === 'native' || isRealtimeAppHost(window.location.hostname)) {
      removeStyle(STYLE_BUNDLED_ID);
      restoreCollapsedAdSlots();
      return true;
    }
    return injectStyle(STYLE_BUNDLED_ID, bundledCss);
  }

  // 0ms pre-paint bundled cosmetic injection
  const bundledCss = buildHideCss(BUNDLED_COSMETIC_SELECTORS);
  if (!applyBundledCosmetics()) {
    const mo = new MutationObserver(() => {
      if (applyBundledCosmetics()) {
        mo.disconnect();
      }
    });
    mo.observe(document, { childList: true, subtree: true });
  }

  function domainMatches(ruleDomain, currentHost) {
    if (!ruleDomain || !currentHost) return false;
    const rd = String(ruleDomain).trim().toLowerCase();
    const ch = String(currentHost).trim().toLowerCase();
    if (!rd) return false;
    if (rd === ch) return true;
    return ch.endsWith(`.${rd}`);
  }

  function applyStoredZapRules(rules) {
    latestZapRules = Array.isArray(rules) ? rules : [];
    if (currentSiteLevel === 'native') {
      removeStyle(STYLE_ZAP_ID);
      return;
    }
    const host = (window.location.hostname || '').toLowerCase();
    const selectors = [];
    for (const r of latestZapRules) {
      if (!r || r.enabled === false) continue;
      if (r.rule_type && r.rule_type !== 'css') continue;
      if (!r.selector) continue;
      if (r.domain === '*' || domainMatches(r.domain, host)) {
        selectors.push(r.selector);
      }
    }
    injectStyle(STYLE_ZAP_ID, buildHideCss(selectors));
  }

  function loadAndApplyCosmeticAndProfile() {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
    chrome.storage.local.get(['edgier_zap_rules', 'zapRules', 'edgier_site_profiles'], (res) => {
      if (res?.edgier_site_profiles) {
        currentSiteLevel = resolveSiteLevel(window.location.hostname, res.edgier_site_profiles);
      }
      applyBundledCosmetics();
      const rules = Array.isArray(res?.edgier_zap_rules)
        ? res.edgier_zap_rules
        : (Array.isArray(res?.zapRules) ? res.zapRules : []);
      applyStoredZapRules(rules);
    });
  }

  loadAndApplyCosmeticAndProfile();

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.edgier_site_profiles) {
        currentSiteLevel = resolveSiteLevel(window.location.hostname, changes.edgier_site_profiles.newValue);
        applyBundledCosmetics();
        applyStoredZapRules(latestZapRules);
      }
      if (changes.edgier_zap_rules || changes.zapRules) {
        const rules = changes.edgier_zap_rules?.newValue || changes.zapRules?.newValue || [];
        applyStoredZapRules(rules);
      }
    });
  }

  // --- Smart Cookie Hybrid (Top Frame Only) ---
  if (window !== window.top) return;

  const CMP_CONTAINER_SELECTOR = '[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i]';
  const KNOWN_REJECT_SELECTORS = [
    '#onetrust-reject-all-handler',
    '#CybotCookiebotDialogBodyButtonDecline',
    '#CybotCookiebotDialogBodyLevelButtonLevelOptinDeclineAll',
    '.qc-cmp2-summary-buttons button[mode="secondary"]',
    '.qc-cmp2-buttons-desktop button[mode="secondary"]',
    '#didomi-notice-disagree-button',
    '.onetrust-close-btn-handler'
  ];

  const REJECT_TEXT_RE = /^(reject all|decline all|deny all|reject|decline|refuse|disagree|essential only|only necessary|necessary only|use necessary cookies|continue without accepting|opt out)$/i;
  const ACCEPT_TEXT_RE = /^(accept all|accept cookies|accept|i agree|i consent|consent|agree|allow all|allow|got it|ok|okay|dismiss|close|understand|continue)$/i;

  let cookieHandled = false;

  function isElementVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.offsetWidth <= 0 && el.offsetHeight <= 0) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    }
    const cs = window.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
  }

  function isLikelyCmpBanner(el, allowDialogWithoutToken = false) {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'HTML' || tag === 'BODY' || tag === 'MAIN') return false;
    const idLower = String(el.id || '').toLowerCase();
    if (idLower === 'root' || idLower === 'app' || idLower === 'react-root' || idLower === '__next') {
      return false;
    }
    if (el.querySelector && el.querySelector('main, article')) return false;

    const cls = typeof el.className === 'string' ? el.className : '';
    const hasToken = hasCmpClassOrId(el.id, cls);
    const isDialog = el.getAttribute?.('role') === 'dialog' || el.getAttribute?.('aria-modal') === 'true';
    if (!hasToken && !(allowDialogWithoutToken && isDialog)) return false;

    const interactiveCount = el.querySelectorAll
      ? el.querySelectorAll('button, a, [role="button"], input').length
      : 0;
    if (interactiveCount > 40) return false;

    const cs = window.getComputedStyle(el);
    const isOverlayPos = cs.position === 'fixed' || cs.position === 'sticky' || cs.position === 'absolute';
    if (!isOverlayPos && !isDialog) {
      const rect = el.getBoundingClientRect();
      if (rect.height > Math.max(520, (window.innerHeight || 900) * 0.72)) {
        return false;
      }
    }
    return true;
  }

  function findVisibleRejectButton(root = document) {
    for (const sel of KNOWN_REJECT_SELECTORS) {
      const btn = root.querySelector(sel);
      if (btn && isElementVisible(btn)) return btn;
    }
    const containers = root === document
      ? Array.from(document.querySelectorAll(`${CMP_CONTAINER_SELECTOR}, [role="dialog"], [aria-modal="true"]`))
      : [root];
    for (const box of containers) {
      if (!isElementVisible(box) || !isLikelyCmpBanner(box, true)) continue;
      const clickables = box.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]');
      for (const el of clickables) {
        if (!isElementVisible(el)) continue;
        const label = (el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || '').trim();
        if (REJECT_TEXT_RE.test(label)) {
          return el;
        }
      }
    }
    return null;
  }

  function findStubbornBanner() {
    const candidates = document.querySelectorAll(CMP_CONTAINER_SELECTOR);
    for (const el of candidates) {
      if (!isElementVisible(el) || !isLikelyCmpBanner(el, false)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 32) continue;
      // Ensure it is an overlay/banner (contains interactive buttons or consent text)
      const hasButtons = el.querySelector('button, a, [role="button"], input[type="button"]');
      if (hasButtons) return el;
    }
    return null;
  }

  function findAcceptButtonIn(container) {
    const knownAccept = container.querySelector(
      '#onetrust-accept-btn-handler, #CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll, #didomi-notice-agree-button, .qc-cmp2-summary-buttons button[mode="primary"]'
    );
    if (knownAccept && isElementVisible(knownAccept)) return knownAccept;

    const clickables = container.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]');
    for (const el of clickables) {
      if (!isElementVisible(el)) continue;
      const label = (el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || '').trim();
      if (ACCEPT_TEXT_RE.test(label)) return el;
    }
    for (const el of clickables) {
      if (!isElementVisible(el)) continue;
      const hint = `${el.id || ''} ${el.className || ''}`;
      if (/(accept|agree|allow|dismiss|close)/i.test(hint)) return el;
    }
    return null;
  }

  function runTier1Reject() {
    if (cookieHandled || currentSiteLevel !== 'aggressive') return true;
    const rejectBtn = findVisibleRejectButton(document);
    if (rejectBtn) {
      cookieHandled = true;
      rejectBtn.click();
      return true;
    }
    return false;
  }

  function runTier2StubbornFallback() {
    if (cookieHandled || currentSiteLevel !== 'aggressive') return;
    if (runTier1Reject()) return;

    const banner = findStubbornBanner();
    if (!banner) return;

    // Confirm there is genuinely no visible reject button inside the stubborn banner
    if (findVisibleRejectButton(banner)) {
      runTier1Reject();
      return;
    }

    cookieHandled = true;
    const acceptBtn = findAcceptButtonIn(banner);
    if (acceptBtn) {
      acceptBtn.click();
    }

    // Hide any lingering cookie overlay / backdrop
    setTimeout(() => {
      if (isElementVisible(banner)) {
        banner.style.setProperty('display', 'none', 'important');
      }
      const backdrops = document.querySelectorAll('[class*="cookie-backdrop" i], [class*="consent-backdrop" i], .onetrust-pc-dark-filter');
      for (const bd of backdrops) {
        if (isElementVisible(bd)) {
          bd.style.setProperty('display', 'none', 'important');
        }
      }
    }, 60);

    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage({
        type: 'EDGIER_DROP_TRACKER_COOKIES',
        url: window.location.href,
        domain: window.location.hostname
      }).catch(() => {});
    }
  }

  const AUTH_CONSENT_SKIP_HOSTS = new Set([
    'accounts.google.com',
    'accounts.youtube.com',
    'consent.google.com',
    'consent.youtube.com'
  ]);

  // Collapse empty blocked ad-slot wrappers (e.g. min-height:250px shells left behind after Rust Shield blocks ad network calls)
  const EMPTY_AD_TOKEN_RE = /(^|[-_\s])(ad|ads|advert|advertisement|adunit|adslot|dfp|gpt|zad|leaderboard|billboard|skyscraper|topad|bannerad|sponsored)([-_\s]|$)/i;
  const AD_SLOT_QUERY = [
    '[id^="div-gpt-ad"]',
    'ins.adsbygoogle',
    '[data-ad-slot]',
    '[data-testid="ad-unit"]',
    '[data-testid="ad-slot"]',
    '.ad-slot',
    '.ad-banner',
    '.ad-unit',
    '.ad-wrapper',
    '.ad-container',
    '.leaderboard-ad',
    'iframe[src*="doubleclick.net"]',
    'iframe[src*="googlesyndication.com"]',
    'iframe[src*="amazon-adsystem.com"]',
    'iframe[title*="Advertisement" i]'
  ].join(', ');

  function restoreCollapsedAdSlots() {
    const collapsed = document.querySelectorAll('[data-edgier-collapsed="1"]');
    for (const el of collapsed) {
      el.removeAttribute('data-edgier-collapsed');
      for (const prop of ['display', 'height', 'min-height', 'margin', 'padding']) {
        el.style.removeProperty(prop);
      }
    }
  }

  const AD_CANDIDATE_QUERY = [
    '[class*="ad-" i]',
    '[class*="-ad" i]',
    '[class*="advert" i]',
    '[class*="sponsor" i]',
    '[class*="dfp" i]',
    '[class*="gpt" i]',
    '[class*="taboola" i]',
    '[class*="outbrain" i]',
    '[id*="ad-" i]',
    '[id*="advert" i]',
    '[id*="gpt-ad" i]',
    '[id*="taboola" i]',
    '[aria-label*="advert" i]',
    '[data-testid*="ad-" i]'
  ].join(', ');

  function hasNonAdVisibleContent(ancestor) {
    const media = ancestor.querySelectorAll('img, video, canvas, picture, form, input, button, h1, h2, h3, h4');
    for (const m of media) {
      if (m.closest('[data-edgier-collapsed="1"]') || m.matches(AD_SLOT_QUERY)) continue;
      if (/^H[1-4]$/.test(m.tagName) || /^(FORM|INPUT|BUTTON)$/.test(m.tagName)) return true;
      const cs = window.getComputedStyle(m);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const mr = m.getBoundingClientRect();
      if (mr.width > 4 || mr.height > 4) return true;
    }
    const links = ancestor.querySelectorAll('a[href]');
    for (const a of links) {
      if (a.matches(AD_SLOT_QUERY) || a.closest(AD_SLOT_QUERY)) continue;
      if ((a.textContent || '').trim().length > 0) return true;
    }
    const paragraphs = ancestor.querySelectorAll('p');
    for (const p of paragraphs) {
      if ((p.textContent || '').trim().length > 28) return true;
    }
    return false;
  }

  const COLLAPSE_STYLE_ID = 'edgier-collapse-style';

  function ensureCollapseStyle() {
    if (document.getElementById(COLLAPSE_STYLE_ID) || !document.documentElement) return;
    const s = document.createElement('style');
    s.id = COLLAPSE_STYLE_ID;
    s.textContent = '[data-edgier-collapsed="1"] { display: none !important; height: 0 !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; }';
    (document.head || document.documentElement).appendChild(s);
  }

  function collapseElementBox(el) {
    if (!el || el.dataset?.edgierCollapsed === '1') return;
    ensureCollapseStyle();
    // Use data attribute + stylesheet rule instead of inline style="" mutations so dark-exclude.js
    // never fires a style MutationObserver rebuild during page/video rendering.
    el.dataset.edgierCollapsed = '1';
  }

  function isVideoPlaybackActive() {
    const st = document.documentElement?.dataset?.edgierVideoState;
    if (st === 'playing' || st === 'fullscreen') return true;
    const vids = document.getElementsByTagName('video');
    for (let i = 0; i < vids.length; i++) {
      const v = vids[i];
      if (v && !v.paused && !v.ended && v.readyState >= 2) return true;
    }
    return false;
  }

  function collapseEmptyAdSlots() {
    if (currentSiteLevel === 'native' || isRealtimeAppHost(window.location.hostname) || !document.body) return;
    if (isVideoPlaybackActive()) return;

    // 1. Walk up to 3 ancestor wrappers around explicit ad slots & ad iframes
    const adNodes = document.querySelectorAll(AD_SLOT_QUERY);
    for (const node of adNodes) {
      let cur = node.parentElement;
      for (let depth = 0; depth < 3 && cur; depth++) {
        const tag = cur.tagName.toUpperCase();
        if (['BODY', 'HTML', 'MAIN', 'ARTICLE', 'HEADER', 'NAV', 'FOOTER'].includes(tag)) break;
        if (!['DIV', 'ASIDE', 'SECTION'].includes(tag)) break;
        if (cur.querySelector('main, article, nav, header, footer')) break;
        if (!isOnlyAdLabelText(cur.textContent || '')) break;
        if (hasNonAdVisibleContent(cur)) break;
        collapseElementBox(cur);
        cur = cur.parentElement;
      }
    }

    // 2. Targeted ad-token wrapper check (never scans all 5,000+ divs on the page)
    const nodes = document.querySelectorAll(AD_CANDIDATE_QUERY);
    const limit = Math.min(nodes.length, 80);
    for (let i = 0; i < limit; i++) {
      const el = nodes[i];
      if (!el || el.dataset?.edgierCollapsed === '1') continue;
      const tag = el.tagName.toUpperCase();
      if (tag !== 'DIV' && tag !== 'SECTION' && tag !== 'ASIDE') continue;
      const cls = typeof el.className === 'string' ? el.className : '';
      const id = el.id || '';
      const hint = `${id} ${cls} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-testid') || ''}`;
      if (!EMPTY_AD_TOKEN_RE.test(hint)) continue;
      if (el.querySelector('main, article, nav, header, footer, h1, h2, p')) continue;
      if (!isOnlyAdLabelText(el.textContent || '')) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 60 || r.height > 620 || r.width < 120) continue;
      if (hasNonAdVisibleContent(el)) continue;
      collapseElementBox(el);
    }
  }

  let collapseObsTimer = null;
  let collapseObserver = null;

  function scheduleIdleCollapse() {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => collapseEmptyAdSlots(), { timeout: 500 });
    } else {
      setTimeout(collapseEmptyAdSlots, 60);
    }
  }

  function ensureCollapseObserver() {
    if (collapseObserver || !document.body || isRealtimeAppHost(window.location.hostname)) return;
    collapseObserver = new MutationObserver((mutations) => {
      if (currentSiteLevel === 'native' || isRealtimeAppHost(window.location.hostname) || isVideoPlaybackActive()) return;
      let addedElem = false;
      for (let i = 0; i < mutations.length; i++) {
        if (mutations[i].addedNodes && mutations[i].addedNodes.length > 0) {
          addedElem = true;
          break;
        }
      }
      if (!addedElem) return;
      if (collapseObsTimer) clearTimeout(collapseObsTimer);
      collapseObsTimer = setTimeout(scheduleIdleCollapse, 800);
    });
    collapseObserver.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => {
      if (collapseObserver) {
        collapseObserver.disconnect();
        collapseObserver = null;
      }
    }, 10000);
  }

  function scheduleCookieHybrid() {
    const host = String(window.location.hostname || '').toLowerCase();
    if (/^(player\.vimeo\.com|player\.twitch\.tv|iframe\.mediadelivery\.net|iframe\.videodelivery\.net|iframe\.cloudflarestream\.com|fast\.wistia\.net)$/i.test(host)) {
      return;
    }
    if (!isRealtimeAppHost(host)) {
      scheduleIdleCollapse();
      ensureCollapseObserver();
      window.addEventListener('load', () => scheduleIdleCollapse(), { once: true });
    }
    if (AUTH_CONSENT_SKIP_HOSTS.has(host)) return;
    if (!isVideoPlaybackActive()) runTier1Reject();
    setTimeout(() => { if (!isVideoPlaybackActive()) runTier1Reject(); }, 500);
    setTimeout(() => { if (!isVideoPlaybackActive()) runTier2StubbornFallback(); }, 1200);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleCookieHybrid, { once: true });
  } else {
    scheduleCookieHybrid();
  }
})();

import {
  NATIVE_HOST_NAME,
  apiFetch,
  bootstrapFromNativeHost,
  getBridgeState
} from '../shared/bridge.js';
import {
  verifyPin,
  setPin,
  hasPinConfigured,
  hasOfflinePinConfigured,
  disablePinWithVerification
} from '../shared/pin-crypto.js';
import {
  normalizeSiteKey,
  resolveSiteLevel,
  SITE_LEVELS
} from '../shared/site-profile.js';
import {
  DARK_MODE_PREF_KEY,
  DARK_REMEMBER_PER_SITE_KEY,
  DARK_SITE_OVERRIDES_KEY,
  DARK_SESSION_OVERRIDES_KEY,
  normalizeDarkModePref,
  resolveEffectiveDarkState
} from '../shared/dark-mode-prefs.js';

// Charge two bytes per UTF-16 code unit for both keys and bodies. The
// separate entry limit bounds Map overhead for tiny stylesheets.
export function createCssFetcher(fetchImpl = fetch) {
  const cache = new Map();
  const maxBytes = 8 * 1024 * 1024;
  let bytes = 0;

  return async function fetchCssText(url) {
    const cached = cache.get(url);
    if (cached !== undefined) {
      cache.delete(url);
      cache.set(url, cached);
      return { ok: true, cssText: cached };
    }
    const resp = await fetchImpl(url, { credentials: 'omit' });
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` };
    const text = await resp.text();
    if (text.length > 2 * 1024 * 1024) {
      return { ok: false, error: 'Stylesheet exceeds 2 MiB cap' };
    }

    const cost = 2 * (url.length + text.length);
    if (cost <= maxBytes) {
      // A concurrent miss for this URL may have completed during either await.
      if (cache.has(url)) {
        bytes -= 2 * (url.length + cache.get(url).length);
        cache.delete(url);
      }
      while (cache.size >= 200 || bytes + cost > maxBytes) {
        const oldest = cache.keys().next().value;
        bytes -= 2 * (oldest.length + cache.get(oldest).length);
        cache.delete(oldest);
      }
      cache.set(url, text);
      bytes += cost;
    }
    return { ok: true, cssText: text };
  };
}

const fetchCssText = createCssFetcher();

export const DEFAULT_GOOGLE_SERVICES = [
  'mail.google.com',
  'drive.google.com',
  'docs.google.com',
  'calendar.google.com',
  'www.youtube.com'
];

/** Empty until the user sets Startup Pinned Apps in Settings. */
export const DEFAULT_STARTUP_PINNED_URLS = [];

function normStartupHost(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function computeMissingStartupPinnedUrls(existingTabs, startupUrls) {
  const existingUrls = new Set();
  const existingHosts = new Set();
  for (const tab of Array.isArray(existingTabs) ? existingTabs : []) {
    const rawUrl = String(tab?.url || tab?.pendingUrl || '').trim();
    if (!rawUrl) continue;
    existingUrls.add(rawUrl);
    const h = normStartupHost(rawUrl);
    if (h) existingHosts.add(h);
  }
  const missing = [];
  for (const url of Array.isArray(startupUrls) ? startupUrls : []) {
    const clean = String(url || '').trim();
    if (!clean) continue;
    if (existingUrls.has(clean)) continue;
    const h = normStartupHost(clean);
    if (!h || existingHosts.has(h)) continue;
    missing.push(clean);
    existingHosts.add(h);
  }
  return missing;
}

export function shouldAutoPersistPinnedSet(remainingNormalTabs, pinnedUrls) {
  if (!Array.isArray(pinnedUrls) || pinnedUrls.length === 0) return false;
  return Array.isArray(remainingNormalTabs) && remainingNormalTabs.length > 0;
}

/**
 * Pure predicate deciding whether a pinned tab should be eagerly loaded/woken
 * in the background so it is ready immediately without reloading on click.
 */
/**
 * Pure predicate deciding whether a pinned tab should be eagerly loaded/woken
 * in the background so it is ready immediately without reloading on click.
 */
export function shouldEagerLoadPinnedTab(tab) {
  if (!tab || typeof tab.id !== 'number') return false;
  if (tab.pinned !== true || tab.incognito === true) return false;
  if (tab.active === true) return false;
  const rawUrl = String(tab.pendingUrl || tab.url || '').trim();
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  return tab.discarded === true || tab.status === 'unloaded';
}

/**
 * Pure selector returning unloaded/discarded background http(s) pinned tabs
 * sorted by tab index for deterministic Phase 2 background preloading.
 */
export function selectPinnedTabsForPreload(tabs, alreadyPreloadedIds = null) {
  const skip = alreadyPreloadedIds instanceof Set ? alreadyPreloadedIds : null;
  return (Array.isArray(tabs) ? tabs : [])
    .filter((t) => shouldEagerLoadPinnedTab(t) && (!skip || !skip.has(t.id)))
    .sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
}

/**
 * Returns true when Edgia was explicitly cold-launched via the taskbar "Blank Window" action
 * (single clean newtab with ?blank=1), so startup pinned-tab restore & preload are skipped.
 */
export function isBlankWindowLaunch(tabs) {
  const normal = (Array.isArray(tabs) ? tabs : []).filter((t) => t && !t.incognito);
  if (normal.length !== 1) return false;
  const raw = String(normal[0].pendingUrl || normal[0].url || '').trim().toLowerCase();
  return raw.includes('/newtab/newtab.html') && raw.includes('blank=1');
}

const BUILTIN_GOOGLE_HOSTS = new Set([
  ...DEFAULT_GOOGLE_SERVICES,
  'youtube.com',
  'www.google.com',
  'google.com',
  'meet.google.com',
  'chat.google.com',
  'contacts.google.com',
  'photos.google.com',
  'keep.google.com',
  'gemini.google.com',
  'colab.research.google.com',
  'script.google.com',
  'console.cloud.google.com',
  'sheets.google.com',
  'slides.google.com',
  'forms.google.com'
]);

const SKIP_GOOGLE_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'consent.google.com',
  'consent.youtube.com',
  'myaccount.google.com',
  'ogs.google.com'
]);

const LOOP_GUARD_PATH_RE = /\/(AccountChooser|o\/oauth2|ServiceLogin|Logout|signin|channel_switcher|SetSID|CheckConnection|RotateCookiesPage)(\/|$|\?)/i;
const INDEXED_USER_PATH_RE = /\/u\/\d+(\/|$)/;

export const TRACKER_COOKIE_RE = /^(OptanonConsent|CookieConsent|euconsent|_ga|_gid|_fbp|__utm|_clck|_clsk)/i;
export const AUTH_COOKIE_RE = /^(session_auth|SID|HSID|SSID|APISID|SAPISID|__Secure-.*SID|__Host-.*SID|sessionid|connect\.sid|JSESSIONID|PHPSESSID|auth_token|token|csrf|xsrf)/i;

function resolveCustomHostEmail(customHosts, hostNoPort, hostWithPort, defaultEmail) {
  if (!customHosts) return { matched: false, email: '' };
  const candidates = [hostWithPort, hostNoPort];
  if (Array.isArray(customHosts)) {
    for (const item of customHosts) {
      if (!item || typeof item !== 'object') continue;
      const h = String(item.host || '').trim().toLowerCase();
      if (!h || !candidates.includes(h)) continue;
      if (item.enabled === false) return { matched: true, email: '' };
      const em = String(item.email || '').trim();
      return { matched: true, email: em || defaultEmail };
    }
    return { matched: false, email: '' };
  }
  if (typeof customHosts === 'object') {
    for (const cand of candidates) {
      if (!(cand in customHosts)) continue;
      const val = customHosts[cand];
      if (val === false || val === null) return { matched: true, email: '' };
      if (typeof val === 'string') {
        return { matched: true, email: val.trim() || defaultEmail };
      }
      if (typeof val === 'object') {
        if (val.enabled === false) return { matched: true, email: '' };
        const em = String(val.email || '').trim();
        return { matched: true, email: em || defaultEmail };
      }
    }
  }
  return { matched: false, email: '' };
}

/**
 * Pure URL rewriter for Google Preferred Default Account Pinner.
 * Returns the rewritten URL string or null when no redirect should occur.
 */
export function computeGoogleAuthUserRedirect(urlStr, config) {
  if (!urlStr || typeof urlStr !== 'string') return null;
  if (!config || config.enabled === false) return null;

  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const hostWithPort = parsed.host.toLowerCase();

  // Unconditional loop-guards
  if (SKIP_GOOGLE_HOSTS.has(host)) return null;
  if (LOOP_GUARD_PATH_RE.test(parsed.pathname)) return null;
  if (parsed.searchParams.has('authuser')) return null;
  if (INDEXED_USER_PATH_RE.test(parsed.pathname)) return null;

  const defaultEmail = String(config.defaultEmail || config.globalEmail || '').trim();
  let targetEmail = '';

  const customMatch = resolveCustomHostEmail(config.customHosts, host, hostWithPort, defaultEmail);
  if (customMatch.matched) {
    targetEmail = customMatch.email;
  } else if (config.services && typeof config.services === 'object' && host in config.services) {
    const svcVal = String(config.services[host] || '').trim();
    targetEmail = svcVal || defaultEmail;
  } else if (BUILTIN_GOOGLE_HOSTS.has(host) || host.endsWith('.google.com')) {
    targetEmail = defaultEmail;
  } else {
    return null;
  }

  if (!targetEmail) return null;

  parsed.searchParams.set('authuser', targetEmail);
  const nextUrl = parsed.toString();
  return nextUrl === urlStr ? null : nextUrl;
}

/**
 * Pure helper determining whether a cookie is safe to remove as a consent/tracker cookie.
 * Never removes httpOnly cookies or auth/session cookies.
 */
export function isTrackerCookie(cookie) {
  if (!cookie || typeof cookie.name !== 'string') return false;
  if (cookie.httpOnly) return false;
  if (AUTH_COOKIE_RE.test(cookie.name)) return false;
  return TRACKER_COOKIE_RE.test(cookie.name);
}

const MEET_CODE_PATH_RE = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[^/?#]+|_meet\/[^/?#]+)/i;

/**
 * Returns true only for active Google Meet call URLs (not the idle landing page).
 */
export function isGoogleMeetCallUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.hostname.toLowerCase() !== 'meet.google.com') return false;
    return MEET_CODE_PATH_RE.test(u.pathname);
  } catch {
    return false;
  }
}

const NAV_GUARD_TRUSTED_APP_DOMAINS = [
  'google.com', 'youtube.com', 'chatgpt.com', 'openai.com', 'x.com',
  'twitter.com', 'github.com', 'microsoft.com',
  'microsoftonline.com', 'live.com', 'office.com', 'apple.com',
  'icloud.com', 'zoom.us', 'notion.so', 'figma.com', 'slack.com',
  'discord.com', 'linear.app', 'loom.com', 'stripe.com',
  'calendly.com', 'cal.com', 'claude.ai', 'anthropic.com',
  't.co', 'youtu.be', 'lnkd.in', 'g.co', 'goo.gl', 'aka.ms',
  'redd.it', 'out.reddit.com', 'bit.ly', 'tinyurl.com', 'amzn.to',
  'l.instagram.com', 'l.facebook.com', 'lm.facebook.com', 'l.threads.net'
];

function navHostInList(host, list) {
  const clean = String(host || '').trim().toLowerCase();
  if (!clean || !Array.isArray(list)) return false;
  return list.some((entry) => {
    const d = String(entry || '').trim().toLowerCase();
    return d && (clean === d || clean.endsWith(`.${d}`));
  });
}

/**
 * Pure predicate deciding whether pulling a tab into a newly created window should
 * show the state-separate account prompt.
 */
export function shouldPromptWindowIsolation({
  detachedAt = 0,
  windowCreatedAt = 0,
  now = Date.now(),
  oldWindowId = null,
  newWindowId = null,
  windowTabCount = 0,
  url = '',
  incognito = false,
  promptEnabled = true
}) {
  if (promptEnabled === false || incognito) return false;
  if (typeof newWindowId !== 'number' || typeof oldWindowId !== 'number') return false;
  if (newWindowId === oldWindowId) return false;
  if (windowTabCount !== 1) return false;
  if (!detachedAt || !windowCreatedAt) return false;
  if (now - detachedAt > 3000 || now - windowCreatedAt > 3000) return false;

  const rawUrl = String(url || '').trim();
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') return true;
    if (u.protocol === 'chrome-extension:' && u.pathname.endsWith('/newtab/newtab.html')) {
      return true;
    }
    if (u.protocol === 'edge:' && u.hostname === 'newtab') return true;
  } catch {
    return false;
  }
  return false;
}

/**
 * Pure background decision for newly opened tabs inside InPrivate windows.
 * Never touches internal browser tabs (`edge://`, `chrome://`, extensions, `about:newtab`).
 */
export function evaluateBackgroundInPrivateTab({
  enabled = true,
  isPrivate = false,
  sourceUrl = '',
  targetUrl = '',
  allowlist = [],
  denylist = [],
  hasPermit = false
} = {}) {
  if (enabled === false || !isPrivate) return 'allow';

  const rawTarget = String(targetUrl || '').trim();
  const targetLower = rawTarget.toLowerCase();
  if (
    targetLower.startsWith('edge://') ||
    targetLower.startsWith('chrome://') ||
    targetLower.startsWith('chrome-extension://') ||
    targetLower === 'about:newtab'
  ) {
    return 'allow';
  }

  let src;
  try {
    src = new URL(String(sourceUrl || ''));
  } catch {
    src = null;
  }
  const isHttpSource = Boolean(src && (src.protocol === 'http:' || src.protocol === 'https:'));
  const srcHost = isHttpSource ? src.hostname.toLowerCase() : '';

  if (rawTarget === '' || targetLower === 'about:blank' || targetLower.startsWith('javascript:')) {
    if (!isHttpSource) return 'allow';
    if (navHostInList(srcHost, denylist)) return 'block_silent';
    if (hasPermit || navHostInList(srcHost, allowlist) || navHostInList(srcHost, NAV_GUARD_TRUSTED_APP_DOMAINS)) {
      return 'allow';
    }
    return 'block_blank_watch';
  }

  if (targetLower.startsWith('chrome-error://')) {
    if (!isHttpSource) return 'allow';
    if (hasPermit || navHostInList(srcHost, allowlist) || navHostInList(srcHost, NAV_GUARD_TRUSTED_APP_DOMAINS)) {
      return 'allow';
    }
    return 'block_silent';
  }

  let tgt;
  try {
    tgt = new URL(rawTarget, isHttpSource ? src.href : undefined);
  } catch {
    return 'allow';
  }
  if (tgt.protocol !== 'http:' && tgt.protocol !== 'https:') {
    return 'allow';
  }

  const tgtHost = tgt.hostname.toLowerCase();
  if ((srcHost && navHostInList(srcHost, denylist)) || navHostInList(tgtHost, denylist)) {
    return 'block_silent';
  }

  if (!isHttpSource) return 'allow';

  if (hasPermit) return 'allow';
  if (src.origin === tgt.origin) return 'allow';
  if (
    navHostInList(srcHost, allowlist) ||
    navHostInList(tgtHost, allowlist) ||
    navHostInList(srcHost, NAV_GUARD_TRUSTED_APP_DOMAINS) ||
    navHostInList(tgtHost, NAV_GUARD_TRUSTED_APP_DOMAINS)
  ) {
    return 'allow';
  }

  return 'block_and_prompt';
}

// --- Service Worker Runtime State & Listeners ---

const markedPrivateWindows = new Set();
const lockedWindows = new Set();
const recentNavRedirects = new Map();
const authorizedNewTabPermits = new Map();
const allowedNewTabIds = new Map();
const inPrivateBlankOpenerTabs = new Map();

function extractTargetHost(targetUrl) {
  try {
    const u = new URL(String(targetUrl || ''));
    return u.hostname ? u.hostname.toLowerCase() : '*';
  } catch {
    return '*';
  }
}

function recordNavPermit(sourceTabId, targetHost, ttlMs = 3500) {
  if (typeof sourceTabId !== 'number' || sourceTabId < 0) return;
  const now = Date.now();
  const clampedTtl = Math.min(15000, Math.max(1000, Number(ttlMs) || 3500));
  const list = (authorizedNewTabPermits.get(sourceTabId) || []).filter((p) => p.expiresAt > now);
  list.push({ host: String(targetHost || '*').trim().toLowerCase() || '*', expiresAt: now + clampedTtl });
  if (list.length > 10) list.splice(0, list.length - 10);
  authorizedNewTabPermits.set(sourceTabId, list);
}

function consumeOrMatchNavPermit(sourceTabId, targetTabId, targetUrl) {
  const now = Date.now();
  if (typeof targetTabId === 'number') {
    const existingUntil = allowedNewTabIds.get(targetTabId);
    if (existingUntil && existingUntil > now) {
      return true;
    }
    if (existingUntil) allowedNewTabIds.delete(targetTabId);
  }
  if (typeof sourceTabId !== 'number' || sourceTabId < 0) return false;
  const list = (authorizedNewTabPermits.get(sourceTabId) || []).filter((p) => p.expiresAt > now);
  if (list.length === 0) {
    authorizedNewTabPermits.delete(sourceTabId);
    return false;
  }
  const raw = String(targetUrl || '').trim().toLowerCase();
  const tgtHost = extractTargetHost(raw);
  const idx = list.findIndex((p) => p.host === '*' || raw === '' || raw === 'about:blank' || p.host === tgtHost);
  if (idx < 0) {
    authorizedNewTabPermits.set(sourceTabId, list);
    return false;
  }
  list.splice(idx, 1);
  if (list.length > 0) {
    authorizedNewTabPermits.set(sourceTabId, list);
  } else {
    authorizedNewTabPermits.delete(sourceTabId);
  }
  if (typeof targetTabId === 'number') {
    allowedNewTabIds.set(targetTabId, now + 5000);
  }
  return true;
}

function clearBlankWatcher(tabId) {
  const entry = inPrivateBlankOpenerTabs.get(tabId);
  if (entry) {
    clearTimeout(entry.timerId);
    inPrivateBlankOpenerTabs.delete(tabId);
  }
}

async function classifyNavTargetWithShield(sourceUrl, targetUrl) {
  try {
    const res = await apiFetch('/v1/nav/classify', {
      method: 'POST',
      body: { source_url: sourceUrl || '', target_url: targetUrl || '' },
      timeoutMs: 350
    });
    if (res?.ok && res.data) {
      return res.data;
    }
  } catch {}
  return { ok: false, verdict: 'allow', threat: false };
}

async function notifyBlockedTabToast(openerTabId, { targetUrl, reasonLabel, reasonCode, isSuspicious = true }) {
  if (typeof openerTabId !== 'number' || openerTabId < 0) return;
  await chrome.tabs.update(openerTabId, { active: true }).catch(() => {});
  await chrome.tabs.sendMessage(
    openerTabId,
    {
      type: 'EDGIER_NAV_GUARD_SHOW_BLOCKED_TOAST',
      targetUrl,
      reasonLabel: reasonLabel || 'Blocked popup redirect',
      reasonCode: reasonCode || 'background_guard',
      isSuspicious: Boolean(isSuspicious)
    },
    { frameId: 0 }
  ).catch(() => {});
}

async function handleInPrivateNewTabDecision({ targetTabId, openerTabId, sourceUrl, targetUrl }) {
  const profiles = await getSiteProfiles();
  const srcHost = normStartupHost(sourceUrl);
  const srcLevel = resolveSiteLevel(srcHost, profiles);
  if (srcLevel === 'normal' || srcLevel === 'native') {
    clearBlankWatcher(targetTabId);
    return;
  }
  const cfg = await getNavGuardConfig();
  const hasPermit = consumeOrMatchNavPermit(openerTabId, targetTabId, targetUrl);
  const tgtHost = extractTargetHost(targetUrl);
  const explicitlyAllowed =
    (srcHost && navHostInList(srcHost, cfg.allowlist)) ||
    (tgtHost && tgtHost !== '*' && navHostInList(tgtHost, cfg.allowlist));

  // Always check Shield reputation for non-allowlisted cross-origin targets
  if (cfg.enabled && !explicitlyAllowed && /^https?:/i.test(String(targetUrl || ''))) {
    const shieldClass = await classifyNavTargetWithShield(sourceUrl, targetUrl);
    if (shieldClass.verdict === 'block' && shieldClass.threat) {
      clearBlankWatcher(targetTabId);
      await chrome.tabs.remove(targetTabId).catch(() => {});
      await notifyBlockedTabToast(openerTabId, {
        targetUrl,
        reasonLabel: shieldClass.reason_label || 'Suspected ad / scam redirect',
        reasonCode: shieldClass.reason_code || 'ad_scam_domain',
        isSuspicious: true
      });
      return;
    }
  }

  const verdict = evaluateBackgroundInPrivateTab({
    enabled: cfg.enabled,
    isPrivate: true,
    sourceUrl,
    targetUrl,
    allowlist: cfg.allowlist,
    denylist: cfg.denylist,
    hasPermit
  });
  if (verdict === 'allow') {
    clearBlankWatcher(targetTabId);
    return;
  }
  if (verdict === 'block_silent') {
    clearBlankWatcher(targetTabId);
    await chrome.tabs.remove(targetTabId).catch(() => {});
    return;
  }
  if (verdict === 'block_and_prompt') {
    clearBlankWatcher(targetTabId);
    await chrome.tabs.remove(targetTabId).catch(() => {});
    await notifyBlockedTabToast(openerTabId, {
      targetUrl,
      reasonLabel: 'Unverified InPrivate new tab',
      reasonCode: 'inprivate_unverified_tab',
      isSuspicious: true
    });
    return;
  }
  if (verdict === 'block_blank_watch') {
    if (inPrivateBlankOpenerTabs.has(targetTabId)) return;
    const timerId = setTimeout(async () => {
      const stillTracked = inPrivateBlankOpenerTabs.get(targetTabId);
      if (!stillTracked) return;
      inPrivateBlankOpenerTabs.delete(targetTabId);
      const t = await chrome.tabs.get(targetTabId).catch(() => null);
      if (!t) return;
      const curUrl = String(t.pendingUrl || t.url || '').trim().toLowerCase();
      if (curUrl === '' || curUrl === 'about:blank') {
        await chrome.tabs.remove(targetTabId).catch(() => {});
      }
    }, 450);
    inPrivateBlankOpenerTabs.set(targetTabId, { openerTabId, sourceUrl, timerId });
  }
}

/**
 * Pure gate: Private Session Lock can NEVER activate unless locking is explicitly
 * enabled AND a PIN has actually been configured. Defaults to OFF (false).
 */
export function shouldPrivateLockEngage({ enabled = false, pinConfigured = false } = {}) {
  return enabled === true && pinConfigured === true;
}

let googleConfigCache = null;
let hasRestoredForWindowSession = false;
let pinConfigCache = {
  enabled: false,
  idleSeconds: 120,
  lockOnMinimize: true
};

async function isPrivateLockActive() {
  if (pinConfigCache.enabled !== true) return false;
  const configured = await hasPinConfigured();
  return shouldPrivateLockEngage({ enabled: pinConfigCache.enabled, pinConfigured: configured });
}

async function unlockAllPrivateWindows() {
  lockedWindows.clear();
  await persistPrivateWindowSets();
  try {
    const windows = await chrome.windows.getAll({ populate: true });
    for (const win of windows) {
      if (!win.incognito && !markedPrivateWindows.has(win.id)) continue;
      for (const tab of win.tabs || []) {
        if (!tab.id) continue;
        chrome.tabs.sendMessage(tab.id, { type: 'EDGIER_UNLOCK_PRIVATE' }).catch(() => {});
      }
    }
  } catch {
    // Ignore transient tab/window errors
  }
}

async function loadRuntimeCaches() {
  try {
    const local = await chrome.storage.local.get([
      'edgier_google_config',
      'edgier_pin_config'
    ]);
    googleConfigCache = local.edgier_google_config || {
      enabled: true,
      defaultEmail: '',
      services: {},
      customHosts: {}
    };
    const rawPinCfg = local.edgier_pin_config || {};
    const offlineConfigured = await hasOfflinePinConfigured();
    pinConfigCache = {
      enabled: rawPinCfg.enabled === true && offlineConfigured,
      idleSeconds: Math.max(15, Number(rawPinCfg.idleSeconds) || 120),
      lockOnMinimize: rawPinCfg.lockOnMinimize !== false
    };
    const sess = await chrome.storage.session.get([
      'edgier_marked_private_windows',
      'edgier_locked_windows'
    ]);
    markedPrivateWindows.clear();
    for (const id of sess.edgier_marked_private_windows || []) {
      if (typeof id === 'number') markedPrivateWindows.add(id);
    }
    lockedWindows.clear();
    if (pinConfigCache.enabled) {
      for (const id of sess.edgier_locked_windows || []) {
        if (typeof id === 'number') lockedWindows.add(id);
      }
    } else if (Array.isArray(sess.edgier_locked_windows) && sess.edgier_locked_windows.length > 0) {
      await unlockAllPrivateWindows();
    }
    // Clear any stale local flag left over from a prior browser session (session storage resets on restart)
    if (chrome.storage?.local?.set) {
      chrome.storage.local.set({
        edgier_has_marked_private_windows: markedPrivateWindows.size > 0
      }).catch(() => {});
    }
    if (chrome.idle?.setDetectionInterval) {
      chrome.idle.setDetectionInterval(Math.max(15, pinConfigCache.idleSeconds));
    }
  } catch {
    // Ignore cache initialization errors in restricted test contexts
  }
}

async function persistPrivateWindowSets() {
  try {
    await chrome.storage.session.set({
      edgier_marked_private_windows: Array.from(markedPrivateWindows),
      edgier_locked_windows: Array.from(lockedWindows)
    });
    await chrome.storage.local.set({
      edgier_has_marked_private_windows: markedPrivateWindows.size > 0
    });
  } catch {
    // Ignore
  }
}

async function isWindowPrivate(winId) {
  if (typeof winId !== 'number' || winId < 0) return false;
  if (markedPrivateWindows.has(winId)) return true;
  try {
    const win = await chrome.windows.get(winId);
    return Boolean(win?.incognito);
  } catch {
    return false;
  }
}

async function lockPrivateWindow(winId) {
  if (!(await isPrivateLockActive())) return 0;
  if (typeof winId !== 'number' || winId < 0) return 0;
  let win;
  try {
    win = await chrome.windows.get(winId, { populate: true });
  } catch {
    return 0;
  }
  const winPrivate = Boolean(win?.incognito) || markedPrivateWindows.has(winId);
  if (!winPrivate) return 0;

  lockedWindows.add(winId);
  await persistPrivateWindowSets();

  let sent = 0;
  for (const tab of win.tabs || []) {
    if (!tab.id) continue;
    // Double-check per-tab incognito or marked window; normal windows NEVER receive EDGIER_LOCK_PRIVATE
    if (!tab.incognito && !markedPrivateWindows.has(tab.windowId)) continue;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'EDGIER_LOCK_PRIVATE' });
      sent += 1;
    } catch {
      // Tab may be chrome:// or edge:// or still loading
    }
  }
  return sent;
}

async function lockAllPrivateWindows() {
  if (!(await isPrivateLockActive())) return 0;
  let total = 0;
  try {
    const windows = await chrome.windows.getAll({ populate: false });
    for (const win of windows) {
      if (win.incognito || markedPrivateWindows.has(win.id)) {
        total += await lockPrivateWindow(win.id);
      }
    }
  } catch {
    // Ignore
  }
  return total;
}

async function dropTrackerCookies(url, domain) {
  if (!chrome.cookies) return { removed: 0 };
  const seen = new Map();
  try {
    if (url) {
      const byUrl = await chrome.cookies.getAll({ url });
      for (const c of byUrl) {
        seen.set(`${c.storeId}|${c.domain}|${c.path}|${c.name}`, c);
      }
    }
    if (domain) {
      const byDom = await chrome.cookies.getAll({ domain });
      for (const c of byDom) {
        seen.set(`${c.storeId}|${c.domain}|${c.path}|${c.name}`, c);
      }
    }
  } catch {
    return { removed: 0 };
  }

  let removed = 0;
  for (const cookie of seen.values()) {
    if (!isTrackerCookie(cookie)) continue;
    const host = cookie.domain.replace(/^\./, '');
    const proto = cookie.secure ? 'https:' : 'http:';
    const targetUrl = `${proto}//${host}${cookie.path || '/'}`;
    try {
      await chrome.cookies.remove({
        url: targetUrl,
        name: cookie.name,
        storeId: cookie.storeId
      });
      removed += 1;
    } catch {
      // Ignore individual cookie removal failures
    }
  }
  return { removed };
}

async function callLlmForSelector(llmCfg, payload) {
  const prompt = [
    'Return ONLY a single durable CSS selector (no markdown, no explanation) to hide the noisy webpage element described below.',
    'Avoid volatile CSS-in-JS classes (css-*, sc-*, _hex). Prefer stable id, semantic classes, or data-* attributes.',
    `Domain: ${payload.domain}`,
    `Fallback heuristic selector: ${payload.heuristicSelector}`,
    `Element HTML snippet:\n${payload.snippet}`
  ].join('\n');

  const provider = String(llmCfg.provider || 'none').toLowerCase();
  const apiKey = String(llmCfg.apiKey || '').trim();
  const model = String(llmCfg.model || '').trim();
  let endpoint = String(llmCfg.endpoint || '').trim();

  if (provider === 'none' || !endpoint) return null;

  try {
    if (provider === 'openai' || provider === 'ollama') {
      if (!endpoint.endsWith('/chat/completions') && !endpoint.endsWith('/api/chat')) {
        endpoint = endpoint.replace(/\/+$/, '') + '/v1/chat/completions';
      }
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: model || (provider === 'ollama' ? 'llama3.1' : 'gpt-4o-mini'),
          temperature: 0,
          messages: [{ role: 'user', content: prompt }]
        })
      });
      if (!resp.ok) return null;
      const data = await resp.json();
      const text = data?.choices?.[0]?.message?.content || data?.message?.content || '';
      return text.trim().replace(/^`+|`+$/g, '').split('\n')[0].trim() || null;
    }

    if (provider === 'anthropic') {
      if (!endpoint.endsWith('/messages')) {
        endpoint = endpoint.replace(/\/+$/, '') + '/v1/messages';
      }
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: model || 'claude-3-5-haiku-latest',
          max_tokens: 120,
          messages: [{ role: 'user', content: prompt }]
        })
      });
      if (!resp.ok) return null;
      const data = await resp.json();
      const text = data?.content?.[0]?.text || '';
      return text.trim().replace(/^`+|`+$/g, '').split('\n')[0].trim() || null;
    }

    if (provider === 'gemini') {
      const targetModel = model || 'gemini-2.0-flash';
      const url = endpoint.includes(':generateContent')
        ? `${endpoint}${endpoint.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}`
        : `${endpoint.replace(/\/+$/, '')}/v1beta/models/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }]
        })
      });
      if (!resp.ok) return null;
      const data = await resp.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      return text.trim().replace(/^`+|`+$/g, '').split('\n')[0].trim() || null;
    }
  } catch {
    return null;
  }
  return null;
}

async function handleZapSave(payload) {
  const local = await chrome.storage.local.get(['edgier_llm_config', 'edgier_zap_rules', 'zapRules']);
  const llmCfg = local.edgier_llm_config || { provider: 'none' };

  let selector = payload.heuristicSelector;
  let source = 'heuristic';

  if (llmCfg && llmCfg.provider && llmCfg.provider !== 'none') {
    const llmSelector = await callLlmForSelector(llmCfg, payload);
    if (llmSelector && llmSelector.length > 0 && llmSelector.length <= 240) {
      selector = llmSelector;
      source = 'llm';
    }
  }

  const now = new Date().toISOString();
  const rule = {
    id: crypto.randomUUID(),
    domain: String(payload.domain || '').toLowerCase(),
    selector,
    url_pattern: null,
    rule_type: 'css',
    source,
    enabled: true,
    created_at: now
  };

  const existing = Array.isArray(local.edgier_zap_rules)
    ? local.edgier_zap_rules
    : (Array.isArray(local.zapRules) ? local.zapRules : []);
  const deduped = existing.filter((r) => !(r.domain === rule.domain && r.selector === rule.selector));
  deduped.push(rule);
  await chrome.storage.local.set({
    edgier_zap_rules: deduped,
    zapRules: deduped
  });

  // Sync to Shield API cleanly (best-effort if online)
  const shieldRes = await apiFetch('/v1/rules/zap', {
    method: 'POST',
    body: rule
  });

  return { ok: true, rule, shieldSynced: Boolean(shieldRes.ok) };
}

let lastBadgeRefreshAt = 0;
let lastBadgeLabel = null;
let badgeBgInitialized = false;
const BADGE_MIN_INTERVAL_MS = 5000;

async function refreshActionBadge(force = false) {
  if (!chrome.action) return;
  const now = Date.now();
  if (!force && now - lastBadgeRefreshAt < BADGE_MIN_INTERVAL_MS) return;
  lastBadgeRefreshAt = now;
  try {
    const res = await apiFetch('/v1/stats', { timeoutMs: 1500 });
    if (!res.ok || !res.data) {
      if (lastBadgeLabel !== '') {
        lastBadgeLabel = '';
        await chrome.action.setBadgeText({ text: '' });
      }
      return;
    }
    const n = Number(res.data.blocked_total || 0);
    const label = n <= 0 ? '' : (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    if (!badgeBgInitialized) {
      badgeBgInitialized = true;
      await chrome.action.setBadgeBackgroundColor({ color: '#1e293b' });
    }
    if (label !== lastBadgeLabel) {
      lastBadgeLabel = label;
      await chrome.action.setBadgeText({ text: label });
    }
  } catch {
    // Ignore when shield offline
  }
}

let meetQosActive = false;
let meetManualForce = null; // null = auto, true/false = manual override
const activeVideoTabs = new Map(); // tabId -> 'playing' | 'fullscreen'
const audibleTabs = new Set(); // tabId of any currently audible tab (fallback for InPrivate/custom players)
let lastReportedVideoQosState = 'idle';

export function computeAggregateVideoQosState(videoTabStates, audibleTabIds) {
  let hasPlaying = Boolean(audibleTabIds && audibleTabIds.size > 0);
  if (videoTabStates) {
    for (const st of videoTabStates.values()) {
      if (st === 'fullscreen') return 'fullscreen';
      if (st === 'playing') hasPlaying = true;
    }
  }
  return hasPlaying ? 'playing' : 'idle';
}

export function canTabPreloadHeroVideo(senderTabId, videoTabStates, audibleTabIds, isMeetCallActive = false) {
  if (isMeetCallActive) return false;
  if (videoTabStates && typeof videoTabStates.entries === 'function') {
    for (const [tid, st] of videoTabStates.entries()) {
      if (tid !== senderTabId && (st === 'playing' || st === 'fullscreen')) {
        return false;
      }
    }
  }
  if (audibleTabIds && typeof audibleTabIds.values === 'function') {
    for (const tid of audibleTabIds.values()) {
      if (tid !== senderTabId) {
        return false;
      }
    }
  }
  return true;
}

function getAggregateVideoState() {
  return computeAggregateVideoQosState(activeVideoTabs, audibleTabs);
}

let videoQosSyncTimer = null;
function scheduleSyncVideoQosState(delayMs = 0) {
  if (videoQosSyncTimer) {
    clearTimeout(videoQosSyncTimer);
    videoQosSyncTimer = null;
  }
  if (delayMs <= 0) {
    syncVideoQosState();
    return;
  }
  videoQosSyncTimer = setTimeout(() => {
    videoQosSyncTimer = null;
    syncVideoQosState();
  }, delayMs);
}

function syncVideoQosState() {
  const agg = getAggregateVideoState();
  if (agg === lastReportedVideoQosState) return;
  lastReportedVideoQosState = agg;
  apiFetch('/v1/qos/video', {
    method: 'POST',
    body: { state: agg },
    timeoutMs: 1200
  }).catch(() => {});
}

if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
  chrome.tabs.query({ audible: true }).then((tabs) => {
    for (const t of tabs || []) {
      if (typeof t?.id === 'number') audibleTabs.add(t.id);
    }
    if (audibleTabs.size > 0) syncVideoQosState();
  }).catch(() => {});
}

async function applyMeetQos(active, sleepOthersOnEnter = false) {
  meetQosActive = Boolean(active);
  if (sleepOthersOnEnter && meetQosActive) {
    try {
      const local = await chrome.storage.local.get(['edgier_meet_sleep_others']);
      if (local.edgier_meet_sleep_others !== false) {
        const tabs = await chrome.tabs.query({});
        for (const t of tabs) {
          if (!t.id || t.active || t.pinned || t.audible || t.discarded) continue;
          if (isGoogleMeetCallUrl(t.url)) continue;
          if (!t.url || /^(chrome|edge|chrome-extension):/i.test(t.url)) continue;
          try {
            await chrome.tabs.discard(t.id);
          } catch {
            // Ignore tabs that cannot be discarded
          }
        }
      }
    } catch {
      // Ignore tab query errors
    }
  }
  await apiFetch('/v1/qos/meet', {
    method: 'POST',
    body: { active: meetQosActive },
    timeoutMs: 1500
  });
}

async function syncMeetPriorityState() {
  if (!chrome.tabs?.query) return;
  try {
    const tabs = await chrome.tabs.query({});
    const meetTabs = tabs.filter((t) => isGoogleMeetCallUrl(t.url));
    for (const mt of meetTabs) {
      if (mt.id && mt.autoDiscardable !== false) {
        chrome.tabs.update(mt.id, { autoDiscardable: false }).catch(() => {});
      }
    }
    if (meetManualForce !== null) {
      if (meetQosActive !== meetManualForce) {
        await applyMeetQos(meetManualForce, meetManualForce);
      }
      return;
    }
    if (meetTabs.length > 0 && !meetQosActive) {
      await applyMeetQos(true, true);
    } else if (meetTabs.length === 0 && meetQosActive) {
      await applyMeetQos(false, false);
    }
  } catch {
    // Ignore
  }
}

const recentDetachedTabs = new Map();
const recentCreatedWindows = new Map();
const knownPinnedTabIds = new Set();
const pinnedTabLastWakeAt = new Map();
const PINNED_WAKE_COOLDOWN_MS = 30000;
let phase2PinnedPreloadStarted = false;
let phase2PinnedPreloadPromise = null;
let knownPinnedTabIdsHydrated = false;
if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
  chrome.tabs.query({ pinned: true }).then((tabs) => {
    for (const t of tabs || []) {
      if (typeof t?.id === 'number') knownPinnedTabIds.add(t.id);
    }
    knownPinnedTabIdsHydrated = true;
  }).catch(() => {});
}

function sanitizeHttpUrlForNewWindow(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.href;
    }
  } catch {
    // Fall back to clean new tab
  }
  return null;
}

async function isIsolatedAccountProfile() {
  try {
    const local = await chrome.storage.local.get(['edgier_isolated_account']);
    return Boolean(local?.edgier_isolated_account?.profile_dir);
  } catch {
    return false;
  }
}

async function detectIsolatedProfileOnInstall() {
  try {
    await bootstrapFromNativeHost();
    const res = await apiFetch('/v1/accounts/whoami', { timeoutMs: 2000 });
    if (res.ok && res.data?.account?.id) {
      await chrome.storage.local.set({ edgier_isolated_account: res.data.account });
      if (chrome.tabs?.query) {
        const tabs = await chrome.tabs.query({}).catch(() => []);
        const nonSync = tabs.filter((t) => !String(t.url || '').startsWith('edge://sync-confirmation-dialog'));
        if (nonSync.length > 0) {
          for (const t of tabs) {
            if (t.id && String(t.url || '').startsWith('edge://sync-confirmation-dialog')) {
              chrome.tabs.remove(t.id).catch(() => {});
            }
          }
        }
      }
      return res.data.account;
    }
  } catch {
    // Ignore when Shield is offline
  }
  return null;
}

async function fetchIsolatedAccountsContext() {
  const [local, apiRes] = await Promise.all([
    chrome.storage.local.get(['edgier_isolated_account', 'edgier_isolate_on_logout']),
    apiFetch('/v1/accounts', { timeoutMs: 2000 }).catch(() => ({ ok: false }))
  ]);
  const accounts = apiRes.ok && Array.isArray(apiRes.data?.accounts) ? apiRes.data.accounts : [];
  return {
    accounts,
    currentAccount: local?.edgier_isolated_account || null,
    promptEnabled: local?.edgier_isolate_on_logout !== false,
    shieldOnline: Boolean(apiRes.ok)
  };
}

const STARTUP_ONBOARDING_WINDOW_MS = 20000;
const serviceWorkerBootAt = Date.now();
let lastBrowserStartupAt = serviceWorkerBootAt;
const STARTUP_ONBOARDING_PATH_RE = /(?:^|\/)(?:thank[-_]?you|thanks|welcome|installed|post[-_]?install|extension[-_]?installed|onboarding|getting[-_]?started|first[-_]?run|whats[-_]?new)(?:\.html?)?(?:[/?#]|$)/i;
const STARTUP_ONBOARDING_QUERY_RE = /[?&](?:utm_source=extension|source=extension|installed=(?:1|true)|from=extension|extension_install=)/i;

export function isStartupExtensionOnboardingTab({
  url = '',
  openerTabId = null,
  pinned = false,
  msSinceStartup = 0,
  ownExtensionId = ''
} = {}) {
  if (pinned) return false;
  const raw = String(url || '').trim();
  const isExtScheme = /^(?:chrome-extension|extension):\/\//i.test(raw);
  if (!isExtScheme && !/^https?:\/\//i.test(raw)) return false;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (isExtScheme) {
      if (ownExtensionId && host === String(ownExtensionId).toLowerCase()) return false;
      // Other extensions' onboarding/welcome pages (for example onboarding.html) fire on every
      // --load-extension boot or self-reload, even after session restore — suppress regardless of boot timer.
      return STARTUP_ONBOARDING_PATH_RE.test(u.pathname || '');
    }
    if (typeof openerTabId === 'number' && openerTabId >= 0) return false;
    if (Number(msSinceStartup) > STARTUP_ONBOARDING_WINDOW_MS || Number(msSinceStartup) < 0) return false;
    if (host === 'localhost' || host === '127.0.0.1') return false;
    return STARTUP_ONBOARDING_PATH_RE.test(u.pathname) || STARTUP_ONBOARDING_QUERY_RE.test(u.search);
  } catch {
    return false;
  }
}

async function closeStartupOnboardingTabSafely(tabId, windowId) {
  try {
    if (typeof windowId === 'number') {
      const winTabs = await chrome.tabs.query({ windowId }).catch(() => []);
      if (winTabs.length <= 1) {
        await chrome.tabs.create({ windowId, active: true }).catch(() => {});
      }
    }
    await chrome.tabs.remove(tabId).catch(() => {});
  } catch {}
}

export async function sweepStartupOnboardingTabs() {
  if (!chrome?.tabs?.query) return 0;
  const ownId = chrome.runtime?.id || '';
  const elapsed = Date.now() - lastBrowserStartupAt;
  if (elapsed > STARTUP_ONBOARDING_WINDOW_MS) return 0;
  let closed = 0;
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab || tab.id == null) continue;
      const rawUrl = String(tab.pendingUrl || tab.url || '').trim();
      if (isStartupExtensionOnboardingTab({
        url: rawUrl,
        openerTabId: tab.openerTabId,
        pinned: Boolean(tab.pinned),
        msSinceStartup: elapsed,
        ownExtensionId: ownId
      })) {
        await closeStartupOnboardingTabSafely(tab.id, tab.windowId);
        closed++;
      }
    }
  } catch {}
  return closed;
}

function registerServiceWorkerListeners() {
  let bootPromise = null;
  let bootDone = false;
  let bootNeedOpenMissingPinned = false;
  let bootNeedDetectIsolated = false;
  let bootNeedReinjectNavGuard = false;

  async function applyPendingPostBootHooks() {
    if (bootNeedDetectIsolated) {
      bootNeedDetectIsolated = false;
      await detectIsolatedProfileOnInstall();
    }
    const isolated = await isIsolatedAccountProfile();
    if (!isolated && bootNeedOpenMissingPinned) {
      bootNeedOpenMissingPinned = false;
      const normalWins = chrome.windows?.getAll
        ? (await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => [])).filter((w) => !w.incognito)
        : [];
      if (normalWins.length > 0) {
        hasRestoredForWindowSession = true;
        await ensureStartupPinnedTabs({ openMissing: true });
      } else {
        await ensureStartupPinnedTabs({ openMissing: false });
      }
    }
    if (bootNeedReinjectNavGuard) {
      bootNeedReinjectNavGuard = false;
      await reinjectNavGuardIntoOpenTabs();
    }
  }

  function runBootOnce({ openMissingPinned = false, isInstall = false, onInstalled = false } = {}) {
    if (openMissingPinned) bootNeedOpenMissingPinned = true;
    if (isInstall) bootNeedDetectIsolated = true;
    if (onInstalled) bootNeedReinjectNavGuard = true;
    if (bootDone) {
      return applyPendingPostBootHooks().catch(() => {});
    }
    if (bootPromise) return bootPromise;
    bootPromise = (async () => {
      try {
        await loadRuntimeCaches();
        // Yield briefly before native-host spawn + background sync so initial browser launch & tab creation are uncontested
        await new Promise((r) => setTimeout(r, 2500));
        await bootstrapFromNativeHost();
        if (bootNeedDetectIsolated) {
          bootNeedDetectIsolated = false;
          await detectIsolatedProfileOnInstall();
        }
        refreshActionBadge();
        syncMeetPriorityState();
        syncSiteProfilesFromShield();
        const isolated = await isIsolatedAccountProfile();
        if (!isolated) {
          if (bootNeedOpenMissingPinned) {
            bootNeedOpenMissingPinned = false;
            const normalWins = chrome.windows?.getAll
              ? (await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => [])).filter((w) => !w.incognito)
              : [];
            if (normalWins.length > 0) {
              hasRestoredForWindowSession = true;
              await ensureStartupPinnedTabs({ openMissing: true });
            } else {
              await ensureStartupPinnedTabs({ openMissing: false });
            }
          } else {
            await ensureStartupPinnedTabs({ openMissing: false });
          }
          startAgentCommandBridge();
        }
        if (bootNeedReinjectNavGuard) {
          bootNeedReinjectNavGuard = false;
          await reinjectNavGuardIntoOpenTabs();
        }
      } finally {
        bootDone = true;
      }
      await applyPendingPostBootHooks();
    })().catch(() => {});
    return bootPromise;
  }

  runBootOnce();
  chrome.alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name === PIN_RETRY) {
      schedulePhase2PinnedPreload().then(() => runControlledPinnedPreloadQueue()).catch(() => {});
    }
  });
  // Two-phase startup:
  // Phase 1: protect pinned tabs (autoDiscardable=false only, zero reloads) so Edgia + active tab load first at 100% speed.
  // Phase 2: once the active tab finishes loading, preload unloaded pinned tabs cleanly one at a time in the background.
  protectPinnedTabsInMemory({ preloadUnloaded: false });
  schedulePhase2PinnedPreload();

  chrome.runtime.onStartup.addListener(() => {
    lastBrowserStartupAt = Date.now();
    protectPinnedTabsInMemory({ preloadUnloaded: false });
    schedulePhase2PinnedPreload();
    setTimeout(() => sweepStartupOnboardingTabs(), 1500);
    setTimeout(() => sweepStartupOnboardingTabs(), 4000);
    runBootOnce({ openMissingPinned: true });
  });

  chrome.runtime.onInstalled.addListener((details) => {
    runBootOnce({ isInstall: details?.reason === 'install', onInstalled: true });
  });

let pinnedSyncTimer = null;

function scheduleAutoSyncPinnedTabs() {
  if (!chrome.tabs?.query) return;
  if (pinnedSyncTimer) clearTimeout(pinnedSyncTimer);
  pinnedSyncTimer = setTimeout(async () => {
    pinnedSyncTimer = null;
    try {
      if (await isIsolatedAccountProfile()) return;
      const normalWins = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
      const mainWin = normalWins.find((w) => !w.incognito);
      if (!mainWin?.id) return;
      const winTabs = await chrome.tabs.query({ windowId: mainWin.id });
      const urls = [];
      const seen = new Set();
      for (const t of winTabs) {
        if (t.pinned && /^https?:\/\//i.test(String(t.url || '')) && !seen.has(t.url)) {
          seen.add(t.url);
          urls.push(t.url);
        }
      }
      if (!shouldAutoPersistPinnedSet(winTabs, urls)) return;
      await chrome.storage.local.set({ edgier_startup_pinned_urls: urls });
      apiFetch('/v1/system/startup', {
        method: 'PATCH',
        body: { startup_pinned_urls: urls }
      }).catch(() => {});
    } catch {
      // Ignore transient window teardown errors
    }
  }, 800);
}

  if (chrome.tabs?.onCreated) {
    chrome.tabs.onCreated.addListener(async (tab) => {
      try {
        if (!tab || tab.id == null) return;
        if (tab.pinned) {
          knownPinnedTabIds.add(tab.id);
          if (!tab.incognito) {
            if (tab.autoDiscardable !== false) {
              chrome.tabs.update?.(tab.id, { autoDiscardable: false })?.catch?.(() => {});
            }
            if (phase2PinnedPreloadStarted && shouldEagerLoadPinnedTab(tab)) {
              runControlledPinnedPreloadQueue();
            }
          }
        }
        const rawTabUrl = String(tab.pendingUrl || tab.url || '').trim();
        if (isStartupExtensionOnboardingTab({
          url: rawTabUrl,
          openerTabId: tab.openerTabId,
          pinned: Boolean(tab.pinned),
          msSinceStartup: Date.now() - lastBrowserStartupAt,
          ownExtensionId: chrome.runtime?.id || ''
        })) {
          await closeStartupOnboardingTabSafely(tab.id, tab.windowId);
          return;
        }
        if (tab.openerTabId == null || tab.openerTabId < 0) return;
        const isPriv = Boolean(tab.incognito) || markedPrivateWindows.has(tab.windowId);
        if (!isPriv) return;
        const candidateUrl = String(tab.pendingUrl || tab.url || '').trim();
        const candLower = candidateUrl.toLowerCase();
        if (
          candLower.startsWith('edge://') ||
          candLower.startsWith('chrome://') ||
          candLower.startsWith('chrome-extension://') ||
          candLower === 'about:newtab'
        ) {
          return;
        }
        const openerTab = await chrome.tabs.get(tab.openerTabId).catch(() => null);
        if (!openerTab) return;
        await handleInPrivateNewTabDecision({
          targetTabId: tab.id,
          openerTabId: tab.openerTabId,
          sourceUrl: openerTab.url || '',
          targetUrl: candidateUrl
        });
      } catch {
        // Ignore transient tab teardown errors
      }
    });
  }
  if (chrome.tabs?.onUpdated) {
    chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
      if (typeof info.audible === 'boolean') {
        if (info.audible) {
          audibleTabs.add(tabId);
        } else {
          audibleTabs.delete(tabId);
        }
        syncVideoQosState();
      }
      if (info.url && isStartupExtensionOnboardingTab({
        url: info.url,
        openerTabId: tab?.openerTabId,
        pinned: Boolean(tab?.pinned),
        msSinceStartup: Date.now() - lastBrowserStartupAt,
        ownExtensionId: chrome.runtime?.id || ''
      })) {
        await closeStartupOnboardingTabSafely(tabId, tab?.windowId);
        return;
      }
      if (info.url && inPrivateBlankOpenerTabs.has(tabId)) {
        const tracked = inPrivateBlankOpenerTabs.get(tabId);
        clearBlankWatcher(tabId);
        handleInPrivateNewTabDecision({
          targetTabId: tabId,
          openerTabId: tracked.openerTabId,
          sourceUrl: tracked.sourceUrl,
          targetUrl: info.url
        }).catch(() => {});
      }
      if (info.status === 'complete') refreshActionBadge();
      if ((info.url || info.status === 'complete') && (meetQosActive || isGoogleMeetCallUrl(info.url || tab?.url || ''))) {
        syncMeetPriorityState();
      }
      if (!tab?.incognito && info.pinned !== false && (info.pinned === true || (tab?.pinned && tab.autoDiscardable !== false))) {
        knownPinnedTabIds.add(tabId);
        chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
      } else if (info.pinned === false) {
        const wasPinned = knownPinnedTabIds.delete(tabId);
        if (wasPinned && !tab?.incognito && !isGoogleMeetCallUrl(tab?.url || '')) {
          chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
        }
        pinnedTabLastWakeAt.delete(tabId);
      }
      if ('pinned' in info || (tab?.pinned && info.status === 'complete')) {
        chrome.tabs.sendMessage(
          tabId,
          { type: 'EDGIER_NAV_GUARD_SYNC', isPinned: Boolean(tab?.pinned) },
          { frameId: 0 }
        ).catch(() => {});
      }
      if (phase2PinnedPreloadStarted && tab?.pinned && !tab.incognito && (info.discarded === true || info.status === 'unloaded') && shouldEagerLoadPinnedTab(tab)) {
        runControlledPinnedPreloadQueue();
      }
      if (!tab?.incognito && ('pinned' in info || (tab?.pinned && info.url))) {
        scheduleAutoSyncPinnedTabs();
      }
    });
  }
  if (chrome.tabs?.onMoved) {
    chrome.tabs.onMoved.addListener(async (tabId) => {
      if (knownPinnedTabIdsHydrated && !knownPinnedTabIds.has(tabId)) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && !tab.incognito && tab.pinned) {
        knownPinnedTabIds.add(tabId);
        scheduleAutoSyncPinnedTabs();
      }
    });
  }
  if (chrome.tabs?.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
      clearBlankWatcher(tabId);
      allowedNewTabIds.delete(tabId);
      recentDetachedTabs.delete(tabId);
      pinnedTabLastWakeAt.delete(tabId);
      const hadVideo = activeVideoTabs.delete(tabId);
      const hadAudio = audibleTabs.delete(tabId);
      if (hadVideo || hadAudio) {
        // Defer QoS POST during window close so WM_CLOSE (X button) never contends with
        // native Win32 QoS sweeps or SW fetch activity while Edge tears down processes.
        scheduleSyncVideoQosState(removeInfo?.isWindowClosing ? 650 : 120);
      }
      if (meetQosActive) {
        setTimeout(() => syncMeetPriorityState(), 200);
      }
      const wasPinned = knownPinnedTabIds.delete(tabId);
      if ((wasPinned || !knownPinnedTabIdsHydrated) && !removeInfo?.isWindowClosing) {
        scheduleAutoSyncPinnedTabs();
      }
    });
  }
  async function syncProfileWindowCount() {
    try {
      const wins = await chrome.windows.getAll({ populate: false, windowTypes: ['normal'] });
      const normalCount = wins.filter((w) => !w.incognito).length;
      await chrome.storage.local.set({ edgier_profile_window_count: normalCount });
    } catch {
      // Ignore transient window query errors
    }
  }
  setTimeout(() => syncProfileWindowCount(), 2500);
  setTimeout(() => sweepStartupOnboardingTabs(), 2700);
  setTimeout(() => sweepStartupOnboardingTabs(), 5000);

  let windowCountSyncTimer = null;
  function scheduleSyncProfileWindowCount(delayMs = 350) {
    if (windowCountSyncTimer) clearTimeout(windowCountSyncTimer);
    windowCountSyncTimer = setTimeout(() => {
      windowCountSyncTimer = null;
      syncProfileWindowCount();
    }, delayMs);
  }

  if (chrome.windows?.onCreated) {
    chrome.windows.onCreated.addListener((win) => {
      if (win && typeof win.id === 'number') {
        recentCreatedWindows.set(win.id, Date.now());
      }
      if (win?.incognito) {
        // Attempt DPAPI-keyed restore when an InPrivate window opens (PIN-locked stores wait for PIN unlock).
        setTimeout(() => {
          unlockAndRestoreInPrivateSessions(null).catch(() => {});
        }, 400);
      }
      // Debounce window-count sync so tearing a tab out into a new window does zero work mid-drag
      scheduleSyncProfileWindowCount(400);
    });
  }
  if (chrome.windows?.onRemoved) {
    chrome.windows.onRemoved.addListener(() => {
      scheduleSyncProfileWindowCount(300);
    });
  }
  if (chrome.webNavigation?.onCreatedNavigationTarget) {
    chrome.webNavigation.onCreatedNavigationTarget.addListener(async (details) => {
      try {
        if (!details || details.tabId == null || details.sourceTabId == null || details.sourceTabId < 0) return;
        const sourceTab = await chrome.tabs.get(details.sourceTabId).catch(() => null);
        if (!sourceTab) return;
        const isPriv = Boolean(sourceTab.incognito) || markedPrivateWindows.has(sourceTab.windowId);
        if (isPriv) {
          await handleInPrivateNewTabDecision({
            targetTabId: details.tabId,
            openerTabId: details.sourceTabId,
            sourceUrl: sourceTab.url || '',
            targetUrl: details.url || ''
          });
          return;
        }
        const cfg = await getNavGuardConfig();
        if (!cfg.enabled) return;
        const srcUrl = new URL(sourceTab.url || '');
        const tgtUrl = new URL(details.url || '');
        if (tgtUrl.protocol !== 'http:' && tgtUrl.protocol !== 'https:') return;
        if (srcUrl.origin === tgtUrl.origin) return;
        const srcHost = srcUrl.hostname.toLowerCase();
        const profiles = await getSiteProfiles();
        const srcLevel = resolveSiteLevel(srcHost, profiles);
        if (srcLevel === 'normal' || srcLevel === 'native') return;
        const tgtHost = tgtUrl.hostname.toLowerCase();
        if (navHostInList(srcHost, cfg.denylist) || navHostInList(tgtHost, cfg.denylist)) {
          await chrome.tabs.remove(details.tabId).catch(() => {});
          await notifyBlockedTabToast(details.sourceTabId, {
            targetUrl: details.url,
            reasonLabel: 'Blocked denied domain',
            reasonCode: 'denylist_domain',
            isSuspicious: true
          });
          return;
        }
        if (navHostInList(srcHost, cfg.allowlist) || navHostInList(tgtHost, cfg.allowlist)) return;

        // Shield Reputation Backstop (Normal mode): kills disguised ad/popunder/scam domains
        // even if triggered from a seemingly normal click, with transparent 1-click toast.
        const shieldClass = await classifyNavTargetWithShield(sourceTab.url || '', details.url || '');
        if (shieldClass.verdict === 'block' && shieldClass.threat) {
          await chrome.tabs.remove(details.tabId).catch(() => {});
          await notifyBlockedTabToast(details.sourceTabId, {
            targetUrl: details.url,
            reasonLabel: shieldClass.reason_label || 'Suspected ad / scam redirect',
            reasonCode: shieldClass.reason_code || 'ad_scam_domain',
            isSuspicious: true
          });
          return;
        }

        if (navHostInList(srcHost, NAV_GUARD_TRUSTED_APP_DOMAINS) || navHostInList(tgtHost, NAV_GUARD_TRUSTED_APP_DOMAINS)) return;
        // Let the in-page 4-button prompt (Allow Always / Allow this time / Deny / Deny Always)
        // govern user-initiated clicks cleanly; only auto-close tabs when explicitly denied above.
      } catch {
        // Ignore invalid URLs or already closed tabs
      }
    });
  }
  if (chrome.commands?.onCommand) {
    chrome.commands.onCommand.addListener(async (command) => {
      try {
        if (command === 'lock-private-windows') {
          await lockAllPrivateWindows();
          return;
        }
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!activeTab?.id) return;

        if (command === 'open-separate-account') {
          const cleanUrl = sanitizeHttpUrlForNewWindow(activeTab.url || activeTab.pendingUrl || '');
          const ctx = await fetchIsolatedAccountsContext();
          const payload = {
            type: 'EDGIER_SHOW_WINDOW_ISOLATE_PROMPT',
            tabId: activeTab.id,
            url: cleanUrl || '',
            accounts: ctx.accounts,
            currentAccount: ctx.currentAccount,
            bounds: null
          };
          const delivered = await chrome.tabs.sendMessage(activeTab.id, payload).then(() => true).catch(() => false);
          if (!delivered && chrome.scripting?.executeScript && /^https?:/i.test(String(activeTab.url || ''))) {
            await chrome.scripting.executeScript({
              target: { tabId: activeTab.id },
              files: ['content/window-isolate-prompt.js']
            }).catch(() => {});
            await chrome.tabs.sendMessage(activeTab.id, payload).catch(() => {});
          }
          return;
        }

        if (command === 'toggle-site-dark') {
          let host = '';
          try {
            const u = new URL(activeTab.url || '');
            if (u.protocol === 'http:' || u.protocol === 'https:') host = u.hostname.toLowerCase();
          } catch {}
          if (!host) return;
          const res = await toggleDarkModeForHost(host, true);
          chrome.runtime.sendMessage('pijldokhmiahkjjkamcikbjacejpeaan', {
            type: 'EDGIER_SYNC_DARK_ICON',
            tabId: activeTab.id,
            host,
            isLight: Boolean(res.isLight)
          }).catch(() => {});
          return;
        }

        if (command === 'start-zap-picker') {
          const delivered = await chrome.tabs.sendMessage(activeTab.id, { type: 'EDGIER_START_ZAP' }).then(() => true).catch(() => false);
          if (!delivered && chrome.scripting?.executeScript) {
            await chrome.scripting.executeScript({ target: { tabId: activeTab.id }, files: ['content/zap-picker.js'] }).catch(() => {});
            await chrome.tabs.sendMessage(activeTab.id, { type: 'EDGIER_START_ZAP' }).catch(() => {});
          }
        }
      } catch {
        // Ignore command errors on privileged tabs
      }
    });
  }

  setInterval(() => {
    if (getAggregateVideoState() === 'fullscreen') return;
    refreshActionBadge();
  }, 20000);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes.edgier_google_config) {
      googleConfigCache = changes.edgier_google_config.newValue || {
        enabled: true,
        defaultEmail: '',
        services: {},
        customHosts: {}
      };
    }
    if (changes.edgier_pin_config) {
      const val = changes.edgier_pin_config.newValue || {};
      pinConfigCache = {
        enabled: val.enabled === true,
        idleSeconds: Math.max(15, Number(val.idleSeconds) || 120),
        lockOnMinimize: val.lockOnMinimize !== false
      };
      if (!pinConfigCache.enabled && lockedWindows.size > 0) {
        unlockAllPrivateWindows().catch(() => {});
      }
      if (chrome.idle?.setDetectionInterval) {
        chrome.idle.setDetectionInterval(pinConfigCache.idleSeconds);
      }
    }
  });

  chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
    if (details.frameId !== 0 || !details.url) return;
    if (!googleConfigCache) {
      await loadRuntimeCaches();
    }
    const targetUrl = computeGoogleAuthUserRedirect(details.url, googleConfigCache);
    if (!targetUrl) return;

    const now = Date.now();
    const prev = recentNavRedirects.get(details.tabId);
    if (prev && prev.targetUrl === targetUrl && now - prev.ts < 1500) {
      return;
    }
    recentNavRedirects.set(details.tabId, { targetUrl, ts: now });

    try {
      await chrome.tabs.update(details.tabId, { url: targetUrl });
    } catch {
      // Tab may have closed
    }
  });

  if (chrome.windows?.onFocusChanged) {
    chrome.windows.onFocusChanged?.addListener(async () => {
      if (!pinConfigCache.enabled || !pinConfigCache.lockOnMinimize) return;
      if (!(await isPrivateLockActive())) return;
      try {
        const windows = await chrome.windows.getAll({ populate: false });
        for (const win of windows) {
          if ((win.incognito || markedPrivateWindows.has(win.id)) && win.state === 'minimized') {
            await lockPrivateWindow(win.id);
          }
        }
      } catch {
        // Ignore
      }
    });
  }

  if (chrome.windows?.onCreated) {
    chrome.windows.onCreated.addListener(async (win) => {
      if (!win || win.type !== 'normal' || win.incognito || hasRestoredForWindowSession) return;
      hasRestoredForWindowSession = true;
      await ensureStartupPinnedTabs({ openMissing: true });
    });
  }

  chrome.windows.onRemoved.addListener(async (winId) => {
    recentCreatedWindows.delete(winId);
    if (markedPrivateWindows.delete(winId) || lockedWindows.delete(winId)) {
      await persistPrivateWindowSets();
    }
    try {
      const remaining = await chrome.windows.getAll({ windowTypes: ['normal'] });
      if (!remaining.some((w) => !w.incognito)) {
        hasRestoredForWindowSession = false;
      }
      if (!remaining.some((w) => Boolean(w.incognito))) {
        setTimeout(() => {
          lockInPrivateSessionStore().catch(() => {});
        }, 250);
      }
    } catch {
      // Ignore
    }
  });

  if (chrome.cookies?.onChanged) {
    chrome.cookies.onChanged.addListener((changeInfo) => {
      try {
        const c = changeInfo?.cookie;
        if (!c || !c.storeId || c.storeId === '0') return;
        if (!lastKnownIncognitoStoreId || c.storeId !== lastKnownIncognitoStoreId) return;
        const cleanDomain = String(c.domain || '').replace(/^\./, '').toLowerCase();
        if (!cleanDomain) return;
        for (const origin of inPrivateOptedInOrigins) {
          try {
            const h = new URL(origin).hostname.toLowerCase();
            if (h === cleanDomain || h.endsWith(`.${cleanDomain}`) || cleanDomain.endsWith(`.${h}`)) {
              scheduleInPrivateSnapshot(origin);
            }
          } catch {}
        }
      } catch {}
    });
  }

  if (chrome.idle?.onStateChanged) {
    chrome.idle.onStateChanged.addListener(async (state) => {
      if (!pinConfigCache.enabled) return;
      if (state === 'idle' || state === 'locked') {
        await lockAllPrivateWindows();
      }
    });
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;

    (async () => {
      switch (msg.type) {
        case 'EDGIER_BOOTSTRAP_AUTH': {
          const res = await bootstrapFromNativeHost();
          const state = await getBridgeState();
          sendResponse({ ...res, apiBase: state.apiBase, hasToken: Boolean(state.token) });
          return;
        }
        case 'EDGIER_DROP_TRACKER_COOKIES': {
          const res = await dropTrackerCookies(msg.url || sender?.tab?.url, msg.domain);
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'EDGIER_CHECK_PRIVATE_CONTEXT': {
          const winId = sender?.tab?.windowId;
          const tabIncognito = Boolean(sender?.tab?.incognito);
          const winPrivate = tabIncognito || (typeof winId === 'number' && markedPrivateWindows.has(winId));
          const lockActive = await isPrivateLockActive();
          if (!lockActive && typeof winId === 'number' && lockedWindows.has(winId)) {
            lockedWindows.delete(winId);
            await persistPrivateWindowSets();
          }
          const isLocked = lockActive && winPrivate && typeof winId === 'number' && lockedWindows.has(winId);
          sendResponse({ isPrivate: winPrivate, isLocked, lockEnabled: lockActive });
          return;
        }
        case 'EDGIER_GET_PRIVATE_LOCK_STATE': {
          const pinConfigured = await hasPinConfigured();
          const enabled = shouldPrivateLockEngage({ enabled: pinConfigCache.enabled, pinConfigured });
          sendResponse({
            ok: true,
            enabled,
            pinConfigured,
            idleSeconds: pinConfigCache.idleSeconds,
            lockOnMinimize: pinConfigCache.lockOnMinimize
          });
          return;
        }
        case 'EDGIER_ENABLE_PRIVATE_LOCK': {
          const pin = String(msg.pin || '');
          const res = await setPin(pin);
          if (!res.ok) {
            sendResponse({ ok: false, error: res.error || 'Failed to save PIN.' });
            return;
          }
          const nextIdle = Math.max(15, Number(msg.idleSeconds) || pinConfigCache.idleSeconds || 120);
          const nextMinimize = typeof msg.lockOnMinimize === 'boolean'
            ? msg.lockOnMinimize
            : pinConfigCache.lockOnMinimize;
          pinConfigCache = {
            enabled: true,
            idleSeconds: nextIdle,
            lockOnMinimize: nextMinimize
          };
          await chrome.storage.local.set({ edgier_pin_config: pinConfigCache });
          if (chrome.idle?.setDetectionInterval) {
            chrome.idle.setDetectionInterval(nextIdle);
          }
          await apiFetch('/v1/config', {
            method: 'PATCH',
            body: {
              pin_idle_seconds: nextIdle,
              pin_lock_on_minimize: nextMinimize
            }
          }).catch(() => {});
          sendResponse({
            ok: true,
            enabled: true,
            pinConfigured: true,
            shieldSynced: Boolean(res.shieldSynced),
            idleSeconds: nextIdle,
            lockOnMinimize: nextMinimize
          });
          return;
        }
        case 'EDGIER_DISABLE_PRIVATE_LOCK': {
          const pin = String(msg.pin || '');
          const res = await disablePinWithVerification(pin);
          if (!res.ok) {
            sendResponse({ ok: false, error: res.error || 'Incorrect PIN.' });
            return;
          }
          pinConfigCache = {
            ...pinConfigCache,
            enabled: false
          };
          await chrome.storage.local.set({ edgier_pin_config: pinConfigCache });
          await unlockAllPrivateWindows();
          sendResponse({
            ok: true,
            enabled: false,
            pinConfigured: false,
            shieldSynced: Boolean(res.shieldSynced)
          });
          return;
        }
        case 'EDGIER_CHANGE_PRIVATE_PIN': {
          const currentPin = String(msg.currentPin || '');
          const newPin = String(msg.newPin || '');
          if (newPin.length < 4) {
            sendResponse({ ok: false, error: 'New PIN must be at least 4 characters.' });
            return;
          }
          const check = await verifyPin(currentPin);
          if (!check.valid) {
            sendResponse({ ok: false, error: 'Current PIN is incorrect.' });
            return;
          }
          const res = await setPin(newPin, currentPin);
          if (!res.ok) {
            sendResponse({ ok: false, error: res.error || 'Could not update PIN.' });
            return;
          }
          sendResponse({ ok: true, shieldSynced: Boolean(res.shieldSynced) });
          return;
        }
        case 'EDGIER_UPDATE_PRIVATE_LOCK_SETTINGS': {
          const nextIdle = Math.max(15, Number(msg.idleSeconds) || pinConfigCache.idleSeconds || 120);
          const nextMinimize = typeof msg.lockOnMinimize === 'boolean'
            ? msg.lockOnMinimize
            : pinConfigCache.lockOnMinimize;
          pinConfigCache = {
            ...pinConfigCache,
            idleSeconds: nextIdle,
            lockOnMinimize: nextMinimize
          };
          await chrome.storage.local.set({ edgier_pin_config: pinConfigCache });
          if (chrome.idle?.setDetectionInterval) {
            chrome.idle.setDetectionInterval(nextIdle);
          }
          await apiFetch('/v1/config', {
            method: 'PATCH',
            body: {
              pin_idle_seconds: nextIdle,
              pin_lock_on_minimize: nextMinimize
            }
          }).catch(() => {});
          sendResponse({
            ok: true,
            enabled: pinConfigCache.enabled,
            idleSeconds: nextIdle,
            lockOnMinimize: nextMinimize
          });
          return;
        }
        case 'EDGIER_GET_WINDOW_PRIVATE_STATE': {
          const winId = msg.windowId;
          const isPriv = await isWindowPrivate(winId);
          let isIncognito = false;
          try {
            const win = await chrome.windows.get(winId);
            isIncognito = Boolean(win?.incognito);
          } catch {
            // Ignore
          }
          sendResponse({
            isPrivate: isPriv,
            isMarked: markedPrivateWindows.has(winId),
            isIncognito,
            isLocked: lockedWindows.has(winId)
          });
          return;
        }
        case 'EDGIER_MARK_WINDOW_PRIVATE': {
          const winId = msg.windowId;
          if (typeof winId !== 'number') {
            sendResponse({ ok: false, error: 'Missing windowId' });
            return;
          }
          const nextMarked = typeof msg.marked === 'boolean'
            ? msg.marked
            : !markedPrivateWindows.has(winId);
          if (nextMarked) {
            markedPrivateWindows.add(winId);
          } else {
            markedPrivateWindows.delete(winId);
            lockedWindows.delete(winId);
          }
          await persistPrivateWindowSets();
          const isPriv = await isWindowPrivate(winId);
          try {
            const win = await chrome.windows.get(winId, { populate: true });
            for (const tab of win.tabs || []) {
              if (!tab.id) continue;
              chrome.tabs.sendMessage(tab.id, {
                type: 'EDGIER_PRIVATE_STATUS',
                isPrivate: isPriv,
                isLocked: lockedWindows.has(winId)
              }).catch(() => {});
              chrome.tabs.sendMessage(tab.id, {
                type: 'EDGIER_NAV_GUARD_SYNC',
                isPrivate: Boolean(isPriv || tab.incognito)
              }).catch(() => {});
            }
          } catch {
            // Ignore
          }
          sendResponse({ ok: true, isPrivate: isPriv, isMarked: markedPrivateWindows.has(winId) });
          return;
        }
        case 'EDGIER_LOCK_PRIVATE_NOW': {
          if (!(await isPrivateLockActive())) {
            sendResponse({
              ok: false,
              lockedCount: 0,
              disabled: true,
              error: 'Enable InPrivate PIN Lock and set a PIN first.'
            });
            return;
          }
          let lockedCount = 0;
          const reqWinId = typeof msg.windowId === 'number' ? msg.windowId : sender?.tab?.windowId;
          if (typeof reqWinId === 'number') {
            const priv = await isWindowPrivate(reqWinId);
            if (priv) {
              lockedCount = await lockPrivateWindow(reqWinId);
            } else {
              lockedCount = await lockAllPrivateWindows();
            }
          } else {
            lockedCount = await lockAllPrivateWindows();
          }
          await lockInPrivateSessionStore();
          sendResponse({ ok: true, lockedCount });
          return;
        }
        case 'EDGIER_PRIVATE_UNLOCKED': {
          const winId = sender?.tab?.windowId;
          if (typeof winId === 'number') {
            lockedWindows.delete(winId);
            await persistPrivateWindowSets();
            try {
              const win = await chrome.windows.get(winId, { populate: true });
              for (const tab of win.tabs || []) {
                if (!tab.id || tab.id === sender?.tab?.id) continue;
                chrome.tabs.sendMessage(tab.id, { type: 'EDGIER_UNLOCK_PRIVATE' }).catch(() => {});
              }
            } catch {
              // Ignore
            }
          }
          sendResponse({ ok: true });
          return;
        }
        case 'EDGIER_VERIFY_PIN': {
          const res = await verifyPin(msg.pin);
          if (res?.ok && res?.valid) {
            unlockAndRestoreInPrivateSessions(msg.pin).catch(() => {});
          }
          sendResponse(res);
          return;
        }
        case 'EDGIER_INPRIVATE_SESSION_STATUS': {
          const res = await getInPrivateSessionUiStatus(msg.tabId, msg.origin);
          sendResponse(res);
          return;
        }
        case 'EDGIER_INPRIVATE_SESSION_TOGGLE': {
          const res = await toggleInPrivateSiteSession(msg.tabId, msg.origin, msg.enable, msg.passphrase);
          sendResponse(res);
          return;
        }
        case 'EDGIER_INPRIVATE_SESSION_RESTORE_NOW': {
          const res = await unlockAndRestoreInPrivateSessions(msg.passphrase || null);
          sendResponse(res);
          return;
        }
        case 'EDGIER_INPRIVATE_SESSION_CLEAR_ALL': {
          const res = await clearAllInPrivateSessions();
          sendResponse(res);
          return;
        }
        case 'EDGIER_VAULT_QUERY': {
          const res = await apiFetch('/v1/vault/query', {
            method: 'POST',
            body: {
              origin: msg.origin,
              include_secret: Boolean(msg.include_secret)
            }
          });
          sendResponse(res);
          return;
        }
        case 'EDGIER_VAULT_SAVE': {
          const res = await apiFetch('/v1/vault/entry', {
            method: 'POST',
            body: msg.entry
          });
          sendResponse(res);
          return;
        }
        case 'EDGIER_ZAP_ANALYZE_AND_SAVE': {
          const res = await handleZapSave(msg.payload || {});
          sendResponse(res);
          return;
        }
        case 'EDGIER_OPEN_RECORDER': {
          const winId = await openStudioWindow('record');
          sendResponse({ ok: true, winId });
          return;
        }
        case 'EDGIER_CAPTURE_VISIBLE': {
          const tab = msg.tabId ? await chrome.tabs.get(msg.tabId) : sender?.tab;
          if (!tab?.windowId) {
            sendResponse({ ok: false, error: 'No active tab' });
            return;
          }
          const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
          await chrome.storage.session.set({
            edgier_pending_capture: {
              kind: 'visible',
              dataUrl,
              title: tab.title || '',
              ts: Date.now()
            }
          });
          await openStudioWindow('shot');
          sendResponse({ ok: true });
          return;
        }
        case 'EDGIER_START_AREA_SHOT': {
          if (!msg.tabId) {
            sendResponse({ ok: false, error: 'Missing tabId' });
            return;
          }
          await chrome.scripting.executeScript({
            target: { tabId: msg.tabId },
            files: ['content/capture-overlay.js']
          });
          sendResponse({ ok: true });
          return;
        }
        case 'EDGIER_AREA_SELECTED': {
          const tab = sender?.tab;
          if (!tab?.windowId || !msg.rect) {
            sendResponse({ ok: false, error: 'Missing tab or rect' });
            return;
          }
          const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
          await chrome.storage.session.set({
            edgier_pending_capture: {
              kind: 'area',
              dataUrl,
              rect: msg.rect,
              title: tab.title || '',
              ts: Date.now()
            }
          });
          await openStudioWindow('shot');
          sendResponse({ ok: true });
          return;
        }
        case 'EDGIER_CAPTURE_FULL_PAGE': {
          const tab = msg.tabId ? await chrome.tabs.get(msg.tabId) : sender?.tab;
          const sliceCount = await captureFullPageTab(tab);
          sendResponse({ ok: true, sliceCount });
          return;
        }
        case 'EDGIER_DARK_GET_SESSION_OVERRIDES': {
          const sess = await (chrome.storage.session?.get([DARK_SESSION_OVERRIDES_KEY]).catch(() => ({})) || Promise.resolve({}));
          const sessionOverrides = sess?.[DARK_SESSION_OVERRIDES_KEY] && typeof sess[DARK_SESSION_OVERRIDES_KEY] === 'object'
            ? sess[DARK_SESSION_OVERRIDES_KEY]
            : {};
          sendResponse({ ok: true, sessionOverrides });
          return;
        }
        case 'EDGIER_VIDEO_STATE_UPDATE': {
          const tabId = sender?.tab?.id;
          if (typeof tabId === 'number') {
            if (msg.state === 'fullscreen' || msg.state === 'playing') {
              activeVideoTabs.set(tabId, msg.state);
            } else {
              activeVideoTabs.delete(tabId);
            }
            syncVideoQosState();
          }
          sendResponse({ ok: true, aggregate: getAggregateVideoState() });
          return;
        }
        case 'EDGIER_CAN_PRELOAD_VIDEO': {
          const tabId = sender?.tab?.id;
          const allowed = canTabPreloadHeroVideo(tabId, activeVideoTabs, audibleTabs, meetQosActive);
          sendResponse({ ok: true, allowed });
          return;
        }
        case 'EDGIER_GET_MEET_QOS': {
          await syncMeetPriorityState();
          sendResponse({ ok: true, active: meetQosActive, manual: meetManualForce !== null });
          return;
        }
        case 'EDGIER_TOGGLE_MEET_QOS': {
          const next = typeof msg.active === 'boolean' ? msg.active : !meetQosActive;
          meetManualForce = next ? true : null;
          await applyMeetQos(next, next);
          if (!next) await syncMeetPriorityState();
          sendResponse({ ok: true, active: meetQosActive, manual: meetManualForce !== null });
          return;
        }
        case 'EDGIER_GET_NAV_GUARD': {
          const cfg = await getNavGuardConfig();
          const winId = typeof msg.windowId === 'number' ? msg.windowId : sender?.tab?.windowId;
          let isPriv = Boolean(sender?.tab?.incognito);
          if (!isPriv && typeof winId === 'number') {
            isPriv = await isWindowPrivate(winId);
          }
          sendResponse({
            ok: true,
            enabled: cfg.enabled,
            isPrivate: isPriv,
            allowlist: cfg.allowlist,
            denylist: cfg.denylist
          });
          return;
        }
        case 'EDGIER_NAV_GUARD_PERMIT_NEXT': {
          if (sender.tab?.id != null) {
            recordNavPermit(sender.tab.id, msg.targetHost || '*', msg.ttlMs);
          }
          sendResponse({ ok: true });
          return;
        }
        case 'EDGIER_NAV_GUARD_SUBFRAME_PROMPT': {
          if (sender.tab?.id != null && typeof msg.targetUrl === 'string' && msg.targetUrl) {
            await chrome.tabs.sendMessage(
              sender.tab.id,
              {
                type: 'EDGIER_NAV_GUARD_SHOW_BLOCKED_TOAST',
                targetUrl: msg.targetUrl,
                reasonLabel: msg.reasonLabel || msg.kindLabel || 'Blocked popup redirect',
                reasonCode: msg.reasonCode || 'subframe_popup',
                isSuspicious: msg.isSuspicious !== false
              },
              { frameId: 0 }
            ).catch(() => {});
          }
          sendResponse({ ok: true });
          return;
        }
        case 'EDGIER_TOGGLE_NAV_GUARD': {
          const cfg = await getNavGuardConfig();
          const next = typeof msg.enabled === 'boolean' ? msg.enabled : !cfg.enabled;
          await chrome.storage.local.set({ edgier_nav_guard_enabled: next });
          sendResponse({ ok: true, enabled: next });
          return;
        }
        case 'EDGIER_NAV_GUARD_ALLOW_HOST': {
          const host = String(msg.host || '').trim().toLowerCase();
          const cfg = await getNavGuardConfig();
          if (host) {
            const nextAllow = cfg.allowlist.includes(host) ? cfg.allowlist : [...cfg.allowlist, host];
            const nextDeny = cfg.denylist.filter((h) => h !== host);
            await chrome.storage.local.set({
              edgier_nav_guard_allowlist: nextAllow,
              edgier_nav_guard_denylist: nextDeny
            });
            sendResponse({ ok: true, allowlist: nextAllow, denylist: nextDeny });
          } else {
            sendResponse({ ok: true, allowlist: cfg.allowlist, denylist: cfg.denylist });
          }
          return;
        }
        case 'EDGIER_NAV_GUARD_DENY_HOST': {
          const host = String(msg.host || '').trim().toLowerCase();
          const cfg = await getNavGuardConfig();
          if (host) {
            const nextDeny = cfg.denylist.includes(host) ? cfg.denylist : [...cfg.denylist, host];
            const nextAllow = cfg.allowlist.filter((h) => h !== host);
            await chrome.storage.local.set({
              edgier_nav_guard_denylist: nextDeny,
              edgier_nav_guard_allowlist: nextAllow
            });
            sendResponse({ ok: true, allowlist: nextAllow, denylist: nextDeny });
          } else {
            sendResponse({ ok: true, allowlist: cfg.allowlist, denylist: cfg.denylist });
          }
          return;
        }
        case 'EDGIER_NAV_GUARD_REMOVE_HOST': {
          const host = String(msg.host || '').trim().toLowerCase();
          const cfg = await getNavGuardConfig();
          const nextAllow = cfg.allowlist.filter((h) => h !== host);
          const nextDeny = cfg.denylist.filter((h) => h !== host);
          await chrome.storage.local.set({
            edgier_nav_guard_allowlist: nextAllow,
            edgier_nav_guard_denylist: nextDeny
          });
          sendResponse({ ok: true, allowlist: nextAllow, denylist: nextDeny });
          return;
        }
        case 'EDGIER_OPEN_NAV_SETTINGS': {
          const optBase = chrome.runtime.getURL('options/options.html');
          const optUrl = `${optBase}#nav-permissions`;
          const existing = await chrome.tabs.query({ url: `${optBase}*` }).catch(() => []);
          if (existing.length > 0 && existing[0].id) {
            await chrome.tabs.update(existing[0].id, { url: optUrl, active: true }).catch(() => {});
            if (existing[0].windowId) {
              await chrome.windows.update(existing[0].windowId, { focused: true }).catch(() => {});
            }
          } else {
            await chrome.tabs.create({ url: optUrl }).catch(() => {});
          }
          sendResponse({ ok: true });
          return;
        }
        case 'EDGIER_START_MEDIA_PICKER': {
          let targetTabId = typeof msg.tabId === 'number' ? msg.tabId : null;
          if (!targetTabId) {
            const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
            targetTabId = active?.id || null;
          }
          if (!targetTabId) {
            sendResponse({ ok: false, error: 'No active tab to inspect' });
            return;
          }
          await chrome.scripting.executeScript({
            target: { tabId: targetTabId },
            files: ['content/media-picker.js']
          });
          sendResponse({ ok: true });
          return;
        }
        case 'EDGIER_PICKED_MEDIA': {
          const res = await handlePickedMedia(msg);
          sendResponse(res);
          return;
        }
        case 'EDGIER_GET_MEDIA_JOB': {
          const jobsRes = await apiFetch('/v1/media/downloads');
          const jobs = Array.isArray(jobsRes.data?.jobs) ? jobsRes.data.jobs : [];
          const job = jobs.find((j) => j.id === msg.jobId) || null;
          sendResponse({ ok: jobsRes.ok, job });
          return;
        }
        case 'EDGIER_GET_STARTUP_PINNED': {
          const urls = await getStartupPinnedUrls();
          sendResponse({ ok: true, urls, count: urls.length });
          return;
        }
        case 'EDGIER_SAVE_CURRENT_PINNED_AS_STARTUP': {
          const allTabs = await chrome.tabs.query({});
          const targetWinId = typeof msg.windowId === 'number'
            ? msg.windowId
            : (allTabs.find((t) => !t.incognito && t.pinned)?.windowId ?? null);
          const pinnedTabs = allTabs.filter((t) =>
            t.pinned &&
            !t.incognito &&
            (targetWinId === null || t.windowId === targetWinId) &&
            /^https?:\/\//i.test(String(t.url || ''))
          );
          const urls = [];
          const seen = new Set();
          for (const t of pinnedTabs) {
            if (!seen.has(t.url)) {
              seen.add(t.url);
              urls.push(t.url);
            }
            if (t.id && t.autoDiscardable !== false) {
              chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => {});
            }
          }
          await chrome.storage.local.set({ edgier_startup_pinned_urls: urls });
          apiFetch('/v1/system/startup', {
            method: 'PATCH',
            body: { startup_pinned_urls: urls }
          }).catch(() => {});
          apiFetch('/v1/preconnect', { method: 'POST', body: { urls } }).catch(() => {});
          sendResponse({ ok: true, urls, count: urls.length });
          return;
        }
        case 'EDGIER_RESTORE_STARTUP_PINNED': {
          const res = await ensureStartupPinnedTabs({ openMissing: true });
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'EDGIER_CLOSE_ACTIVE_TAB': {
          let targetTab = typeof msg.tabId === 'number'
            ? await chrome.tabs.get(msg.tabId).catch(() => null)
            : (sender?.tab || null);
          if (!targetTab?.id) {
            const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
            targetTab = active || null;
          }
          if (!targetTab?.id) {
            sendResponse({ ok: false, closed: false, error: 'No active tab' });
            return;
          }
          if (targetTab.pinned && msg.force !== true) {
            sendResponse({
              ok: true,
              closed: false,
              protected: true,
              tabId: targetTab.id,
              title: targetTab.title || ''
            });
            return;
          }
          await chrome.tabs.remove(targetTab.id).catch(() => {});
          sendResponse({ ok: true, closed: true });
          return;
        }
        case 'EDGIER_REOPEN_CLOSED_TAB': {
          if (chrome.sessions?.restore) {
            await chrome.sessions.restore().catch(() => {});
          }
          sendResponse({ ok: true });
          return;
        }
        case 'EDGIER_OPEN_NEW_TAB': {
          const rawUrl = String(msg.url || '').trim();
          if (!/^https?:\/\//i.test(rawUrl)) {
            sendResponse({ ok: false, error: 'Invalid http/https URL' });
            return;
          }
          const created = await chrome.tabs.create({
            url: rawUrl,
            active: Boolean(msg.active),
            openerTabId: sender?.tab?.id
          }).catch(() => null);
          sendResponse({ ok: Boolean(created), tabId: created?.id || null });
          return;
        }
        case 'EDGIER_START_ZAP_ON_TAB': {
          const tabId = sender?.tab?.id;
          if (!tabId) {
            sendResponse({ ok: false, error: 'No tab id' });
            return;
          }
          await chrome.tabs.sendMessage(tabId, { type: 'EDGIER_START_ZAP' }).catch(() => {});
          sendResponse({ ok: true });
          return;
        }
        case 'EDGIER_GET_SITE_PROFILES': {
          const profiles = await getSiteProfiles();
          sendResponse({ ok: true, profiles });
          return;
        }
        case 'EDGIER_SET_SITE_PROFILE': {
          const host = normalizeSiteKey(msg.host);
          const rawLevel = String(msg.level || 'aggressive').trim().toLowerCase();
          if (!host) {
            sendResponse({ ok: false, error: 'Missing host' });
            return;
          }
          if (!SITE_LEVELS.includes(rawLevel)) {
            sendResponse({ ok: false, error: 'Invalid protection level' });
            return;
          }
          const cur = await getSiteProfiles();
          const next = { ...cur };
          if (rawLevel === 'aggressive') {
            delete next[host];
          } else {
            next[host] = rawLevel;
          }
          await chrome.storage.local.set({ edgier_site_profiles: next });
          const shieldRes = await apiFetch('/v1/config', {
            method: 'PATCH',
            body: { site_profiles: next }
          }).catch(() => ({ ok: false }));
          sendResponse({
            ok: true,
            siteKey: host,
            level: rawLevel,
            profiles: next,
            shieldSynced: Boolean(shieldRes?.ok)
          });
          return;
        }
        case 'EDGIER_FETCH_IMAGE_DATA_URL': {
          const rawUrl = String(msg.url || '').trim();
          if (!/^https?:\/\//i.test(rawUrl)) {
            sendResponse({ ok: false, error: 'Unsupported URL' });
            return;
          }
          try {
            const resp = await fetch(rawUrl, { credentials: 'include' });
            if (!resp.ok) {
              sendResponse({ ok: false, error: `HTTP ${resp.status}` });
              return;
            }
            const buf = await resp.arrayBuffer();
            if (!buf.byteLength || buf.byteLength > 25 * 1024 * 1024) {
              sendResponse({ ok: false, error: 'Image size out of range' });
              return;
            }
            const mimeRaw = (resp.headers.get('content-type') || 'image/png').split(';')[0].trim().toLowerCase();
            const mime = mimeRaw.startsWith('image/') ? mimeRaw : 'image/png';
            const bytes = new Uint8Array(buf);
            let bin = '';
            const chunk = 0x8000;
            for (let i = 0; i < bytes.length; i += chunk) {
              bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
            }
            sendResponse({ ok: true, dataUrl: `data:${mime};base64,${btoa(bin)}` });
          } catch (err) {
            sendResponse({ ok: false, error: err?.message || 'Fetch failed' });
          }
          return;
        }
        case 'EDGIER_FETCH_CSS_TEXT': {
          try {
            const rawUrl = String(msg.url || '');
            const parsedUrl = new URL(rawUrl);
            if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
              sendResponse({ ok: false, error: 'Unsupported protocol' });
              return;
            }
            sendResponse(await fetchCssText(parsedUrl.href));
          } catch (err) {
            sendResponse({ ok: false, error: err?.message || 'CSS fetch failed' });
          }
          return;
        }
        case 'EDGIER_GET_ACCOUNTS': {
          const ctx = await fetchIsolatedAccountsContext();
          sendResponse({ ok: true, ...ctx });
          return;
        }
        case 'EDGIER_SET_WINDOW_ISOLATE_PROMPT': {
          const enabled = msg.enabled !== false;
          await chrome.storage.local.set({ edgier_isolate_on_logout: enabled });
          sendResponse({ ok: true, isolateOnLogout: enabled });
          return;
        }
        case 'EDGIER_ISOLATE_ON_LOGOUT': {
          const senderTab = sender?.tab;
          if (!senderTab || senderTab.incognito) {
            sendResponse({ ok: false, isolated: false });
            return;
          }
          const [wins, local] = await Promise.all([
            chrome.windows.getAll({ populate: false, windowTypes: ['normal'] }).catch(() => []),
            chrome.storage.local.get(['edgier_isolate_on_logout'])
          ]);
          const normalWins = wins.filter((w) => !w.incognito);
          if (local?.edgier_isolate_on_logout === false || normalWins.length <= 1) {
            sendResponse({ ok: false, isolated: false });
            return;
          }
          const win = senderTab.windowId != null
            ? await chrome.windows.get(senderTab.windowId).catch(() => null)
            : null;
          const bounds = win ? {
            left: typeof win.left === 'number' ? win.left : null,
            top: typeof win.top === 'number' ? win.top : null,
            width: typeof win.width === 'number' ? win.width : null,
            height: typeof win.height === 'number' ? win.height : null
          } : null;
          let rawTargetUrl = msg.url || senderTab.url || '';
          try {
            const parsed = new URL(rawTargetUrl);
            if (parsed.hostname.toLowerCase() === 'ogs.google.com' && senderTab.url) {
              rawTargetUrl = new URL(senderTab.url).origin + '/';
            } else {
              rawTargetUrl = `${parsed.origin}/`;
            }
          } catch {
            // Keep rawTargetUrl fallback
          }
          const cleanUrl = sanitizeHttpUrlForNewWindow(rawTargetUrl);
          const res = await apiFetch('/v1/accounts/open', {
            method: 'POST',
            body: {
              url: cleanUrl,
              create_new: true,
              bounds
            }
          });
          if (!res.ok) {
            sendResponse({ ok: false, isolated: false, error: res.error || 'Could not open isolated account window' });
            return;
          }
          if (typeof senderTab.id === 'number') {
            setTimeout(() => {
              chrome.tabs.remove(senderTab.id).catch(() => {});
            }, 300);
          }
          sendResponse({ ok: true, isolated: true, account: res.data?.account || null });
          return;
        }
        case 'EDGIER_ISOLATE_WINDOW_TO_ACCOUNT': {
          const cleanUrl = sanitizeHttpUrlForNewWindow(msg.url);
          const bounds = msg.bounds && typeof msg.bounds === 'object' ? msg.bounds : null;
          const res = await apiFetch('/v1/accounts/open', {
            method: 'POST',
            body: {
              url: cleanUrl,
              account_id: msg.accountId || null,
              label: msg.label || null,
              create_new: Boolean(msg.createNew),
              bounds
            }
          });
          if (!res.ok) {
            sendResponse({ ok: false, error: res.error || 'Could not open separate account window' });
            return;
          }
          const closeId = typeof msg.closeTabId === 'number' ? msg.closeTabId : null;
          if (closeId != null) {
            setTimeout(() => {
              chrome.tabs.remove(closeId).catch(() => {});
            }, 350);
          }
          sendResponse({ ok: true, account: res.data?.account || null });
          return;
        }
        case 'EDGIER_ISOLATE_WINDOW_INPRIVATE': {
          const cleanUrl = sanitizeHttpUrlForNewWindow(msg.url);
          const b = msg.bounds && typeof msg.bounds === 'object' ? msg.bounds : {};
          const createOpts = {
            incognito: true,
            focused: true
          };
          if (cleanUrl) createOpts.url = cleanUrl;
          if (typeof b.left === 'number') createOpts.left = b.left;
          if (typeof b.top === 'number') createOpts.top = b.top;
          if (typeof b.width === 'number' && b.width >= 200) createOpts.width = b.width;
          if (typeof b.height === 'number' && b.height >= 200) createOpts.height = b.height;
          try {
            const win = await chrome.windows.create(createOpts);
            const closeId = typeof msg.closeTabId === 'number' ? msg.closeTabId : null;
            if (closeId != null) {
              setTimeout(() => {
                chrome.tabs.remove(closeId).catch(() => {});
              }, 200);
            }
            sendResponse({ ok: true, windowId: win?.id || null });
          } catch (err) {
            sendResponse({ ok: false, error: err?.message || 'Failed to open InPrivate window' });
          }
          return;
        }
        default:
          sendResponse({ ok: false, error: `Unknown message type: ${msg.type}` });
      }
    })();
    return true;
  });

  async function getEffectiveDarkStateForHost(host, explicitSystemDark = null) {
    const cleanHost = String(host || '').trim().toLowerCase();
    const [local, sess] = await Promise.all([
      chrome.storage.local.get([
        DARK_MODE_PREF_KEY,
        DARK_REMEMBER_PER_SITE_KEY,
        DARK_SITE_OVERRIDES_KEY,
        'edgier_system_prefers_dark',
        'darkExcludedDomains',
        'edgier_dark_excluded',
        'edgier_site_profiles'
      ]),
      chrome.storage.session?.get([DARK_SESSION_OVERRIDES_KEY]).catch(() => ({})) || Promise.resolve({})
    ]);
    const globalMode = normalizeDarkModePref(local[DARK_MODE_PREF_KEY]);
    const rememberPerSite = local[DARK_REMEMBER_PER_SITE_KEY] !== false;
    const systemPrefersDark = typeof explicitSystemDark === 'boolean'
      ? explicitSystemDark
      : (typeof local.edgier_system_prefers_dark === 'boolean' ? local.edgier_system_prefers_dark : true);
    const siteOverrides = local[DARK_SITE_OVERRIDES_KEY] && typeof local[DARK_SITE_OVERRIDES_KEY] === 'object'
      ? local[DARK_SITE_OVERRIDES_KEY]
      : {};
    const sessionOverrides = sess?.[DARK_SESSION_OVERRIDES_KEY] && typeof sess[DARK_SESSION_OVERRIDES_KEY] === 'object'
      ? sess[DARK_SESSION_OVERRIDES_KEY]
      : {};
    const legacyExcluded = Array.isArray(local.darkExcludedDomains)
      ? local.darkExcludedDomains
      : (Array.isArray(local.edgier_dark_excluded) ? local.edgier_dark_excluded : []);
    const siteTier = cleanHost ? resolveSiteLevel(cleanHost, local.edgier_site_profiles || {}) : 'aggressive';
    const eff = resolveEffectiveDarkState({
      globalMode,
      systemPrefersDark,
      rememberPerSite,
      siteOverrides,
      sessionOverrides,
      legacyExcludedHosts: legacyExcluded,
      siteProfileTier: siteTier,
      host: cleanHost
    });
    return { eff, rememberPerSite, siteOverrides, sessionOverrides, legacyExcluded };
  }

  async function toggleDarkModeForHost(host, explicitSystemDark = null, tabId = null) {
    const cleanHost = String(host || '').trim().toLowerCase();
    const state = await getEffectiveDarkStateForHost(cleanHost, explicitSystemDark);
    const nextIsLight = !state.eff.isLight;
    const nextChoice = nextIsLight ? 'light' : 'dark';
    let hosts = state.legacyExcluded;

    let latestSessionOverrides = state.sessionOverrides;
    if (state.rememberPerSite) {
      const nextOverrides = { ...state.siteOverrides, [cleanHost]: nextChoice };
      hosts = nextIsLight
        ? (hosts.includes(cleanHost) ? hosts : [...hosts, cleanHost])
        : hosts.filter((h) => h !== cleanHost);
      await chrome.storage.local.set({
        [DARK_SITE_OVERRIDES_KEY]: nextOverrides,
        darkExcludedDomains: hosts,
        edgier_dark_excluded: hosts
      });
      if (chrome.storage.session && state.sessionOverrides[cleanHost]) {
        const nextSess = { ...state.sessionOverrides };
        delete nextSess[cleanHost];
        latestSessionOverrides = nextSess;
        await chrome.storage.session.set({ [DARK_SESSION_OVERRIDES_KEY]: nextSess }).catch(() => {});
      }
      apiFetch('/v1/config', { method: 'PATCH', body: { dark_excluded: hosts } }).catch(() => {});
    } else if (chrome.storage.session) {
      const nextSess = { ...state.sessionOverrides, [cleanHost]: nextChoice };
      latestSessionOverrides = nextSess;
      await chrome.storage.session.set({ [DARK_SESSION_OVERRIDES_KEY]: nextSess }).catch(() => {});
    }
    if (typeof tabId === 'number') {
      chrome.tabs.sendMessage(tabId, {
        type: 'EDGIER_DARK_REAPPLY',
        sessionOverrides: latestSessionOverrides
      }).catch(() => {});
    }
    return { ok: true, isLight: nextIsLight, hosts };
  }

  if (chrome.runtime?.onMessageExternal) {
    chrome.runtime.onMessageExternal.addListener((msg, _sender, sendResponse) => {
      (async () => {
        if (!msg || typeof msg !== 'object') {
          sendResponse({ ok: false });
          return;
        }
        if (msg.type === 'EDGIER_DARK_GET_HOSTS') {
          const hosts = await getDarkExcludedHosts();
          const host = String(msg.host || '').trim().toLowerCase();
          if (host) {
            const explicitSys = typeof msg.systemPrefersDark === 'boolean' ? msg.systemPrefersDark : null;
            const st = await getEffectiveDarkStateForHost(host, explicitSys);
            sendResponse({ ok: true, hosts, isLight: st.eff.isLight });
          } else {
            sendResponse({ ok: true, hosts });
          }
          return;
        }
        if (msg.type === 'EDGIER_DARK_TOGGLE_HOST') {
          const host = String(msg.host || '').trim().toLowerCase();
          if (!host) {
            sendResponse({ ok: false, error: 'Missing host' });
            return;
          }
          const explicitSys = typeof msg.systemPrefersDark === 'boolean' ? msg.systemPrefersDark : null;
          const tabId = typeof msg.tabId === 'number' ? msg.tabId : null;
          const res = await toggleDarkModeForHost(host, explicitSys, tabId);
          sendResponse(res);
          return;
        }
        if (msg.type === 'EDGIER_CONFIRM_CLOSE_PINNED_TAB') {
          const tabId = typeof msg.tabId === 'number' ? msg.tabId : null;
          if (tabId == null) {
            sendResponse({ ok: false, error: 'Missing tabId' });
            return;
          }
          const payload = {
            type: 'EDGIER_SHOW_CLOSE_PINNED_CONFIRM',
            tabId,
            title: String(msg.title || '')
          };
          const delivered = await chrome.tabs.sendMessage(tabId, payload).then(() => true).catch(() => false);
          if (!delivered && chrome.scripting?.executeScript) {
            await chrome.scripting.executeScript({
              target: { tabId },
              files: ['content/gestures-and-menu.js']
            }).catch(() => {});
            await chrome.tabs.sendMessage(tabId, payload).catch(() => {});
          }
          sendResponse({ ok: true, delivered });
          return;
        }
        sendResponse({ ok: false });
      })();
      return true;
    });
  }
}

async function getDarkExcludedHosts() {
  const local = await chrome.storage.local.get(['darkExcludedDomains', 'edgier_dark_excluded']);
  if (Array.isArray(local.darkExcludedDomains)) return local.darkExcludedDomains;
  if (Array.isArray(local.edgier_dark_excluded)) return local.edgier_dark_excluded;
  return [];
}

async function getSiteProfiles() {
  const local = await chrome.storage.local.get(['edgier_site_profiles']);
  const raw = local.edgier_site_profiles;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = normalizeSiteKey(k);
    if (key && SITE_LEVELS.includes(v) && v !== 'aggressive') {
      clean[key] = v;
    }
  }
  return clean;
}

async function syncSiteProfilesFromShield() {
  try {
    const res = await apiFetch('/v1/config', { timeoutMs: 1500 });
    if (!res.ok || !res.data || typeof res.data.site_profiles !== 'object') return;
    const shieldProfiles = {};
    for (const [k, v] of Object.entries(res.data.site_profiles || {})) {
      const key = normalizeSiteKey(k);
      if (key && SITE_LEVELS.includes(v) && v !== 'aggressive') {
        shieldProfiles[key] = v;
      }
    }
    const localProfiles = await getSiteProfiles();
    if (Object.keys(shieldProfiles).length > 0) {
      await chrome.storage.local.set({ edgier_site_profiles: shieldProfiles });
    } else if (Object.keys(localProfiles).length > 0) {
      await apiFetch('/v1/config', {
        method: 'PATCH',
        body: { site_profiles: localProfiles }
      }).catch(() => {});
    }
  } catch {
    // Shield offline
  }
}

async function getStartupPinnedUrls() {
  const local = await chrome.storage.local.get(['edgier_startup_pinned_urls']);
  if (Array.isArray(local.edgier_startup_pinned_urls)) {
    return local.edgier_startup_pinned_urls;
  }
  try {
    const sysRes = await apiFetch('/v1/system/startup');
    if (sysRes.ok && Array.isArray(sysRes.data?.startup_pinned_urls) && sysRes.data.startup_pinned_urls.length > 0) {
      await chrome.storage.local.set({ edgier_startup_pinned_urls: sysRes.data.startup_pinned_urls });
      return sysRes.data.startup_pinned_urls;
    }
  } catch {
    // Fallback to defaults when shield is unreachable
  }
  await chrome.storage.local.set({ edgier_startup_pinned_urls: DEFAULT_STARTUP_PINNED_URLS });
  return DEFAULT_STARTUP_PINNED_URLS;
}

async function waitForTabLoadOrTimeout(tabId, timeoutMs = 4500) {
  if (typeof tabId !== 'number' || !chrome.tabs?.onUpdated) {
    await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 500)));
    return;
  }
  const current = await chrome.tabs.get?.(tabId).catch(() => null);
  if (!current || (current.status === 'complete' && !current.discarded)) {
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { chrome.tabs.onUpdated.removeListener(onUpd); } catch {}
      try { chrome.tabs.onRemoved?.removeListener(onRem); } catch {}
      resolve();
    };
    const onUpd = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === 'complete') finish();
    };
    const onRem = (id) => {
      if (id === tabId) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.onRemoved?.addListener(onRem);
  });
}

async function waitForBrowserAndActiveTabReady({ maxWaitMs = 3500, settleMs = 400 } = {}) {
  if (!chrome.tabs?.query) return;
  try {
    // Allow session restore to attach the active window briefly if SW started before tabs appeared
    let activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    if (!activeTabs.length) {
      await new Promise((r) => setTimeout(r, 350));
      activeTabs = await chrome.tabs.query({ active: true }).catch(() => []);
    }
    const primary = activeTabs.find((t) => !t.incognito) || activeTabs[0];
    if (primary && typeof primary.id === 'number' && primary.status !== 'complete') {
      await waitForTabLoadOrTimeout(primary.id, maxWaitMs);
    }
    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs));
    }
  } catch {
    // Never block Phase 2 preload on transient window errors
  }
}

// Background work only. Never force-discard, unpin or navigate a live page.
const PIN_RETRY = 'edgia-pinned-memory-retry';
let pinnedWakeJob = null;
let wakeRequested = false;

export function canWakePinned(memory, recovering = false) {
  if (!Number.isFinite(memory?.ramMiB) || !Number.isFinite(memory?.commitMiB)) return false;
  return memory.ramMiB >= (recovering ? 12288 : 10240)
    && memory.commitMiB >= (recovering ? 8192 : 6144);
}

async function retryPinnedLater() {
  if (!(await chrome.alarms.get(PIN_RETRY))) {
    await chrome.alarms.create(PIN_RETRY, { delayInMinutes: 1 });
  }
}

async function allowPinnedWake() {
  let snapshot;
  try {
    const reply = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
      op: 'memory.status', id: crypto.randomUUID(), payload: {}
    });
    if (reply?.ok) snapshot = reply.data;
  } catch { /* Native host not ready. Leave the page unloaded. */ }
  const recovering = (await chrome.storage.session.get('pinWakePaused')).pinWakePaused === true;
  const allow = canWakePinned(snapshot, recovering);
  if (recovering === allow) await chrome.storage.session.set({ pinWakePaused: !allow });
  if (!allow) await retryPinnedLater();
  return allow;
}

export function runControlledPinnedPreloadQueue() {
  wakeRequested = true;
  if (!pinnedWakeJob) {
    pinnedWakeJob = drainPinnedQueue().catch(() => retryPinnedLater()).finally(() => {
      pinnedWakeJob = null;
      if (wakeRequested) runControlledPinnedPreloadQueue();
    });
  }
  return pinnedWakeJob;
}

async function drainPinnedQueue() {
  wakeRequested = false;
  const queue = selectPinnedTabsForPreload(await chrome.tabs.query({ pinned: true }));
  for (const candidate of queue) {
    const last = pinnedTabLastWakeAt.get(candidate.id);
    if (last && Date.now() - last < PINNED_WAKE_COOLDOWN_MS) {
      await retryPinnedLater();
      continue;
    }
    if (!(await allowPinnedWake())) return;
    // The user may have selected, closed or unpinned it while the host replied.
    const fresh = await chrome.tabs.get(candidate.id).catch(() => null);
    if (!shouldEagerLoadPinnedTab(fresh)) continue;
    pinnedTabLastWakeAt.set(fresh.id, Date.now());
    await chrome.tabs.reload(fresh.id);
    await waitForTabLoadOrTimeout(fresh.id, 4500);
  }
}

function schedulePhase2PinnedPreload() {
  if (phase2PinnedPreloadPromise) return phase2PinnedPreloadPromise;
  phase2PinnedPreloadPromise = (async () => {
    // Phase 1: Wait until Edgia shell & active tab have finished loading first
    await waitForBrowserAndActiveTabReady({ maxWaitMs: 3500, settleMs: 400 });
    const currentTabs = await chrome.tabs?.query?.({}).catch(() => []);
    if (isBlankWindowLaunch(currentTabs)) {
      phase2PinnedPreloadStarted = true;
      return;
    }
    phase2PinnedPreloadStarted = true;
    // Phase 2: Load unloaded pinned tabs cleanly one at a time in the background
    await protectPinnedTabsInMemory({ preloadUnloaded: true });
    // One gentle follow-up pass for secondary windows restored slightly later
    setTimeout(() => {
      protectPinnedTabsInMemory({ preloadUnloaded: true }).catch(() => {});
    }, 1500);
  })().catch(() => {});
  return phase2PinnedPreloadPromise;
}

async function protectPinnedTabsInMemory({ preloadUnloaded = false } = {}) {
  if (!chrome.tabs?.query) return 0;
  let protectedCount = 0;
  try {
    const tabs = await chrome.tabs.query({ pinned: true });
    const preconnectUrls = [];
    for (const t of tabs) {
      if (t.incognito) continue;
      protectedCount += 1;
      if (t.id) {
        knownPinnedTabIds.add(t.id);
        if (t.autoDiscardable !== false) {
          await chrome.tabs.update?.(t.id, { autoDiscardable: false })?.catch?.(() => {});
        }
        const u = String(t.pendingUrl || t.url || '').trim();
        if (!shouldEagerLoadPinnedTab(t) && /^https?:\/\//i.test(u)) preconnectUrls.push(u);
      }
    }
    if (preconnectUrls.length > 0 && !preloadUnloaded) {
      apiFetch('/v1/preconnect', { method: 'POST', body: { urls: preconnectUrls } }).catch(() => {});
    }
    if (preloadUnloaded) {
      await runControlledPinnedPreloadQueue();
    }
  } catch {
    // Ignore window teardown races
  }
  return protectedCount;
}

async function ensureStartupPinnedTabs({ openMissing = false } = {}) {
  const urls = await getStartupPinnedUrls();
  if (urls.length > 0) {
    apiFetch('/v1/preconnect', { method: 'POST', body: { urls } }).catch(() => {});
  }
  let opened = 0;
  if (openMissing && urls.length > 0 && chrome.tabs?.query) {
    try {
      const allTabs = await chrome.tabs.query({});
      if (isBlankWindowLaunch(allTabs)) {
        return { count: urls.length, opened: 0, protectedCount: 0 };
      }
      const normalWin = (await chrome.windows?.getAll?.({ windowTypes: ['normal'] }))?.find((w) => !w.incognito);
      const winId = normalWin?.id ?? allTabs.find((t) => !t.incognito)?.windowId;
      const missing = computeMissingStartupPinnedUrls(allTabs, urls);
      for (const url of missing) {
        const created = await chrome.tabs.create({
          windowId: winId,
          url,
          pinned: true,
          active: false
        }).catch(() => null);
        if (created?.id) {
          opened += 1;
          await chrome.tabs.update(created.id, { autoDiscardable: false }).catch(() => {});
        }
      }
    } catch {
      // Ignore startup window lookup errors
    }
  }
  const protectedCount = await protectPinnedTabsInMemory({ preloadUnloaded: phase2PinnedPreloadStarted });
  return { count: urls.length, opened, protectedCount };
}

async function reinjectNavGuardIntoOpenTabs() {
  if (!chrome.tabs?.query || !chrome.scripting?.executeScript) return 0;
  let injected = 0;
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (!t.id || !/^https?:\/\//i.test(String(t.url || ''))) continue;
      await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true },
        files: ['content/nav-guard-bridge.js'],
        world: 'ISOLATED'
      }).catch(() => {});
      await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true },
        files: ['content/nav-guard-main.js'],
        world: 'MAIN'
      }).catch(() => {});
      injected += 1;
    }
  } catch {
    // Ignore tab/script query errors
  }
  return injected;
}

async function getNavGuardConfig() {
  const local = await chrome.storage.local.get([
    'edgier_nav_guard_enabled',
    'edgier_nav_guard_allowlist',
    'edgier_nav_guard_denylist'
  ]);
  return {
    enabled: local.edgier_nav_guard_enabled !== false,
    allowlist: Array.isArray(local.edgier_nav_guard_allowlist)
      ? local.edgier_nav_guard_allowlist
      : [],
    denylist: Array.isArray(local.edgier_nav_guard_denylist)
      ? local.edgier_nav_guard_denylist
      : []
  };
}

async function handlePickedMedia(msg) {
  const mediaType = msg.mediaType === 'image' ? 'image' : 'video';
  const referer = String(msg.referer || msg.pageUrl || '');
  let pageHost = '';
  try {
    pageHost = new URL(msg.pageUrl || referer || 'http://localhost/').hostname.toLowerCase();
  } catch {}

  if (mediaType === 'image') {
    if (!msg.src || !/^https?:\/\//i.test(msg.src)) {
      return { ok: false, error: 'Only http/https images are supported via Shield.' };
    }
    const dl = await apiFetch('/v1/media/download', {
      method: 'POST',
      body: {
        url: msg.src,
        referer,
        kind: 'image'
      }
    });
    return {
      ok: Boolean(dl.ok),
      job: dl.data?.job || null,
      error: dl.ok ? null : (dl.data?.error || dl.error || 'Image download failed')
    };
  }

  const detPath = pageHost
    ? `/v1/media/detected?host=${encodeURIComponent(pageHost)}`
    : '/v1/media/detected';
  const detRes = await apiFetch(detPath);
  const items = Array.isArray(detRes.data?.items) ? detRes.data.items : [];

  if (msg.src && !msg.isBlob && /^https?:\/\//i.test(msg.src)) {
    const exact = items.find((i) => i.url === msg.src);
    if (exact?.drm) {
      return { ok: false, error: 'DRM-protected video cannot be downloaded.' };
    }
    const body = exact
      ? { media_id: exact.id, referer }
      : { url: msg.src, referer };
    const dl = await apiFetch('/v1/media/download', { method: 'POST', body });
    return {
      ok: Boolean(dl.ok),
      job: dl.data?.job || null,
      error: dl.ok ? null : (dl.data?.error || dl.error || 'Video download failed')
    };
  }

  const hostMatches = items.filter((i) => {
    if (!pageHost) return true;
    const h = String(i.host || '').toLowerCase();
    return h === pageHost || h.endsWith(`.${pageHost}`) || pageHost.endsWith(`.${h}`);
  });
  const candidates = hostMatches.length > 0 ? hostMatches : items;
  const nonDrm = candidates.filter((i) => !i.drm);
  if (nonDrm.length === 0) {
    if (candidates.some((i) => i.drm)) {
      return { ok: false, error: 'DRM-protected video cannot be downloaded.' };
    }
    return {
      ok: false,
      error: 'No captured stream for this blob player yet. Play it for 2s and retry.'
    };
  }

  const chosen =
    nonDrm.find((i) => i.kind === 'hls') ||
    nonDrm[0];
  const dl = await apiFetch('/v1/media/download', {
    method: 'POST',
    body: { media_id: chosen.id, referer }
  });
  return {
    ok: Boolean(dl.ok),
    job: dl.data?.job || null,
    error: dl.ok ? null : (dl.data?.error || dl.error || 'Video download failed')
  };
}

async function openStudioWindow(mode = 'record') {
  const targetUrl = chrome.runtime.getURL(`recorder/recorder.html?mode=${encodeURIComponent(mode)}`);
  const baseUrl = chrome.runtime.getURL('recorder/recorder.html');
  try {
    const existingTabs = await chrome.tabs.query({ url: `${baseUrl}*` });
    if (existingTabs.length > 0 && existingTabs[0].windowId) {
      await chrome.tabs.update(existingTabs[0].id, { url: targetUrl, active: true });
      await chrome.windows.update(existingTabs[0].windowId, { focused: true });
      return existingTabs[0].windowId;
    }
  } catch {
    // Open fresh window
  }
  const win = await chrome.windows.create({
    url: targetUrl,
    type: 'popup',
    width: 460,
    height: 580
  });
  return win?.id || null;
}

async function captureFullPageTab(tab) {
  if (!tab?.id || !tab?.windowId) throw new Error('No active tab');
  const [{ result: metrics }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => ({
      scrollHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
      dpr: window.devicePixelRatio || 1,
      origX: window.scrollX,
      origY: window.scrollY
    })
  });
  const step = Math.max(200, metrics.viewportHeight - 40);
  const maxSlices = 16;
  const slices = [];
  let y = 0;
  for (let i = 0; i < maxSlices; i++) {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (scrollY) => window.scrollTo(0, scrollY),
      args: [y]
    });
    await new Promise((r) => setTimeout(r, 320));
    const [{ result: actualY }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.scrollY
    });
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    slices.push({ y: actualY, dataUrl });
    if (actualY + metrics.viewportHeight >= metrics.scrollHeight - 2) break;
    const nextY = y + step;
    if (nextY >= metrics.scrollHeight) break;
    y = nextY;
  }
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: (ox, oy) => window.scrollTo(ox, oy),
    args: [metrics.origX, metrics.origY]
  });
  await chrome.storage.session.set({
    edgier_pending_capture: {
      kind: 'fullpage',
      slices,
      fullHeight: metrics.scrollHeight,
      viewportHeight: metrics.viewportHeight,
      viewportWidth: metrics.viewportWidth,
      dpr: metrics.dpr,
      title: tab.title || '',
      ts: Date.now()
    }
  });
  await openStudioWindow('shot');
  return slices.length;
}

// --- Shield <-> Extension Agent SSE Command Bridge ---

let agentBridgeRunning = false;
let agentBridgeTimer = null;
let agentBridgeBackoffMs = 2000;

async function resolveAgentTargetTabId(explicitTabId) {
  if (typeof explicitTabId === 'number' && Number.isFinite(explicitTabId)) {
    return explicitTabId;
  }
  const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (active && active[0]?.id) return active[0].id;
  const anyActive = await chrome.tabs.query({ active: true }).catch(() => []);
  return anyActive?.[0]?.id || null;
}

async function sendMessageWithAgentInject(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ['content/agent-dom.js']
    });
    return await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  }
}

async function executeAgentCommand(cmd) {
  const op = String(cmd?.op || '');
  const payload = cmd?.payload && typeof cmd.payload === 'object' ? cmd.payload : {};

  if (op === 'tabs.list') {
    const tabs = await chrome.tabs.query({});
    return {
      ok: true,
      data: {
        tabs: tabs.map((t) => ({
          tabId: t.id,
          windowId: t.windowId,
          active: Boolean(t.active),
          pinned: Boolean(t.pinned),
          incognito: Boolean(t.incognito),
          title: t.title || '',
          url: t.url || ''
        }))
      }
    };
  }

  if (op === 'tab.snapshot') {
    const tabId = await resolveAgentTargetTabId(payload.tab_id);
    if (!tabId) return { ok: false, error: 'No active browser tab found' };
    const snap = await sendMessageWithAgentInject(tabId, {
      type: 'EDGIER_AGENT_SNAPSHOT',
      options: {
        maxElements: payload.max_elements,
        maxMarkdownChars: payload.max_markdown_chars,
        showMarkers: Boolean(payload.show_markers)
      }
    });
    if (!snap || snap.ok === false) {
      return { ok: false, error: snap?.error || 'Snapshot failed' };
    }
    return { ok: true, data: { tabId, ...snap } };
  }

  if (op === 'tab.act') {
    const action = String(payload.action || '').toLowerCase();
    if (action === 'navigate') {
      const url = String(payload.url || '').trim();
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return { ok: false, error: 'Invalid navigation URL' };
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'Only http:// and https:// URLs are allowed' };
      }
      const tabId = await resolveAgentTargetTabId(payload.tab_id);
      if (!tabId) return { ok: false, error: 'No target tab found' };
      await chrome.tabs.update(tabId, { url: parsed.href });
      return { ok: true, data: { action: 'navigate', tabId, url: parsed.href } };
    }

    if (action === 'new_tab') {
      const url = String(payload.url || '').trim();
      let targetUrl = 'about:blank';
      if (url) {
        let parsed;
        try {
          parsed = new URL(url);
        } catch {
          return { ok: false, error: 'Invalid URL for new_tab' };
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { ok: false, error: 'Only http:// and https:// URLs are allowed' };
        }
        targetUrl = parsed.href;
      }
      const created = await chrome.tabs.create({ url: targetUrl, active: payload.active !== false });
      return { ok: true, data: { action: 'new_tab', tabId: created.id, url: targetUrl } };
    }

    const tabId = await resolveAgentTargetTabId(payload.tab_id);
    if (!tabId) return { ok: false, error: 'No active browser tab found' };
    const res = await sendMessageWithAgentInject(tabId, {
      type: 'EDGIER_AGENT_ACT',
      payload
    });
    if (!res) return { ok: false, error: 'No response from page agent' };
    return { ok: Boolean(res.ok), data: res, error: res.ok ? null : (res.error || 'Action failed') };
  }

  return { ok: false, error: `Unknown bridge op: ${op}` };
}

function scheduleAgentBridgeReconnect() {
  if (agentBridgeTimer) return;
  const delay = agentBridgeBackoffMs;
  agentBridgeBackoffMs = Math.min(30000, Math.round(agentBridgeBackoffMs * 1.6));
  agentBridgeTimer = setTimeout(() => {
    agentBridgeTimer = null;
    startAgentCommandBridge();
  }, delay);
}

async function startAgentCommandBridge() {
  if (agentBridgeRunning) return;
  const { apiBase, token } = await getBridgeState();
  if (!token) {
    scheduleAgentBridgeReconnect();
    return;
  }

  agentBridgeRunning = true;
  try {
    const resp = await fetch(`${apiBase}/v1/agent/commands/stream`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`HTTP ${resp.status}`);
    }
    agentBridgeBackoffMs = 2000;
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const frames = buf.split(/\r?\n\r?\n/);
      buf = frames.pop() || '';
      for (const frame of frames) {
        const dataLines = frame
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim());
        if (!dataLines.length) continue;
        const raw = dataLines.join('\n');
        let msg = null;
        try {
          msg = JSON.parse(raw);
        } catch {
          continue;
        }
        if (!msg || !msg.id || !msg.op) continue;
        executeAgentCommand(msg)
          .catch((err) => ({ ok: false, error: err?.message || 'Agent command failed' }))
          .then((result) => apiFetch(`/v1/agent/commands/${encodeURIComponent(msg.id)}/result`, {
            method: 'POST',
            body: result
          }))
          .catch(() => {});
      }
    }
  } catch {
    // Reconnect quietly when Shield restarts or offline
  } finally {
    agentBridgeRunning = false;
    scheduleAgentBridgeReconnect();
  }
}

// === Encrypted InPrivate Login Persistence (Mechanism A) ===
// Hard isolation invariant: strictly reads/writes ONLY incognito cookie stores (never storeId "0").
const inPrivateOptedInOrigins = new Set();
const inPrivateSnapshotTimers = new Map();
let lastKnownIncognitoStoreId = null;

function normalizeHttpOrigin(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

export async function getIncognitoCookieStoreId(preferredTabId = null) {
  if (!chrome?.cookies?.getAllCookieStores) return null;
  try {
    const stores = await chrome.cookies.getAllCookieStores();
    if (typeof preferredTabId === 'number') {
      const tab = await chrome.tabs.get(preferredTabId).catch(() => null);
      if (tab?.incognito) {
        const match = stores.find((s) => Array.isArray(s.tabIds) && s.tabIds.includes(preferredTabId));
        if (match && match.id !== '0') {
          lastKnownIncognitoStoreId = match.id;
          return match.id;
        }
      }
    }
    for (const store of stores) {
      if (!store || store.id === '0') continue;
      if (!Array.isArray(store.tabIds) || store.tabIds.length === 0) continue;
      const firstTab = await chrome.tabs.get(store.tabIds[0]).catch(() => null);
      if (firstTab?.incognito) {
        lastKnownIncognitoStoreId = store.id;
        return store.id;
      }
    }
  } catch {}
  return null;
}

async function captureIncognitoCookiesForOrigin(origin, storeId) {
  if (!storeId || storeId === '0') return [];
  const rawCookies = await chrome.cookies.getAll({ url: origin, storeId }).catch(() => []);
  return rawCookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || '/',
    secure: Boolean(c.secure),
    http_only: Boolean(c.httpOnly),
    same_site: c.sameSite || null,
    expiration_date: typeof c.expirationDate === 'number' ? c.expirationDate : null,
    host_only: Boolean(c.hostOnly)
  }));
}

function scheduleInPrivateSnapshot(origin) {
  const existing = inPrivateSnapshotTimers.get(origin);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(async () => {
    inPrivateSnapshotTimers.delete(origin);
    if (!inPrivateOptedInOrigins.has(origin)) return;
    const storeId = await getIncognitoCookieStoreId();
    if (!storeId || storeId === '0') return;
    const cookies = await captureIncognitoCookiesForOrigin(origin, storeId);
    if (!cookies.length) return;
    await apiFetch('/v1/inprivate/sessions/save', {
      method: 'POST',
      body: { origin, cookies }
    }).catch(() => {});
  }, 1500);
  inPrivateSnapshotTimers.set(origin, timer);
}

async function replayIncognitoSessions(sessions, storeId) {
  if (!storeId || storeId === '0' || !Array.isArray(sessions)) return 0;
  let restoredCookies = 0;
  for (const site of sessions) {
    const origin = normalizeHttpOrigin(site?.origin);
    if (!origin || !Array.isArray(site?.cookies)) continue;
    inPrivateOptedInOrigins.add(origin);
    for (const c of site.cookies) {
      if (!c || !c.name) continue;
      const details = {
        url: origin,
        name: c.name,
        value: String(c.value ?? ''),
        path: c.path || '/',
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.http_only),
        storeId
      };
      if (!c.host_only && c.domain && !String(c.name).startsWith('__Host-')) {
        details.domain = c.domain;
      }
      if (c.same_site && ['no_restriction', 'lax', 'strict', 'unspecified'].includes(c.same_site)) {
        details.sameSite = c.same_site;
      }
      if (typeof c.expiration_date === 'number' && Number.isFinite(c.expiration_date)) {
        details.expirationDate = c.expiration_date;
      }
      try {
        await chrome.cookies.set(details);
        restoredCookies++;
      } catch {
        // Ignore single malformed/expired cookie
      }
    }
  }
  return restoredCookies;
}

async function unlockAndRestoreInPrivateSessions(passphrase = null) {
  const storeId = await getIncognitoCookieStoreId();
  if (!storeId || storeId === '0') {
    return { ok: false, error: 'No active InPrivate window' };
  }
  const unlockRes = await apiFetch('/v1/inprivate/sessions/unlock', {
    method: 'POST',
    body: passphrase ? { passphrase } : {}
  });
  if (!unlockRes?.ok) {
    return { ok: false, error: unlockRes?.data?.error || 'Store locked' };
  }
  const restoreRes = await apiFetch('/v1/inprivate/sessions/restore');
  if (!restoreRes?.ok || !restoreRes.data?.ok) {
    return { ok: false, error: restoreRes?.data?.error || 'Restore failed' };
  }
  const sessions = restoreRes.data.sessions || [];
  const restoredCookies = await replayIncognitoSessions(sessions, storeId);
  return { ok: true, siteCount: sessions.length, restoredCookies };
}

async function lockInPrivateSessionStore() {
  inPrivateOptedInOrigins.clear();
  for (const t of inPrivateSnapshotTimers.values()) clearTimeout(t);
  inPrivateSnapshotTimers.clear();
  lastKnownIncognitoStoreId = null;
  await apiFetch('/v1/inprivate/sessions/lock', { method: 'POST' }).catch(() => {});
}

async function getInPrivateSessionUiStatus(tabId, rawOrigin) {
  const tab = typeof tabId === 'number' ? await chrome.tabs.get(tabId).catch(() => null) : null;
  if (!tab?.incognito) {
    return { ok: true, inPrivate: false, locked: true, siteSaved: false, siteCount: 0, sites: [] };
  }
  const origin = normalizeHttpOrigin(rawOrigin || tab.url);
  await getIncognitoCookieStoreId(tab.id);
  const stRes = await apiFetch('/v1/inprivate/sessions/status');
  if (!stRes?.ok || !stRes.data) {
    return { ok: false, inPrivate: true, error: 'Shield offline' };
  }
  const st = stRes.data;
  if (!st.locked && Array.isArray(st.sites)) {
    inPrivateOptedInOrigins.clear();
    for (const s of st.sites) {
      if (s?.origin) inPrivateOptedInOrigins.add(s.origin.toLowerCase());
    }
  }
  const siteSaved = Boolean(origin && !st.locked && (st.sites || []).some((s) => s.origin === origin));
  return {
    ok: true,
    inPrivate: true,
    origin,
    initialized: Boolean(st.initialized),
    locked: Boolean(st.locked),
    siteSaved,
    siteCount: Number(st.site_count || 0),
    sites: st.sites || []
  };
}

async function toggleInPrivateSiteSession(tabId, rawOrigin, enable, passphrase = null) {
  const tab = typeof tabId === 'number' ? await chrome.tabs.get(tabId).catch(() => null) : null;
  if (!tab?.incognito) {
    return { ok: false, error: 'Only available in InPrivate windows' };
  }
  const origin = normalizeHttpOrigin(rawOrigin || tab.url);
  if (!origin) return { ok: false, error: 'Open an http(s) site first' };
  const storeId = await getIncognitoCookieStoreId(tab.id);
  if (!storeId || storeId === '0') {
    return { ok: false, error: 'Incognito cookie store unavailable' };
  }

  // Ensure store is unlocked first
  const stRes = await apiFetch('/v1/inprivate/sessions/status');
  if (stRes?.ok && stRes.data?.locked) {
    const unlockRes = await apiFetch('/v1/inprivate/sessions/unlock', {
      method: 'POST',
      body: passphrase ? { passphrase } : {}
    });
    if (!unlockRes?.ok) {
      return { ok: false, error: unlockRes?.data?.error || 'Unlock required' };
    }
  }

  if (enable) {
    const cookies = await captureIncognitoCookiesForOrigin(origin, storeId);
    const saveRes = await apiFetch('/v1/inprivate/sessions/save', {
      method: 'POST',
      body: { origin, cookies }
    });
    if (!saveRes?.ok) {
      return { ok: false, error: saveRes?.data?.error || 'Save failed' };
    }
    inPrivateOptedInOrigins.add(origin);
    return { ok: true, enabled: true, cookieCount: cookies.length };
  } else {
    inPrivateOptedInOrigins.delete(origin);
    await apiFetch('/v1/inprivate/sessions/delete', {
      method: 'POST',
      body: { origin }
    });
    return { ok: true, enabled: false };
  }
}

async function clearAllInPrivateSessions() {
  inPrivateOptedInOrigins.clear();
  for (const t of inPrivateSnapshotTimers.values()) clearTimeout(t);
  inPrivateSnapshotTimers.clear();
  const res = await apiFetch('/v1/inprivate/sessions/clear', { method: 'POST' });
  return { ok: Boolean(res?.ok) };
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.webNavigation) {
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'session' && (changes.auth_token || changes.token)) {
      agentBridgeBackoffMs = 2000;
      startAgentCommandBridge();
    }
  });
  registerServiceWorkerListeners();
}

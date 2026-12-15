import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  normalizeSiteKey,
  resolveSiteLevel,
  siteCapabilities
} from '../shared/site-profile.js';
import {
  SEARCH_ENGINES,
  TEXTURE_PRESETS,
  DEFAULT_NEWTAB_SETTINGS,
  normalizeHexColor,
  isSafeHttpUrl,
  isSafeImageSource,
  normalizeNewTabSettings,
  computeHexLuminance,
  isLightColor,
  getSearchPlaceholder,
  resolveSearchTarget,
  buildBackgroundStyles
} from '../shared/newtab-settings.js';
import {
  computeGoogleAuthUserRedirect,
  computeMissingStartupPinnedUrls,
  shouldAutoPersistPinnedSet,
  shouldEagerLoadPinnedTab,
  selectPinnedTabsForPreload,
  isBlankWindowLaunch,
  isGoogleMeetCallUrl,
  isTrackerCookie,
  evaluateBackgroundInPrivateTab,
  shouldPromptWindowIsolation,
  shouldPrivateLockEngage,
  computeAggregateVideoQosState,
  canTabPreloadHeroVideo
} from '../background/service-worker.js';

const require = createRequire(import.meta.url);
const {
  compileSelector,
  isVolatileClass,
  isVolatileId,
  buildHeuristicZapRule
} = require('../content/zap-picker.js');
const {
  pickBestQualityHeight,
  pickBestYouTubeQuality,
  parseHeightHint,
  pickBestLevelIndex,
  findBufferedGapJumpTarget,
  findInitialStartGapTarget,
  applyJitterResilientHlsConfig,
  isManagedAdaptivePlatformHost,
  shouldPromoteDedicatedIframePreload,
  shouldPrimeHeroVideoPreload,
  shouldCapPausedPreload,
  shouldPreservePreloadedSource,
  shouldSkipRedundantInitialLoad,
  findBufferedStallNudgeTarget,
  shouldUseExternalStallRecovery
} = require('../content/video-quality-main.js');
const { evaluateNavAction } = require('../content/nav-guard-main.js');
const {
  normalizeWindowFullscreenMode,
  isWindowTiled,
  shouldUseWindowFullscreen,
  pickPlayerContainer
} = require('../content/window-fullscreen-main.js');
const { buildOnlyLightCss, buildVideoPlayerControlsFixCss, hostMatchesPattern, isProtectedControlSelector } = require('../content/dark-exclude.js');
const {
  parseCssColor,
  rgbToOklch,
  oklchToRgb,
  contrastRatio,
  blendRgbaOverBg,
  ensureReadableForeground,
  isColorAlreadyDark,
  isChromaticGradient,
  isDarkNeutralInk,
  transformSurfaceColor,
  transformForegroundColor,
  transformBorderColor,
  transformShadowValue,
  transformCssValue,
  inferCustomPropRole
} = require('../content/dark-color-engine.js');
const { hasCmpClassOrId, isOnlyAdLabelText, isRealtimeAppHost } = require('../content/cosmetic-and-cookies.js');
import {
  shouldCloseOnActionClick,
  evaluateActionClick,
  selectOtherUnpinnedTabs,
  selectTabsBelowUnpinned,
  selectAllUnpinnedTabs
} from '../../extension-close-tab/background.js';
const {
  classifyGesture,
  stripTrackingParams,
  getSelectedText,
  extractTargetCopyText
} = require('../content/gestures-and-menu.js');
const { pruneYouTubeAds } = require('../content/youtube-adblock-main.js');
const {
  normalizeWhitespace,
  isConsequentialLabel,
  sanitizeElementValue,
  inferSemanticRole,
  buildFormManifestFromDescriptors
} = require('../content/agent-dom.js');

const BASE_GOOGLE_CFG = {
  enabled: true,
  defaultEmail: 'personal@gmail.com',
  services: {
    'mail.google.com': 'work@company.com',
    'drive.google.com': ''
  },
  customHosts: {
    'mock-google.test.local': 'test@edgier.local',
    '127.0.0.1:19876': ''
  }
};

test('Google Pinner: rewrites bare Google URLs and preserves params & hash', () => {
  const mail = computeGoogleAuthUserRedirect('https://mail.google.com/mail/#inbox', BASE_GOOGLE_CFG);
  assert.equal(mail, 'https://mail.google.com/mail/?authuser=work%40company.com#inbox');

  const drive = computeGoogleAuthUserRedirect('https://drive.google.com/drive/my-drive?usp=sharing#top', BASE_GOOGLE_CFG);
  assert.equal(drive, 'https://drive.google.com/drive/my-drive?usp=sharing&authuser=personal%40gmail.com#top');

  const yt = computeGoogleAuthUserRedirect('https://www.youtube.com/watch?v=dQw4w9WgXcQ', BASE_GOOGLE_CFG);
  assert.equal(yt, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&authuser=personal%40gmail.com');

  const custom = computeGoogleAuthUserRedirect('http://mock-google.test.local/inbox?tab=1', BASE_GOOGLE_CFG);
  assert.equal(custom, 'http://mock-google.test.local/inbox?tab=1&authuser=test%40edgier.local');

  const customPort = computeGoogleAuthUserRedirect('http://127.0.0.1:19876/app', BASE_GOOGLE_CFG);
  assert.equal(customPort, 'http://127.0.0.1:19876/app?authuser=personal%40gmail.com');
});

test('Google Pinner: loop-guard skips authuser=, /u/N/, accounts.google.com, and auth flows', () => {
  const skipUrls = [
    'https://mail.google.com/mail/?authuser=work@company.com',
    'https://mail.google.com/mail/u/0/#inbox',
    'https://drive.google.com/drive/u/2/my-drive',
    'https://accounts.google.com/ServiceLogin?continue=https://mail.google.com/',
    'https://mail.google.com/AccountChooser?continue=https://mail.google.com/',
    'https://www.google.com/o/oauth2/v2/auth?client_id=123',
    'https://mail.google.com/ServiceLogin',
    'https://mail.google.com/Logout',
    'https://www.youtube.com/signin?action_handle_signin=true',
    'https://www.youtube.com/channel_switcher',
    'https://accounts.youtube.com/accounts/SetSID',
    'https://consent.youtube.com/m',
    'https://example.com/path',
    'chrome://settings'
  ];

  for (const url of skipUrls) {
    assert.equal(
      computeGoogleAuthUserRedirect(url, BASE_GOOGLE_CFG),
      null,
      `Expected null (skip) for ${url}`
    );
  }

  assert.equal(
    computeGoogleAuthUserRedirect('https://mail.google.com/', { ...BASE_GOOGLE_CFG, enabled: false }),
    null
  );
});

test('Cookie Hybrid: drops only non-httpOnly tracker/consent cookies and preserves auth cookies', () => {
  assert.equal(isTrackerCookie({ name: 'OptanonConsent', httpOnly: false }), true);
  assert.equal(isTrackerCookie({ name: 'CookieConsent', httpOnly: false }), true);
  assert.equal(isTrackerCookie({ name: 'euconsent-v2', httpOnly: false }), true);
  assert.equal(isTrackerCookie({ name: '_ga', httpOnly: false }), true);
  assert.equal(isTrackerCookie({ name: '_gid', httpOnly: false }), true);
  assert.equal(isTrackerCookie({ name: '_fbp', httpOnly: false }), true);
  assert.equal(isTrackerCookie({ name: '__utma', httpOnly: false }), true);
  assert.equal(isTrackerCookie({ name: '_clck', httpOnly: false }), true);
  assert.equal(isTrackerCookie({ name: '_clsk', httpOnly: false }), true);

  // Safety checks: never remove httpOnly or auth/session cookies
  assert.equal(isTrackerCookie({ name: '_ga', httpOnly: true }), false);
  assert.equal(isTrackerCookie({ name: 'session_auth', httpOnly: false }), false);
  assert.equal(isTrackerCookie({ name: 'SID', httpOnly: false }), false);
  assert.equal(isTrackerCookie({ name: 'HSID', httpOnly: true }), false);
  assert.equal(isTrackerCookie({ name: 'SSID', httpOnly: true }), false);
  assert.equal(isTrackerCookie({ name: 'sessionid', httpOnly: false }), false);
  assert.equal(isTrackerCookie({ name: 'token', httpOnly: false }), false);
});

test('Zap Picker: strips volatile CSS-in-JS hashes and builds durable selectors', () => {
  assert.equal(isVolatileClass('css-1x9abc'), true);
  assert.equal(isVolatileClass('sc-bdVaJa'), true);
  assert.equal(isVolatileClass('card_9f8e7d'), true);
  assert.equal(isVolatileClass('_a1b2c3'), true);
  assert.equal(isVolatileClass('newsletter-modal'), false);

  assert.equal(isVolatileId('css-12345'), true);
  assert.equal(isVolatileId(':r0:'), true);
  assert.equal(isVolatileId('promo-overlay'), false);

  const s1 = compileSelector({
    tag: 'div',
    id: 'promo-overlay',
    classes: ['css-1a2b3c', 'sc-xyz123']
  });
  assert.equal(s1, '#promo-overlay');

  const s2 = compileSelector({
    tag: 'aside',
    id: 'css-volatile99',
    classes: ['newsletter-modal', 'css-9k8j7h', 'sc-bdVaJa', 'banner_deadbe'],
    attrs: { 'data-testid': 'signup-drawer' }
  });
  assert.equal(s2, 'aside.newsletter-modal[data-testid="signup-drawer"]');

  const s3 = compileSelector({
    tag: 'div',
    classes: ['_abc123def'],
    parent: {
      tag: 'section',
      id: 'feed-rail'
    }
  });
  assert.equal(s3, '#feed-rail > div');

  const rule = buildHeuristicZapRule({
    tag: 'div',
    classes: ['sponsored-card', 'css-887766']
  }, 'News.Example.com');
  assert.deepEqual(rule, {
    domain: 'news.example.com',
    selector: 'div.sponsored-card',
    rule_type: 'css',
    source: 'heuristic',
    enabled: true
  });
});

test('Video Quality: defaults to 1080p, falls back cleanly, and honors 0=Auto', () => {
  assert.equal(pickBestQualityHeight([2160, 1440, 1080, 720, 480], 1080), 1080);
  assert.equal(pickBestQualityHeight([720, 480, 360], 1080), 720);
  assert.equal(pickBestQualityHeight([2160, 1440], 1080), 1440);
  assert.equal(pickBestQualityHeight([2160, 1080, 720], 0), null);

  assert.equal(
    pickBestYouTubeQuality(['hd2160', 'hd1440', 'hd1080', 'hd720', 'large', 'auto'], 1080),
    'hd1080'
  );
  assert.equal(
    pickBestYouTubeQuality(['hd720', 'large', 'medium', 'auto'], 1080),
    'hd720'
  );
  assert.equal(pickBestYouTubeQuality(['hd1080', 'hd720'], 0), null);

  assert.equal(parseHeightHint('https://cdn.example.com/clip-1080p.mp4'), 1080);
  assert.equal(parseHeightHint('720p HD'), 720);

  // Generic hls.js / video.js / JWPlayer level index selection (1080p + bandwidth tie-break + hints)
  assert.equal(
    pickBestLevelIndex(
      [
        { height: 480, bitrate: 800000 },
        { height: 1080, bitrate: 4000000 },
        { height: 1080, bitrate: 6500000 },
        { height: 2160, bitrate: 14000000 }
      ],
      1080
    ),
    2
  );
  assert.equal(
    pickBestLevelIndex(
      [
        { label: 'Auto' },
        { label: '720p HD', url: ['https://cdn.example/720p.m3u8'] },
        { name: '1080p', bandwidth: 5000000 }
      ],
      1080
    ),
    2
  );
  assert.equal(
    pickBestLevelIndex([{ url: 'https://cdn.example/360p/v.m3u8' }, { url: 'https://cdn.example/720p/v.m3u8' }], 1080),
    1
  );
  assert.equal(pickBestLevelIndex([], 1080), -1);

  // Micro-gap stall recovery helper
  assert.equal(findBufferedGapJumpTarget(10.0, [[0, 10.01], [10.4, 35.0]]), 10.42);
  assert.equal(findBufferedGapJumpTarget(10.0, [[0, 10.0], [10.02, 25.0]]), 10.04);
  assert.equal(findBufferedGapJumpTarget(10.0, [[0, 25.0]]), null);
  assert.equal(findBufferedGapJumpTarget(10.0, [[15.0, 40.0]]), null);
  assert.equal(findBufferedGapJumpTarget(10.0, [[10.5, 10.7]]), null);

  // Buffered-stall decoder unstick nudge (when status bar shows loaded ahead yet video stalls)
  assert.equal(findBufferedStallNudgeTarget(10.0, [[0, 45.0]]), 10.08);
  assert.equal(findBufferedStallNudgeTarget(10.0, [[0, 10.5]]), null);
  assert.equal(findBufferedStallNudgeTarget(10.0, [[12.0, 40.0]]), null);
});

test('Meet QoS: detects active Google Meet call URLs and skips idle landing page', () => {
  assert.equal(isGoogleMeetCallUrl('https://meet.google.com/abc-defg-hij'), true);
  assert.equal(isGoogleMeetCallUrl('https://meet.google.com/abc-defg-hij?authuser=1'), true);
  assert.equal(isGoogleMeetCallUrl('https://meet.google.com/lookup/daily-standup'), true);
  assert.equal(isGoogleMeetCallUrl('https://meet.google.com/_meet/whoops'), true);

  assert.equal(isGoogleMeetCallUrl('https://meet.google.com/'), false);
  assert.equal(isGoogleMeetCallUrl('https://meet.google.com/landing'), false);
  assert.equal(isGoogleMeetCallUrl('https://calendar.google.com/calendar/u/0/r'), false);
  assert.equal(isGoogleMeetCallUrl('chrome://extensions'), false);
});

test('Navigation Guard: allows verified clicks, blocks click-hijacks & unverified InPrivate tabs, enforces allow/deny', () => {
  // Unverified cross-origin new tab in InPrivate blocks (shows actionable toast)
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: true,
      currentUrl: 'https://news.example.com/article',
      targetUrl: 'https://external.example.org/out',
      isNewTab: true,
      isTrusted: true,
      verifiedLinkClick: false,
      allowlist: [],
      denylist: []
    }),
    'block'
  );

  // Verified visible link / middle-click in InPrivate is allowed cleanly (Shield still checks reputation)
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: true,
      currentUrl: 'https://news.example.com/article',
      targetUrl: 'https://external.example.org/out',
      isNewTab: true,
      isTrusted: true,
      verifiedLinkClick: true,
      suspicious: false,
      allowlist: [],
      denylist: []
    }),
    'allow'
  );

  // Suspected hidden overlay / click-hijack is blocked EVEN in Normal mode with isTrusted=true
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://stream.example.com/watch',
      targetUrl: 'https://scam-pop.xyz/offer',
      isNewTab: true,
      isTrusted: true,
      suspicious: true,
      allowlist: [],
      denylist: []
    }),
    'block'
  );

  // Unsolicited background popup in InPrivate still blocks
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: true,
      currentUrl: 'https://news.example.com/article',
      targetUrl: 'https://adnetwork.evil/popup',
      isNewTab: true,
      isTrusted: false,
      allowlist: [],
      denylist: []
    }),
    'block'
  );

  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: true,
      currentUrl: 'https://news.example.com/article',
      targetUrl: 'https://redirect.evil/offer',
      isNewTab: false,
      isTrusted: false,
      allowlist: [],
      denylist: []
    }),
    'block'
  );

  // Unsolicited popup on untrusted site blocks in Normal mode (shows transparent toast)
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://news.example.com/article',
      targetUrl: 'https://adnetwork.evil/popup',
      isNewTab: true,
      isTrusted: false,
      allowlist: [],
      denylist: []
    }),
    'block'
  );

  // Intentional verified user click on _blank link allowed in Normal mode
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://news.example.com/article',
      targetUrl: 'https://external.example.org/out',
      isNewTab: true,
      isTrusted: true,
      suspicious: false,
      allowlist: [],
      denylist: []
    }),
    'allow'
  );

  // Google Calendar -> Join with Google Meet allowed in both Normal and InPrivate
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://calendar.google.com/calendar/u/0/r/week',
      targetUrl: 'https://meet.google.com/abc-defg-hij',
      isNewTab: true,
      isTrusted: false,
      allowlist: [],
      denylist: []
    }),
    'allow'
  );
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: true,
      currentUrl: 'https://calendar.google.com/calendar/u/0/r/week',
      targetUrl: 'https://meet.google.com/abc-defg-hij',
      isNewTab: true,
      isTrusted: true,
      allowlist: [],
      denylist: []
    }),
    'allow'
  );

  // Explicit Deny Always overrides even built-in trusted domains
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://calendar.google.com/calendar/u/0/r/week',
      targetUrl: 'https://meet.google.com/abc-defg-hij',
      isNewTab: true,
      isTrusted: true,
      allowlist: [],
      denylist: ['calendar.google.com']
    }),
    'block'
  );

  // Trusted workspace apps (Google Calendar, Meet, Zoom, etc.) allowed freely
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://calendar.google.com/calendar/u/0/r/week',
      targetUrl: 'https://external.example.org/meeting-link',
      isNewTab: true,
      isTrusted: false,
      allowlist: []
    }),
    'allow'
  );

  // Trusted link redirectors / shorteners (t.co, youtu.be, etc.) allowed in Normal & InPrivate
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: true,
      currentUrl: 'https://x.com/user/status/1',
      targetUrl: 'https://t.co/xyz',
      isNewTab: true,
      isTrusted: true,
      allowlist: []
    }),
    'allow'
  );
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://t.co/xyz',
      targetUrl: 'https://external.example.org/article',
      isNewTab: false,
      isTrusted: false,
      allowlist: []
    }),
    'allow'
  );
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: true,
      currentUrl: 'https://news.example.com/post',
      targetUrl: 'https://youtu.be/dQw4w9WgXcQ',
      isNewTab: true,
      isTrusted: true,
      allowlist: []
    }),
    'allow'
  );

  // Same-origin links and popups always allowed cleanly
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: true,
      currentUrl: 'https://news.example.com/article',
      targetUrl: 'https://news.example.com/page-2',
      isNewTab: true,
      isTrusted: false,
      allowlist: []
    }),
    'allow'
  );

  // Normal trusted same-tab link click allowed cleanly (e.g., search results)
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://duckduckgo.com/?q=test',
      targetUrl: 'https://wikipedia.org/wiki/Test',
      isNewTab: false,
      isTrusted: true,
      allowlist: []
    }),
    'allow'
  );

  // Allowlisted current host or disabled guard bypasses
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://news.example.com/article',
      targetUrl: 'https://external.example.org/out',
      isNewTab: true,
      isTrusted: true,
      allowlist: ['news.example.com']
    }),
    'allow'
  );
  assert.equal(
    evaluateNavAction({
      enabled: false,
      isPrivate: true,
      currentUrl: 'https://news.example.com/article',
      targetUrl: 'https://adnetwork.evil/popup',
      isNewTab: true,
      isTrusted: true,
      allowlist: []
    }),
    'allow'
  );

  // Trusted Google/YouTube SSO bounces are allowed even on programmatic redirects
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://www.youtube.com/',
      targetUrl: 'https://accounts.google.com/ServiceLogin?service=youtube',
      isNewTab: true,
      isTrusted: false,
      allowlist: []
    }),
    'allow'
  );
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: false,
      currentUrl: 'https://accounts.youtube.com/accounts/SetSID',
      targetUrl: 'https://www.youtube.com/',
      isNewTab: true,
      isTrusted: false,
      allowlist: []
    }),
    'allow'
  );

  // Blank / about:blank / javascript: popups in InPrivate on untrusted sites are blocked
  for (const blankTarget of ['', 'about:blank', 'javascript:void(0)']) {
    assert.equal(
      evaluateNavAction({
        enabled: true,
        isPrivate: true,
        currentUrl: 'https://untrusted-stream.example/watch',
        targetUrl: blankTarget,
        isNewTab: true,
        isTrusted: true,
        allowlist: [],
        denylist: []
      }),
      'block'
    );
  }
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: true,
      currentUrl: 'https://untrusted-stream.example/watch',
      targetUrl: 'about:blank',
      isNewTab: true,
      isTrusted: true,
      allowlist: ['untrusted-stream.example'],
      denylist: []
    }),
    'allow'
  );
  assert.equal(
    evaluateNavAction({
      enabled: true,
      isPrivate: true,
      currentUrl: 'https://calendar.google.com/calendar/u/0/r/week',
      targetUrl: 'about:blank',
      isNewTab: true,
      isTrusted: true,
      allowlist: [],
      denylist: []
    }),
    'allow'
  );
});

test('Background InPrivate Tab Guard: enforces hard-stop except internal/same-origin/trusted/allowlisted/permitted tabs', () => {
  for (const internalUrl of ['edge://newtab/', 'chrome://settings', 'chrome-extension://abc/options.html', 'about:newtab']) {
    assert.equal(
      evaluateBackgroundInPrivateTab({
        enabled: true,
        isPrivate: true,
        sourceUrl: 'https://untrusted.example/page',
        targetUrl: internalUrl,
        allowlist: [],
        denylist: [],
        hasPermit: false
      }),
      'allow'
    );
  }

  assert.equal(
    evaluateBackgroundInPrivateTab({
      enabled: true,
      isPrivate: true,
      sourceUrl: 'https://untrusted.example/page',
      targetUrl: 'https://untrusted.example/article2',
      allowlist: [],
      denylist: [],
      hasPermit: false
    }),
    'allow'
  );

  assert.equal(
    evaluateBackgroundInPrivateTab({
      enabled: true,
      isPrivate: true,
      sourceUrl: 'https://calendar.google.com/calendar/u/0/r',
      targetUrl: 'https://meet.google.com/abc-defg-hij',
      allowlist: [],
      denylist: [],
      hasPermit: false
    }),
    'allow'
  );

  assert.equal(
    evaluateBackgroundInPrivateTab({
      enabled: true,
      isPrivate: true,
      sourceUrl: 'https://untrusted.example/page',
      targetUrl: 'https://partner.example/login',
      allowlist: ['untrusted.example'],
      denylist: [],
      hasPermit: false
    }),
    'allow'
  );

  assert.equal(
    evaluateBackgroundInPrivateTab({
      enabled: true,
      isPrivate: true,
      sourceUrl: 'https://untrusted.example/page',
      targetUrl: 'https://external.example/doc',
      allowlist: [],
      denylist: [],
      hasPermit: true
    }),
    'allow'
  );

  assert.equal(
    evaluateBackgroundInPrivateTab({
      enabled: true,
      isPrivate: true,
      sourceUrl: 'https://untrusted.example/page',
      targetUrl: 'https://external.example/doc',
      allowlist: [],
      denylist: ['untrusted.example'],
      hasPermit: true
    }),
    'block_silent'
  );

  assert.equal(
    evaluateBackgroundInPrivateTab({
      enabled: true,
      isPrivate: true,
      sourceUrl: 'https://untrusted.example/page',
      targetUrl: 'https://adnetwork.evil/landing',
      allowlist: [],
      denylist: [],
      hasPermit: false
    }),
    'block_and_prompt'
  );

  assert.equal(
    evaluateBackgroundInPrivateTab({
      enabled: true,
      isPrivate: true,
      sourceUrl: 'https://untrusted.example/page',
      targetUrl: 'about:blank',
      allowlist: [],
      denylist: [],
      hasPermit: false
    }),
    'block_blank_watch'
  );
});

test('Startup Pinned: preloads missing tabs and deduplicates navigated app shells', () => {
  const startup = [
    'https://calendar.google.com/calendar/u/0/r/week',
    'https://mail.google.com/mail/u/0/#inbox',
    'https://chatgpt.com/',
    'https://www.example.org/workspace'
  ];
  const existing = [
    { url: 'https://mail.google.com/mail/u/0/#sent' },
    { url: 'https://chatgpt.com/c/abc-123' },
    { url: 'https://example.org/workspace' }
  ];
  const missing = computeMissingStartupPinnedUrls(existing, startup);
  assert.deepEqual(missing, ['https://calendar.google.com/calendar/u/0/r/week']);
  assert.equal(shouldAutoPersistPinnedSet(existing, startup), true);
  assert.equal(shouldAutoPersistPinnedSet([], startup), false);
  assert.equal(shouldAutoPersistPinnedSet(existing, []), false);
});

test('Dark Override: emits native color-scheme only light without CSS invert or hue-rotate', () => {
  const css = buildOnlyLightCss();
  assert.match(css, /color-scheme:\s*only light\s*!important/i);
  assert.doesNotMatch(css, /invert\s*\(|hue-rotate\s*\(/i);

  const playerCss = buildVideoPlayerControlsFixCss();
  assert.equal(playerCss, '');
  assert.doesNotMatch(playerCss, /#808080|brightness\(2\.5\)|invert\s*\(/i);

  assert.equal(isProtectedControlSelector('.ytp-load-progress'), true);
  assert.equal(isProtectedControlSelector('.ytp-play-progress'), true);
  assert.equal(isProtectedControlSelector('.ytp-progress-list'), true);
  assert.equal(isProtectedControlSelector('.vp-progress'), true);
  assert.equal(isProtectedControlSelector('media-time-range'), true);
  assert.equal(isProtectedControlSelector('.video-player .buffer-bar'), true);

  assert.equal(hostMatchesPattern('www.example.net', 'www.example.net'), true);
  assert.equal(hostMatchesPattern('sub.example.net', 'example.net'), true);
  assert.equal(hostMatchesPattern('example.net', 'www.example.net'), false);
  assert.equal(hostMatchesPattern('sub.example.com', '*.example.com'), true);
});

test('Cookie Hybrid: ignores Tailwind arbitrary CSS-var classes like x.com cookie-banner clearance', () => {
  assert.equal(
    hasCmpClassOrId(
      '',
      'mx-auto flex min-h-(--x-page-height) w-full pb-[max(0px,calc(var(--x-cookie-banner-clearance)-var(--safe-area-bottom)))]'
    ),
    false
  );
  assert.equal(hasCmpClassOrId('stubborn-cookie-modal', 'cmp-box cookie-consent-overlay'), true);
  assert.equal(hasCmpClassOrId('', 'cookie-banner'), true);
});

test('Close Tab Toolbar: protects pinned tabs and selects cleanup targets accurately', () => {
  const tabs = [
    { id: 1, index: 0, pinned: true },
    { id: 2, index: 1, pinned: true },
    { id: 3, index: 2, pinned: false },
    { id: 4, index: 3, pinned: false },
    { id: 5, index: 4, pinned: false }
  ];
  assert.equal(shouldCloseOnActionClick(tabs[0]), false);
  assert.equal(shouldCloseOnActionClick(tabs[2]), true);
  assert.equal(shouldCloseOnActionClick(null), false);

  assert.equal(evaluateActionClick(tabs[2], undefined, 10_000), 'close');
  assert.equal(evaluateActionClick(tabs[0], undefined, 10_000), 'prompt_pinned');
  assert.equal(evaluateActionClick(tabs[0], 8_500, 10_000, 4000), 'confirm_close');
  assert.equal(evaluateActionClick(tabs[0], 4_000, 10_000, 4000), 'prompt_pinned');
  assert.equal(evaluateActionClick(null, undefined, 10_000), 'ignore');

  assert.deepEqual(selectOtherUnpinnedTabs(tabs, 4), [3, 5]);
  assert.deepEqual(selectTabsBelowUnpinned(tabs, tabs[2]), [4, 5]);
  assert.deepEqual(selectTabsBelowUnpinned(tabs, tabs[0]), [3, 4, 5]);
  assert.deepEqual(selectAllUnpinnedTabs(tabs), [3, 4, 5]);
});

test('Mouse Gestures: classifies Down-Right, Up-Left, Left, Right and ignores jitter', () => {
  // Diagonal Down-Right -> close_tab
  assert.equal(classifyGesture([{ x: 100, y: 100 }, { x: 145, y: 145 }]), 'close_tab');
  // L-shaped Down then Right -> close_tab
  assert.equal(classifyGesture([{ x: 100, y: 100 }, { x: 102, y: 160 }, { x: 170, y: 162 }]), 'close_tab');
  // Diagonal Up-Left -> reopen_tab
  assert.equal(classifyGesture([{ x: 200, y: 200 }, { x: 155, y: 155 }]), 'reopen_tab');
  // L-shaped Up then Left -> reopen_tab
  assert.equal(classifyGesture([{ x: 200, y: 200 }, { x: 198, y: 140 }, { x: 130, y: 138 }]), 'reopen_tab');
  // Horizontal Left -> back
  assert.equal(classifyGesture([{ x: 300, y: 200 }, { x: 240, y: 204 }]), 'back');
  // Horizontal Right -> forward
  assert.equal(classifyGesture([{ x: 200, y: 200 }, { x: 265, y: 203 }]), 'forward');
  // Tiny jitter -> null
  assert.equal(classifyGesture([{ x: 100, y: 100 }, { x: 108, y: 105 }]), null);
});

test('Minimal Context Menu: strips tracking params and keeps meaningful params & hash', () => {
  const dirty = 'https://example.com/article?id=42&utm_source=x&utm_medium=social&fbclid=abc123&gclid=xyz&si=999#section';
  assert.equal(stripTrackingParams(dirty), 'https://example.com/article?id=42#section');
  assert.equal(stripTrackingParams('https://example.com/clean?q=edgier'), 'https://example.com/clean?q=edgier');
});

test('YouTube Adblock: prunes player ad payloads and ad panels while keeping video and comments intact', () => {
  const payload = {
    responseContext: { visitorData: 'abc' },
    playabilityStatus: { status: 'OK' },
    streamingData: { formats: [{ itag: 22, url: 'https://rr1.googlevideo.com/v' }] },
    videoDetails: { videoId: '5C_HPTJg5ek', title: 'Rust in 100 Seconds' },
    adPlacements: [{ adPlacementRenderer: { config: {} } }],
    playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
    adSlots: [{ adSlotRenderer: {} }],
    adBreakParams: 'foo',
    playerResponse: {
      streamingData: { expiresInSeconds: '21540' },
      adPlacements: [{ x: 1 }],
      playerAds: [{ y: 2 }],
      adSlots: [{ z: 3 }]
    },
    auxiliaryUi: {
      messageRenderers: {
        bkaEnforcementMessageViewModel: { title: 'Ad blockers violate' },
        otherRenderer: { keep: true }
      }
    },
    engagementPanels: [
      { engagementPanelSectionListRenderer: { targetId: 'engagement-panel-comments-section' } },
      { engagementPanelSectionListRenderer: { targetId: 'engagement-panel-ads' } },
      { engagementPanelSectionListRenderer: { targetId: 'engagement-panel-searchable-transcript' } }
    ]
  };

  const pruned = pruneYouTubeAds(payload);
  assert.equal('adPlacements' in pruned, false);
  assert.equal('playerAds' in pruned, false);
  assert.equal('adSlots' in pruned, false);
  assert.equal('adBreakParams' in pruned, false);
  assert.equal('adPlacements' in pruned.playerResponse, false);
  assert.equal('playerAds' in pruned.playerResponse, false);
  assert.equal('adSlots' in pruned.playerResponse, false);
  assert.equal('bkaEnforcementMessageViewModel' in pruned.auxiliaryUi.messageRenderers, false);

  assert.equal(pruned.playabilityStatus.status, 'OK');
  assert.equal(pruned.videoDetails.title, 'Rust in 100 Seconds');
  assert.equal(pruned.streamingData.formats.length, 1);
  assert.equal(pruned.playerResponse.streamingData.expiresInSeconds, '21540');
  assert.equal(pruned.auxiliaryUi.messageRenderers.otherRenderer.keep, true);
  assert.deepEqual(
    pruned.engagementPanels.map((p) => p.engagementPanelSectionListRenderer.targetId),
    ['engagement-panel-comments-section', 'engagement-panel-searchable-transcript']
  );
});

test('Site Profiles: normalizes keys, resolves parent subdomains, and maps 4-tier capabilities', () => {
  assert.equal(normalizeSiteKey('www.Example.net.'), 'example.net');
  assert.equal(normalizeSiteKey('*.meet.google.com'), 'meet.google.com');
  assert.equal(normalizeSiteKey('www.com'), 'www.com');

  const profiles = {
    'example.net': 'lighter',
    'google.com': 'normal',
    'meet.google.com': 'native',
    'legacy.example.org': 'native'
  };
  assert.equal(resolveSiteLevel('www.example.net', profiles), 'lighter');
  assert.equal(resolveSiteLevel('api2.example.net', profiles), 'lighter');
  assert.equal(resolveSiteLevel('meet.google.com', profiles), 'native');
  assert.equal(resolveSiteLevel('docs.google.com', profiles), 'normal');
  assert.equal(resolveSiteLevel('app.legacy.example.org', profiles), 'native');
  assert.equal(resolveSiteLevel('unlisted.site', profiles), 'aggressive');

  const agg = siteCapabilities('aggressive');
  assert.equal(agg.networkBlocking, 'all');
  assert.equal(agg.htmlScrub, true);
  assert.equal(agg.cookieHybrid, true);
  assert.equal(agg.popupGuard, true);

  const lighter = siteCapabilities('lighter');
  assert.equal(lighter.networkBlocking, 'third_party_all');
  assert.equal(lighter.htmlScrub, false);
  assert.equal(lighter.cookieHybrid, false);
  assert.equal(lighter.popupGuard, true);

  const normal = siteCapabilities('normal');
  assert.equal(normal.networkBlocking, 'third_party_ads');
  assert.equal(normal.cosmeticZap, true);
  assert.equal(normal.popupGuard, false);

  const nat = siteCapabilities('native');
  assert.equal(nat.networkBlocking, 'none');
  assert.equal(nat.cosmeticZap, false);
  assert.equal(nat.ytAdblock, false);
  assert.equal(nat.forceLight, true);
  assert.equal(nat.forceQualityAuto, true);
  assert.equal(nat.customContextMenu, false);
});

test('Minimal Context Menu Copy Helpers: extracts selected input text, window selection, and concise target text', () => {
  const inputTarget = { tagName: 'INPUT', type: 'text', value: 'hello world', selectionStart: 0, selectionEnd: 5 };
  assert.equal(getSelectedText(inputTarget, { getSelection: () => ({ toString: () => '' }) }), 'hello');

  const divTarget = { nodeType: 1, tagName: 'P', children: [], innerText: '  Important paragraph  ' };
  assert.equal(getSelectedText(divTarget, { getSelection: () => ({ toString: () => 'Selected phrase' }) }), 'Selected phrase');
  assert.equal(extractTargetCopyText(divTarget), 'Important paragraph');

  const giantBody = { nodeType: 1, tagName: 'BODY', children: [1, 2, 3, 4], innerText: 'Whole page' };
  assert.equal(extractTargetCopyText(giantBody), '');
  const hugeWrapper = { nodeType: 1, tagName: 'DIV', children: [1, 2, 3, 4], innerText: 'Many children wrapper' };
  assert.equal(extractTargetCopyText(hugeWrapper), '');
});


function circularHueDeltaDeg(h1, h2) {
  const diff = Math.abs(h1 - h2) % 360;
  return diff > 180 ? 360 - diff : diff;
}

test('Perceptual OKLCH Dark Engine: color parsing and round-trip fidelity', () => {
  assert.deepEqual(parseCssColor('#fff'), { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(parseCssColor('rgba(37, 99, 235, 0.5)'), { r: 37, g: 99, b: 235, a: 0.5 });
  assert.deepEqual(parseCssColor('rgb(255 0 0 / 50%)'), { r: 255, g: 0, b: 0, a: 0.5 });
  assert.equal(parseCssColor('rebeccapurple').r, 102);
  assert.equal(parseCssColor('var(--brand-bg)'), null);

  const blue = rgbToOklch(37, 99, 235);
  const back = oklchToRgb(blue.L, blue.C, blue.h);
  assert.ok(Math.abs(back.r - 37) <= 2 && Math.abs(back.g - 99) <= 2 && Math.abs(back.b - 235) <= 2);
});

test('Perceptual OKLCH Dark Engine: preserves vivid brand accents, elevates surfaces, and guards text contrast', () => {
  const accents = ['#2563eb', '#10b981', '#dc2626', '#f59e0b', '#7c3aed'];
  for (const hex of accents) {
    const orig = parseCssColor(hex);
    const origOklch = rgbToOklch(orig.r, orig.g, orig.b);
    const outStr = transformSurfaceColor(hex);
    const out = parseCssColor(outStr);
    const outOklch = rgbToOklch(out.r, out.g, out.b);
    const dHue = circularHueDeltaDeg(origOklch.h, outOklch.h);
    assert.ok(dHue < 12, `${hex} hue drifted by ${dHue.toFixed(1)}deg -> ${outStr}`);
    assert.ok(outOklch.C >= 0.08, `${hex} lost saturation -> ${outStr} (C=${outOklch.C.toFixed(3)})`);
  }

  // Industry-standard M3 / Fluent 2 / Apple HIG tonal elevation hierarchy:
  // Off-white page canvas (#f4f2ee) < Elevated white card (#ffffff) < Search/input container (#edf3f8 / #e2e8f0)
  const pageCanvas = parseCssColor(transformSurfaceColor('#f4f2ee'));
  const cardSurface = parseCssColor(transformSurfaceColor('#ffffff'));
  const searchSurface = parseCssColor(transformSurfaceColor('#edf3f8'));
  const panelSurface = parseCssColor(transformSurfaceColor('#e2e8f0'));
  const lCanvas = rgbToOklch(pageCanvas.r, pageCanvas.g, pageCanvas.b).L;
  const lCard = rgbToOklch(cardSurface.r, cardSurface.g, cardSurface.b).L;
  const lSearch = rgbToOklch(searchSurface.r, searchSurface.g, searchSurface.b).L;
  const lPanel = rgbToOklch(panelSurface.r, panelSurface.g, panelSurface.b).L;
  assert.ok(lCanvas >= 0.17 && lCanvas <= 0.21, `Unexpected page canvas L=${lCanvas}`);
  assert.ok(lCard > lCanvas, `White card (${lCard}) must float ABOVE off-white page canvas (${lCanvas})`);
  assert.ok(lSearch > lCard && lPanel > lCard, `Inputs/panels (${lSearch}, ${lPanel}) must elevate cleanly above cards (${lCard})`);

  // Translucent dark light-mode state layers & hairlines flip to white-on-dark
  assert.match(transformSurfaceColor('rgba(0, 0, 0, 0.08)'), /^rgba\(255, 255, 255,/);
  assert.match(transformBorderColor('rgba(0, 0, 0, 0.12)'), /^rgba\(255, 255, 255,/);

  // Readable off-white & muted ink on dark surfaces (>= 4.5:1 WCAG AA)
  const primaryText = parseCssColor(transformForegroundColor('#111827'));
  const mutedText = parseCssColor(transformForegroundColor('#6b7280'));
  assert.ok(contrastRatio(primaryText, pageCanvas) >= 10, 'Primary text contrast too low');
  assert.ok(contrastRatio(mutedText, cardSurface) >= 4.5, 'Muted text contrast on elevated card below 4.5:1');

  // Visible subtle borders (not invisible black or glaring white)
  const hairline = parseCssColor(transformBorderColor('#e5e7eb'));
  const lBorder = rgbToOklch(hairline.r, hairline.g, hairline.b).L;
  assert.ok(lBorder >= 0.34 && lBorder <= 0.48, `Border lightness out of range: ${lBorder}`);

  // Strict custom prop role inference: does not scramble generic brand/palette tokens
  assert.equal(inferCustomPropRole('--color-brand'), null);
  assert.equal(inferCustomPropRole('--color-blue-500'), null);
  assert.equal(inferCustomPropRole('--color-background-container'), 'surface');
  assert.equal(inferCustomPropRole('--background-color-base'), 'surface');
  assert.equal(inferCustomPropRole('--background-color-neutral-subtle'), 'surface');
  assert.equal(inferCustomPropRole('--border-color-base'), 'border');
  assert.equal(inferCustomPropRole('--border-color-subtle'), 'border');
  assert.equal(inferCustomPropRole('--search-global-typeahead-bg'), 'surface');

  // International design-system foreground tokens (Wikimedia Codex, Bootstrap 5, Material 3, Fluent 2, shadcn/Radix)
  const fgTokens = [
    '--color-base',
    '--color-emphasized',
    '--color-subtle',
    '--color-disabled',
    '--color-progressive',
    '--color-visited',
    '--bs-body-color',
    '--bs-heading-color',
    '--bs-emphasis-color',
    '--md-sys-color-on-surface',
    '--md-sys-color-on-background',
    '--colorNeutralForeground1',
    '--card-foreground',
    '--popover-foreground',
    '--header-text-color'
  ];
  for (const tok of fgTokens) {
    assert.equal(inferCustomPropRole(tok), 'foreground', `Expected ${tok} to infer as foreground`);
  }

  // CSS Color 4 computed format parsing: color(srgb r g b / a)
  const srgbParsed = parseCssColor('color(srgb 0.125 0.129 0.133)');
  assert.ok(srgbParsed && Math.abs(srgbParsed.r - 32) <= 1 && Math.abs(srgbParsed.g - 33) <= 1 && Math.abs(srgbParsed.b - 34) <= 1);

  // WCAG 2.1 AA (ISO/IEC 40500) compliance: every Wikipedia Codex light-mode text token must hit >= 4.5:1 on dark card & canvas
  const codexInks = ['#202122', '#000000', '#54595d', '#72777d', '#3366cc', '#795cb2', '#d73333'];
  for (const ink of codexInks) {
    const lifted = parseCssColor(transformForegroundColor(ink));
    const crCard = contrastRatio(lifted, cardSurface);
    const crCanvas = contrastRatio(lifted, pageCanvas);
    assert.ok(crCard >= 4.5, `Codex ink ${ink} -> ${transformForegroundColor(ink)} failed WCAG AA on card (${crCard.toFixed(2)}:1)`);
    assert.ok(crCanvas >= 4.5, `Codex ink ${ink} -> ${transformForegroundColor(ink)} failed WCAG AA on canvas (${crCanvas.toFixed(2)}:1)`);
  }
});

test('Perceptual OKLCH Dark Engine: gradients, urls, vars, shadows, custom props, and native-dark detection', () => {
  // Protects url(...) while rewriting colors and preserves gradient transitions
  const bgUrl = transformCssValue('#ffffff url("https://cdn.example.com/white-box.png") no-repeat', 'surface');
  assert.match(bgUrl, /url\("https:\/\/cdn\.example\.com\/white-box\.png"\)/);
  assert.doesNotMatch(bgUrl, /^#ffffff/i);

  const grad = transformCssValue('linear-gradient(180deg, #ffffff, #f3f4f6)', 'surface');
  assert.match(grad, /^linear-gradient\(/i);
  assert.doesNotMatch(grad, /#ffffff/i);

  const varPreserved = transformCssValue('var(--surface-bg, #ffffff)', 'surface');
  assert.match(varPreserved, /^var\(--surface-bg,/);
  assert.doesNotMatch(varPreserved, /#ffffff/);

  // Tailwind v3+ literal RGB/HSL with var() alpha channel transforms channels while preserving var() alpha
  const twBg = transformCssValue('rgb(255 255 255 / var(--tw-bg-opacity))', 'surface');
  assert.match(twBg, /^rgb\(\d+\s+\d+\s+\d+\s*\/\s*var\(--tw-bg-opacity\)\)$/);
  assert.doesNotMatch(twBg, /255\s+255\s+255/);
  const twFg = transformCssValue('rgb(17 24 39 / var(--tw-text-opacity))', 'foreground');
  assert.match(twFg, /^rgb\(\d+\s+\d+\s+\d+\s*\/\s*var\(--tw-text-opacity\)\)$/);
  assert.doesNotMatch(twFg, /17\s+24\s+39/);

  // Mid-luminance brand surface falls back to #ffffff when #e4e7ec falls shy of 4.5:1
  const brandBlue = { r: 21, g: 112, b: 174, a: 1 };
  const brandFg = ensureReadableForeground({ r: 228, g: 231, b: 236, a: 1 }, brandBlue, 4.7);
  assert.equal(brandFg, '#ffffff');
  assert.ok(contrastRatio(parseCssColor(brandFg), brandBlue) >= 4.5);

  const shadow = transformShadowValue('0 4px 12px rgba(0, 0, 0, 0.08)');
  assert.match(shadow, /rgba\(4, 6, 11,/);

  assert.equal(inferCustomPropRole('--card-bg-color'), 'surface');
  assert.equal(inferCustomPropRole('--border-subtle'), 'border');
  assert.equal(inferCustomPropRole('--text-muted'), 'foreground');
  assert.equal(inferCustomPropRole('--elevation-shadow'), 'shadow');

  assert.equal(isColorAlreadyDark(parseCssColor('#0f172a')), true);
  assert.equal(isColorAlreadyDark(parseCssColor('#ffffff')), false);
});


test('NewTab Settings: search engine resolution, placeholders, custom URLs, and direct URL passthrough', () => {
  assert.equal(getSearchPlaceholder(DEFAULT_NEWTAB_SETTINGS), 'Search DuckDuckGo or enter URL');
  assert.equal(getSearchPlaceholder({ searchEngine: 'google' }), 'Search Google or enter URL');
  assert.equal(getSearchPlaceholder({ searchEngine: 'perplexity' }), 'Ask Perplexity or enter URL');
  assert.equal(
    getSearchPlaceholder({ searchEngine: 'custom', customSearchUrl: 'https://www.mojeek.com/search?q=%s' }),
    'Search mojeek.com or enter URL'
  );

  for (const eng of SEARCH_ENGINES.filter((e) => e.id !== 'custom')) {
    const dest = resolveSearchTarget('oklch dark mode', { searchEngine: eng.id });
    assert.equal(dest, eng.template.replace('%s', 'oklch%20dark%20mode'));
  }

  assert.equal(
    resolveSearchTarget('hello world', { searchEngine: 'custom', customSearchUrl: 'https://kagi.com/search?q=%s' }),
    'https://kagi.com/search?q=hello%20world'
  );
  assert.equal(
    resolveSearchTarget('hello', { searchEngine: 'custom', customSearchUrl: 'https://kagi.com/search?q=' }),
    'https://kagi.com/search?q=hello'
  );
  assert.equal(
    resolveSearchTarget('hello', { searchEngine: 'custom', customSearchUrl: 'javascript:alert(1)' }),
    'https://duckduckgo.com/?q=hello'
  );

  // Direct URLs bypass search engines
  assert.equal(resolveSearchTarget('https://example.net/feed', { searchEngine: 'google' }), 'https://example.net/feed');
  assert.equal(resolveSearchTarget('localhost:3000/test', { searchEngine: 'google' }), 'http://localhost:3000/test');
  assert.equal(resolveSearchTarget('github.com/openai', { searchEngine: 'google' }), 'https://github.com/openai');
  assert.equal(resolveSearchTarget('   ', { searchEngine: 'google' }), null);
});

test('NewTab Settings: normalization, safe URLs, textures, uploaded image, and adaptive tone', () => {
  assert.equal(normalizeHexColor('#abc'), '#aabbcc');
  assert.equal(normalizeHexColor('invalid', '#181818'), '#181818');
  assert.equal(isSafeHttpUrl('https://example.com/?q=%s'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeImageSource('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(isSafeImageSource('data:text/html;base64,PGI+'), false);

  const norm = normalizeNewTabSettings({
    searchEngine: 'unknown',
    customSearchUrl: 'javascript:evil()',
    bgType: 'texture',
    bgColor: '#FFF',
    bgTexture: 'mesh',
    bgOverlayOpacity: 5,
    bgBlur: 99
  });
  assert.equal(norm.searchEngine, 'duckduckgo');
  assert.equal(norm.customSearchUrl, '');
  assert.equal(norm.bgColor, '#ffffff');
  assert.equal(norm.bgOverlayOpacity, 0.75);
  assert.equal(norm.bgBlur, 20);

  assert.equal(isLightColor('#f4f4f5'), true);
  assert.equal(isLightColor('#181818'), false);
  assert.ok(computeHexLuminance('#ffffff') > 0.99);

  // Light solid colour switches tone to light
  const lightSolid = buildBackgroundStyles({ bgType: 'color', bgColor: '#f4f4f5' });
  assert.equal(lightSolid.tone, 'light');
  assert.equal(lightSolid.backgroundImage, 'none');

  // All 7 texture presets produce valid non-empty layers
  for (const tex of TEXTURE_PRESETS) {
    const styled = buildBackgroundStyles({ bgType: 'texture', bgColor: '#0f172a', bgTexture: tex.id });
    assert.equal(styled.tone, 'dark');
    assert.notEqual(styled.backgroundImage, 'none');
  }

  // Image mode honors cover/contain/tile, overlay opacity, blur, and uploaded data URI
  const imgTile = buildBackgroundStyles(
    { bgType: 'image', bgImageFit: 'tile', bgOverlayOpacity: 0.4, bgBlur: 6 },
    'data:image/png;base64,AAAA'
  );
  assert.equal(imgTile.hasImage, true);
  assert.equal(imgTile.backgroundRepeat, 'repeat');
  assert.equal(imgTile.backgroundSize, 'auto');
  assert.equal(imgTile.overlayOpacity, 0.4);
  assert.equal(imgTile.blurPx, 6);
  assert.equal(imgTile.tone, 'dark');
});


test('Agent DOM Core: classifies consequential actions, redacts secrets, and builds form manifests', () => {
  assert.equal(normalizeWhitespace('  Deploy   Production \n  Build '), 'Deploy Production Build');

  assert.equal(isConsequentialLabel('Delete Account'), true);
  assert.equal(isConsequentialLabel('Proceed to Checkout'), true);
  assert.equal(isConsequentialLabel('Save Draft'), false);

  assert.equal(sanitizeElementValue('password', 'password', 'super-secret'), '[REDACTED]');
  assert.equal(sanitizeElementValue('textbox', 'text', 'user@example.com'), 'user@example.com');
  assert.equal(sanitizeElementValue('textbox', 'text', 'val', 'credit-card-cvv'), '[REDACTED]');

  assert.equal(inferSemanticRole({ tagName: 'a', href: 'https://example.com' }), 'link');
  assert.equal(inferSemanticRole({ tagName: 'input', type: 'search' }), 'searchbox');
  assert.equal(inferSemanticRole({ tagName: 'input', type: 'password' }), 'password');
  assert.equal(inferSemanticRole({ tagName: 'select' }), 'combobox');
  assert.equal(inferSemanticRole({ tagName: 'div', role: 'button' }), 'button');

  const manifest = buildFormManifestFromDescriptors([
    {
      id: 'login',
      action: '/session',
      method: 'post',
      fields: [{ ref: 'e1', name: 'email', role: 'textbox', required: true }],
      submitRef: 'e3'
    }
  ]);
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].method, 'POST');
  assert.equal(manifest[0].submitRef, 'e3');
});


test('Ad Collapse & Dark Mode Polish: ad labels, protected knobs, chromatic gradients, and SVG ink', () => {
  assert.equal(isOnlyAdLabelText(''), true);
  assert.equal(isOnlyAdLabelText('Advertisement'), true);
  assert.equal(isOnlyAdLabelText('  Sponsored '), true);
  assert.equal(isOnlyAdLabelText('Real article paragraph content explaining browser architecture.'), false);

  assert.equal(isProtectedControlSelector('.ytp-volume-slider-handle'), true);
  assert.equal(isProtectedControlSelector('input[type="range"]::-webkit-slider-thumb'), true);
  assert.equal(isProtectedControlSelector('.toggle-thumb'), true);
  assert.equal(isProtectedControlSelector('.article-card'), false);

  const brandGrad = 'linear-gradient(135deg, #2563eb, #7c3aed)';
  assert.equal(isChromaticGradient(brandGrad), true);
  assert.equal(transformCssValue(brandGrad, 'surface'), brandGrad);

  assert.equal(isDarkNeutralInk('#111111'), true);
  assert.equal(isDarkNeutralInk('#ffffff'), false);
  assert.equal(isDarkNeutralInk('#2563eb'), false);
});


test('Perceptual OKLCH Dark Mode WCAG AA Rescue: handles washed-out opacity and chromatic text contrast', () => {
  const darkCard = { r: 30, g: 34, b: 42, a: 1 };
  const fadedText = { r: 160, g: 168, b: 180, a: 1 };
  const blended = blendRgbaOverBg(fadedText, darkCard, 0.35);
  assert.ok(contrastRatio(blended, darkCard) < 3.0);

  // Dark chromatic blue link inside elevated dark card lifts along exact hue to >= 4.6:1
  const dimBlue = { r: 37, g: 99, b: 235, a: 1 };
  const rescuedHex = ensureReadableForeground(dimBlue, darkCard, 4.6);
  assert.ok(rescuedHex, 'Expected lifted hex for dim blue link on dark card');
  const rescuedRgb = parseCssColor(rescuedHex);
  assert.ok(contrastRatio(rescuedRgb, darkCard) >= 4.6);
  const h1 = rgbToOklch(dimBlue.r, dimBlue.g, dimBlue.b).h;
  const h2 = rgbToOklch(rescuedRgb.r, rescuedRgb.g, rescuedRgb.b).h;
  const dH = Math.abs(h1 - h2) % 360;
  assert.ok((dH > 180 ? 360 - dH : dH) < 10, `Rescued link drifted hue by ${dH}`);

  // Neutral dark text on bright amber background flips to obsidian dark ink
  const amber = { r: 245, g: 196, b: 16, a: 1 };
  const lightOnAmber = { r: 228, g: 231, b: 236, a: 1 };
  const rescuedDarkHex = ensureReadableForeground(lightOnAmber, amber, 4.6);
  assert.equal(rescuedDarkHex, '#14161a');
  assert.ok(contrastRatio(parseCssColor(rescuedDarkHex), amber) >= 9.0);
});


test('Realtime App Cosmetic Skip: protects Meet/Zoom/Discord/Workspace hosts from layout thrashing', () => {
  assert.equal(isRealtimeAppHost('meet.google.com'), true);
  assert.equal(isRealtimeAppHost('app.zoom.us'), true);
  assert.equal(isRealtimeAppHost('discord.com'), true);
  assert.equal(isRealtimeAppHost('docs.google.com'), true);
  assert.equal(isRealtimeAppHost('example.com'), false);
  assert.equal(isRealtimeAppHost('news.ycombinator.com'), false);
});


test('Window Isolation Trigger: prompts only for newly torn-out single-tab non-Incognito windows', () => {
  const base = {
    detachedAt: 10_000,
    windowCreatedAt: 10_040,
    now: 10_260,
    oldWindowId: 1,
    newWindowId: 2,
    windowTabCount: 1,
    url: 'https://mail.google.com/',
    incognito: false,
    promptEnabled: true
  };

  assert.equal(shouldPromptWindowIsolation(base), true);
  assert.equal(
    shouldPromptWindowIsolation({
      ...base,
      url: 'chrome-extension://ednpmdiblmigkopkilpfnmmokcdpeiin/newtab/newtab.html'
    }),
    true
  );
  assert.equal(shouldPromptWindowIsolation({ ...base, windowTabCount: 2 }), false);
  assert.equal(shouldPromptWindowIsolation({ ...base, incognito: true }), false);
  assert.equal(shouldPromptWindowIsolation({ ...base, promptEnabled: false }), false);
  assert.equal(shouldPromptWindowIsolation({ ...base, newWindowId: 1 }), false);
  assert.equal(shouldPromptWindowIsolation({ ...base, now: 15_000 }), false);
  assert.equal(shouldPromptWindowIsolation({ ...base, url: 'edge://settings' }), false);
});

import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  buildSettingsBackupPayload,
  validateSettingsBackupPayload
} from '../shared/settings-backup.js';

test('Settings Backup: round-trips non-secret settings and strips secrets/API keys', () => {
  const exported = buildSettingsBackupPayload({
    storageLocal: {
      edgier_site_profiles: { 'meet.google.com': 'native', 'example.com': 'aggressive' },
      darkExcludedDomains: ['Docs.Example.com'],
      edgier_bypass_mitm: ['accounts.google.com'],
      edgier_nav_guard_enabled: true,
      edgier_nav_guard_allowlist: ['calendar.google.com'],
      edgier_nav_guard_denylist: ['bad-ads.example'],
      edgier_window_isolate_prompt: true,
      edgier_llm_config: {
        provider: 'openai',
        model: 'gpt-4o-mini',
        endpoint: 'https://api.openai.com',
        apiKey: 'sk-SUPER-SECRET-KEY-12345'
      },
      auth_token: 'deadbeef',
      master_password: 'hunter2',
      edgier_pin_hash: 'secret-hash'
    },
    shieldConfig: {
      proxy_mode: 'scrub',
      nrd_threshold_days: 45,
      preferred_video_height: 1080,
      startup_pinned_urls: ['https://mail.google.com/', 'javascript:alert(1)']
    },
    zapRules: [{ host: 'news.example.com', selector: '.paywall-banner' }]
  });

  assert.equal(exported.format, BACKUP_FORMAT);
  assert.equal(exported.version, BACKUP_VERSION);
  const rawJson = JSON.stringify(exported);
  assert.equal(rawJson.includes('sk-SUPER-SECRET-KEY-12345'), false);
  assert.equal(rawJson.includes('deadbeef'), false);
  assert.equal(rawJson.includes('hunter2'), false);
  assert.equal(rawJson.includes('secret-hash'), false);
  assert.deepEqual(exported.shield.startup_pinned_urls, ['https://mail.google.com/']);
  assert.deepEqual(exported.settings.site_profiles, { 'meet.google.com': 'native' });

  const validated = validateSettingsBackupPayload(rawJson);
  assert.equal(validated.ok, true);
  assert.deepEqual(validated.localPatch.darkExcludedDomains, ['docs.example.com']);
  assert.equal(validated.localPatch.edgier_llm_config.apiKey, '');
  assert.equal(validated.shieldPatch.nrd_threshold_days, 45);
  assert.equal(validated.zapRules.length, 1);

  assert.equal(validateSettingsBackupPayload('{bad json').ok, false);
  assert.equal(validateSettingsBackupPayload({ format: 'wrong', version: 1, settings: {} }).ok, false);
});

import { readFileSync } from 'node:fs';

test('Video Tab-Return Surface Recovery: detects audio-advancing black/frozen video without false positives', () => {
  const src = readFileSync(new URL('../content/video-quality-main.js', import.meta.url), 'utf8');
  const m = src.match(/function shouldKickBlackVideoSurface\([\s\S]*?\r?\n  \}\r?\n/);
  assert.ok(m, 'shouldKickBlackVideoSurface helper must exist in video-quality-main.js');
  const fn = new Function(`${m[0]}; return shouldKickBlackVideoSurface;`)();

  // Audio advancing, 0 video frames presented -> kick surface
  assert.equal(
    fn({ paused: false, ended: false, readyState: 4, videoWidth: 1920, framePresented: false, frameDelta: 0, timeDelta: 0.35 }),
    true
  );
  // Healthy video presenting frames -> do nothing
  assert.equal(
    fn({ paused: false, ended: false, readyState: 4, videoWidth: 1920, framePresented: true, frameDelta: 8, timeDelta: 0.35 }),
    false
  );
  // Paused or audio-only element -> do nothing
  assert.equal(
    fn({ paused: true, ended: false, readyState: 4, videoWidth: 1920, framePresented: false, frameDelta: 0, timeDelta: 0.35 }),
    false
  );
  assert.equal(
    fn({ paused: false, ended: false, readyState: 4, videoWidth: 0, framePresented: false, frameDelta: 0, timeDelta: 0.35 }),
    false
  );
});

test('Logout-Triggered Window Isolation: detects sign-out controls accurately without false positives', () => {
  const src = readFileSync(new URL('../content/window-isolate-prompt.js', import.meta.url), 'utf8');
  const m = src.match(/const LOGOUT_TEXT_RE =[\s\S]*?function resolveIsolatedLogoutUrl\([\s\S]*?\r?\n  \}\r?\n/);
  assert.ok(m, 'logout isolation helpers must exist in window-isolate-prompt.js');
  const { isLogoutActionElement, resolveIsolatedLogoutUrl } = new Function(
    `${m[0]}; return { isLogoutActionElement, resolveIsolatedLogoutUrl };`
  )();

  assert.equal(isLogoutActionElement({ text: 'Sign out' }), true);
  assert.equal(isLogoutActionElement({ text: 'Log out' }), true);
  assert.equal(isLogoutActionElement({ ariaLabel: 'Sign out of all accounts' }), true);
  assert.equal(isLogoutActionElement({ href: 'https://accounts.google.com/Logout?hl=en' }), true);
  assert.equal(isLogoutActionElement({ href: '/logout' }), true);
  assert.equal(isLogoutActionElement({ href: '/sign-out?next=/' }), true);
  assert.equal(isLogoutActionElement({ text: 'Settings', href: '/settings' }), false);
  assert.equal(isLogoutActionElement({ text: 'Sign in', href: '/login' }), false);

  assert.equal(resolveIsolatedLogoutUrl('https://mail.google.com/mail/u/0/#inbox'), 'https://mail.google.com/');
  assert.equal(resolveIsolatedLogoutUrl('https://github.com/edsmashd/edgia'), 'https://github.com/');
  assert.equal(resolveIsolatedLogoutUrl('edge://settings'), '');
});

import { resolveEffectiveDarkState } from '../shared/dark-mode-prefs.js';

test('Dark Mode Prefs: resolves Dark/System/Light and per-site memory toggle cleanly', () => {
  // Default (omitted globalMode) is Dark
  assert.equal(resolveEffectiveDarkState({ host: 'example.com' }).globalMode, 'dark');
  assert.equal(resolveEffectiveDarkState({ host: 'example.com' }).active, true);
  // Explicit global dark
  assert.equal(resolveEffectiveDarkState({ globalMode: 'dark', host: 'example.com' }).active, true);
  // System mode allows per-site Day/Night toggle to override OS Light or Dark
  assert.equal(
    resolveEffectiveDarkState({
      globalMode: 'system',
      systemPrefersDark: false,
      rememberPerSite: true,
      siteOverrides: { 'example.com': 'dark' },
      host: 'example.com'
    }).active,
    true
  );
  // Global light
  assert.equal(resolveEffectiveDarkState({ globalMode: 'light', host: 'example.com' }).active, false);
  // Global system follows OS
  assert.equal(resolveEffectiveDarkState({ globalMode: 'system', systemPrefersDark: true, host: 'example.com' }).active, true);
  assert.equal(resolveEffectiveDarkState({ globalMode: 'system', systemPrefersDark: false, host: 'example.com' }).active, false);
  // Remember per-site ON respects saved light/dark override
  assert.equal(
    resolveEffectiveDarkState({
      globalMode: 'dark',
      rememberPerSite: true,
      siteOverrides: { 'docs.example.com': 'light' },
      host: 'docs.example.com'
    }).active,
    false
  );
  assert.equal(
    resolveEffectiveDarkState({
      globalMode: 'light',
      rememberPerSite: true,
      siteOverrides: { 'news.example.com': 'dark' },
      host: 'news.example.com'
    }).active,
    true
  );
  // Remember per-site OFF ignores saved persistent overrides, still honors session override
  assert.equal(
    resolveEffectiveDarkState({
      globalMode: 'dark',
      rememberPerSite: false,
      siteOverrides: { 'docs.example.com': 'light' },
      host: 'docs.example.com'
    }).active,
    true
  );
  assert.equal(
    resolveEffectiveDarkState({
      globalMode: 'dark',
      rememberPerSite: false,
      sessionOverrides: { 'docs.example.com': 'light' },
      host: 'docs.example.com'
    }).active,
    false
  );
});

test('Pale Pastel Gradients: darken cleanly for dark text while preserving vivid brand gradients', () => {
  const darkColorEngine = require('../content/dark-color-engine.js');
  const palePastel = 'linear-gradient(135deg, #dbeafe, #fce7f3)';
  const paleWarm = 'linear-gradient(90deg, #fef3c7, #fee2e2)';
  const vividBrand = 'linear-gradient(90deg, #2563eb, #7c3aed)';

  assert.equal(darkColorEngine.isPaleBackdropGradient(palePastel), true);
  assert.equal(darkColorEngine.isChromaticGradient(palePastel), false);
  assert.equal(darkColorEngine.isPaleBackdropGradient(paleWarm), true);
  assert.equal(darkColorEngine.isChromaticGradient(vividBrand), true);

  const transformedPastel = darkColorEngine.transformCssValue(palePastel, 'surface');
  assert.notEqual(transformedPastel, palePastel);
  const darkGradBg = darkColorEngine.estimateGradientEffectiveBg(transformedPastel);
  assert.ok(darkGradBg && darkColorEngine.relativeLuminance(darkGradBg.r, darkGradBg.g, darkGradBg.b) < 0.08);
  // Crisp off-white text on transformed pale gradient easily passes WCAG AAA (> 10:1)
  assert.ok(darkColorEngine.contrastRatio({ r: 228, g: 231, b: 236, a: 1 }, darkGradBg) >= 10.0);

  // Vivid brand gradient stays intact
  assert.equal(darkColorEngine.transformCssValue(vividBrand, 'surface'), vividBrand);

  // If a bright gradient somehow remains, estimateGradientEffectiveBg detects its high luminance
  const brightEst = darkColorEngine.estimateGradientEffectiveBg(palePastel);
  assert.ok(brightEst && darkColorEngine.relativeLuminance(brightEst.r, brightEst.g, brightEst.b) > 0.7);
});

import { isStartupExtensionOnboardingTab } from '../background/service-worker.js';

test('Startup Extension Onboarding Guard: suppresses recurring post-install tabs during boot window only', async () => {
  assert.equal(
    isStartupExtensionOnboardingTab({
      url: 'https://example.com/thank-you?source=extension',
      openerTabId: null,
      pinned: false,
      msSinceStartup: 2500
    }),
    true
  );
  assert.equal(
    isStartupExtensionOnboardingTab({
      url: 'https://example.com/welcome',
      openerTabId: null,
      pinned: false,
      msSinceStartup: 4000
    }),
    true
  );
  // Never closes pinned tabs, user-opened tabs, or tabs opened after the 18s startup window
  assert.equal(
    isStartupExtensionOnboardingTab({
      url: 'https://example.com/thank-you',
      openerTabId: null,
      pinned: true,
      msSinceStartup: 2500
    }),
    false
  );
  assert.equal(
    isStartupExtensionOnboardingTab({
      url: 'https://example.com/thank-you',
      openerTabId: 42,
      pinned: false,
      msSinceStartup: 2500
    }),
    false
  );
  assert.equal(
    isStartupExtensionOnboardingTab({
      url: 'https://example.com/thank-you',
      openerTabId: null,
      pinned: false,
      msSinceStartup: 30000
    }),
    false
  );
  assert.equal(
    isStartupExtensionOnboardingTab({
      url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/onboarding.html',
      openerTabId: null,
      pinned: false,
      msSinceStartup: 2500,
      ownExtensionId: 'edgia-own-id'
    }),
    true
  );
  assert.equal(
    isStartupExtensionOnboardingTab({
      url: 'chrome-extension://edgia-own-id/onboarding.html',
      openerTabId: null,
      pinned: false,
      msSinceStartup: 2500,
      ownExtensionId: 'edgia-own-id'
    }),
    false
  );
  assert.equal(
    isStartupExtensionOnboardingTab({
      url: 'https://mail.google.com/mail/u/0/#inbox',
      openerTabId: null,
      pinned: false,
      msSinceStartup: 2500
    }),
    false
  );

  // End-to-end sweep test against mock chrome.tabs (catches scope bugs like ReferenceError)
  const { sweepStartupOnboardingTabs } = await import('../background/service-worker.js');
  const removed = [];
  const created = [];
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { id: 'edgia-own-id' },
    tabs: {
      query: async () => [
        { id: 101, windowId: 1, url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/onboarding.html', pinned: false },
        { id: 102, windowId: 1, url: 'https://mail.google.com/mail/u/0/#inbox', pinned: true }
      ],
      create: async (opts) => { created.push(opts); },
      remove: async (id) => { removed.push(id); }
    }
  };
  try {
    const closed = await sweepStartupOnboardingTabs();
    assert.equal(closed, 1);
    assert.deepEqual(removed, [101]);
    assert.equal(created.length, 0);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('shouldKeepInCurrentTab keeps noisy same-origin tabs while preserving calls, pinned tabs, external links, and middle-clicks', async () => {
  const { shouldKeepInCurrentTab, classifyClickIntent } = require('../content/nav-guard-main.js');
  assert.equal(typeof shouldKeepInCurrentTab, 'function');
  assert.equal(typeof classifyClickIntent, 'function');

  // Same-origin forced _blank article on an ordinary unpinned tab stays in current tab
  assert.equal(
    shouldKeepInCurrentTab({
      noAutoNewTabs: true,
      userRequestedNewTab: false,
      preserveCurrentTab: false,
      hasDownload: false,
      targetUrl: 'https://news.example.com/article-2',
      currentUrl: 'https://news.example.com/'
    }),
    true
  );

  // Cross-origin genuine visible _blank link (e.g. Calendar -> Meet, Meet chat -> doc) opens in new tab
  assert.equal(
    shouldKeepInCurrentTab({
      noAutoNewTabs: true,
      userRequestedNewTab: false,
      preserveCurrentTab: false,
      hasDownload: false,
      targetUrl: 'https://meet.google.com/abc-defg-hij',
      currentUrl: 'https://calendar.google.com/calendar/u/0/r'
    }),
    false
  );

  // Active call / pinned tab / dirty editor ALWAYS preserves current tab even for same-origin links
  assert.equal(
    shouldKeepInCurrentTab({
      noAutoNewTabs: true,
      userRequestedNewTab: false,
      preserveCurrentTab: true,
      hasDownload: false,
      targetUrl: 'https://app.example.com/subpage',
      currentUrl: 'https://app.example.com/'
    }),
    false
  );

  // User Ctrl/Middle/Shift-click ALWAYS opens a new tab even on same-origin
  assert.equal(
    shouldKeepInCurrentTab({
      noAutoNewTabs: true,
      userRequestedNewTab: true,
      hasDownload: false,
      targetUrl: 'https://news.example.com/article-2',
      currentUrl: 'https://news.example.com/'
    }),
    false
  );

  // OAuth / Checkout popups and explicit width/height modals are exempted
  assert.equal(
    shouldKeepInCurrentTab({
      noAutoNewTabs: true,
      userRequestedNewTab: false,
      targetUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      currentUrl: 'https://app.example.com/'
    }),
    false
  );
  assert.equal(
    shouldKeepInCurrentTab({
      noAutoNewTabs: true,
      userRequestedNewTab: false,
      features: 'width=500,height=600',
      targetUrl: 'https://app.example.com/share',
      currentUrl: 'https://app.example.com/'
    }),
    false
  );
  // Disabled setting allows automatic new tabs
  assert.equal(
    shouldKeepInCurrentTab({
      noAutoNewTabs: false,
      userRequestedNewTab: false,
      targetUrl: 'https://news.example.com/article-2',
      currentUrl: 'https://news.example.com/'
    }),
    false
  );

  // DOM Click-Hijack Classifier: hidden overlay, non-link popunder, target mismatch, detached anchor
  const overlayRes = classifyClickIntent({
    currentUrl: 'https://stream.example.com/watch',
    targetUrl: 'https://scam-pop.xyz/offer',
    isNewTab: true,
    isTrusted: true,
    isTransparentOverlay: true
  });
  assert.equal(overlayRes.suspicious, true);
  assert.equal(overlayRes.reasonCode, 'hidden_overlay');

  const videoClickRes = classifyClickIntent({
    currentUrl: 'https://stream.example.com/watch',
    targetUrl: 'https://scam-pop.xyz/offer',
    isNewTab: true,
    isTrusted: true,
    isInsideInteractiveControl: false
  });
  assert.equal(videoClickRes.suspicious, true);
  assert.equal(videoClickRes.reasonCode, 'click_hijack');

  const mismatchRes = classifyClickIntent({
    currentUrl: 'https://stream.example.com/watch',
    targetUrl: 'https://scam-pop.xyz/offer',
    isNewTab: true,
    isTrusted: true,
    isInsideInteractiveControl: true,
    clickedHref: 'https://stream.example.com/episode-2'
  });
  assert.equal(mismatchRes.suspicious, true);
  assert.equal(mismatchRes.reasonCode, 'link_hijack');

  const legitMeetLink = classifyClickIntent({
    currentUrl: 'https://calendar.google.com/calendar/u/0/r',
    targetUrl: 'https://meet.google.com/abc-defg-hij',
    isNewTab: true,
    isTrusted: true,
    isInsideInteractiveControl: true,
    clickedHref: 'https://meet.google.com/abc-defg-hij'
  });
  assert.equal(legitMeetLink.suspicious, false);

  // Regression guard: nav-guard-main.js must NEVER overwrite navigator.mediaDevices.getUserMedia
  // or getDisplayMedia (prevents colliding with meeting note-takers and screen recorders).
  const nodeFs = require('node:fs');
  const navGuardSrc = nodeFs.readFileSync(require.resolve('../content/nav-guard-main.js'), 'utf8');
  assert.equal(/\bgetUserMedia\s*=/.test(navGuardSrc), false);
  assert.equal(/\bgetDisplayMedia\s*=/.test(navGuardSrc), false);
});

test('Pinned Tabs Eager Preload: wakes unloaded or discarded background http(s) pinned tabs only', () => {
  assert.equal(
    shouldEagerLoadPinnedTab({ id: 1, pinned: true, incognito: false, active: false, status: 'unloaded', url: 'https://mail.google.com/mail/u/0/' }),
    true
  );
  assert.equal(
    shouldEagerLoadPinnedTab({ id: 2, pinned: true, incognito: false, active: false, discarded: true, status: 'complete', url: 'https://calendar.google.com/' }),
    true
  );
  assert.equal(
    shouldEagerLoadPinnedTab({ id: 3, pinned: true, incognito: false, active: false, status: 'complete', discarded: false, url: 'https://mail.google.com/' }),
    false
  );
  assert.equal(
    shouldEagerLoadPinnedTab({ id: 4, pinned: true, incognito: false, active: true, status: 'unloaded', url: 'https://mail.google.com/' }),
    false
  );
  assert.equal(
    shouldEagerLoadPinnedTab({ id: 5, pinned: false, incognito: false, active: false, status: 'unloaded', url: 'https://mail.google.com/' }),
    false
  );
  assert.equal(
    shouldEagerLoadPinnedTab({ id: 6, pinned: true, incognito: true, active: false, status: 'unloaded', url: 'https://mail.google.com/' }),
    false
  );
  assert.equal(
    shouldEagerLoadPinnedTab({ id: 7, pinned: true, incognito: false, active: false, status: 'unloaded', url: 'edge://settings' }),
    false
  );

  // Phase 2 preload queue ordering & deduplication
  const queue = selectPinnedTabsForPreload([
    { id: 12, index: 3, pinned: true, incognito: false, active: false, status: 'unloaded', url: 'https://docs.google.com/' },
    { id: 10, index: 0, pinned: true, incognito: false, active: false, status: 'unloaded', url: 'https://mail.google.com/' },
    { id: 11, index: 1, pinned: true, incognito: false, active: false, discarded: true, url: 'https://calendar.google.com/' },
    { id: 13, index: 2, pinned: true, incognito: false, active: true, status: 'unloaded', url: 'https://x.com/' }
  ], new Set([11]));
  assert.deepEqual(queue.map((t) => t.id), [10, 12]);
  assert.equal(
    isBlankWindowLaunch([
      { id: 1, incognito: false, url: 'chrome-extension://ednpmdiblmigkopkilpfnmmokcdpeiin/newtab/newtab.html?blank=1' }
    ]),
    true
  );
  assert.equal(
    isBlankWindowLaunch([
      { id: 1, incognito: false, url: 'chrome-extension://ednpmdiblmigkopkilpfnmmokcdpeiin/newtab/newtab.html?blank=1' },
      { id: 2, incognito: false, url: 'https://mail.google.com/' }
    ]),
    false
  );
});

test('dnr-adblock-rules.json uses strict valid MV3 ResourceType values and never blocks main_frame', () => {
  const fsMod = require('node:fs');
  const rulesPath = new URL('../background/dnr-adblock-rules.json', import.meta.url);
  const rules = JSON.parse(fsMod.readFileSync(rulesPath, 'utf8'));
  assert.ok(Array.isArray(rules) && rules.length >= 1000, `expected >= 1000 DNR rules, got ${rules.length}`);
  const validTypes = new Set([
    'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
    'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other'
  ]);
  for (const r of rules) {
    assert.ok(Number.isInteger(r.id) && r.id >= 1);
    assert.equal(r.action?.type, 'block');
    assert.ok(typeof r.condition?.urlFilter === 'string' && r.condition.urlFilter.length >= 4);
    assert.ok(Array.isArray(r.condition?.resourceTypes) && r.condition.resourceTypes.length > 0);
    for (const rt of r.condition.resourceTypes) {
      assert.ok(validTypes.has(rt), `invalid or main_frame DNR resourceType: ${rt}`);
    }
  }
});

test('Video Stall Recovery: skips YouTube native MSE/DASH player and never forces in-buffer seeks', () => {
  const { shouldUseExternalStallRecovery } = require('../content/video-quality-main.js');
  assert.equal(shouldUseExternalStallRecovery('www.youtube.com'), false);
  assert.equal(shouldUseExternalStallRecovery('m.youtube.com'), false);
  assert.equal(shouldUseExternalStallRecovery('www.youtube-nocookie.com'), false);
  assert.equal(shouldUseExternalStallRecovery('vimeo.com'), true);
  assert.equal(shouldUseExternalStallRecovery('stream.example.com'), true);

  // Regression guard: scheduleStallRecovery must never call findBufferedStallNudgeTarget
  // (imperative +0.08s seeks inside an already-loaded buffer flush MSE/HLS decoders and cause buffering loops).
  const nodeFs = require('node:fs');
  const src = nodeFs.readFileSync(require.resolve('../content/video-quality-main.js'), 'utf8');
  const schedIdx = src.indexOf('function scheduleStallRecovery');
  const schedSlice = src.slice(schedIdx, schedIdx + 1600);
  assert.equal(schedSlice.includes('findBufferedStallNudgeTarget'), false);
});

test('Private Session Lock is OFF by default and requires BOTH enabled=true and a configured PIN', () => {
  assert.equal(shouldPrivateLockEngage(), false);
  assert.equal(shouldPrivateLockEngage({ enabled: false, pinConfigured: false }), false);
  assert.equal(shouldPrivateLockEngage({ enabled: true, pinConfigured: false }), false);
  assert.equal(shouldPrivateLockEngage({ enabled: false, pinConfigured: true }), false);
  assert.equal(shouldPrivateLockEngage({ enabled: true, pinConfigured: true }), true);
});

test('Fast-Start Video ABR: YouTube quality range preserves downward safety floor and hls.js leaves startLevel=-1', () => {
  const { buildYouTubeQualityRange } = require('../content/video-quality-main.js');
  const range = buildYouTubeQualityRange(['hd2160', 'hd1080', 'hd720', 'large', 'medium', 'small'], 1080);
  assert.deepEqual(range, { min: 'medium', max: 'hd1080' });

  const nodeFs = require('node:fs');
  const src = nodeFs.readFileSync(require.resolve('../content/video-quality-main.js'), 'utf8');
  assert.equal(src.includes('this.startLevel = bestIdx'), false);
  assert.equal(src.includes('this.nextLevel = bestIdx'), false);
  assert.equal(src.includes('this.nextAutoLevel = bestIdx'), false);
  assert.equal(src.includes('this.autoLevelCapping = bestIdx'), true);
});

test('Zero-Clone YouTube Adblock: prunes /youtubei/v1/player in-place via resp.json() without cloning', async () => {
  const nodeFs = require('node:fs');
  const vm = require('node:vm');
  const src = nodeFs.readFileSync(require.resolve('../content/youtube-adblock-main.js'), 'utf8');
  let cloneCalls = 0;
  const fakeResp = {
    status: 200,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
    clone() { cloneCalls += 1; return fakeResp; },
    async json() {
      return { adPlacements: [{ id: 1 }], playerAds: [{ id: 2 }], videoDetails: { title: 'Clean' } };
    },
    async text() {
      return JSON.stringify({ adPlacements: [{ id: 1 }], videoDetails: { title: 'Clean' } });
    }
  };
  const sandbox = {
    document: {
      documentElement: { dataset: {} },
      readyState: 'complete',
      getElementById: () => null,
      addEventListener: () => {}
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 0,
    fetch: async () => fakeResp
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);

  const resp = await sandbox.fetch('https://www.youtube.com/youtubei/v1/player?key=abc');
  const data = await resp.json();
  assert.equal(cloneCalls, 0);
  assert.equal(data.adPlacements, undefined);
  assert.equal(data.playerAds, undefined);
  assert.equal(data.videoDetails.title, 'Clean');
});

test('Nav-Guard Zero-Reflow Proof: clicking video/play controls performs ZERO getComputedStyle/getBoundingClientRect calls', () => {
  const nodeFs = require('node:fs');
  const vm = require('node:vm');
  const src = nodeFs.readFileSync(require.resolve('../content/nav-guard-main.js'), 'utf8');
  let reflowCalls = 0;
  const listeners = new Map();
  class FakeElement {
    constructor(tag) {
      this.tagName = tag;
    }
    closest() { return null; }
    getBoundingClientRect() { reflowCalls += 1; return { width: 100, height: 40 }; }
    getAttribute() { return ''; }
    hasAttribute() { return false; }
  }
  const fakeDoc = {
    documentElement: { dataset: {} },
    body: {},
    activeElement: null,
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    querySelectorAll: () => []
  };
  const sandbox = {
    Element: FakeElement,
    HTMLAnchorElement: { prototype: { click() {} } },
    HTMLElement: { prototype: {} },
    Location: { prototype: {} },
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    document: fakeDoc,
    location: { href: 'https://www.youtube.com/watch?v=test', hostname: 'www.youtube.com', origin: 'https://www.youtube.com' },
    navigator: {},
    innerWidth: 1920,
    innerHeight: 1080,
    getComputedStyle() { reflowCalls += 1; return {}; },
    open: () => null,
    postMessage: () => {},
    addEventListener: () => {},
    URL,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    JSON,
    setTimeout,
    clearTimeout
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);

  const videoEl = new FakeElement('VIDEO');
  for (const evtName of ['pointerdown', 'mousedown', 'click']) {
    for (const fn of listeners.get(evtName) || []) {
      fn({ isTrusted: true, type: evtName, button: 0, target: videoEl });
    }
  }
  assert.equal(reflowCalls, 0, `expected 0 forced reflows on video click, got ${reflowCalls}`);
});

test('Video QoS aggregator: prioritizes fullscreen > playing/audible > idle across tabs', () => {
  assert.equal(computeAggregateVideoQosState(new Map(), new Set()), 'idle');
  assert.equal(computeAggregateVideoQosState(new Map(), new Set([42])), 'playing');
  assert.equal(computeAggregateVideoQosState(new Map([[1, 'playing']]), new Set()), 'playing');
  assert.equal(computeAggregateVideoQosState(new Map([[1, 'playing'], [2, 'fullscreen']]), new Set([42])), 'fullscreen');
});

test('MSE Stall Guard: skips external stall recovery on blob:/srcObject MSE players while keeping progressive MP4s', () => {
  assert.equal(shouldUseExternalStallRecovery('www.youtube.com'), false);
  assert.equal(shouldUseExternalStallRecovery('example-video.net', 'blob:https://example-video.net/1234'), false);
  assert.equal(shouldUseExternalStallRecovery('example-video.net', { currentSrc: 'blob:https://example-video.net/abcd' }), false);
  assert.equal(shouldUseExternalStallRecovery('example-video.net', { srcObject: {} }), false);
  assert.equal(shouldUseExternalStallRecovery('example-video.net', { currentSrc: 'https://cdn.example-video.net/clip.mp4' }), true);
});

test('Initial-Start PTS Gap Rescue: snaps frozen t=0 HAVE_METADATA videos past priming offset without touching mid-stream', async () => {
  // Frozen at t=0.00 in readyState=1 with [0.02, 69.54] buffered -> snaps to 0.03
  assert.equal(findInitialStartGapTarget(0, 1, [[0.02, 69.54]], 0), 0.03);
  assert.equal(findInitialStartGapTarget(0, 1, [[0.02, 4.9]], 0), 0.03);
  // Frozen at t=0.10 in readyState=1 with 0 frames & 32s buffered -> nudges +0.04s to wake decode
  assert.equal(findInitialStartGapTarget(0.1, 1, [[0.02, 32.23]], 0), 0.14);
  // Already presented frames or decoding (readyState >= 2) or mid-stream (currentTime >= 0.25) -> no-op
  assert.equal(findInitialStartGapTarget(0.1, 1, [[0.02, 32.23]], 1), null);
  assert.equal(findInitialStartGapTarget(0, 2, [[0.02, 69.54]], 0), null);
  assert.equal(findInitialStartGapTarget(1.5, 1, [[0.02, 69.54]], 0), null);
  // Too little buffered -> no-op
  assert.equal(findInitialStartGapTarget(0, 1, [[0.02, 0.2]], 0), null);
  // dark-exclude.js must NEVER call chrome.storage.session directly from content scripts
  const fs = await import('node:fs');
  const darkSrc = fs.readFileSync(new URL('../content/dark-exclude.js', import.meta.url), 'utf8');
  assert.equal(/chrome\.storage\.session\s*\??\./.test(darkSrc), false, 'dark-exclude.js must not access TRUSTED-only chrome.storage.session');
});

test('5x Wi-Fi Jitter HLS Cushion: deepens default buffer and speeds retry without shrinking larger site configs', () => {
  const defaultCfg = {
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    fragLoadingMaxRetry: 4,
    fragLoadingRetryDelay: 1000,
    nudgeMaxRetry: 3
  };
  assert.equal(applyJitterResilientHlsConfig(defaultCfg), true);
  assert.equal(defaultCfg.maxBufferLength, 45);
  assert.equal(defaultCfg.maxMaxBufferLength, 90);
  assert.equal(defaultCfg.fragLoadingMaxRetry, 6);
  assert.equal(defaultCfg.fragLoadingRetryDelay, 500);
  assert.equal(defaultCfg.nudgeMaxRetry, 8);

  const alreadyDeep = {
    maxBufferLength: 60,
    maxMaxBufferLength: 120,
    fragLoadingMaxRetry: 10,
    fragLoadingRetryDelay: 300,
    nudgeMaxRetry: 12
  };
  assert.equal(applyJitterResilientHlsConfig(alreadyDeep), false);
  assert.equal(alreadyDeep.maxBufferLength, 60);
  assert.equal(alreadyDeep.fragLoadingRetryDelay, 300);
});

test('Instant Window Close Hygiene: video-quality-bridge never fires synchronous IPC on pagehide', async () => {
  const fs = await import('node:fs');
  const bridgeSrc = fs.readFileSync(new URL('../content/video-quality-bridge.js', import.meta.url), 'utf8');
  assert.equal(/pagehide[\s\S]{0,120}reportVideoState/.test(bridgeSrc), false, 'pagehide must not fire synchronous video state IPC');
});

test('Dedicated Embedded Video Iframe Preload: upgrades preload=metadata only inside single-video subframes', () => {
  assert.equal(shouldPromoteDedicatedIframePreload({ isSubframe: true, videoCount: 1, preload: 'metadata', readyState: 0, saveData: false }), true);
  assert.equal(shouldPromoteDedicatedIframePreload({ isSubframe: true, videoCount: 1, preload: 'none', readyState: 1, saveData: false }), true);
  // Never runs on top-level feed pages, multi-video grids, saveData, or already-buffered videos
  assert.equal(shouldPromoteDedicatedIframePreload({ isSubframe: false, videoCount: 1, preload: 'metadata', readyState: 0, saveData: false }), false);
  assert.equal(shouldPromoteDedicatedIframePreload({ isSubframe: true, videoCount: 2, preload: 'metadata', readyState: 0, saveData: false }), false);
  assert.equal(shouldPromoteDedicatedIframePreload({ isSubframe: true, videoCount: 1, preload: 'metadata', readyState: 0, saveData: true }), false);
  assert.equal(shouldPromoteDedicatedIframePreload({ isSubframe: true, videoCount: 1, preload: 'auto', readyState: 0, saveData: false }), false);
  assert.equal(shouldPromoteDedicatedIframePreload({ isSubframe: true, videoCount: 1, preload: 'metadata', readyState: 3, saveData: false }), false);
});

test('Preloaded Multi-Source Startup Guard: preserves active promoted stream against ad-fallback src reset & load()', () => {
  const siblings = new Set(['https://cdn.example/360.mp4', 'https://cdn.example/720.mp4', 'https://cdn.example/1080.mp4']);
  // Preserves active preloading 1080p stream when ad-fallback resets src to 360p sibling
  assert.equal(shouldPreservePreloadedSource({
    isPromoted: true,
    hasPlayed: false,
    hasError: false,
    currentTime: 0,
    readyState: 0,
    networkState: 2,
    currentSrc: 'https://cdn.example/1080.mp4',
    nextSrc: 'https://cdn.example/360.mp4',
    siblingUrls: siblings
  }), true);
  // Preserves already-buffered stream against same-URL re-assignment
  assert.equal(shouldPreservePreloadedSource({
    isPromoted: true,
    hasPlayed: false,
    hasError: false,
    currentTime: 0,
    readyState: 4,
    networkState: 1,
    currentSrc: 'https://cdn.example/1080.mp4',
    nextSrc: 'https://cdn.example/1080.mp4',
    siblingUrls: siblings
  }), true);
  // Allows unrelated URLs (e.g. next playlist item), post-play quality changes, and error recovery
  assert.equal(shouldPreservePreloadedSource({
    isPromoted: true,
    hasPlayed: false,
    hasError: false,
    currentTime: 0,
    readyState: 4,
    networkState: 1,
    currentSrc: 'https://cdn.example/1080.mp4',
    nextSrc: 'https://cdn.example/other-video.mp4',
    siblingUrls: siblings
  }), false);
  assert.equal(shouldPreservePreloadedSource({
    isPromoted: true,
    hasPlayed: true,
    hasError: false,
    currentTime: 0,
    readyState: 4,
    networkState: 1,
    currentSrc: 'https://cdn.example/1080.mp4',
    nextSrc: 'https://cdn.example/360.mp4',
    siblingUrls: siblings
  }), false);
  assert.equal(shouldPreservePreloadedSource({
    isPromoted: true,
    hasPlayed: false,
    hasError: true,
    currentTime: 0,
    readyState: 0,
    networkState: 2,
    currentSrc: 'https://cdn.example/1080.mp4',
    nextSrc: 'https://cdn.example/360.mp4',
    siblingUrls: siblings
  }), false);
  // Redundant load() right after src preservation is skipped while active/buffered, allowed after play/error
  assert.equal(shouldSkipRedundantInitialLoad({
    isPromoted: true,
    hasPlayed: false,
    hasError: false,
    currentTime: 0,
    readyState: 1,
    networkState: 2,
    currentSrc: 'https://cdn.example/1080.mp4',
    bestSrc: 'https://cdn.example/1080.mp4',
    preservedRecently: true
  }), true);
  assert.equal(shouldSkipRedundantInitialLoad({
    isPromoted: true,
    hasPlayed: true,
    hasError: false,
    currentTime: 2.5,
    readyState: 4,
    networkState: 1,
    currentSrc: 'https://cdn.example/1080.mp4',
    bestSrc: 'https://cdn.example/1080.mp4',
    preservedRecently: false
  }), false);
});

test('Foreground Single-Hero Preload & Cross-Tab Budget: primes only foreground watch videos, skips YouTube/feeds/background/busy tabs, caps at 12s', () => {
  // Cross-tab budget: allows when idle, blocks when another tab is playing, fullscreen, audible, or in a Meet call
  assert.equal(canTabPreloadHeroVideo(10, new Map(), new Set(), false), true);
  assert.equal(canTabPreloadHeroVideo(10, new Map([[10, 'playing']]), new Set([10]), false), true);
  assert.equal(canTabPreloadHeroVideo(10, new Map([[20, 'playing']]), new Set(), false), false);
  assert.equal(canTabPreloadHeroVideo(10, new Map([[20, 'fullscreen']]), new Set(), false), false);
  assert.equal(canTabPreloadHeroVideo(10, new Map(), new Set([20]), false), false);
  assert.equal(canTabPreloadHeroVideo(10, new Map(), new Set(), true), false);

  // Managed adaptive streaming & feed platforms are never touched (protects YouTube homescreen transitions & X feeds)
  assert.equal(isManagedAdaptivePlatformHost('www.youtube.com'), true);
  assert.equal(isManagedAdaptivePlatformHost('x.com'), true);
  assert.equal(isManagedAdaptivePlatformHost('www.netflix.com'), true);
  assert.equal(isManagedAdaptivePlatformHost('www.twitch.tv'), true);
  assert.equal(isManagedAdaptivePlatformHost('video.example.org'), false);

  const baseHero = {
    hostname: 'video.example.org',
    isSubframe: false,
    isVisible: true,
    videoCount: 1,
    preload: 'metadata',
    bufferedSeconds: 2.5,
    paused: true,
    ended: false,
    autoplay: false,
    loop: false,
    hasError: false,
    src: 'https://cdn.example.org/clip.mp4',
    hasSrcObject: false,
    hasSourceChild: false,
    rectWidth: 960,
    rectHeight: 540,
    inViewport: true,
    saveData: false,
    effectiveType: '4g'
  };
  assert.equal(shouldPrimeHeroVideoPreload(baseHero), true);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, isSubframe: true, rectWidth: 0, rectHeight: 0, inViewport: false }), true);
  // Negative guards: YouTube, background tab, multi-video grid, blob/MSE, offscreen/tiny, autoplay, 2g/saveData
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, hostname: 'www.youtube.com' }), false);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, isVisible: false }), false);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, videoCount: 2 }), false);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, src: 'blob:https://video.example.org/abc' }), false);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, hasSrcObject: true }), false);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, rectWidth: 200, rectHeight: 120 }), false);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, inViewport: false }), false);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, autoplay: true }), false);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, bufferedSeconds: 12.5 }), false);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, saveData: true }), false);
  assert.equal(shouldPrimeHeroVideoPreload({ ...baseHero, effectiveType: '2g' }), false);

  // 12-second pre-play cap triggers only while primed and paused
  assert.equal(shouldCapPausedPreload({ isPrimed: true, paused: true, bufferedSeconds: 11.9 }), false);
  assert.equal(shouldCapPausedPreload({ isPrimed: true, paused: true, bufferedSeconds: 12.1 }), true);
  assert.equal(shouldCapPausedPreload({ isPrimed: true, paused: false, bufferedSeconds: 15.0 }), false);
  assert.equal(shouldCapPausedPreload({ isPrimed: false, paused: true, bufferedSeconds: 20.0 }), false);
});

test('Meet Camera Guard: recovers transient NotReadable/Abort/Overconstrained errors and never retries permission denials', () => {
  const { isRecoverableCameraError, relaxVideoConstraints } = require('../content/meet-camera-guard.js');

  assert.equal(isRecoverableCameraError({ name: 'NotReadableError', message: 'Could not start video source' }), true);
  assert.equal(isRecoverableCameraError({ name: 'AbortError', message: 'Starting videoinput failed' }), true);
  assert.equal(isRecoverableCameraError({ name: 'OverconstrainedError', message: '' }), true);
  assert.equal(isRecoverableCameraError({ name: 'NotAllowedError', message: 'Permission denied' }), false);
  assert.equal(isRecoverableCameraError({ name: 'SecurityError', message: 'Blocked' }), false);

  const strict = {
    audio: true,
    video: { deviceId: { exact: 'cam-1' }, width: { exact: 3840 }, height: { exact: 2160 }, frameRate: { exact: 60 } }
  };
  const relaxedKeepDev = relaxVideoConstraints(strict, { dropExactDevice: false });
  assert.deepEqual(relaxedKeepDev.video.deviceId, { exact: 'cam-1' });
  assert.deepEqual(relaxedKeepDev.video.width, { ideal: 1280 });
  assert.deepEqual(relaxedKeepDev.video.height, { ideal: 720 });
  assert.deepEqual(relaxedKeepDev.video.frameRate, { ideal: 30 });
  assert.equal(relaxedKeepDev.audio, true);

  const relaxedDropDev = relaxVideoConstraints(strict, { dropExactDevice: true });
  assert.deepEqual(relaxedDropDev.video.deviceId, { ideal: 'cam-1' });
});

test('CSS fetcher bounds retained text and URLs, refreshes hits and accounts for racing requests', async () => {
  const { createCssFetcher } = await import('../background/service-worker.js');
  const calls = [];
  const body = 'x'.repeat(1024 * 1024);
  const get = createCssFetcher(async (url, options) => {
    assert.equal(options.credentials, 'omit');
    calls.push(url);
    return { ok: true, text: async () => body };
  });
  await Promise.all([get('a'), get('a')]);
  await get('b');
  await get('c');
  assert.equal((await get('a')).cssText, body);
  await get('d'); // Four 1 Mi-character bodies plus keys exceed the budget.
  await get('a');
  await get('b');
  assert.deepEqual(calls, ['a', 'a', 'b', 'c', 'd', 'b']);
});

test('CSS fetcher retains at most 200 small sheets and never caches oversized responses', async () => {
  const { createCssFetcher } = await import('../background/service-worker.js');
  let calls = 0;
  const get = createCssFetcher(async url => {
    calls++;
    return { ok: true, text: async () => url === 'large' ? 'x'.repeat(2 * 1024 * 1024 + 1) : '' };
  });
  for (let i = 0; i <= 200; i++) await get(String(i));
  await get('1');
  await get('0');
  assert.equal(calls, 202);
  assert.equal((await get('large')).ok, false);
  assert.equal((await get('large')).ok, false);
  assert.equal(calls, 204);
});

test('Window Fullscreen: tiled detection handles 4-up TV quadrants, split-screen, and maximized windows', () => {
  // 4-up quadrant on a 4K TV (3840x2120 avail)
  assert.equal(isWindowTiled({ outerWidth: 1920, outerHeight: 1060, availWidth: 3840, availHeight: 2120 }), true);
  // Half-screen left/right split
  assert.equal(isWindowTiled({ outerWidth: 1920, outerHeight: 2120, availWidth: 3840, availHeight: 2120 }), true);
  // Maximized window on Windows 11 (outerWidth slightly exceeds availWidth due to invisible borders)
  assert.equal(isWindowTiled({ outerWidth: 3856, outerHeight: 2136, availWidth: 3840, availHeight: 2120 }), false);
  // Near-full single window (92% x 95%)
  assert.equal(isWindowTiled({ outerWidth: 3532, outerHeight: 2014, availWidth: 3840, availHeight: 2120 }), false);
  // Invalid / zero metrics fail safe to false
  assert.equal(isWindowTiled({ outerWidth: 0, outerHeight: 0, availWidth: 3840, availHeight: 2120 }), false);
});

test('Window Fullscreen: mode resolution and Shift modifier override matrix', () => {
  assert.equal(normalizeWindowFullscreenMode('auto'), 'auto');
  assert.equal(normalizeWindowFullscreenMode('ALWAYS'), 'always');
  assert.equal(normalizeWindowFullscreenMode('off'), 'off');
  assert.equal(normalizeWindowFullscreenMode('bogus'), 'auto');

  // Auto mode: tiled -> window fullscreen; maximized -> monitor fullscreen
  assert.equal(shouldUseWindowFullscreen({ mode: 'auto', isTiled: true, shiftKey: false }), true);
  assert.equal(shouldUseWindowFullscreen({ mode: 'auto', isTiled: false, shiftKey: false }), false);
  // Shift modifier inverts Auto mode in both directions
  assert.equal(shouldUseWindowFullscreen({ mode: 'auto', isTiled: true, shiftKey: true }), false);
  assert.equal(shouldUseWindowFullscreen({ mode: 'auto', isTiled: false, shiftKey: true }), true);

  // Always mode + Shift override
  assert.equal(shouldUseWindowFullscreen({ mode: 'always', isTiled: false, shiftKey: false }), true);
  assert.equal(shouldUseWindowFullscreen({ mode: 'always', isTiled: false, shiftKey: true }), false);

  // Off mode + Shift override
  assert.equal(shouldUseWindowFullscreen({ mode: 'off', isTiled: true, shiftKey: false }), false);
  assert.equal(shouldUseWindowFullscreen({ mode: 'off', isTiled: true, shiftKey: true }), true);
});

test('Window Fullscreen: pickPlayerContainer resolves known player wrapper without overshooting', () => {
  const playerDiv = { id: 'movie_player', getBoundingClientRect: () => ({ width: 800, height: 450 }) };
  const videoEl = {
    closest: (sel) => (sel === '#movie_player' ? playerDiv : null),
    getBoundingClientRect: () => ({ width: 800, height: 450 })
  };
  assert.equal(pickPlayerContainer(videoEl), playerDiv);
});

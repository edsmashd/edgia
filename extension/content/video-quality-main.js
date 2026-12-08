(() => {
  const YT_LEVEL_HEIGHT = {
    highres: 4320,
    hd2160: 2160,
    hd1440: 1440,
    hd1080: 1080,
    hd720: 720,
    large: 480,
    medium: 360,
    small: 240,
    tiny: 144
  };

  function pickBestQualityHeight(availableHeights, targetHeight) {
    const target = Number(targetHeight);
    if (!Number.isFinite(target) || target <= 0) return null;
    const nums = Array.from(
      new Set(
        (availableHeights || [])
          .map((h) => Number(h))
          .filter((h) => Number.isFinite(h) && h > 0)
      )
    );
    if (nums.length === 0) return null;
    if (nums.includes(target)) return target;

    const below = nums.filter((h) => h < target).sort((a, b) => b - a);
    if (below.length > 0) return below[0];

    const above = nums.filter((h) => h > target).sort((a, b) => a - b);
    return above[0] ?? null;
  }

  function pickBestYouTubeQuality(availableLevels, targetHeight) {
    const target = Number(targetHeight);
    if (!Number.isFinite(target) || target <= 0) return null;
    if (!Array.isArray(availableLevels) || availableLevels.length === 0) return null;

    const candidates = availableLevels
      .filter((lvl) => lvl && lvl !== 'auto' && YT_LEVEL_HEIGHT[lvl])
      .map((lvl) => ({ lvl, h: YT_LEVEL_HEIGHT[lvl] }));
    if (candidates.length === 0) return null;

    const bestH = pickBestQualityHeight(candidates.map((c) => c.h), target);
    const hit = candidates.find((c) => c.h === bestH);
    return hit ? hit.lvl : null;
  }

  function parseHeightHint(str) {
    if (!str) return null;
    const m = String(str).match(/(?:^|[^0-9])(2160|1440|1080|720|540|480|360|240)p?(?:$|[^0-9])/i);
    return m ? Number(m[1]) : null;
  }

  function normalizeBufferedRanges(ranges) {
    if (!ranges) return [];
    const out = [];
    if (typeof ranges.length === 'number' && typeof ranges.start === 'function' && typeof ranges.end === 'function') {
      for (let i = 0; i < ranges.length; i += 1) {
        const s = Number(ranges.start(i));
        const e = Number(ranges.end(i));
        if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
          out.push([s, e]);
        }
      }
      return out;
    }
    if (Array.isArray(ranges)) {
      for (const r of ranges) {
        if (Array.isArray(r) && r.length >= 2) {
          const s = Number(r[0]);
          const e = Number(r[1]);
          if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
            out.push([s, e]);
          }
        }
      }
    }
    return out;
  }

  function findBufferedGapJumpTarget(currentTime, ranges) {
    const t = Number(currentTime);
    if (!Number.isFinite(t) || t < 0) return null;
    const pairs = normalizeBufferedRanges(ranges);
    if (pairs.length === 0) return null;

    for (const [start, end] of pairs) {
      if (start <= t + 0.01 && end - t >= 0.25) {
        return null;
      }
    }

    let bestStart = null;
    for (const [start, end] of pairs) {
      if (start > t + 0.005 && start <= t + 2.5 && end - start >= 0.5) {
        if (bestStart === null || start < bestStart) {
          bestStart = start;
        }
      }
    }
    if (bestStart === null) return null;
    return Number((bestStart + 0.02).toFixed(3));
  }

  const HERO_PRELOAD_CAP_SEC = 12;

  function isManagedAdaptivePlatformHost(hostname) {
    const h = String(hostname || '').trim().toLowerCase();
    if (!h) return false;
    return /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|x\.com|twitter\.com|twitch\.tv|netflix\.com|primevideo\.com|disneyplus\.com|hulu\.com|max\.com|tv\.apple\.com|tiktok\.com|instagram\.com|reddit\.com|vimeo\.com)$/i.test(h);
  }

  function shouldPromoteDedicatedIframePreload({ isSubframe, videoCount, preload, readyState, saveData }) {
    if (!isSubframe || saveData) return false;
    if ((Number(videoCount) || 0) !== 1) return false;
    if ((Number(readyState) || 0) >= 3) return false;
    const p = String(preload || '').trim().toLowerCase();
    return p === '' || p === 'none' || p === 'metadata';
  }

  function shouldPrimeHeroVideoPreload({
    hostname,
    isSubframe,
    isVisible,
    videoCount,
    preload,
    bufferedSeconds = 0,
    paused,
    ended,
    autoplay,
    loop,
    hasError,
    src,
    hasSrcObject,
    hasSourceChild,
    rectWidth,
    rectHeight,
    inViewport,
    saveData,
    effectiveType
  }) {
    if (!isVisible || saveData) return false;
    const eff = String(effectiveType || '').trim().toLowerCase();
    if (eff === 'slow-2g' || eff === '2g') return false;
    if (isManagedAdaptivePlatformHost(hostname)) return false;
    if ((Number(videoCount) || 0) !== 1) return false;
    if (!paused || ended || autoplay || loop || hasError) return false;
    if (hasSrcObject) return false;
    const s = String(src || '').trim();
    if (/^blob:/i.test(s)) return false;
    if (!s && !hasSourceChild) return false;
    if ((Number(bufferedSeconds) || 0) >= HERO_PRELOAD_CAP_SEC) return false;
    if (!isSubframe) {
      if (!inViewport) return false;
      if ((Number(rectWidth) || 0) < 320 || (Number(rectHeight) || 0) < 180) return false;
    }
    const p = String(preload || '').trim().toLowerCase();
    return p === '' || p === 'none' || p === 'metadata';
  }

  function shouldCapPausedPreload({ isPrimed, paused, bufferedSeconds, capSeconds = HERO_PRELOAD_CAP_SEC }) {
    if (!isPrimed || !paused) return false;
    const b = Number(bufferedSeconds);
    const cap = Number(capSeconds) || HERO_PRELOAD_CAP_SEC;
    return Number.isFinite(b) && b >= cap;
  }

  function shouldPreservePreloadedSource({
    isPromoted,
    hasPlayed,
    hasError,
    currentTime,
    readyState,
    networkState,
    currentSrc,
    nextSrc,
    siblingUrls
  }) {
    if (!isPromoted || hasPlayed || hasError) return false;
    const t = Number(currentTime);
    if (!Number.isFinite(t) || t >= 0.25) return false;
    const rs = Number(readyState) || 0;
    const ns = Number(networkState) || 0;
    // Only preserve when the promoted stream is actively loading (NETWORK_LOADING=2) or already has metadata/buffer.
    if (rs < 1 && ns !== 2) return false;
    const cur = String(currentSrc || '').trim();
    const nxt = String(nextSrc || '').trim();
    if (!cur || !nxt) return false;
    if (nxt === cur) return true;
    if (siblingUrls instanceof Set) return siblingUrls.has(nxt);
    if (Array.isArray(siblingUrls)) return siblingUrls.includes(nxt);
    return false;
  }

  function shouldSkipRedundantInitialLoad({
    isPromoted,
    hasPlayed,
    hasError,
    currentTime,
    readyState,
    networkState,
    currentSrc,
    bestSrc,
    preservedRecently
  }) {
    if (!isPromoted || hasPlayed || hasError) return false;
    const t = Number(currentTime);
    if (!Number.isFinite(t) || t >= 0.25) return false;
    const rs = Number(readyState) || 0;
    const ns = Number(networkState) || 0;
    if (rs < 1 && ns !== 2) return false;
    return Boolean(preservedRecently) || (Boolean(bestSrc) && String(currentSrc || '').trim() === String(bestSrc).trim());
  }

  function applyJitterResilientHlsConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    let changed = false;
    // Deepen forward buffer & speed up retry recovery so 5x Wi-Fi jitter bursts never empty MSE
    if (typeof cfg.maxBufferLength === 'number' && cfg.maxBufferLength > 0 && cfg.maxBufferLength < 45) {
      cfg.maxBufferLength = 45;
      changed = true;
    }
    if (typeof cfg.maxMaxBufferLength === 'number' && cfg.maxMaxBufferLength > 0 && cfg.maxMaxBufferLength < 90) {
      cfg.maxMaxBufferLength = 90;
      changed = true;
    }
    if (typeof cfg.fragLoadingMaxRetry === 'number' && cfg.fragLoadingMaxRetry >= 0 && cfg.fragLoadingMaxRetry < 6) {
      cfg.fragLoadingMaxRetry = 6;
      changed = true;
    }
    if (typeof cfg.fragLoadingRetryDelay === 'number' && cfg.fragLoadingRetryDelay > 500) {
      cfg.fragLoadingRetryDelay = 500;
      changed = true;
    }
    if (typeof cfg.nudgeMaxRetry === 'number' && cfg.nudgeMaxRetry >= 0 && cfg.nudgeMaxRetry < 8) {
      cfg.nudgeMaxRetry = 8;
      changed = true;
    }
    return changed;
  }

  function findInitialStartGapTarget(currentTime, readyState, ranges, totalVideoFrames = 0) {
    const t = Number(currentTime);
    const rs = Number(readyState);
    if (!Number.isFinite(t) || t < 0 || t >= 0.25) return null;
    if (!Number.isFinite(rs) || rs > 1) return null;
    if ((Number(totalVideoFrames) || 0) > 0) return null;
    const pairs = normalizeBufferedRanges(ranges);
    if (pairs.length === 0) return null;
    const [start, end] = pairs[0];
    // Case 1: Frozen-at-0 initial PTS priming offset (e.g. MPEG-TS AAC priming at 0.02s while
    // currentTime sits at 0.00s in HAVE_METADATA=1 with seconds of video already buffered).
    if (t < 0.05 && start > t + 0.005 && start <= 1.5 && end - start >= 0.5) {
      return Number((start + 0.01).toFixed(3));
    }
    // Case 2: Frozen at t < 0.25 in HAVE_METADATA=1 with zero presented frames even though
    // >= 2.0s is already buffered across t (e.g. MSE player set t=0.10 before IDR keyframe
    // ready and Chromium waits 1.8s+ for a watchdog seek). A tiny +0.04s nudge wakes decode.
    if (start <= t + 0.02 && end - t >= 2.0) {
      return Number((t + 0.04).toFixed(3));
    }
    return null;
  }

  function findBufferedStallNudgeTarget(currentTime, ranges) {
    const t = Number(currentTime);
    if (!Number.isFinite(t) || t < 0) return null;
    const pairs = normalizeBufferedRanges(ranges);
    if (pairs.length === 0) return null;

    // Video is stalled INSIDE an already-loaded buffer range with >= 1.0s ahead
    // (common in InPrivate / MSE when audio/video PTS or hardware decoder stalls).
    for (const [start, end] of pairs) {
      if (start <= t + 0.05 && end - t >= 1.0) {
        return Number(Math.min(t + 0.08, end - 0.25).toFixed(3));
      }
    }
    return null;
  }

  function pickBestLevelIndex(levels, targetHeight) {
    if (!Array.isArray(levels) || levels.length === 0) return -1;
    const target = Number(targetHeight);
    if (!Number.isFinite(target) || target <= 0) return -1;

    const mapped = levels
      .map((lvl, idx) => {
        if (typeof lvl === 'number') {
          return { idx, h: Number.isFinite(lvl) && lvl > 0 ? lvl : null, bw: 0 };
        }
        if (!lvl || typeof lvl !== 'object') return { idx, h: null, bw: 0 };
        const rawH = Number(lvl.height);
        const urlStr = Array.isArray(lvl.url) ? lvl.url[0] : lvl.url;
        const h = (Number.isFinite(rawH) && rawH > 0)
          ? rawH
          : parseHeightHint(lvl.name || lvl.label || lvl.attrs?.NAME || urlStr || '');
        const bw = Number(lvl.bitrate || lvl.bandwidth || 0) || 0;
        return { idx, h, bw };
      })
      .filter((x) => x.h);

    if (mapped.length === 0) return -1;
    const bestH = pickBestQualityHeight(mapped.map((x) => x.h), target);
    if (!bestH) return -1;

    let winner = null;
    for (const item of mapped) {
      if (item.h !== bestH) continue;
      if (!winner || item.bw > winner.bw) {
        winner = item;
      }
    }
    return winner ? winner.idx : -1;
  }

  function shouldUseExternalStallRecovery(hostname, videoOrSrc) {
    const h = String(hostname || '').trim().toLowerCase();
    // YouTube uses its own native DASH/MSE ABR & decode-recovery loop; external imperative
    // `video.currentTime` nudges flush its IDR keyframe queue and cause buffering/judder
    // under CPU load.
    if (/(^|\.)(youtube|youtube-nocookie)\.com$/i.test(h)) {
      return false;
    }
    // Any MediaSource/MSE player (hls.js, dash.js, shaka, video.js VHS, custom blob: players)
    // runs its own JS buffer & gap-jump controller; external seeks fight its SourceBuffer and
    // trigger re-buffering/decoder flushes inside already-loaded bars.
    if (typeof videoOrSrc === 'string') {
      if (/^blob:/i.test(videoOrSrc.trim())) return false;
    } else if (videoOrSrc && typeof videoOrSrc === 'object') {
      if (videoOrSrc.srcObject) return false;
      const src = String(videoOrSrc.currentSrc || videoOrSrc.src || '').trim();
      if (/^blob:/i.test(src)) return false;
    }
    return true;
  }

  function buildYouTubeQualityRange(availableLevels, targetHeight) {
    const chosen = pickBestYouTubeQuality(availableLevels, targetHeight);
    if (!chosen) return null;
    const valid = (availableLevels || []).filter((lvl) => lvl && lvl !== 'auto' && YT_LEVEL_HEIGHT[lvl]);
    // Keep a downward ABR safety floor (e.g. medium/360p or lowest available) so YouTube
    // prefers `chosen` via setPlaybackQuality() yet can gracefully dip instead of buffering.
    const floor = valid.includes('medium')
      ? 'medium'
      : (valid[valid.length - 1] || chosen);
    return { min: floor, max: chosen };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      pickBestQualityHeight,
      pickBestYouTubeQuality,
      buildYouTubeQualityRange,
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
    };
  }

  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }

  function getPreferredHeight() {
    const raw = document.documentElement?.dataset?.edgierPreferredHeight;
    if (raw === undefined || raw === '') return 1080;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 1080;
  }

  let lastAppliedYtKey = '';
  let manualYtOverrideVideoId = '';
  let ytRetryTimerA = null;
  let ytRetryTimerB = null;
  const appliedVideoSrcs = new WeakMap();
  const appliedHlsSrcs = new WeakMap();
  const promotedMultiSourceMap = new WeakMap();
  const primedHeroPreloadVideos = new WeakMap();
  const playedVideos = new WeakSet();
  const trackedVideos = new Set();

  let preloadBudgetSeq = 0;
  const preloadBudgetWaiters = new Map();
  let lastBudgetResult = null; // { allowed, ts }
  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.type !== 'EDGIER_PRELOAD_BUDGET_RES') return;
    const cb = preloadBudgetWaiters.get(ev.data.id);
    if (!cb) return;
    preloadBudgetWaiters.delete(ev.data.id);
    const allowed = ev.data.allowed === true;
    lastBudgetResult = { allowed, ts: Date.now() };
    try { cb(allowed); } catch {}
  });

  function queryCrossTabPreloadBudget(cb) {
    const now = Date.now();
    if (lastBudgetResult && now - lastBudgetResult.ts < 800) {
      cb(lastBudgetResult.allowed);
      return;
    }
    const id = ++preloadBudgetSeq;
    let settled = false;
    const finish = (allowed) => {
      if (settled) return;
      settled = true;
      preloadBudgetWaiters.delete(id);
      cb(allowed);
    };
    preloadBudgetWaiters.set(id, finish);
    setTimeout(() => finish(false), 1200);
    try {
      window.postMessage({ type: 'EDGIER_PRELOAD_BUDGET_REQ', id }, '*');
    } catch {
      finish(false);
    }
  }

  // Preserve preloaded multi-<source> streams when an ad-fallback player resets video.src to a
  // lower-resolution sibling and calls load() on Play click (avoids aborting the in-flight moov
  // download and triggering duplicate concurrent connections on rate-limited media CDNs).
  try {
    const srcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    const origLoad = HTMLMediaElement.prototype.load;
    if (srcDesc && typeof srcDesc.set === 'function' && srcDesc.configurable) {
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        configurable: true,
        enumerable: srcDesc.enumerable,
        get() {
          return srcDesc.get.call(this);
        },
        set(val) {
          const entry = promotedMultiSourceMap.get(this);
          if (entry && typeof val === 'string' && val) {
            let resolved = val;
            try { resolved = new URL(val, location.href).href; } catch {}
            const activeSrc = this.currentSrc || srcDesc.get.call(this) || '';
            if (shouldPreservePreloadedSource({
              isPromoted: true,
              hasPlayed: playedVideos.has(this),
              hasError: Boolean(this.error),
              currentTime: this.currentTime,
              readyState: this.readyState,
              networkState: this.networkState,
              currentSrc: activeSrc,
              nextSrc: resolved,
              siblingUrls: entry.siblingUrls
            })) {
              entry.lastPreservedAt = Date.now();
              return;
            }
          }
          return srcDesc.set.call(this, val);
        }
      });
    }
    if (typeof origLoad === 'function') {
      HTMLMediaElement.prototype.load = function edgierLoad() {
        const entry = promotedMultiSourceMap.get(this);
        if (entry) {
          const activeSrc = this.currentSrc || this.src || '';
          const preservedRecently = (Date.now() - (entry.lastPreservedAt || 0)) <= 500;
          if (shouldSkipRedundantInitialLoad({
            isPromoted: true,
            hasPlayed: playedVideos.has(this),
            hasError: Boolean(this.error),
            currentTime: this.currentTime,
            readyState: this.readyState,
            networkState: this.networkState,
            currentSrc: activeSrc,
            bestSrc: entry.bestSrc,
            preservedRecently
          })) {
            // If metadata/buffer is already ready, wake players waiting on loadedmetadata/canplay after load().
            if (this.readyState >= 1) {
              const target = this;
              queueMicrotask(() => {
                try {
                  if (target.readyState >= 1) target.dispatchEvent(new Event('loadedmetadata'));
                  if (target.readyState >= 3) target.dispatchEvent(new Event('canplay'));
                } catch {}
              });
            }
            return;
          }
        }
        return origLoad.apply(this, arguments);
      };
    }
  } catch {}

  const VIDEO_OVERLAY_STYLE_ID = 'edgier-video-overlay-opt';

  function ensureVideoOverlayStyle() {
    if (document.getElementById(VIDEO_OVERLAY_STYLE_ID)) return;
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const style = document.createElement('style');
    style.id = VIDEO_OVERLAY_STYLE_ID;
    // Scope backdrop-filter suppression strictly to the local playing video container (never on <html>)
    // so Blink never invalidates styles across 5,000+ feed nodes on X/YouTube while still preserving
    // Windows DirectComposition hardware video overlays (MPO) over custom blur control bars.
    style.textContent = [
      '[data-edgier-video-playing="1"] > :not(video),',
      '[data-edgier-video-playing="1"] > :not(video) > * {',
      '  backdrop-filter: none !important;',
      '  -webkit-backdrop-filter: none !important;',
      '}'
    ].join('\n');
    parent.appendChild(style);
  }

  function getVideoOverlayHosts(video) {
    const hosts = [];
    if (!video || !video.parentElement) return hosts;
    let cur = video.parentElement;
    for (let depth = 0; depth < 2 && cur; depth += 1) {
      const tag = String(cur.tagName || '').toUpperCase();
      if (['BODY', 'HTML', 'MAIN', 'ARTICLE', 'HEADER', 'NAV', 'FOOTER'].includes(tag)) break;
      if (cur.querySelector && cur.querySelector('main, article, nav, header, footer')) break;
      hosts.push(cur);
      cur = cur.parentElement;
    }
    return hosts;
  }

  function syncLocalVideoOverlayState(video, isPlaying) {
    for (const host of getVideoOverlayHosts(video)) {
      if (!host.dataset) continue;
      if (isPlaying) {
        if (host.dataset.edgierVideoPlaying !== '1') {
          host.dataset.edgierVideoPlaying = '1';
        }
      } else if (host.dataset.edgierVideoPlaying === '1') {
        delete host.dataset.edgierVideoPlaying;
      }
    }
  }

  function trackVideoElement(video) {
    if (video && video.tagName === 'VIDEO') {
      trackedVideos.add(video);
      ensureVideoOverlayStyle();
      if (!video.paused && !video.ended) {
        syncLocalVideoOverlayState(video, true);
      }
    }
  }

  function isYouTubeHost() {
    return /(^|\.)(youtube|youtube-nocookie)\.com$/i.test(location.hostname);
  }

  // Respect manual user quality selections in YouTube's gear menu
  if (isYouTubeHost()) {
    document.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      const item = e.target instanceof Element ? e.target.closest('.ytp-quality-menu .ytp-menuitem') : null;
      if (item) {
        manualYtOverrideVideoId = new URLSearchParams(location.search).get('v') || location.pathname;
      }
    }, { capture: true, passive: true });
  }

  function applyYouTubeQuality() {
    const target = getPreferredHeight();
    if (target <= 0) return true;
    if (!isYouTubeHost()) return true;

    const videoId = new URLSearchParams(location.search).get('v') || location.pathname;
    if (manualYtOverrideVideoId && manualYtOverrideVideoId === videoId) return true;

    const player = document.getElementById('movie_player');
    if (!player || typeof player.getAvailableQualityLevels !== 'function') return false;

    const key = `${videoId}:${target}`;
    if (lastAppliedYtKey === key) return true;

    try {
      const levels = player.getAvailableQualityLevels();
      const range = buildYouTubeQualityRange(levels, target);
      if (!range) return false;
      // Gently set ABR ceiling range without forcing an imperative mid-stream setPlaybackQuality()
      // flush, so YouTube's native DASH/MSE pipeline ramps smoothly without buffer jumps.
      if (typeof player.setPlaybackQualityRange === 'function') {
        player.setPlaybackQualityRange(range.min, range.max);
      }
      lastAppliedYtKey = key;
      return true;
    } catch {
      return false;
    }
  }

  function scheduleYouTubeRetry(delayMs = 0) {
    if (!isYouTubeHost()) return;
    const run = () => {
      if (!applyYouTubeQuality()) {
        if (ytRetryTimerA) clearTimeout(ytRetryTimerA);
        if (ytRetryTimerB) clearTimeout(ytRetryTimerB);
        ytRetryTimerA = setTimeout(applyYouTubeQuality, 600);
        ytRetryTimerB = setTimeout(applyYouTubeQuality, 1800);
      }
    };
    if (delayMs > 0) {
      setTimeout(run, delayMs);
    } else {
      run();
    }
  }

  function findVideoJsPlayer(video) {
    if (video?.player && typeof video.player.qualityLevels === 'function') {
      return video.player;
    }
    if (typeof window.videojs?.getAllPlayers === 'function') {
      try {
        const players = window.videojs.getAllPlayers();
        for (const p of players || []) {
          const el = typeof p?.el === 'function' ? p.el() : null;
          if (p === video?.player || (el && (el === video || el.contains(video)))) {
            return p;
          }
        }
      } catch {}
    }
    return null;
  }

  function applyHtml5Quality(video) {
    const target = getPreferredHeight();
    if (target <= 0 || !video) return;

    const srcKey = `${video.currentSrc || video.src || ''}:${target}`;
    if (appliedVideoSrcs.get(video) === srcKey && srcKey !== `:${target}`) return;

    let hasPlayerApi = false;

    // 1. Plyr wrapper
    if (video.plyr && video.plyr.config?.quality?.options) {
      hasPlayerApi = true;
      const best = pickBestQualityHeight(video.plyr.config.quality.options, target);
      if (best) {
        try {
          if (video.plyr.quality !== best) {
            video.plyr.quality = best;
          }
          appliedVideoSrcs.set(video, srcKey);
          return;
        } catch {}
      }
    }

    // 2. JWPlayer global
    if (typeof window.jwplayer === 'function') {
      hasPlayerApi = true;
      try {
        const jw = window.jwplayer();
        const levels = jw?.getQualityLevels?.();
        if (Array.isArray(levels) && levels.length > 1) {
          const idx = pickBestLevelIndex(levels, target);
          if (idx >= 0) {
            if (jw.getCurrentQuality?.() !== idx) {
              jw.setCurrentQuality(idx);
            }
            appliedVideoSrcs.set(video, srcKey);
            return;
          }
        }
      } catch {}
    }

    // 3. Video.js with videojs-contrib-quality-levels (cap ceiling without killing downward ABR)
    const vjsPlayer = findVideoJsPlayer(video);
    if (vjsPlayer && typeof vjsPlayer.qualityLevels === 'function') {
      hasPlayerApi = true;
      try {
        const ql = vjsPlayer.qualityLevels();
        if (ql && ql.length > 1) {
          const list = [];
          for (let i = 0; i < ql.length; i += 1) {
            list.push(ql[i]);
          }
          const bestIdx = pickBestLevelIndex(list, target);
          if (bestIdx >= 0) {
            const bestH = Number(list[bestIdx]?.height) || target;
            for (let i = 0; i < ql.length; i += 1) {
              const h = Number(ql[i]?.height) || 0;
              // Keep all levels <= bestH enabled so VHS ABR can dip smoothly instead of buffering
              ql[i].enabled = h === 0 || h <= bestH || i === bestIdx;
            }
            appliedVideoSrcs.set(video, srcKey);
            return;
          }
        }
      } catch {}
    }

    // 4. Multi-<source> elements: pick target quality BEFORE active stream load (readyState === 0)
    // and respect browser codec support via canPlayType(), plus preconnect the winning CDN origin.
    if (video.readyState === 0) {
      const sources = Array.from(video.querySelectorAll('source'));
      if (sources.length > 1) {
        const scored = sources
          .filter((s) => {
            const t = s.getAttribute('type');
            return !t || typeof video.canPlayType !== 'function' || video.canPlayType(t) !== '';
          })
          .map((s) => ({
            el: s,
            h: Number(s.getAttribute('size') || s.getAttribute('data-res') || '')
              || parseHeightHint(s.getAttribute('label') || s.getAttribute('title') || s.getAttribute('src'))
          }))
          .filter((x) => x.h);
        if (scored.length > 1) {
          const bestH = pickBestQualityHeight(scored.map((x) => x.h), target);
          const win = scored.find((x) => x.h === bestH);
          if (win && win.el.src && video.currentSrc !== win.el.src) {
            try { maybePreconnectOrigin(new URL(win.el.src).origin); } catch {}
            // Promote winning <source> to first child and set src cleanly once (zero wasted 360p fetch)
            if (win.el.parentElement === video && video.firstElementChild !== win.el) {
              try { video.insertBefore(win.el, video.firstElementChild); } catch {}
            }
            const siblingUrls = new Set(
              sources.map((s) => {
                try { return new URL(s.src, location.href).href; } catch { return s.src; }
              }).filter(Boolean)
            );
            promotedMultiSourceMap.delete(video);
            video.src = win.el.src;
            promotedMultiSourceMap.set(video, {
              bestSrc: win.el.src,
              siblingUrls,
              lastPreservedAt: 0
            });
            appliedVideoSrcs.set(video, `${win.el.src}:${target}`);
            maybePrimeHeroVideoPreload(video);
            return;
          }
        }
      }
    }

    maybePrimeHeroVideoPreload(video);

    if (!hasPlayerApi && (video.currentSrc || video.src)) {
      appliedVideoSrcs.set(video, srcKey);
    }
  }

  function getInitialBufferedSeconds(ranges) {
    const pairs = normalizeBufferedRanges(ranges);
    if (pairs.length === 0) return 0;
    const [start, end] = pairs[0];
    return start <= 1.0 ? Math.max(0, end - start) : 0;
  }

  function releasePrimedHeroPreload(video, restoreAutoForPlay = false) {
    const entry = primedHeroPreloadVideos.get(video);
    if (!entry) return;
    primedHeroPreloadVideos.delete(video);
    if (restoreAutoForPlay && (entry.capped || entry.pausedOnHide)) {
      try {
        if (video.preload === 'metadata' || video.preload === 'none') {
          video.preload = 'auto';
        }
      } catch {}
    }
  }

  function maybePrimeHeroVideoPreload(video) {
    if (!video || video.tagName !== 'VIDEO' || isPageUnloading) return;
    if (primedHeroPreloadVideos.has(video) || playedVideos.has(video)) return;
    if (document.visibilityState !== 'visible') return;
    if (isManagedAdaptivePlatformHost(location.hostname)) return;
    const videoCount = document.getElementsByTagName('video').length;
    if (videoCount !== 1) return;
    if (!video.paused || video.ended || video.autoplay || video.loop || video.error) return;
    if (video.srcObject) return;
    const srcUrl = video.currentSrc || video.src || video.querySelector('source')?.src || '';
    if (!srcUrl || /^blob:/i.test(srcUrl)) return;
    const bufferedSeconds = getInitialBufferedSeconds(video.buffered);
    if (bufferedSeconds >= HERO_PRELOAD_CAP_SEC) return;
    const p = String(video.preload || '').trim().toLowerCase();
    if (p !== '' && p !== 'none' && p !== 'metadata') return;

    let isSubframe = false;
    try { isSubframe = window.top !== window; } catch { isSubframe = true; }
    let rectWidth = 0;
    let rectHeight = 0;
    let inViewport = true;
    if (!isSubframe && typeof video.getBoundingClientRect === 'function') {
      const rect = video.getBoundingClientRect();
      rectWidth = rect.width;
      rectHeight = rect.height;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      inViewport = rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw;
    }

    if (!shouldPrimeHeroVideoPreload({
      hostname: location.hostname,
      isSubframe,
      isVisible: document.visibilityState === 'visible',
      videoCount,
      preload: video.preload,
      bufferedSeconds,
      paused: video.paused,
      ended: video.ended,
      autoplay: video.autoplay,
      loop: video.loop,
      hasError: Boolean(video.error),
      src: srcUrl,
      hasSrcObject: Boolean(video.srcObject),
      hasSourceChild: Boolean(video.querySelector('source')),
      rectWidth,
      rectHeight,
      inViewport,
      saveData: Boolean(navigator.connection?.saveData),
      effectiveType: navigator.connection?.effectiveType || ''
    })) {
      return;
    }

    // Check cross-tab playback budget (never steal Wi-Fi/CDN slots if another tab is playing or in a call)
    queryCrossTabPreloadBudget((allowed) => {
      if (!allowed || isPageUnloading || document.visibilityState !== 'visible') return;
      if (!video.isConnected || !video.paused || video.ended || video.error) return;
      if (getInitialBufferedSeconds(video.buffered) >= HERO_PRELOAD_CAP_SEC) return;
      if (primedHeroPreloadVideos.has(video) || playedVideos.has(video)) return;
      try {
        if (/^https?:/i.test(srcUrl)) {
          maybePreconnectOrigin(new URL(srcUrl).origin);
        }
        primedHeroPreloadVideos.set(video, {
          origPreload: video.preload || 'metadata',
          capped: false,
          pausedOnHide: false
        });
        trackVideoElement(video);
        video.preload = 'auto';
      } catch {}
    });
  }

  function hookHlsConstructor(HlsCtor) {
    if (!HlsCtor || !HlsCtor.prototype || HlsCtor.__edgierHooked) return;
    const origLoadSource = HlsCtor.prototype.loadSource;
    if (typeof origLoadSource !== 'function') return;
    HlsCtor.__edgierHooked = true;

    const parsedEvent = (HlsCtor.Events && HlsCtor.Events.MANIFEST_PARSED) || 'hlsManifestParsed';
    const bufferedEvent = (HlsCtor.Events && HlsCtor.Events.FRAG_BUFFERED) || 'hlsFragBuffered';
    HlsCtor.prototype.loadSource = function edgierLoadSource(src, ...rest) {
      try {
        applyJitterResilientHlsConfig(this.config);
        const target = getPreferredHeight();
        const key = `${src || ''}:${target}`;
        if (target > 0 && appliedHlsSrcs.get(this) !== key && typeof this.on === 'function') {
          const onParsed = () => {
            if (typeof this.off === 'function') {
              this.off(parsedEvent, onParsed);
            }
            const curTarget = getPreferredHeight();
            if (curTarget <= 0) return;
            const bestIdx = pickBestLevelIndex(this.levels, curTarget);
            if (bestIdx >= 0) {
              // Smooth ABR ceiling only: leave startLevel = -1 and NEVER force nextAutoLevel
              // above hls.js's measured bandwidth estimate (which caused 3.5s mid-stream stalls
              // on InPrivate HLS when jumping cold from 720p -> 1080p before EWMA converged).
              try {
                if (this.autoLevelEnabled !== false && typeof this.autoLevelCapping === 'number') {
                  this.autoLevelCapping = bestIdx;
                }
              } catch {}
              appliedHlsSrcs.set(this, `${src || ''}:${curTarget}`);
            }
          };
          this.on(parsedEvent, onParsed);
        }
      } catch {}
      return origLoadSource.call(this, src, ...rest);
    };
  }

  try {
    const desc = Object.getOwnPropertyDescriptor(window, 'Hls');
    if (window.Hls) {
      hookHlsConstructor(window.Hls);
    }
    if (!desc || desc.configurable) {
      let currentHls = window.Hls;
      Object.defineProperty(window, 'Hls', {
        configurable: true,
        enumerable: true,
        get() {
          return currentHls;
        },
        set(nextHls) {
          currentHls = nextHls;
          if (nextHls) hookHlsConstructor(nextHls);
        }
      });
    }
  } catch {
    if (window.Hls) hookHlsConstructor(window.Hls);
  }

  document.addEventListener('yt-navigate-finish', () => {
    lastAppliedYtKey = '';
    manualYtOverrideVideoId = '';
    scheduleYouTubeRetry(450);
  });
  document.addEventListener('yt-player-updated', () => {
    scheduleYouTubeRetry(350);
  });
  for (const mediaEvt of ['loadstart', 'loadedmetadata', 'canplay', 'play', 'playing']) {
    document.addEventListener(mediaEvt, (e) => {
      if (e.target && e.target.tagName === 'VIDEO') {
        trackVideoElement(e.target);
        if (mediaEvt === 'loadedmetadata') {
          scheduleYouTubeRetry(0);
        }
        if (mediaEvt === 'playing') {
          playedVideos.add(e.target);
          promotedMultiSourceMap.delete(e.target);
        } else {
          applyHtml5Quality(e.target);
          if (mediaEvt === 'loadstart' || mediaEvt === 'loadedmetadata') {
            maybePrimeHeroVideoPreload(e.target);
          }
        }
      }
    }, true);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const vids = document.getElementsByTagName('video');
    for (let i = 0; i < vids.length; i += 1) {
      trackVideoElement(vids[i]);
      applyHtml5Quality(vids[i]);
      maybePrimeHeroVideoPreload(vids[i]);
    }
  }, { once: true });

  const stallTimers = new WeakMap();
  const stallBaseline = new WeakMap();
  const lastNudgeAt = new WeakMap();
  const initialStartTimers = new WeakMap();
  const initialStartRescuedSrc = new WeakMap();

  function clearInitialStartRescue(video) {
    const tid = initialStartTimers.get(video);
    if (tid) {
      clearTimeout(tid);
      initialStartTimers.delete(video);
    }
  }

  function scheduleInitialStartGapRescue(video) {
    if (!video || video.paused || video.ended) return;
    if (isYouTubeHost()) return;
    const curT = Number(video.currentTime) || 0;
    if (curT >= 0.25 || video.readyState > 1) return;
    const srcKey = String(video.currentSrc || video.src || '');
    if (srcKey && initialStartRescuedSrc.get(video) === srcKey) return;
    if (initialStartTimers.has(video)) return;

    // Bounded watcher (max 32 ticks x 250ms = 8.0s) ONLY while actively stuck at t < 0.25
    // in readyState <= 1 with 0 presented frames. Needed because MSE SourceBuffer.appendBuffer()
    // does NOT fire <video> progress events when appending [0.02, 65s] after play()/loadedmetadata.
    // Cancels immediately on playing/canplay/pause/ended/seeking -> 0% overhead once playing.
    let ticks = 0;
    let gapSeenOnce = false;
    const step = () => {
      initialStartTimers.delete(video);
      if (!video.isConnected || video.paused || video.ended) return;
      const t = Number(video.currentTime) || 0;
      if (t >= 0.25 || video.readyState > 1) return;
      const curSrc = String(video.currentSrc || video.src || '');
      if (curSrc && initialStartRescuedSrc.get(video) === curSrc) return;
      const frames = typeof video.getVideoPlaybackQuality === 'function'
        ? Number(video.getVideoPlaybackQuality()?.totalVideoFrames || 0)
        : 0;
      if (frames > 0) return;

      const target = findInitialStartGapTarget(t, video.readyState, video.buffered, frames);
      if (target !== null) {
        if (!gapSeenOnce) {
          // Give the site's own player (e.g. hls.js gap-controller) 300ms first crack
          gapSeenOnce = true;
          const tid = setTimeout(step, 300);
          initialStartTimers.set(video, tid);
          return;
        }
        if (curSrc) initialStartRescuedSrc.set(video, curSrc);
        try {
          video.currentTime = target;
          video.play().catch(() => {});
        } catch {}
        return;
      }

      ticks += 1;
      if (ticks < 32) {
        const tid = setTimeout(step, 250);
        initialStartTimers.set(video, tid);
      }
    };

    const tid = setTimeout(step, 250);
    initialStartTimers.set(video, tid);
  }

  function clearStallRecovery(video) {
    const tid = stallTimers.get(video);
    if (tid) {
      clearTimeout(tid);
      stallTimers.delete(video);
    }
    stallBaseline.delete(video);
  }

  function scheduleStallRecovery(video) {
    if (!video || video.paused || video.ended) return;
    if (!shouldUseExternalStallRecovery(location.hostname, video)) return;
    if (stallTimers.has(video)) return;
    const stalledAt = Number(video.currentTime) || 0;
    stallBaseline.set(video, stalledAt);
    // Wait 1200ms before acting, and ONLY jump across genuine empty buffer holes
    // (disjoint buffered ranges). Never force an imperative currentTime seek inside
    // an already-contiguous buffered range (which flushes MSE/hls.js decoders and
    // causes endless buffering loops even when the timeline shows preloaded data).
    const tid = setTimeout(() => {
      stallTimers.delete(video);
      const baseTime = stallBaseline.get(video);
      stallBaseline.delete(video);
      if (video.paused || video.ended || video.readyState >= 3) {
        return;
      }
      const curTime = Number(video.currentTime) || 0;
      if (typeof baseTime === 'number' && Math.abs(curTime - baseTime) >= 0.05) {
        return;
      }
      const prevNudge = lastNudgeAt.get(video) || 0;
      const now = Date.now();
      if (now - prevNudge < 4000) {
        return;
      }

      const jump = findBufferedGapJumpTarget(curTime, video.buffered);
      if (jump !== null) {
        lastNudgeAt.set(video, now);
        try {
          video.currentTime = jump;
          video.play().catch(() => {});
        } catch {}
      }
    }, 1200);
    stallTimers.set(video, tid);
  }

  for (const evtName of ['waiting', 'stalled']) {
    document.addEventListener(
      evtName,
      (e) => {
        if (e.target && e.target.tagName === 'VIDEO') {
          scheduleStallRecovery(e.target);
          scheduleInitialStartGapRescue(e.target);
        }
      },
      true
    );
  }

  for (const evtName of ['loadedmetadata', 'progress', 'play']) {
    document.addEventListener(
      evtName,
      (e) => {
        if (e.target && e.target.tagName === 'VIDEO') {
          scheduleInitialStartGapRescue(e.target);
        }
      },
      true
    );
  }

  for (const evtName of ['playing', 'canplay', 'pause', 'seeking', 'ended']) {
    document.addEventListener(
      evtName,
      (e) => {
        if (e.target && e.target.tagName === 'VIDEO') {
          if (evtName !== 'canplay') {
            clearStallRecovery(e.target);
          }
          clearInitialStartRescue(e.target);
        }
      },
      true
    );
  }

  function shouldKickBlackVideoSurface({
    paused,
    ended,
    readyState,
    videoWidth,
    framePresented,
    frameDelta,
    timeDelta
  }) {
    if (paused || ended) return false;
    if ((Number(readyState) || 0) < 2) return false;
    if ((Number(videoWidth) || 0) <= 0) return false;
    if (framePresented) return false;
    const dFrames = Number(frameDelta) || 0;
    const dTime = Number(timeDelta) || 0;
    // Audio/clock is advancing but zero video frames were presented -> black/frozen surface
    return dFrames <= 0 && dTime >= 0.08;
  }

  function collectDocumentVideos() {
    const found = new Set();
    for (const v of document.getElementsByTagName('video')) {
      found.add(v);
    }
    for (const v of trackedVideos) {
      if (v && v.isConnected) {
        found.add(v);
      } else {
        trackedVideos.delete(v);
      }
    }
    return Array.from(found);
  }

  const lastSurfaceKickAt = new WeakMap();
  let wasDocumentHidden = document.visibilityState === 'hidden';

  function checkAndRecoverBlackVideoSurface(video) {
    if (!video || video.paused || video.ended || video.readyState < 2 || video.videoWidth <= 0) return;
    const now = Date.now();
    if (now - (lastSurfaceKickAt.get(video) || 0) < 5000) return;
    const rect = video.getBoundingClientRect?.();
    if (rect && (rect.width < 16 || rect.height < 16 || rect.bottom <= 0 || rect.top >= (window.innerHeight || 900))) {
      return;
    }

    const startTime = Number(video.currentTime) || 0;
    const startFrames = typeof video.getVideoPlaybackQuality === 'function'
      ? Number(video.getVideoPlaybackQuality()?.totalVideoFrames || 0)
      : 0;
    let framePresented = false;
    let vfcId = null;

    if (typeof video.requestVideoFrameCallback === 'function') {
      try {
        vfcId = video.requestVideoFrameCallback(() => {
          framePresented = true;
        });
      } catch {
        vfcId = null;
      }
    }

    // Wait >= 1800ms so normal tab-return decoder re-attach never triggers a redundant MPO tear-down
    setTimeout(() => {
      if (vfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
        try { video.cancelVideoFrameCallback(vfcId); } catch {}
      }
      if (document.visibilityState !== 'visible') return;
      const endTime = Number(video.currentTime) || 0;
      const endFrames = typeof video.getVideoPlaybackQuality === 'function'
        ? Number(video.getVideoPlaybackQuality()?.totalVideoFrames || 0)
        : 0;
      const timeDelta = endTime - startTime;
      const shouldKick = timeDelta >= 0.5 && shouldKickBlackVideoSurface({
        paused: video.paused,
        ended: video.ended,
        readyState: video.readyState,
        videoWidth: video.videoWidth,
        framePresented,
        frameDelta: endFrames - startFrames,
        timeDelta
      });
      if (!shouldKick) return;

      lastSurfaceKickAt.set(video, Date.now());
      try {
        // Gentle compositor re-attach only — NEVER imperatively seek currentTime backwards
        // (imperative seeks flush MSE/hardware decode queues and make playback jump).
        const prevTransform = video.style.transform;
        video.style.transform = prevTransform ? `${prevTransform} translateZ(0)` : 'translateZ(0)';
        requestAnimationFrame(() => {
          video.style.transform = prevTransform;
        });
      } catch {}
    }, 1800);
  }

  // --- Unified Fullscreen & Active-Video State Bus (zero DOM layout mutations on close) ---
  let currentVideoState = 'idle';
  let isPageUnloading = false;
  window.addEventListener('pagehide', () => {
    isPageUnloading = true;
  }, { passive: true });

  function computeVideoState() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement || null;
    if (fsEl && (fsEl.tagName === 'VIDEO' || fsEl.querySelector?.('video'))) {
      return 'fullscreen';
    }
    for (const v of collectDocumentVideos()) {
      if (v && !v.paused && !v.ended) {
        return 'playing';
      }
    }
    return 'idle';
  }

  function syncVideoComputeState() {
    if (isPageUnloading) return;
    const state = computeVideoState();
    if (state === currentVideoState) return;
    currentVideoState = state;
    if (document.documentElement) {
      document.documentElement.dataset.edgierVideoState = state;
    }
    try {
      document.dispatchEvent(new CustomEvent('edgier:video-state', { detail: { state } }));
    } catch {}
    try {
      window.postMessage({ type: 'EDGIER_VIDEO_STATE', state }, '*');
    } catch {}
  }

  for (const ev of ['play', 'playing', 'pause', 'ended']) {
    document.addEventListener(ev, (e) => {
      if (isPageUnloading) return;
      if (e.target && e.target.tagName === 'VIDEO') {
        trackVideoElement(e.target);
        if (ev === 'play' || ev === 'playing') {
          releasePrimedHeroPreload(e.target, true);
        }
        syncLocalVideoOverlayState(e.target, ev === 'play' || ev === 'playing');
        syncVideoComputeState();
      }
    }, true);
  }
  document.addEventListener('fullscreenchange', syncVideoComputeState, true);
  document.addEventListener('webkitfullscreenchange', syncVideoComputeState, true);

  // --- Pre-Play TTFF Accelerator (120ms Hover Preload + Watch-Link Preconnect) ---
  const preconnectedOrigins = new Set();
  let hoverPreloadTimer = null;

  function maybePreconnectOrigin(originUrl) {
    if (!originUrl || preconnectedOrigins.size >= 8 || !document.head) return;
    if (preconnectedOrigins.has(originUrl)) return;
    preconnectedOrigins.add(originUrl);
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = originUrl;
    link.crossOrigin = 'anonymous';
    document.head.appendChild(link);
  }

  document.addEventListener('pointerover', (e) => {
    if (!e.isTrusted || navigator.connection?.saveData) return;
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    const video = target.tagName === 'VIDEO' ? target : target.closest?.('video');
    if (
      video
      && !isManagedAdaptivePlatformHost(location.hostname)
      && !video.srcObject
      && !/^blob:/i.test(video.currentSrc || video.src || '')
      && video.paused
      && video.readyState < 2
      && (video.preload === 'none' || video.preload === 'metadata' || !video.preload)
    ) {
      clearTimeout(hoverPreloadTimer);
      hoverPreloadTimer = setTimeout(() => {
        if (video.isConnected && video.paused && video.readyState < 2 && document.visibilityState === 'visible') {
          primedHeroPreloadVideos.set(video, { origPreload: video.preload || 'metadata', capped: false, pausedOnHide: false });
          trackVideoElement(video);
          video.preload = 'auto';
        }
      }, 120);
      return;
    }

    const link = target.closest?.('a[href]');
    if (link && link.href && /^https?:/i.test(link.href)) {
      const href = link.href;
      if (/\/watch\?v=|youtu\.be\/|vimeo\.com\/\d+|loom\.com\/share\/|twitch\.tv\/|\/(video|videos|clip|reel|shorts|embed)\//i.test(href)) {
        clearTimeout(hoverPreloadTimer);
        hoverPreloadTimer = setTimeout(() => {
          try {
            const u = new URL(href);
            maybePreconnectOrigin(u.origin);
            if (/youtube\.com$|youtu\.be$/i.test(u.hostname)) {
              maybePreconnectOrigin('https://i.ytimg.com');
            }
            // Also warm any media/CDN origin already seen on this page (saves 500ms+ cold TLS on high-RTT CDNs)
            if (typeof performance?.getEntriesByType === 'function') {
              let warmed = 0;
              for (const ent of performance.getEntriesByType('resource')) {
                if (warmed >= 2) break;
                if (/\.(m3u8|mpd|mp4|ts|m4s|webm|webp|jpg)(\?|$)/i.test(ent.name)) {
                  const mo = new URL(ent.name).origin;
                  if (mo !== location.origin && !preconnectedOrigins.has(mo)) {
                    maybePreconnectOrigin(mo);
                    warmed += 1;
                  }
                }
              }
            }
          } catch {}
        }, 120);
      }
    }
  }, { capture: true, passive: true });

  // Cap pre-play hero preload at ~12s while paused so Chromium stops downloading once
  // instant-start buffer is ready without flushing already-buffered frames.
  document.addEventListener(
    'progress',
    (e) => {
      const video = e.target;
      if (!video || video.tagName !== 'VIDEO') return;
      const entry = primedHeroPreloadVideos.get(video);
      if (!entry || entry.capped) return;
      if (!video.paused) {
        releasePrimedHeroPreload(video, true);
        return;
      }
      const bufferedSec = getInitialBufferedSeconds(video.buffered);
      if (shouldCapPausedPreload({
        isPrimed: true,
        paused: video.paused,
        bufferedSeconds: bufferedSec,
        capSeconds: HERO_PRELOAD_CAP_SEC
      })) {
        entry.capped = true;
        try {
          if (video.preload === 'auto') {
            video.preload = 'metadata';
          }
        } catch {}
      }
    },
    true
  );

  let visibleHeroPrimeTimer = null;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      wasDocumentHidden = true;
      if (visibleHeroPrimeTimer) {
        clearTimeout(visibleHeroPrimeTimer);
        visibleHeroPrimeTimer = null;
      }
      // Pause pre-play downloading immediately when leaving a tab (never touch playing videos)
      for (const v of collectDocumentVideos()) {
        const entry = primedHeroPreloadVideos.get(v);
        if (entry && v.paused && v.preload === 'auto') {
          entry.pausedOnHide = true;
          try { v.preload = 'metadata'; } catch {}
        }
      }
      return;
    }
    if (document.visibilityState === 'visible' && wasDocumentHidden) {
      wasDocumentHidden = false;
      for (const v of collectDocumentVideos()) {
        checkAndRecoverBlackVideoSurface(v);
      }
      // If a watch tab was opened in the background and never primed yet, prime gently after paint settles
      if (!isManagedAdaptivePlatformHost(location.hostname)) {
        visibleHeroPrimeTimer = setTimeout(() => {
          visibleHeroPrimeTimer = null;
          if (document.visibilityState !== 'visible') return;
          const vids = document.getElementsByTagName('video');
          if (vids.length === 1 && vids[0].paused && getInitialBufferedSeconds(vids[0].buffered) < HERO_PRELOAD_CAP_SEC) {
            maybePrimeHeroVideoPreload(vids[0]);
          }
        }, 180);
      }
    }
  });

  if (typeof globalThis !== 'undefined') {
    globalThis.__edgierVideoSurfaceRecovery = { shouldKickBlackVideoSurface };
  }

  // Only watch timeupdate on videos with an active stall-recovery timer (0 per-frame overhead during healthy playback)
  document.addEventListener(
    'timeupdate',
    (e) => {
      const video = e.target;
      if (!video || !stallTimers.has(video)) return;
      const baseTime = stallBaseline.get(video);
      if (typeof baseTime === 'number' && Math.abs((Number(video.currentTime) || 0) - baseTime) >= 0.05) {
        clearStallRecovery(video);
      }
    },
    true
  );
})();

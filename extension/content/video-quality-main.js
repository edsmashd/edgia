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

  function shouldUseExternalStallRecovery(hostname) {
    const h = String(hostname || '').trim().toLowerCase();
    // YouTube uses its own native DASH/MSE ABR & decode-recovery loop; external imperative
    // `video.currentTime += 0.08` nudges flush its IDR keyframe queue and cause buffering/judder
    // under CPU load. Keep external stall recovery for generic/HLS HTML5 players only.
    if (/(^|\.)(youtube|youtube-nocookie)\.com$/i.test(h)) {
      return false;
    }
    return true;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      pickBestQualityHeight,
      pickBestYouTubeQuality,
      parseHeightHint,
      pickBestLevelIndex,
      findBufferedGapJumpTarget,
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
  let ytRetryTimerA = null;
  let ytRetryTimerB = null;
  const appliedVideoSrcs = new WeakMap();
  const appliedHlsSrcs = new WeakMap();

  function isYouTubeHost() {
    return /(^|\.)(youtube|youtube-nocookie)\.com$/i.test(location.hostname);
  }

  function applyYouTubeQuality() {
    const target = getPreferredHeight();
    if (target <= 0) return true;
    if (!isYouTubeHost()) return true;

    const player = document.getElementById('movie_player');
    if (!player || typeof player.getAvailableQualityLevels !== 'function') return false;

    const videoId = new URLSearchParams(location.search).get('v') || location.pathname;
    const key = `${videoId}:${target}`;
    if (lastAppliedYtKey === key) return true;

    try {
      const levels = player.getAvailableQualityLevels();
      const chosen = pickBestYouTubeQuality(levels, target);
      if (!chosen) return false;
      if (typeof player.setPlaybackQualityRange === 'function') {
        player.setPlaybackQualityRange(chosen, chosen);
      }
      if (typeof player.setPlaybackQuality === 'function') {
        player.setPlaybackQuality(chosen);
      }
      lastAppliedYtKey = key;
      return true;
    } catch {
      return false;
    }
  }

  function scheduleYouTubeRetry(delayMs = 0) {
    if (!isYouTubeHost()) return;
    if (delayMs > 0) {
      setTimeout(() => {
        if (!applyYouTubeQuality()) {
          if (ytRetryTimerA) clearTimeout(ytRetryTimerA);
          if (ytRetryTimerB) clearTimeout(ytRetryTimerB);
          ytRetryTimerA = setTimeout(applyYouTubeQuality, 500);
          ytRetryTimerB = setTimeout(applyYouTubeQuality, 1500);
        }
      }, delayMs);
    } else if (!applyYouTubeQuality()) {
      if (ytRetryTimerA) clearTimeout(ytRetryTimerA);
      if (ytRetryTimerB) clearTimeout(ytRetryTimerB);
      ytRetryTimerA = setTimeout(applyYouTubeQuality, 500);
      ytRetryTimerB = setTimeout(applyYouTubeQuality, 1500);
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

    // 3. Video.js with videojs-contrib-quality-levels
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
            for (let i = 0; i < ql.length; i += 1) {
              ql[i].enabled = i === bestIdx;
            }
            appliedVideoSrcs.set(video, srcKey);
            return;
          }
        }
      } catch {}
    }

    // 4. Multi-<source> elements with resolution attributes/hints
    const sources = Array.from(video.querySelectorAll('source'));
    if (sources.length > 1) {
      const scored = sources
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
          const wasPaused = video.paused;
          const t = video.currentTime || 0;
          video.src = win.el.src;
          if (t > 0.5) video.currentTime = t;
          if (!wasPaused) video.play().catch(() => {});
          appliedVideoSrcs.set(video, `${win.el.src}:${target}`);
          return;
        }
      }
    }

    if (!hasPlayerApi && (video.currentSrc || video.src)) {
      appliedVideoSrcs.set(video, srcKey);
    }
  }

  function hookHlsConstructor(HlsCtor) {
    if (!HlsCtor || !HlsCtor.prototype || HlsCtor.__edgierHooked) return;
    const origLoadSource = HlsCtor.prototype.loadSource;
    if (typeof origLoadSource !== 'function') return;
    HlsCtor.__edgierHooked = true;

    const eventName = (HlsCtor.Events && HlsCtor.Events.MANIFEST_PARSED) || 'hlsManifestParsed';
    HlsCtor.prototype.loadSource = function edgierLoadSource(src, ...rest) {
      try {
        const target = getPreferredHeight();
        const key = `${src || ''}:${target}`;
        if (target > 0 && appliedHlsSrcs.get(this) !== key && typeof this.on === 'function') {
          const onParsed = () => {
            if (typeof this.off === 'function') {
              this.off(eventName, onParsed);
            }
            const curTarget = getPreferredHeight();
            if (curTarget <= 0) return;
            const bestIdx = pickBestLevelIndex(this.levels, curTarget);
            if (bestIdx >= 0) {
              // Start at target quality without setting currentLevel (which flushes already-loaded buffer & locks ABR off)
              this.startLevel = bestIdx;
              this.nextLevel = bestIdx;
              appliedHlsSrcs.set(this, `${src || ''}:${curTarget}`);
            }
          };
          this.on(eventName, onParsed);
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
    scheduleYouTubeRetry(350);
  });
  document.addEventListener('yt-player-updated', () => {
    scheduleYouTubeRetry(250);
  });
  for (const mediaEvt of ['loadedmetadata', 'canplay', 'play']) {
    document.addEventListener(mediaEvt, (e) => {
      if (e.target && e.target.tagName === 'VIDEO') {
        scheduleYouTubeRetry(0);
        applyHtml5Quality(e.target);
      }
    }, true);
  }

  const stallTimers = new WeakMap();
  const bufferedStallTimers = new WeakMap();
  const stallBaseline = new WeakMap();
  const lastNudgeAt = new WeakMap();

  function clearStallRecovery(video) {
    const tid = stallTimers.get(video);
    if (tid) {
      clearTimeout(tid);
      stallTimers.delete(video);
    }
    const btid = bufferedStallTimers.get(video);
    if (btid) {
      clearTimeout(btid);
      bufferedStallTimers.delete(video);
    }
    stallBaseline.delete(video);
  }

  function scheduleStallRecovery(video) {
    if (!video || video.paused || video.ended) return;
    if (!shouldUseExternalStallRecovery(location.hostname)) return;
    if (stallTimers.has(video)) return;
    const stalledAt = Number(video.currentTime) || 0;
    stallBaseline.set(video, stalledAt);
    const tid = setTimeout(() => {
      stallTimers.delete(video);
      const baseTime = stallBaseline.get(video);
      if (video.paused || video.ended || video.readyState >= 3) {
        stallBaseline.delete(video);
        return;
      }
      const curTime = Number(video.currentTime) || 0;
      if (typeof baseTime === 'number' && Math.abs(curTime - baseTime) >= 0.05) {
        stallBaseline.delete(video);
        return;
      }
      const prevNudge = lastNudgeAt.get(video) || 0;
      const now = Date.now();
      if (now - prevNudge < 2500) {
        stallBaseline.delete(video);
        return;
      }

      const jump = findBufferedGapJumpTarget(curTime, video.buffered);
      if (jump !== null) {
        stallBaseline.delete(video);
        lastNudgeAt.set(video, now);
        try {
          video.currentTime = jump;
          video.play().catch(() => {});
        } catch {}
        return;
      }

      // If plenty of video is ALREADY buffered ahead (>= 1.0s) yet playback is still frozen,
      // wait 800ms more (1.25s total) and apply a tiny +0.08s decoder unstick nudge (max once/5s).
      if (!bufferedStallTimers.has(video) && findBufferedStallNudgeTarget(curTime, video.buffered) !== null) {
        const btid = setTimeout(() => {
          bufferedStallTimers.delete(video);
          const bBase = stallBaseline.get(video);
          stallBaseline.delete(video);
          if (video.paused || video.ended || video.readyState >= 3) return;
          const tNow = Number(video.currentTime) || 0;
          if (typeof bBase === 'number' && Math.abs(tNow - bBase) >= 0.02) return;
          const now2 = Date.now();
          if (now2 - (lastNudgeAt.get(video) || 0) < 5000) return;
          const nudge = findBufferedStallNudgeTarget(tNow, video.buffered);
          if (nudge !== null) {
            lastNudgeAt.set(video, now2);
            try {
              video.currentTime = nudge;
              video.play().catch(() => {});
            } catch {}
          }
        }, 800);
        bufferedStallTimers.set(video, btid);
      } else {
        stallBaseline.delete(video);
      }
    }, 450);
    stallTimers.set(video, tid);
  }

  for (const evtName of ['waiting', 'stalled']) {
    document.addEventListener(
      evtName,
      (e) => {
        if (e.target && e.target.tagName === 'VIDEO') {
          scheduleStallRecovery(e.target);
        }
      },
      true
    );
  }

  for (const evtName of ['playing', 'pause', 'seeking', 'ended']) {
    document.addEventListener(
      evtName,
      (e) => {
        if (e.target && e.target.tagName === 'VIDEO') {
          clearStallRecovery(e.target);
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
    const walk = (root) => {
      if (!root || typeof root.querySelectorAll !== 'function') return;
      for (const v of root.querySelectorAll('video')) {
        found.add(v);
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return Array.from(found);
  }

  const lastSurfaceKickAt = new WeakMap();
  let wasDocumentHidden = document.visibilityState === 'hidden';

  function checkAndRecoverBlackVideoSurface(video) {
    if (!video || video.paused || video.ended || video.readyState < 2 || video.videoWidth <= 0) return;
    const now = Date.now();
    if (now - (lastSurfaceKickAt.get(video) || 0) < 3000) return;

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

    setTimeout(() => {
      if (vfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
        try { video.cancelVideoFrameCallback(vfcId); } catch {}
      }
      if (document.visibilityState !== 'visible') return;
      const endTime = Number(video.currentTime) || 0;
      const endFrames = typeof video.getVideoPlaybackQuality === 'function'
        ? Number(video.getVideoPlaybackQuality()?.totalVideoFrames || 0)
        : 0;
      const shouldKick = shouldKickBlackVideoSurface({
        paused: video.paused,
        ended: video.ended,
        readyState: video.readyState,
        videoWidth: video.videoWidth,
        framePresented,
        frameDelta: endFrames - startFrames,
        timeDelta: endTime - startTime
      });
      if (!shouldKick) return;

      lastSurfaceKickAt.set(video, Date.now());
      try {
        // Force DirectComposition layer re-attach + keyframe decode flush without audible skip
        const prevTransform = video.style.transform;
        video.style.transform = prevTransform ? `${prevTransform} translateZ(0)` : 'translateZ(0)';
        void video.offsetWidth;
        video.style.transform = prevTransform;
        const cur = Number(video.currentTime) || 0;
        if (cur > 0.05) {
          video.currentTime = Math.max(0, cur - 0.001);
        } else {
          video.currentTime = cur;
        }
        video.play().catch(() => {});
      } catch {}
    }, 360);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      wasDocumentHidden = true;
      return;
    }
    if (document.visibilityState === 'visible' && wasDocumentHidden) {
      wasDocumentHidden = false;
      for (const v of collectDocumentVideos()) {
        checkAndRecoverBlackVideoSurface(v);
      }
    }
  });

  if (typeof globalThis !== 'undefined') {
    globalThis.__edgierVideoSurfaceRecovery = { shouldKickBlackVideoSurface };
  }

  document.addEventListener(
    'timeupdate',
    (e) => {
      const video = e.target;
      if (!video || video.tagName !== 'VIDEO' || !stallTimers.has(video)) return;
      const baseTime = stallBaseline.get(video);
      if (typeof baseTime === 'number' && Math.abs((Number(video.currentTime) || 0) - baseTime) >= 0.05) {
        clearStallRecovery(video);
      }
    },
    true
  );
})();

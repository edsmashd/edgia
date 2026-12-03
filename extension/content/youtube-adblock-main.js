(function (rootScope) {
  'use strict';

  const AD_FIELDS = ['adPlacements', 'playerAds', 'adSlots', 'adBreakParams'];

  function stripEngagementAdPanels(panels) {
    if (!Array.isArray(panels)) return panels;
    return panels.filter((panel) => {
      const targetId = panel?.engagementPanelSectionListRenderer?.targetId;
      return targetId !== 'engagement-panel-ads';
    });
  }

  function pruneYouTubeAds(data) {
    if (!data || typeof data !== 'object') return data;

    for (const key of AD_FIELDS) {
      if (key in data) {
        delete data[key];
      }
    }

    if (data.playerResponse && typeof data.playerResponse === 'object') {
      pruneYouTubeAds(data.playerResponse);
    }

    if (data.auxiliaryUi?.messageRenderers?.bkaEnforcementMessageViewModel) {
      delete data.auxiliaryUi.messageRenderers.bkaEnforcementMessageViewModel;
    }

    if (Array.isArray(data.engagementPanels)) {
      data.engagementPanels = stripEngagementAdPanels(data.engagementPanels);
    }

    return data;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { pruneYouTubeAds };
  }
  if (!rootScope || typeof rootScope.document === 'undefined') {
    return;
  }

  if (rootScope.__edgierYtAdblockInstalled) return;
  rootScope.__edgierYtAdblockInstalled = true;

  function isNativeSiteProfile() {
    return rootScope.document?.documentElement?.dataset?.edgierSiteLevel === 'native';
  }

  function installInitialGlobalTrap(propName) {
    if (isNativeSiteProfile()) return;
    try {
      const desc = Object.getOwnPropertyDescriptor(rootScope, propName);
      if (desc && !desc.configurable) {
        if (rootScope[propName]) pruneYouTubeAds(rootScope[propName]);
        return;
      }
      let currentVal = rootScope[propName] ? pruneYouTubeAds(rootScope[propName]) : undefined;
      Object.defineProperty(rootScope, propName, {
        configurable: true,
        enumerable: true,
        get() {
          return currentVal;
        },
        set(nextVal) {
          currentVal = isNativeSiteProfile() ? nextVal : pruneYouTubeAds(nextVal);
        }
      });
    } catch {
      if (rootScope[propName] && !isNativeSiteProfile()) pruneYouTubeAds(rootScope[propName]);
    }
  }

  installInitialGlobalTrap('ytInitialPlayerResponse');
  installInitialGlobalTrap('ytInitialData');

  const YT_API_RE = /\/youtubei\/v1\/(player|next|browse|search)(\b|\?)/;
  if (typeof rootScope.fetch === 'function') {
    const nativeFetch = rootScope.fetch.bind(rootScope);
    rootScope.fetch = async function edgierYtFetch(input, init) {
      const urlStr = typeof input === 'string'
        ? input
        : (input && typeof input.url === 'string' ? input.url : '');
      const resp = await nativeFetch(input, init);
      if (isNativeSiteProfile() || !urlStr || !YT_API_RE.test(urlStr)) {
        return resp;
      }
      const ct = (resp.headers?.get?.('content-type') || '').toLowerCase();
      if (!ct.includes('json')) {
        return resp;
      }
      try {
        const cloned = resp.clone();
        const text = await cloned.text();
        if (!text) return resp;
        const parsed = JSON.parse(text);
        const pruned = pruneYouTubeAds(parsed);
        const headers = new Headers(resp.headers);
        headers.delete('content-length');
        headers.delete('content-encoding');
        return new Response(JSON.stringify(pruned), {
          status: resp.status,
          statusText: resp.statusText,
          headers
        });
      } catch {
        return resp;
      }
    };
  }

  // Fallback player ad skipper if a dynamic SSAI ad state slips past JSON pruning.
  let savedMutedState = null;
  let observedPlayer = null;
  let playerObserver = null;

  function enforceNoPlayerAd() {
    if (isNativeSiteProfile()) return;
    const player = rootScope.document.getElementById('movie_player');
    if (!player) return;
    const video = player.querySelector('video.html5-main-video') || player.querySelector('video');
    const isAd = player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting');

    if (isAd) {
      if (video) {
        if (savedMutedState === null) {
          savedMutedState = Boolean(video.muted);
        }
        if (!video.muted) {
          video.muted = true;
        }
        if (Number.isFinite(video.duration) && video.duration > 0 && video.currentTime < video.duration - 0.1) {
          try {
            video.currentTime = video.duration;
          } catch {}
        }
      }
      const skipBtn = player.querySelector(
        '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern'
      );
      if (skipBtn && typeof skipBtn.click === 'function') {
        try {
          skipBtn.click();
        } catch {}
      }
    } else if (savedMutedState !== null && video) {
      video.muted = savedMutedState;
      savedMutedState = null;
    }
  }

  function attachPlayerObserver() {
    const player = rootScope.document.getElementById('movie_player');
    if (!player) return;
    if (observedPlayer === player) {
      enforceNoPlayerAd();
      return;
    }
    if (playerObserver) {
      playerObserver.disconnect();
    }
    observedPlayer = player;
    playerObserver = new MutationObserver(() => enforceNoPlayerAd());
    playerObserver.observe(player, {
      attributes: true,
      attributeFilter: ['class']
    });
    enforceNoPlayerAd();
  }

  function scheduleAttach() {
    attachPlayerObserver();
    if (!observedPlayer && rootScope.document.documentElement) {
      const bootObs = new MutationObserver(() => {
        if (rootScope.document.getElementById('movie_player')) {
          bootObs.disconnect();
          attachPlayerObserver();
        }
      });
      bootObs.observe(rootScope.document.documentElement, { childList: true, subtree: true });
    }
  }

  rootScope.document.addEventListener('yt-navigate-finish', () => {
    installInitialGlobalTrap('ytInitialPlayerResponse');
    installInitialGlobalTrap('ytInitialData');
    attachPlayerObserver();
  });
  rootScope.document.addEventListener('yt-player-updated', attachPlayerObserver);

  if (rootScope.document.readyState === 'loading') {
    rootScope.document.addEventListener('DOMContentLoaded', scheduleAttach, { once: true });
  } else {
    scheduleAttach();
  }
})(typeof window !== 'undefined' ? window : globalThis);

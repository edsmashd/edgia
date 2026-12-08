(function initEdgierDarkMode(root) {
  'use strict';

  function buildOnlyLightCss() {
    return ':root, html { color-scheme: only light !important; }';
  }

  function buildVideoPlayerControlsFixCss() {
    return '';
  }

  function hostMatchesPattern(host, pattern) {
    if (!host || !pattern) return false;
    const h = String(host).trim().toLowerCase();
    let p = String(pattern).trim().toLowerCase();
    if (!h || !p) return false;
    if (p.startsWith('*.')) {
      p = p.slice(2);
      return h === p || h.endsWith(`.${p}`);
    }
    return h === p || h.endsWith(`.${p}`);
  }

  const PROTECTED_CONTROL_RE = /(::-webkit-slider-thumb|::-moz-range-thumb|::-webkit-slider-runnable-track|::-moz-range-track|::-webkit-media-controls|\.ytp-|\.vp-|\.html5-video-player|\.vjs-|\.plyr|\.jw-|\.shaka-|\.mejs-|mux-player|media-controller|media-time-range|wistia|video-player|progress-bar|progress-list|play-progress|load-progress|buffer-bar|buffered|time-rail|timeline-progress|\[role=["']?progressbar["']?\]|volume|scrubber|seek-bar|seekbar|slider-handle|slider-thumb|range-thumb|knob|toggle-thumb|switch-thumb|switch-handle|play-btn|play-button)/i;

  function isProtectedControlSelector(selectorText) {
    if (!selectorText) return false;
    return PROTECTED_CONTROL_RE.test(String(selectorText));
  }

  const exportsObj = {
    buildOnlyLightCss,
    buildVideoPlayerControlsFixCss,
    hostMatchesPattern,
    isProtectedControlSelector
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  }

  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }
  // Skip dedicated video-player surfaces (both iframe and top-level) plus tiny/hidden ad iframes (0ms overhead)
  {
    const lowerHost = String(location.hostname || '').toLowerCase();
    const lowerPath = String(location.pathname || '').toLowerCase();
    if (
      /^(meet\.google\.com|player\.vimeo\.com|player\.twitch\.tv|iframe\.mediadelivery\.net|iframe\.videodelivery\.net|iframe\.cloudflarestream\.com|fast\.wistia\.net)$/i.test(lowerHost) ||
      (/(^|\.)(youtube|youtube-nocookie|loom|dailymotion)\.com$/i.test(lowerHost) && lowerPath.startsWith('/embed'))
    ) {
      return;
    }
    if (window !== window.top) {
      const href = String(location.href || '');
      if (href === 'about:blank' || href.startsWith('javascript:')) return;
      if (window.innerWidth > 0 && window.innerHeight > 0 && window.innerWidth < 120 && window.innerHeight < 80) {
        return;
      }
    }
  }

  const colorEngine = root && root.__edgierDarkColor
    ? root.__edgierDarkColor
    : (typeof require === 'function' ? require('./dark-color-engine.js') : null);

  if (!colorEngine) return;

  const BASE_STYLE_ID = 'edgier-dark-base-style';
  const DYNAMIC_STYLE_ID = 'edgier-dark-dynamic-style';
  const INLINE_STYLE_ID = 'edgier-dark-inline-style';
  const RESCUE_STYLE_ID = 'edgier-dark-rescue-style';
  const EXCLUDE_STYLE_ID = 'edgier-dark-exclude-style';
  const VIDEO_FIX_STYLE_ID = 'edgier-video-controls-fix';
  const META_ATTR = 'data-edgier-dark-meta';
  const INLINE_ID_ATTR = 'data-edgier-dk';
  const FG_RESCUE_ATTR = 'data-edgier-dk-fg';
  const RESCUE_COLOR_ATTR = 'data-edgier-dk-r';
  const BG_RESCUE_ATTR = 'data-edgier-dk-bg';
  const SVG_RESCUE_ATTR = 'data-edgier-dk-svg';

  const OUR_STYLE_IDS = new Set([
    BASE_STYLE_ID,
    DYNAMIC_STYLE_ID,
    INLINE_STYLE_ID,
    RESCUE_STYLE_ID,
    EXCLUDE_STYLE_ID,
    VIDEO_FIX_STYLE_ID,
    'edgier-video-overlay-opt'
  ]);

  const fetchedSheetCache = new Map();
  const pendingSheetFetches = new Set();
  const sheetChunkCache = new WeakMap();
  const inlineIdMap = new WeakMap();
  const inlineRawMap = new WeakMap();
  let inlineCounter = 0;

  let isApplying = false;
  let isRescuing = false;
  let isExcluded = false;
  let isNativeDark = false;
  let rebuildTimer = null;
  let observer = null;

  function detectPageAuthoredColorScheme() {
    const metas = document.querySelectorAll(`meta[name="color-scheme"]:not([${META_ATTR}])`);
    for (const m of metas) {
      const val = String(m.getAttribute('content') || '').toLowerCase().trim();
      if (val && /\bdark\b/.test(val) && !/\blight\b/.test(val)) {
        return true;
      }
    }
    // YouTube natively respects prefers-color-scheme: dark; running full OKLCH CSSOM rewriting
    // over YouTube's giant Polymer DOM causes 500-800ms main-thread frame freezes during playback.
    const host = String(location.hostname || '').toLowerCase();
    if (/(^|\.)(youtube|youtube-nocookie)\.com$/i.test(host)) {
      if (document.documentElement?.hasAttribute('dark') || getSystemPrefersDark()) {
        return true;
      }
    }
    return false;
  }

  function removeElById(id) {
    const el = document.getElementById(id);
    if (el) el.remove();
  }

  function ensureStyleEl(id, cssText) {
    const parent = document.head || document.documentElement;
    if (!parent) return null;
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement('style');
      el.id = id;
      parent.appendChild(el);
    }
    if (el.textContent !== cssText) {
      el.textContent = cssText;
    }
    return el;
  }

  function ensureStyleAtEnd(id, cssText) {
    const parent = document.documentElement || document.head;
    if (!parent) return null;
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement('style');
      el.id = id;
    }
    if (el.textContent !== cssText) {
      el.textContent = cssText;
    }
    if (el.parentNode !== parent || parent.lastElementChild !== el) {
      parent.appendChild(el);
    }
    return el;
  }

  function setDarkMeta(contentValue) {
    const parent = document.head || document.documentElement;
    if (!parent) return;
    let meta = document.querySelector(`meta[name="color-scheme"][${META_ATTR}="1"]`);
    if (!contentValue) {
      if (meta) meta.remove();
      return;
    }
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'color-scheme');
      meta.setAttribute(META_ATTR, '1');
      if (parent.firstChild) {
        parent.insertBefore(meta, parent.firstChild);
      } else {
        parent.appendChild(meta);
      }
    }
    if (meta.getAttribute('content') !== contentValue) {
      meta.setAttribute('content', contentValue);
    }
  }

  function buildBaseDarkCss() {
    return [
      ':where(html, body) {',
      '  background-color: #121417;',
      '  color: #e4e7ec;',
      '}',
      ':where(a:any-link) {',
      '  color: #6cb6ff;',
      '}',
      ':where(input, textarea, select) {',
      '  color: #e4e7ec;',
      '}',
      ':where(::placeholder) {',
      '  color: #8c96a6;',
      '}',
      ':where(hr) {',
      '  border-color: rgba(255, 255, 255, 0.14);',
      '}',
      `[${FG_RESCUE_ATTR}="dark"] {`,
      '  color: #14161a !important;',
      '}',
      `[${FG_RESCUE_ATTR}="light"] {`,
      '  color: #e4e7ec !important;',
      '}',
      `[${FG_RESCUE_ATTR}="light-boost"] {`,
      '  color: #e4e7ec !important;',
      '  opacity: 0.94 !important;',
      '}',
      'img, video, canvas, picture, svg image {',
      '  filter: none !important;',
      '}'
    ].join('\n');
  }

  function sampleOpaqueComputedBg(el) {
    if (!el) return null;
    const cs = window.getComputedStyle(el);
    if (!cs) return null;
    const bg = colorEngine.parseCssColor(cs.backgroundColor);
    if (bg && bg.a >= 0.5) return bg;
    return null;
  }

  function buildRescueBaseCss() {
    return [
      `html [${FG_RESCUE_ATTR}="dark"][${FG_RESCUE_ATTR}="dark"][${FG_RESCUE_ATTR}="dark"] { color: #14161a !important; }`,
      `html [${FG_RESCUE_ATTR}="light"][${FG_RESCUE_ATTR}="light"][${FG_RESCUE_ATTR}="light"] { color: #e4e7ec !important; }`,
      `html [${FG_RESCUE_ATTR}="light-boost"][${FG_RESCUE_ATTR}="light-boost"][${FG_RESCUE_ATTR}="light-boost"] { color: #e4e7ec !important; opacity: 0.94 !important; }`,
      `html [${SVG_RESCUE_ATTR}="light"][${SVG_RESCUE_ATTR}="light"] { fill: #d8dde6 !important; color: #d8dde6 !important; }`,
      `html [${SVG_RESCUE_ATTR}="light"][${SVG_RESCUE_ATTR}="light"] path:not([fill="none"]), html [${SVG_RESCUE_ATTR}="light"][${SVG_RESCUE_ATTR}="light"] circle:not([fill="none"]), html [${SVG_RESCUE_ATTR}="light"][${SVG_RESCUE_ATTR}="light"] rect:not([fill="none"]), html [${SVG_RESCUE_ATTR}="light"][${SVG_RESCUE_ATTR}="light"] polygon:not([fill="none"]) { fill: #d8dde6 !important; }`
    ].join('\n');
  }

  const NATIVE_DARK_CACHE_KEY = `edgier_native_dark::${location.origin || location.hostname || ''}`;

  function readCachedNativeDark() {
    try {
      return sessionStorage.getItem(NATIVE_DARK_CACHE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function writeCachedNativeDark(isDark) {
    try {
      if (isDark) {
        sessionStorage.setItem(NATIVE_DARK_CACHE_KEY, '1');
      } else {
        sessionStorage.removeItem(NATIVE_DARK_CACHE_KEY);
      }
    } catch {}
  }

  function detectNativeDarkPage() {
    if (readCachedNativeDark()) return true;
    if (document.readyState === 'loading') return false;
    if (detectPageAuthoredColorScheme()) {
      writeCachedNativeDark(true);
      return true;
    }
    const rootEl = document.documentElement;
    if (!rootEl) return false;

    // Respect explicit framework dark theme markers only if styled dark
    const baseEl = document.getElementById(BASE_STYLE_ID);
    const dynEl = document.getElementById(DYNAMIC_STYLE_ID);
    const inlEl = document.getElementById(INLINE_STYLE_ID);
    const resEl = document.getElementById(RESCUE_STYLE_ID);
    const prevBase = baseEl && baseEl.sheet ? baseEl.sheet.disabled : false;
    const prevDyn = dynEl && dynEl.sheet ? dynEl.sheet.disabled : false;
    const prevInl = inlEl && inlEl.sheet ? inlEl.sheet.disabled : false;
    const prevRes = resEl && resEl.sheet ? resEl.sheet.disabled : false;

    if (baseEl && baseEl.sheet) baseEl.sheet.disabled = true;
    if (dynEl && dynEl.sheet) dynEl.sheet.disabled = true;
    if (inlEl && inlEl.sheet) inlEl.sheet.disabled = true;
    if (resEl && resEl.sheet) resEl.sheet.disabled = true;

    let nativeDark = false;
    try {
      const body = document.body;
      const rootScheme = String(window.getComputedStyle(rootEl).colorScheme || '').toLowerCase();
      const bodyBg = sampleOpaqueComputedBg(body);
      const htmlBg = sampleOpaqueComputedBg(rootEl);
      let effectiveBg = bodyBg || htmlBg;

      // Never misclassify a page with an opaque light body/html canvas as native-dark
      if (effectiveBg && colorEngine.rgbToOklch(effectiveBg.r, effectiveBg.g, effectiveBg.b).L >= 0.70) {
        return false;
      }

      if (!effectiveBg && body) {
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const minArea = Math.max(vw * vh * 0.35, 180000);
        const candidates = body.querySelectorAll(':scope > div, :scope > main, :scope > section, ytd-app, #__next, #__nuxt, .v-application, #root, #app, .app, main, [role="main"]');
        let bestArea = 0;
        const limit = Math.min(candidates.length, 10);
        for (let i = 0; i < limit; i++) {
          const el = candidates[i];
          const rect = el.getBoundingClientRect();
          const area = rect.width * rect.height;
          if (area > bestArea && area >= minArea) {
            const c = sampleOpaqueComputedBg(el);
            if (c) {
              bestArea = area;
              effectiveBg = c;
            }
          }
        }
      }

      const explicitDarkAttr = rootEl.hasAttribute('dark') ||
        rootEl.classList.contains('dark') ||
        rootEl.getAttribute('data-theme') === 'dark' ||
        rootEl.getAttribute('data-color-mode') === 'dark' ||
        Boolean(body && body.classList.contains('dark'));

      if (effectiveBg && colorEngine.isColorAlreadyDark(effectiveBg)) {
        const textSampleEl = body || rootEl;
        const textColor = colorEngine.parseCssColor(window.getComputedStyle(textSampleEl).color);
        if (!textColor) {
          nativeDark = true;
        } else {
          const textL = colorEngine.rgbToOklch(textColor.r, textColor.g, textColor.b).L;
          // Dark background with light/neutral readable text indicates genuine dark site
          nativeDark = textL >= 0.52 || explicitDarkAttr;
        }
      } else if (!effectiveBg && rootScheme.includes('dark') && !rootScheme.includes('light') && !document.querySelector(`meta[${META_ATTR}]`)) {
        nativeDark = true;
      } else if (!effectiveBg && explicitDarkAttr) {
        nativeDark = true;
      }
    } catch {
      nativeDark = false;
    } finally {
      if (baseEl && baseEl.sheet) baseEl.sheet.disabled = prevBase;
      if (dynEl && dynEl.sheet) dynEl.sheet.disabled = prevDyn;
      if (inlEl && inlEl.sheet) inlEl.sheet.disabled = prevInl;
      if (resEl && resEl.sheet) resEl.sheet.disabled = prevRes;
    }

    return nativeDark;
  }

  function transformStyleDeclarations(style, forceImportant = false) {
    if (!style || style.length === 0) return '';
    const decls = [];
    const seen = new Set();

    function pushDecl(prop, val, priority) {
      if (!val || seen.has(prop)) return;
      seen.add(prop);
      const isImp = forceImportant || priority === 'important';
      decls.push(`${prop}: ${val}${isImp ? ' !important' : ''};`);
    }

    // 1. Rewrite CSS custom properties matching color/surface/border/text/shadow roles
    for (let i = 0; i < style.length; i++) {
      const prop = style[i];
      if (!prop || !prop.startsWith('--')) continue;
      const role = colorEngine.inferCustomPropRole(prop);
      if (!role) continue;
      const rawVal = style.getPropertyValue(prop);
      if (!rawVal || !rawVal.trim()) continue;
      const nextVal = colorEngine.transformCssValue(rawVal, role);
      if (nextVal && nextVal !== rawVal.trim()) {
        pushDecl(prop, nextVal, style.getPropertyPriority(prop));
      }
    }

    // 2. Paired surface + foreground contrast guard for same-rule buttons/badges/banners
    const rawBg = style.getPropertyValue('background-color');
    const rawFg = style.getPropertyValue('color');
    const bgParsedOrig = rawBg ? colorEngine.parseCssColor(rawBg) : null;
    const fgParsedOrig = rawFg ? colorEngine.parseCssColor(rawFg) : null;

    let outBg = null;
    let outFg = null;

    if (bgParsedOrig && bgParsedOrig.a > 0.004) {
      outBg = colorEngine.transformSurfaceColor(rawBg);
    } else if (rawBg && /\bvar\(/i.test(rawBg)) {
      const nextVarBg = colorEngine.transformCssValue(rawBg, 'surface');
      if (nextVarBg && nextVarBg !== rawBg.trim()) outBg = nextVarBg;
    }
    if (fgParsedOrig && fgParsedOrig.a > 0.004) {
      outFg = colorEngine.transformForegroundColor(rawFg);
    } else if (rawFg && /\bvar\(/i.test(rawFg)) {
      const nextVarFg = colorEngine.transformCssValue(rawFg, 'foreground');
      if (nextVarFg && nextVarFg !== rawFg.trim()) outFg = nextVarFg;
    }

    if (outBg && outFg && bgParsedOrig && fgParsedOrig && bgParsedOrig.a >= 0.85 && fgParsedOrig.a >= 0.85) {
      const pNewBg = colorEngine.parseCssColor(outBg);
      const pNewFg = colorEngine.parseCssColor(outFg);
      if (pNewBg && pNewFg && colorEngine.contrastRatio(pNewFg, pNewBg) < 4.5) {
        const origBgOklch = colorEngine.rgbToOklch(bgParsedOrig.r, bgParsedOrig.g, bgParsedOrig.b);
        const origFgOklch = colorEngine.rgbToOklch(fgParsedOrig.r, fgParsedOrig.g, fgParsedOrig.b);
        const newBgOklch = colorEngine.rgbToOklch(pNewBg.r, pNewBg.g, pNewBg.b);

        if (origFgOklch.L < 0.42 && origBgOklch.C >= 0.10 && origBgOklch.L >= 0.68) {
          // Bright saturated button intentionally using dark ink (e.g. #f59e0b amber + #111 text)
          const darkInk = { r: 20, g: 22, b: 26, a: fgParsedOrig.a };
          const brightRgb = colorEngine.oklchToRgb(
            Math.max(origBgOklch.L * 0.94, 0.70),
            origBgOklch.C,
            origBgOklch.h
          );
          if (colorEngine.contrastRatio(darkInk, brightRgb) >= 4.5) {
            outBg = colorEngine.formatRgba(brightRgb.r, brightRgb.g, brightRgb.b, bgParsedOrig.a);
            outFg = colorEngine.formatRgba(darkInk.r, darkInk.g, darkInk.b, darkInk.a);
          }
        } else if (newBgOklch.C >= 0.06) {
          // Saturated CTA with light text: step background L down just enough for >= 4.5:1 readability
          let lo = 0.24;
          let hi = newBgOklch.L;
          let bestRgb = pNewBg;
          for (let step = 0; step < 10; step++) {
            const mid = (lo + hi) * 0.5;
            const cand = colorEngine.oklchToRgb(mid, newBgOklch.C, newBgOklch.h);
            if (colorEngine.contrastRatio(pNewFg, cand) >= 4.55) {
              bestRgb = cand;
              lo = mid;
            } else {
              hi = mid;
            }
          }
          outBg = colorEngine.formatRgba(bestRgb.r, bestRgb.g, bestRgb.b, bgParsedOrig.a);
        }
      }
    }

    if (outBg) {
      pushDecl('background-color', outBg, style.getPropertyPriority('background-color'));
    }
    if (outFg) {
      pushDecl('color', outFg, style.getPropertyPriority('color'));
    }

    // 3. Background gradients (never touch url(...) images)
    const bgImg = style.getPropertyValue('background-image');
    if (bgImg && /gradient\(/i.test(bgImg) && !/\burl\(/i.test(bgImg)) {
      const nextImg = colorEngine.transformCssValue(bgImg, 'surface');
      if (nextImg && nextImg !== bgImg.trim()) {
        pushDecl('background-image', nextImg, style.getPropertyPriority('background-image'));
      }
    }

    // 4. Borders, outline, caret, text decoration, column rule
    // Protect CSS triangle flourishes (0px box using transparent + solid borders)
    const widthVal = style.getPropertyValue('width').trim();
    const heightVal = style.getPropertyValue('height').trim();
    const borderSideVals = [
      style.getPropertyValue('border-top-color'),
      style.getPropertyValue('border-right-color'),
      style.getPropertyValue('border-bottom-color'),
      style.getPropertyValue('border-left-color')
    ];
    const hasTransparentBorder = borderSideVals.some((v) => {
      if (!v) return false;
      const p = colorEngine.parseCssColor(v);
      return v.trim().toLowerCase() === 'transparent' || (p && p.a <= 0.004);
    });
    const isCssTriangle = (widthVal === '0px' || heightVal === '0px') && hasTransparentBorder;

    if (!isCssTriangle) {
      const borderSides = [
        'border-top-color',
        'border-right-color',
        'border-bottom-color',
        'border-left-color'
      ];
      for (const side of borderSides) {
        const rawSide = style.getPropertyValue(side);
        const parsedSide = rawSide ? colorEngine.parseCssColor(rawSide) : null;
        if (parsedSide && parsedSide.a > 0.004) {
          pushDecl(side, colorEngine.transformBorderColor(rawSide), style.getPropertyPriority(side));
        } else if (rawSide && /\bvar\(/i.test(rawSide)) {
          const nextVarBorder = colorEngine.transformCssValue(rawSide, 'border');
          if (nextVarBorder && nextVarBorder !== rawSide.trim()) {
            pushDecl(side, nextVarBorder, style.getPropertyPriority(side));
          }
        }
      }
    }

    const extraBorderProps = ['outline-color', 'column-rule-color'];
    for (const prop of extraBorderProps) {
      const raw = style.getPropertyValue(prop);
      const parsed = raw ? colorEngine.parseCssColor(raw) : null;
      if (parsed && parsed.a > 0.004) {
        pushDecl(prop, colorEngine.transformBorderColor(raw), style.getPropertyPriority(prop));
      }
    }

    const extraFgProps = ['caret-color', 'text-decoration-color'];
    for (const prop of extraFgProps) {
      const raw = style.getPropertyValue(prop);
      const parsed = raw ? colorEngine.parseCssColor(raw) : null;
      if (parsed && parsed.a > 0.004) {
        pushDecl(prop, colorEngine.transformForegroundColor(raw), style.getPropertyPriority(prop));
      }
    }

    // SVG icon fill/stroke: lift dark monochrome ink (#000/#222) so icons remain visible, leave colored flourishes & white strokes intact
    for (const svgProp of ['fill', 'stroke']) {
      const raw = style.getPropertyValue(svgProp);
      if (raw && colorEngine.isDarkNeutralInk(raw)) {
        pushDecl(svgProp, '#d8dde6', style.getPropertyPriority(svgProp));
      }
    }

    // 5. Shadows
    const boxShadow = style.getPropertyValue('box-shadow');
    if (boxShadow && boxShadow !== 'none') {
      const nextShadow = colorEngine.transformShadowValue(boxShadow);
      if (nextShadow && nextShadow !== boxShadow.trim()) {
        pushDecl('box-shadow', nextShadow, style.getPropertyPriority('box-shadow'));
      }
    }
    const textShadow = style.getPropertyValue('text-shadow');
    if (textShadow && textShadow !== 'none') {
      const nextTextShadow = colorEngine.transformShadowValue(textShadow);
      if (nextTextShadow && nextTextShadow !== textShadow.trim()) {
        pushDecl('text-shadow', nextTextShadow, style.getPropertyPriority('text-shadow'));
      }
    }

    return decls.join(' ');
  }

  function selectorTargetsOnlyMedia(selectorText) {
    if (!selectorText) return false;
    const parts = selectorText.split(',').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return false;
    return parts.every((part) => /^(?:img|video|canvas|picture)$/i.test(part));
  }

  function collectRulesFromList(ruleList, outChunks, startIndex = 0) {
    if (!ruleList) return;
    for (let i = startIndex; i < ruleList.length; i++) {
      const rule = ruleList[i];
      if (!rule) continue;
      if (rule.type === 3) {
        // CSSImportRule
        try {
          if (rule.styleSheet && rule.styleSheet.cssRules) {
            collectRulesFromList(rule.styleSheet.cssRules, outChunks);
          }
        } catch {
          if (rule.href) {
            const cachedImport = fetchedSheetCache.get(rule.href);
            if (cachedImport) {
              try {
                collectRulesFromList(cachedImport.cssRules, outChunks);
              } catch {
                // ignore
              }
            } else if (cachedImport === undefined) {
              requestRemoteSheetCss(rule.href);
            }
          }
        }
        continue;
      }
      if (rule.type === 1) {
        // CSSStyleRule
        const sel = rule.selectorText;
        if (!sel || selectorTargetsOnlyMedia(sel) || isProtectedControlSelector(sel)) continue;
        const body = transformStyleDeclarations(rule.style);
        if (body) {
          outChunks.push(`${sel} { ${body} }`);
        }
      } else if (rule.type === 4) {
        // CSSMediaRule
        const cond = rule.conditionText || rule.media?.mediaText || '';
        if (cond && /\bprint\b/i.test(cond)) continue;
        if (cond && /\bprefers-color-scheme:\s*dark\b/i.test(cond)) continue;
        if (cond && typeof window.matchMedia === 'function') {
          try {
            if (!window.matchMedia(cond).matches) continue;
          } catch {}
        }
        const inner = [];
        collectRulesFromList(rule.cssRules, inner);
        if (inner.length) {
          outChunks.push(cond ? `@media ${cond} {\n${inner.join('\n')}\n}` : inner.join('\n'));
        }
      } else if (rule.cssRules) {
        // Supports / Layer / Container rules
        const inner = [];
        collectRulesFromList(rule.cssRules, inner);
        if (inner.length) {
          if (typeof CSSSupportsRule !== 'undefined' && rule instanceof CSSSupportsRule && rule.conditionText) {
            outChunks.push(`@supports ${rule.conditionText} {\n${inner.join('\n')}\n}`);
          } else {
            outChunks.push(inner.join('\n'));
          }
        }
      }
    }
  }

  function requestRemoteSheetCss(href) {
    if (!href || fetchedSheetCache.has(href) || pendingSheetFetches.has(href)) return;
    if (!chrome?.runtime?.sendMessage) return;
    pendingSheetFetches.add(href);
    try {
      chrome.runtime.sendMessage({ type: 'EDGIER_FETCH_CSS_TEXT', url: href }, (resp) => {
        pendingSheetFetches.delete(href);
        if (chrome.runtime.lastError) {
          fetchedSheetCache.set(href, null);
          return;
        }
        if (resp && resp.ok && typeof resp.cssText === 'string') {
          try {
            const parsedSheet = new CSSStyleSheet();
            parsedSheet.replaceSync(resp.cssText);
            fetchedSheetCache.set(href, parsedSheet);
            scheduleRebuild(true);
            return;
          } catch {
            fetchedSheetCache.set(href, null);
          }
        } else {
          fetchedSheetCache.set(href, null);
        }
      });
    } catch {
      pendingSheetFetches.delete(href);
    }
  }

  function resolveEffectiveBgColor(el, bgCache) {
    const chain = [];
    let cur = el;
    let resolved = null;
    while (cur && cur.nodeType === 1) {
      if (bgCache && bgCache.has(cur)) {
        resolved = bgCache.get(cur);
        break;
      }
      chain.push(cur);
      const cs = window.getComputedStyle(cur);
      if (cs) {
        if (cs.backgroundImage && cs.backgroundImage !== 'none' && /gradient\(/i.test(cs.backgroundImage)) {
          const gradBg = typeof colorEngine.estimateGradientEffectiveBg === 'function'
            ? colorEngine.estimateGradientEffectiveBg(cs.backgroundImage)
            : null;
          if (gradBg) {
            resolved = gradBg;
            break;
          }
        }
        const bg = colorEngine.parseCssColor(cs.backgroundColor);
        if (bg && bg.a >= 0.65) {
          resolved = bg;
          break;
        }
      }
      cur = cur.parentElement;
    }
    if (!resolved) {
      resolved = { r: 21, g: 23, b: 27, a: 1 };
    }
    if (bgCache) {
      for (let i = 0; i < chain.length; i++) {
        bgCache.set(chain[i], resolved);
      }
    }
    return resolved;
  }

  const RESCUE_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'PATH', 'HEAD', 'META', 'LINK', 'TITLE']);
  const RESCUE_SKIP_ANCESTOR_SEL = 'video, audio, .html5-video-player, .ytp-chrome-bottom, .vp-controls, .vjs-control-bar, .plyr__controls, mux-player, media-controller, .wistia_chrome, .video-player, [role="progressbar"]';

  let rescueGeneration = 0;
  let rescueSliceHandle = null;
  let scrollRescueTimer = null;
  let scrollListenerAttached = false;
  let domVersion = 1;
  let lastRescuedDomVersion = 0;

  function cancelPendingRescueSlices() {
    rescueGeneration++;
    if (rescueSliceHandle !== null) {
      if (typeof window.cancelIdleCallback === 'function') {
        try { window.cancelIdleCallback(rescueSliceHandle); } catch {}
      }
      clearTimeout(rescueSliceHandle);
      rescueSliceHandle = null;
    }
  }

  function evaluateElementContrast(el, bgCache, rescueColorBuckets, rescueRules, requireText) {
    if (!el || el.nodeType !== 1) return;
    if (RESCUE_SKIP_TAGS.has(el.tagName)) return;
    if (el.closest('[data-edgier-no-dark]')) return;
    if (el.closest(RESCUE_SKIP_ANCESTOR_SEL)) return;

    if (el.hasAttribute(FG_RESCUE_ATTR)) {
      el.removeAttribute(FG_RESCUE_ATTR);
      el.style.removeProperty('color');
      el.style.removeProperty('opacity');
    }
    if (el.hasAttribute(RESCUE_COLOR_ATTR)) {
      el.removeAttribute(RESCUE_COLOR_ATTR);
      el.style.removeProperty('color');
    }

    const cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden') return;
    if (requireText) {
      const txt = (el.value || el.textContent || '').trim();
      if (!txt) return;
    }

    const fg = colorEngine.parseCssColor(cs.color);
    const bg = resolveEffectiveBgColor(el, bgCache);
    if (!fg || !bg) return;

    const opacity = parseFloat(cs.opacity);
    const effFg = colorEngine.blendRgbaOverBg(fg, bg, Number.isFinite(opacity) ? opacity : 1);
    const fontWeight = parseInt(cs.fontWeight, 10) || 400;
    const fontSize = parseFloat(cs.fontSize) || 14;
    const isLargeText = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
    // Strict W3C WCAG 2.1 AA (ISO/IEC 40500): >= 4.5:1 normal text (5.0 for regular weight), >= 4.5:1 neutral large text
    const fgChroma = colorEngine.rgbToOklch(effFg.r, effFg.g, effFg.b).C;
    const minCr = (isLargeText && fgChroma >= 0.045) ? 3.5 : (fontWeight <= 400 ? 5.0 : 4.5);
    if (colorEngine.contrastRatio(effFg, bg) >= minCr) return;

    if (Number.isFinite(opacity) && opacity < 0.80 && colorEngine.relativeLuminance(bg.r, bg.g, bg.b) < 0.25) {
      el.setAttribute(FG_RESCUE_ATTR, 'light-boost');
      el.style.setProperty('color', '#e4e7ec', 'important');
      el.style.setProperty('opacity', '0.94', 'important');
      return;
    }

    const rescued = colorEngine.ensureReadableForeground(effFg, bg, Math.max(minCr + 0.2, 4.7));
    if (!rescued) return;
    if (rescued === '#e4e7ec') {
      el.setAttribute(FG_RESCUE_ATTR, 'light');
      el.style.setProperty('color', '#e4e7ec', 'important');
    } else if (rescued === '#14161a') {
      el.setAttribute(FG_RESCUE_ATTR, 'dark');
      el.style.setProperty('color', '#14161a', 'important');
    } else {
      let bucket = rescueColorBuckets.get(rescued);
      if (bucket === undefined) {
        bucket = String(rescueColorBuckets.size);
        rescueColorBuckets.set(rescued, bucket);
        rescueRules.push(`html [${RESCUE_COLOR_ATTR}="${bucket}"][${RESCUE_COLOR_ATTR}="${bucket}"][${RESCUE_COLOR_ATTR}="${bucket}"] { color: ${rescued} !important; }`);
      }
      el.setAttribute(RESCUE_COLOR_ATTR, bucket);
      el.style.setProperty('color', rescued, 'important');
    }
  }

  function rescueUnmappedBrightSurfaces(bgRescueBuckets, rescueRules) {
    // Phase 0: Darken neutral white/ivory/light-grey containers that stayed blindingly bright
    // due to unmapped CSS custom properties (e.g. --swatch--ivory-light, --paper) or failed CORS sheets.
    const semanticContainers = [document.documentElement, document.body].concat(
      Array.from(document.body.querySelectorAll(
        'main, article, [role="main"], #content, #root, #__next, #app, .mw-body, .mw-parser-output, header, nav, aside, footer, section, table, form, [role="dialog"]'
      )).slice(0, 60)
    );
    const seen = new Set(semanticContainers);
    // Also check top-level / large neutral white wrapper divs (e.g. hero panels, cards)
    const divs = document.body.querySelectorAll('div');
    const divLimit = Math.min(divs.length, 160);
    for (let i = 0; i < divLimit; i++) {
      const d = divs[i];
      if (!seen.has(d)) {
        const r = d.getBoundingClientRect();
        if (r.width >= 200 && r.height >= 80) {
          seen.add(d);
        }
      }
    }
    const candidates = Array.from(seen);
    let changed = false;
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!el || el.nodeType !== 1 || el.closest('[data-edgier-no-dark]')) continue;
      if (el.hasAttribute(BG_RESCUE_ATTR)) el.removeAttribute(BG_RESCUE_ATTR);
      const cs = window.getComputedStyle(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (cs.backgroundImage && cs.backgroundImage !== 'none' && /url\(/i.test(cs.backgroundImage)) continue;
      const bg = colorEngine.parseCssColor(cs.backgroundColor);
      if (!bg || bg.a < 0.85) continue;
      const { L, C } = colorEngine.rgbToOklch(bg.r, bg.g, bg.b);
      if (L >= 0.82 && C < 0.045) {
        const darkHex = colorEngine.transformSurfaceColor(cs.backgroundColor);
        if (darkHex && darkHex !== cs.backgroundColor) {
          let bucket = bgRescueBuckets.get(darkHex);
          if (bucket === undefined) {
            bucket = String(bgRescueBuckets.size);
            bgRescueBuckets.set(darkHex, bucket);
            rescueRules.push(`html[${BG_RESCUE_ATTR}="${bucket}"], html [${BG_RESCUE_ATTR}="${bucket}"][${BG_RESCUE_ATTR}="${bucket}"] { background-color: ${darkHex} !important; }`);
          }
          el.setAttribute(BG_RESCUE_ATTR, bucket);
          changed = true;
        }
      }
    }
    return changed;
  }

  function rescueDarkMonochromeSvgs(bgCache) {
    const svgs = document.body ? document.body.querySelectorAll('svg') : [];
    const limit = Math.min(svgs.length, 80);
    for (let i = 0; i < limit; i++) {
      const svg = svgs[i];
      if (!svg || svg.closest('[data-edgier-no-dark]') || svg.closest(RESCUE_SKIP_ANCESTOR_SEL)) continue;
      if (svg.hasAttribute(SVG_RESCUE_ATTR)) svg.removeAttribute(SVG_RESCUE_ATTR);
      const r = svg.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || r.width > 48 || r.height > 48) continue;
      const bg = resolveEffectiveBgColor(svg, bgCache);
      if (!bg || colorEngine.relativeLuminance(bg.r, bg.g, bg.b) >= 0.14) continue;
      const cs = window.getComputedStyle(svg);
      const fill = colorEngine.parseCssColor(cs.fill);
      if (fill && fill.a >= 0.5) {
        const { L, C } = colorEngine.rgbToOklch(fill.r, fill.g, fill.b);
        if (L < 0.30 && C < 0.045) {
          // Only lift monochrome icons (avoid multi-color brand logos)
          const shapes = svg.querySelectorAll('path, circle, rect, polygon');
          let multiColor = false;
          for (let j = 0; j < Math.min(shapes.length, 10); j++) {
            const sf = colorEngine.parseCssColor(window.getComputedStyle(shapes[j]).fill);
            if (sf && sf.a >= 0.5 && colorEngine.rgbToOklch(sf.r, sf.g, sf.b).C >= 0.06) {
              multiColor = true;
              break;
            }
          }
          if (!multiColor) {
            svg.setAttribute(SVG_RESCUE_ATTR, 'light');
          }
        }
      }
    }
  }

  function collectTextBearingElements() {
    const seen = new Set();
    const out = [];
    const MAX_ELEMENTS = 1500;

    function enqueue(el) {
      if (!el || el.nodeType !== 1 || seen.has(el)) return;
      if (RESCUE_SKIP_TAGS.has(el.tagName)) return;
      seen.add(el);
      if (seen.size > MAX_ELEMENTS) return;
      out.push(el);
    }

    // Use TreeWalker over actual text nodes without synchronous getBoundingClientRect()
    // reflows across thousands of elements (eliminates 50-250ms playback frame drops).
    if (typeof document.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode()) !== null) {
        if (seen.size >= MAX_ELEMENTS) break;
        const val = node.nodeValue;
        if (!val || !val.trim()) continue;
        enqueue(node.parentElement);
      }
    }

    const controls = document.body.querySelectorAll('input, textarea, select');
    for (let i = 0; i < controls.length && seen.size < MAX_ELEMENTS; i++) {
      enqueue(controls[i]);
    }

    return out;
  }

  function runComputedContrastRescue() {
    if (!document.body) {
      removeElById(RESCUE_STYLE_ID);
      return;
    }
    cancelPendingRescueSlices();
    const myGen = rescueGeneration;
    const rescueColorBuckets = new Map();
    const bgRescueBuckets = new Map();
    const rescueRules = [buildRescueBaseCss()];

    // Phase 0: Darken any neutral white/ivory containers that escaped CSSOM transform
    if (rescueUnmappedBrightSurfaces(bgRescueBuckets, rescueRules)) {
      ensureStyleAtEnd(RESCUE_STYLE_ID, rescueRules.join('\n'));
    }

    const bgCache = new WeakMap();

    // Phase 1 (< 0.5ms): Rescue root & major semantic containers FIRST so all inheriting
    // descendants (e.g. body/main/.mw-body using unmapped CSS custom properties) become
    // immediately readable before scanning individual elements.
    const containers = [document.body].concat(
      Array.from(document.body.querySelectorAll('main, article, [role="main"], #content, .mw-body, .mw-parser-output, header, nav, aside, footer, section, table')).slice(0, 40)
    );
    isRescuing = true;
    try {
      for (let i = 0; i < containers.length; i++) {
        evaluateElementContrast(containers[i], bgCache, rescueColorBuckets, rescueRules, false);
      }
    } finally {
      isRescuing = false;
    }

    // Phase 2: Viewport-prioritized, time-sliced full-document WCAG 2.1 AA contrast enforcement
    // (NO 250-element cap — continues across idle slices until 100% of the page is verified).
    const startDomVersion = domVersion;
    const queue = collectTextBearingElements();
    let cursor = 0;
    const SLICE_BUDGET_MS = 4;

    function flushRescueStyle() {
      ensureStyleAtEnd(RESCUE_STYLE_ID, rescueRules.join('\n'));
    }

    function processSlice() {
      rescueSliceHandle = null;
      if (myGen !== rescueGeneration || isExcluded || isNativeDark || !document.body) return;
      if (document.documentElement?.dataset?.edgierVideoState === 'fullscreen') return;
      const tStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
      isRescuing = true;
      try {
        while (cursor < queue.length) {
          if ((cursor & 15) === 15) {
            const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - tStart;
            if (elapsed > SLICE_BUDGET_MS) break;
          }
          evaluateElementContrast(queue[cursor++], bgCache, rescueColorBuckets, rescueRules, true);
        }
        if (cursor >= queue.length) {
          rescueDarkMonochromeSvgs(bgCache);
          lastRescuedDomVersion = startDomVersion;
        }
        flushRescueStyle();
      } finally {
        isRescuing = false;
      }
      if (cursor < queue.length) {
        if (typeof window.requestIdleCallback === 'function') {
          rescueSliceHandle = window.requestIdleCallback(processSlice, { timeout: 250 });
        } else {
          rescueSliceHandle = setTimeout(processSlice, 20);
        }
      }
    }

    processSlice();
  }

  function ensureScrollContrastGuard() {
    if (scrollListenerAttached || typeof window.addEventListener !== 'function') return;
    scrollListenerAttached = true;
    window.addEventListener('scroll', () => {
      if (isExcluded || isNativeDark || document.readyState !== 'complete') return;
      // 0ms fast-exit when full-page rescue already verified the current DOM version
      if (lastRescuedDomVersion === domVersion) return;
      if (scrollRescueTimer) clearTimeout(scrollRescueTimer);
      scrollRescueTimer = setTimeout(() => {
        scrollRescueTimer = null;
        if (!isExcluded && !isNativeDark && lastRescuedDomVersion !== domVersion) {
          scheduleComputedContrastRescue(false);
        }
      }, 220);
    }, { passive: true });
  }

  function rebuildInlineStyles() {
    if (!document.body) {
      removeElById(INLINE_STYLE_ID);
      return;
    }
    const candidates = document.querySelectorAll('[style*="color"], [style*="background"], [style*="border"], [style*="shadow"], [style*="fill"]');
    const rules = [];
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!el || !el.style || el.closest('[data-edgier-no-dark]')) continue;
      if (el.hasAttribute(FG_RESCUE_ATTR) || el.hasAttribute(RESCUE_COLOR_ATTR)) continue;
      if (el.closest('video, audio, .html5-video-player, .ytp-chrome-bottom, .vp-controls, .vjs-control-bar, .plyr__controls, mux-player, media-controller, .wistia_chrome, .video-player, [role="slider"], [role="switch"], [role="progressbar"]')) {
        continue;
      }
      const clsId = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
      if (/(volume|scrubber|slider-thumb|slider-handle|range-thumb|knob|toggle-thumb|switch-thumb|progress|buffer|time-rail)/i.test(clsId)) {
        continue;
      }
      const body = transformStyleDeclarations(el.style, true);
      if (!body) continue;
      let id = inlineIdMap.get(el);
      if (!id) {
        id = ++inlineCounter;
        inlineIdMap.set(el, id);
      }
      const attrVal = String(id);
      if (el.getAttribute(INLINE_ID_ATTR) !== attrVal) {
        el.setAttribute(INLINE_ID_ATTR, attrVal);
      }
      inlineRawMap.set(el, el.getAttribute('style') || '');
      rules.push(`[${INLINE_ID_ATTR}="${attrVal}"] { ${body} }`);
    }
    if (rules.length) {
      ensureStyleAtEnd(INLINE_STYLE_ID, rules.join('\n'));
    } else {
      removeElById(INLINE_STYLE_ID);
    }
  }

  let lastRescueAt = 0;
  let rescueIdleHandle = null;
  let rescueDeferredTimer = null;
  let inlineIdleHandle = null;

  function scheduleInlineStylesRebuild() {
    if (inlineIdleHandle !== null) return;
    const run = () => {
      inlineIdleHandle = null;
      if (isExcluded || isNativeDark) return;
      rebuildInlineStyles();
    };
    if (typeof window.requestIdleCallback === 'function') {
      inlineIdleHandle = window.requestIdleCallback(run, { timeout: 350 });
    } else {
      inlineIdleHandle = setTimeout(run, 40);
    }
  }

  function scheduleComputedContrastRescue(force = false) {
    // Defer contrast rescue until after document load so it never adds scriptMs/taskMs to critical page load.
    if (!force && document.readyState !== 'complete') return;
    const now = Date.now();
    const cooldown = 900;
    const elapsed = now - lastRescueAt;
    if (!force && elapsed < cooldown) {
      // Trailing-edge coalesce: never permanently drop rescue for React/Next.js/reveal-animated elements
      if (!rescueDeferredTimer) {
        rescueDeferredTimer = setTimeout(() => {
          rescueDeferredTimer = null;
          if (!isExcluded && !isNativeDark) scheduleComputedContrastRescue(true);
        }, cooldown - elapsed);
      }
      return;
    }
    if (rescueDeferredTimer) {
      clearTimeout(rescueDeferredTimer);
      rescueDeferredTimer = null;
    }
    if (rescueIdleHandle !== null) return;
    const run = () => {
      rescueIdleHandle = null;
      if (isExcluded || isNativeDark) return;
      lastRescueAt = Date.now();
      runComputedContrastRescue();
    };
    if (typeof window.requestIdleCallback === 'function') {
      rescueIdleHandle = window.requestIdleCallback(run, { timeout: 1200 });
    } else {
      rescueIdleHandle = setTimeout(run, 120);
    }
  }

  function rebuildDynamicDarkCss(forceRescue = false) {
    if (isApplying || isExcluded) return;
    isApplying = true;
    try {
      const nativeDark = detectNativeDarkPage();
      if (nativeDark) {
        isNativeDark = true;
        writeCachedNativeDark(true);
        if (observer) {
          observer.disconnect();
          observer = null;
        }
        teardownDarkMode('native-dark');
        return;
      }
      isNativeDark = false;
      setDarkMeta('dark');
      ensureStyleEl(BASE_STYLE_ID, buildBaseDarkCss());
      removeElById(VIDEO_FIX_STYLE_ID);

      const chunks = [];
      const adopted = Array.isArray(document.adoptedStyleSheets) ? document.adoptedStyleSheets : [];
      const sheets = Array.from(document.styleSheets).concat(adopted);
      for (let i = 0; i < sheets.length; i++) {
        const sheet = sheets[i];
        const ownerId = sheet.ownerNode && sheet.ownerNode.id;
        if (ownerId && OUR_STYLE_IDS.has(ownerId)) continue;
        if (sheet.disabled) continue;

        let rules = null;
        try {
          rules = sheet.cssRules;
        } catch {
          rules = null;
        }

        if (rules) {
          const cached = sheetChunkCache.get(sheet);
          if (cached && cached.len === rules.length) {
            if (cached.css) chunks.push(cached.css);
          } else if (cached && rules.length > cached.len) {
            // O(delta) incremental path for styled-components / CSS-in-JS SPAs (e.g. Skool)
            const deltaChunks = [];
            collectRulesFromList(rules, deltaChunks, cached.len);
            const deltaJoined = deltaChunks.join('\n');
            const joined = deltaJoined
              ? (cached.css ? `${cached.css}\n${deltaJoined}` : deltaJoined)
              : cached.css;
            sheetChunkCache.set(sheet, { len: rules.length, css: joined });
            if (joined) chunks.push(joined);
          } else {
            const localChunks = [];
            collectRulesFromList(rules, localChunks);
            const joined = localChunks.join('\n');
            sheetChunkCache.set(sheet, { len: rules.length, css: joined });
            if (joined) chunks.push(joined);
          }
        } else if (sheet.href) {
          const cachedSheet = fetchedSheetCache.get(sheet.href);
          if (cachedSheet) {
            try {
              const cached = sheetChunkCache.get(cachedSheet);
              if (cached && cached.len === cachedSheet.cssRules.length) {
                if (cached.css) chunks.push(cached.css);
              } else {
                const localChunks = [];
                collectRulesFromList(cachedSheet.cssRules, localChunks);
                const joined = localChunks.join('\n');
                sheetChunkCache.set(cachedSheet, { len: cachedSheet.cssRules.length, css: joined });
                if (joined) chunks.push(joined);
              }
            } catch {
              // Ignore malformed parsed stylesheet
            }
          } else if (cachedSheet === undefined) {
            requestRemoteSheetCss(sheet.href);
          }
        }
      }

      if (chunks.length) {
        ensureStyleAtEnd(DYNAMIC_STYLE_ID, chunks.join('\n'));
      } else {
        removeElById(DYNAMIC_STYLE_ID);
      }
      // Always keep RESCUE_STYLE_ID last in cascade order so WCAG overrides never lose to DYNAMIC_STYLE_ID
      const existingRescue = document.getElementById(RESCUE_STYLE_ID);
      if (existingRescue && document.documentElement && document.documentElement.lastElementChild !== existingRescue) {
        document.documentElement.appendChild(existingRescue);
      }

      scheduleInlineStylesRebuild();
      scheduleComputedContrastRescue(forceRescue);
      ensureScrollContrastGuard();
      if (document.documentElement) {
        document.documentElement.dataset.edgierDarkState = 'oklch-dark';
      }
    } finally {
      isApplying = false;
    }
  }

  function teardownDarkMode(stateLabel) {
    cancelPendingRescueSlices();
    if (rescueDeferredTimer) {
      clearTimeout(rescueDeferredTimer);
      rescueDeferredTimer = null;
    }
    if (scrollRescueTimer) {
      clearTimeout(scrollRescueTimer);
      scrollRescueTimer = null;
    }
    removeElById(BASE_STYLE_ID);
    removeElById(DYNAMIC_STYLE_ID);
    removeElById(INLINE_STYLE_ID);
    removeElById(RESCUE_STYLE_ID);
    const tagged = document.querySelectorAll(`[${INLINE_ID_ATTR}]`);
    for (let i = 0; i < tagged.length; i++) {
      tagged[i].removeAttribute(INLINE_ID_ATTR);
    }
    const rescued = document.querySelectorAll(`[${FG_RESCUE_ATTR}]`);
    for (let i = 0; i < rescued.length; i++) {
      rescued[i].removeAttribute(FG_RESCUE_ATTR);
      rescued[i].style.removeProperty('color');
      rescued[i].style.removeProperty('opacity');
    }
    const rescuedColor = document.querySelectorAll(`[${RESCUE_COLOR_ATTR}]`);
    for (let i = 0; i < rescuedColor.length; i++) {
      rescuedColor[i].removeAttribute(RESCUE_COLOR_ATTR);
      rescuedColor[i].style.removeProperty('color');
    }
    const rescuedBg = document.querySelectorAll(`[${BG_RESCUE_ATTR}]`);
    for (let i = 0; i < rescuedBg.length; i++) {
      rescuedBg[i].removeAttribute(BG_RESCUE_ATTR);
    }
    const rescuedSvg = document.querySelectorAll(`[${SVG_RESCUE_ATTR}]`);
    for (let i = 0; i < rescuedSvg.length; i++) {
      rescuedSvg[i].removeAttribute(SVG_RESCUE_ATTR);
    }
    if (stateLabel === 'native-dark') {
      removeElById(VIDEO_FIX_STYLE_ID);
      removeElById(EXCLUDE_STYLE_ID);
      setDarkMeta(null);
    } else if (stateLabel === 'excluded') {
      removeElById(VIDEO_FIX_STYLE_ID);
      setDarkMeta('only light');
      ensureStyleEl(EXCLUDE_STYLE_ID, buildOnlyLightCss());
    }
    if (document.documentElement) {
      document.documentElement.dataset.edgierDarkState = stateLabel;
    }
  }

  let pendingForceRescue = false;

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

  function scheduleRebuild(forceRescue = false) {
    if (isExcluded || isNativeDark) return;
    if (isVideoPlaybackActive()) return;
    if (forceRescue) pendingForceRescue = true;
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
      rebuildTimer = null;
      const force = pendingForceRescue;
      pendingForceRescue = false;
      if (!isExcluded && !isNativeDark && !isVideoPlaybackActive()) {
        rebuildDynamicDarkCss(force);
      }
    }, 450);
  }

  const COLOR_STYLE_PROP_RE = /(?:color|background|border|outline|shadow|fill|stroke|display|visibility|opacity)/i;
  const IGNORED_MUTATION_ANCESTOR_SEL = 'video, audio, .html5-video-player, .ytp-chrome-bottom, yt-live-chat-app, .vjs-control-bar, .plyr__controls, .jwplayer, .vp-player, .shaka-video-container, mux-player, media-controller, .wistia_chrome, .video-player, .hls-player-wrapper, [role="progressbar"], [role="slider"]';

  function startObserver() {
    if (observer || isExcluded || isNativeDark || !document.documentElement) return;
    observer = new MutationObserver((mutations) => {
      if (isApplying || isRescuing || isExcluded || isNativeDark) return;
      if (isVideoPlaybackActive()) return;
      let shouldRebuild = false;
      for (const m of mutations) {
        if (m.type === 'attributes') {
          if (m.attributeName === INLINE_ID_ATTR || m.attributeName === FG_RESCUE_ATTR || m.attributeName === RESCUE_COLOR_ATTR || m.attributeName === BG_RESCUE_ATTR || m.attributeName === SVG_RESCUE_ATTR || m.attributeName === 'data-edgier-dark-state') continue;
          if (m.target && m.target.hasAttribute && m.target.hasAttribute(META_ATTR)) continue;
          if (isNativeDark && m.target !== document.documentElement && m.target !== document.body) continue;
          if (m.target && m.target.closest && m.target.closest(IGNORED_MUTATION_ANCESTOR_SEL)) continue;
          if (m.attributeName === 'style') {
            if (m.target && (m.target.hasAttribute?.(FG_RESCUE_ATTR) || m.target.hasAttribute?.(RESCUE_COLOR_ATTR))) continue;
            const rawStyle = m.target?.getAttribute?.('style') || '';
            if (!COLOR_STYLE_PROP_RE.test(rawStyle)) continue;
          }
          domVersion++;
          shouldRebuild = true;
          break;
        }
        if (m.type === 'childList') {
          if (isNativeDark) continue;
          if (m.target && m.target.closest && m.target.closest(IGNORED_MUTATION_ANCESTOR_SEL)) continue;
          const allOurs = (nodes) => Array.from(nodes || []).every(
            (n) => (n.id && OUR_STYLE_IDS.has(n.id)) || (n.getAttribute && n.getAttribute(META_ATTR) === '1')
          );
          if (!allOurs(m.addedNodes) || !allOurs(m.removedNodes)) {
            domVersion++;
            shouldRebuild = true;
            break;
          }
        }
      }
      if (shouldRebuild) scheduleRebuild();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'data-theme', 'data-color-mode', 'dark']
    });
  }

  let systemPrefersDarkMql = null;
  let lastLocalData = {};
  let lastSessionData = {};

  function getSystemPrefersDark() {
    if (systemPrefersDarkMql) return Boolean(systemPrefersDarkMql.matches);
    if (typeof window.matchMedia === 'function') {
      systemPrefersDarkMql = window.matchMedia('(prefers-color-scheme: dark)');
      return Boolean(systemPrefersDarkMql.matches);
    }
    return true;
  }

  function evaluateExclusion(data, sessData) {
    const host = (location.hostname || '').toLowerCase();

    const profiles = data && data.edgier_site_profiles && typeof data.edgier_site_profiles === 'object'
      ? data.edgier_site_profiles
      : null;
    if (host && profiles) {
      for (const [pat, tier] of Object.entries(profiles)) {
        if (tier === 'native' && hostMatchesPattern(host, pat)) {
          return true;
        }
      }
    }

    const sessionOverrides = sessData && sessData.edgier_dark_session_overrides && typeof sessData.edgier_dark_session_overrides === 'object'
      ? sessData.edgier_dark_session_overrides
      : null;
    if (host && sessionOverrides) {
      if (sessionOverrides[host] === 'light') return true;
      if (sessionOverrides[host] === 'dark') return false;
    }

    const rememberPerSite = data?.edgier_dark_remember_per_site !== false;
    if (host && rememberPerSite) {
      const siteOverrides = data && data.edgier_dark_site_overrides && typeof data.edgier_dark_site_overrides === 'object'
        ? data.edgier_dark_site_overrides
        : null;
      if (siteOverrides) {
        if (siteOverrides[host] === 'light') return true;
        if (siteOverrides[host] === 'dark') return false;
      }
      const lists = []
        .concat(Array.isArray(data?.darkExcludedDomains) ? data.darkExcludedDomains : [])
        .concat(Array.isArray(data?.edgier_dark_excluded) ? data.edgier_dark_excluded : []);
      if (lists.some((pat) => hostMatchesPattern(host, pat))) {
        return true;
      }
    }

    const globalMode = String(data?.edgier_dark_mode_pref || 'dark').toLowerCase();
    if (globalMode === 'light') return true;
    if (globalMode === 'system') return !getSystemPrefersDark();
    return false;
  }

  let lastSheetCount = 0;

  function applyModeFromStorage(data, sessData) {
    lastLocalData = data || {};
    lastSessionData = sessData || {};
    const nextExcluded = evaluateExclusion(lastLocalData, lastSessionData);
    isExcluded = nextExcluded;
    if (isExcluded) {
      if (rebuildTimer) {
        clearTimeout(rebuildTimer);
        rebuildTimer = null;
      }
      teardownDarkMode('excluded');
      return;
    }

    removeElById(EXCLUDE_STYLE_ID);
    if (!detectPageAuthoredColorScheme()) {
      setDarkMeta('dark');
      ensureStyleEl(BASE_STYLE_ID, buildBaseDarkCss());
    }
    startObserver();
    if (document.readyState === 'loading' && document.styleSheets.length === 0) {
      return;
    }
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        if (!isExcluded) {
          lastSheetCount = document.styleSheets.length;
          rebuildDynamicDarkCss(false);
        }
      });
    } else {
      lastSheetCount = document.styleSheets.length;
      rebuildDynamicDarkCss(false);
    }
  }

  function readAndApplyStorage() {
    if (!chrome?.storage?.local?.get) {
      startObserver();
      rebuildDynamicDarkCss();
      return;
    }
    const localKeys = [
      'edgier_dark_mode_pref',
      'edgier_dark_remember_per_site',
      'edgier_dark_site_overrides',
      'darkExcludedDomains',
      'edgier_dark_excluded',
      'edgier_site_profiles',
      'edgier_system_prefers_dark'
    ];
    chrome.storage.local.get(localKeys, (data) => {
      void chrome.runtime?.lastError;
      const osDark = getSystemPrefersDark();
      if (window.top === window && data?.edgier_system_prefers_dark !== Boolean(osDark)) {
        persistSystemPrefersDark(osDark);
      }
      // Never call chrome.storage.session directly from content scripts (it is intentionally
      // TRUSTED_CONTEXTS-only to protect auth.token). Only request session-only overrides via
      // service worker when per-site memory is explicitly turned off.
      if (data?.edgier_dark_remember_per_site === false && chrome?.runtime?.sendMessage) {
        try {
          chrome.runtime.sendMessage({ type: 'EDGIER_DARK_GET_SESSION_OVERRIDES' }, (resp) => {
            void chrome.runtime?.lastError;
            const sessObj = resp && resp.sessionOverrides && typeof resp.sessionOverrides === 'object'
              ? { edgier_dark_session_overrides: resp.sessionOverrides }
              : {};
            applyModeFromStorage(data || {}, sessObj);
          });
          return;
        } catch {}
      }
      applyModeFromStorage(data || {}, {});
    });
  }

  function persistSystemPrefersDark(val) {
    if (chrome?.storage?.local?.set) {
      chrome.storage.local.set({ edgier_system_prefers_dark: Boolean(val) }, () => {
        void chrome.runtime?.lastError;
      });
    }
  }

  function bootstrap() {
    // Immediate zero-FOUC dark canvas unless page authored its own dark meta
    if (!detectPageAuthoredColorScheme()) {
      setDarkMeta('dark');
      ensureStyleEl(BASE_STYLE_ID, buildBaseDarkCss());
    }

    if (typeof window.matchMedia === 'function') {
      systemPrefersDarkMql = window.matchMedia('(prefers-color-scheme: dark)');
      const onSystemThemeChange = () => {
        persistSystemPrefersDark(systemPrefersDarkMql.matches);
        if (String(lastLocalData?.edgier_dark_mode_pref || 'dark').toLowerCase() === 'system') {
          applyModeFromStorage(lastLocalData, lastSessionData);
        }
      };
      if (typeof systemPrefersDarkMql.addEventListener === 'function') {
        systemPrefersDarkMql.addEventListener('change', onSystemThemeChange);
      }
    }

    if (chrome?.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (msg && msg.type === 'EDGIER_DARK_REAPPLY') {
          if (msg.sessionOverrides && typeof msg.sessionOverrides === 'object' && lastLocalData) {
            applyModeFromStorage(lastLocalData, { edgier_dark_session_overrides: msg.sessionOverrides });
          } else {
            readAndApplyStorage();
          }
          sendResponse({ ok: true });
          return false;
        }
        return false;
      });
    }

    readAndApplyStorage();

    if (chrome?.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local' && (
          changes.edgier_dark_mode_pref ||
          changes.edgier_dark_remember_per_site ||
          changes.edgier_dark_site_overrides ||
          changes.darkExcludedDomains ||
          changes.edgier_dark_excluded ||
          changes.edgier_site_profiles
        )) {
          readAndApplyStorage();
        } else if (areaName === 'session' && changes.edgier_dark_session_overrides) {
          readAndApplyStorage();
        }
      });
    }

    if (document.readyState === 'loading') {
      // Progressive-render fallback: if a slow resource delays DOMContentLoaded, transform stylesheets once body exists
      const tryProgressiveDark = () => {
        if (!isExcluded && !isVideoPlaybackActive() && !document.documentElement?.dataset?.edgierDarkState && document.body) {
          lastSheetCount = document.styleSheets.length;
          rebuildDynamicDarkCss(false);
        }
      };
      setTimeout(tryProgressiveDark, 1000);
      setTimeout(tryProgressiveDark, 2400);
      document.addEventListener('DOMContentLoaded', () => {
        if (!isExcluded) {
          // Defer heavy OKLCH CSSOM rebuild into idle slice (base dark canvas already prevents FOUC)
          // so <video> decode & first frame paint never block behind stylesheet parsing.
          const runDclDark = () => {
            if (isExcluded || isVideoPlaybackActive()) return;
            lastSheetCount = document.styleSheets.length;
            rebuildDynamicDarkCss(false);
          };
          if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(runDclDark, { timeout: 250 });
          } else {
            setTimeout(runDclDark, 16);
          }
          // Safety fallback for heavy sites whose third-party pixels delay window.load past 1.2s:
          // guarantees WCAG 2.1 AA contrast & bright-surface rescue runs without waiting forever.
          setTimeout(() => {
            if (!isExcluded && !isNativeDark && !isVideoPlaybackActive() && lastRescueAt === 0) {
              scheduleComputedContrastRescue(true);
            }
          }, 1200);
        }
      }, { once: true });
    }
    window.addEventListener('load', () => {
      if (!isExcluded && !isVideoPlaybackActive()) {
        if (isNativeDark || document.styleSheets.length !== lastSheetCount || !document.getElementById(DYNAMIC_STYLE_ID)) {
          lastSheetCount = document.styleSheets.length;
          rebuildDynamicDarkCss(true);
        } else {
          scheduleComputedContrastRescue(true);
        }
        ensureScrollContrastGuard();
      }
    }, { once: true });
  }

  bootstrap();
})(typeof globalThis !== 'undefined' ? globalThis : this);

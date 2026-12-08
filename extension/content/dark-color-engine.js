(function initEdgierDarkColorEngine(root) {
  'use strict';

  const MAX_CACHE_ENTRIES = 4096;
  const transformCache = new Map();

  // Cool-slate neutral anchor hue/chroma (Tailwind Slate / Linear-inspired)
  const SLATE_HUE = 258;
  const SLATE_CHROMA = 0.009;
  const BORDER_SLATE_CHROMA = 0.013;

  const NAMED_COLORS = {
    aliceblue: [240, 248, 255, 1],
    antiquewhite: [250, 235, 215, 1],
    aqua: [0, 255, 255, 1],
    aquamarine: [127, 255, 212, 1],
    azure: [240, 255, 255, 1],
    beige: [245, 245, 220, 1],
    bisque: [255, 228, 196, 1],
    black: [0, 0, 0, 1],
    blanchedalmond: [255, 235, 205, 1],
    blue: [0, 0, 255, 1],
    blueviolet: [138, 43, 226, 1],
    brown: [165, 42, 42, 1],
    burlywood: [222, 184, 135, 1],
    cadetblue: [95, 158, 160, 1],
    chartreuse: [127, 255, 0, 1],
    chocolate: [210, 105, 30, 1],
    coral: [255, 127, 80, 1],
    cornflowerblue: [100, 149, 237, 1],
    cornsilk: [255, 248, 220, 1],
    crimson: [220, 20, 60, 1],
    cyan: [0, 255, 255, 1],
    darkblue: [0, 0, 139, 1],
    darkcyan: [0, 139, 139, 1],
    darkgoldenrod: [184, 134, 11, 1],
    darkgray: [169, 169, 169, 1],
    darkgreen: [0, 100, 0, 1],
    darkgrey: [169, 169, 169, 1],
    darkkhaki: [189, 183, 107, 1],
    darkmagenta: [139, 0, 139, 1],
    darkolivegreen: [85, 107, 47, 1],
    darkorange: [255, 140, 0, 1],
    darkorchid: [153, 50, 204, 1],
    darkred: [139, 0, 0, 1],
    darksalmon: [233, 150, 122, 1],
    darkseagreen: [143, 188, 143, 1],
    darkslateblue: [72, 61, 139, 1],
    darkslategray: [47, 79, 79, 1],
    darkslategrey: [47, 79, 79, 1],
    darkturquoise: [0, 206, 209, 1],
    darkviolet: [148, 0, 211, 1],
    deeppink: [255, 20, 147, 1],
    deepskyblue: [0, 191, 255, 1],
    dimgray: [105, 105, 105, 1],
    dimgrey: [105, 105, 105, 1],
    dodgerblue: [30, 144, 255, 1],
    firebrick: [178, 34, 34, 1],
    floralwhite: [255, 250, 240, 1],
    forestgreen: [34, 139, 34, 1],
    fuchsia: [255, 0, 255, 1],
    gainsboro: [220, 220, 220, 1],
    ghostwhite: [248, 248, 255, 1],
    gold: [255, 215, 0, 1],
    goldenrod: [218, 165, 32, 1],
    gray: [128, 128, 128, 1],
    green: [0, 128, 0, 1],
    greenyellow: [173, 255, 47, 1],
    grey: [128, 128, 128, 1],
    honeydew: [240, 255, 240, 1],
    hotpink: [255, 105, 180, 1],
    indianred: [205, 92, 92, 1],
    indigo: [75, 0, 130, 1],
    ivory: [255, 255, 240, 1],
    khaki: [240, 230, 140, 1],
    lavender: [230, 230, 250, 1],
    lavenderblush: [255, 240, 245, 1],
    lawngreen: [124, 252, 0, 1],
    lemonchiffon: [255, 250, 205, 1],
    lightblue: [173, 216, 230, 1],
    lightcoral: [240, 128, 128, 1],
    lightcyan: [224, 255, 255, 1],
    lightgoldenrodyellow: [250, 250, 210, 1],
    lightgray: [211, 211, 211, 1],
    lightgreen: [144, 238, 144, 1],
    lightgrey: [211, 211, 211, 1],
    lightpink: [255, 182, 193, 1],
    lightsalmon: [255, 160, 122, 1],
    lightseagreen: [32, 178, 170, 1],
    lightskyblue: [135, 206, 250, 1],
    lightslategray: [119, 136, 153, 1],
    lightslategrey: [119, 136, 153, 1],
    lightsteelblue: [176, 196, 222, 1],
    lightyellow: [255, 255, 224, 1],
    lime: [0, 255, 0, 1],
    limegreen: [50, 205, 50, 1],
    linen: [250, 240, 230, 1],
    magenta: [255, 0, 255, 1],
    maroon: [128, 0, 0, 1],
    mediumaquamarine: [102, 205, 170, 1],
    mediumblue: [0, 0, 205, 1],
    mediumorchid: [186, 85, 211, 1],
    mediumpurple: [147, 112, 219, 1],
    mediumseagreen: [60, 179, 113, 1],
    mediumslateblue: [123, 104, 238, 1],
    mediumspringgreen: [0, 250, 154, 1],
    mediumturquoise: [72, 209, 204, 1],
    mediumvioletred: [199, 21, 133, 1],
    midnightblue: [25, 25, 112, 1],
    mintcream: [245, 255, 250, 1],
    mistyrose: [255, 228, 225, 1],
    moccasin: [255, 228, 181, 1],
    navajowhite: [255, 222, 173, 1],
    navy: [0, 0, 128, 1],
    oldlace: [253, 245, 230, 1],
    olive: [128, 128, 0, 1],
    olivedrab: [107, 142, 35, 1],
    orange: [255, 165, 0, 1],
    orangered: [255, 69, 0, 1],
    orchid: [218, 112, 214, 1],
    palegoldenrod: [238, 232, 170, 1],
    palegreen: [152, 251, 152, 1],
    paleturquoise: [175, 238, 238, 1],
    palevioletred: [219, 112, 147, 1],
    papayawhip: [255, 239, 213, 1],
    peachpuff: [255, 218, 185, 1],
    peru: [205, 133, 63, 1],
    pink: [255, 192, 203, 1],
    plum: [221, 160, 221, 1],
    powderblue: [176, 224, 230, 1],
    purple: [128, 0, 128, 1],
    rebeccapurple: [102, 51, 153, 1],
    red: [255, 0, 0, 1],
    rosybrown: [188, 143, 143, 1],
    royalblue: [65, 105, 225, 1],
    saddlebrown: [139, 69, 19, 1],
    salmon: [250, 128, 114, 1],
    sandybrown: [244, 164, 96, 1],
    seagreen: [46, 139, 87, 1],
    seashell: [255, 245, 238, 1],
    sienna: [160, 82, 45, 1],
    silver: [192, 192, 192, 1],
    skyblue: [135, 206, 235, 1],
    slateblue: [106, 90, 205, 1],
    slategray: [112, 128, 144, 1],
    slategrey: [112, 128, 144, 1],
    snow: [255, 250, 250, 1],
    springgreen: [0, 255, 127, 1],
    steelblue: [70, 130, 180, 1],
    tan: [210, 180, 140, 1],
    teal: [0, 128, 128, 1],
    thistle: [216, 191, 216, 1],
    tomato: [255, 99, 71, 1],
    transparent: [0, 0, 0, 0],
    turquoise: [64, 224, 208, 1],
    violet: [238, 130, 238, 1],
    wheat: [245, 222, 179, 1],
    white: [255, 255, 255, 1],
    whitesmoke: [245, 245, 245, 1],
    yellow: [255, 255, 0, 1],
    yellowgreen: [154, 205, 50, 1]
  };

  const NAMED_KEYS = Object.keys(NAMED_COLORS);
  const NAMED_REGEX = new RegExp(`\\b(${NAMED_KEYS.join('|')})\\b`, 'gi');

  function clamp(v, min, max) {
    return v < min ? min : (v > max ? max : v);
  }

  function cacheGet(key) {
    if (!transformCache.has(key)) return undefined;
    const val = transformCache.get(key);
    transformCache.delete(key);
    transformCache.set(key, val);
    return val;
  }

  function cacheSet(key, val) {
    if (transformCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = transformCache.keys().next().value;
      if (oldest !== undefined) transformCache.delete(oldest);
    }
    transformCache.set(key, val);
  }

  function srgbToLinear(c255) {
    const c = clamp(c255 / 255, 0, 1);
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function linearToSrgb(lin) {
    const c = clamp(lin, 0, 1);
    const out = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return clamp(Math.round(out * 255), 0, 255);
  }

  function rgbToOklch(r, g, b) {
    const lr = srgbToLinear(r);
    const lg = srgbToLinear(g);
    const lb = srgbToLinear(b);

    const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
    const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
    const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;

    const l_ = Math.cbrt(l);
    const m_ = Math.cbrt(m);
    const s_ = Math.cbrt(s);

    const L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
    const A = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
    const B = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;

    const C = Math.sqrt(A * A + B * B);
    let h = C < 1e-6 ? 0 : (Math.atan2(B, A) * 180) / Math.PI;
    if (h < 0) h += 360;

    return { L: clamp(L, 0, 1), C, h };
  }

  function oklchToLinearRgbRaw(L, C, hDeg) {
    const hRad = (hDeg * Math.PI) / 180;
    const A = C * Math.cos(hRad);
    const B = C * Math.sin(hRad);

    const l_ = L + 0.3963377774 * A + 0.2158037573 * B;
    const m_ = L - 0.1055613458 * A - 0.0638541728 * B;
    const s_ = L - 0.0894841775 * A - 1.2914855480 * B;

    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s = s_ * s_ * s_;

    const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    const lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;

    return [lr, lg, lb];
  }

  function inSrgbGamut(lr, lg, lb) {
    const eps = -0.0005;
    const max = 1.0005;
    return lr >= eps && lr <= max && lg >= eps && lg <= max && lb >= eps && lb <= max;
  }

  // Binary-search chroma clip keeps OKLCH hue & lightness exact inside sRGB.
  function oklchToRgb(L, C, h) {
    const clampedL = clamp(L, 0, 1);
    const safeC = Math.max(0, C);
    let [lr, lg, lb] = oklchToLinearRgbRaw(clampedL, safeC, h);

    if (!inSrgbGamut(lr, lg, lb) && safeC > 1e-5) {
      let lo = 0;
      let hi = safeC;
      for (let i = 0; i < 16; i++) {
        const mid = (lo + hi) * 0.5;
        const [tr, tg, tb] = oklchToLinearRgbRaw(clampedL, mid, h);
        if (inSrgbGamut(tr, tg, tb)) {
          lo = mid;
          lr = tr;
          lg = tg;
          lb = tb;
        } else {
          hi = mid;
        }
      }
      [lr, lg, lb] = oklchToLinearRgbRaw(clampedL, lo, h);
    }

    return {
      r: linearToSrgb(lr),
      g: linearToSrgb(lg),
      b: linearToSrgb(lb)
    };
  }

  function relativeLuminance(r, g, b) {
    return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
  }

  function contrastRatio(fg, bg) {
    const l1 = relativeLuminance(fg.r, fg.g, fg.b);
    const l2 = relativeLuminance(bg.r, bg.g, bg.b);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }

  function blendRgbaOverBg(fg, bg, extraOpacity = 1) {
    if (!fg || !bg) return fg || bg;
    const effA = clamp((fg.a ?? 1) * (Number.isFinite(extraOpacity) ? clamp(extraOpacity, 0, 1) : 1), 0, 1);
    return {
      r: Math.round(fg.r * effA + bg.r * (1 - effA)),
      g: Math.round(fg.g * effA + bg.g * (1 - effA)),
      b: Math.round(fg.b * effA + bg.b * (1 - effA)),
      a: 1
    };
  }

  function ensureReadableForeground(fg, bg, minContrast = 4.6) {
    if (!fg || !bg) return null;
    if (contrastRatio(fg, bg) >= minContrast) return null;

    const darkInk = { r: 20, g: 22, b: 26, a: 1 };
    const lightInk = { r: 228, g: 231, b: 236, a: 1 };
    const pureWhite = { r: 255, g: 255, b: 255, a: 1 };
    const { L, C, h } = rgbToOklch(fg.r, fg.g, fg.b);
    const crDarkMax = contrastRatio(darkInk, bg);
    const crLightMax = contrastRatio(lightInk, bg);
    const crWhiteMax = contrastRatio(pureWhite, bg);
    // Prefer halation-free #e4e7ec on dark surfaces; step up to #ffffff on mid-luminance saturated brand surfaces when needed to meet WCAG 2.1 AA
    const bestLight = crLightMax >= minContrast ? lightInk : (crWhiteMax > crLightMax ? pureWhite : lightInk);
    const goLight = Math.max(crLightMax, crWhiteMax) >= crDarkMax;

    if (C >= 0.045) {
      const limitL = goLight ? 0.94 : 0.16;
      const extremeCand = oklchToRgb(limitL, C, h);
      if (contrastRatio(extremeCand, bg) >= minContrast) {
        let lo = goLight ? Math.max(L, 0.40) : 0.16;
        let hi = goLight ? 0.94 : Math.min(L, 0.75);
        let best = extremeCand;
        for (let step = 0; step < 12; step++) {
          const mid = (lo + hi) * 0.5;
          const cand = oklchToRgb(mid, C, h);
          if (contrastRatio(cand, bg) >= minContrast) {
            best = cand;
            if (goLight) hi = mid;
            else lo = mid;
          } else {
            if (goLight) lo = mid;
            else hi = mid;
          }
        }
        return formatRgba(best.r, best.g, best.b, 1);
      }
      // Relax chroma along exact hue h while maintaining theme legibility
      let cLo = 0.008;
      let cHi = C;
      let bestC = goLight ? bestLight : darkInk;
      for (let step = 0; step < 10; step++) {
        const cMid = (cLo + cHi) * 0.5;
        const cand = oklchToRgb(goLight ? 0.915 : 0.19, cMid, h);
        if (contrastRatio(cand, bg) >= minContrast) {
          bestC = cand;
          cLo = cMid;
        } else {
          cHi = cMid;
        }
      }
      return formatRgba(bestC.r, bestC.g, bestC.b, 1);
    }

    const chosen = goLight ? bestLight : darkInk;
    return formatRgba(chosen.r, chosen.g, chosen.b, 1);
  }

  function parseAlphaToken(tok) {
    if (tok == null || tok === '') return 1;
    const s = String(tok).trim();
    if (s.endsWith('%')) return clamp(parseFloat(s) / 100, 0, 1);
    const num = parseFloat(s);
    return Number.isFinite(num) ? clamp(num, 0, 1) : 1;
  }

  function parseRgbChannel(tok) {
    const s = String(tok).trim();
    if (s.endsWith('%')) return clamp(Math.round((parseFloat(s) / 100) * 255), 0, 255);
    const num = parseFloat(s);
    return Number.isFinite(num) ? clamp(Math.round(num), 0, 255) : NaN;
  }

  function parseAngleDeg(tok) {
    const s = String(tok).trim().toLowerCase();
    const num = parseFloat(s);
    if (!Number.isFinite(num)) return NaN;
    if (s.endsWith('rad')) return (num * 180) / Math.PI;
    if (s.endsWith('grad')) return num * 0.9;
    if (s.endsWith('turn')) return num * 360;
    return num;
  }

  function hslToRgb(hDeg, sPct, lPct) {
    const h = (((hDeg % 360) + 360) % 360) / 360;
    const s = clamp(sPct / 100, 0, 1);
    const l = clamp(lPct / 100, 0, 1);
    if (s === 0) {
      const v = Math.round(l * 255);
      return { r: v, g: v, b: v };
    }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const hue2rgb = (t) => {
      let nt = t;
      if (nt < 0) nt += 1;
      if (nt > 1) nt -= 1;
      if (nt < 1 / 6) return p + (q - p) * 6 * nt;
      if (nt < 1 / 2) return q;
      if (nt < 2 / 3) return p + (q - p) * (2 / 3 - nt) * 6;
      return p;
    };
    return {
      r: clamp(Math.round(hue2rgb(h + 1 / 3) * 255), 0, 255),
      g: clamp(Math.round(hue2rgb(h) * 255), 0, 255),
      b: clamp(Math.round(hue2rgb(h - 1 / 3) * 255), 0, 255)
    };
  }

  function parseCssColor(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim().toLowerCase();
    if (!s || s === 'none' || s === 'inherit' || s === 'initial' || s === 'unset' || s === 'revert' || s === 'currentcolor') {
      return null;
    }

    if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, s)) {
      const [r, g, b, a] = NAMED_COLORS[s];
      return { r, g, b, a };
    }

    if (s.startsWith('#')) {
      const hex = s.slice(1);
      if (/^[0-9a-f]{3}$/.test(hex)) {
        return {
          r: parseInt(hex[0] + hex[0], 16),
          g: parseInt(hex[1] + hex[1], 16),
          b: parseInt(hex[2] + hex[2], 16),
          a: 1
        };
      }
      if (/^[0-9a-f]{4}$/.test(hex)) {
        return {
          r: parseInt(hex[0] + hex[0], 16),
          g: parseInt(hex[1] + hex[1], 16),
          b: parseInt(hex[2] + hex[2], 16),
          a: parseInt(hex[3] + hex[3], 16) / 255
        };
      }
      if (/^[0-9a-f]{6}$/.test(hex)) {
        return {
          r: parseInt(hex.slice(0, 2), 16),
          g: parseInt(hex.slice(2, 4), 16),
          b: parseInt(hex.slice(4, 6), 16),
          a: 1
        };
      }
      if (/^[0-9a-f]{8}$/.test(hex)) {
        return {
          r: parseInt(hex.slice(0, 2), 16),
          g: parseInt(hex.slice(2, 4), 16),
          b: parseInt(hex.slice(4, 6), 16),
          a: parseInt(hex.slice(6, 8), 16) / 255
        };
      }
      return null;
    }

    const fnMatch = s.match(/^([a-z-]+)\(([^)]+)\)$/);
    if (!fnMatch) return null;
    const fn = fnMatch[1];
    const body = fnMatch[2].trim();
    if (!body || body.includes('var(') || body.includes('calc(')) return null;

    if (fn === 'rgb' || fn === 'rgba') {
      const slashParts = body.split('/');
      const main = slashParts[0].trim();
      const parts = main.includes(',') ? main.split(',').map((p) => p.trim()) : main.split(/\s+/);
      if (parts.length < 3 || parts.length > 4) return null;
      const r = parseRgbChannel(parts[0]);
      const g = parseRgbChannel(parts[1]);
      const b = parseRgbChannel(parts[2]);
      if ([r, g, b].some(Number.isNaN)) return null;
      const a = slashParts.length > 1
        ? parseAlphaToken(slashParts[1])
        : (parts.length === 4 ? parseAlphaToken(parts[3]) : 1);
      return { r, g, b, a };
    }

    if (fn === 'hsl' || fn === 'hsla') {
      const slashParts = body.split('/');
      const main = slashParts[0].trim();
      const parts = main.includes(',') ? main.split(',').map((p) => p.trim()) : main.split(/\s+/);
      if (parts.length < 3 || parts.length > 4) return null;
      const h = parseAngleDeg(parts[0]);
      const sat = parseFloat(parts[1]);
      const lig = parseFloat(parts[2]);
      if ([h, sat, lig].some(Number.isNaN)) return null;
      const { r, g, b } = hslToRgb(h, sat, lig);
      const a = slashParts.length > 1
        ? parseAlphaToken(slashParts[1])
        : (parts.length === 4 ? parseAlphaToken(parts[3]) : 1);
      return { r, g, b, a };
    }

    if (fn === 'oklch') {
      const slashParts = body.split('/');
      const parts = slashParts[0].trim().split(/\s+/);
      if (parts.length < 3) return null;
      const rawL = parts[0].endsWith('%') ? parseFloat(parts[0]) / 100 : parseFloat(parts[0]);
      const rawC = parts[1].endsWith('%') ? (parseFloat(parts[1]) / 100) * 0.4 : parseFloat(parts[1]);
      const rawH = parseAngleDeg(parts[2]);
      if ([rawL, rawC, rawH].some(Number.isNaN)) return null;
      const { r, g, b } = oklchToRgb(rawL, rawC, rawH);
      const a = slashParts.length > 1 ? parseAlphaToken(slashParts[1]) : 1;
      return { r, g, b, a };
    }

    if (fn === 'color') {
      // CSS Color 4 computed format: color(srgb r g b / a) or color(srgb-linear r g b / a)
      const slashParts = body.split('/');
      const parts = slashParts[0].trim().split(/\s+/);
      if (parts.length < 4) return null;
      const space = parts[0].toLowerCase();
      if (space === 'srgb' || space === 'srgb-linear') {
        const parseUnit = (tok) => {
          const t = String(tok).trim();
          const num = parseFloat(t);
          if (!Number.isFinite(num)) return NaN;
          return t.endsWith('%') ? num / 100 : num;
        };
        const c1 = parseUnit(parts[1]);
        const c2 = parseUnit(parts[2]);
        const c3 = parseUnit(parts[3]);
        if ([c1, c2, c3].some(Number.isNaN)) return null;
        const a = slashParts.length > 1 ? parseAlphaToken(slashParts[1]) : 1;
        if (space === 'srgb-linear') {
          return { r: linearToSrgb(c1), g: linearToSrgb(c2), b: linearToSrgb(c3), a };
        }
        return {
          r: clamp(Math.round(c1 * 255), 0, 255),
          g: clamp(Math.round(c2 * 255), 0, 255),
          b: clamp(Math.round(c3 * 255), 0, 255),
          a
        };
      }
    }

    return null;
  }

  function formatRgba(r, g, b, a = 1) {
    const rr = clamp(Math.round(r), 0, 255);
    const gg = clamp(Math.round(g), 0, 255);
    const bb = clamp(Math.round(b), 0, 255);
    const aa = clamp(Number.isFinite(a) ? a : 1, 0, 1);
    if (aa >= 0.996) {
      return `#${rr.toString(16).padStart(2, '0')}${gg.toString(16).padStart(2, '0')}${bb.toString(16).padStart(2, '0')}`;
    }
    const alphaStr = Number(aa.toFixed(3)).toString();
    return `rgba(${rr}, ${gg}, ${bb}, ${alphaStr})`;
  }

  function isColorAlreadyDark(parsed) {
    if (!parsed || parsed.a < 0.5) return false;
    const { L } = rgbToOklch(parsed.r, parsed.g, parsed.b);
    return L < 0.42;
  }

  function transformSurfaceColor(raw) {
    const key = `s|${raw}`;
    const cached = cacheGet(key);
    if (cached !== undefined) return cached;

    const parsed = parseCssColor(raw);
    if (!parsed) {
      cacheSet(key, raw);
      return raw;
    }
    if (parsed.a <= 0.004) {
      const out = 'rgba(0, 0, 0, 0)';
      cacheSet(key, out);
      return out;
    }

    const { L, C, h } = rgbToOklch(parsed.r, parsed.g, parsed.b);

    // 0. Translucent dark state-layer tints in light mode (e.g. rgba(0,0,0,0.06) hovers/wells)
    // Material 3 / Fluent 2 / Apple HIG standard: flip to subtle white-on-dark state layers.
    if (C < 0.03 && L < 0.28 && parsed.a > 0.004 && parsed.a <= 0.30) {
      const out = formatRgba(255, 255, 255, clamp(parsed.a * 1.15, 0.04, 0.26));
      cacheSet(key, out);
      return out;
    }

    let outL = L;
    let outC = C;
    let outH = h;

    // 1. Vivid brand accents, CTAs, saturated badges (C >= 0.075)
    if (C >= 0.075) {
      outH = h;
      outC = Math.max(C * 0.92, 0.082);
      if (L >= 0.80 && C >= 0.13) {
        // Luminous yellow/lime/cyan fills (#facc15, #22d3ee) -> keep bright vibrancy so dark ink hits >= 8:1 contrast
        outL = clamp(L * 0.94, 0.76, 0.84);
      } else if (L >= 0.80) {
        // Light tinted accent badges (#bfdbfe, #fed7aa) -> deep rich tinted dark surface
        outL = clamp(0.28 + (1.0 - L) * 0.25, 0.24, 0.36);
      } else if (L >= 0.66) {
        // Bright emerald/amber CTAs -> slight L restraint so white text remains legible while hue glows
        outL = clamp(0.54 + (L - 0.66) * 0.42, 0.52, 0.62);
      } else if (L >= 0.40) {
        // Sweet spot (#2563eb, #0a66c2, #dc2626, #7c3aed) -> preserve hue, chroma, and presence
        outL = clamp(L * 0.98, 0.43, 0.63);
      } else {
        // Deep saturated fill -> keep recognizable without turning pitch black
        outL = clamp(Math.max(L, 0.28), 0.26, 0.44);
      }
    } else if (C >= 0.0075 && C < 0.050 && L >= 0.90) {
      // 2a. Subtle tinted light controls / search boxes (e.g. LinkedIn #edf3f8, Slack/Google search pills)
      // Material 3 Surface Container High: visibly distinct above #1b1f24 cards without garish tint.
      outH = h;
      outL = clamp(0.276 + (1.0 - L) * 0.22, 0.272, 0.305);
      outC = clamp(C * 0.45, 0.008, 0.022);
    } else if (C >= 0.025 && L >= 0.62) {
      // 2b. Tinted pastel banners & callout backgrounds (info/error/success/warning)
      outH = h;
      outL = clamp(0.24 + (1.0 - L) * 0.20, 0.22, 0.31);
      outC = clamp(C * 0.72, 0.028, 0.072);
    } else if (C >= 0.025) {
      // Dark/muted chromatic surface
      outH = h;
      outL = clamp(L, 0.20, 0.36);
      outC = clamp(C * 0.88, 0.022, 0.080);
    } else if (L >= 0.985) {
      // 3a. Pure white (#ffffff, #fcfcfc) -> Material 3 / Fluent 2 / Apple HIG Elevated Card Surface (#1b1f24)
      // Floats cleanly ABOVE the recessed #121417 page canvas!
      outL = 0.232;
      outC = SLATE_CHROMA;
      outH = SLATE_HUE;
    } else if (L >= 0.945) {
      // 3b. Off-white page canvas (#f4f2ee LinkedIn, #f3f4f6 Tailwind, #f8f9fa Google, #eaeded Amazon)
      // Maps to deepest base canvas (#121417..#15181c) so white cards genuinely elevate above it!
      const t = clamp((L - 0.945) / 0.040, 0, 1);
      outL = 0.185 + t * 0.018;
      outC = SLATE_CHROMA;
      outH = SLATE_HUE;
    } else if (L >= 0.50) {
      // 3c. Secondary grey surfaces / inputs / chips / recessed wells (#e5e7eb, #e2e8f0, #d1d5db)
      // Maps to Surface Container High/Highest (L = 0.265 -> 0.335) above elevated cards.
      const t = clamp((0.945 - L) / 0.445, 0, 1);
      outL = 0.265 + t * 0.070;
      outC = C >= 0.008 ? clamp(C * 0.70, 0.006, 0.018) : SLATE_CHROMA;
      outH = C >= 0.01 ? h : SLATE_HUE;
    } else if (L <= 0.14) {
      // Already ultra-dark surface -> lift slightly off pure black onto #121417 floor
      outL = 0.185;
      outC = SLATE_CHROMA;
      outH = SLATE_HUE;
    } else {
      // Already-dark mid/low slate surface -> preserve dark calibration
      outL = clamp(L, 0.185, 0.36);
      outC = C >= 0.01 ? clamp(C, 0.006, 0.020) : SLATE_CHROMA;
      outH = C >= 0.01 ? h : SLATE_HUE;
    }

    const rgb = oklchToRgb(outL, outC, outH);
    const out = formatRgba(rgb.r, rgb.g, rgb.b, parsed.a);
    cacheSet(key, out);
    return out;
  }

  function transformForegroundColor(raw) {
    const key = `f|${raw}`;
    const cached = cacheGet(key);
    if (cached !== undefined) return cached;

    const parsed = parseCssColor(raw);
    if (!parsed) {
      cacheSet(key, raw);
      return raw;
    }
    if (parsed.a <= 0.004) {
      const out = 'rgba(0, 0, 0, 0)';
      cacheSet(key, out);
      return out;
    }

    const { L, C, h } = rgbToOklch(parsed.r, parsed.g, parsed.b);
    let outL = L;
    let outC = C;
    let outH = h;

    if (C >= 0.045) {
      // Colored text, links, status badges: preserve exact hue, guarantee readable lightness on dark surfaces
      outH = h;
      if (L < 0.72) {
        outL = clamp(0.73 + (0.72 - L) * 0.14, 0.73, 0.84);
        outC = clamp(C * 0.88, 0.06, 0.19);
      } else {
        // Already bright text (or light colored badge text)
        outL = clamp(L, 0.74, 0.92);
        outC = clamp(C * 0.95, 0.045, 0.22);
      }
    } else if (L <= 0.38) {
      // Dark primary ink (#000, #111827, #334155) -> crisp halation-free off-white (#e4e7ec at L=0.915 down to ~0.86)
      const t = clamp(L / 0.38, 0, 1);
      outL = 0.915 - t * 0.055;
      outC = SLATE_CHROMA;
      outH = SLATE_HUE;
    } else if (L <= 0.70) {
      // Muted grey copy (#6b7280, #64748b, #94a3b8) -> keep hierarchy while enforcing WCAG AA (>= 4.5:1 even on L2 panels)
      const t = clamp((L - 0.38) / 0.32, 0, 1);
      outL = 0.86 - t * 0.10;
      outC = C >= 0.008 ? clamp(C * 0.85, 0.008, 0.025) : SLATE_CHROMA;
      outH = C >= 0.01 ? h : SLATE_HUE;
    } else {
      // White / very light text (e.g. inside colored CTAs or already-dark UI) -> cap glare cleanly
      outL = clamp(L >= 0.96 ? 0.915 : L, 0.74, 0.92);
      outC = SLATE_CHROMA;
      outH = SLATE_HUE;
    }

    const rgb = oklchToRgb(outL, outC, outH);
    const out = formatRgba(rgb.r, rgb.g, rgb.b, parsed.a);
    cacheSet(key, out);
    return out;
  }

  function transformBorderColor(raw) {
    const key = `b|${raw}`;
    const cached = cacheGet(key);
    if (cached !== undefined) return cached;

    const parsed = parseCssColor(raw);
    if (!parsed) {
      cacheSet(key, raw);
      return raw;
    }
    if (parsed.a <= 0.004) {
      const out = 'rgba(0, 0, 0, 0)';
      cacheSet(key, out);
      return out;
    }

    const { L, C, h } = rgbToOklch(parsed.r, parsed.g, parsed.b);

    // Translucent dark hairlines in light mode (e.g. rgba(0,0,0,0.08..0.25) card dividers)
    // Flip to subtle white-on-dark Fluent/Material hairlines so cards stay crisp without muddy black seams.
    if (C < 0.03 && L < 0.28 && parsed.a > 0.004 && parsed.a <= 0.35) {
      const out = formatRgba(255, 255, 255, clamp(parsed.a * 1.25, 0.08, 0.28));
      cacheSet(key, out);
      return out;
    }

    let outL = L;
    let outC = C;
    let outH = h;

    if (C >= 0.045) {
      // Colored outlines / focus rings / accented borders: preserve hue cleanly
      outH = h;
      outL = clamp(L < 0.46 ? 0.56 : (L > 0.74 ? 0.66 : L), 0.48, 0.68);
      outC = clamp(C, 0.06, 0.22);
    } else if (L >= 0.55) {
      // Light dividers (#e5e7eb, #cbd5e1) -> crisp visible slate border (L ~ 0.34-0.44)
      const t = clamp((1.0 - L) / 0.45, 0, 1);
      outL = 0.34 + t * 0.10;
      outC = BORDER_SLATE_CHROMA;
      outH = SLATE_HUE;
    } else if (L <= 0.24) {
      // Near-black borders in light mode (#000 / #111) -> lift so visible against #121417/#1b1f24
      outL = 0.38;
      outC = BORDER_SLATE_CHROMA;
      outH = SLATE_HUE;
    } else {
      outL = clamp(L, 0.34, 0.48);
      outC = BORDER_SLATE_CHROMA;
      outH = SLATE_HUE;
    }

    const rgb = oklchToRgb(outL, outC, outH);
    const out = formatRgba(rgb.r, rgb.g, rgb.b, parsed.a);
    cacheSet(key, out);
    return out;
  }

  function transformShadowColor(raw) {
    const parsed = parseCssColor(raw);
    if (!parsed) return raw;
    if (parsed.a <= 0.004) return 'rgba(0, 0, 0, 0)';
    const { L } = rgbToOklch(parsed.r, parsed.g, parsed.b);
    if (L >= 0.72) {
      // Inset white highlight -> subtle cool top-edge sheen
      return `rgba(228, 231, 236, ${Number(clamp(parsed.a * 0.12, 0.04, 0.14).toFixed(3))})`;
    }
    const alpha = clamp(Math.max(parsed.a * 1.55, 0.32), 0.28, 0.72);
    return formatRgba(4, 6, 11, alpha);
  }

  function transformColorToken(token, role) {
    if (role === 'foreground') return transformForegroundColor(token);
    if (role === 'border') return transformBorderColor(token);
    if (role === 'shadow') return transformShadowColor(token);
    return transformSurfaceColor(token);
  }

  function isLightModeGradientNeutral(val) {
    const tokens = [];
    const re = /(#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?|oklch)\([^()]*(?:\([^()]*\)[^()]*)*\))/g;
    let m;
    while ((m = re.exec(val)) !== null) {
      const p = parseCssColor(m[1]);
      if (p) tokens.push(p);
    }
    if (tokens.length < 2) return false;
    return tokens.every((p) => {
      const { L, C } = rgbToOklch(p.r, p.g, p.b);
      return L >= 0.72 && C < 0.05;
    });
  }

  function replaceColorTokensInChunk(chunk, role) {
    // 1. Replace hex and function colors (#rgb..#rrggbbaa, rgb/rgba/hsl/hsla/oklch)
    let out = chunk.replace(
      /(#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?|oklch)\([^()]+\))/gi,
      (match) => transformColorToken(match, role)
    );

    // 2. Replace standalone CSS named colors not already converted or touching property keywords
    out = out.replace(NAMED_REGEX, (match, word, offset, full) => {
      const before = full.slice(0, offset);
      const after = full.slice(offset + match.length);
      // Avoid identifiers inside dashes (--white, -webkit-foo, sans-serif, color-white)
      if (/[a-z0-9_-]$/i.test(before) || /^[a-z0-9_-]/i.test(after)) {
        return match;
      }
      // Avoid touching gradient direction keywords ("to top", "white" isn't one, safe guard)
      return transformColorToken(match, role);
    });

    return out;
  }

  function splitProtectedSegments(value) {
    const segments = [];
    const lowerVal = value.toLowerCase();
    let i = 0;
    let bufStart = 0;
    const n = value.length;

    while (i < n) {
      const isUrl = lowerVal.startsWith('url(', i);
      const isVar = !isUrl && lowerVal.startsWith('var(', i);
      if (isUrl || isVar) {
        if (i > bufStart) {
          segments.push({ protected: false, text: value.slice(bufStart, i) });
        }
        let depth = 0;
        let j = i;
        let inQuote = null;
        while (j < n) {
          const ch = value[j];
          if (inQuote) {
            if (ch === inQuote && value[j - 1] !== '\\') inQuote = null;
          } else if (ch === '"' || ch === "'") {
            inQuote = ch;
          } else if (ch === '(') {
            depth++;
          } else if (ch === ')') {
            depth--;
            if (depth === 0) {
              j++;
              break;
            }
          }
          j++;
        }
        segments.push({ protected: isUrl ? 'url' : 'var', text: value.slice(i, j) });
        i = j;
        bufStart = j;
        continue;
      }
      i++;
    }
    if (n > bufStart) segments.push({ protected: false, text: value.slice(bufStart, n) });
    return segments;
  }

  function transformVarFallback(varExpr, role) {
    const commaIdx = varExpr.indexOf(',');
    if (commaIdx === -1) return varExpr;
    const head = varExpr.slice(0, commaIdx + 1);
    const tail = varExpr.slice(commaIdx + 1, -1);
    if (!tail.trim()) return varExpr;
    return `${head}${transformCssValue(tail, role)})`;
  }

  function extractColorTokens(val) {
    const tokens = [];
    const re = /(#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?|oklch)\([^()]*(?:\([^()]*\)[^()]*)*\))/g;
    let m;
    while ((m = re.exec(val)) !== null) {
      const p = parseCssColor(m[1]);
      if (p) tokens.push(p);
    }
    return tokens;
  }

  function isPaleBackdropGradient(val) {
    const tokens = extractColorTokens(val);
    const opaque = tokens.filter((p) => p.a > 0.05);
    if (opaque.length < 2) return false;
    return opaque.every((p) => {
      const { L, C } = rgbToOklch(p.r, p.g, p.b);
      return (L >= 0.80 && C < 0.14) || (L >= 0.72 && C < 0.05);
    });
  }

  function isChromaticGradient(val) {
    if (typeof val !== 'string' || !/gradient\(/i.test(val)) return false;
    const tokens = extractColorTokens(val);
    if (isPaleBackdropGradient(val)) {
      return false;
    }
    if (tokens.some((p) => p.a > 0.05 && rgbToOklch(p.r, p.g, p.b).C >= 0.08)) {
      return true;
    }
    return /\b(red|blue|green|gold|orange|purple|violet|cyan|magenta|teal|coral|crimson|royalblue|dodgerblue|deeppink|hotpink|lime|indigo|tomato|turquoise)\b/i.test(val);
  }

  function estimateGradientEffectiveBg(bgImageStr) {
    if (typeof bgImageStr !== 'string' || !/gradient\(/i.test(bgImageStr)) return null;
    const tokens = extractColorTokens(bgImageStr);
    // Also capture named colors like white / ivory / aliceblue / transparent inside gradients
    const namedMatches = bgImageStr.match(NAMED_REGEX) || [];
    for (const nm of namedMatches) {
      const p = parseCssColor(nm);
      if (p) tokens.push(p);
    }
    // Partial/underline gradients (e.g. linear-gradient(transparent calc(100% - 2px), #ff1423 2px))
    // are decorative overlays, NOT opaque backgrounds — let caller resolve the true parent surface.
    if (tokens.some((p) => p.a <= 0.05)) return null;
    const visible = tokens.filter((p) => p.a >= 0.25);
    if (!visible.length) return null;
    const baseDark = { r: 21, g: 23, b: 27, a: 1 };
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let maxLum = -1;
    let brightest = null;
    for (const p of visible) {
      const eff = p.a < 0.99 ? blendRgbaOverBg(p, baseDark) : p;
      rSum += eff.r;
      gSum += eff.g;
      bSum += eff.b;
      const lum = relativeLuminance(eff.r, eff.g, eff.b);
      if (lum > maxLum) {
        maxLum = lum;
        brightest = eff;
      }
    }
    const avg = {
      r: Math.round(rSum / visible.length),
      g: Math.round(gSum / visible.length),
      b: Math.round(bSum / visible.length),
      a: 1
    };
    // If any stop is very bright (pale gradient), bias toward the brighter stop so text contrast is never underestimated
    if (brightest && maxLum >= 0.55) {
      return {
        r: Math.round(avg.r * 0.4 + brightest.r * 0.6),
        g: Math.round(avg.g * 0.4 + brightest.g * 0.6),
        b: Math.round(avg.b * 0.4 + brightest.b * 0.6),
        a: 1
      };
    }
    return avg;
  }

  function isDarkNeutralInk(raw) {
    const parsed = parseCssColor(raw);
    if (!parsed || parsed.a <= 0.004) return false;
    const { L, C } = rgbToOklch(parsed.r, parsed.g, parsed.b);
    return C < 0.045 && L < 0.42;
  }

  function transformColorWithVarAlpha(value, role) {
    // Handle modern CSS / Tailwind v3+ colors with literal channels and var() alpha:
    // e.g. rgb(255 255 255 / var(--tw-bg-opacity)), rgba(17, 24, 39, var(--tw-text-opacity)), hsl(220 14% 96% / var(--op))
    if (typeof value !== 'string' || !/\bvar\(/i.test(value)) return value;
    let out = value.replace(
      /\b(rgba?)\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*(?:\/|,)\s*(var\([^)]+\))\s*\)/gi,
      (match, _fn, c1, c2, c3, varAlpha) => {
        const r = parseRgbChannel(c1);
        const g = parseRgbChannel(c2);
        const b = parseRgbChannel(c3);
        if ([r, g, b].some(Number.isNaN)) return match;
        const transformed = parseCssColor(transformColorToken(`rgb(${r}, ${g}, ${b})`, role));
        if (!transformed) return match;
        return `rgb(${transformed.r} ${transformed.g} ${transformed.b} / ${varAlpha})`;
      }
    );
    out = out.replace(
      /\b(hsla?)\(\s*([\d.]+(?:deg|rad|grad|turn)?)\s*[,\s]\s*([\d.]+%)\s*[,\s]\s*([\d.]+%)\s*(?:\/|,)\s*(var\([^)]+\))\s*\)/gi,
      (match, _fn, hStr, sStr, lStr, varAlpha) => {
        const h = parseAngleDeg(hStr);
        const s = parseFloat(sStr);
        const l = parseFloat(lStr);
        if ([h, s, l].some(Number.isNaN)) return match;
        const { r, g, b } = hslToRgb(h, s, l);
        const transformed = parseCssColor(transformColorToken(`rgb(${r}, ${g}, ${b})`, role));
        if (!transformed) return match;
        return `rgb(${transformed.r} ${transformed.g} ${transformed.b} / ${varAlpha})`;
      }
    );
    return out;
  }

  function transformCssValue(value, role = 'surface') {
    if (typeof value !== 'string' || !value.trim()) return value;
    const trimmed = transformColorWithVarAlpha(value.trim(), role);

    if (role === 'surface' && /gradient\(/i.test(trimmed)) {
      if (isChromaticGradient(trimmed)) {
        return trimmed;
      }
      if (isLightModeGradientNeutral(trimmed) || isPaleBackdropGradient(trimmed)) {
        // Preserve dark gradient depth (and subtle tint for pastel gradients) instead of leaving pale bright stops behind light text
        let idx = 0;
        const segments = splitProtectedSegments(trimmed);
        return segments
          .map((seg) => {
            if (seg.protected === 'url') return seg.text;
            if (seg.protected === 'var') return transformVarFallback(seg.text, role);
            return seg.text.replace(
              /(#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?|oklch)\([^()]+\))/gi,
              (match) => {
                const p = parseCssColor(match);
                if (!p) return match;
                const { C, h } = rgbToOklch(p.r, p.g, p.b);
                const outL = 0.195 + (idx++ % 3) * 0.025;
                const outC = C >= 0.025 ? clamp(C * 0.45, 0.014, 0.042) : SLATE_CHROMA;
                const outH = C >= 0.025 ? h : SLATE_HUE;
                const rgb = oklchToRgb(outL, outC, outH);
                return formatRgba(rgb.r, rgb.g, rgb.b, p.a);
              }
            );
          })
          .join('');
      }
    }

    const segments = splitProtectedSegments(trimmed);
    return segments
      .map((seg) => {
        if (seg.protected === 'url') return seg.text;
        if (seg.protected === 'var') return transformVarFallback(seg.text, role);
        return replaceColorTokensInChunk(seg.text, role);
      })
      .join('');
  }

  function transformShadowValue(value) {
    if (typeof value !== 'string' || !value.trim() || value.trim().toLowerCase() === 'none') {
      return value;
    }
    return transformCssValue(value, 'shadow');
  }

  function inferCustomPropRole(propName) {
    if (typeof propName !== 'string') return null;
    const name = propName.toLowerCase();
    // Strict semantic token matching (Material 3 / Fluent 2 / Codex / Bootstrap / Primer / shadcn):
    // Never blindly mutate raw brand/palette tokens (e.g. --color-brand, --color-blue-500).
    if (/(shadow|drop-shadow)/.test(name)) return 'shadow';

    // 1. Material 3 / W3C "on-*" tokens are ALWAYS foreground ink placed on top of a surface
    if (/(?:^|-)on-(?:surface|background|primary|secondary|tertiary|error|warning|info|success|container|canvas|card|dark|light)(?:$|-)/.test(name)) {
      return 'foreground';
    }

    const hasExplicitSurfaceWord = /(?:^|-)(?:bg|background|surface|canvas)(?:$|-)/.test(name);
    const hasExplicitBorderWord = /(?:^|-)(?:border|stroke|divider|ring|outline|sep|hairline)(?:$|-)/.test(name);

    // 2. Explicit foreground/text tokens (e.g. --card-foreground, --popover-foreground, --header-text-color)
    // take precedence over generic container words (card/popover/header/input), but NOT over --background-* or --border-*
    if (!hasExplicitSurfaceWord && !hasExplicitBorderWord) {
      if (/(?:^|-)(?:fg|foreground|fgcolor|text|ink|font|title|heading|label|muted|caption|placeholder|link|subtitle|copy|icon)(?:$|-)/.test(name)) {
        return 'foreground';
      }
      // Wikimedia Codex, Bootstrap 5, Fluent 2 semantic foreground tokens (e.g. --color-base, --color-subtle, --bs-body-color)
      if (/(?:^|-)color-(?:base|emphasized|emphasis|subtle|muted|disabled|progressive|destructive|visited|inverted|content|body|default|neutral-foreground)(?:$|-)/.test(name)) {
        return 'foreground';
      }
      if (/neutralforeground/.test(name)) {
        return 'foreground';
      }
      if (/(?:^|-)(?:body|heading|emphasis|secondary|tertiary)-color(?:$|-)/.test(name)) {
        return 'foreground';
      }
    }

    // 3. Surfaces (including --background-color-base, --background-color-neutral-subtle, --card-bg, etc.)
    if (hasExplicitSurfaceWord || /(bg|background|surface|canvas|container|card|panel|popover|modal|drawer|header|nav|sidebar|typeahead|input)/.test(name)) {
      return 'surface';
    }
    // 4. Borders (including --border-color-base, --border-color-subtle, etc.)
    if (hasExplicitBorderWord || /(border|stroke|divider|ring|outline|sep|hairline)/.test(name)) {
      return 'border';
    }
    // 5. Fallback foreground match
    if (/(fg|text|ink|font|title|heading|label|muted|caption|placeholder|link|subtitle|copy|icon)/.test(name)) {
      return 'foreground';
    }
    return null;
  }

  const api = {
    parseCssColor,
    srgbToLinear,
    linearToSrgb,
    rgbToOklch,
    oklchToRgb,
    formatRgba,
    relativeLuminance,
    contrastRatio,
    blendRgbaOverBg,
    ensureReadableForeground,
    isColorAlreadyDark,
    isChromaticGradient,
    isPaleBackdropGradient,
    estimateGradientEffectiveBg,
    isDarkNeutralInk,
    transformSurfaceColor,
    transformForegroundColor,
    transformBorderColor,
    transformShadowValue,
    transformCssValue,
    inferCustomPropRole
  };

  if (root && typeof root === 'object') {
    root.__edgierDarkColor = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);

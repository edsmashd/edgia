export const NEWTAB_SETTINGS_KEY = 'edgier_newtab_settings';
export const NEWTAB_IMAGE_DATA_KEY = 'edgier_newtab_bg_image_data';
export const NEWTAB_FAST_CACHE_KEY = 'edgier_newtab_fast_cache';

export const SEARCH_ENGINES = [
  { id: 'duckduckgo', label: 'DuckDuckGo', template: 'https://duckduckgo.com/?q=%s' },
  { id: 'google', label: 'Google', template: 'https://www.google.com/search?q=%s' },
  { id: 'brave', label: 'Brave Search', template: 'https://search.brave.com/search?q=%s' },
  { id: 'kagi', label: 'Kagi', template: 'https://kagi.com/search?q=%s' },
  { id: 'perplexity', label: 'Perplexity', template: 'https://www.perplexity.ai/search?q=%s' },
  { id: 'bing', label: 'Bing', template: 'https://www.bing.com/search?q=%s' },
  { id: 'startpage', label: 'Startpage', template: 'https://www.startpage.com/sp/search?query=%s' },
  { id: 'ecosia', label: 'Ecosia', template: 'https://www.ecosia.org/search?q=%s' },
  { id: 'custom', label: 'Custom URL', template: '' }
];

const SEARCH_ENGINE_MAP = new Map(SEARCH_ENGINES.map((e) => [e.id, e]));

export const COLOR_SWATCHES = [
  '#181818',
  '#15171b',
  '#0f172a',
  '#121c18',
  '#1c1721',
  '#1c1917',
  '#f4f4f5',
  '#f5f2eb'
];

export const TEXTURE_PRESETS = [
  { id: 'dots', label: 'Polka Dots' },
  { id: 'grid', label: 'Blueprint Grid' },
  { id: 'grain', label: 'Film Grain' },
  { id: 'mesh', label: 'Aurora Mesh' },
  { id: 'waves', label: 'Topographic Waves' },
  { id: 'diagonal', label: 'Diagonal Weave' },
  { id: 'linen', label: 'Fine Linen' }
];

const TEXTURE_IDS = new Set(TEXTURE_PRESETS.map((t) => t.id));
const BG_TYPES = new Set(['color', 'texture', 'image']);
const IMAGE_FITS = new Set(['cover', 'contain', 'tile']);

export const DEFAULT_NEWTAB_SETTINGS = Object.freeze({
  searchEngine: 'duckduckgo',
  customSearchUrl: '',
  bgType: 'color',
  bgColor: '#181818',
  bgTexture: 'dots',
  bgImageUrl: '',
  bgImageFit: 'cover',
  bgOverlayOpacity: 0.30,
  bgBlur: 0
});

function clamp(v, min, max) {
  return v < min ? min : (v > max ? max : v);
}

export function normalizeHexColor(raw, fallback = '#181818') {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return fallback;
}

export function isSafeHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n"']/.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isSafeImageSource(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n"']/.test(trimmed)) return false;
  if (isSafeHttpUrl(trimmed)) return true;
  return /^data:image\/(png|jpeg|jpg|webp|gif|avif|svg\+xml);base64,[a-z0-9+/=]+$/i.test(trimmed);
}

export function computeHexLuminance(hex) {
  const norm = normalizeHexColor(hex, '#181818');
  const r = parseInt(norm.slice(1, 3), 16) / 255;
  const g = parseInt(norm.slice(3, 5), 16) / 255;
  const b = parseInt(norm.slice(5, 7), 16) / 255;
  const toLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
}

export function isLightColor(hex) {
  return computeHexLuminance(hex) > 0.52;
}

export function normalizeNewTabSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const searchEngine = SEARCH_ENGINE_MAP.has(src.searchEngine)
    ? src.searchEngine
    : DEFAULT_NEWTAB_SETTINGS.searchEngine;
  const customSearchUrl = isSafeHttpUrl(src.customSearchUrl)
    ? String(src.customSearchUrl).trim()
    : '';
  const bgType = BG_TYPES.has(src.bgType) ? src.bgType : DEFAULT_NEWTAB_SETTINGS.bgType;
  const bgColor = normalizeHexColor(src.bgColor, DEFAULT_NEWTAB_SETTINGS.bgColor);
  const bgTexture = TEXTURE_IDS.has(src.bgTexture)
    ? src.bgTexture
    : DEFAULT_NEWTAB_SETTINGS.bgTexture;
  const bgImageUrl = isSafeImageSource(src.bgImageUrl)
    ? String(src.bgImageUrl).trim()
    : '';
  const bgImageFit = IMAGE_FITS.has(src.bgImageFit)
    ? src.bgImageFit
    : DEFAULT_NEWTAB_SETTINGS.bgImageFit;

  const rawOverlay = Number(src.bgOverlayOpacity);
  const bgOverlayOpacity = Number.isFinite(rawOverlay)
    ? clamp(Math.round(rawOverlay * 100) / 100, 0, 0.75)
    : DEFAULT_NEWTAB_SETTINGS.bgOverlayOpacity;

  const rawBlur = Number(src.bgBlur);
  const bgBlur = Number.isFinite(rawBlur)
    ? clamp(Math.round(rawBlur), 0, 20)
    : DEFAULT_NEWTAB_SETTINGS.bgBlur;

  return {
    searchEngine,
    customSearchUrl,
    bgType,
    bgColor,
    bgTexture,
    bgImageUrl,
    bgImageFit,
    bgOverlayOpacity,
    bgBlur
  };
}

export function getSearchPlaceholder(settings) {
  const norm = normalizeNewTabSettings(settings);
  if (norm.searchEngine === 'perplexity') {
    return 'Ask Perplexity or enter URL';
  }
  if (norm.searchEngine === 'custom') {
    if (norm.customSearchUrl && isSafeHttpUrl(norm.customSearchUrl)) {
      try {
        const host = new URL(norm.customSearchUrl).hostname.replace(/^www\./i, '');
        if (host) return `Search ${host} or enter URL`;
      } catch {
        // fallback below
      }
    }
    return 'Search DuckDuckGo or enter URL';
  }
  const meta = SEARCH_ENGINE_MAP.get(norm.searchEngine);
  return `Search ${meta ? meta.label : 'DuckDuckGo'} or enter URL`;
}

export function resolveSearchTarget(rawInput, settings) {
  const s = String(rawInput || '').trim();
  if (!s) return null;
  if (/^(https?|edge|chrome|file):\/\//i.test(s)) return s;
  if (/^localhost(:\d+)?(\/|$)/i.test(s)) return `http://${s}`;
  if (!/\s/.test(s) && /^[^\s]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(s)) return `https://${s}`;

  const norm = normalizeNewTabSettings(settings);
  const encoded = encodeURIComponent(s);
  if (norm.searchEngine === 'custom') {
    if (norm.customSearchUrl && isSafeHttpUrl(norm.customSearchUrl)) {
      if (norm.customSearchUrl.includes('%s')) {
        return norm.customSearchUrl.replaceAll('%s', encoded);
      }
      return norm.customSearchUrl + encoded;
    }
    return `https://duckduckgo.com/?q=${encoded}`;
  }

  const meta = SEARCH_ENGINE_MAP.get(norm.searchEngine) || SEARCH_ENGINE_MAP.get('duckduckgo');
  return meta.template.replace('%s', encoded);
}

function svgDataUrl(svgString) {
  return `url("data:image/svg+xml,${encodeURIComponent(svgString)}")`;
}

function buildTextureLayer(textureId, lightBase) {
  const stroke = lightBase ? 'rgba(15, 23, 42, 0.12)' : 'rgba(255, 255, 255, 0.085)';
  const subtleStroke = lightBase ? 'rgba(15, 23, 42, 0.07)' : 'rgba(255, 255, 255, 0.05)';
  const dotColor = lightBase ? 'rgba(15, 23, 42, 0.18)' : 'rgba(255, 255, 255, 0.12)';

  switch (textureId) {
    case 'grid':
      return {
        backgroundImage: `linear-gradient(${stroke} 1px, transparent 1px), linear-gradient(90deg, ${stroke} 1px, transparent 1px), linear-gradient(${subtleStroke} 1px, transparent 1px), linear-gradient(90deg, ${subtleStroke} 1px, transparent 1px)`,
        backgroundSize: '80px 80px, 80px 80px, 20px 20px, 20px 20px',
        backgroundRepeat: 'repeat',
        backgroundPosition: '0 0'
      };
    case 'grain': {
      const grainFill = lightBase ? '%230f172a' : '%23ffffff';
      const op = lightBase ? '0.07' : '0.06';
      const uri = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.82' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' fill='${grainFill}' opacity='${op}'/%3E%3C/svg%3E")`;
      return {
        backgroundImage: uri,
        backgroundSize: '160px 160px',
        backgroundRepeat: 'repeat',
        backgroundPosition: '0 0'
      };
    }
    case 'mesh': {
      const c1 = lightBase ? 'rgba(37, 99, 235, 0.16)' : 'rgba(76, 194, 255, 0.22)';
      const c2 = lightBase ? 'rgba(139, 92, 246, 0.14)' : 'rgba(139, 92, 246, 0.20)';
      const c3 = lightBase ? 'rgba(16, 185, 129, 0.12)' : 'rgba(16, 185, 129, 0.15)';
      return {
        backgroundImage: [
          `radial-gradient(circle at 18% 22%, ${c1} 0%, transparent 48%)`,
          `radial-gradient(circle at 82% 28%, ${c2} 0%, transparent 50%)`,
          `radial-gradient(circle at 52% 85%, ${c3} 0%, transparent 52%)`
        ].join(', '),
        backgroundSize: 'cover',
        backgroundRepeat: 'no-repeat',
        backgroundPosition: 'center'
      };
    }
    case 'waves': {
      const wCol = lightBase ? '#0f172a' : '#ffffff';
      const wOp = lightBase ? '0.09' : '0.075';
      const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='120' height='60' viewBox='0 0 120 60'><path d='M0 20 Q 30 5 60 20 T 120 20 M0 45 Q 30 30 60 45 T 120 45' fill='none' stroke='${wCol}' stroke-opacity='${wOp}' stroke-width='1.2'/></svg>`;
      return {
        backgroundImage: svgDataUrl(svg),
        backgroundSize: '120px 60px',
        backgroundRepeat: 'repeat',
        backgroundPosition: '0 0'
      };
    }
    case 'diagonal':
      return {
        backgroundImage: `repeating-linear-gradient(135deg, ${subtleStroke} 0px, ${subtleStroke} 1px, transparent 1px, transparent 14px), repeating-linear-gradient(45deg, ${subtleStroke} 0px, ${subtleStroke} 1px, transparent 1px, transparent 14px)`,
        backgroundSize: '20px 20px',
        backgroundRepeat: 'repeat',
        backgroundPosition: '0 0'
      };
    case 'linen':
      return {
        backgroundImage: `repeating-linear-gradient(0deg, ${subtleStroke} 0px, ${subtleStroke} 1px, transparent 1px, transparent 5px), repeating-linear-gradient(90deg, ${subtleStroke} 0px, ${subtleStroke} 1px, transparent 1px, transparent 5px)`,
        backgroundSize: '5px 5px',
        backgroundRepeat: 'repeat',
        backgroundPosition: '0 0'
      };
    case 'dots':
    default:
      return {
        backgroundImage: `radial-gradient(${dotColor} 1.25px, transparent 1.25px)`,
        backgroundSize: '22px 22px',
        backgroundRepeat: 'repeat',
        backgroundPosition: '0 0'
      };
  }
}

export function buildBackgroundStyles(settings, uploadedImageData = '') {
  const norm = normalizeNewTabSettings(settings);
  const bgColor = norm.bgColor;
  const lightBase = isLightColor(bgColor);

  if (norm.bgType === 'image') {
    const cleanUpload = isSafeImageSource(uploadedImageData) ? uploadedImageData.trim() : '';
    const cleanUrl = isSafeImageSource(norm.bgImageUrl) ? norm.bgImageUrl.trim() : '';
    const activeSrc = cleanUpload || cleanUrl;

    if (activeSrc) {
      let backgroundSize = 'cover';
      let backgroundRepeat = 'no-repeat';
      if (norm.bgImageFit === 'contain') {
        backgroundSize = 'contain';
      } else if (norm.bgImageFit === 'tile') {
        backgroundSize = 'auto';
        backgroundRepeat = 'repeat';
      }
      return {
        backgroundColor: bgColor,
        backgroundImage: `url("${activeSrc}")`,
        backgroundSize,
        backgroundRepeat,
        backgroundPosition: 'center',
        tone: 'dark',
        overlayOpacity: norm.bgOverlayOpacity,
        blurPx: norm.bgBlur,
        hasImage: true
      };
    }
  }

  if (norm.bgType === 'texture') {
    const tex = buildTextureLayer(norm.bgTexture, lightBase);
    return {
      backgroundColor: bgColor,
      backgroundImage: tex.backgroundImage,
      backgroundSize: tex.backgroundSize,
      backgroundRepeat: tex.backgroundRepeat,
      backgroundPosition: tex.backgroundPosition,
      tone: lightBase ? 'light' : 'dark',
      overlayOpacity: 0,
      blurPx: 0,
      hasImage: false
    };
  }

  return {
    backgroundColor: bgColor,
    backgroundImage: 'none',
    backgroundSize: 'auto',
    backgroundRepeat: 'no-repeat',
    backgroundPosition: 'center',
    tone: lightBase ? 'light' : 'dark',
    overlayOpacity: 0,
    blurPx: 0,
    hasImage: false
  };
}

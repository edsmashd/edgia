import {
  NEWTAB_SETTINGS_KEY,
  NEWTAB_IMAGE_DATA_KEY,
  NEWTAB_FAST_CACHE_KEY,
  SEARCH_ENGINES,
  COLOR_SWATCHES,
  TEXTURE_PRESETS,
  DEFAULT_NEWTAB_SETTINGS,
  normalizeNewTabSettings,
  normalizeHexColor,
  getSearchPlaceholder,
  resolveSearchTarget,
  buildBackgroundStyles,
  isSafeImageSource
} from '../shared/newtab-settings.js';
import { compressImageFileToDataUrl } from '../shared/newtab-image.js';

const f = document.getElementById('f');
const q = document.getElementById('q');
const bgLayer = document.getElementById('bg-layer');
const bgScrim = document.getElementById('bg-scrim');

const customizeBtn = document.getElementById('ntp-customize-btn');
const drawer = document.getElementById('ntp-drawer');
const drawerClose = document.getElementById('ntp-drawer-close');
const engineSelect = document.getElementById('ntp-engine');
const customWrap = document.getElementById('ntp-custom-wrap');
const customUrlInput = document.getElementById('ntp-custom-url');
const bgTypeGroup = document.getElementById('ntp-bg-type');
const colorPanel = document.getElementById('ntp-color-panel');
const colorPicker = document.getElementById('ntp-color-picker');
const colorHexInput = document.getElementById('ntp-color-hex');
const swatchesWrap = document.getElementById('ntp-swatches');
const texturePanel = document.getElementById('ntp-texture-panel');
const textureGrid = document.getElementById('ntp-texture-grid');
const imagePanel = document.getElementById('ntp-image-panel');
const imageFileInput = document.getElementById('ntp-image-file');
const imageUrlInput = document.getElementById('ntp-image-url');
const imageFitSelect = document.getElementById('ntp-image-fit');
const imageClearBtn = document.getElementById('ntp-image-clear');
const overlayInput = document.getElementById('ntp-overlay');
const overlayVal = document.getElementById('ntp-overlay-val');
const blurInput = document.getElementById('ntp-blur');
const blurVal = document.getElementById('ntp-blur-val');
const resetBtn = document.getElementById('ntp-reset');
const openOptionsBtn = document.getElementById('ntp-open-options');
const statusEl = document.getElementById('ntp-status');

let currentSettings = { ...DEFAULT_NEWTAB_SETTINGS };
let currentUploadedImage = '';

function setStatus(text, isErr = false) {
  if (!statusEl) return;
  statusEl.textContent = text || '';
  statusEl.style.color = isErr ? '#f87171' : '#4cc2ff';
}

function navigateTop(dest) {
  try {
    if (window.top && window.top !== window) {
      window.top.location.href = dest;
      return;
    }
  } catch (_) {
    try {
      window.open(dest, '_top');
      return;
    } catch (__) {}
  }
  location.href = dest;
}

function writeFastCache(settings) {
  try {
    localStorage.setItem(NEWTAB_FAST_CACHE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota issues in fast cache
  }
}

function readFastCache() {
  try {
    const raw = localStorage.getItem(NEWTAB_FAST_CACHE_KEY);
    if (!raw) return null;
    return normalizeNewTabSettings(JSON.parse(raw));
  } catch {
    return null;
  }
}

function applyPresentation(settings, uploadedImageData) {
  const styles = buildBackgroundStyles(settings, uploadedImageData);
  document.documentElement.dataset.ntpTone = styles.tone;

  if (bgLayer) {
    bgLayer.style.backgroundColor = styles.backgroundColor;
    bgLayer.style.backgroundImage = styles.backgroundImage;
    bgLayer.style.backgroundSize = styles.backgroundSize;
    bgLayer.style.backgroundRepeat = styles.backgroundRepeat;
    bgLayer.style.backgroundPosition = styles.backgroundPosition;
    if (styles.hasImage && styles.blurPx > 0) {
      bgLayer.style.filter = `blur(${styles.blurPx}px)`;
      bgLayer.style.transform = 'scale(1.06)';
    } else {
      bgLayer.style.filter = 'none';
      bgLayer.style.transform = 'none';
    }
  }

  if (bgScrim) {
    bgScrim.style.opacity = styles.hasImage ? String(styles.overlayOpacity) : '0';
  }

  if (q) {
    q.placeholder = getSearchPlaceholder(settings);
  }
}

function syncDrawerControls() {
  const s = currentSettings;
  engineSelect.value = s.searchEngine;
  customUrlInput.value = s.customSearchUrl;
  customWrap.hidden = s.searchEngine !== 'custom';

  for (const btn of bgTypeGroup.querySelectorAll('.seg-btn')) {
    btn.classList.toggle('active', btn.dataset.bgType === s.bgType);
  }

  colorPanel.hidden = s.bgType === 'image';
  texturePanel.hidden = s.bgType !== 'texture';
  imagePanel.hidden = s.bgType !== 'image';

  colorPicker.value = s.bgColor;
  colorHexInput.value = s.bgColor;

  for (const sw of swatchesWrap.querySelectorAll('.swatch-btn')) {
    sw.classList.toggle('active', sw.dataset.color === s.bgColor);
  }

  for (const card of textureGrid.querySelectorAll('.texture-card')) {
    card.classList.toggle('active', card.dataset.texture === s.bgTexture);
    const thumb = card.querySelector('.texture-thumb');
    if (thumb) {
      const preview = buildBackgroundStyles({ ...s, bgType: 'texture', bgTexture: card.dataset.texture });
      thumb.style.backgroundColor = preview.backgroundColor;
      thumb.style.backgroundImage = preview.backgroundImage;
      thumb.style.backgroundSize = preview.backgroundSize;
    }
  }

  imageUrlInput.value = s.bgImageUrl || '';
  imageFitSelect.value = s.bgImageFit;
  const overlayPct = Math.round(s.bgOverlayOpacity * 100);
  overlayInput.value = String(overlayPct);
  overlayVal.textContent = `${overlayPct}%`;
  blurInput.value = String(s.bgBlur);
  blurVal.textContent = `${s.bgBlur}px`;
}

async function persistSettings(nextSettings, nextUploadedImage = currentUploadedImage) {
  currentSettings = normalizeNewTabSettings(nextSettings);
  currentUploadedImage = isSafeImageSource(nextUploadedImage) ? nextUploadedImage : '';

  applyPresentation(currentSettings, currentUploadedImage);
  syncDrawerControls();
  writeFastCache(currentSettings);

  try {
    await chrome.storage.local.set({
      [NEWTAB_SETTINGS_KEY]: currentSettings,
      [NEWTAB_IMAGE_DATA_KEY]: currentUploadedImage
    });
  } catch (err) {
    setStatus(err?.message || 'Could not save to Chrome storage.', true);
  }
}

function buildStaticControls() {
  engineSelect.innerHTML = '';
  for (const eng of SEARCH_ENGINES) {
    const opt = document.createElement('option');
    opt.value = eng.id;
    opt.textContent = eng.label;
    engineSelect.appendChild(opt);
  }

  swatchesWrap.innerHTML = '';
  for (const hex of COLOR_SWATCHES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch-btn';
    btn.dataset.color = hex;
    btn.style.backgroundColor = hex;
    btn.title = hex;
    btn.setAttribute('aria-label', `Colour ${hex}`);
    btn.addEventListener('click', () => {
      persistSettings({ ...currentSettings, bgColor: hex });
    });
    swatchesWrap.appendChild(btn);
  }

  textureGrid.innerHTML = '';
  for (const tex of TEXTURE_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'texture-card';
    btn.dataset.texture = tex.id;

    const thumb = document.createElement('span');
    thumb.className = 'texture-thumb';
    const label = document.createElement('span');
    label.textContent = tex.label;

    btn.append(thumb, label);
    btn.addEventListener('click', () => {
      persistSettings({ ...currentSettings, bgType: 'texture', bgTexture: tex.id });
    });
    textureGrid.appendChild(btn);
  }
}

function openDrawer(open) {
  drawer.hidden = !open;
  customizeBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    syncDrawerControls();
    setStatus('');
  }
}

// --- Event wiring ---

f.addEventListener('submit', (e) => {
  e.preventDefault();
  const dest = resolveSearchTarget(q.value, currentSettings);
  if (dest) navigateTop(dest);
});

customizeBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  openDrawer(drawer.hidden);
});

drawerClose.addEventListener('click', () => openDrawer(false));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !drawer.hidden) {
    openDrawer(false);
    q.focus();
  }
});

document.addEventListener('click', (e) => {
  if (!drawer.hidden && !drawer.contains(e.target) && !customizeBtn.contains(e.target)) {
    openDrawer(false);
  }
});

engineSelect.addEventListener('change', () => {
  persistSettings({ ...currentSettings, searchEngine: engineSelect.value });
});

customUrlInput.addEventListener('change', () => {
  const val = customUrlInput.value.trim();
  const next = normalizeNewTabSettings({ ...currentSettings, customSearchUrl: val });
  if (val && !next.customSearchUrl) {
    setStatus('Enter a valid http:// or https:// search URL.', true);
    return;
  }
  setStatus('');
  persistSettings(next);
});

bgTypeGroup.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn || !btn.dataset.bgType) return;
  persistSettings({ ...currentSettings, bgType: btn.dataset.bgType });
});

colorPicker.addEventListener('input', () => {
  const hex = normalizeHexColor(colorPicker.value, currentSettings.bgColor);
  colorHexInput.value = hex;
  currentSettings = { ...currentSettings, bgColor: hex };
  applyPresentation(currentSettings, currentUploadedImage);
});

colorPicker.addEventListener('change', () => {
  persistSettings({ ...currentSettings, bgColor: colorPicker.value });
});

colorHexInput.addEventListener('change', () => {
  const parsed = normalizeHexColor(colorHexInput.value, '');
  if (!parsed) {
    colorHexInput.value = currentSettings.bgColor;
    setStatus('Use #rrggbb hex format.', true);
    return;
  }
  setStatus('');
  persistSettings({ ...currentSettings, bgColor: parsed });
});

imageFileInput.addEventListener('change', async () => {
  const file = imageFileInput.files?.[0];
  imageFileInput.value = '';
  if (!file) return;
  setStatus('Optimizing image...');
  try {
    const dataUrl = await compressImageFileToDataUrl(file);
    await persistSettings(
      { ...currentSettings, bgType: 'image', bgImageUrl: '' },
      dataUrl
    );
    setStatus('Wallpaper saved.');
  } catch (err) {
    setStatus(err?.message || 'Failed to process image.', true);
  }
});

imageUrlInput.addEventListener('change', () => {
  const raw = imageUrlInput.value.trim();
  if (raw && !isSafeImageSource(raw)) {
    setStatus('Enter a valid http:// or https:// image URL.', true);
    return;
  }
  setStatus('');
  persistSettings(
    { ...currentSettings, bgType: 'image', bgImageUrl: raw },
    raw ? '' : currentUploadedImage
  );
});

imageFitSelect.addEventListener('change', () => {
  persistSettings({ ...currentSettings, bgImageFit: imageFitSelect.value });
});

overlayInput.addEventListener('input', () => {
  const val = Number(overlayInput.value) / 100;
  overlayVal.textContent = `${overlayInput.value}%`;
  currentSettings = normalizeNewTabSettings({ ...currentSettings, bgOverlayOpacity: val });
  applyPresentation(currentSettings, currentUploadedImage);
});

overlayInput.addEventListener('change', () => {
  persistSettings({ ...currentSettings, bgOverlayOpacity: Number(overlayInput.value) / 100 });
});

blurInput.addEventListener('input', () => {
  const px = Number(blurInput.value);
  blurVal.textContent = `${px}px`;
  currentSettings = normalizeNewTabSettings({ ...currentSettings, bgBlur: px });
  applyPresentation(currentSettings, currentUploadedImage);
});

blurInput.addEventListener('change', () => {
  persistSettings({ ...currentSettings, bgBlur: Number(blurInput.value) });
});

imageClearBtn.addEventListener('click', () => {
  setStatus('Image cleared.');
  persistSettings({ ...currentSettings, bgType: 'color', bgImageUrl: '' }, '');
});

resetBtn.addEventListener('click', async () => {
  await persistSettings({ ...DEFAULT_NEWTAB_SETTINGS }, '');
  setStatus('Reset to default.');
});

openOptionsBtn.addEventListener('click', () => {
  if (chrome?.runtime?.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  }
});

// --- Boot & Sync ---

buildStaticControls();

const cached = readFastCache();
if (cached) {
  currentSettings = cached;
  applyPresentation(currentSettings, '');
}

async function loadFromStorage() {
  if (!chrome?.storage?.local?.get) return;
  const res = await chrome.storage.local.get([NEWTAB_SETTINGS_KEY, NEWTAB_IMAGE_DATA_KEY]);
  currentSettings = normalizeNewTabSettings(res[NEWTAB_SETTINGS_KEY]);
  currentUploadedImage = isSafeImageSource(res[NEWTAB_IMAGE_DATA_KEY]) ? res[NEWTAB_IMAGE_DATA_KEY] : '';
  applyPresentation(currentSettings, currentUploadedImage);
  writeFastCache(currentSettings);
  if (!drawer.hidden) syncDrawerControls();
}

chrome?.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[NEWTAB_SETTINGS_KEY] || changes[NEWTAB_IMAGE_DATA_KEY]) {
    loadFromStorage();
  }
});

loadFromStorage();

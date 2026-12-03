const MAX_EDGE_PX = 2560;
const MAX_DATA_URL_BYTES = 3.5 * 1024 * 1024;

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Unsupported or corrupted image file.'));
    };
    img.src = url;
  });
}

/**
 * Downscales large uploaded wallpapers onto a canvas and encodes cleanly
 * as WebP (or JPEG fallback) within Chrome local storage limits.
 */
export async function compressImageFileToDataUrl(file) {
  if (!file || typeof file.type !== 'string' || !file.type.startsWith('image/')) {
    throw new Error('Please choose a valid image file.');
  }

  let source = null;
  let width = 0;
  let height = 0;
  let cleanup = () => {};

  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      source = bmp;
      width = bmp.width;
      height = bmp.height;
      cleanup = () => bmp.close();
    } catch {
      source = null;
    }
  }

  if (!source) {
    const img = await loadImageElement(file);
    source = img;
    width = img.naturalWidth || img.width;
    height = img.naturalHeight || img.height;
  }

  try {
    if (!width || !height) {
      throw new Error('Could not read image dimensions.');
    }

    const scale = Math.min(1, MAX_EDGE_PX / Math.max(width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    ctx.drawImage(source, 0, 0, targetW, targetH);

    const qualities = [0.85, 0.72, 0.58];
    for (const q of qualities) {
      const webp = canvas.toDataURL('image/webp', q);
      if (webp.startsWith('data:image/webp;') && webp.length <= MAX_DATA_URL_BYTES) {
        return webp;
      }
      const jpeg = canvas.toDataURL('image/jpeg', q);
      if (jpeg.startsWith('data:image/jpeg;') && jpeg.length <= MAX_DATA_URL_BYTES) {
        return jpeg;
      }
    }

    throw new Error('Image remains too large (> 3.5 MB) after compression.');
  } finally {
    cleanup();
  }
}

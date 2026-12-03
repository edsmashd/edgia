(() => {
  'use strict';

  const HOST_ID = 'edgier-media-picker-host';
  const TOAST_HOST_ID = 'edgier-media-picker-toast-host';

  if (typeof window.__edgierMediaPickerCleanup === 'function') {
    window.__edgierMediaPickerCleanup();
    return;
  }

  function extractCssBgUrl(el) {
    try {
      const bg = getComputedStyle(el).backgroundImage;
      if (!bg || bg === 'none') return '';
      const m = /url\(\s*(['"]?)(.*?)\1\s*\)/i.exec(bg);
      if (!m || !m[2]) return '';
      return new URL(m[2], location.href).href;
    } catch {
      return '';
    }
  }

  function pickBestSrcset(srcsetRaw) {
    if (!srcsetRaw || typeof srcsetRaw !== 'string') return '';
    let bestUrl = '';
    let bestScore = -1;
    for (const part of srcsetRaw.split(',')) {
      const tokens = part.trim().split(/\s+/);
      if (!tokens[0]) continue;
      let score = 1;
      if (tokens[1]) {
        const val = parseFloat(tokens[1]);
        if (Number.isFinite(val)) {
          score = tokens[1].endsWith('x') ? val * 1000 : val;
        }
      }
      if (score >= bestScore) {
        bestScore = score;
        bestUrl = tokens[0];
      }
    }
    if (!bestUrl) return '';
    try {
      return new URL(bestUrl, location.href).href;
    } catch {
      return bestUrl;
    }
  }

  function bestImageUrl(imgEl) {
    const picture = imgEl.closest('picture');
    if (picture) {
      for (const srcEl of picture.querySelectorAll('source[srcset]')) {
        const candidate = pickBestSrcset(srcEl.getAttribute('srcset') || '');
        if (candidate) return candidate;
      }
    }
    const ownSrcset = pickBestSrcset(imgEl.getAttribute('srcset') || '');
    if (ownSrcset) return ownSrcset;
    return imgEl.currentSrc || imgEl.src || '';
  }

  function findMediaTarget(clientX, clientY) {
    const stack = document.elementsFromPoint(clientX, clientY);
    let fallbackImage = null;
    let fallbackCanvas = null;
    let fallbackBg = null;

    for (const el of stack) {
      if (!(el instanceof Element)) continue;
      if (el.id === HOST_ID || el.id === TOAST_HOST_ID) continue;

      const rect = el.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) continue;

      const tag = el.tagName.toLowerCase();
      if (tag === 'video') {
        return { kind: 'video', el, rect };
      }
      if (tag === 'img' && !fallbackImage) {
        fallbackImage = { kind: 'image', el, rect };
      } else if (tag === 'picture' && !fallbackImage) {
        const innerImg = el.querySelector('img');
        if (innerImg) {
          fallbackImage = { kind: 'image', el: innerImg, rect: innerImg.getBoundingClientRect() };
        }
      } else if (tag === 'canvas' && !fallbackCanvas) {
        fallbackCanvas = { kind: 'canvas', el, rect };
      } else if (!fallbackBg && rect.width >= 24 && rect.height >= 24) {
        const bgUrl = extractCssBgUrl(el);
        if (bgUrl) {
          fallbackBg = { kind: 'bg-image', el, rect, bgUrl };
        }
      }
    }

    return fallbackImage || fallbackCanvas || fallbackBg;
  }

  function showResultToast(title, detail, copyValue, isError) {
    let host = document.getElementById(TOAST_HOST_ID);
    if (host) host.remove();
    host = document.createElement('div');
    host.id = TOAST_HOST_ID;
    host.style.cssText =
      'position:fixed;bottom:16px;right:16px;z-index:2147483647;max-width:340px;';
    const shadow = host.attachShadow({ mode: 'closed' });

    const box = document.createElement('div');
    box.style.cssText =
      'background:#202020;color:#f3f3f3;' +
      `border:1px solid ${isError ? 'rgba(255,153,164,0.35)' : 'rgba(255,255,255,0.1)'};` +
      'border-radius:8px;padding:12px 13px;' +
      'font:12px/1.4 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;' +
      'box-shadow:0 12px 32px rgba(0,0,0,0.48);';

    const hdr = document.createElement('div');
    hdr.style.cssText = `font-weight:600;margin-bottom:3px;color:${isError ? '#ff99a4' : '#f3f3f3'};`;
    hdr.textContent = title;

    const msg = document.createElement('div');
    msg.style.cssText = 'color:#a6a6a6;word-break:break-all;font-size:11px;';
    msg.textContent = detail || '';

    box.append(hdr, msg);

    if (copyValue) {
      const row = document.createElement('div');
      row.style.cssText = 'margin-top:9px;display:flex;gap:6px;';
      const copyBtn = document.createElement('button');
      copyBtn.textContent = 'Copy path';
      copyBtn.style.cssText =
        'background:#4cc2ff;color:#0f1720;border:1px solid #4cc2ff;border-radius:5px;' +
        'padding:5px 10px;font:600 11.5px/1.1 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;cursor:pointer;';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(copyValue).then(() => {
          copyBtn.textContent = 'Copied';
        }).catch(() => {});
      });
      const closeBtn = document.createElement('button');
      closeBtn.textContent = 'Dismiss';
      closeBtn.style.cssText =
        'background:rgba(255,255,255,0.06);color:#f3f3f3;border:1px solid rgba(255,255,255,0.09);border-radius:5px;' +
        'padding:5px 10px;font:500 11.5px/1.1 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;cursor:pointer;';
      closeBtn.addEventListener('click', () => host.remove());
      row.append(copyBtn, closeBtn);
      box.appendChild(row);
    }

    shadow.appendChild(box);
    document.documentElement.appendChild(host);
    if (!copyValue) {
      setTimeout(() => host.remove(), 4200);
    }
  }

  function triggerDataUrlDownload(dataUrl, filename) {
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename || 'edgier-image.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function pollJobUntilSettled(jobId, fallbackName) {
    let attempts = 0;
    const timer = setInterval(async () => {
      attempts += 1;
      try {
        const res = await chrome.runtime.sendMessage({
          type: 'EDGIER_GET_MEDIA_JOB',
          jobId,
        });
        const job = res?.job;
        if (!job) {
          if (attempts >= 35) clearInterval(timer);
          return;
        }
        if (job.status === 'completed') {
          clearInterval(timer);
          showResultToast(
            'Downloaded for Scarlet',
            job.saved_path || job.filename || fallbackName,
            job.saved_path || '',
            false
          );
        } else if (job.status === 'failed') {
          clearInterval(timer);
          showResultToast(
            'Media download failed',
            job.error || 'Unknown error',
            '',
            true
          );
        } else if (attempts >= 60) {
          clearInterval(timer);
        }
      } catch {
        clearInterval(timer);
      }
    }, 450);
  }

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText =
    'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'closed' });

  const banner = document.createElement('div');
  banner.style.cssText =
    'position:fixed;top:14px;left:50%;transform:translateX(-50%);' +
    'background:#202020;color:#f3f3f3;border:1px solid rgba(255,255,255,0.12);' +
    'border-radius:8px;padding:7px 14px;font:500 12px/1.25 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;' +
    'box-shadow:0 8px 24px rgba(0,0,0,0.45);';
  banner.textContent = 'Edgia Media Picker: Click any video or image to download (Esc to cancel)';

  const box = document.createElement('div');
  box.style.cssText =
    'position:fixed;display:none;border:2px solid #4cc2ff;background:rgba(76,194,255,0.12);' +
    'border-radius:6px;box-sizing:border-box;pointer-events:none;';

  const tagLabel = document.createElement('div');
  tagLabel.style.cssText =
    'position:absolute;top:-22px;left:0;background:#4cc2ff;color:#0f1720;' +
    'border-radius:4px;padding:2px 7px;font:600 10.5px/1.2 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;white-space:nowrap;';
  box.appendChild(tagLabel);

  shadow.append(banner, box);
  document.documentElement.appendChild(host);

  let currentHit = null;

  function cleanup() {
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('contextmenu', onContextMenu, true);
    host.remove();
    delete window.__edgierMediaPickerCleanup;
  }

  window.__edgierMediaPickerCleanup = cleanup;

  function onMove(e) {
    const hit = findMediaTarget(e.clientX, e.clientY);
    currentHit = hit;
    if (!hit) {
      box.style.display = 'none';
      return;
    }
    const { rect, kind, el } = hit;
    box.style.display = 'block';
    box.style.left = `${Math.max(0, rect.left)}px`;
    box.style.top = `${Math.max(0, rect.top)}px`;
    box.style.width = `${Math.max(4, rect.width)}px`;
    box.style.height = `${Math.max(4, rect.height)}px`;
    const dims = `${Math.round(rect.width)}x${Math.round(rect.height)}`;
    const labelText =
      kind === 'video'
        ? `VIDEO ${el.videoWidth ? `${el.videoWidth}x${el.videoHeight}` : dims}`
        : `${kind.toUpperCase()} ${dims}`;
    tagLabel.textContent = labelText;
  }

  async function onClick(e) {
    e.preventDefault();
    e.stopPropagation();
    const hit = findMediaTarget(e.clientX, e.clientY) || currentHit;
    cleanup();
    if (!hit) {
      showResultToast('No media selected', 'Try clicking directly over a video or image.', '', true);
      return;
    }

    if (hit.kind === 'canvas') {
      try {
        const dataUrl = hit.el.toDataURL('image/png');
        triggerDataUrlDownload(dataUrl, 'edgia-canvas.png');
        showResultToast('Saved canvas image', 'Downloads/edgia-canvas.png', '', false);
      } catch {
        showResultToast(
          'Canvas export blocked',
          'Cross-origin canvas cannot be read cleanly.',
          '',
          true
        );
      }
      return;
    }

    if (hit.kind === 'video') {
      if (hit.el.mediaKeys != null) {
        showResultToast(
          'DRM-protected video',
          'Edgia refuses DRM-encrypted streams (Widevine/PlayReady).',
          '',
          true
        );
        return;
      }
      const src =
        hit.el.currentSrc ||
        hit.el.src ||
        hit.el.querySelector('source')?.src ||
        '';
      showResultToast('Queuing video download...', src || location.hostname, '', false);
      try {
        const resp = await chrome.runtime.sendMessage({
          type: 'EDGIER_PICKED_MEDIA',
          mediaType: 'video',
          src,
          isBlob: !src || src.startsWith('blob:') || src.startsWith('mediasource:'),
          pageUrl: location.href,
          referer: location.href,
          title: document.title || '',
        });
        if (!resp || !resp.ok) {
          showResultToast(
            'Could not download video',
            resp?.error || 'No non-DRM stream captured yet. Play the video briefly first.',
            '',
            true
          );
          return;
        }
        if (resp.job?.id) {
          showResultToast('Downloading via Shield...', resp.job.filename || '', '', false);
          pollJobUntilSettled(resp.job.id, resp.job.filename || '');
        }
      } catch (err) {
        showResultToast('Media picker error', String(err?.message || err), '', true);
      }
      return;
    }

    const imageUrl = hit.kind === 'bg-image' ? hit.bgUrl : bestImageUrl(hit.el);
    if (!imageUrl) {
      showResultToast('No image URL found', 'Element had no downloadable source.', '', true);
      return;
    }

    if (imageUrl.startsWith('data:image/')) {
      triggerDataUrlDownload(imageUrl, 'edgier-image.png');
      showResultToast('Saved inline image', 'Saved via browser Downloads.', '', false);
      return;
    }

    if (imageUrl.startsWith('blob:')) {
      try {
        const blobResp = await fetch(imageUrl);
        const blob = await blobResp.blob();
        const objUrl = URL.createObjectURL(blob);
        triggerDataUrlDownload(objUrl, 'edgier-image.png');
        setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
        showResultToast('Saved blob image', 'Saved via browser Downloads.', '', false);
      } catch {
        showResultToast('Blob image failed', 'Could not read local blob image.', '', true);
      }
      return;
    }

    showResultToast('Downloading image...', imageUrl, '', false);
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'EDGIER_PICKED_MEDIA',
        mediaType: 'image',
        src: imageUrl,
        pageUrl: location.href,
        referer: location.href,
        title: document.title || '',
      });
      if (!resp || !resp.ok) {
        showResultToast('Image download failed', resp?.error || 'Shield rejected URL.', '', true);
        return;
      }
      if (resp.job?.id) {
        pollJobUntilSettled(resp.job.id, resp.job.filename || '');
      }
    } catch (err) {
      showResultToast('Image picker error', String(err?.message || err), '', true);
    }
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cleanup();
    }
  }

  function onContextMenu(e) {
    e.preventDefault();
    cleanup();
  }

  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('contextmenu', onContextMenu, true);
})();

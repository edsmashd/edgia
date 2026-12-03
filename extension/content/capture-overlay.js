(() => {
  if (window.__edgierCaptureActive) return;
  window.__edgierCaptureActive = true;

  const host = document.createElement('div');
  host.id = 'edgier-capture-host';
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:auto;';
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(16, 16, 16, 0.34);
        cursor: crosshair;
        user-select: none;
        font: 12px/1.3 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
      }
      .hint {
        position: fixed;
        top: 14px;
        left: 50%;
        transform: translateX(-50%);
        background: #202020;
        color: #f3f3f3;
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 8px;
        padding: 7px 14px;
        font-weight: 500;
        pointer-events: none;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
      }
      .selection {
        position: fixed;
        display: none;
        border: 2px solid #4cc2ff;
        background: rgba(76, 194, 255, 0.12);
        box-shadow: 0 0 0 9999px rgba(16, 16, 16, 0.45);
        pointer-events: none;
      }
      .dims {
        position: fixed;
        display: none;
        background: #202020;
        color: #f3f3f3;
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 5px;
        padding: 3px 7px;
        font-weight: 600;
        pointer-events: none;
      }
    </style>
    <div class="backdrop"></div>
    <div class="hint">Edgia Capture: Drag to select area (Esc to cancel)</div>
    <div class="selection"></div>
    <div class="dims"></div>
  `;

  const backdrop = shadow.querySelector('.backdrop');
  const selEl = shadow.querySelector('.selection');
  const dimsEl = shadow.querySelector('.dims');

  let startX = 0;
  let startY = 0;
  let dragging = false;

  function cleanup() {
    window.__edgierCaptureActive = false;
    window.removeEventListener('keydown', onKeyDown, true);
    host.remove();
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cleanup();
    }
  }

  backdrop.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    backdrop.setPointerCapture(e.pointerId);
    selEl.style.display = 'block';
    dimsEl.style.display = 'block';
    updateBox(e.clientX, e.clientY);
  });

  function updateBox(curX, curY) {
    const x = Math.min(startX, curX);
    const y = Math.min(startY, curY);
    const w = Math.abs(curX - startX);
    const h = Math.abs(curY - startY);
    selEl.style.left = `${x}px`;
    selEl.style.top = `${y}px`;
    selEl.style.width = `${w}px`;
    selEl.style.height = `${h}px`;
    dimsEl.textContent = `${Math.round(w)} x ${Math.round(h)} px`;
    dimsEl.style.left = `${Math.min(window.innerWidth - 110, x + 6)}px`;
    dimsEl.style.top = `${Math.max(8, y - 26)}px`;
    return { x, y, width: w, height: h };
  }

  backdrop.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    updateBox(e.clientX, e.clientY);
  });

  backdrop.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    dragging = false;
    const rect = updateBox(e.clientX, e.clientY);
    cleanup();
    if (rect.width < 8 || rect.height < 8) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        chrome.runtime.sendMessage({
          type: 'EDGIER_AREA_SELECTED',
          rect: {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            dpr: window.devicePixelRatio || 1
          }
        }).catch(() => {});
      });
    });
  });

  window.addEventListener('keydown', onKeyDown, true);
  (document.documentElement || document.body).appendChild(host);
})();

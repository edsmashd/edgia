(function (rootScope) {
  'use strict';

  function isVolatileClass(cls) {
    if (!cls || typeof cls !== 'string') return true;
    const c = cls.trim();
    if (!c) return true;
    if (/^css-[a-z0-9_-]+$/i.test(c)) return true;
    if (/^sc-[a-z0-9_-]+$/i.test(c)) return true;
    if (/_[a-f0-9]{5,}/i.test(c)) return true;
    if (/^[a-z]{1,3}-[a-f0-9]{6,}$/i.test(c)) return true;
    if (/^jsx-\d+$/i.test(c)) return true;
    return false;
  }

  function isVolatileId(id) {
    if (!id || typeof id !== 'string') return true;
    const v = id.trim();
    if (!v) return true;
    if (/^(css-|sc-|:[a-z0-9]+:|ember\d+)/i.test(v)) return true;
    if (/_[a-f0-9]{5,}/i.test(v)) return true;
    if (/^[a-f0-9]{8}-[a-f0-9]{4}-/i.test(v)) return true;
    return false;
  }

  function escapeCssIdent(ident) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(ident);
    }
    return String(ident).replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, '\\$1');
  }

  function escapeAttrVal(val) {
    return String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function readNodeMeta(node) {
    if (!node || typeof node !== 'object') return null;
    const tag = String(node.tag || node.tagName || 'div').toLowerCase();
    const id = typeof node.id === 'string' ? node.id.trim() : '';

    let classes = [];
    if (Array.isArray(node.classes)) {
      classes = node.classes.map(String);
    } else if (node.classList && typeof node.classList[Symbol.iterator] === 'function') {
      classes = Array.from(node.classList);
    } else if (typeof node.className === 'string') {
      classes = node.className.split(/\s+/).filter(Boolean);
    }

    const attrs = {};
    if (node.attrs && typeof node.attrs === 'object') {
      for (const [k, v] of Object.entries(node.attrs)) {
        attrs[k] = v;
      }
    } else if (node.attributes && typeof node.attributes.length === 'number') {
      for (let i = 0; i < node.attributes.length; i += 1) {
        const a = node.attributes[i];
        if (a && a.name) attrs[a.name] = a.value ?? '';
      }
    }

    const parent = node.parent || node.parentElement || null;
    return { tag, id, classes, attrs, parent };
  }

  function isDurableDataAttr(name, value) {
    if (!name) return false;
    const lower = name.toLowerCase();
    const allowed = lower.startsWith('data-') || lower === 'role' || lower === 'aria-label';
    if (!allowed) return false;
    if (lower === 'data-reactid' || lower === 'data-v-') return false;
    if (/^data-v-[a-f0-9]+$/i.test(lower)) return false;
    if (typeof value === 'string' && value.length > 80) return false;
    return true;
  }

  function compileSingleSegment(node) {
    const meta = readNodeMeta(node);
    if (!meta) return '';

    if (meta.id && !isVolatileId(meta.id)) {
      return `#${escapeCssIdent(meta.id)}`;
    }

    const stableClasses = meta.classes.filter((c) => !isVolatileClass(c)).slice(0, 3);
    const stableAttrs = [];
    for (const [k, v] of Object.entries(meta.attrs)) {
      if (!isDurableDataAttr(k, v)) continue;
      if (v === '' || v === null || v === undefined) {
        stableAttrs.push(`[${k}]`);
      } else {
        stableAttrs.push(`[${k}="${escapeAttrVal(v)}"]`);
      }
      if (stableAttrs.length >= 2) break;
    }

    let seg = meta.tag;
    if (stableClasses.length > 0) {
      seg += stableClasses.map((c) => `.${escapeCssIdent(c)}`).join('');
    }
    if (stableClasses.length === 0 && stableAttrs.length > 0) {
      seg += stableAttrs.join('');
    } else if (stableAttrs.length > 0 && stableAttrs[0].startsWith('[data-')) {
      seg += stableAttrs[0];
    }
    return seg;
  }

  /**
   * Pure CSS selector compiler stripping volatile CSS-in-JS hashes (css-*, sc-*, _hex).
   * Works on both DOM Elements and plain descriptor objects in Node unit tests.
   */
  function compileSelector(node) {
    const meta = readNodeMeta(node);
    if (!meta) return '';

    const selfSeg = compileSingleSegment(meta);
    if (selfSeg.startsWith('#')) {
      return selfSeg;
    }

    const parts = [selfSeg];
    let cur = meta.parent;
    let depth = 0;
    const needsContext = !selfSeg.includes('.') && !selfSeg.includes('[');

    while (cur && depth < (needsContext ? 3 : 1)) {
      const pMeta = readNodeMeta(cur);
      if (!pMeta || pMeta.tag === 'html' || pMeta.tag === 'body') break;
      const pSeg = compileSingleSegment(pMeta);
      if (pSeg && (pSeg.startsWith('#') || pSeg.includes('.') || pSeg.includes('['))) {
        parts.unshift(pSeg);
        if (pSeg.startsWith('#')) break;
      }
      cur = pMeta.parent;
      depth += 1;
    }

    return parts.join(' > ');
  }

  function buildHeuristicZapRule(node, domain) {
    return {
      domain: String(domain || '').toLowerCase(),
      selector: compileSelector(node),
      rule_type: 'css',
      source: 'heuristic',
      enabled: true
    };
  }

  // Export for Node unit tests
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      compileSelector,
      isVolatileClass,
      isVolatileId,
      buildHeuristicZapRule
    };
  }

  // Browser interactive Zap Picker
  if (typeof document === 'undefined' || typeof chrome === 'undefined' || !chrome.runtime?.onMessage) {
    return;
  }

  let pickerActive = false;
  let hostEl = null;
  let boxEl = null;
  let statusEl = null;
  let hoveredEl = null;

  function applyImmediatePreview(selector) {
    if (!selector) return;
    let styleEl = document.getElementById('edgier-cosmetic-zap');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'edgier-cosmetic-zap';
      styleEl.setAttribute('data-edgier', '1');
      (document.documentElement || document.head).appendChild(styleEl);
    }
    styleEl.textContent += `\n${selector} { display: none !important; visibility: hidden !important; }\n`;
  }

  function stopPicker() {
    pickerActive = false;
    hoveredEl = null;
    window.removeEventListener('mousemove', onMouseMove, true);
    window.removeEventListener('click', onElementClick, true);
    window.removeEventListener('keydown', onKeyDown, true);
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
      boxEl = null;
      statusEl = null;
    }
  }

  function onMouseMove(e) {
    if (!pickerActive || !boxEl) return;
    const stack = document.elementsFromPoint(e.clientX, e.clientY);
    const target = stack.find((el) => el !== hostEl && !hostEl?.contains(el) && el !== document.documentElement && el !== document.body);
    if (!target) {
      boxEl.style.display = 'none';
      hoveredEl = null;
      return;
    }
    hoveredEl = target;
    const rect = target.getBoundingClientRect();
    boxEl.style.display = 'block';
    boxEl.style.left = `${rect.left}px`;
    boxEl.style.top = `${rect.top}px`;
    boxEl.style.width = `${rect.width}px`;
    boxEl.style.height = `${rect.height}px`;
    if (statusEl) {
      statusEl.textContent = `Zap: ${compileSelector(target)} (Click to hide, Esc to cancel)`;
    }
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      stopPicker();
    }
  }

  function onElementClick(e) {
    if (!pickerActive) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const target = hoveredEl || e.target;
    if (!target || target === hostEl) {
      stopPicker();
      return;
    }

    const heuristicSelector = compileSelector(target);
    const snippet = String(target.outerHTML || '').slice(0, 1200);
    const domain = window.location.hostname;

    if (heuristicSelector) {
      applyImmediatePreview(heuristicSelector);
    }

    stopPicker();

    chrome.runtime.sendMessage({
      type: 'EDGIER_ZAP_ANALYZE_AND_SAVE',
      payload: {
        domain,
        heuristicSelector,
        snippet
      }
    }, (res) => {
      if (res?.rule?.selector && res.rule.selector !== heuristicSelector) {
        try {
          if (document.querySelector(res.rule.selector)) {
            applyImmediatePreview(res.rule.selector);
          }
        } catch {
          // Keep valid heuristic preview
        }
      }
    });
  }

  function startPicker() {
    if (pickerActive) return;
    pickerActive = true;

    hostEl = document.createElement('div');
    hostEl.setAttribute('data-edgier-zap-overlay', '1');
    hostEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
    const shadow = hostEl.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      .hl {
        position: fixed;
        display: none;
        pointer-events: none;
        border: 2px solid #4cc2ff;
        background: rgba(76, 194, 255, 0.14);
        box-shadow: 0 0 0 1px rgba(32, 32, 32, 0.75);
        border-radius: 5px;
        box-sizing: border-box;
      }
      .hud {
        position: fixed;
        top: 14px;
        left: 50%;
        transform: translateX(-50%);
        background: #202020;
        color: #f3f3f3;
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 8px;
        padding: 7px 14px;
        font: 500 12px/1.3 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
        pointer-events: none;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
        max-width: 90vw;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
    `;

    boxEl = document.createElement('div');
    boxEl.className = 'hl';
    statusEl = document.createElement('div');
    statusEl.className = 'hud';
    statusEl.textContent = 'Edgia Zap: Click an element to hide (Esc to cancel)';

    shadow.append(style, boxEl, statusEl);
    document.documentElement.appendChild(hostEl);

    window.addEventListener('mousemove', onMouseMove, true);
    window.addEventListener('click', onElementClick, true);
    window.addEventListener('keydown', onKeyDown, true);
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'EDGIER_START_ZAP') {
      startPicker();
    } else if (msg?.type === 'EDGIER_STOP_ZAP') {
      stopPicker();
    }
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);

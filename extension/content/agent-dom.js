(function initEdgierAgentDom(root) {
  'use strict';

  const CONSEQUENTIAL_RE = /\b(delete|remove|destroy|revoke|purchase|buy|pay|checkout|place\s+order|submit\s+order|transfer|send\s+money|publish|unsubscribe|cancel\s+subscription|close\s+account|terminate)\b/i;
  const SENSITIVE_FIELD_RE = /(password|passcode|pin|secret|cvv|cvc|ssn|credit.?card)/i;

  function normalizeWhitespace(str) {
    return String(str || '').replace(/\s+/g, ' ').trim();
  }

  function isConsequentialLabel(text) {
    if (!text) return false;
    return CONSEQUENTIAL_RE.test(String(text));
  }

  function sanitizeElementValue(role, type, value, nameOrHint = '') {
    const t = String(type || '').toLowerCase();
    const n = String(nameOrHint || '').toLowerCase();
    if (role === 'password' || t === 'password' || SENSITIVE_FIELD_RE.test(n)) {
      return value ? '[REDACTED]' : '';
    }
    const clean = String(value ?? '');
    return clean.length > 160 ? `${clean.slice(0, 157)}...` : clean;
  }

  function inferSemanticRole({ tagName, type, role, href, isContentEditable }) {
    const explicit = String(role || '').trim().toLowerCase();
    if (explicit) return explicit;
    const tag = String(tagName || '').toLowerCase();
    const inputType = String(type || '').toLowerCase();

    if (tag === 'a' && href) return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      if (inputType === 'password') return 'password';
      if (inputType === 'search') return 'searchbox';
      if (inputType === 'checkbox') return 'checkbox';
      if (inputType === 'radio') return 'radio';
      if (inputType === 'submit' || inputType === 'reset' || inputType === 'button') return 'button';
      if (inputType === 'range') return 'slider';
      return 'textbox';
    }
    if (isContentEditable) return 'textbox';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    return 'generic';
  }

  function buildElementLabel(el) {
    if (!el) return '';
    const aria = el.getAttribute?.('aria-label');
    if (aria && aria.trim()) return normalizeWhitespace(aria);

    const labelledBy = el.getAttribute?.('aria-labelledby');
    if (labelledBy && typeof document !== 'undefined') {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || '')
        .map(normalizeWhitespace)
        .filter(Boolean);
      if (parts.length) return parts.join(' ');
    }

    if (el.id && typeof document !== 'undefined') {
      try {
        const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(el.id) : el.id;
        const lbl = document.querySelector(`label[for="${escaped}"]`);
        if (lbl?.textContent) return normalizeWhitespace(lbl.textContent);
      } catch {
        // ignore invalid id selector
      }
    }

    const parentLabel = el.closest?.('label');
    if (parentLabel?.textContent) {
      const cloneText = normalizeWhitespace(parentLabel.textContent);
      if (cloneText && cloneText.length <= 120) return cloneText;
    }

    const placeholder = el.getAttribute?.('placeholder');
    if (placeholder && placeholder.trim()) return normalizeWhitespace(placeholder);

    const title = el.getAttribute?.('title');
    if (title && title.trim()) return normalizeWhitespace(title);

    const alt = el.getAttribute?.('alt');
    if (alt && alt.trim()) return normalizeWhitespace(alt);

    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input' && ['submit', 'button', 'reset'].includes(String(el.type || '').toLowerCase())) {
      if (el.value) return normalizeWhitespace(el.value);
    }

    const text = normalizeWhitespace(el.innerText || el.textContent || '');
    if (text) return text.length > 100 ? `${text.slice(0, 97)}...` : text;

    const nameAttr = el.getAttribute?.('name');
    if (nameAttr) return normalizeWhitespace(nameAttr);
    return '';
  }

  function buildFormManifestFromDescriptors(formsList) {
    return (Array.isArray(formsList) ? formsList : []).map((form, idx) => ({
      id: form.id || `form_${idx + 1}`,
      action: form.action || '',
      method: String(form.method || 'GET').toUpperCase(),
      fields: Array.isArray(form.fields) ? form.fields : [],
      submitRef: form.submitRef || null
    }));
  }

  const exportsObj = {
    normalizeWhitespace,
    isConsequentialLabel,
    sanitizeElementValue,
    inferSemanticRole,
    buildFormManifestFromDescriptors
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  }

  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }

  const OVERLAY_HOST_ID = 'edgier-agent-overlay-host';
  const refToElement = new Map();
  const elementToRef = new WeakMap();
  const refMeta = new Map();

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.id === OVERLAY_HOST_ID || el.closest?.(`#${OVERLAY_HOST_ID}`)) return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    if (el.hasAttribute?.('disabled') || el.getAttribute?.('aria-disabled') === 'true') return false;
    const cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 2 && rect.height >= 2;
  }

  function isInteractiveCandidate(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' && String(el.type || '').toLowerCase() === 'hidden') return false;
    if (tag === 'a' && el.hasAttribute('href')) return true;
    if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'input' || tag === 'summary') {
      return true;
    }
    if (el.isContentEditable) return true;
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'combobox', 'option', 'searchbox', 'textbox'].includes(role)) {
      return true;
    }
    if (el.hasAttribute('onclick')) return true;
    const tabIdx = el.getAttribute('tabindex');
    if (tabIdx !== null && tabIdx !== '-1') return true;
    return false;
  }

  function collectRootsAndElements() {
    const ordered = [];
    const seen = new Set();

    function walk(node) {
      if (!node) return;
      const children = node.children || [];
      for (let i = 0; i < children.length; i++) {
        const el = children[i];
        if (!el || el.id === OVERLAY_HOST_ID) continue;
        if (isInteractiveCandidate(el) && !seen.has(el) && isElementVisible(el)) {
          seen.add(el);
          ordered.push(el);
        }
        if (el.shadowRoot) walk(el.shadowRoot);
        walk(el);
      }
    }

    if (document.body) walk(document.body);
    return ordered;
  }

  function buildCompactSelector(el) {
    if (!el || !el.tagName) return '';
    const tag = el.tagName.toLowerCase();
    if (el.id) return `#${el.id}`;
    const testId = el.getAttribute('data-testid');
    if (testId) return `${tag}[data-testid="${testId}"]`;
    const name = el.getAttribute('name');
    if (name) return `${tag}[name="${name}"]`;
    return tag;
  }

  function clearMarkers() {
    const existing = document.getElementById(OVERLAY_HOST_ID);
    if (existing) existing.remove();
  }

  function renderMarkers(items) {
    clearMarkers();
    if (!items.length || !document.documentElement) return;
    const host = document.createElement('div');
    host.id = OVERLAY_HOST_ID;
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
    for (const item of items.slice(0, 120)) {
      const b = item.bbox;
      if (!b || b.y < -20 || b.y > window.innerHeight + 20 || b.x < -20 || b.x > window.innerWidth + 20) continue;
      const badge = document.createElement('div');
      badge.textContent = item.ref;
      badge.style.cssText = [
        `position:fixed`,
        `left:${Math.max(2, Math.round(b.x))}px`,
        `top:${Math.max(2, Math.round(b.y - 10))}px`,
        `padding:1px 5px`,
        `border-radius:4px`,
        `font:700 10px/1.25 ui-monospace,Consolas,monospace`,
        `color:#0f172a`,
        `background:${item.consequential ? '#fbbf24' : '#4cc2ff'}`,
        `box-shadow:0 1px 4px rgba(0,0,0,0.45)`
      ].join(';');
      host.appendChild(badge);
    }
    document.documentElement.appendChild(host);
  }

  function extractMarkdownOutline(maxChars = 12000) {
    if (!document.body) return '';
    const lines = [];
    let len = 0;

    function pushLine(text) {
      if (!text || len >= maxChars) return;
      const line = `${text}\n`;
      lines.push(line);
      len += line.length;
    }

    function walkMd(node) {
      if (!node || len >= maxChars) return;
      if (node.nodeType !== 1) return;
      const el = node;
      if (el.id === OVERLAY_HOST_ID) return;
      const tag = el.tagName.toLowerCase();
      if (['script', 'style', 'noscript', 'template', 'svg'].includes(tag)) return;
      const cs = window.getComputedStyle(el);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return;

      const ref = elementToRef.get(el);
      const info = ref ? refMeta.get(ref) : null;

      if (/^h[1-6]$/.test(tag)) {
        const lvl = '#'.repeat(Number(tag[1]));
        const txt = normalizeWhitespace(el.innerText || el.textContent);
        if (txt) pushLine(`\n${lvl} ${txt}`);
        return;
      }

      if (info) {
        const lbl = info.label || info.value || '(unlabeled)';
        const extra = info.role === 'textbox' || info.role === 'searchbox' || info.role === 'password'
          ? (info.value ? ` value="${info.value}"` : '')
          : (info.role === 'checkbox' || info.role === 'radio' || info.role === 'switch'
            ? ` checked=${Boolean(info.checked)}`
            : '');
        const flag = info.consequential ? ' !consequential' : '';
        pushLine(`- [${info.ref}: ${info.role} "${lbl}"${extra}${flag}]`);
        return;
      }

      if (['p', 'li', 'blockquote', 'dt', 'dd', 'figcaption', 'caption'].includes(tag)) {
        // Check if paragraph contains interactive refs cleanly
        const hasInteractive = Boolean(el.querySelector('a[href], button, input, select, textarea'));
        if (!hasInteractive) {
          const txt = normalizeWhitespace(el.innerText || el.textContent);
          if (txt && txt.length >= 2) {
            pushLine(tag === 'li' ? `* ${txt}` : txt);
            return;
          }
        }
      }

      if (tag === 'pre' || tag === 'code') {
        const txt = (el.textContent || '').trim();
        if (txt && txt.length > 10 && tag === 'pre') {
          pushLine('```\n' + txt.slice(0, 600) + '\n```');
          return;
        }
      }

      if (tag === 'img') {
        const alt = normalizeWhitespace(el.getAttribute('alt'));
        if (alt) pushLine(`[image: "${alt}"]`);
        return;
      }

      const kids = el.children || [];
      for (let i = 0; i < kids.length; i++) {
        walkMd(kids[i]);
      }
      if (el.shadowRoot) {
        for (let i = 0; i < el.shadowRoot.children.length; i++) {
          walkMd(el.shadowRoot.children[i]);
        }
      }
    }

    walkMd(document.body);
    return lines.join('').trim().slice(0, maxChars);
  }

  function extractManifest(indexedElements) {
    const rawForms = [];
    const formEls = document.querySelectorAll('form');
    formEls.forEach((form, idx) => {
      const fields = [];
      let submitRef = null;
      const controls = form.querySelectorAll('input, select, textarea, button');
      controls.forEach((ctrl) => {
        const ref = elementToRef.get(ctrl);
        if (!ref) return;
        const meta = refMeta.get(ref);
        if (!meta) return;
        if (meta.role === 'button' && (!ctrl.type || ctrl.type === 'submit')) {
          if (!submitRef) submitRef = ref;
          return;
        }
        fields.push({
          ref,
          name: ctrl.getAttribute('name') || '',
          label: meta.label,
          role: meta.role,
          required: Boolean(ctrl.required || ctrl.getAttribute('aria-required') === 'true')
        });
      });
      if (fields.length || submitRef) {
        rawForms.push({
          id: form.id || form.getAttribute('name') || `form_${idx + 1}`,
          action: form.getAttribute('action') || '',
          method: form.getAttribute('method') || 'GET',
          fields,
          submitRef
        });
      }
    });

    const searchCandidate = indexedElements.find(
      (x) => x.role === 'searchbox' || /search/i.test(x.label)
    );
    const primaryCta = indexedElements.find(
      (x) => x.role === 'button' && !/close|dismiss|cancel|menu/i.test(x.label)
    );

    const landmarks = [];
    document.querySelectorAll('main, nav, header, footer, [role="main"], [role="navigation"], [role="search"]').forEach((el) => {
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || tag;
      const label = normalizeWhitespace(el.getAttribute('aria-label') || '');
      landmarks.push(label ? `${role}:${label}` : role);
    });

    const jsonLdTypes = [];
    document.querySelectorAll('script[type="application/ld+json"]').forEach((sc) => {
      try {
        const parsed = JSON.parse(sc.textContent || '{}');
        if (parsed && parsed['@type']) {
          jsonLdTypes.push(String(parsed['@type']));
        }
      } catch {
        // ignore invalid json-ld
      }
    });

    return {
      forms: buildFormManifestFromDescriptors(rawForms),
      searchBarRef: searchCandidate ? searchCandidate.ref : null,
      primaryCtaRef: primaryCta ? primaryCta.ref : null,
      landmarks: [...new Set(landmarks)].slice(0, 12),
      jsonLdTypes: [...new Set(jsonLdTypes)],
      hasWebMcp: typeof navigator !== 'undefined' && Boolean(navigator.modelContext)
    };
  }

  function captureAgentSnapshot(options = {}) {
    const maxElements = Math.max(10, Math.min(500, Number(options.maxElements) || 250));
    const maxMarkdownChars = Math.max(1000, Math.min(40000, Number(options.maxMarkdownChars) || 12000));
    const showMarkers = Boolean(options.showMarkers);

    refToElement.clear();
    refMeta.clear();

    const interactiveEls = collectRootsAndElements().slice(0, maxElements);
    const elements = [];

    interactiveEls.forEach((el, idx) => {
      const ref = `e${idx + 1}`;
      const tag = el.tagName.toLowerCase();
      const type = el.getAttribute('type') || '';
      const role = inferSemanticRole({
        tagName: tag,
        type,
        role: el.getAttribute('role') || '',
        href: el.getAttribute('href') || '',
        isContentEditable: Boolean(el.isContentEditable)
      });
      const label = buildElementLabel(el);
      const rawValue = (tag === 'input' || tag === 'textarea' || tag === 'select')
        ? el.value
        : (el.isContentEditable ? el.textContent : '');
      const value = sanitizeElementValue(
        role,
        type,
        rawValue,
        `${el.getAttribute('name') || ''} ${el.getAttribute('autocomplete') || ''} ${label}`
      );
      const rect = el.getBoundingClientRect();
      const item = {
        ref,
        role,
        label,
        type: type || undefined,
        value: value || undefined,
        checked: (role === 'checkbox' || role === 'radio' || role === 'switch')
          ? Boolean(el.checked || el.getAttribute('aria-checked') === 'true')
          : undefined,
        href: tag === 'a' ? (el.href || el.getAttribute('href') || undefined) : undefined,
        selector: buildCompactSelector(el),
        bbox: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          w: Math.round(rect.width),
          h: Math.round(rect.height)
        },
        consequential: isConsequentialLabel(label)
      };

      refToElement.set(ref, el);
      elementToRef.set(el, ref);
      refMeta.set(ref, item);
      elements.push(item);
    });

    const markdown = extractMarkdownOutline(maxMarkdownChars);
    const manifest = extractManifest(elements);

    if (showMarkers) {
      renderMarkers(elements);
    } else if (options.keepMarkers !== true) {
      clearMarkers();
    }

    return {
      ok: true,
      url: location.href,
      title: document.title || '',
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY)
      },
      elementCount: elements.length,
      elements,
      manifest,
      markdown
    };
  }

  function setNativeInputValue(el, nextValue) {
    const tag = el.tagName.toLowerCase();
    const proto = tag === 'textarea'
      ? HTMLTextAreaElement.prototype
      : (tag === 'select' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, nextValue);
    } else {
      el.value = nextValue;
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  function performAgentAction(payload = {}) {
    const action = String(payload.action || '').toLowerCase();
    if (action === 'clear_markers') {
      clearMarkers();
      return { ok: true, action };
    }

    const beforeUrl = location.href;
    const beforeTitle = document.title || '';

    if (action === 'scroll') {
      const refEl = payload.ref ? refToElement.get(payload.ref) : null;
      if (refEl && refEl.isConnected) {
        refEl.scrollIntoView({ behavior: 'instant', block: 'center' });
      } else {
        const dir = String(payload.direction || 'down').toLowerCase();
        const delta = Math.max(200, Math.round(window.innerHeight * 0.75));
        if (dir === 'up') window.scrollBy(0, -delta);
        else if (dir === 'top') window.scrollTo(0, 0);
        else if (dir === 'bottom') window.scrollTo(0, document.body?.scrollHeight || 0);
        else window.scrollBy(0, delta);
      }
      return { ok: true, action, url: location.href, scrollY: Math.round(window.scrollY) };
    }

    if (action === 'press') {
      const target = (payload.ref && refToElement.get(payload.ref)) || document.activeElement || document.body;
      const key = String(payload.key || 'Enter');
      const init = { key, code: key, bubbles: true, cancelable: true, composed: true };
      target.dispatchEvent(new KeyboardEvent('keydown', init));
      target.dispatchEvent(new KeyboardEvent('keypress', init));
      target.dispatchEvent(new KeyboardEvent('keyup', init));
      if (key === 'Enter' && target.form) {
        if (typeof target.form.requestSubmit === 'function') target.form.requestSubmit();
        else target.form.submit();
      }
      return { ok: true, action, key, beforeUrl, afterUrl: location.href };
    }

    const ref = String(payload.ref || '').trim();
    const el = refToElement.get(ref);
    const meta = refMeta.get(ref);
    if (!el || !el.isConnected) {
      return {
        ok: false,
        error: `Element ref "${ref}" is missing or stale; run snapshot again.`
      };
    }

    if (meta?.consequential && action === 'click' && payload.confirm_consequential !== true) {
      return {
        ok: false,
        blocked_consequential: true,
        ref,
        label: meta.label,
        error: `Consequential action ("${meta.label}") requires confirm_consequential: true`
      };
    }

    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });

    if (action === 'click') {
      clearMarkers();
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      const opts = { bubbles: true, cancelable: true, composed: true, view: window };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.click();
      return {
        ok: true,
        action,
        ref,
        label: meta?.label || '',
        beforeUrl,
        afterUrl: location.href,
        changedTitle: document.title !== beforeTitle
      };
    }

    if (action === 'type') {
      if (meta?.role === 'password' && payload.allow_sensitive !== true) {
        return {
          ok: false,
          blocked_sensitive: true,
          ref,
          error: 'Typing into password field requires allow_sensitive: true'
        };
      }
      const text = String(payload.text ?? '');
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      if (el.isContentEditable) {
        el.textContent = payload.clear === false ? `${el.textContent}${text}` : text;
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      } else {
        const next = payload.clear === false ? `${el.value || ''}${text}` : text;
        setNativeInputValue(el, next);
      }
      if (payload.submit) {
        const init = { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, composed: true };
        el.dispatchEvent(new KeyboardEvent('keydown', init));
        el.dispatchEvent(new KeyboardEvent('keyup', init));
        if (el.form) {
          if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
          else el.form.submit();
        }
      }
      return {
        ok: true,
        action,
        ref,
        beforeUrl,
        afterUrl: location.href
      };
    }

    if (action === 'select') {
      if (el.tagName.toLowerCase() !== 'select') {
        return { ok: false, error: `Ref "${ref}" is not a <select> element.` };
      }
      const wanted = String(payload.value ?? '');
      let matched = false;
      for (let i = 0; i < el.options.length; i++) {
        const opt = el.options[i];
        if (opt.value === wanted || normalizeWhitespace(opt.textContent) === wanted) {
          setNativeInputValue(el, opt.value);
          matched = true;
          break;
        }
      }
      if (!matched) {
        return { ok: false, error: `Option "${wanted}" not found in select "${ref}".` };
      }
      return { ok: true, action, ref, value: el.value };
    }

    if (action === 'check') {
      const desired = payload.checked !== undefined ? Boolean(payload.checked) : !el.checked;
      if (Boolean(el.checked) !== desired) {
        el.click();
      }
      return { ok: true, action, ref, checked: Boolean(el.checked) };
    }

    return { ok: false, error: `Unsupported agent action: ${action}` };
  }

  chrome?.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return undefined;
    if (msg.type === 'EDGIER_AGENT_SNAPSHOT') {
      try {
        sendResponse(captureAgentSnapshot(msg.options || {}));
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Snapshot failed' });
      }
      return true;
    }
    if (msg.type === 'EDGIER_AGENT_ACT') {
      try {
        sendResponse(performAgentAction(msg.payload || {}));
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Action failed' });
      }
      return true;
    }
    return undefined;
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);

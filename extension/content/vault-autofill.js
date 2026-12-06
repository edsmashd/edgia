(function () {
  'use strict';

  const BADGE_ATTR = 'data-edgier-vault-ui';
  let lastQueryResult = null;
  let handledForms = new WeakSet();
  let scanTimer = null;

  function setNativeInputValue(input, value) {
    if (!input) return;
    const proto = Object.getPrototypeOf(input);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value')
      || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (desc && typeof desc.set === 'function') {
      desc.set.call(input, value);
    } else {
      input.value = value;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function findUsernameInput(pwInput) {
    const scope = pwInput.form || pwInput.closest('form, section, main, div') || document;
    const candidates = Array.from(scope.querySelectorAll(
      'input[type="email"], input[type="text"], input[autocomplete="username"], input[name*="user" i], input[name*="email" i], input[id*="user" i], input[id*="email" i]'
    ));
    for (const el of candidates) {
      if (el === pwInput || el.disabled || el.readOnly) continue;
      if (el.offsetWidth === 0 && el.offsetHeight === 0) continue;
      return el;
    }
    return null;
  }

  function createShadowBadge(anchorEl, renderFn) {
    const host = document.createElement('div');
    host.setAttribute(BADGE_ATTR, '1');
    host.style.cssText = 'display:block;margin:6px 0;z-index:2147483640;position:relative;';
    const shadow = host.attachShadow({ mode: 'closed' });
    renderFn(shadow, host);
    anchorEl.insertAdjacentElement('afterend', host);
    return host;
  }

  function attachSubdomainWarning(pwInput) {
    const scope = pwInput.form || pwInput.parentElement || document.body;
    if (!scope || scope.querySelector(`[${BADGE_ATTR}]`)) return;
    createShadowBadge(pwInput, (shadow) => {
      const box = document.createElement('div');
      box.style.cssText =
        'padding:8px 11px;border-radius:6px;background:#2a1719;border:1px solid rgba(255,153,164,0.38);' +
        'color:#ff99a4;font:500 12px/1.35 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;';
      box.textContent = 'Edgia Vault: Domain mismatch detected, autofill blocked.';
      shadow.appendChild(box);
    });
  }

  function attachAutofillPill(pwInput, matches) {
    const scope = pwInput.form || pwInput.parentElement || document.body;
    if (!scope || scope.querySelector(`[${BADGE_ATTR}]`)) return;

    createShadowBadge(pwInput, (shadow) => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-family:"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;';
      for (const entry of matches.slice(0, 3)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.style.cssText =
          'padding:6px 11px;border-radius:6px;border:1px solid rgba(255,255,255,0.12);' +
          'background:#202020;color:#f3f3f3;font:500 12px/1.25 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;' +
          'cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,0.3);';
        btn.textContent = `Edgia Vault: Fill ${entry.username || '(saved)'}`;
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          chrome.runtime.sendMessage({
            type: 'EDGIER_VAULT_QUERY',
            origin: window.location.origin,
            include_secret: true
          }, (res) => {
            if (!res?.ok || !res.data || res.data.has_subdomain_warning) return;
            const full = (res.data.exact_matches || []).find((m) => m.id === entry.id)
              || res.data.exact_matches?.[0];
            if (!full) return;
            const userInput = findUsernameInput(pwInput);
            if (userInput && full.username) {
              setNativeInputValue(userInput, full.username);
            }
            if (full.password) {
              setNativeInputValue(pwInput, full.password);
            }
          });
        });
        wrap.appendChild(btn);
      }
      shadow.appendChild(wrap);
    });
  }

  function showSavePrompt(username, password) {
    if (document.querySelector('[data-edgier-vault-save="1"]')) return;
    const host = document.createElement('div');
    host.setAttribute('data-edgier-vault-save', '1');
    host.style.cssText = 'position:fixed;top:14px;right:14px;z-index:2147483645;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const box = document.createElement('div');
    box.style.cssText =
      'background:#202020;color:#f3f3f3;border:1px solid rgba(255,255,255,0.1);border-radius:8px;' +
      'padding:14px;box-shadow:0 12px 32px rgba(0,0,0,0.48);' +
      'font:12.5px/1.4 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;width:308px;';
    box.innerHTML = `
      <div style="font-weight:600;margin-bottom:4px;">Save login to Edgia Vault?</div>
      <div style="color:#a6a6a6;font-size:11.5px;margin-bottom:11px;word-break:break-word;">${window.location.origin} (${username})</div>
      <div style="display:flex;gap:6px;justify-content:flex-end;">
        <button data-act="dismiss" type="button" style="padding:5px 11px;border-radius:5px;border:1px solid rgba(255,255,255,0.09);background:rgba(255,255,255,0.055);color:#f3f3f3;font:500 12px/1.2 inherit;cursor:pointer;">Not now</button>
        <button data-act="save" type="button" style="padding:5px 12px;border-radius:5px;border:1px solid #4cc2ff;background:#4cc2ff;color:#0f1720;font:600 12px/1.2 inherit;cursor:pointer;">Save</button>
      </div>
    `;
    box.querySelector('[data-act="dismiss"]').addEventListener('click', () => host.remove());
    box.querySelector('[data-act="save"]').addEventListener('click', () => {
      chrome.runtime.sendMessage({
        type: 'EDGIER_VAULT_SAVE',
        entry: {
          origin: window.location.origin,
          username,
          password
        }
      }, () => host.remove());
    });
    shadow.appendChild(box);
    (document.body || document.documentElement).appendChild(host);
  }

  function wireSaveListener(pwInput) {
    const form = pwInput.form;
    if (!form || handledForms.has(form)) return;
    handledForms.add(form);
    form.addEventListener('submit', () => {
      const userInput = findUsernameInput(pwInput);
      const username = (userInput?.value || '').trim();
      const password = pwInput.value || '';
      if (!username || !password) return;
      const alreadyKnown = (lastQueryResult?.exact_matches || []).some(
        (m) => m.username === username
      );
      if (!alreadyKnown) {
        showSavePrompt(username, password);
      }
    });
  }

  function scanPasswordFields() {
    const pwInputs = Array.from(document.querySelectorAll('input[type="password"]'));
    if (pwInputs.length === 0) return;

    for (const pw of pwInputs) {
      wireSaveListener(pw);
    }

    chrome.runtime.sendMessage({
      type: 'EDGIER_VAULT_QUERY',
      origin: window.location.origin,
      include_secret: false
    }, (res) => {
      if (chrome.runtime.lastError || !res?.ok || !res.data) return;
      lastQueryResult = res.data;
      if (res.data.has_subdomain_warning === true) {
        for (const pw of pwInputs) attachSubdomainWarning(pw);
      } else if (Array.isArray(res.data.exact_matches) && res.data.exact_matches.length > 0) {
        for (const pw of pwInputs) attachAutofillPill(pw, res.data.exact_matches);
      }
    });
  }

  function scheduleScan() {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(scanPasswordFields, 120);
  }

  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    scanPasswordFields();
    // Zero-overhead focusin detection for dynamically spawned login modals (no permanent global MutationObserver)
    document.addEventListener('focusin', (e) => {
      const target = (typeof e.composedPath === 'function' ? e.composedPath()[0] : null) || e.target;
      if (!target || target.tagName !== 'INPUT') return;
      const inputType = String(target.type || '').toLowerCase();
      if (inputType === 'password') {
        scheduleScan();
        return;
      }
      if (inputType === 'email' || inputType === 'text' || inputType === 'tel' || !inputType) {
        const scope =
          target.form ||
          target.closest?.('[role="dialog"], [role="form"], dialog, section, main') ||
          target.parentElement?.parentElement ||
          (typeof target.getRootNode === 'function' ? target.getRootNode() : null);
        if (scope && typeof scope.querySelector === 'function' && scope.querySelector('input[type="password"]')) {
          scheduleScan();
        }
      }
    }, true);
  }
})();

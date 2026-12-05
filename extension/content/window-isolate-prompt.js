(() => {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  const isTopFrame = window === window.top;

  const HOST_ID = 'edgier-window-isolate-host';
  let activeTimer = null;
  let pausedByUser = false;

  function clearDismissTimer() {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
  }

  function removePrompt() {
    clearDismissTimer();
    const existing = document.getElementById(HOST_ID);
    if (existing) existing.remove();
  }

  function armDismissTimer(host) {
    clearDismissTimer();
    if (pausedByUser) return;
    activeTimer = setTimeout(() => {
      if (document.getElementById(HOST_ID) === host) {
        removePrompt();
      }
    }, 14000);
  }

  function showIsolationPrompt(payload) {
    if (!isTopFrame) return;
    removePrompt();
    if (!document.documentElement) return;
    pausedByUser = false;

    const accounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
    const currentAccount = payload?.currentAccount || null;
    const defaultNewLabel = `Account ${accounts.length + 2}`;
    const targetUrl = String(payload?.url || window.location.href || '');
    const bounds = payload?.bounds && typeof payload.bounds === 'object' ? payload.bounds : null;
    const closeTabId = typeof payload?.tabId === 'number' ? payload.tabId : null;

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText =
      'position:fixed;top:14px;right:14px;z-index:2147483647;width:368px;max-width:calc(100vw - 28px);';
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; }
      .card {
        background: #202020;
        color: #f3f3f3;
        border: 1px solid rgba(255, 255, 255, 0.13);
        border-radius: 10px;
        padding: 14px;
        font: 12.5px/1.4 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
        box-shadow: 0 16px 40px rgba(0, 0, 0, 0.58);
      }
      .hdr {
        display: flex;
        align-items: center;
        gap: 9px;
        margin-bottom: 6px;
      }
      .glyph {
        width: 24px;
        height: 24px;
        border-radius: 6px;
        background: rgba(76, 194, 255, 0.12);
        border: 1px solid rgba(76, 194, 255, 0.28);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .title {
        font-weight: 600;
        font-size: 13px;
        color: #f3f3f3;
        flex: 1;
        min-width: 0;
      }
      .close-x {
        width: 24px;
        height: 24px;
        padding: 0;
        border: none;
        border-radius: 5px;
        background: transparent;
        color: #a6a6a6;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
      }
      .close-x:hover {
        background: rgba(255, 255, 255, 0.08);
        color: #f3f3f3;
      }
      .desc {
        color: #b4b8c2;
        font-size: 12px;
        margin: 0 0 10px;
      }
      .desc strong {
        color: #f3f3f3;
        font-weight: 600;
      }
      .primary-actions {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
      }
      .btn {
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: rgba(255, 255, 255, 0.06);
        color: #f3f3f3;
        border-radius: 6px;
        padding: 7px 10px;
        font: 500 12px/1.2 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
        cursor: pointer;
        transition: background 120ms ease, border-color 120ms ease;
        text-align: center;
      }
      .btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.11); }
      .btn:disabled { opacity: 0.55; cursor: not-allowed; }
      .btn.accent {
        background: #4cc2ff;
        border-color: #4cc2ff;
        color: #0d151e;
        font-weight: 600;
      }
      .btn.accent:hover:not(:disabled) {
        background: #66cbff;
        border-color: #66cbff;
      }
      .btn.full {
        grid-column: 1 / -1;
      }
      .picker {
        margin-top: 9px;
        padding-top: 9px;
        border-top: 1px solid rgba(255, 255, 255, 0.09);
        display: none;
        flex-direction: column;
        gap: 7px;
      }
      .picker.open { display: flex; }
      .saved-list {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
      }
      .acct-pill {
        border: 1px solid rgba(76, 194, 255, 0.35);
        background: rgba(76, 194, 255, 0.1);
        color: #d8f2ff;
        border-radius: 999px;
        padding: 4px 10px;
        font: 500 11.5px/1.2 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
        cursor: pointer;
      }
      .acct-pill:hover:not(:disabled) {
        background: rgba(76, 194, 255, 0.22);
      }
      .new-row {
        display: flex;
        gap: 6px;
      }
      .acct-input {
        flex: 1;
        min-width: 0;
        padding: 6px 8px;
        border-radius: 6px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        background: #14161a;
        color: #f3f3f3;
        font: 12px/1.2 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
        outline: none;
      }
      .acct-input:focus {
        border-color: #4cc2ff;
      }
      .status {
        margin-top: 7px;
        font-size: 11px;
        color: #9aa4b2;
        min-height: 14px;
      }
      .status.err { color: #ff8a96; }
      .status:empty { display: none; }
      .foot {
        margin-top: 8px;
        display: flex;
        justify-content: flex-end;
      }
      .mute-link {
        border: none;
        background: transparent;
        color: #8f9bb3;
        font: 500 11px/1.2 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
        cursor: pointer;
        padding: 2px 0;
        text-decoration: underline;
      }
      .mute-link:hover { color: #4cc2ff; }
    `;

    const card = document.createElement('div');
    card.className = 'card';

    const hdr = document.createElement('div');
    hdr.className = 'hdr';
    const glyph = document.createElement('span');
    glyph.className = 'glyph';
    glyph.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#4CC2FF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<rect x="3" y="4" width="13" height="12" rx="2"/>' +
      '<path d="M8 20h11a2 2 0 0 0 2-2V9"/>' +
      '</svg>';

    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = 'New Window \u2014 Separate Account?';

    const closeX = document.createElement('button');
    closeX.className = 'close-x';
    closeX.type = 'button';
    closeX.title = 'Keep sign-ins';
    closeX.innerHTML =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>';
    closeX.addEventListener('click', removePrompt);
    hdr.append(glyph, title, closeX);

    const desc = document.createElement('p');
    desc.className = 'desc';
    const activeName = currentAccount?.label ? ` (${currentAccount.label})` : '';
    desc.textContent = `Keep your current sign-ins${activeName}, or move this tab into a state-separate account window?`;

    const actions = document.createElement('div');
    actions.className = 'primary-actions';

    const keepBtn = document.createElement('button');
    keepBtn.className = 'btn';
    keepBtn.type = 'button';
    keepBtn.textContent = 'Keep sign-ins';
    keepBtn.addEventListener('click', removePrompt);

    const diffBtn = document.createElement('button');
    diffBtn.className = 'btn accent';
    diffBtn.type = 'button';
    diffBtn.textContent = 'Different account';

    const inprivateBtn = document.createElement('button');
    inprivateBtn.className = 'btn full';
    inprivateBtn.type = 'button';
    inprivateBtn.textContent = 'Signed-out window (InPrivate)';

    actions.append(keepBtn, diffBtn, inprivateBtn);

    const picker = document.createElement('div');
    picker.className = 'picker';

    const statusEl = document.createElement('div');
    statusEl.className = 'status';

    function setStatus(text, isErr = false) {
      statusEl.textContent = text || '';
      statusEl.classList.toggle('err', Boolean(isErr));
    }

    function setBusy(busy) {
      keepBtn.disabled = busy;
      diffBtn.disabled = busy;
      inprivateBtn.disabled = busy;
      for (const el of picker.querySelectorAll('button, input')) {
        el.disabled = busy;
      }
    }

    async function isolateToAccount({ accountId = null, label = null, createNew = false }) {
      pausedByUser = true;
      clearDismissTimer();
      setBusy(true);
      setStatus('Opening state-separate account window...');
      try {
        const res = await chrome.runtime.sendMessage({
          type: 'EDGIER_ISOLATE_WINDOW_TO_ACCOUNT',
          url: targetUrl,
          accountId,
          label,
          createNew,
          bounds,
          closeTabId
        });
        if (res?.ok) {
          removePrompt();
        } else {
          setBusy(false);
          setStatus(res?.error || 'Could not open separate account window (is Edgia Shield running?).', true);
        }
      } catch (err) {
        setBusy(false);
        setStatus(err?.message || 'Failed to reach Edgia background worker.', true);
      }
    }

    const otherAccounts = accounts.filter((a) => a && a.id !== currentAccount?.id);
    if (otherAccounts.length > 0) {
      const savedList = document.createElement('div');
      savedList.className = 'saved-list';
      for (const acct of otherAccounts) {
        const pill = document.createElement('button');
        pill.className = 'acct-pill';
        pill.type = 'button';
        pill.textContent = `Open in "${acct.label}"`;
        pill.addEventListener('click', () => {
          isolateToAccount({ accountId: acct.id, createNew: false });
        });
        savedList.appendChild(pill);
      }
      picker.appendChild(savedList);
    }

    const newRow = document.createElement('form');
    newRow.className = 'new-row';
    const nameInput = document.createElement('input');
    nameInput.className = 'acct-input';
    nameInput.type = 'text';
    nameInput.maxLength = 40;
    nameInput.placeholder = `New profile name (e.g. ${defaultNewLabel})`;
    nameInput.addEventListener('focus', () => {
      pausedByUser = true;
      clearDismissTimer();
    });
    const createBtn = document.createElement('button');
    createBtn.className = 'btn accent';
    createBtn.type = 'submit';
    createBtn.textContent = 'New Account';
    newRow.append(nameInput, createBtn);
    newRow.addEventListener('submit', (e) => {
      e.preventDefault();
      const raw = nameInput.value.trim();
      isolateToAccount({
        label: raw || defaultNewLabel,
        createNew: true
      });
    });
    picker.appendChild(newRow);

    diffBtn.addEventListener('click', () => {
      pausedByUser = true;
      clearDismissTimer();
      picker.classList.add('open');
      nameInput.focus();
    });

    inprivateBtn.addEventListener('click', async () => {
      pausedByUser = true;
      clearDismissTimer();
      setBusy(true);
      setStatus('Opening signed-out InPrivate window...');
      try {
        const res = await chrome.runtime.sendMessage({
          type: 'EDGIER_ISOLATE_WINDOW_INPRIVATE',
          url: targetUrl,
          bounds,
          closeTabId
        });
        if (res?.ok) {
          removePrompt();
        } else {
          setBusy(false);
          setStatus(res?.error || 'Could not open InPrivate window.', true);
        }
      } catch (err) {
        setBusy(false);
        setStatus(err?.message || 'Failed to open InPrivate window.', true);
      }
    });

    const foot = document.createElement('div');
    foot.className = 'foot';
    const muteLink = document.createElement('button');
    muteLink.className = 'mute-link';
    muteLink.type = 'button';
    muteLink.textContent = "Don't ask when pulling tabs out";
    muteLink.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({
        type: 'EDGIER_SET_WINDOW_ISOLATE_PROMPT',
        enabled: false
      }).catch(() => {});
      removePrompt();
    });
    foot.appendChild(muteLink);

    card.addEventListener('mouseenter', () => {
      pausedByUser = true;
      clearDismissTimer();
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        removePrompt();
      }
    });

    card.append(hdr, desc, actions, picker, statusEl, foot);
    shadow.append(style, card);
    document.documentElement.appendChild(host);
    armDismissTimer(host);
  }

  const LOGOUT_TEXT_RE = /^(?:sign\s*out|log\s*out|signout|logout)(?:\s+(?:of|from)\b|\s*@|\s*\(|$)/i;
  const LOGOUT_URL_RE = /(?:^|\/)(?:logout|log-out|log_out|signout|sign-out|sign_out)(?:[/?#]|$)/i;

  function isLogoutActionElement({ href = '', text = '', ariaLabel = '', testId = '' } = {}) {
    const cleanText = String(text || '').replace(/\s+/g, ' ').trim();
    const cleanAria = String(ariaLabel || '').replace(/\s+/g, ' ').trim();
    const cleanTestId = String(testId || '').trim();
    if (cleanText && cleanText.length <= 64 && LOGOUT_TEXT_RE.test(cleanText)) return true;
    if (cleanAria && cleanAria.length <= 64 && LOGOUT_TEXT_RE.test(cleanAria)) return true;
    if (cleanTestId && /(?:^|[_-])(?:logout|log_out|signout|sign_out)(?:$|[_-])/i.test(cleanTestId)) return true;
    const rawHref = String(href || '').trim();
    if (rawHref && !rawHref.startsWith('javascript:') && !rawHref.startsWith('#')) {
      try {
        const u = new URL(rawHref, 'https://example.invalid');
        if (LOGOUT_URL_RE.test(u.pathname)) return true;
        if (u.hostname.toLowerCase() === 'accounts.google.com' && /logout/i.test(u.pathname)) return true;
      } catch {
        if (LOGOUT_URL_RE.test(rawHref)) return true;
      }
    }
    return false;
  }

  function resolveIsolatedLogoutUrl(currentHref) {
    try {
      const u = new URL(String(currentHref || ''));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      // Google account switcher iframe lives on ogs.google.com; let service worker use senderTab.url instead
      if (u.hostname.toLowerCase() === 'ogs.google.com') return '';
      return `${u.origin}/`;
    } catch {
      return '';
    }
  }

  let profileWindowCount = 1;
  let isolateOnLogoutEnabled = true;

  function syncLogoutIsolationPrefs() {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
    chrome.storage.local.get(['edgier_profile_window_count', 'edgier_isolate_on_logout']).then((res) => {
      if (typeof res?.edgier_profile_window_count === 'number') {
        profileWindowCount = res.edgier_profile_window_count;
      }
      isolateOnLogoutEnabled = res?.edgier_isolate_on_logout !== false;
    }).catch(() => {});
  }

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.edgier_profile_window_count) {
        profileWindowCount = Number(changes.edgier_profile_window_count.newValue) || 1;
      }
      if (changes.edgier_isolate_on_logout) {
        isolateOnLogoutEnabled = changes.edgier_isolate_on_logout.newValue !== false;
      }
    });
  }
  syncLogoutIsolationPrefs();

  function findLogoutTarget(startEl) {
    if (!(startEl instanceof Element)) return null;
    const clickable = startEl.closest(
      'a[href], button, [role="menuitem"], [role="button"], [role="option"], [role="link"], input[type="submit"], [data-testid*="logout" i], [data-testid*="signout" i]'
    );
    const candidates = [];
    if (clickable) candidates.push(clickable);
    let cur = startEl;
    for (let depth = 0; cur && depth < 3; depth += 1) {
      if (!candidates.includes(cur)) candidates.push(cur);
      cur = cur.parentElement;
    }
    for (const el of candidates) {
      if (isLogoutActionElement({
        href: el.getAttribute('href') || el.getAttribute('data-href') || '',
        text: el.textContent || el.getAttribute('value') || '',
        ariaLabel: el.getAttribute('aria-label') || el.getAttribute('title') || '',
        testId: el.getAttribute('data-testid') || ''
      })) {
        return el;
      }
    }
    return null;
  }

  let lastLogoutInterceptAt = 0;

  function triggerIsolatedLogout(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
    const now = Date.now();
    if (now - lastLogoutInterceptAt < 1000) return;
    lastLogoutInterceptAt = now;
    const targetUrl = isTopFrame ? resolveIsolatedLogoutUrl(window.location.href) : '';
    chrome.runtime.sendMessage({
      type: 'EDGIER_ISOLATE_ON_LOGOUT',
      url: targetUrl
    }).catch(() => {});
  }

  document.addEventListener('click', (e) => {
    if (!isolateOnLogoutEnabled || profileWindowCount <= 1) return;
    if (e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!findLogoutTarget(e.target)) return;
    triggerIsolatedLogout(e);
  }, true);

  document.addEventListener('submit', (e) => {
    if (!isolateOnLogoutEnabled || profileWindowCount <= 1) return;
    const form = e.target instanceof HTMLFormElement ? e.target : null;
    if (!form) return;
    const action = form.getAttribute('action') || '';
    if (isLogoutActionElement({ href: action })) {
      triggerIsolatedLogout(e);
    }
  }, true);

  window.__edgierShowIsolatePrompt = showIsolationPrompt;
  window.__edgierLogoutIsolation = { isLogoutActionElement, resolveIsolatedLogoutUrl };

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === 'EDGIER_SHOW_WINDOW_ISOLATE_PROMPT') {
        showIsolationPrompt(msg);
        sendResponse({ ok: true });
        return false;
      }
      return false;
    });
  }
})();

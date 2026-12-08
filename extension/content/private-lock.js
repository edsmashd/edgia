(function () {
  'use strict';

  const inIncognito = Boolean(typeof chrome !== 'undefined' && chrome.extension?.inIncognitoContext);
  let isPrivateWindow = inIncognito;
  let curtainHost = null;
  let savedBodyInert = false;
  let savedBodyPointerEvents = '';

  function applyPageInert(locked) {
    const body = document.body;
    if (!body) return;
    if (locked) {
      savedBodyInert = Boolean(body.inert);
      savedBodyPointerEvents = body.style.pointerEvents || '';
      body.inert = true;
      body.style.pointerEvents = 'none';
    } else {
      body.inert = savedBodyInert;
      body.style.pointerEvents = savedBodyPointerEvents;
    }
  }

  function blockUnderlyingKeys(e) {
    if (!curtainHost) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (path.includes(curtainHost)) return;
    e.preventDefault();
    e.stopPropagation();
  }

  function removeCurtain() {
    if (!curtainHost) return;
    window.removeEventListener('keydown', blockUnderlyingKeys, true);
    applyPageInert(false);
    curtainHost.remove();
    curtainHost = null;
  }

  function showCurtain() {
    // Hard invariant: normal windows NEVER display the Private-Session lock curtain
    if (!isPrivateWindow) return;
    if (curtainHost && document.documentElement.contains(curtainHost)) return;

    curtainHost = document.createElement('div');
    curtainHost.setAttribute('data-edgier-lock-curtain', '1');
    curtainHost.style.cssText = [
      'position: fixed',
      'inset: 0',
      'width: 100vw',
      'height: 100vh',
      'z-index: 2147483647',
      'backdrop-filter: blur(28px)',
      '-webkit-backdrop-filter: blur(28px)',
      'background: rgba(18, 18, 18, 0.86)'
    ].join(' !important; ') + ' !important;';

    const shadow = curtainHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; }
      .backdrop {
        position: fixed;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        backdrop-filter: blur(28px);
        -webkit-backdrop-filter: blur(28px);
        background: rgba(18, 18, 18, 0.86);
        font-family: "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif;
        color: #f3f3f3;
      }
      .card {
        width: min(348px, 90vw);
        background: #202020;
        border: 1px solid rgba(255, 255, 255, 0.1);
        border-radius: 8px;
        padding: 22px;
        box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
        text-align: center;
      }
      .lock-glyph {
        width: 36px;
        height: 36px;
        margin: 0 auto 10px;
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.05);
        border: 1px solid rgba(255, 255, 255, 0.08);
        display: flex;
        align-items: center;
        justify-content: center;
      }
      h2 {
        margin: 0 0 5px;
        font-size: 16px;
        font-weight: 600;
        color: #f3f3f3;
      }
      p {
        margin: 0 0 15px;
        font-size: 12.5px;
        color: #a6a6a6;
      }
      form {
        display: flex;
        flex-direction: column;
        gap: 9px;
      }
      input {
        padding: 8px 11px;
        border-radius: 5px;
        border: 1px solid rgba(255, 255, 255, 0.09);
        border-bottom-color: rgba(255, 255, 255, 0.35);
        background: rgba(0, 0, 0, 0.28);
        color: #f3f3f3;
        font: 13px/1.3 inherit;
        outline: none;
      }
      input:focus {
        border-bottom-color: #4cc2ff;
      }
      button {
        padding: 8px 14px;
        border-radius: 5px;
        border: 1px solid #4cc2ff;
        background: #4cc2ff;
        color: #0f1720;
        font: 600 13px/1.2 inherit;
        cursor: pointer;
      }
      button:hover {
        background: #60cdff;
        border-color: #60cdff;
      }
      .err {
        min-height: 18px;
        margin-top: 8px;
        font-size: 12px;
        color: #ff99a4;
      }
    `;

    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    backdrop.innerHTML = `
      <div class="card">
        <div class="lock-glyph" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path d="M12 2.4L19.6 5.5V11.3C19.6 16.3 16.4 20.1 12 21.7C7.6 20.1 4.4 16.3 4.4 11.3V5.5Z" stroke="#E6E6E6" stroke-width="1.8" stroke-linejoin="round"/>
            <rect x="8.2" y="11" width="7.6" height="5.6" rx="1.4" fill="#4CC2FF"/>
          </svg>
        </div>
        <h2>Private session locked</h2>
        <p>Enter your Edgia PIN to resume this session.</p>
        <form>
          <input type="password" placeholder="Enter PIN" autocomplete="off" required />
          <button type="submit">Unlock session</button>
        </form>
        <div class="err" role="alert"></div>
      </div>
    `;

    const form = backdrop.querySelector('form');
    const pinInput = backdrop.querySelector('input');
    const errEl = backdrop.querySelector('.err');

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const pin = pinInput.value;
      if (!pin) return;
      errEl.textContent = 'Verifying...';
      chrome.runtime.sendMessage({ type: 'EDGIER_VERIFY_PIN', pin }, (res) => {
        if (res && res.valid === true) {
          removeCurtain();
          chrome.runtime.sendMessage({ type: 'EDGIER_PRIVATE_UNLOCKED' }).catch(() => {});
        } else {
          errEl.textContent = res?.configured === false
            ? 'No PIN configured in Edgia Options.'
            : 'Invalid PIN. Try again.';
          pinInput.value = '';
          pinInput.focus();
        }
      });
    });

    shadow.append(style, backdrop);
    (document.documentElement || document).appendChild(curtainHost);

    if (document.body) {
      applyPageInert(true);
    } else {
      document.addEventListener('DOMContentLoaded', () => {
        if (curtainHost) applyPageInert(true);
      }, { once: true });
    }

    window.addEventListener('keydown', blockUnderlyingKeys, true);
    setTimeout(() => pinInput.focus(), 30);
  }

  // Query Service Worker immediately in Incognito windows, or in normal windows ONLY if at least
  // one normal window has been explicitly marked Private (avoids a document_start IPC on normal tabs).
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    const queryPrivateContext = () => {
      chrome.runtime.sendMessage({ type: 'EDGIER_CHECK_PRIVATE_CONTEXT' }, (res) => {
        if (chrome.runtime.lastError) return;
        if (res) {
          isPrivateWindow = Boolean(res.isPrivate) || inIncognito;
          if (isPrivateWindow && res.isLocked) {
            showCurtain();
          } else {
            removeCurtain();
          }
        }
      });
    };
    if (inIncognito) {
      queryPrivateContext();
    } else if (chrome.storage?.local?.get) {
      chrome.storage.local.get(['edgier_has_marked_private_windows'], (cfg) => {
        void chrome.runtime?.lastError;
        if (cfg?.edgier_has_marked_private_windows === true) {
          queryPrivateContext();
        }
      });
    }

    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'EDGIER_PRIVATE_STATUS') {
        isPrivateWindow = Boolean(msg.isPrivate) || inIncognito;
        if (!isPrivateWindow) {
          removeCurtain();
        } else if (msg.isLocked) {
          showCurtain();
        }
      } else if (msg.type === 'EDGIER_LOCK_PRIVATE') {
        if (isPrivateWindow) {
          showCurtain();
        }
      } else if (msg.type === 'EDGIER_UNLOCK_PRIVATE') {
        removeCurtain();
      }
    });
  }

  // Ctrl+Shift+L requests lock via Service Worker (only locks if Private PIN Lock is enabled + configured)
  window.addEventListener('keydown', (e) => {
    if (!isPrivateWindow) return;
    if (e.ctrlKey && e.shiftKey && !e.altKey && String(e.key).toLowerCase() === 'l') {
      e.preventDefault();
      e.stopPropagation();
      chrome.runtime.sendMessage({ type: 'EDGIER_LOCK_PRIVATE_NOW' }, () => {
        void chrome.runtime?.lastError;
      });
    }
  }, true);
})();

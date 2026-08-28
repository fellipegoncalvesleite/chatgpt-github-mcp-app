/*
 * Minimal ChatGPT DOM helpers for GitHub Editor v3 worker delivery.
 *
 * The composer readiness/insert/accepted-send strategy is narrowly adapted from
 * Chat On Steroids 2.0.2 (MIT). No transcript, overlay, settings, or generic page-control
 * helpers are included here.
 */
(() => {
  'use strict';

  const STOP = 'button[data-testid="stop-button"], button[data-testid="composer-stop-button"], button[aria-label^="Stop" i]';
  const SEND = 'button[data-testid="send-button"], form button[aria-label^="Send" i]';
  const CONVERSATION = /^\/c\/([A-Za-z0-9_-]{8,200})(?:\/|$)/;

  function safe(action, fallback) {
    try { return action(); } catch { return fallback; }
  }

  function conversationId() {
    return safe(() => {
      const match = CONVERSATION.exec(location.pathname || '');
      return match ? match[1] : null;
    }, null);
  }

  function composer() {
    return safe(() => document.querySelector('#prompt-textarea'), null);
  }

  function stopButton() {
    return safe(() => document.querySelector(STOP), null);
  }

  function composerText() {
    return safe(() => {
      const box = composer();
      return box ? String(box.textContent || '').trim() : '';
    }, '');
  }

  function composerSubmitReady() {
    return safe(() => {
      const box = composer();
      if (!box || box.isConnected === false) return false;
      if (stopButton()) return false;
      if (String(box.textContent || '').trim() !== '') return false;
      if (box.getAttribute && box.getAttribute('aria-disabled') === 'true') return false;
      if (box.getAttribute && box.getAttribute('contenteditable') === 'false') return false;
      return true;
    }, false);
  }

  async function waitForSubmitReady(timeoutMs = 30_000) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (Date.now() <= deadline) {
      if (composerSubmitReady()) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  function insertPrompt(value) {
    return safe(() => {
      if (typeof value !== 'string' || value.length === 0) return false;
      const box = composer();
      if (!box || box.isConnected === false) return false;
      if (String(box.textContent || '').trim() !== '') return false;
      box.focus();
      if (typeof document.execCommand !== 'function') return false;
      document.execCommand('insertText', false, value);
      if (typeof box.dispatchEvent === 'function' && typeof InputEvent !== 'undefined') {
        box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      }
      return String(box.textContent || '').trim() === value.trim();
    }, false);
  }

  function clearOwnedPrompt(value) {
    return safe(() => {
      const box = composer();
      if (!box || String(box.textContent || '').trim() !== String(value || '').trim()) return false;
      box.focus();
      if (typeof document.execCommand !== 'function') return false;
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
      if (typeof box.dispatchEvent === 'function' && typeof InputEvent !== 'undefined') {
        box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
      }
      return String(box.textContent || '').trim() === '';
    }, false);
  }

  async function send() {
    try {
      const box = composer();
      if (!box || box.isConnected === false) return false;
      const submitted = String(box.textContent || '').trim();
      if (!submitted) return false;
      const beforeConversation = conversationId();
      const beforeStop = Boolean(stopButton());

      const accepted = () => {
        const current = composer();
        if (current && String(current.textContent || '').trim() === '') return true;
        const currentConversation = conversationId();
        if (currentConversation && currentConversation !== beforeConversation) return true;
        if (!beforeStop && stopButton()) return true;
        return false;
      };

      return await new Promise((resolve) => {
        let done = false;
        let observer = null;
        let poll = null;
        let timer = null;
        const finish = (value) => {
          if (done) return;
          done = true;
          if (observer) observer.disconnect();
          if (poll !== null) clearInterval(poll);
          if (timer !== null) clearTimeout(timer);
          resolve(value);
        };
        const check = () => { if (accepted()) finish(true); };

        if (typeof MutationObserver !== 'undefined' && document.documentElement) {
          observer = new MutationObserver(check);
          observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
        }
        poll = setInterval(check, 100);
        timer = setTimeout(() => finish(false), 5_000);

        try {
          const button = document.querySelector(SEND);
          if (button && button.disabled !== true && typeof button.click === 'function') {
            button.click();
          } else if (typeof KeyboardEvent !== 'undefined' && typeof box.dispatchEvent === 'function') {
            box.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
            }));
          } else {
            finish(false);
            return;
          }
          queueMicrotask(check);
        } catch {
          finish(false);
        }
      });
    } catch {
      return false;
    }
  }

  globalThis.GEV3_DOM = {
    conversationId,
    composer,
    composerText,
    composerSubmitReady,
    waitForSubmitReady,
    insertPrompt,
    clearOwnedPrompt,
    send,
  };
})();

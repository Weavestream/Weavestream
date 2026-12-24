/**
 * Weavestream Autofill — content script (classic script, no imports).
 *
 * - Detects login forms (any visible input[type=password]).
 * - Injects a small Weavestream fill button at the right edge of each
 *   password field (Keeper-style).
 * - Click -> asks the background worker for vault entries whose URL matches
 *   this page's host. One match fills immediately; several show an inline
 *   picker.
 * - Fills via the native value setter + input/change events so React/Vue
 *   forms register the change.
 * - Handles `fill` (from the popup) and `contextFill` (right-click menu).
 */

(() => {
  if (window.__wsAutofillLoaded) return;
  window.__wsAutofillLoaded = true;

  const BTN_CLASS = 'ws-autofill-btn';
  const PICKER_CLASS = 'ws-autofill-picker';
  const REASON_CLASS = 'ws-autofill-reason';

  let showButton = true;

  // ---- settings (content scripts can read chrome.storage directly) ----
  chrome.storage.local.get(['showButton'], (s) => {
    showButton = s.showButton !== false;
    scan();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && 'showButton' in changes) {
      showButton = changes.showButton.newValue !== false;
      scan();
    }
  });

  // ---- form discovery ----

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const style = window.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  function passwordFields() {
    return Array.from(document.querySelectorAll('input[type="password"]')).filter(
      (el) => isVisible(el) && !el.disabled && !el.readOnly,
    );
  }

  /** Best-guess username input for a password field: same form, text-like,
   *  named like a login, and positioned before the password field. */
  function findUsernameInput(pw) {
    const scope = pw.form || document;
    const candidates = Array.from(
      scope.querySelectorAll(
        'input[type="text"], input[type="email"], input[type="tel"], input[type="username"], input:not([type])',
      ),
    ).filter((el) => isVisible(el) && !el.readOnly && el !== pw);
    if (!candidates.length) return null;
    const pwTop = pw.getBoundingClientRect().top;
    const named = candidates.filter((el) =>
      /\b(user|username|email|e-mail|login|identifier|account|handle)\b/i.test(
        (el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '') + ' ' + (el.autocomplete || ''),
      ),
    );
    const pool = named.length ? named : candidates;
    const before = pool.filter((el) => el.getBoundingClientRect().top <= pwTop + 4);
    const ordered = (before.length ? before : pool).sort(
      (a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top,
    );
    return ordered[0] || null;
  }

  // ---- fill engine ----

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement : window.HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function fillForm(username, password, pwEl) {
    const pw = pwEl && pwEl.isConnected ? pwEl : passwordFields()[0];
    if (!pw) return false;
    const user = findUsernameInput(pw);
    if (username && user) {
      user.focus();
      setNativeValue(user, username);
    }
    pw.focus();
    setNativeValue(pw, password);
    pw.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'l' }));
    return true;
  }

  // ---- closed Shadow DOM host (isolates UI from page JS & overflow clipping) ----

  let shadowHost = null;
  let shadowRoot = null;

  function ensureShadowRoot() {
    if (shadowRoot && shadowHost && shadowHost.isConnected) return shadowRoot;
    shadowHost = document.createElement('div');
    shadowHost.setAttribute('aria-hidden', 'true');
    shadowHost.style.cssText =
      'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    shadowRoot = shadowHost.attachShadow({ mode: 'closed' });
    (document.documentElement || document.body).appendChild(shadowHost);
    return shadowRoot;
  }

  // ---- inline button ----

  function positionButton(btn, pw) {
    const r = pw.getBoundingClientRect();
    const size = 20;
    const top = r.top + Math.max(0, (r.height - size) / 2);
    const left = Math.max(0, r.right - size - 6);
    btn.style.position = 'fixed';
    btn.style.zIndex = '2147483646';
    btn.style.top = `${top}px`;
    btn.style.left = `${left}px`;
    btn.style.width = `${size}px`;
    btn.style.height = `${size}px`;
  }

  function ensureButton(pw) {
    const root = ensureShadowRoot();
    let btn = root.querySelector(`.${BTN_CLASS}[data-for="${wsId(pw)}"]`);
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = BTN_CLASS;
      btn.setAttribute('aria-label', 'Fill with Weavestream');
      btn.title = 'Fill with Weavestream';
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">' +
        '<path fill="currentColor" d="M12 1.5 3.5 5v6.1c0 5.05 3.6 9.76 8.5 11.4 4.9-1.64 8.5-6.35 8.5-11.4V5L12 1.5zm0 2.1 6.5 2.7v4.8c0 4.07-2.75 7.8-6.5 9.32-3.75-1.52-6.5-5.25-6.5-9.32V6.3L12 3.6z"/>' +
        '<circle fill="currentColor" cx="12" cy="11" r="2.6"/>' +
        '<path fill="currentColor" d="M11 12.8h2v4h-2z"/>' +
        '</svg>';
      btn.style.cssText =
        'all:initial;position:fixed;z-index:2147483646;pointer-events:auto;width:20px;height:20px;border-radius:5px;' +
        'display:flex;align-items:center;justify-content:center;cursor:pointer;' +
        'background:#0f172a;color:#7dd3fc;border:1px solid #334155;box-shadow:0 1px 3px rgba(0,0,0,.35);';
      btn.addEventListener('mouseenter', () => {
        btn.style.background = '#1e293b';
      });
      btn.addEventListener('mouseleave', () => {
        btn.style.background = '#0f172a';
      });
      btn.addEventListener('click', (e) => {
        // Ignore synthetic clicks dispatched by page scripts.
        if (!e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        onButtonClick(pw, btn);
      });
      btn.dataset.for = wsId(pw);
      root.appendChild(btn);
    }
    positionButton(btn, pw);
    btn.style.display = showButton ? 'flex' : 'none';
    return btn;
  }

  const elById = new Map();
  const idMap = new WeakMap();
  let idSeq = 0;
  function wsId(el) {
    let id = idMap.get(el);
    if (!id) {
      id = 'ws' + ++idSeq;
      idMap.set(el, id);
      elById.set(id, el);
    }
    return id;
  }

  function cleanupButtons() {
    if (!shadowRoot) return;
    for (const btn of shadowRoot.querySelectorAll(`.${BTN_CLASS}`)) {
      const target = elById.get(btn.dataset.for);
      if (!target || !target.isConnected || !isVisible(target) || target.disabled || target.readOnly) {
        btn.remove();
        if (target && !target.isConnected) elById.delete(btn.dataset.for);
      }
    }
  }

  function scan() {
    cleanupButtons();
    for (const pw of passwordFields()) ensureButton(pw);
  }

  // Reposition on scroll/resize (throttled to animation frames).
  let raf = 0;
  function repositionAll() {
    if (raf || !shadowRoot) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      for (const pw of passwordFields()) {
        const btn = shadowRoot.querySelector(`.${BTN_CLASS}[data-for="${wsId(pw)}"]`);
        if (btn) positionButton(btn, pw);
      }
    });
  }
  window.addEventListener('scroll', repositionAll, { passive: true, capture: true });
  window.addEventListener('resize', repositionAll, { passive: true });

  // Dynamically added forms (SPAs).
  const mo = new MutationObserver(() => {
    clearTimeout(mo._t);
    mo._t = setTimeout(scan, 250);
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });

  // ---- match + fill flow ----

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message || 'Extension error.' });
            return;
          }
          resolve(response);
        });
      } catch (err) {
        resolve({ ok: false, error: err && err.message ? err.message : 'Extension context invalidated. Reload the page.' });
      }
    });
  }

  async function revealWithReason(companyId, id) {
    let res = await send({ type: 'reveal', companyId, id });
    if (res && res.ok) return res;
    if (res && res.code === 'ReasonRequired') {
      const reason = window.prompt('This credential requires a reason to view. Why?');
      if (!reason) return { ok: false, error: 'Cancelled.' };
      res = await send({ type: 'reveal', companyId, id, reason });
    }
    return res;
  }

  async function fillFromMatch(match) {
    const res = await revealWithReason(match.companyId, match.id);
    if (!res || !res.ok) {
      flashError(res && res.error ? res.error : 'Reveal failed.');
      return;
    }
    fillForm(match.username || '', res.password, match._pwEl);
  }

  async function onButtonClick(pw, btn) {
    removePicker();
    // Background derives the origin and scheme directly from sender.url.
    const res = await send({ type: 'matchForHost' });
    if (!res || !res.ok) {
      flashError((res && res.error) || 'Could not reach Weavestream.');
      return;
    }
    const matches = res.matches || [];
    if (!matches.length) {
      flashError('No Weavestream entry matches this site.');
      return;
    }
    if (matches.length === 1) {
      await fillFromMatch({ ...matches[0], _pwEl: pw });
      return;
    }
    showPicker(btn, matches, pw);
  }

  function showPicker(anchor, matches, pw) {
    removePicker();
    const root = ensureShadowRoot();
    const box = document.createElement('div');
    box.className = PICKER_CLASS;
    box.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:auto;min-width:240px;max-width:340px;background:#0f172a;' +
      'border:1px solid #334155;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.45);' +
      'font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#e2e8f0;overflow:hidden;';
    for (const m of matches) {
      const row = document.createElement('button');
      row.type = 'button';
      row.style.cssText =
        'all:initial;display:block;width:100%;box-sizing:border-box;padding:8px 10px;cursor:pointer;' +
        'border-bottom:1px solid #1e293b;';
      const name = document.createElement('div');
      name.textContent = m.name || '(unnamed)';
      name.style.cssText = 'font-weight:600;color:#7dd3fc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      const sub = document.createElement('div');
      sub.textContent = [m.username, m.companyName].filter(Boolean).join(' · ');
      sub.style.cssText = 'color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      row.appendChild(name);
      if (m.username || m.companyName) row.appendChild(sub);
      row.addEventListener('mouseenter', () => {
        row.style.background = '#1e293b';
      });
      row.addEventListener('mouseleave', () => {
        row.style.background = 'transparent';
      });
      row.addEventListener('click', (e) => {
        // Ignore synthetic clicks dispatched by page scripts.
        if (!e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        removePicker();
        fillFromMatch({ ...m, _pwEl: pw });
      });
      box.appendChild(row);
    }
    const ar = anchor.getBoundingClientRect();
    box.style.top = `${Math.min(window.innerHeight - 60, ar.bottom + 4)}px`;
    box.style.left = `${Math.max(8, Math.min(window.innerWidth - 252, ar.right - 240))}px`;
    root.appendChild(box);
    const off = (e) => {
      if (!e.composedPath().includes(box)) {
        removePicker();
        document.removeEventListener('click', off, true);
      }
    };
    setTimeout(() => document.addEventListener('click', off, true), 0);
  }

  function removePicker() {
    if (!shadowRoot) return;
    shadowRoot.querySelectorAll(`.${PICKER_CLASS}`).forEach((n) => n.remove());
  }

  function flashError(text) {
    const root = ensureShadowRoot();
    const el = document.createElement('div');
    el.textContent = text;
    el.style.cssText =
      'position:fixed;z-index:2147483647;bottom:16px;right:16px;pointer-events:auto;background:#7f1d1d;color:#fecaca;' +
      'border:1px solid #b91c1c;border-radius:8px;padding:8px 12px;' +
      'font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 4px 12px rgba(0,0,0,.4);';
    root.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  // ---- messages from popup / context menu ----

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'fill') {
      const ok = fillForm(msg.username || '', msg.password || '', null);
      // In multi-frame pages (all_frames: true), only answer when this frame
      // filled a field so an empty outer frame doesn't mask a login iframe.
      if (ok) sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'contextFill') {
      if (!passwordFields().length) return;
      (async () => {
        const res = await send({ type: 'matchForHost' });
        if (!res || !res.ok) {
          flashError((res && res.error) || 'Could not reach Weavestream.');
          return;
        }
        const matches = res.matches || [];
        if (matches.length) await fillFromMatch({ ...matches[0], _pwEl: passwordFields()[0] });
        else flashError('No Weavestream entry matches this site.');
      })();
      sendResponse({ ok: true });
      return;
    }
  });
})();
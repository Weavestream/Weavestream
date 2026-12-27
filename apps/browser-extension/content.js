/**
 * Weavestream Autofill — content script (classic script, no imports).
 *
 * - Puts a small fill button on each login field of this frame.
 * - Click -> the background worker returns the vault entries that match this
 *   frame's address. One clear match fills at once; anything else needs a
 *   choice in the inline picker.
 * - Fills via the native value setter + input/change events so React/Vue
 *   forms register the change.
 * - Handles `probe` and `fill` (popup) and `contextFill` (right-click menu).
 *
 * This runs inside the website's own process, so it holds no key and no vault
 * list. It gets a password only at the moment of a fill.
 */

(() => {
  if (window.__wsAutofillLoaded) return;
  window.__wsAutofillLoaded = true;

  const PICKER_CLASS = 'ws-autofill-picker';
  const LOGIN_NAME = /user|e-?mail|login|identifier|account|handle|\buid\b/i;
  /** Names that mark a username-first step, when `autocomplete` does not. */
  const LOGIN_STEP_NAME = /^(user_?name|user_?id|login(fmt|_?id)?|identifier|okta-signin-username)$/i;

  /** null until the first login field is found and the worker is asked. */
  let showButton = null;

  // ---- form discovery ----

  /**
   * Can a person see this field? Sites keep hidden password fields, and a
   * password must never go into a field that the user did not see.
   */
  function isVisible(el) {
    if (!el.isConnected) return false;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    if (el.closest('[aria-hidden="true"], [inert]')) return false;
    const r = el.getBoundingClientRect();
    return (
      r.width > 8 && r.height > 8 && r.right + window.scrollX > 0 && r.bottom + window.scrollY > 0
    );
  }

  const isUsable = (el) => !el.disabled && !el.readOnly && isVisible(el);

  /** A field for an existing password. A stored one must not go into a "new password" field. */
  const isLoginPassword = (el) =>
    el.type === 'password' && !/(^|\s)new-password(\s|$)/i.test(el.autocomplete || '');

  function passwordFields() {
    return Array.from(document.querySelectorAll('input')).filter(
      (el) => isLoginPassword(el) && isUsable(el),
    );
  }

  function textFields() {
    // `el.type` reads "text" for a missing or unknown type attribute.
    return Array.from(document.querySelectorAll('input')).filter(
      (el) => ['text', 'email', 'tel'].includes(el.type) && isUsable(el),
    );
  }

  const hasUsernameToken = (el) => /(^|\s)username(\s|$)/i.test(el.autocomplete || '');
  const looksLikeLogin = (el) =>
    LOGIN_NAME.test(`${el.name} ${el.id} ${el.placeholder} ${el.autocomplete}`);

  /** The username field for a password field: the closest one before it. */
  function findUsernameInput(pw) {
    // `el.form`, not the position in the page: a `form` attribute can put a
    // field into another form than the one around it.
    const before = textFields().filter(
      (el) =>
        el.form === pw.form && el.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    return (
      before.findLast(hasUsernameToken) ||
      before.findLast(looksLikeLogin) ||
      // Without a <form>, an unnamed field can be anything on the page.
      (pw.form ? before.at(-1) : null) ||
      null
    );
  }

  /** The username field of a login that asks for the password on a later page. */
  function usernameStepField() {
    return (
      textFields().find(
        (el) =>
          hasUsernameToken(el) || LOGIN_STEP_NAME.test(el.name) || LOGIN_STEP_NAME.test(el.id),
      ) || null
    );
  }

  /**
   * The login that a field belongs to, as it is now. `isSameLogin` checks it
   * later. A text field gets a password field only when it is the username
   * field of that password, so a newsletter box never fills a login elsewhere.
   */
  function loginFor(field) {
    const { form } = field;
    if (field.type === 'password') return { form, pw: field, user: findUsernameInput(field) };
    const pw = passwordFields().find((el) => findUsernameInput(el) === field);
    return { form, pw: pw || null, user: field };
  }

  /**
   * Is this still the login that the user chose? The page can replace or move
   * its form while we wait for the server or for the user.
   */
  function isSameLogin({ form, pw, user }) {
    return pw ? isLoginPassword(pw) && isUsableIn(form, pw) : isUsableIn(form, user);
  }

  const isUsableIn = (form, el) => isUsable(el) && el.form === form;

  /** The first login of the page, for a fill from the toolbar. */
  function firstLogin() {
    const field = passwordFields()[0] || usernameStepField();
    return field && loginFor(field);
  }

  // ---- fill engine ----

  const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

  /**
   * Focus runs the page's own code, which can change the field. So `stillValid`
   * is the last step before the value goes in.
   * @returns {boolean} whether the value was set
   */
  function setNativeValue(el, value, stillValid) {
    el.focus();
    if (!stillValid()) return false;
    nativeValue.set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    return true;
  }

  /** @returns {boolean} whether the password was filled, or the username if there is no password */
  function writeLogin(login, username, password) {
    const valid = () => isSameLogin(login);
    if (!valid()) return false;
    const { form, user, pw } = login;
    const userValid = () => valid() && isUsableIn(form, user);
    const filledUser =
      Boolean(user && username) &&
      userValid() &&
      setNativeValue(user, username, userValid);
    if (!pw || !password) return filledUser;
    return valid() && setNativeValue(pw, password, valid);
  }

  // ---- closed Shadow DOM host (isolates UI from page JS & overflow clipping) ----

  let shadowHost = null;
  let shadowRoot = null;

  function ensureShadowRoot() {
    if (shadowRoot && shadowHost.isConnected) return shadowRoot;
    if (!shadowHost) {
      shadowHost = document.createElement('div');
      shadowHost.style.cssText =
        'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
      shadowRoot = shadowHost.attachShadow({ mode: 'closed' });
    }
    document.documentElement.appendChild(shadowHost);
    return shadowRoot;
  }

  /**
   * The page owns the document, so it can make our controls transparent or
   * cover them, and trick the user into a click that fills a password. Chrome
   * reports here whether a control is really painted, with nothing on top.
   */
  const seen = new WeakMap();
  const paintObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) seen.set(e.target, e.isIntersecting && e.isVisible === true);
    },
    { threshold: [0, 0.5, 1], trackVisibility: true, delay: 100 },
  );

  /** A real click by the user, on a control that the user could see. */
  function isHonestClick(e, control) {
    if (!e.isTrusted) return false;
    e.preventDefault();
    e.stopPropagation();
    if (seen.get(control)) return true;
    flashMessage('This page covers or changes the Weavestream controls. Use the toolbar button.');
    return false;
  }

  // ---- inline button ----

  /** @type {Map<HTMLInputElement, HTMLButtonElement>} */
  const buttons = new Map();

  function positionButton(btn, field) {
    const r = field.getBoundingClientRect();
    const size = 20;
    btn.style.top = `${r.top + Math.max(0, (r.height - size) / 2)}px`;
    btn.style.left = `${Math.max(0, r.right - size - 6)}px`;
  }

  function createButton(field) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Fill with Weavestream');
    btn.title = 'Fill with Weavestream';
    // Constant markup: no page or vault value goes into it.
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">' +
      '<path fill="currentColor" d="M12 1.5 3.5 5v6.1c0 5.05 3.6 9.76 8.5 11.4 4.9-1.64 8.5-6.35 8.5-11.4V5L12 1.5zm0 2.1 6.5 2.7v4.8c0 4.07-2.75 7.8-6.5 9.32-3.75-1.52-6.5-5.25-6.5-9.32V6.3L12 3.6z"/>' +
      '<circle fill="currentColor" cx="12" cy="11" r="2.6"/>' +
      '<path fill="currentColor" d="M11 12.8h2v4h-2z"/>' +
      '</svg>';
    btn.style.cssText =
      'all:initial;position:fixed;z-index:2147483646;pointer-events:auto;box-sizing:border-box;width:20px;height:20px;border-radius:5px;' +
      'display:flex;align-items:center;justify-content:center;cursor:pointer;' +
      'background:#0f172a;color:#7dd3fc;border:1px solid #334155;box-shadow:0 1px 3px rgba(0,0,0,.35);';
    btn.addEventListener('mouseenter', () => {
      btn.style.background = '#1e293b';
    });
    btn.addEventListener('mouseleave', () => {
      btn.style.background = '#0f172a';
    });
    btn.addEventListener('click', (e) => {
      if (isHonestClick(e, btn)) void startFill(field);
    });
    return btn;
  }

  function fieldsForButtons() {
    const fields = passwordFields();
    if (fields.length > 0) return fields;
    const user = usernameStepField();
    return user ? [user] : [];
  }

  async function scan() {
    const fields = fieldsForButtons();
    if (showButton === null) {
      if (fields.length === 0) return;
      const res = await send({ type: 'getUi' });
      // `uiChanged` can arrive first; it is newer.
      if (showButton === null) showButton = Boolean(res.ok && res.showButton);
      return scan();
    }
    const wanted = new Set(showButton ? fields : []);
    for (const [field, btn] of buttons) {
      if (wanted.has(field)) continue;
      paintObserver.unobserve(btn);
      btn.remove();
      buttons.delete(field);
    }
    for (const field of wanted) {
      const root = ensureShadowRoot();
      let btn = buttons.get(field);
      if (!btn) {
        btn = createButton(field);
        buttons.set(field, btn);
        root.appendChild(btn);
        paintObserver.observe(btn);
      }
      positionButton(btn, field);
    }
  }

  // Reposition on scroll/resize (throttled to animation frames).
  let raf = 0;
  function repositionAll() {
    if (raf || buttons.size === 0) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      for (const [field, btn] of buttons) positionButton(btn, field);
    });
  }
  window.addEventListener('scroll', repositionAll, { passive: true, capture: true });
  window.addEventListener('resize', repositionAll, { passive: true });

  // Forms that appear later: added nodes, and steps that a class change shows.
  // A throttle, not a debounce: a page that never stops changing still gets scans.
  let scanTimer = 0;
  new MutationObserver(() => {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      void scan();
    }, 250);
  }).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'type', 'hidden', 'disabled', 'readonly', 'aria-hidden', 'autocomplete'],
  });

  // ---- match + fill flow ----

  async function send(msg) {
    try {
      return (await chrome.runtime.sendMessage(msg)) || { ok: false, error: 'Extension error.' };
    } catch {
      return { ok: false, error: 'The extension was updated. Reload the page.' };
    }
  }

  async function revealWithReason({ companyId, id, updatedAt }) {
    const msg = { type: 'reveal', companyId, id, updatedAt };
    const res = await send(msg);
    if (res.ok || res.code !== 'ReasonRequired') return res;
    // Chrome blocks prompt() in a frame from another site.
    const reason = window.prompt('This credential requires a reason to view. Why?');
    if (reason && reason.trim()) return send({ ...msg, reason });
    return {
      ok: false,
      error:
        window.top === window
          ? 'No reason given. Nothing was filled.'
          : 'This credential needs a reason. Fill it from the toolbar button.',
    };
  }

  async function fillFromMatch(match, login) {
    const gone = () => flashMessage('The login form changed. The password was not filled. Try again.');
    if (!isSameLogin(login)) return gone();
    if (!login.pw) {
      if (!match.username) return flashMessage('This entry has no username.');
      if (!writeLogin(login, match.username, null)) gone();
      return;
    }
    const res = await revealWithReason(match);
    if (!res.ok) return flashMessage(res.error || 'Reveal failed.');
    if (!writeLogin(login, res.username, res.password)) gone();
  }

  let busy = false;
  async function startFill(field) {
    if (busy) return;
    busy = true;
    // Before the first wait: this is the form that the user clicked.
    const login = loginFor(field);
    try {
      removePicker();
      const res = await send({ type: 'matchForPage' });
      if (!res.ok) return flashMessage(res.error || 'Could not reach Weavestream.');
      const { matches, truncated } = res;
      const more = truncated ? 'More entries can match. Search in the toolbar button.' : '';
      if (!matches.length) {
        return flashMessage(more || 'No Weavestream entry matches this site.');
      }
      if (res.autoFill) return await fillFromMatch(matches[0], login);
      showPicker(field, login, matches, more);
    } finally {
      busy = false;
    }
  }

  function showPicker(field, login, matches, note) {
    removePicker();
    const box = document.createElement('div');
    box.className = PICKER_CLASS;
    box.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:auto;box-sizing:border-box;width:300px;max-height:260px;overflow-y:auto;' +
      'background:#0f172a;border:1px solid #334155;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.45);' +
      'font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#e2e8f0;';
    const line = (text, css) => {
      const el = document.createElement('div');
      el.textContent = text;
      el.style.cssText = `font:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;${css}`;
      return el;
    };
    for (const m of matches) {
      const row = document.createElement('button');
      row.type = 'button';
      row.style.cssText =
        'all:initial;font:inherit;display:block;width:100%;box-sizing:border-box;padding:8px 10px;cursor:pointer;' +
        'border-bottom:1px solid #1e293b;';
      row.append(
        line(m.name || '(unnamed)', 'font-weight:600;color:#7dd3fc;'),
        line([m.username, m.companyName].filter(Boolean).join(' · '), 'color:#94a3b8;'),
        // The saved address, so that a match on a shared address is visible.
        line(m.url || '', 'color:#94a3b8;'),
      );
      row.addEventListener('mouseenter', () => {
        row.style.background = '#1e293b';
      });
      row.addEventListener('mouseleave', () => {
        row.style.background = 'transparent';
      });
      row.addEventListener('click', (e) => {
        if (!isHonestClick(e, box)) return;
        removePicker();
        void fillFromMatch(m, login);
      });
      box.appendChild(row);
    }
    if (note) box.appendChild(line(note, 'padding:8px 10px;color:#fca5a5;white-space:normal;'));

    ensureShadowRoot().appendChild(box);
    const at = field.getBoundingClientRect();
    const size = box.getBoundingClientRect();
    const fit = (value, max) => Math.max(8, Math.min(value, max - 8));
    box.style.top = `${fit(at.bottom + 4, window.innerHeight - size.height)}px`;
    box.style.left = `${fit(at.right - size.width, window.innerWidth - size.width)}px`;
    paintObserver.observe(box);
    setTimeout(() => document.addEventListener('click', closeOnOutsideClick, true), 0);
  }

  function closeOnOutsideClick(e) {
    // The closed root hides its inside: a click in the picker targets the host.
    if (e.target !== shadowHost) removePicker();
  }

  function removePicker() {
    document.removeEventListener('click', closeOnOutsideClick, true);
    if (!shadowRoot) return;
    for (const box of shadowRoot.querySelectorAll(`.${PICKER_CLASS}`)) {
      paintObserver.unobserve(box);
      box.remove();
    }
  }

  function flashMessage(text) {
    const el = document.createElement('div');
    el.setAttribute('role', 'alert');
    el.textContent = text;
    el.style.cssText =
      'position:fixed;z-index:2147483647;bottom:16px;right:16px;max-width:320px;pointer-events:auto;background:#7f1d1d;color:#fecaca;' +
      'border:1px solid #b91c1c;border-radius:8px;padding:8px 12px;' +
      'font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 4px 12px rgba(0,0,0,.4);';
    ensureShadowRoot().appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  // ---- messages from the worker ----

  /** The field that the user right-clicked last. */
  let contextField = null;
  document.addEventListener(
    'contextmenu',
    (e) => {
      if (!e.isTrusted) return;
      const el = e.composedPath()[0];
      contextField = el instanceof HTMLInputElement ? el : null;
    },
    true,
  );

  /** The login that this frame reported to the worker, so that `fill` gets the same one. */
  let probed = null;

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || sender.id !== chrome.runtime.id) return;
    if (msg.type === 'probe') {
      const login = firstLogin();
      probed = { nonce: msg.nonce, login };
      if (login) void send({ type: 'probeReply', nonce: msg.nonce, hasPassword: Boolean(login.pw) });
    } else if (msg.type === 'fill') {
      const login = probed && probed.nonce === msg.nonce ? probed.login : null;
      probed = null;
      sendResponse({ ok: Boolean(login) && writeLogin(login, msg.username, msg.password) });
    } else if (msg.type === 'contextFill') {
      const isLoginField =
        contextField && ['password', 'text', 'email', 'tel'].includes(contextField.type);
      if (isLoginField && contextField.type === 'password' && !isLoginPassword(contextField)) {
        flashMessage('This field is for a new password. Nothing was filled.');
      } else if (isLoginField && contextField.isConnected) void startFill(contextField);
      else flashMessage('Right-click a username or password field.');
    } else if (msg.type === 'uiChanged') {
      showButton = msg.showButton;
      void scan();
    }
  });

  void scan();
})();

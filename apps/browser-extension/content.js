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

  const { icon, brandMark, companyMark } = globalThis.WsParts;
  const LOGIN_NAME = /user|e-?mail|login|identifier|account|handle|\buid\b/i;
  /** Names that mark a username-first step, when `autocomplete` does not. */
  const LOGIN_STEP_NAME = /^(user_?name|user_?id|login(fmt|_?id)?|identifier|okta-signin-username)$/i;

  /** null until the first login field is found and the worker is asked. */
  let showButton = null;
  let captureLogins = null;
  /** 'system', 'light' or 'dark', from the settings page. */
  let theme = 'system';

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

  /**
   * The colors of `ui/color-tokens.css` that the controls use. They are set on
   * `.ws`, not on `:host`: the page can restyle the host element, but nothing
   * inside the closed root. No web font, because the page would have to be able
   * to load a file of the extension, and could then detect it.
   *
   * Keep opacity, filters, transforms and animations out of here. With them,
   * Chrome reports a control as not visible and `isHonestClick` refuses it.
   */
  const STYLES = `
    .ws {
      all: initial;
      --surface: #111; --panel-2: #1c1c1c; --line: #2a2a2a; --text: #ededed; --muted: #8a8a8a;
      --accent: oklch(0.86 0.18 125); --ok: oklch(0.78 0.14 160); --info: oklch(0.75 0.12 240);
      --warn: oklch(0.82 0.14 75); --ink: 0%; color-scheme: dark;
      position: fixed; box-sizing: border-box; pointer-events: auto;
      background: var(--surface); color: var(--text); border: 1px solid var(--line);
      font: 13px/1.45 'Inter Tight', Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    }
    .ws.light {
      --surface: #fff; --panel-2: #f6f6f4; --line: #e2e0d9; --text: #0f0f0f; --muted: #6a6a66;
      --accent: oklch(0.62 0.19 135); --ok: oklch(0.58 0.14 160); --info: oklch(0.58 0.14 240);
      --warn: oklch(0.62 0.16 65); --ink: 32%; color-scheme: light;
    }
    .ws * { box-sizing: border-box; }
    .fill {
      z-index: 2147483646; display: flex; align-items: center; justify-content: center;
      width: 20px; height: 20px; border-radius: 5px; cursor: pointer;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
    }
    .fill:hover { background: var(--panel-2); }
    .fill:focus-visible, .row:focus-visible, .close:focus-visible {
      outline: 2px solid var(--accent); outline-offset: -1px;
    }
    .picker, .message {
      z-index: 2147483647; border-radius: 8px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
    }
    .picker { width: 320px; max-width: calc(100vw - 16px); max-height: 300px; overflow-y: auto; scrollbar-width: thin; outline: none; }
    .head {
      display: flex; align-items: center; gap: 8px; padding: 9px 12px;
      font-weight: 600; border-bottom: 1px solid var(--line);
    }
    .row {
      all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 10px;
      width: 100%; padding: 8px 12px; cursor: pointer;
    }
    .row + .row { border-top: 1px solid var(--line); }
    .row:hover, .row:focus-visible { background: var(--panel-2); }
    .lines { flex: 1; min-width: 0; }
    .lines div { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .first { font-weight: 600; }
    .mono { font: 12px/1.5 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace; font-variant-ligatures: none; color: var(--muted); }
    .note { padding: 9px 12px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12px; }
    .ws-company {
      display: grid; place-items: center; flex-shrink: 0; width: 30px; height: 30px; border-radius: 4px;
      border: 1px solid color-mix(in oklch, var(--company) 30%, transparent);
      background: color-mix(in oklch, var(--company) 18%, transparent);
      color: color-mix(in oklab, var(--company), #000 var(--ink));
      font: 600 12px/1 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace;
    }
    .message {
      bottom: 16px; right: 16px; display: flex; align-items: flex-start; gap: 9px;
      width: max-content; max-width: min(340px, calc(100vw - 32px)); padding: 10px 8px 10px 12px;
    }
    .message > svg { flex-shrink: 0; margin-top: 2px; color: color-mix(in oklab, var(--warn), #000 var(--ink)); }
    .close {
      all: unset; display: grid; place-items: center; flex-shrink: 0; width: 20px; height: 20px;
      border-radius: 5px; color: var(--muted); cursor: pointer;
    }
    .close:hover { background: var(--panel-2); }
    .capture {
      bottom: 16px; right: 16px; display: flex; align-items: center; gap: 8px;
      width: max-content; max-width: min(360px, calc(100vw - 32px)); padding: 9px 10px 9px 12px;
    }
    .capture .go {
      all: unset; flex-shrink: 0; padding: 4px 10px; border-radius: 6px; cursor: pointer;
      background: var(--accent); color: #00100a; font-weight: 600;
    }
    .capture .go:disabled { cursor: default; background: var(--panel-2); color: var(--muted); }
    .capture .later {
      all: unset; flex-shrink: 0; padding: 4px 8px; border-radius: 6px;
      color: var(--muted); cursor: pointer;
    }
    .capture .later:hover { background: var(--panel-2); color: var(--text); }
  `;

  const MESSAGE_MS = 8000;
  const CAPTURE_MS = 12000;

  let shadowHost = null;
  let shadowRoot = null;

  const systemLight = window.matchMedia('(prefers-color-scheme: light)');
  const isLight = () => (theme === 'system' ? systemLight.matches : theme === 'light');

  /** A top-level control with the current theme. */
  function control(tag, className) {
    const el = document.createElement(tag);
    el.className = `ws ${className}`;
    el.classList.toggle('light', isLight());
    return el;
  }

  function applyTheme() {
    for (const el of shadowRoot?.querySelectorAll('.ws') || []) {
      el.classList.toggle('light', isLight());
    }
  }
  systemLight.addEventListener('change', applyTheme);

  function ensureShadowRoot() {
    if (shadowRoot && shadowHost.isConnected) return shadowRoot;
    if (!shadowHost) {
      shadowHost = document.createElement('div');
      shadowHost.style.cssText =
        'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
      shadowRoot = shadowHost.attachShadow({ mode: 'closed' });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(STYLES);
      shadowRoot.adoptedStyleSheets = [sheet];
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
    const btn = control('button', 'fill');
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Fill with Weavestream');
    btn.title = 'Fill with Weavestream';
    btn.append(brandMark(12));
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
      if (showButton === null) {
        showButton = Boolean(res.ok && res.showButton);
        theme = res.theme || theme;
        captureLogins = res.ok ? res.captureLogins !== false : true;
      }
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

  async function revealWithReason({ companyId, id, updatedAt, companyName, name }) {
    const msg = { type: 'reveal', companyId, id, updatedAt };
    const res = await send(msg);
    if (res.ok || res.code !== 'ReasonRequired') return res;
    // Chrome's own dialog, because the page can read what is typed into a form
    // of ours. Chrome blocks it in a frame from another site.
    const entry = [name, companyName].filter(Boolean).join(' · ');
    const reason = window.prompt(
      `Weavestream: why do you need the password of "${entry}"? The audit log keeps your answer.`,
    );
    if (reason && reason.trim()) return send({ ...msg, reason });
    return {
      ok: false,
      error:
        window.top === window
          ? 'No reason given. Nothing was filled.'
          : 'This login needs a reason. Fill it from the toolbar button.',
    };
  }

  async function fillFromMatch(match, login) {
    const gone = () => flashMessage('The login form changed. The password was not filled. Try again.');
    if (!isSameLogin(login)) return gone();
    if (!login.pw) {
      if (!match.username) return flashMessage('This login has no username.');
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
      removeMessage();
      const res = await send({ type: 'matchForPage' });
      if (!res.ok) return flashMessage(res.error || 'Could not reach Weavestream.');
      const { matches, truncated } = res;
      const more = truncated ? 'More logins can match. Search in the toolbar button.' : '';
      if (!matches.length) {
        return flashMessage(more || 'No Weavestream login is saved for this site.');
      }
      if (res.autoFill) return await fillFromMatch(matches[0], login);
      showPicker(field, login, matches, more);
    } finally {
      busy = false;
    }
  }

  function showPicker(field, login, matches, note) {
    removePicker();
    const box = control('div', 'picker');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Choose a Weavestream login');
    box.tabIndex = -1;
    const line = (className, text) => {
      const el = document.createElement('div');
      el.className = className;
      el.textContent = text;
      return el;
    };
    const head = line('head', '');
    head.append(brandMark(14), 'Choose a login');
    box.append(head);
    const rows = matches.map((m) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'row';
      const lines = document.createElement('div');
      lines.className = 'lines';
      lines.append(line('first', m.name || '(unnamed)'), line('', m.companyName || ''));
      if (m.username) lines.append(line('mono', m.username));
      // The saved address, so that a match on a shared address is visible.
      lines.append(line('mono', m.url || ''));
      row.append(companyMark(m.companyId, m.companyName), lines);
      row.addEventListener('click', (e) => {
        if (!isHonestClick(e, box)) return;
        removePicker();
        void fillFromMatch(m, login);
      });
      return row;
    });
    box.append(...rows);
    if (note) box.append(line('note', note));
    box.addEventListener('keydown', (e) => {
      const at = rows.indexOf(shadowRoot.activeElement);
      const to = { ArrowDown: at + 1, ArrowUp: Math.max(at, 0) - 1, Home: 0, End: -1 }[e.key];
      if (to === undefined && e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (to !== undefined) return rows.at(to % rows.length).focus();
      removePicker();
      field.focus();
    });

    ensureShadowRoot().appendChild(box);
    const at = field.getBoundingClientRect();
    const size = box.getBoundingClientRect();
    const fit = (value, max) => Math.max(8, Math.min(value, max - 8));
    box.style.top = `${fit(at.bottom + 4, window.innerHeight - size.height)}px`;
    box.style.left = `${fit(at.right - size.width, window.innerWidth - size.width)}px`;
    paintObserver.observe(box);
    // The box, not the first row: Enter must not fill what the user did not choose.
    box.focus({ preventScroll: true });
    setTimeout(() => document.addEventListener('click', closeOnOutsideClick, true), 0);
  }

  function closeOnOutsideClick(e) {
    // The closed root hides its inside: a click in the picker targets the host.
    if (e.target !== shadowHost) removePicker();
  }

  function removePicker() {
    document.removeEventListener('click', closeOnOutsideClick, true);
    if (!shadowRoot) return;
    for (const box of shadowRoot.querySelectorAll('.picker')) {
      paintObserver.unobserve(box);
      box.remove();
    }
  }

  let messageTimer = 0;
  function removeMessage() {
    clearTimeout(messageTimer);
    shadowRoot?.querySelector('.message')?.remove();
  }

  function flashMessage(text) {
    removeMessage();
    const el = control('div', 'message');
    el.setAttribute('role', 'alert');
    const body = document.createElement('div');
    body.className = 'lines';
    body.textContent = text;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'close';
    close.setAttribute('aria-label', 'Dismiss');
    close.append(icon('x', 12));
    close.addEventListener('click', removeMessage);
    el.append(icon('warn', 14), body, close);
    ensureShadowRoot().appendChild(el);
    messageTimer = setTimeout(removeMessage, MESSAGE_MS);
  }

  // ---- capture: offer to save or update after a sign-in ----

  const DISMISS_PREFIX = 'ws-capture-dismiss-';
  function dismissedForHost() {
    try {
      return sessionStorage.getItem(DISMISS_PREFIX + location.hostname) === '1';
    } catch {
      // Private windows refuse sessionStorage; the prompt simply stays.
      return false;
    }
  }
  function dismissForHost() {
    try {
      sessionStorage.setItem(DISMISS_PREFIX + location.hostname, '1');
    } catch {
      // Nothing to remember without sessionStorage.
    }
  }

  let captureTimer = 0;
  function removeCapturePrompt() {
    clearTimeout(captureTimer);
    const el = shadowRoot?.querySelector('.capture');
    if (el) paintObserver.unobserve(el);
    el?.remove();
  }

  function showCapturePrompt(action, entry, username, password) {
    removeCapturePrompt();
    const el = control('div', 'capture');
    el.setAttribute('role', 'status');
    const body = document.createElement('div');
    body.className = 'lines';
    body.textContent =
      action === 'save'
        ? 'Save this login to Weavestream?'
        : `Update the stored password for ${entry.name}?`;
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'go';
    go.textContent = action === 'save' ? 'Save' : 'Update';
    const later = document.createElement('button');
    later.type = 'button';
    later.className = 'later';
    later.textContent = 'Not now';
    later.addEventListener('click', () => {
      dismissForHost();
      removeCapturePrompt();
    });
    go.addEventListener('click', async (e) => {
      if (!isHonestClick(e, go)) return;
      go.disabled = true;
      const res = await send({
        type: 'captureCommit',
        action,
        username,
        password,
        companyId: entry ? entry.companyId : undefined,
        id: entry ? entry.id : undefined,
        updatedAt: entry ? entry.updatedAt : undefined,
      });
      removeCapturePrompt();
      flashMessage(
        res && res.ok
          ? action === 'save'
            ? 'Saved to Weavestream.'
            : 'Password updated.'
          : (res && res.error) || 'Could not save. Try again.',
      );
    });
    el.append(body, go, later);
    ensureShadowRoot().appendChild(el);
    paintObserver.observe(el);
    captureTimer = setTimeout(removeCapturePrompt, CAPTURE_MS);
  }

  let captureBusy = false;
  document.addEventListener(
    'submit',
    (e) => {
      if (!e.isTrusted || captureBusy || captureLogins === false || dismissedForHost()) return;
      const form = e.target;
      if (!(form instanceof HTMLFormElement)) return;
      const pw = Array.from(form.querySelectorAll('input[type="password"]')).find(
        (el) => isVisible(el) && isLoginPassword(el) && el.value !== '',
      );
      if (!pw) return;
      const user = findUsernameInput(pw);
      captureBusy = true;
      void (async () => {
        try {
          const res = await send({
            type: 'captureCandidate',
            username: user ? user.value : '',
            password: pw.value,
          });
          if (res && res.ok && (res.action === 'save' || res.action === 'update')) {
            showCapturePrompt(res.action, res.entry, user ? user.value : '', pw.value);
          }
        } finally {
          captureBusy = false;
        }
      })();
    },
    true,
  );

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
      ({ showButton, theme } = msg);
      if (msg.captureLogins !== undefined) captureLogins = msg.captureLogins;
      applyTheme();
      void scan();
    }
  });

  void scan();
})();

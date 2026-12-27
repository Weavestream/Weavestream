/**
 * Weavestream Autofill — popup logic.
 * Talks to the background service worker only; never touches the API directly.
 */

import { parseHttpUrl } from '../lib/match.js';
import { loadTheme } from '../ui/theme.js';
import { groupResults, lookAlikes, savedAddress, savedSite, siteLabel } from './results.js';

const { icon, brandMark, companyMark } = globalThis.WsParts;
const $ = (sel) => document.querySelector(sel);

const vaultEl = $('#vault');
const panelEl = $('#panel');
const searchEl = $('#search');
const resultsEl = $('#results');
const errorEl = $('#error');
const announceEl = $('#announce');

const MAX_ROWS = 100;
const DONE_MS = 2200;

let debounce = 0;
/** Number of the newest search. An older answer that arrives late is dropped. */
let latestSearch = 0;
let state = {};
/** The tab that was in front when the popup opened. Fill never goes elsewhere. */
let activeTab = null;
/** What "Show all" loaded so far, or null when it is off. */
let vault = null;
/** The entries for the open page: a promise of the worker's answer. */
let siteMatches = null;

// ---- small helpers ----

function h(tag, className, ...children) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children);
  return el;
}

function button(className, label, onClick) {
  const el = h('button', className, label);
  el.type = 'button';
  el.addEventListener('click', onClick);
  return el;
}

function iconButton(name, label, onClick) {
  const el = button('iconBtn', icon(name, 15), onClick);
  el.title = label;
  el.setAttribute('aria-label', label);
  return el;
}

async function send(msg) {
  try {
    return (await chrome.runtime.sendMessage(msg)) || { ok: false, error: 'Extension error.' };
  } catch {
    return { ok: false, error: 'Extension error. Close and open this window.' };
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Stays until the user dismisses it or starts the next action. */
function showError(text) {
  errorEl.replaceChildren(
    icon('warn', 14),
    h('span', '', text),
    iconButton('x', 'Dismiss', clearError),
  );
  errorEl.hidden = false;
}

function clearError() {
  errorEl.hidden = true;
  errorEl.replaceChildren();
}

function announce(text) {
  announceEl.textContent = '';
  requestAnimationFrame(() => (announceEl.textContent = text));
}

const entryName = (item) => item.name || '(unnamed)';
const entryTitle = (item) => [entryName(item), item.companyName].filter(Boolean).join(' · ');

// ---- questions, in place of the vault ----

/**
 * Show a question and wait for the answer. The answer is null when the user
 * cancels. `build` gets `answer` and returns the element to focus.
 */
function ask(build) {
  const back = document.activeElement;
  return new Promise((resolve) => {
    const answer = (value) => {
      document.removeEventListener('keydown', onKey);
      panelEl.hidden = true;
      panelEl.replaceChildren();
      vaultEl.hidden = false;
      if (back?.isConnected) back.focus();
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      // Otherwise Chrome closes the whole popup.
      e.preventDefault();
      answer(null);
    };
    document.addEventListener('keydown', onKey);
    vaultEl.hidden = true;
    panelEl.className = 'panel';
    const focus = build(answer);
    panelEl.hidden = false;
    focus.focus();
  });
}

function askSite(item, { site, ownSite }) {
  const saved = parseHttpUrl(item.url);
  let title = 'Different website';
  let warning = 'Only continue if you trust this site to receive the login.';
  if (ownSite) {
    title = 'Login form inside another page';
    warning = 'The form is at the saved website, but the page around it is not.';
  } else if (!saved) {
    title = 'No saved website';
    warning = `Weavestream cannot check this page for you. ${warning}`;
  }
  return ask((answer) => {
    const cancel = button('btn', 'Cancel', () => answer(null));
    const savedEl = h('dd', saved ? '' : 'none', saved ? saved.origin : 'No valid website is saved');
    panelEl.append(
      h('h1', '', icon('warn', 17), title),
      h('div', 'who', entryTitle(item)),
      h('dl', 'sites', h('dt', '', 'Saved for'), savedEl, h('dt', '', 'Will fill on'), h('dd', 'target', site)),
      h('p', 'muted', warning),
      h('div', 'actions', cancel, button('btn warn', 'Fill anyway', () => answer(true))),
    );
    return cancel;
  });
}

function askReason(item) {
  return ask((answer) => {
    const input = h('input', 'input');
    Object.assign(input, { id: 'reason', type: 'text', maxLength: 500, autocomplete: 'off' });
    const label = h('label', 'label', 'Why do you need this password?');
    label.htmlFor = 'reason';
    const go = h('button', 'btn primary', 'Continue');
    go.disabled = true;
    input.addEventListener('input', () => (go.disabled = !input.value.trim()));
    const form = h(
      'form',
      '',
      label,
      input,
      h('p', 'help', 'The audit log keeps your answer.'),
      h('div', 'actions', button('btn', 'Cancel', () => answer(null)), go),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (input.value.trim()) answer(input.value.trim());
    });
    panelEl.append(h('h1', '', 'Reason required'), h('div', 'who', entryTitle(item)), form);
    return input;
  });
}

const CANCELLED = { ok: false, cancelled: true };

/** Send a request that can need a reason; ask for one only when it does. */
async function sendWithReason(item, msg) {
  const res = await send(msg);
  if (res.ok || res.code !== 'ReasonRequired') return res;
  const reason = await askReason(item);
  return reason ? send({ ...msg, reason }) : CANCELLED;
}

// ---- actions of a row ----

async function requestFill(item, kind) {
  const msg = {
    type: 'fillTab',
    tabId: activeTab?.id,
    companyId: item.companyId,
    id: item.id,
    url: item.url,
    updatedAt: item.updatedAt,
    username: item.username,
    review: kind !== 'exact',
  };
  const res = await sendWithReason(item, msg);
  if (!res.ok || !res.needsConfirm) return res;
  if (!(await askSite(item, res))) return CANCELLED;
  // Consent counts only for the document that the user was asked about.
  const done = await sendWithReason(item, { ...msg, confirmedDocumentId: res.documentId });
  return done.needsConfirm ? { ok: false, error: 'The page changed. Try again.' } : done;
}

/** Copy, then say what was copied in place of the username. Never the value. */
async function copyWithNote(row, text, what) {
  if (!(await copyText(text))) return showError(`Could not copy the ${what}.`);
  const note = `${what[0].toUpperCase()}${what.slice(1)} copied`;
  row.sub.replaceChildren(`✓ ${note}`);
  row.sub.classList.add('done');
  row.sub.hidden = false;
  announce(note);
  clearTimeout(row.timer);
  row.timer = setTimeout(row.showUsername, DONE_MS);
}

async function reveal(item) {
  const res = await sendWithReason(item, {
    type: 'reveal', companyId: item.companyId, id: item.id, updatedAt: item.updatedAt,
  });
  if (res.ok) return res.password;
  if (!res.cancelled) showError(res.error || 'Could not get the password.');
  if (res.code === 'PasswordChanged') reload();
  return null;
}

function toggleSecret(row, password) {
  row.secret?.remove();
  row.secret = null;
  if (password === null) return;
  const hide = iconButton('eyeOff', 'Hide password', () => {
    toggleSecret(row, null);
    row.menuBtn.focus();
  });
  row.secret = h('div', 'secret', h('code', '', password), hide);
  row.el.append(row.secret);
  row.secret.scrollIntoView({ block: 'nearest' });
  hide.focus();
}

function menuItems(item, row) {
  const items = [];
  if (item.username) {
    items.push(['user', 'Copy username', () => copyWithNote(row, item.username, 'username')]);
  }
  items.push(['copy', 'Copy password', async () => {
    const password = await reveal(item);
    if (password !== null) await copyWithNote(row, password, 'password');
  }]);
  if (item.hasTotp) {
    items.push(['clock', 'Copy TOTP code', async () => {
      const res = await send({ type: 'totp', companyId: item.companyId, id: item.id });
      if (!res.ok) return showError(res.error || 'Could not get the TOTP code.');
      return copyWithNote(row, res.code, 'TOTP code');
    }]);
  }
  items.push(
    row.secret
      ? ['eyeOff', 'Hide password', () => toggleSecret(row, null)]
      : ['eye', 'Show password', async () => {
          const password = await reveal(item);
          if (password !== null) toggleSecret(row, password);
        }],
    ['external', 'Open in Weavestream', () =>
      chrome.tabs.create({
        url: `${state.serverUrl}/admin/companies/${item.companyId}/passwords/${item.id}`,
      })],
  );
  return items;
}

let actionRunning = false;

/** One action at a time in the whole list, because there is one place for a question. */
async function runAction(row, action) {
  if (actionRunning) return;
  actionRunning = true;
  row.setBusy(true);
  clearError();
  try {
    await action();
  } finally {
    actionRunning = false;
    row.setBusy(false);
  }
}

// ---- row menu ----

let closeMenu = () => {};

function openMenu(anchor, items, run) {
  closeMenu();
  const menu = h('div', 'menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', anchor.getAttribute('aria-label'));
  const close = (refocus) => {
    closeMenu = () => {};
    menu.remove();
    anchor.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', onOutside);
    resultsEl.removeEventListener('scroll', onScroll);
    if (refocus) anchor.focus();
  };
  const onOutside = (e) => {
    if (!menu.contains(e.target) && !anchor.contains(e.target)) close(false);
  };
  const onScroll = () => close(false);
  for (const [iconName, label, action] of items) {
    const el = button('', icon(iconName, 14), () => {
      // Back to the row first: a question takes the focus from there.
      close(true);
      void run(action);
    });
    el.append(label);
    el.setAttribute('role', 'menuitem');
    el.tabIndex = -1;
    menu.append(el);
  }
  menu.addEventListener('keydown', (e) => {
    const all = Array.from(menu.children);
    const at = all.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
    if (to !== undefined) all.at(to % all.length).focus();
    else if (e.key === 'Escape' || e.key === 'Tab') close(true);
    // Tab goes on from the button. Escape must not close the popup.
    if (to !== undefined || e.key === 'Escape') e.preventDefault();
  });
  document.body.append(menu);
  const at = anchor.getBoundingClientRect();
  const below = at.bottom + 4;
  const fits = below + menu.offsetHeight <= window.innerHeight - 6;
  menu.style.top = `${fits ? below : Math.max(6, at.top - 4 - menu.offsetHeight)}px`;
  menu.style.left = `${at.right - menu.offsetWidth}px`;
  anchor.setAttribute('aria-expanded', 'true');
  document.addEventListener('mousedown', onOutside);
  resultsEl.addEventListener('scroll', onScroll);
  closeMenu = close;
  menu.firstElementChild.focus();
}

// ---- list ----

/** A text on one line. The full text is in the tooltip and in the page. */
function line(className, text) {
  const el = h('div', className, text);
  el.title = text;
  return el;
}

function renderRow({ item, kind }, alike) {
  const allCompanies = !state.companyId;
  const page = siteLabel(activeTab?.url);
  const el = h('li', 'row');
  const lines = h('div', 'lines');
  lines.append(line('first', entryName(item)));
  // Many customers have an entry with the same name.
  if (allCompanies) {
    el.append(companyMark(item.companyId, item.companyName));
    lines.append(line('', item.companyName || ''));
  }
  const sub = h('div', 'sub mono');
  lines.append(sub);
  if (kind !== 'exact' || alike) {
    const saved = alike ? savedAddress(item) : savedSite(item);
    lines.append(line(page && kind !== 'exact' ? 'mono other' : 'mono', saved || 'No saved website'));
  }
  el.append(lines);

  const row = { el, sub, secret: null, timer: 0 };
  row.showUsername = () => {
    sub.classList.remove('done');
    sub.textContent = item.username || '';
    sub.title = item.username || '';
    sub.hidden = !item.username;
  };
  row.showUsername();

  let fillBtn = null;
  // Without a web page in front there is nothing to fill.
  if (page) {
    const label = kind === 'exact' ? 'Fill' : 'Review';
    fillBtn = button(kind === 'exact' ? 'btn primary' : 'btn', label, () =>
      runAction(row, async () => {
        const res = await requestFill(item, kind);
        if (res.ok) {
          fillBtn.textContent = '✓ Filled';
          announce('Filled');
          setTimeout(() => (fillBtn.textContent = label), DONE_MS);
          return;
        }
        if (!res.cancelled) showError(res.error || 'Could not fill.');
        // The rows are out of date, so load them again.
        if (res.code === 'PasswordChanged') reload();
      }),
    );
    fillBtn.setAttribute('aria-description', entryTitle(item));
    el.append(fillBtn);
  }
  row.menuBtn = iconButton('dots', `More actions for ${entryTitle(item)}`, () => {
    if (row.menuBtn.getAttribute('aria-expanded') === 'true') return closeMenu(true);
    return openMenu(row.menuBtn, menuItems(item, row), (action) => runAction(row, action));
  });
  row.menuBtn.title = 'More actions';
  row.menuBtn.setAttribute('aria-haspopup', 'menu');
  row.menuBtn.setAttribute('aria-expanded', 'false');
  // `disabled` would drop the focus. `runAction` ignores the clicks.
  row.setBusy = (busy) => {
    for (const el of [fillBtn, row.menuBtn]) el?.setAttribute('aria-disabled', String(busy));
  };
  el.append(row.menuBtn);
  return el;
}

const group = (head, rows, alike) => [
  h('h2', 'groupHead', ...head),
  h('ul', 'rows', ...rows.map((row) => renderRow(row, alike.has(row)))),
];

function blank(title, text, ...more) {
  return h('div', 'blank', h('strong', '', title), text, ...more);
}

function render(query, site, found) {
  const page = siteLabel(activeTab?.url);
  const { here, other } = groupResults(query, site, found);
  const max = vault ? Infinity : MAX_ROWS;
  const shownHere = here.slice(0, max);
  const shownOther = other.slice(0, max - shownHere.length);
  const alike = lookAlikes([...shownHere, ...shownOther]);
  const nodes = [];
  if (shownHere.length) nodes.push(...group(['For this site', h('strong', '', page)], shownHere, alike));
  if (shownOther.length) {
    const head = page ? 'Other websites' : vault ? 'All logins' : 'Search results';
    nodes.push(...group([head], shownOther, alike));
  }

  const cut = shownHere.length + shownOther.length < here.length + other.length;
  // The search text is also compared with the list for this page, so both count.
  const more = cut || site.truncated || Boolean(found?.truncated);
  if (vault) {
    if (vault.truncated) nodes.push(footer('Show more', loadMore));
    else if (!nodes.length) nodes.push(blank('No logins to show', 'Your key cannot see any logins in this scope.'));
  } else if (!nodes.length && !more) {
    const tip = 'Search by name, username or website.';
    if (query) nodes.push(blank(`No logins found for “${query}”`, tip));
    else if (page) nodes.push(blank('No logins found for this site', 'Search the vault to find another login.'));
    else nodes.push(blank('Search your vault', tip));
  } else if (more) {
    const what = cut || found?.truncated
      ? 'More logins match. Type more to narrow the list.'
      : 'More logins can match this site. Search by name to find them.';
    nodes.push(h('div', 'note', what));
  }
  if (!vault) nodes.push(footer('Show all logins', showAll));
  closeMenu();
  resultsEl.replaceChildren(...nodes);
  resultsEl.scrollTop = 0;
}

const footer = (label, action) => h('div', 'more', button('btn', label, action));

function showAll() {
  clearTimeout(debounce);
  searchEl.value = '';
  vault = { items: [], kinds: [], truncated: true };
  return loadMore();
}

/** Get the next part of the vault and add it to the list. */
async function loadMore(e) {
  // A search has started, and the old button is still there until it ends.
  if (!vault) return;
  if (e) e.currentTarget.disabled = true;
  const search = ++latestSearch;
  const top = resultsEl.scrollTop;
  const from = vault;
  const last = from.items.at(-1);
  // Each part starts with the last entry of the one before. When it does not,
  // the vault changed and an entry could be missing, so start again.
  const offset = last ? from.items.length - 1 : 0;
  const [site, part] = await Promise.all([
    getSite(),
    send({ type: 'listAll', offset, pageUrl: activeTab?.url }),
  ]);
  if (search !== latestSearch) return;
  if (!part.ok) return showFailure(part);
  if (last && part.items[0]?.id !== last.id) return showAll();
  vault = {
    items: [...from.items.slice(0, offset), ...part.items],
    kinds: [...from.kinds.slice(0, offset), ...part.kinds],
    truncated: part.truncated,
  };
  render('', site.ok ? site : NO_SITE, vault);
  if (last) resultsEl.scrollTop = top;
  // The button that had the focus is gone.
  resultsEl.focus({ preventScroll: true });
}

function showFailure({ error }) {
  resultsEl.replaceChildren(
    blank('Could not load logins', error || 'Try again.', h('div', '', button('btn', 'Try again', reload))),
  );
}

async function loadSite() {
  if (!siteLabel(activeTab?.url)) return { ok: true, items: [], kinds: [] };
  const res = await send({ type: 'matchForTab', url: activeTab.url });
  return { ...res, items: res.matches };
}

/** Stands in for a page list that did not load: it can miss entries. */
const NO_SITE = { items: [], kinds: [], truncated: true };

/** The page list, loaded once. A failure is not kept, so the next search tries again. */
async function getSite() {
  siteMatches ??= loadSite();
  const mine = siteMatches;
  const res = await mine;
  if (!res.ok && siteMatches === mine) siteMatches = null;
  return res;
}

async function runSearch() {
  const search = ++latestSearch;
  vault = null;
  const query = searchEl.value.trim();
  const [site, found] = await Promise.all([
    getSite(),
    query ? send({ type: 'search', q: query, pageUrl: activeTab?.url }) : null,
  ]);
  if (search !== latestSearch) return;
  // A search result is of use without the page list, not the other way round.
  const needed = found || site;
  if (needed.ok) render(query, site.ok ? site : NO_SITE, found);
  else showFailure(needed);
}

function reload() {
  siteMatches = null;
  void (vault ? showAll() : runSearch());
}

// ---- start ----

searchEl.addEventListener('input', () => {
  clearTimeout(debounce);
  debounce = setTimeout(runSearch, 200);
});
$('#openOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());

$('#mark').append(brandMark(20));
$('#openOptions').append(icon('gear', 16));
$('.searchBox').prepend(icon('search', 15));

(async () => {
  await loadTheme();
  state = await send({ type: 'getState' });
  if (!state.ok || !state.configured) {
    panelEl.className = 'panel setup';
    panelEl.append(
      brandMark(34),
      h('h1', '', 'Connect to Weavestream'),
      h('p', 'muted', state.ok ? 'Add your server and an API key to fill logins from your vault.' : state.error),
      button('btn primary', 'Open settings', () => chrome.runtime.openOptionsPage()),
    );
    panelEl.hidden = false;
    return;
  }
  // Only a limit is worth a line. All companies is the normal case.
  if (state.companyId) {
    const scope = `Only ${state.companyName || 'the selected company'}`;
    $('#scope').append(icon('building', 14), h('span', '', scope));
    $('#scope').hidden = false;
  }
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  vaultEl.hidden = false;
  void runSearch();
})();

/**
 * Weavestream Autofill — settings page.
 * Two states: a form that tests and stores the connection, and a summary with
 * the preferences. Uses the same API client as the background worker.
 */

import { WeavestreamApi, normalizeOrigin, isValidApiKeyFormat } from '../lib/api.js';
import { forgetOldKeys, openApiKey, sealApiKey } from '../lib/key-store.js';
import { applyTheme, loadTheme } from '../ui/theme.js';

const { icon, brandMark } = globalThis.WsParts;
const $ = (sel) => document.querySelector(sel);

const summaryEl = $('#summary');
const connectEl = $('#connect');
const prefsEl = $('#prefs');
const serverEl = $('#serverUrl');
const keyEl = $('#apiKey');
const toggleKeyBtn = $('#toggleKey');
const testBtn = $('#testBtn');
const connectBtn = $('#connectBtn');
const removeBtn = $('#removeBtn');
const companyEl = $('#company');
const companyListEl = $('#companyList');
const showButtonEl = $('#showButton');
const matchSubdomainsEl = $('#matchSubdomains');
const themeEl = $('#theme');
const accentEl = $('#accent');
const saveBtn = $('#saveBtn');
const cancelBtn = $('#cancelBtn');

const ALL = { id: '', name: 'All visible companies' };

/** The settings as stored. A stored key belongs to its server only. */
let saved = {};
/** Why the stored key cannot be used, or ''. */
let keyError = '';
/** Every company that the key can see, or null when that is not known. */
let companies = null;
/** The scope that the form shows. */
let scope = ALL;

function setResult(el, text, ok) {
  el.textContent = text;
  el.classList.toggle('ok', ok === true);
  el.classList.toggle('bad', ok === false);
}

/** Run an action with its buttons off, also when it fails. */
async function whileBusy(buttons, action) {
  for (const b of buttons) b.disabled = true;
  try {
    return await action();
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

const pattern = (origin) => ({ origins: [`${origin}/*`] });

// ---- connection ----

/**
 * One at a time over all settings tabs. The encryption key and the encrypted
 * API key are stored in 2 places, and a cleanup in between would split them.
 */
const changeKey = (action) => navigator.locks.request('api-key', action);

async function readSaved() {
  const s = await chrome.storage.local.get([
    'serverUrl', 'apiKey', 'companyId', 'companyName', 'showButton', 'matchSubdomains', 'theme', 'accent',
  ]);
  const serverUrl = s.serverUrl || '';
  let apiKey = '';
  keyError = '';
  try {
    apiKey = await openApiKey(s.apiKey, serverUrl);
  } catch (err) {
    keyError = err.message;
  }
  saved = {
    serverUrl,
    apiKey,
    companyId: s.companyId || '',
    companyName: s.companyName || '',
    showButton: s.showButton !== false,
    matchSubdomains: s.matchSubdomains === true,
    theme: s.theme || 'system',
    accent: s.accent || 'lime',
  };
}

function setStatus(text, ok, detail = '') {
  setResult($('#status'), text, ok);
  $('#statusDetail').textContent = detail;
  $('#statusDetail').hidden = !detail;
}

/**
 * A scope that is gone is reported and kept: dropping it would silently widen
 * the scope to every company.
 */
function showScopeHelp() {
  const gone = companies && scope.id && !companies.some((c) => c.id === scope.id);
  setResult(
    $('#companyHelp'),
    gone
      ? 'The selected company is not available. Choose another scope.'
      : 'Applies to suggestions and vault searches.',
    gone ? false : undefined,
  );
}

/** The popup names the company of a limited scope, so keep that name current. */
async function followRename() {
  const now = companies.find((c) => c.id === saved.companyId);
  if (!now || now.name === saved.companyName) return;
  await chrome.storage.local.set({ companyName: now.name });
  saved.companyName = now.name;
  if (scope.id !== now.id) return;
  scope = { id: now.id, name: now.name };
  // Not while the user types in the picker.
  if (companyListEl.hidden) companyEl.value = now.name;
}

/** `ask`: a click by the user, so Chrome may show its permission question. */
async function checkConnection(ask) {
  setStatus('Checking…');
  const { serverUrl, apiKey } = saved;
  try {
    const granted = ask
      ? await chrome.permissions.request(pattern(serverUrl))
      : await chrome.permissions.contains(pattern(serverUrl));
    if (!granted) {
      const how = ask ? '' : ' Select Test connection to allow it.';
      return setStatus('Not connected', false, `Chrome does not allow access to ${serverUrl}.${how}`);
    }
    const list = await new WeavestreamApi(serverUrl, apiKey).listCompanies();
    // The connection can change while the server answers.
    if (serverUrl !== saved.serverUrl || apiKey !== saved.apiKey) return undefined;
    companies = list;
    await followRename();
    showScopeHelp();
    return setStatus('Connected', true);
  } catch (err) {
    return setStatus('Not connected', false, err.message);
  }
}

async function connect() {
  const result = $('#connectResult');
  const fail = (text) => setResult(result, text, false);
  const origin = normalizeOrigin(serverEl.value);
  if (!origin) return fail('Enter an https:// address. http:// works only for localhost.');
  const typed = keyEl.value.trim();
  // Stops a mistyped address from getting the key of the real server.
  if (saved.apiKey && origin !== saved.serverUrl && (!typed || typed === saved.apiKey)) {
    return fail('The server changed. Enter an API key from the new server.');
  }
  const apiKey = typed || saved.apiKey;
  if (!isValidApiKeyFormat(apiKey)) return fail('Enter an API key. It starts with ws_.');

  setResult(result, 'Testing…');
  // First, while Chrome still counts this as the user's click.
  if (!(await chrome.permissions.request(pattern(origin)))) {
    return fail(`Chrome does not allow access to ${origin}.`);
  }
  let list;
  try {
    list = await new WeavestreamApi(origin, apiKey).listCompanies();
  } catch (err) {
    return fail(err.message);
  }

  const oldOrigin = saved.serverUrl;
  // Keep the key away from content scripts before it is stored, not after.
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await changeKey(async () => {
    const sealed = await sealApiKey(apiKey, origin);
    await chrome.storage.local.set({
      serverUrl: origin,
      apiKey: sealed,
      // A company belongs to its server.
      ...(oldOrigin === origin ? {} : { companyId: '', companyName: '' }),
    });
    // Leftovers open nothing that is still stored, so a failure here is harmless.
    await forgetOldKeys(sealed.id).catch(() => {});
  });
  // Asks Chrome not to clear the encryption key when the disk is full.
  await navigator.storage.persist().catch(() => {});
  // The old server is not used any more, so give its access back.
  if (oldOrigin && oldOrigin !== origin) await chrome.permissions.remove(pattern(oldOrigin));
  await readSaved();
  companies = list;
  await followRename();
  setStatus('Connected', true);
  return showSettings();
}

async function removeConnection() {
  const { serverUrl } = saved;
  await changeKey(async () => {
    await chrome.storage.local.remove(['serverUrl', 'apiKey', 'companyId', 'companyName']);
    await forgetOldKeys().catch(() => {}); // The API key itself is gone already.
  });
  await chrome.permissions.remove(pattern(serverUrl));
  await readSaved();
  companies = null;
  showConnect();
}

// ---- which state the page shows ----

function showKeysLink() {
  const origin = normalizeOrigin(serverEl.value);
  const link = $('#keysLink');
  if (origin) link.href = `${origin}/me?tab=api-keys`;
  else link.removeAttribute('href');
  $('#keysHint').hidden = Boolean(origin);
}

function disarmRemove() {
  removeBtn.dataset.armed = '';
  removeBtn.textContent = 'Remove connection';
}

function showConnect() {
  const change = Boolean(saved.apiKey);
  $('#title').textContent = change ? 'Autofill settings' : 'Connect to Weavestream';
  $('#connectTitle').textContent = change ? 'Change connection' : 'Connection';
  serverEl.value = saved.serverUrl;
  keyEl.value = '';
  keyEl.type = 'password';
  toggleKeyBtn.textContent = 'Show';
  $('#keepKey').hidden = !change;
  $('#cancelConnect').hidden = !change;
  // Also for a key that cannot be read.
  removeBtn.hidden = !change && !keyError;
  disarmRemove();
  setResult($('#connectResult'), keyError, keyError ? false : undefined);
  showKeysLink();
  summaryEl.hidden = true;
  prefsEl.hidden = true;
  connectEl.hidden = false;
  serverEl.focus();
}

function showSettings() {
  $('#title').textContent = 'Autofill settings';
  $('#server').textContent = saved.serverUrl;
  keyEl.value = '';
  connectEl.hidden = true;
  summaryEl.hidden = false;
  prefsEl.hidden = false;
  showPrefs();
}

// ---- preferences ----

function showPrefs() {
  scope = saved.companyId
    ? { id: saved.companyId, name: saved.companyName || 'Selected company' }
    : ALL;
  companyEl.value = scope.name;
  showButtonEl.checked = saved.showButton;
  matchSubdomainsEl.checked = saved.matchSubdomains;
  themeEl.value = saved.theme;
  accentEl.value = saved.accent;
  prefsChanged();
}

const formPrefs = () => ({
  companyId: scope.id,
  companyName: scope.id ? scope.name : '',
  showButton: showButtonEl.checked,
  matchSubdomains: matchSubdomainsEl.checked,
  theme: themeEl.value,
  accent: accentEl.value,
});

function prefsChanged() {
  const prefs = formPrefs();
  applyTheme(prefs);
  showScopeHelp();
  // The name follows the id, and a rename on the server is not a change here.
  const dirty = Object.keys(prefs).some((k) => k !== 'companyName' && prefs[k] !== saved[k]);
  saveBtn.disabled = !dirty;
  cancelBtn.disabled = !dirty;
  if (dirty) setResult($('#saveResult'), '');
}

async function savePrefs() {
  let ok = true;
  try {
    await chrome.storage.local.set(formPrefs());
    await readSaved();
  } catch {
    ok = false;
  }
  // Clears the old message, so the new one comes after it.
  prefsChanged();
  setResult($('#saveResult'), ok ? 'Saved' : 'Could not save. Try again.', ok);
}

// ---- company picker ----

let options = [];
let active = -1;

function setActive(index) {
  active = index;
  Array.from(companyListEl.children).forEach((el, i) => {
    el.setAttribute('aria-selected', String(i === active));
    if (i === active) el.scrollIntoView({ block: 'nearest' });
  });
  if (options[active]) companyEl.setAttribute('aria-activedescendant', `company-${active}`);
  else companyEl.removeAttribute('aria-activedescendant');
}

function openCompanies(filter) {
  const text = filter.trim().toLowerCase();
  options = [ALL, ...(companies || [])].filter((c) => c.name.toLowerCase().includes(text));
  const items = options.map((c, i) => {
    const li = document.createElement('li');
    li.id = `company-${i}`;
    li.setAttribute('role', 'option');
    li.textContent = c.name;
    // `mousedown`, so that the field does not lose the focus first.
    li.addEventListener('mousedown', (e) => {
      e.preventDefault();
      pickCompany(c);
    });
    return li;
  });
  if (!companies || !options.length) {
    const li = document.createElement('li');
    li.className = 'none';
    li.textContent = companies ? 'No company found' : 'The company list is not loaded. Test the connection.';
    items.push(li);
  }
  companyListEl.replaceChildren(...items);
  companyListEl.hidden = false;
  companyEl.setAttribute('aria-expanded', 'true');
  setActive(text ? (options.length ? 0 : -1) : options.findIndex((c) => c.id === scope.id));
}

/** Close the list. Text that was typed but not picked does not count. */
function closeCompanies() {
  companyListEl.hidden = true;
  companyEl.setAttribute('aria-expanded', 'false');
  companyEl.removeAttribute('aria-activedescendant');
  companyEl.value = scope.name;
}

function pickCompany(company) {
  scope = { id: company.id, name: company.name };
  closeCompanies();
  prefsChanged();
}

companyEl.addEventListener('click', () => {
  if (!companyListEl.hidden) return;
  companyEl.select();
  openCompanies('');
});
companyEl.addEventListener('input', () => openCompanies(companyEl.value));
companyEl.addEventListener('blur', closeCompanies);
companyEl.addEventListener('keydown', (e) => {
  const open = !companyListEl.hidden;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!open) return openCompanies('');
    if (options.length) {
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((Math.max(active, step < 0 ? 0 : -1) + step + options.length) % options.length);
    }
  } else if (e.key === 'Enter' && open) {
    e.preventDefault();
    if (options[active]) pickCompany(options[active]);
  } else if (e.key === 'Escape' && open) {
    e.preventDefault();
    closeCompanies();
  }
  return undefined;
});

// ---- events ----

testBtn.addEventListener('click', () => whileBusy([testBtn], () => checkConnection(true)));
$('#changeBtn').addEventListener('click', showConnect);
$('#cancelConnect').addEventListener('click', showSettings);
connectEl.addEventListener('submit', (e) => {
  e.preventDefault();
  // Also Cancel and the fields: a cancelled attempt must not replace the key.
  void whileBusy([connectBtn, removeBtn, $('#cancelConnect'), serverEl, keyEl], async () => {
    try {
      await connect();
    } catch {
      setResult($('#connectResult'), 'Could not save the connection. Try again.', false);
    }
  });
});
// The key is shown only once in Weavestream, so one click does not remove it.
removeBtn.addEventListener('click', () => {
  if (removeBtn.dataset.armed) return void whileBusy([connectBtn, removeBtn], removeConnection);
  removeBtn.dataset.armed = 'yes';
  removeBtn.textContent = 'Remove the key from this browser?';
  return undefined;
});
removeBtn.addEventListener('blur', disarmRemove);
serverEl.addEventListener('input', showKeysLink);
toggleKeyBtn.addEventListener('click', () => {
  const showing = keyEl.type === 'text';
  keyEl.type = showing ? 'password' : 'text';
  toggleKeyBtn.textContent = showing ? 'Show' : 'Hide';
});
prefsEl.addEventListener('change', prefsChanged);
prefsEl.addEventListener('submit', (e) => {
  e.preventDefault();
  void savePrefs();
});
cancelBtn.addEventListener('click', showPrefs);

$('#mark').append(brandMark(20));
$('#noticeIcon').append(icon('warn', 14));

(async () => {
  await loadTheme();
  await readSaved();
  if (!saved.serverUrl || !saved.apiKey) return showConnect();
  showSettings();
  return checkConnection(false);
})();

/**
 * Weavestream Autofill — options page.
 * Stores server URL + API key in chrome.storage.local and lets the user
 * pick the company scope. Company list is fetched through the same API
 * client the background worker uses.
 */

import { WeavestreamApi, normalizeOrigin, isValidApiKeyFormat } from '../lib/api.js';

const $ = (sel) => document.querySelector(sel);

const serverEl = $('#serverUrl');
const keyEl = $('#apiKey');
const toggleKeyBtn = $('#toggleKey');
const testBtn = $('#testBtn');
const testResult = $('#testResult');
const companySelect = $('#companySelect');
const showButtonEl = $('#showButton');
const matchSubdomainsEl = $('#matchSubdomains');
const saveBtn = $('#saveBtn');
const saveResult = $('#saveResult');

function setResult(el, text, ok) {
  el.textContent = text;
  el.style.color = ok ? '#86efac' : '#fca5a5';
}

toggleKeyBtn.addEventListener('click', () => {
  const showing = keyEl.type === 'text';
  keyEl.type = showing ? 'password' : 'text';
  toggleKeyBtn.textContent = showing ? 'Show' : 'Hide';
});

async function hasOriginPermission(origin) {
  if (!origin) return false;
  return chrome.permissions.contains({ origins: [`${origin}/*`] });
}

async function requestOriginPermission(origin) {
  if (!origin) return false;
  return chrome.permissions.request({ origins: [`${origin}/*`] });
}

/** The server and key as stored. A stored key belongs to its server only. */
let saved = { origin: '', apiKey: '' };

/** Stops a mistyped address from getting the key of the real server. */
function isKeyOfOtherServer(origin, apiKey) {
  return Boolean(saved.apiKey) && apiKey === saved.apiKey && origin !== saved.origin;
}
const OTHER_SERVER = 'The server changed. Enter an API key from the new server.';

function addCompanyOption(id, name) {
  const opt = document.createElement('option');
  opt.value = id;
  opt.textContent = name;
  companySelect.appendChild(opt);
}

/** Fill the scope list. A selected company that is gone is reported, not dropped silently. */
function showCompanies(companies) {
  const selected = companySelect.value;
  const selectedName = companySelect.selectedOptions[0]?.textContent || '';
  companySelect.replaceChildren();
  addCompanyOption('', 'All visible companies (search everywhere)');
  for (const c of companies) addCompanyOption(c.id, c.name);
  if (!selected) return;
  if (!companies.some((c) => c.id === selected)) {
    addCompanyOption(selected, selectedName);
    setResult(testResult, 'The selected company is not available. Pick another scope.', false);
  }
  companySelect.value = selected;
}

async function loadCompaniesIntoSelect() {
  const api = new WeavestreamApi(serverEl.value, keyEl.value);
  if (!api.configured) return;
  if (!(await hasOriginPermission(api.origin))) {
    setResult(testResult, `Grant access to ${api.origin} by clicking Test connection or Save settings.`, false);
    return;
  }
  try {
    showCompanies(await api.listCompanies());
  } catch (err) {
    setResult(testResult, `Could not load companies: ${err.message}`, false);
  }
}

testBtn.addEventListener('click', async () => {
  setResult(testResult, 'Testing…', true);
  const api = new WeavestreamApi(serverEl.value, keyEl.value);
  if (!api.configured) {
    setResult(testResult, 'Enter a valid https:// server URL (or http://localhost) and an API key.', false);
    return;
  }
  if (!isValidApiKeyFormat(api.apiKey)) {
    setResult(testResult, 'Invalid API key format (expected ws_<18-hex>_<secret>).', false);
    return;
  }
  if (isKeyOfOtherServer(api.origin, api.apiKey)) {
    setResult(testResult, OTHER_SERVER, false);
    return;
  }
  const granted = await requestOriginPermission(api.origin);
  if (!granted) {
    setResult(testResult, `Permission denied for ${api.origin}.`, false);
    return;
  }
  try {
    const companies = await api.listCompanies();
    setResult(testResult, `Connected — ${companies.length} compan${companies.length === 1 ? 'y' : 'ies'} visible.`, true);
    showCompanies(companies);
  } catch (err) {
    setResult(testResult, err.message, false);
  }
});

saveBtn.addEventListener('click', async () => {
  const origin = normalizeOrigin(serverEl.value);
  if (!origin) {
    setResult(saveResult, 'Server URL must use https:// (http:// is allowed only for localhost).', false);
    return;
  }
  const apiKey = keyEl.value.trim();
  if (apiKey && !isValidApiKeyFormat(apiKey)) {
    setResult(saveResult, 'Invalid API key format (expected ws_<18-hex>_<secret>).', false);
    return;
  }
  if (isKeyOfOtherServer(origin, apiKey)) {
    setResult(saveResult, OTHER_SERVER, false);
    return;
  }
  if (apiKey) {
    const granted = await requestOriginPermission(origin);
    if (!granted) {
      setResult(saveResult, `Permission denied for ${origin}.`, false);
      return;
    }
  }
  const companyId = companySelect.value;
  let companyName = '';
  if (companyId) {
    const opt = companySelect.selectedOptions[0];
    companyName = opt ? opt.textContent : '';
  }
  const oldOrigin = saved.origin;
  // Keep the key away from content scripts before it is stored, not after.
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await chrome.storage.local.set({
    serverUrl: origin,
    apiKey,
    companyId,
    companyName,
    showButton: showButtonEl.checked,
    matchSubdomains: matchSubdomainsEl.checked,
  });
  saved = { origin, apiKey };
  setResult(saveResult, 'Saved.', true);
  setTimeout(() => setResult(saveResult, '', true), 2000);
  // The old server is not used any more, so give its access back.
  if (oldOrigin && oldOrigin !== origin) {
    await chrome.permissions.remove({ origins: [`${oldOrigin}/*`] });
  }
});

(async () => {
  const s = await chrome.storage.local.get([
    'serverUrl',
    'apiKey',
    'companyId',
    'companyName',
    'showButton',
    'matchSubdomains',
  ]);
  saved = { origin: s.serverUrl || '', apiKey: s.apiKey || '' };
  serverEl.value = s.serverUrl || '';
  keyEl.value = s.apiKey || '';
  showButtonEl.checked = s.showButton !== false;
  matchSubdomainsEl.checked = s.matchSubdomains === true;
  // Before the list loads: a failed load must not widen the scope on Save.
  if (s.companyId) {
    addCompanyOption(s.companyId, s.companyName || 'Selected company');
    companySelect.value = s.companyId;
  }
  if (s.serverUrl && s.apiKey) await loadCompaniesIntoSelect();
})();

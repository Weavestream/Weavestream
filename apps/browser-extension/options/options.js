/**
 * Weavestream Autofill — options page.
 * Stores server URL + API key in chrome.storage.local and lets the user
 * pick the company scope. Company list is fetched through the same API
 * client the background worker uses.
 */

import { WeaveApi, normalizeOrigin, isValidApiKeyFormat } from '../lib/api.js';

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

async function loadCompaniesIntoSelect(selectedId) {
  const api = new WeaveApi(serverEl.value, keyEl.value);
  if (!api.configured) return;
  if (!(await hasOriginPermission(api.origin))) {
    setResult(testResult, `Grant access to ${api.origin} by clicking Test connection or Save settings.`, false);
    return;
  }
  try {
    const companies = await api.listCompanies();
    // Preserve any already-chosen company even if the list call races.
    const current = companySelect.value;
    companySelect.innerHTML = '';
    const all = document.createElement('option');
    all.value = '';
    all.textContent = 'All visible companies (search everywhere)';
    companySelect.appendChild(all);
    for (const c of companies) {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = c.name;
      companySelect.appendChild(opt);
    }
    const keep = selectedId || current;
    if (keep && [...companySelect.options].some((o) => o.value === keep)) {
      companySelect.value = keep;
    }
  } catch (err) {
    setResult(testResult, `Could not load companies: ${err.message}`, false);
  }
}

testBtn.addEventListener('click', async () => {
  setResult(testResult, 'Testing…', true);
  const api = new WeaveApi(serverEl.value, keyEl.value);
  if (!api.configured) {
    setResult(testResult, 'Enter a valid https:// server URL (or http://localhost) and an API key.', false);
    return;
  }
  if (!isValidApiKeyFormat(api.apiKey)) {
    setResult(testResult, 'Invalid API key format (expected ws_<18-hex>_<secret>).', false);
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
    await loadCompaniesIntoSelect(companySelect.value);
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
  await chrome.storage.local.set({
    serverUrl: origin,
    apiKey,
    companyId,
    companyName,
    showButton: showButtonEl.checked,
    matchSubdomains: matchSubdomainsEl.checked,
  });
  setResult(saveResult, 'Saved.', true);
  setTimeout(() => setResult(saveResult, '', true), 2000);
});

(async () => {
  const s = await chrome.storage.local.get([
    'serverUrl',
    'apiKey',
    'companyId',
    'showButton',
    'matchSubdomains',
  ]);
  serverEl.value = s.serverUrl || '';
  keyEl.value = s.apiKey || '';
  showButtonEl.checked = s.showButton !== false;
  matchSubdomainsEl.checked = s.matchSubdomains !== false;
  if (s.serverUrl && s.apiKey) await loadCompaniesIntoSelect(s.companyId || '');
})();
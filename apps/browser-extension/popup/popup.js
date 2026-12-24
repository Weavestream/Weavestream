/**
 * Weavestream Autofill — popup logic.
 * Talks to the background service worker only; never touches the API directly.
 */

import { hostMatches } from '../lib/api.js';

const $ = (sel) => document.querySelector(sel);

const searchEl = $('#search');
const resultsEl = $('#results');
const emptyEl = $('#empty');
const bannerEl = $('#setupBanner');
const companyLineEl = $('#companyLine');
const rowTemplate = $('#rowTemplate');

let debounce = 0;
let matchSubdomains = true;

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message || 'Extension error.' });
        return;
      }
      resolve(response);
    });
  });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for restricted contexts.
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2200);
}

async function revealForRow(item) {
  let res = await send({ type: 'reveal', companyId: item.companyId, id: item.id });
  if (res && res.ok) return res;
  if (res && res.code === 'ReasonRequired') {
    const reason = window.prompt('This credential requires a reason to view. Why?');
    if (!reason) return null;
    res = await send({ type: 'reveal', companyId: item.companyId, id: item.id, reason });
  }
  if (!res || !res.ok) {
    toast(res && res.error ? res.error : 'Reveal failed.');
    return null;
  }
  return res;
}

function renderRow(item) {
  const node = rowTemplate.content.firstElementChild.cloneNode(true);
  node.querySelector('.rowName').textContent = item.name || '(unnamed)';
  const sub = [item.username, item.url, item.companyName].filter(Boolean).join(' · ');
  const subEl = node.querySelector('.rowSub');
  subEl.textContent = sub;
  if (!sub) subEl.classList.add('hidden');

  const revealedEl = node.querySelector('.revealed');
  const showPassBtn = node.querySelector('.showPass');
  const totpBtn = node.querySelector('.totp');
  if (!item.hasTotp) totpBtn.classList.add('hidden');

  node.querySelector('.fill').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (item.url) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const tabUrl = tab && tab.url ? tab.url : '';
      if (tabUrl && !hostMatches(item.url, tabUrl, { subdomains: matchSubdomains })) {
        const ok = window.confirm(
          `This credential is saved for ${item.url}, which does not match the current tab (${tabUrl}). Fill anyway?`,
        );
        if (!ok) return;
      }
    }
    btn.disabled = true;
    const res = await revealForRow(item);
    btn.disabled = false;
    if (!res) return;
    const fillRes = await send({ type: 'fillTab', username: item.username || '', password: res.password });
    toast(
      fillRes && fillRes.ok
        ? 'Filled into active tab.'
        : (fillRes && fillRes.error) || 'Could not fill — open a page with a login form.',
    );
  });

  node.querySelector('.copyUser').addEventListener('click', async () => {
    if (!item.username) return toast('No username on this entry.');
    await copyText(item.username);
    toast('Username copied.');
  });

  showPassBtn.addEventListener('click', async () => {
    if (!revealedEl.classList.contains('hidden')) {
      revealedEl.classList.add('hidden');
      revealedEl.textContent = '';
      showPassBtn.textContent = 'Pass';
      return;
    }
    showPassBtn.disabled = true;
    const res = await revealForRow(item);
    showPassBtn.disabled = false;
    if (!res) return;
    revealedEl.textContent = res.password;
    revealedEl.classList.remove('hidden');
    showPassBtn.textContent = 'Hide';
    await copyText(res.password);
    toast('Password copied.');
  });

  totpBtn.addEventListener('click', async () => {
    totpBtn.disabled = true;
    const res = await send({ type: 'totp', companyId: item.companyId, id: item.id });
    totpBtn.disabled = false;
    if (!res || !res.ok) return toast(res && res.error ? res.error : 'TOTP failed.');
    await copyText(res.code);
    toast(`TOTP ${res.code} copied.`);
  });

  resultsEl.appendChild(node);
}

async function runSearch() {
  const q = searchEl.value.trim();
  resultsEl.innerHTML = '';
  emptyEl.classList.add('hidden');
  const res = await send({ type: 'search', q });
  if (!res || !res.ok) {
    emptyEl.textContent = res && res.error ? res.error : 'Search failed.';
    emptyEl.classList.remove('hidden');
    return;
  }
  const items = res.items || [];
  if (!items.length) {
    emptyEl.textContent = q ? 'No credentials found.' : 'Vault is empty for the selected scope.';
    emptyEl.classList.remove('hidden');
    return;
  }
  for (const item of items.slice(0, 100)) renderRow(item);
}

searchEl.addEventListener('input', () => {
  clearTimeout(debounce);
  debounce = setTimeout(runSearch, 200);
});

$('#openOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('#setupBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());

(async () => {
  const state = await send({ type: 'getState' });
  if (!state || !state.configured) {
    bannerEl.classList.remove('hidden');
    searchEl.disabled = true;
    return;
  }
  if (typeof state.matchSubdomains === 'boolean') matchSubdomains = state.matchSubdomains;
  companyLineEl.textContent = state.companyName
    ? `Company: ${state.companyName}`
    : 'Searching all visible companies';
  searchEl.focus();
  runSearch();
})();
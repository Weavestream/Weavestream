/**
 * Weavestream Autofill — popup logic.
 * Talks to the background service worker only; never touches the API directly.
 */

const $ = (sel) => document.querySelector(sel);

const searchEl = $('#search');
const resultsEl = $('#results');
const emptyEl = $('#empty');
const bannerEl = $('#setupBanner');
const companyLineEl = $('#companyLine');
const rowTemplate = $('#rowTemplate');

const MAX_ROWS = 100;

let debounce = 0;
/** Number of the newest search. An older answer that arrives late is dropped. */
let latestSearch = 0;
let allCompanies = false;
/** The tab that was in front when the popup opened. Fill never goes elsewhere. */
let activeTab = null;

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

/** Send a request that can need a reason; ask for one only when it does. */
async function sendWithReason(msg) {
  const res = await send(msg);
  if (res.ok || res.code !== 'ReasonRequired') return res;
  const reason = window.prompt('This credential requires a reason to view. Why?');
  if (!reason || !reason.trim()) return { ok: false, error: 'No reason given.' };
  return send({ ...msg, reason });
}

/** Disable a button while its action runs, also when the action fails. */
function onClick(btn, action) {
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await action();
    } finally {
      btn.disabled = false;
    }
  });
}

async function fill(item) {
  const msg = {
    type: 'fillTab',
    tabId: activeTab?.id,
    companyId: item.companyId,
    id: item.id,
    url: item.url,
    updatedAt: item.updatedAt,
    username: item.username,
  };
  let res = await sendWithReason(msg);
  if (res.ok && res.needsConfirm) {
    const saved = item.url ? `is saved for ${item.url}` : 'has no saved address';
    const question = `"${item.name}" ${saved}. This page is ${res.site}. Fill it here anyway?`;
    if (!window.confirm(question)) return;
    // Consent counts only for the document that the user was asked about.
    res = await sendWithReason({ ...msg, confirmedDocumentId: res.documentId });
  }
  if (!res.ok) toast(res.error || 'Could not fill.');
  // The rows are out of date, so load them again.
  if (res.code === 'PasswordChanged') return runSearch();
  if (!res.ok) return;
  toast(res.needsConfirm ? 'The page changed. Try again.' : 'Filled into active tab.');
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

  onClick(node.querySelector('.fill'), () => fill(item));

  node.querySelector('.copyUser').addEventListener('click', async () => {
    if (!item.username) return toast('No username on this entry.');
    await copyText(item.username);
    toast('Username copied.');
  });

  onClick(showPassBtn, async () => {
    if (!revealedEl.classList.contains('hidden')) {
      revealedEl.classList.add('hidden');
      revealedEl.textContent = '';
      showPassBtn.textContent = 'Pass';
      return;
    }
    const res = await sendWithReason({ type: 'reveal', companyId: item.companyId, id: item.id });
    if (!res.ok) return toast(res.error || 'Reveal failed.');
    revealedEl.textContent = res.password;
    revealedEl.classList.remove('hidden');
    showPassBtn.textContent = 'Hide';
    toast((await copyText(res.password)) ? 'Password copied.' : 'Could not copy the password.');
  });

  onClick(totpBtn, async () => {
    const res = await send({ type: 'totp', companyId: item.companyId, id: item.id });
    if (!res.ok) return toast(res.error || 'TOTP failed.');
    toast((await copyText(res.code)) ? `TOTP ${res.code} copied.` : `TOTP ${res.code}`);
  });

  resultsEl.appendChild(node);
}

function showNote(text) {
  emptyEl.textContent = text;
  emptyEl.classList.toggle('hidden', !text);
}

async function runSearch() {
  const search = ++latestSearch;
  const q = searchEl.value.trim();
  // Without a search text, "all companies" would load every entry of every
  // company. Show the entries for the open page instead.
  const siteOnly = !q && allCompanies;
  if (siteOnly && !/^https?:/i.test(activeTab?.url || '')) {
    resultsEl.replaceChildren();
    return showNote('Type to search all companies.');
  }
  const res = await send(
    siteOnly ? { type: 'matchForTab', url: activeTab.url } : { type: 'search', q },
  );
  if (search !== latestSearch) return;

  resultsEl.replaceChildren();
  if (!res.ok) return showNote(res.error || 'Search failed.');
  const items = (siteOnly ? res.matches : res.items) || [];
  for (const item of items.slice(0, MAX_ROWS)) renderRow(item);

  const notes = [];
  if (!items.length && siteOnly) notes.push('No entry matches this page.');
  else if (!items.length) notes.push(q ? 'No credentials found.' : 'This company has no passwords.');
  if (res.truncated || items.length > MAX_ROWS) notes.push('More entries match. Type more to narrow.');
  if (siteOnly) notes.push('Type to search all companies.');
  showNote(notes.join(' '));
}

searchEl.addEventListener('input', () => {
  clearTimeout(debounce);
  debounce = setTimeout(runSearch, 200);
});

$('#openOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('#setupBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());

(async () => {
  const state = await send({ type: 'getState' });
  if (!state.ok || !state.configured) {
    bannerEl.classList.remove('hidden');
    searchEl.disabled = true;
    return;
  }
  allCompanies = !state.companyId;
  companyLineEl.textContent = allCompanies
    ? 'Searching all visible companies'
    : `Company: ${state.companyName || 'Selected company'}`;
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  searchEl.focus();
  void runSearch();
})();

/**
 * Weavestream Autofill — MV3 service worker.
 *
 * Owns everything that touches the network: settings, company discovery,
 * password search (with a short-lived cache), reveal, TOTP, and forwarding
 * fill requests to content scripts. Content scripts and the popup never talk
 * to the API directly.
 */

import { WeaveApi, ApiError, hostMatches, isValidUuid } from './lib/api.js';

const CACHE_TTL_MS = 60_000;
const MAX_COMPANIES_TO_SCAN = 12; // "all companies" search cap

/** @type {Map<string, {items: any[], ts: number}>} */
const listCache = new Map();

// Clear cached vault metadata whenever connection or scope settings change so
// edits in Options take effect immediately instead of serving stale data.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (
    'serverUrl' in changes ||
    'apiKey' in changes ||
    'companyId' in changes ||
    'matchSubdomains' in changes
  ) {
    listCache.clear();
  }
});

function apiFromSettings(settings) {
  return new WeaveApi(settings.serverUrl, settings.apiKey);
}

async function getSettings() {
  const stored = await chrome.storage.local.get([
    'serverUrl',
    'apiKey',
    'companyId',
    'companyName',
    'showButton',
    'matchSubdomains',
  ]);
  return {
    serverUrl: stored.serverUrl || '',
    apiKey: stored.apiKey || '',
    companyId: stored.companyId || '',
    companyName: stored.companyName || '',
    showButton: stored.showButton !== false,
    matchSubdomains: stored.matchSubdomains !== false,
  };
}

async function getCachedList(api, companyId, q) {
  const key = `${companyId}::${q || ''}`;
  const hit = listCache.get(key);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.items;
  const items = await api.listPasswords(companyId, q);
  listCache.set(key, { items, ts: Date.now() });
  return items;
}

/**
 * Resolve the companies to search: the selected one, or (when none is
 * selected) every visible company up to a cap, so a super admin's vault
 * still autofills without extra setup.
 */
async function companiesToScan(api, settings) {
  if (settings.companyId) {
    return [{ id: settings.companyId, name: settings.companyName || 'Selected company' }];
  }
  const companies = await api.listCompanies();
  return companies.slice(0, MAX_COMPANIES_TO_SCAN).map((c) => ({ id: c.id, name: c.name }));
}

/** Search every scanned company for entries whose URL matches `pageUrlOrHost`. */
async function matchForHost(api, settings, pageUrlOrHost) {
  const companies = await companiesToScan(api, settings);
  const results = [];
  let succeeded = 0;
  let firstError = null;
  await Promise.all(
    companies.map(async (company) => {
      try {
        const items = await getCachedList(api, company.id, '');
        succeeded++;
        for (const item of items) {
          if (hostMatches(item.url, pageUrlOrHost, { subdomains: settings.matchSubdomains })) {
            results.push({ ...item, companyName: company.name });
          }
        }
      } catch (err) {
        if (!firstError) firstError = err;
        // One unreachable company must not sink the whole match (AGENTS.md §11).
      }
    }),
  );
  if (companies.length > 0 && succeeded === 0 && firstError) throw firstError;
  return results;
}

async function searchAll(api, settings, q) {
  const companies = await companiesToScan(api, settings);
  const results = [];
  let succeeded = 0;
  let firstError = null;
  await Promise.all(
    companies.map(async (company) => {
      try {
        const items = await getCachedList(api, company.id, q);
        succeeded++;
        for (const item of items) results.push({ ...item, companyName: company.name });
      } catch (err) {
        if (!firstError) firstError = err;
        /* skip unreachable company */
      }
    }),
  );
  if (companies.length > 0 && succeeded === 0 && firstError) throw firstError;
  // Best matches first: exact host hits, then name/username starts-with.
  const needle = String(q || '').toLowerCase();
  results.sort((a, b) => {
    const an = String(a.name || '').toLowerCase();
    const bn = String(b.name || '').toLowerCase();
    const rank = (x) => (x.startsWith(needle) ? 0 : x.includes(needle) ? 1 : 2);
    return rank(an) - rank(bn) || an.localeCompare(bn);
  });
  return results;
}

function assertExtensionPage(sender) {
  if (sender && sender.tab) {
    throw new ApiError(403, 'Action is only permitted from extension pages.');
  }
}

function senderHttpUrl(sender) {
  const raw = sender && sender.url ? String(sender.url) : '';
  if (!raw) throw new ApiError(403, 'Missing sender URL.');
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new ApiError(403, 'Invalid sender URL.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ApiError(403, 'Autofill is only supported on HTTP(S) pages.');
  }
  return u.href;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Only accept messages originating from this extension itself.
  if (!sender || sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: 'Unauthorized sender.' });
    return false;
  }

  (async () => {
    try {
      const settings = await getSettings();
      const api = apiFromSettings(settings);
      const isContentScript = Boolean(sender.tab);

      switch (msg && msg.type) {
        case 'getState': {
          assertExtensionPage(sender);
          sendResponse({
            ok: true,
            configured: api.configured,
            serverUrl: settings.serverUrl,
            companyId: settings.companyId,
            companyName: settings.companyName,
            showButton: settings.showButton,
            matchSubdomains: settings.matchSubdomains,
          });
          break;
        }

        case 'testConnection': {
          assertExtensionPage(sender);
          const companies = await api.listCompanies();
          sendResponse({ ok: true, count: companies.length });
          break;
        }

        case 'listCompanies': {
          assertExtensionPage(sender);
          const companies = await api.listCompanies();
          sendResponse({
            ok: true,
            items: companies.map((c) => ({ id: c.id, name: c.name, slug: c.slug })),
          });
          break;
        }

        case 'search': {
          assertExtensionPage(sender);
          const items = await searchAll(api, settings, msg.q);
          sendResponse({ ok: true, items });
          break;
        }

        case 'matchForHost': {
          // Never trust a caller-supplied hostname from a content script;
          // derive the origin and scheme directly from `sender.url`.
          const targetUrl = isContentScript ? senderHttpUrl(sender) : msg.hostname;
          const matches = await matchForHost(api, settings, targetUrl);
          sendResponse({ ok: true, matches });
          break;
        }

        case 'reveal': {
          if (!isValidUuid(msg.companyId) || !isValidUuid(msg.id)) {
            throw new ApiError(400, 'Invalid credential identifier.');
          }
          if (isContentScript) {
            // Defense-in-depth: a content script may only reveal a credential
            // whose URL matches the frame's own URL (and scheme).
            const pageUrl = senderHttpUrl(sender);
            const items = await getCachedList(api, msg.companyId, '');
            const rec = items.find((item) => item.id === msg.id);
            if (!rec || !hostMatches(rec.url, pageUrl, { subdomains: settings.matchSubdomains })) {
              throw new ApiError(403, 'Credential does not match this site.');
            }
          }
          const data = await api.reveal(msg.companyId, msg.id, msg.reason);
          sendResponse({ ok: true, password: data.password, totpSecret: data.totpSecret });
          break;
        }

        case 'totp': {
          assertExtensionPage(sender);
          if (!isValidUuid(msg.companyId) || !isValidUuid(msg.id)) {
            throw new ApiError(400, 'Invalid credential identifier.');
          }
          const data = await api.totp(msg.companyId, msg.id);
          sendResponse({ ok: true, code: data.code, validUntil: data.validUntil });
          break;
        }

        case 'fillTab': {
          assertExtensionPage(sender);
          // Popup asks to fill the active tab's form.
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab || tab.id === undefined) throw new ApiError(0, 'No active tab.');
          let fillRes;
          try {
            fillRes = await chrome.tabs.sendMessage(tab.id, {
              type: 'fill',
              username: msg.username,
              password: msg.password,
            });
          } catch {
            throw new ApiError(0, 'No login form found on this page.');
          }
          if (!fillRes || !fillRes.ok) {
            throw new ApiError(0, 'No login form found on this page.');
          }
          sendResponse({ ok: true });
          break;
        }

        default:
          throw new ApiError(0, `Unknown message type: ${msg && msg.type}`);
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof ApiError ? err.message : String(err && err.message ? err.message : err),
        status: err instanceof ApiError ? err.status : undefined,
        code: err instanceof ApiError ? err.code : undefined,
      });
    }
  })();
  return true; // keep the message channel open for the async response
});

// Right-click a field -> "Fill with Weavestream".
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'ws-fill',
      title: 'Fill with Weavestream',
      contexts: ['editable'],
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'ws-fill' || !tab || tab.id === undefined) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'contextFill' });
  } catch {
    // Content script not present on this page (e.g. chrome:// URL) — ignore.
  }
});
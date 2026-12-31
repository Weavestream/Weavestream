/**
 * Weavestream Autofill — MV3 service worker.
 *
 * Owns everything that touches the network, the API key, and the choice of
 * which frame gets a password. Content scripts and the popup never talk to
 * the API directly, and nothing they say about where they run is trusted:
 * the page address, the frame, and the document come from Chrome's `sender`.
 */

import { WeavestreamApi, ApiError, isValidUuid } from './lib/api.js';
import { captureDecision } from './lib/capture.js';
import { openApiKey } from './lib/key-store.js';
import { isPrivateHost, matchUrl, parseHttpUrl, searchTextForPage } from './lib/match.js';

const CACHE_TTL_MS = 60_000;
/** How long the frames of a tab get to say that they have a login form. */
const PROBE_MS = 300;

// Content scripts run inside the renderer process of every website. Without
// this, that process could read the API key straight from extension storage.
// The options page also awaits it before it stores a key.
void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

// ---- settings and cached metadata ----

async function getSettings() {
  const stored = await chrome.storage.local.get([
    'serverUrl',
    'apiKey',
    'companyId',
    'companyName',
    'showButton',
    'matchSubdomains',
    'captureLogins',
    'theme',
  ]);
  return {
    serverUrl: stored.serverUrl || '',
    sealedKey: stored.apiKey,
    companyId: stored.companyId || '',
    companyName: stored.companyName || '',
    showButton: stored.showButton !== false,
    matchSubdomains: stored.matchSubdomains === true,
    captureLogins: stored.captureLogins !== false,
    theme: stored.theme || 'system',
  };
}

/**
 * Metadata only, never a secret, and only in memory. It belongs to one server
 * and key: a request still in flight when those change writes to the old map.
 */
let cache = { owner: '', entries: new Map() };

function cached(api, key, fresh, load) {
  const owner = `${api.origin}\n${api.apiKey}`;
  if (cache.owner !== owner) cache = { owner, entries: new Map() };
  const { entries } = cache;
  const now = Date.now();
  for (const [k, entry] of entries) if (now - entry.ts >= CACHE_TTL_MS) entries.delete(k);
  const hit = entries.get(key);
  if (hit && !fresh) return hit.value;
  const value = load();
  entries.set(key, { value, ts: now });
  value.catch(() => {
    if (entries.get(key)?.value === value) entries.delete(key);
  });
  return value;
}

/**
 * Entries in scope that contain `q`. `truncated` means that the server had
 * more, so a caller never presents the list as complete.
 */
function findEntries(api, { companyId }, q, { fresh = false } = {}) {
  return cached(api, `${companyId}:${q}`, fresh, () => api.searchPasswords(q, companyId));
}

/**
 * Decrypt one entry for a page or the popup. `entry` is the list row that was
 * checked against that page or shown to the user, and the server refuses if it
 * changed since: the new password of a moved entry must not go to its old site.
 */
async function revealVersion(api, entry, reason) {
  // Without a version the server would not check.
  if (!entry.updatedAt) throw new ApiError(400, 'This entry has no version. Update the Weavestream server.');
  try {
    return await api.reveal(entry.companyId, entry.id, {
      reason,
      expectedUpdatedAt: entry.updatedAt,
    });
  } catch (err) {
    if (err instanceof ApiError && err.code === 'PasswordChanged') {
      cache = { owner: '', entries: new Map() };
    }
    throw err;
  }
}

/** The fields that the UI shows. The rest of a list row stays in the worker. */
function publicItem(item) {
  return {
    id: item.id,
    companyId: item.companyId,
    companyName: item.companyName,
    name: item.name,
    username: item.username,
    url: item.url,
    updatedAt: item.updatedAt,
    hasTotp: Boolean(item.hasTotp),
  };
}

async function matchesForPage(api, settings, pageUrl) {
  const page = parseHttpUrl(pageUrl);
  if (!page) throw new ApiError(0, 'Autofill works only on http and https pages.');
  const opts = { subdomains: settings.matchSubdomains };
  // Always fresh: a second login for this site, added a moment ago, must turn
  // a one-click fill into a choice.
  const { items, truncated } = await findEntries(
    api,
    settings,
    searchTextForPage(pageUrl, opts),
    { fresh: true },
  );
  const found = items
    .map((item) => ({ item, kind: matchUrl(item.url, pageUrl, opts) }))
    .filter((m) => m.kind);
  found.sort(
    (a, b) =>
      (a.kind === b.kind ? 0 : a.kind === 'exact' ? -1 : 1) ||
      String(a.item.name).localeCompare(String(b.item.name)),
  );
  return {
    matches: found.map((m) => publicItem(m.item)),
    kinds: found.map((m) => m.kind),
    truncated,
    // One click may fill only when there is nothing to choose or to doubt.
    autoFill:
      found.length === 1 &&
      found[0].kind === 'exact' &&
      !truncated &&
      // Anyone on the network can answer for a plain http page.
      page.protocol === 'https:' &&
      !isPrivateHost(page),
  };
}

/**
 * Results of a popup search. `kinds` says for each one how its saved address
 * matches the open page, so the popup never offers another site's login as one
 * for this page.
 */
async function searchVault(api, settings, q, pageUrl) {
  const { items, truncated } = await findEntries(api, settings, q);
  // Best matches first: name starts with the text, then contains it.
  const needle = q.toLowerCase();
  const rank = (name) => (name.startsWith(needle) ? 0 : name.includes(needle) ? 1 : 2);
  const sorted = items
    .map((item) => ({ item, name: String(item.name || '').toLowerCase() }))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  return forPopup(settings, sorted.map((s) => s.item), truncated, pageUrl);
}

function forPopup(settings, items, truncated, pageUrl) {
  const opts = { subdomains: settings.matchSubdomains };
  return {
    items: items.map(publicItem),
    kinds: items.map((item) => matchUrl(item.url, pageUrl, opts)),
    truncated,
  };
}

/** Every entry in scope, in parts and in the server's order: "Show all" in the popup. */
async function listVault(api, settings, offset, pageUrl) {
  const { items, truncated } = await api.searchPasswords('', settings.companyId, offset);
  return forPopup(settings, items, truncated, pageUrl);
}

// ---- who is asking ----

function isExtensionPage(sender) {
  return Boolean(sender.url && sender.url.startsWith(chrome.runtime.getURL('')));
}

function assertExtensionPage(sender) {
  if (!isExtensionPage(sender)) {
    throw new ApiError(403, 'Action is only permitted from extension pages.');
  }
}

/** The address of a web page's frame, or null for one that must not get a login. */
function frameUrl(sender) {
  const url = /^https?:/i.test(sender.url || '') ? parseHttpUrl(sender.url) : null;
  // A sandboxed frame has the origin "null": the site does not vouch for it.
  return url && sender.origin === url.origin ? url.href : null;
}

function assertIds(msg) {
  if (!isValidUuid(msg.companyId) || !isValidUuid(msg.id)) {
    throw new ApiError(400, 'Invalid credential identifier.');
  }
}

// ---- fill from the popup ----

/** @type {Map<string, {tabId: number, frames: any[]}>} */
const probes = new Map();

/**
 * Ask every frame of a tab whether it has a login form. A frame answers with
 * its own message, because Chrome then states its address, frame, and document.
 */
async function framesWithForm(tabId) {
  const nonce = crypto.randomUUID();
  const probe = { tabId, frames: [] };
  probes.set(nonce, probe);
  // Rejects when no frame has the content script; the empty list says the same.
  chrome.tabs.sendMessage(tabId, { type: 'probe', nonce }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, PROBE_MS));
  probes.delete(nonce);
  return { nonce, frames: probe.frames.sort((a, b) => a.frameId - b.frameId) };
}

function recordProbeReply(msg, sender) {
  const probe = probes.get(msg.nonce);
  const url = frameUrl(sender);
  if (!probe || !url || !sender.documentId || sender.tab?.id !== probe.tabId) return;
  probe.frames.push({
    frameId: sender.frameId,
    documentId: sender.documentId,
    url,
    hasPassword: Boolean(msg.hasPassword),
  });
}

/** Tabs with a toolbar fill in progress. */
const filling = new Set();

/**
 * Fill exactly one document. A document at the entry's own site gets it
 * directly. Any other, a subdomain included, needs the user's consent for that
 * same document, so a page that navigates or adds a frame in between gets
 * nothing.
 */
async function fillTab(api, settings, msg) {
  // Two at once would reveal two passwords, and neither could be filled.
  if (filling.has(msg.tabId)) throw new ApiError(0, 'Another fill is still running. Wait a moment.');
  filling.add(msg.tabId);
  try {
    return await fillOneDocument(api, settings, msg);
  } finally {
    filling.delete(msg.tabId);
  }
}

async function fillOneDocument(api, settings, msg) {
  assertIds(msg);
  // Without it, the server would not check that the entry is unchanged.
  if (!msg.updatedAt) throw new ApiError(400, 'Invalid credential identifier.');
  if (!Number.isInteger(msg.tabId)) throw new ApiError(0, 'No active tab.');
  const { nonce, frames } = await framesWithForm(msg.tabId);
  if (frames.length === 0) throw new ApiError(0, 'No login form found on this page.');

  const opts = { subdomains: settings.matchSubdomains };
  const kinds = new Map(frames.map((f) => [f, matchUrl(msg.url, f.url, opts)]));
  const own = frames.find((f) => kinds.get(f) === 'exact');
  const target = own || frames.find((f) => kinds.get(f)) || frames[0];
  // `review`: the popup promised a question, also when a frame of the page is
  // at the entry's own site.
  if ((!own || msg.review) && msg.confirmedDocumentId !== target.documentId) {
    return {
      needsConfirm: true,
      documentId: target.documentId,
      site: new URL(target.url).origin,
      ownSite: Boolean(own),
    };
  }

  // A page that asks for only the username needs no reveal and no audit row.
  const password = target.hasPassword
    ? (await revealVersion(api, msg, msg.reason)).password
    : null;
  let res;
  try {
    res = await chrome.tabs.sendMessage(
      msg.tabId,
      { type: 'fill', nonce, username: msg.username || '', password },
      { documentId: target.documentId },
    );
  } catch {
    throw new ApiError(0, 'The page changed before it could be filled. Try again.');
  }
  if (!res || !res.ok) throw new ApiError(0, 'The login form changed. The password was not filled. Try again.');
  return { filled: true };
}

// ---- messages ----

/** The entry that a web page's frame asks for, if it is in scope and matches the frame. */
async function entryForFrame(api, settings, msg, sender) {
  const pageUrl = frameUrl(sender);
  if (pageUrl) {
    const opts = { subdomains: settings.matchSubdomains };
    const { items } = await findEntries(api, settings, searchTextForPage(pageUrl, opts));
    const entry = items.find((item) => item.id === msg.id && item.companyId === msg.companyId);
    if (entry && entry.updatedAt && matchUrl(entry.url, pageUrl, opts)) {
      // The user chose what the list showed then, not a later version.
      if (entry.updatedAt === msg.updatedAt) return entry;
      throw new ApiError(409, 'This entry changed. Try again.', 'PasswordChanged');
    }
  }
  throw new ApiError(403, 'Credential does not match this site.');
}

async function handle(msg, sender) {
  const settings = await getSettings();
  // Every page with a login field asks this, and it needs no key.
  if (msg && msg.type === 'getUi') {
    return {
      showButton: settings.showButton,
      theme: settings.theme,
      captureLogins: settings.captureLogins,
    };
  }
  const { serverUrl, sealedKey } = settings;
  const api = new WeavestreamApi(serverUrl, await openApiKey(sealedKey, serverUrl));

  switch (msg && msg.type) {
    // From content scripts.
    case 'matchForPage': {
      const pageUrl = frameUrl(sender);
      if (!pageUrl) throw new ApiError(403, 'Autofill is not available in this frame.');
      const { matches, truncated, autoFill } = await matchesForPage(api, settings, pageUrl);
      return { matches, truncated, autoFill };
    }

    case 'reveal': {
      assertIds(msg);
      if (isExtensionPage(sender)) {
        // The version that the popup shows, like a fill.
        const { password } = await revealVersion(api, msg, msg.reason);
        return { password };
      }
      const entry = await entryForFrame(api, settings, msg, sender);
      const { password } = await revealVersion(api, entry, msg.reason);
      // The username of the same version, not the one that the page still shows.
      return { username: entry.username, password };
    }

    /**
     * From content scripts: a login form was just submitted. Decide whether to
     * offer to save or update, without sending the page anything it did not
     * already know: the page gets an action and, for an update, the public row.
     */
    case 'captureCandidate': {
      const pageUrl = frameUrl(sender);
      if (!pageUrl) throw new ApiError(403, 'Capture is not available in this frame.');
      if (!settings.captureLogins) return { action: 'skip', reason: 'off' };
      const typed = String(msg.password || '');
      if (!typed) return { action: 'skip', reason: 'empty' };
      const opts = { subdomains: settings.matchSubdomains };
      const { items, truncated } = await findEntries(
        api,
        settings,
        searchTextForPage(pageUrl, opts),
        { fresh: true },
      );
      const found = items
        .map((item) => ({ item, kind: matchUrl(item.url, pageUrl, opts) }))
        .filter((m) => m.kind);
      found.sort(
        (a, b) =>
          (a.kind === b.kind ? 0 : a.kind === 'exact' ? -1 : 1) ||
          String(a.item.name).localeCompare(String(b.item.name)),
      );
      const matches = found.map((m) => publicItem(m.item));
      const kinds = found.map((m) => m.kind);
      // Compare before offering: a form that submits the same password again
      // must not nag. Only a unique exact match is worth the reveal.
      const storedPassword =
        !truncated && matches.length === 1 && kinds[0] === 'exact'
          ? (await revealVersion(api, found[0].item)).password
          : undefined;
      const decision = captureDecision({ matches, kinds, truncated, storedPassword, typedPassword: typed });
      return decision.action === 'update' ? { ...decision, entry: matches[0] } : decision;
    }

    /** From content scripts: the user answered the save/update question. */
    case 'captureCommit': {
      const pageUrl = frameUrl(sender);
      if (!pageUrl) throw new ApiError(403, 'Capture is not available in this frame.');
      const password = String(msg.password || '');
      if (!password) throw new ApiError(400, 'No password to save.');
      if (msg.action === 'save') {
        if (!settings.companyId) {
          throw new ApiError(0, 'Choose a company in the extension settings to save logins.');
        }
        const page = parseHttpUrl(pageUrl);
        await api.createPassword(settings.companyId, {
          name: page.hostname.replace(/^www\./, ''),
          username: String(msg.username || ''),
          url: page.origin,
          password,
        });
        return { saved: true };
      }
      if (msg.action === 'update') {
        assertIds(msg);
        // The entry must still match this page and be the version that was shown.
        const entry = await entryForFrame(api, settings, msg, sender);
        await api.updatePassword(entry.companyId, entry.id, { password });
        return { saved: true };
      }
      throw new ApiError(400, 'Unknown capture action.');
    }

    // From the popup only.
    case 'getState':
      assertExtensionPage(sender);
      return {
        configured: api.configured,
        companyId: settings.companyId,
        companyName: settings.companyName,
        serverUrl: api.origin,
      };

    case 'search':
      assertExtensionPage(sender);
      return searchVault(api, settings, String(msg.q || ''), msg.pageUrl);

    case 'listAll':
      assertExtensionPage(sender);
      return listVault(api, settings, msg.offset, msg.pageUrl);

    case 'matchForTab':
      assertExtensionPage(sender);
      return matchesForPage(api, settings, msg.url);

    case 'totp': {
      assertExtensionPage(sender);
      assertIds(msg);
      const { code } = await api.totp(msg.companyId, msg.id);
      return { code };
    }

    case 'fillTab':
      assertExtensionPage(sender);
      return fillTab(api, settings, msg);

    default:
      throw new ApiError(0, 'Unknown request.');
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Only accept messages originating from this extension itself.
  if (!sender || sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: 'Unauthorized sender.' });
    return false;
  }
  if (msg && msg.type === 'probeReply') {
    recordProbeReply(msg, sender);
    return false;
  }
  handle(msg, sender).then(
    (data) => sendResponse({ ok: true, ...data }),
    (err) =>
      sendResponse({
        ok: false,
        error: err instanceof ApiError ? err.message : 'Something went wrong. Try again.',
        code: err instanceof ApiError ? err.code : undefined,
      }),
  );
  return true; // keep the message channel open for the async response
});

// Content scripts cannot read the settings, so tell them about these three.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (
    area !== 'local' ||
    !('showButton' in changes || 'theme' in changes || 'captureLogins' in changes)
  ) {
    return;
  }
  const { showButton, theme, captureLogins } = await getSettings();
  for (const tab of await chrome.tabs.query({})) {
    // Rejects for tabs without the content script, such as chrome:// pages.
    chrome.tabs.sendMessage(tab.id, { type: 'uiChanged', showButton, theme, captureLogins }).catch(
      () => {},
    );
  }
});

// ---- right-click a field -> "Fill with Weavestream" ----

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'ws-fill',
      title: 'Fill with Weavestream',
      contexts: ['editable'],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'ws-fill' || !tab || tab.id === undefined) return;
  // Only the frame that was clicked, never the whole tab.
  chrome.tabs
    .sendMessage(tab.id, { type: 'contextFill' }, { frameId: info.frameId ?? 0 })
    .catch(() => {
      // Content script not present on this page (e.g. chrome:// URL).
    });
});

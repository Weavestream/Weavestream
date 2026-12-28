import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { stored } from './testing/fake-indexeddb.js';
import { sealApiKey } from './lib/key-store.js';

const EXT = 'chrome-extension://testid/';
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TAB = 7;

/** A minimal `chrome`: tabs hold frames, and each frame answers a probe. */
const state = { settings: {}, records: [], frames: [], sent: [], calls: [] };
const listeners = {};
const event = (name) => ({ addListener: (fn) => (listeners[name] = fn) });

globalThis.chrome = {
  runtime: {
    id: 'testid',
    getURL: (p) => EXT + p,
    onMessage: event('message'),
    onInstalled: event('installed'),
  },
  storage: {
    local: {
      get: async () => ({ ...state.settings }),
      setAccessLevel: async (o) => (state.accessLevel = o.accessLevel),
    },
    onChanged: event('changed'),
  },
  contextMenus: { onClicked: event('menu') },
  tabs: {
    query: async () => [{ id: TAB }],
    sendMessage: async (tabId, msg, opts) => {
      state.sent.push({ tabId, msg, opts });
      if (msg.type === 'probe') {
        for (const f of state.frames) {
          if (f.form) {
            const reply = { type: 'probeReply', nonce: msg.nonce, hasPassword: f.form === 'password' };
            listeners.message(reply, senderOf(f), () => {});
          }
        }
        return undefined;
      }
      if (msg.type === 'fill') {
        if (!state.frames.some((f) => f.documentId === opts.documentId)) throw new Error('gone');
        return { ok: true };
      }
      return undefined;
    },
  },
};

globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  state.calls.push(`${init.method} ${url.pathname}${url.search}`);
  assert.equal(init.redirect, 'error');
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const q = (url.searchParams.get('q') || '').toLowerCase();
  const has = (r) => [r.name, r.url].some((v) => String(v || '').toLowerCase().includes(q));
  if (url.pathname === '/api/v1/passwords') {
    if (state.oldServer) return json(404, { detail: 'Cannot GET /api/v1/passwords' });
    const scope = url.searchParams.get('companyId');
    const items = state.records.filter((r) => has(r) && (!scope || r.companyId === scope)).map((r) => ({ ...r, companyName: `Client ${r.companyId.at(-1)}` }));
    return json(200, { items, truncated: state.truncated });
  }
  const [, id, action] = url.pathname.match(/passwords\/([^/]+)\/(\w+)$/) || [];
  if (action === 'reveal') {
    const rec = state.records.find((r) => r.id === id);
    const body = JSON.parse(init.body);
    const current = state.serverVersion || rec.updatedAt;
    if (body.expectedUpdatedAt && body.expectedUpdatedAt !== current) {
      return json(409, { error: 'PasswordChanged', detail: 'changed' });
    }
    if (rec.reason && !body.reason) return json(400, { error: 'ReasonRequired' });
    return json(200, { password: `secret of ${rec.name}`, totpSecret: 'must stay out' });
  }
  throw new Error(`unexpected request ${url.pathname}`);
};

await import('./background.js');

const frame = (frameId, url, form, extra = {}) => ({
  frameId, url, form, documentId: `doc-${frameId}`, origin: new URL(url).origin, ...extra,
});
const senderOf = (f) => ({
  id: 'testid', tab: { id: TAB }, frameId: f.frameId, documentId: f.documentId, url: f.url, origin: f.origin,
});
const popup = { id: 'testid', url: `${EXT}popup/popup.html` };
const send = (msg, sender) =>
  new Promise((resolve) => listeners.message(msg, sender, resolve));
const record = (company, n, name, url, extra = {}) => ({
  id: uuid(company * 1000 + n), companyId: uuid(company), name, url, username: `user ${n}`,
  updatedAt: '2026-01-01T00:00:00.000Z', notesSecretish: 'internal', ...extra,
});
const fills = () => state.sent.filter((s) => s.msg.type === 'fill');
const reveals = () => state.calls.filter((c) => c.endsWith('/reveal'));

let keySeq = 0;
const useKey = async (key) => {
  state.settings.apiKey = await sealApiKey(key, state.settings.serverUrl);
};
beforeEach(async () => {
  Object.assign(state, {
    settings: { serverUrl: 'https://vault.test' },
    records: [record(1, 1, 'Portal', 'https://portal.test')],
    frames: [], sent: [], calls: [], truncated: false, serverVersion: null, oldServer: false,
  });
  // A new key per test also gives each test an empty cache.
  await useKey(`ws_${String(++keySeq).padStart(18, '0')}_fake`);
});
const fillPortal = (extra = {}) =>
  send({ ...state.records[0], ...extra, type: 'fillTab', tabId: TAB }, popup);

test('keeps extension storage, and so the API key, away from content scripts', () => {
  assert.equal(state.accessLevel, 'TRUSTED_CONTEXTS');
});

test('popup fill sends the password to one matching document only', async () => {
  state.frames = [
    frame(0, 'https://portal.test/login', 'password'),
    frame(3, 'https://ads.evil.test/', 'password'),
  ];
  assert.deepEqual(await fillPortal(), { ok: true, filled: true });
  assert.equal(fills().length, 1);
  assert.deepEqual(fills()[0].opts, { documentId: 'doc-0' });
  // The same form that answered the probe.
  const probe = state.sent.find((m) => m.msg.type === 'probe');
  assert.equal(fills()[0].msg.nonce, probe.msg.nonce);
});

test('popup fill picks a matching login frame inside another page', async () => {
  state.frames = [
    frame(0, 'https://shop.test/', 'password'),
    frame(5, 'https://portal.test/embed', 'password'),
  ];
  await fillPortal();
  assert.deepEqual(fills().map((f) => f.opts.documentId), ['doc-5']);
});

test('popup fill on another site asks first, for that exact document', async () => {
  state.frames = [frame(0, 'https://other.test/', 'password')];
  const ask = await fillPortal();
  assert.deepEqual(ask, {
    ok: true, needsConfirm: true, documentId: 'doc-0', site: 'https://other.test', ownSite: false,
  });
  assert.equal(reveals().length, 0);

  state.frames[0].documentId = 'doc-after-navigation';
  assert.equal((await fillPortal({ confirmedDocumentId: 'doc-0' })).needsConfirm, true);
  assert.equal(reveals().length, 0);

  const done = await fillPortal({ confirmedDocumentId: 'doc-after-navigation' });
  assert.equal(done.filled, true);
});

test('a promised review asks first, also for a frame at the saved site', async () => {
  state.frames = [frame(5, 'https://portal.test/embed', 'password')];
  const ask = await fillPortal({ review: true });
  assert.deepEqual([ask.needsConfirm, ask.ownSite, ask.documentId], [true, true, 'doc-5']);
  assert.equal(reveals().length, 0);
  const done = await fillPortal({ review: true, confirmedDocumentId: 'doc-5' });
  assert.equal(done.filled, true);
});

test('a popup search says which results belong to the open page', async () => {
  state.settings.matchSubdomains = true;
  state.records.push(
    record(1, 2, 'Portal admin', 'https://other.test'),
    record(1, 3, 'Portal tenant', 'https://sub.portal.test'),
  );
  const res = await send(
    { type: 'search', q: 'portal', pageUrl: 'https://sub.portal.test/login' }, popup,
  );
  const kinds = Object.fromEntries(res.items.map((item, i) => [item.name, res.kinds[i]]));
  assert.deepEqual(kinds, { Portal: 'subdomain', 'Portal admin': null, 'Portal tenant': 'exact' });
  // A new tab has no address that a login can match.
  const blank = await send({ type: 'search', q: 'portal', pageUrl: undefined }, popup);
  assert.deepEqual(blank.kinds, [null, null, null]);
});

test('the popup gets only the password of the version that it shows', async () => {
  const { id, companyId, updatedAt } = state.records[0];
  const ask = { type: 'reveal', id, companyId, updatedAt };
  assert.equal((await send(ask, popup)).password, 'secret of Portal');
  state.serverVersion = '2026-02-02T00:00:00.000Z';
  assert.equal((await send(ask, popup)).code, 'PasswordChanged');
  assert.equal((await send({ ...ask, updatedAt: undefined }, popup)).ok, false);
});

test('"Show all" lists the scope in parts, and only for the popup', async () => {
  const list = { type: 'listAll', offset: 0, pageUrl: 'https://portal.test/' };
  const res = await send(list, popup);
  assert.deepEqual([res.items.length, res.kinds, res.truncated], [1, ['exact'], false]);
  assert.equal(res.items[0].notesSecretish, undefined);
  state.settings.companyId = uuid(1);
  await send({ ...list, offset: 200 }, popup);
  assert.deepEqual(state.calls, [
    'GET /api/v1/passwords?offset=0',
    `GET /api/v1/passwords?companyId=${uuid(1)}&offset=200`,
  ]);
});

test('a key that cannot be read is an error, and pages still get their button', async () => {
  stored.clear();
  const page = senderOf(frame(0, 'https://portal.test/', 'password'));
  const res = await send({ type: 'getState' }, popup);
  assert.deepEqual([res.ok, res.code], [false, 'KeyUnreadable']);
  assert.equal((await send({ type: 'matchForPage' }, page)).code, 'KeyUnreadable');
  assert.equal((await send({ type: 'getUi' }, page)).showButton, true);
  assert.deepEqual(state.calls, []);
});

test('open pages hear about the button and the theme, and nothing else', async () => {
  state.settings.theme = 'dark';
  await listeners.changed({ apiKey: {} }, 'local');
  assert.equal(state.sent.length, 0);
  await listeners.changed({ theme: {} }, 'local');
  assert.deepEqual(state.sent.map((m) => m.msg), [
    { type: 'uiChanged', showButton: true, theme: 'dark', captureLogins: true },
  ]);
});

test('popup fill on a subdomain of the saved site asks first', async () => {
  state.settings.matchSubdomains = true;
  state.frames = [frame(0, 'https://tenant.portal.test/', 'password')];
  assert.equal((await fillPortal()).site, 'https://tenant.portal.test');
  assert.equal(reveals().length, 0);
});

test('popup fill ignores a sandboxed frame of the matching site', async () => {
  state.frames = [frame(2, 'https://portal.test/user-content', 'password', { origin: 'null' })];
  assert.equal((await fillPortal()).ok, false);
  assert.equal(reveals().length, 0);
});

test('a username-only step is filled without a reveal', async () => {
  state.frames = [frame(0, 'https://portal.test/', 'username')];
  await fillPortal();
  assert.equal(fills()[0].msg.password, null);
  assert.equal(reveals().length, 0);
});

test('a page gets its matches without the internal list fields', async () => {
  const page = senderOf(frame(0, 'https://portal.test/', 'password'));
  const res = await send({ type: 'matchForPage' }, page);
  assert.equal(res.autoFill, true);
  assert.deepEqual(Object.keys(res).sort(), ['autoFill', 'matches', 'ok', 'truncated']);
  assert.deepEqual(Object.keys(res.matches[0]).sort(), [
    'companyId', 'companyName', 'hasTotp', 'id', 'name', 'updatedAt', 'url', 'username',
  ]);
  assert.ok(state.calls.filter((c) => c.includes('/passwords')).every((c) => c.includes('q=portal.test')));
});

test('one click never fills when there is a choice or a doubt', async () => {
  const auto = async (url) => {
    const res = await send({ type: 'matchForPage' }, senderOf(frame(0, url, 'password')));
    return [res.matches.length, res.autoFill];
  };
  state.settings.matchSubdomains = true;
  state.records.push(
    record(1, 2, 'Tenant A', 'https://shared.test'),
    record(2, 1, 'Tenant B', 'https://shared.test'),
    record(1, 3, 'Router', 'http://192.168.1.1'),
  );
  assert.deepEqual(await auto('https://portal.test/'), [1, true]);
  assert.deepEqual(await auto('https://shared.test/'), [2, false]);
  assert.deepEqual(await auto('http://192.168.1.1/'), [1, false]);
  assert.deepEqual(await auto('https://sub.portal.test/'), [1, false]);
});

test('searches all companies with one request, or only the selected one', async () => {
  const page = senderOf(frame(0, 'https://portal.test/', 'password'));
  await send({ type: 'matchForPage' }, page);
  assert.deepEqual(state.calls, ['GET /api/v1/passwords?q=portal.test']);

  state.settings.companyId = uuid(2);
  assert.deepEqual((await send({ type: 'matchForPage' }, page)).matches, []);
  assert.equal(state.calls.at(-1), `GET /api/v1/passwords?q=portal.test&companyId=${uuid(2)}`);
});

test('a server without the search route gets no reveal', async () => {
  state.oldServer = true;
  const res = await send(
    { type: 'matchForPage' }, senderOf(frame(0, 'https://portal.test/', 'password')),
  );
  assert.match(res.error, /too old/);
});

test('a login added a moment ago stops the one-click fill', async () => {
  const page = senderOf(frame(0, 'https://portal.test/', 'password'));
  assert.equal((await send({ type: 'matchForPage' }, page)).autoFill, true);
  state.records.push({ ...state.records[0], id: uuid(99), companyId: uuid(2) });
  const res = await send({ type: 'matchForPage' }, page);
  assert.deepEqual([res.matches.length, res.autoFill], [2, false]);
});

test('a plain http page never fills with one click', async () => {
  state.records[0].url = 'http://portal.test';
  const res = await send(
    { type: 'matchForPage' }, senderOf(frame(0, 'http://portal.test/', 'password')),
  );
  assert.deepEqual([res.matches.length, res.autoFill], [1, false]);
});

test('two toolbar fills at once reveal one password', async () => {
  state.frames = [frame(0, 'https://portal.test/', 'password')];
  const [a, b] = await Promise.all([fillPortal(), fillPortal()]);
  assert.equal(a.filled, true);
  assert.match(b.error, /still running/);
  assert.equal(reveals().length, 1);
  assert.equal((await fillPortal()).filled, true);
});

test('an incomplete list never fills with one click', async () => {
  state.truncated = true;
  const res = await send(
    { type: 'matchForPage' }, senderOf(frame(0, 'https://portal.test/', 'password')),
  );
  assert.deepEqual([res.matches.length, res.truncated, res.autoFill], [1, true, false]);
});

test('an entry that changed after its address was checked is not revealed', async () => {
  const { id, companyId, updatedAt } = state.records[0];
  const page = senderOf(frame(0, 'https://portal.test/', 'password'));
  await send({ type: 'matchForPage' }, page);
  state.serverVersion = '2026-02-02T00:00:00.000Z';
  assert.equal((await send({ type: 'reveal', id, companyId, updatedAt }, page)).code, 'PasswordChanged');

  state.frames = [frame(0, 'https://portal.test/', 'password')];
  assert.equal((await fillPortal()).code, 'PasswordChanged');
  assert.equal(fills().length, 0);

  // The worker now has the new version, but the picker still shows the old one.
  state.records[0].updatedAt = state.serverVersion;
  const before = reveals().length;
  assert.equal((await send({ type: 'reveal', id, companyId, updatedAt }, page)).code, 'PasswordChanged');
  assert.equal(reveals().length, before);

  // A moved entry does not match its old site any more.
  await useKey('ws_eeeeeeeeeeeeeeeeee_fake');
  state.records[0].url = 'https://moved.test';
  assert.match((await send({ type: 'reveal', id, companyId, updatedAt }, page)).error, /does not match/);
});

test('a page may reveal only an entry that matches it and is in scope', async () => {
  const { id, companyId, updatedAt } = state.records[0];
  const ask = (url, extra) =>
    send({ type: 'reveal', id, companyId, updatedAt }, senderOf(frame(0, url, 'password', extra)));
  assert.equal((await ask('https://evil.test/')).ok, false);
  assert.equal((await ask('https://portal.test/', { origin: 'null' })).ok, false);
  state.settings.companyId = uuid(2);
  assert.equal((await ask('https://portal.test/')).ok, false);
  assert.equal(reveals().length, 0);

  state.settings.companyId = companyId;
  assert.deepEqual(await ask('https://portal.test/'), { ok: true, username: 'user 1', password: 'secret of Portal' });
});

test('a page cannot use the popup actions or another extension the messages', async () => {
  const page = senderOf(frame(0, 'https://portal.test/', 'password'));
  for (const type of ['search', 'listAll', 'totp', 'fillTab', 'getState', 'matchForTab']) {
    assert.equal((await send({ ...state.records[0], type }, page)).ok, false, type);
  }
  assert.equal((await send({ type: 'getState' }, { ...popup, id: 'other' })).ok, false);
  assert.equal(state.calls.length, 0);
});

test('right-click fill goes to the clicked frame only', () => {
  listeners.menu({ menuItemId: 'ws-fill', frameId: 4 }, { id: TAB });
  assert.deepEqual(state.sent.map((s) => s.opts), [{ frameId: 4 }]);
});

test('a new key does not see the metadata of the old one', async () => {
  await send({ type: 'search', q: 'portal' }, popup);
  const before = state.calls.length;
  await send({ type: 'search', q: 'portal' }, popup);
  assert.equal(state.calls.length, before);
  await useKey('ws_ffffffffffffffffff_fake');
  await send({ type: 'search', q: 'portal' }, popup);
  assert.ok(state.calls.length > before);
});

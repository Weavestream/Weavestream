import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { afterEach, test } from 'node:test';

import { WeavestreamApi } from '../browser-extension/lib/api.js';
import { matchUrl, searchTextForPage } from '../browser-extension/lib/match.js';
import { DEMO_KEY, companies, entries } from './public/data.js';
import worker, { totpCode } from './worker.js';

const ORIGIN = 'https://extension-demo.weavestream.io';
const realFetch = globalThis.fetch;

/** The extension's own client, with the Worker in place of the network. */
function client(key = DEMO_KEY) {
  globalThis.fetch = (url, init) => {
    const request = new Request(url, init);
    // A browser adds this header; `Request` in Node does not.
    if (init.body) request.headers.set('Content-Length', String(init.body.length));
    return worker.fetch(request);
  };
  return new WeavestreamApi(ORIGIN, key);
}
afterEach(() => {
  globalThis.fetch = realFetch;
});

const find = async (api, q) => (await api.searchPasswords(q)).items[0];

test('the demo answers every call that the extension can make', () => {
  // A new method here means that worker.js needs the same call first.
  assert.deepEqual(Object.getOwnPropertyNames(WeavestreamApi.prototype).sort(), [
    'configured', 'constructor', 'createPassword', 'listCompanies', 'request', 'reveal',
    'searchPasswords', 'totp', 'updatePassword',
  ]);
});

test('capture saves a new login and updates a changed password', async () => {
  const api = client();
  const created = await api.createPassword(companies[0].id, {
    name: 'Captured',
    username: 'cap.user',
    url: 'https://captured.example',
    password: 'first',
  });
  assert.equal(created.name, 'Captured');
  assert.equal(created.username, 'cap.user');
  const updated = await api.updatePassword(companies[0].id, created.id, { password: 'second' });
  assert.equal(updated.id, created.id);
  const revealed = await api.reveal(companies[0].id, created.id, {
    expectedUpdatedAt: updated.updatedAt,
  });
  assert.equal(revealed.password, 'second');
  await assert.rejects(api.createPassword(companies[0].id, { name: 'x' }), { status: 400 });
});

test('only the demo key connects', async () => {
  assert.deepEqual(await client().listCompanies(), companies);
  await assert.rejects(client(`${DEMO_KEY}x`).listCompanies(), { status: 401 });
});

test('the demo site has 1 login for each company, on any address', async () => {
  for (const origin of [ORIGIN, 'http://localhost:8787']) {
    const api = client();
    api.origin = origin;
    const { items } = await api.searchPasswords(searchTextForPage(`${origin}/`));
    const matches = items.filter((item) => matchUrl(item.url, `${origin}/`));
    assert.deepEqual(matches.map((m) => m.companyName), companies.map((c) => c.name));
  }
});

test('search looks in the text, filters by company, and shows no secret', async () => {
  const api = client();
  assert.equal((await api.searchPasswords('ROUTER')).items.length, 2);
  const { items, truncated } = await api.searchPasswords('', companies[1].id);
  assert.equal(truncated, false);
  assert.ok(items.length > 1 && items.every((item) => item.companyId === companies[1].id));
  assert.equal((await api.searchPasswords('', undefined, entries.length)).items.length, 0);
  const text = JSON.stringify((await api.searchPasswords('')).items);
  for (const { password, totpSecret } of entries) {
    assert.ok(!text.includes(password) && !(totpSecret && text.includes(totpSecret)));
  }
});

test('reveal needs the current version, and a reason where the entry asks for it', async () => {
  const api = client();
  const item = await find(api, 'domain');
  const reveal = (options) => api.reveal(item.companyId, item.id, options);
  const expectedUpdatedAt = item.updatedAt;
  await assert.rejects(reveal({ expectedUpdatedAt }), { status: 400, code: 'ReasonRequired' });
  await assert.rejects(reveal({ expectedUpdatedAt: '2020-01-01T00:00:00.000Z', reason: 'x' }), {
    status: 409,
    code: 'PasswordChanged',
  });
  assert.deepEqual(await reveal({ expectedUpdatedAt, reason: 'Test' }), {
    password: 'Fake-Maple-Domain-7',
  });
  await assert.rejects(api.reveal(companies[0].id, item.id, { expectedUpdatedAt }), { status: 404 });
});

test('a large or broken body is refused', async () => {
  const api = client();
  const item = await find(api, 'domain');
  await assert.rejects(api.reveal(item.companyId, item.id, { reason: 'x'.repeat(5000) }), {
    status: 400,
  });
});

test('TOTP codes follow RFC 6238', async () => {
  // The secret and results of RFC 6238, appendix B, cut to 6 digits.
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(await totpCode(secret, 59_000), '287082');
  assert.equal(await totpCode(secret, 1_111_111_109_000), '081804');
  assert.equal(await totpCode(secret, 20_000_000_000_000), '353130');

  const api = client();
  const firewall = await find(api, 'firewall');
  assert.match((await api.totp(firewall.companyId, firewall.id)).code, /^\d{6}$/);
  const router = await find(api, 'router');
  await assert.rejects(api.totp(router.companyId, router.id), { status: 400 });
});

test('saved addresses use only names and networks that nobody owns', () => {
  for (const { url } of entries) {
    if (url) assert.match(new URL(url).hostname, /\.example$|^192\.168\./);
  }
});

test('copied files are the same as the originals', async () => {
  const read = (path) => readFile(new URL(path, import.meta.url));
  for (const [copy, original] of [
    ['color-tokens.css', '../../packages/shared/styles/color-tokens.css'],
    ['inter-tight-latin.woff2', '../browser-extension/fonts/inter-tight-latin.woff2'],
    ['jetbrains-mono-latin.woff2', '../browser-extension/fonts/jetbrains-mono-latin.woff2'],
    ['icon.png', '../browser-extension/icons/icon128.png'],
  ]) {
    assert.ok((await read(`public/${copy}`)).equals(await read(original)), copy);
  }
});

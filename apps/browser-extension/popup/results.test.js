import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupResults, lookAlikes, savedAddress, savedSite, siteLabel } from './results.js';

const entry = (id, companyName, name, url = 'https://login.test') => ({
  id, companyId: companyName, companyName, name, url, username: `${name}@x`,
});
const acme = entry('1', 'Acme Industries', 'M365 Admin');
const pine = entry('2', 'Pinecrest', 'M365 Admin');
const router = entry('3', 'Acme Industries', 'Router admin', 'https://router.test');
const site = { items: [acme, pine], kinds: ['exact', 'exact'] };
const ids = (rows) => rows.map((r) => r.item.id);

test('without a search text, only the entries for the page are listed', () => {
  const { here, other } = groupResults('', site, null);
  assert.deepEqual([ids(here), other], [['1', '2'], []]);
});

test('a search separates this page from other websites, without doubles', () => {
  const found = { items: [router, pine, acme], kinds: [null, 'exact', 'exact'] };
  const { here, other } = groupResults('admin', site, found);
  assert.deepEqual([ids(here), ids(other)], [['1', '2'], ['3']]);
});

test('"Show all" keeps the entries for the page first', () => {
  const vault = { items: [acme, router, pine], kinds: ['exact', null, 'exact'] };
  const { here, other } = groupResults('', site, vault);
  assert.deepEqual([ids(here), ids(other)], [['1', '2'], ['3']]);
});

test('an entry that moved to another website leaves the list for this page', () => {
  const moved = { ...acme, url: 'https://moved.test', updatedAt: 'later' };
  const { here, other } = groupResults('admin', site, { items: [moved, pine], kinds: [null, 'exact'] });
  assert.deepEqual([ids(here), other], [['2'], [{ item: moved, kind: null }]]);
});

test('the whole vault decides which entries still exist', () => {
  const vault = { items: [pine], kinds: ['exact'] };
  assert.deepEqual(ids(groupResults('', site, { ...vault, truncated: false }).here), ['2']);
  assert.deepEqual(ids(groupResults('', site, { ...vault, truncated: true }).here), ['1', '2']);
});

test('entries that look the same can show their full address', () => {
  const rows = [acme, { ...acme, id: '9', url: 'https://a.test/admin?x=1' }, pine].map((item) => ({ item }));
  assert.deepEqual([...lookAlikes(rows)].map((r) => r.item.id), ['1', '9']);
  assert.equal(savedAddress(rows[1].item), 'a.test/admin?x=1');
  assert.equal(savedAddress({ url: null }), '');
});

test('a company name finds the entries for the page', () => {
  const { here, other } = groupResults('acme m365', site, { items: [], kinds: [] });
  assert.deepEqual([ids(here), other], [['1'], []]);
});

test('a match that the page list left out is still one for this page', () => {
  const late = entry('9', 'Zeta', 'M365 Admin');
  const { here, other } = groupResults('zeta', site, { items: [late], kinds: ['subdomain'] });
  assert.deepEqual([here, other], [[{ item: late, kind: 'subdomain' }], []]);
});

test('labels show the host, the port, and plain http', () => {
  assert.equal(siteLabel('https://a.test/login?x=1'), 'a.test');
  assert.equal(siteLabel('https://a.test:8443/'), 'a.test:8443');
  assert.equal(siteLabel('http://a.test/'), 'http://a.test');
  assert.equal(siteLabel('chrome://extensions'), '');
  assert.equal(savedSite({ url: 'not a url' }), 'not a url');
  assert.equal(savedSite({ url: null }), '');
});

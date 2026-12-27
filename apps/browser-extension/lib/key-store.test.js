import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { stored } from '../testing/fake-indexeddb.js';
import { forgetOldKeys, openApiKey, sealApiKey } from './key-store.js';

const KEY = 'ws_0123456789abcdef01_fake';
const HOME = 'https://vault.test';

beforeEach(() => stored.clear());

test('the stored form opens again and does not contain the key', async () => {
  const sealed = await sealApiKey(KEY, HOME);
  assert.equal(await openApiKey(sealed, HOME), KEY);
  const text = JSON.stringify(sealed);
  assert.ok(!text.includes(KEY) && !text.includes(btoa(KEY)));
});

test('no code can read the encryption key', async () => {
  await sealApiKey(KEY, HOME);
  const [key] = stored.values();
  assert.equal(key.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', key));
});

test('nothing stored is no key, and not an error', async () => {
  assert.equal(await openApiKey(undefined, HOME), '');
});

test('a key does not open for another server, after a change, or without its encryption key', async () => {
  const sealed = await sealApiKey(KEY, HOME);
  const unreadable = { code: 'KeyUnreadable' };
  await assert.rejects(openApiKey(sealed, 'https://evil.test'), unreadable);
  await assert.rejects(openApiKey({ ...sealed, data: btoa('x'.repeat(42)) }, HOME), unreadable);
  await assert.rejects(openApiKey('ws_plain_text', HOME), unreadable);
  stored.clear();
  await assert.rejects(openApiKey(sealed, HOME), unreadable);
});

test('a failed save keeps the old key, and a good one drops it', async () => {
  const old = await sealApiKey(KEY, HOME);
  const next = await sealApiKey(KEY, HOME);
  assert.notEqual(old.iv, next.iv);
  assert.equal(await openApiKey(old, HOME), KEY);
  await forgetOldKeys(next.id);
  assert.deepEqual([...stored.keys()], [next.id]);
  assert.equal(await openApiKey(next, HOME), KEY);
  await forgetOldKeys();
  assert.equal(stored.size, 0);
});

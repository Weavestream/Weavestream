/**
 * Encrypts the API key before it goes into `chrome.storage.local`.
 *
 * The encryption key is an AES-256-GCM key in the extension's own IndexedDB.
 * It is not extractable: code can use it, but not read it. Content scripts
 * cannot open this database, because there `indexedDB` belongs to the website.
 *
 * This keeps the API key out of a plain copy of the settings. It does not stop
 * a person who can copy the complete browser profile: Chrome keeps both parts
 * there.
 */

import { ApiError } from './api.js';

const DB = 'weavestream-keys';
const STORE = 'keys';
const ID = 'api-key';

const done = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** Run one request on the key store. A write counts only after its commit. */
async function withStore(mode, action) {
  const open = indexedDB.open(DB, 1);
  open.onupgradeneeded = () => open.result.createObjectStore(STORE);
  const db = await done(open);
  try {
    const tx = db.transaction(STORE, mode);
    const committed = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    const [result] = await Promise.all([done(action(tx.objectStore(STORE))), committed]);
    return result;
  } finally {
    db.close();
  }
}

const toBase64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** The server address is authenticated too: the API key opens only for its own server. */
const params = (iv, origin) => ({
  name: 'AES-GCM',
  iv,
  additionalData: new TextEncoder().encode(origin),
});

/** @returns the encrypted form for `chrome.storage.local`. Every call uses a new encryption key. */
export async function sealApiKey(apiKey, origin) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    params(iv, origin),
    key,
    new TextEncoder().encode(apiKey),
  );
  const id = `${ID}-${crypto.randomUUID()}`;
  await withStore('readwrite', (store) => store.put(key, id));
  return { id, iv: toBase64(iv), data: toBase64(data) };
}

/**
 * The API key in clear text, or '' when none is stored. A stored key that does
 * not open is an error and not "no key", so the user hears why nothing works.
 */
export async function openApiKey(sealed, origin) {
  if (!sealed) return '';
  try {
    const key = await withStore('readonly', (store) => store.get(sealed.id));
    const clear = await crypto.subtle.decrypt(
      params(fromBase64(sealed.iv), origin),
      key,
      fromBase64(sealed.data),
    );
    return new TextDecoder().decode(clear);
  } catch {
    // The reason can hold browser internals, and the remedy is always the same.
    throw new ApiError(0, 'The saved API key cannot be read. Enter a key in Settings.', 'KeyUnreadable');
  }
}

/** Delete every encryption key except the one in use. Without it, old copies stay closed. */
export async function forgetOldKeys(keepId) {
  const ids = await withStore('readonly', (store) => store.getAllKeys());
  for (const id of ids) {
    if (id !== keepId) await withStore('readwrite', (store) => store.delete(id));
  }
}

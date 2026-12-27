/** The small part of IndexedDB that `lib/key-store.js` uses. Node has none. */
export const stored = new Map();

const later = (request, result) => {
  setTimeout(() => {
    request.result = result;
    request.onsuccess();
  }, 0);
  return request;
};

globalThis.indexedDB = {
  open: () =>
    later({}, {
      close: () => {},
      transaction: () => {
        const tx = {
          objectStore: () => ({
            put: (value, id) => later({}, void stored.set(id, value)),
            get: (id) => later({}, stored.get(id)),
            delete: (id) => later({}, void stored.delete(id)),
            getAllKeys: () => later({}, [...stored.keys()]),
          }),
        };
        setTimeout(() => tx.oncomplete(), 5);
        return tx;
      },
    }),
};

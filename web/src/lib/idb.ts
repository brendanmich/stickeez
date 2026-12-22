// A small promise wrapper over IndexedDB. Everything the phone keeps lives in one database:
//   kv:   the account (with its non-extractable keys) and the sync cursor
//   docs: Automerge documents by docId, as saved bytes
// Signing out deletes the whole database (plan §8.6).
const NAME = 'stickeez';
const STORES = ['kv', 'docs'] as const;
type StoreName = (typeof STORES)[number];

let opening: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  return (opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(NAME, 1);
    req.onupgradeneeded = () => {
      for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
    };
    req.onsuccess = () => {
      // Another tab deleting the database (sign-out) must not be blocked by this connection.
      req.result.onversionchange = () => {
        req.result.close();
        opening = undefined;
      };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  }));
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function get<T>(store: StoreName, key: string): Promise<T | undefined> {
  const db = await open();
  return done(db.transaction(store).objectStore(store).get(key)) as Promise<T | undefined>;
}

export async function getAll<T>(store: StoreName): Promise<Map<string, T>> {
  const db = await open();
  const os = db.transaction(store).objectStore(store);
  const [keys, values] = await Promise.all([done(os.getAllKeys()), done(os.getAll())]);
  return new Map(keys.map((k, i) => [String(k), values[i] as T]));
}

/** Writes several entries in one transaction, so they land together or not at all. */
export async function putMany(store: StoreName, entries: [string, unknown][]): Promise<void> {
  if (!entries.length) return;
  const db = await open();
  const tx = db.transaction(store, 'readwrite');
  for (const [k, v] of entries) tx.objectStore(store).put(v, k);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const put = (store: StoreName, key: string, value: unknown) => putMany(store, [[key, value]]);

export async function clear(store: StoreName): Promise<void> {
  const db = await open();
  await done(db.transaction(store, 'readwrite').objectStore(store).clear());
}

/** Deletes everything this app stored on the device. */
export async function wipe(): Promise<void> {
  const db = await opening?.catch(() => undefined);
  db?.close();
  opening = undefined;
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve(); // other tabs close on versionchange; the delete completes then
  });
}

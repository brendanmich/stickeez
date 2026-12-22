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
      // iOS can drop the connection while the app is in the background.
      req.result.onclose = () => (opening = undefined);
      resolve(req.result);
    };
    req.onerror = () => {
      opening = undefined;
      reject(req.error);
    };
  }));
}

/** Runs `f` on the open database, reopening once if the connection was lost underneath us. */
async function withDb<T>(f: (db: IDBDatabase) => Promise<T>): Promise<T> {
  try {
    return await f(await open());
  } catch (err) {
    if (!(err instanceof DOMException) || (err.name !== 'InvalidStateError' && err.name !== 'UnknownError')) throw err;
    opening = undefined;
    return f(await open());
  }
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function get<T>(store: StoreName, key: string): Promise<T | undefined> {
  return withDb((db) => done(db.transaction(store).objectStore(store).get(key)) as Promise<T | undefined>);
}

export function getAll<T>(store: StoreName): Promise<Map<string, T>> {
  return withDb(async (db) => {
    const os = db.transaction(store).objectStore(store);
    const [keys, values] = await Promise.all([done(os.getAllKeys()), done(os.getAll())]);
    return new Map(keys.map((k, i) => [String(k), values[i] as T]));
  });
}

/** Writes several entries in one transaction, so they land together or not at all. */
export async function putMany(store: StoreName, entries: [string, unknown][]): Promise<void> {
  if (!entries.length) return;
  await withDb(async (db) => {
    const tx = db.transaction(store, 'readwrite');
    for (const [k, v] of entries) tx.objectStore(store).put(v, k);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  });
}

export const put = (store: StoreName, key: string, value: unknown) => putMany(store, [[key, value]]);

export async function clear(store: StoreName): Promise<void> {
  await withDb((db) => done(db.transaction(store, 'readwrite').objectStore(store).clear()));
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

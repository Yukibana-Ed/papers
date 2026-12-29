// The vault kept in this browser: a MemoryAdapter whose changes are written to IndexedDB.

import { MemoryAdapter, type AdapterChange } from '@yukibana/papers-vault-engine';

const DB = 'vault-engine';
const STORE = 'files';

function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB, 1);
        req.addEventListener('upgradeneeded', () => req.result.createObjectStore(STORE));
        req.addEventListener('success', () => resolve(req.result));
        req.addEventListener('error', () => reject(req.error ?? new Error('IndexedDB failed')));
    });
}

function done(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.addEventListener('complete', () => resolve());
        tx.addEventListener('error', () => reject(tx.error ?? new Error('IndexedDB write failed')));
    });
}

/** Every stored file, by vault path. */
async function readAll(db: IDBDatabase): Promise<Record<string, string | Uint8Array>> {
    const tx = db.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = store.getAllKeys();
        req.addEventListener('success', () => resolve(req.result));
        req.addEventListener('error', () => reject(req.error ?? new Error('IndexedDB read failed')));
    });
    const values = await new Promise<unknown[]>((resolve, reject) => {
        const req = store.getAll();
        req.addEventListener('success', () => resolve(req.result));
        req.addEventListener('error', () => reject(req.error ?? new Error('IndexedDB read failed')));
    });
    const out: Record<string, string | Uint8Array> = {};
    keys.forEach((k, i) => {
        const v = values[i];
        if (typeof k === 'string' && (typeof v === 'string' || v instanceof Uint8Array)) out[k] = v;
    });
    return out;
}

/**
 * The stored vault as a MemoryAdapter, seeded with `fallback` when nothing is stored. Every later change is written
 * back; writes are queued so they land in order.
 */
export async function openStoredVault(
    fallback: () => Record<string, string>,
): Promise<{ adapter: MemoryAdapter; replace(files: Record<string, string | Uint8Array>): Promise<void> }> {
    const db = await openDb();
    const stored = await readAll(db);
    const adapter = new MemoryAdapter('browser');
    const initial = Object.keys(stored).length > 0 ? stored : fallback();
    adapter.seed(initial);
    let queue = Promise.resolve();
    const run = async (previous: Promise<void>, fn: (store: IDBObjectStore) => void): Promise<void> => {
        await previous;
        const tx = db.transaction(STORE, 'readwrite');
        fn(tx.objectStore(STORE));
        try {
            await done(tx);
        } catch (e) {
            console.error(e);
        }
    };
    const write = (fn: (store: IDBObjectStore) => void) => {
        queue = run(queue, fn);
    };
    if (Object.keys(stored).length === 0) write(store => Object.entries(initial).forEach(([k, v]) => store.put(v, k)));
    adapter.onChange = (change: AdapterChange) => {
        if (change.kind === 'write') write(store => store.put(change.data, change.path));
        else if (change.kind === 'remove') write(store => store.delete(change.path));
    };
    return {
        adapter,
        async replace(files) {
            write(store => {
                store.clear();
                for (const [k, v] of Object.entries(files)) store.put(v, k);
            });
            await queue;
        },
    };
}

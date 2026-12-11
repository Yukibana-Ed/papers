/** The last PDF each project built in this browser, kept on the content origin (it is the user's content), so that a
 *  project opened again shows its pages at once while the engine builds it anew. One record per project, in
 *  IndexedDB; a browser that keeps nothing shows nothing until the build. No function here throws. */

const DB = 'yukibana-papers-frame';
const STORE = 'last-build';
/** The largest PDF kept. */
const MAX_PDF = 64 * 1024 * 1024;

/** A kept build: its PDF, and its SyncTeX text when it had one. */
export interface LastBuild {
    readonly pdf: Uint8Array;
    readonly synctex: string | null;
}

let opened: Promise<IDBDatabase> | null = null;

function database(): Promise<IDBDatabase> {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(DB, 1);
        open.addEventListener('upgradeneeded', () => open.result.createObjectStore(STORE));
        open.addEventListener('success', () => resolve(open.result));
        open.addEventListener('error', () => reject(open.error ?? new Error('IndexedDB failed')));
        open.addEventListener('blocked', () => reject(new Error('IndexedDB is blocked')));
    }).catch((e: unknown) => {
        opened = null;
        throw e;
    });
    return opened;
}

async function run<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
    try {
        const db = await database();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, mode);
            const r = f(tx.objectStore(STORE));
            tx.addEventListener('complete', () => resolve(r.result));
            tx.addEventListener('error', () => reject(tx.error ?? new Error('IndexedDB failed')));
            tx.addEventListener('abort', () => reject(tx.error ?? new Error('IndexedDB failed')));
        });
    } catch {
        return undefined;
    }
}

/** The build kept for project `key`, or null. */
export async function lastBuild(key: string): Promise<LastBuild | null> {
    const v: unknown = await run('readonly', s => s.get(key) as IDBRequest<unknown>);
    if (typeof v !== 'object' || v === null) return null;
    const pdf: unknown = Reflect.get(v, 'pdf');
    const synctex: unknown = Reflect.get(v, 'synctex');
    return pdf instanceof Uint8Array && (typeof synctex === 'string' || synctex === null) ? { pdf, synctex } : null;
}

/** Keeps `build` for project `key`, in place of the one kept before; a PDF over 64 MB is not kept. */
export async function keepBuild(key: string, build: LastBuild): Promise<void> {
    if (build.pdf.length <= MAX_PDF) await run('readwrite', s => s.put({ pdf: build.pdf, synctex: build.synctex }, key));
}

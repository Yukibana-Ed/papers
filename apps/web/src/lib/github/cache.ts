/** What this browser keeps of what GitHub gave, so that a project opens again without asking for it: blobs by their git
 *  SHA, and a branch's file list at the commit it was read. A blob is immutable, and a list is used only for its own
 *  commit, so neither is ever stale. Kept in IndexedDB; a browser that keeps nothing (private windows, storage switched
 *  off) asks GitHub every time. No function here throws. */

import type { TreeEntry } from '#lib/github/api.ts';

const DB = 'yukibana-papers-github';
const BLOBS = 'blobs';
const TREES = 'trees';
/** The largest blob kept: larger ones are read again when used. */
const MAX_KEPT = 16 * 1024 * 1024;

let opened: Promise<IDBDatabase> | null = null;

function database(): Promise<IDBDatabase> {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(DB, 1);
        open.addEventListener('upgradeneeded', () => {
            open.result.createObjectStore(BLOBS);
            open.result.createObjectStore(TREES);
        });
        open.addEventListener('success', () => resolve(open.result));
        open.addEventListener('error', () => reject(open.error ?? new Error('IndexedDB failed')));
        open.addEventListener('blocked', () => reject(new Error('IndexedDB is blocked')));
    }).catch((e: unknown) => {
        opened = null;
        throw e;
    });
    return opened;
}

async function run<T>(store: string, mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>[]): Promise<(T | undefined)[]> {
    try {
        const db = await database();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(store, mode);
            const requests = f(tx.objectStore(store));
            tx.addEventListener('complete', () => resolve(requests.map(r => r.result)));
            tx.addEventListener('error', () => reject(tx.error ?? new Error('IndexedDB failed')));
            tx.addEventListener('abort', () => reject(tx.error ?? new Error('IndexedDB failed')));
        });
    } catch {
        return [];
    }
}

/** The kept blobs of `shas`: sha → bytes, for those kept. */
export async function keptBlobs(shas: readonly string[]): Promise<Map<string, Uint8Array>> {
    if (shas.length === 0) return new Map();
    const found = await run(BLOBS, 'readonly', s => shas.map(sha => s.get(sha) as IDBRequest<unknown>));
    const out = new Map<string, Uint8Array>();
    found.forEach((v, i) => {
        const sha = shas[i];
        if (sha !== undefined && v instanceof Uint8Array) out.set(sha, v);
    });
    return out;
}

/** Keeps `blobs` (sha → bytes, each the blob of that git SHA), apart from those over 16 MB. */
export async function keepBlobs(blobs: Iterable<readonly [string, Uint8Array]>): Promise<void> {
    const kept = [...blobs].filter(([, bytes]) => bytes.length <= MAX_KEPT);
    if (kept.length > 0) await run(BLOBS, 'readwrite', s => kept.map(([sha, bytes]) => s.put(bytes, sha)));
}

/** The files of commit `commit` as kept for `branch` (`keepTree`), or null when another commit's are kept, or none. */
export async function keptTree(branch: string, commit: string): Promise<TreeEntry[] | null> {
    const [v] = await run(TREES, 'readonly', s => [s.get(branch) as IDBRequest<unknown>]);
    if (typeof v !== 'object' || v === null) return null;
    const r = v as Record<string, unknown>;
    const files = r['files'];
    return r['commit'] === commit && Array.isArray(files) && files.every(isEntry) ? files : null;
}

/** Keeps `files`, the files of commit `commit`, for `branch` (any key naming one branch of one repository), in place
 *  of what was kept for it. */
export async function keepTree(branch: string, commit: string, files: readonly TreeEntry[]): Promise<void> {
    await run(TREES, 'readwrite', s => [s.put({ commit, files }, branch)]);
}

function isEntry(x: unknown): x is TreeEntry {
    if (typeof x !== 'object' || x === null) return false;
    const r = x as Record<string, unknown>;
    return typeof r['path'] === 'string' && typeof r['sha'] === 'string' && typeof r['size'] === 'number';
}

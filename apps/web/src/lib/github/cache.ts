/** What this browser keeps of what GitHub gave, so that a project opens again without asking for it: blobs by their git
 *  SHA, and commits' file lists. Both are immutable, so neither is ever stale. Kept in IndexedDB within a budget, the
 *  least recently used going first (`sweep`), and only for one person at a time (`claim`); a browser that keeps nothing
 *  (private windows, storage switched off) asks GitHub every time. No function here throws. */

import type { TreeEntry } from '#lib/github/api.ts';

const DB = 'yukibana-papers-github';
const BLOBS = 'blobs';
/** sha → `{ size, used }`, beside each kept blob: what `sweep` goes by. */
const USE = 'blob-use';
const TREES = 'trees';
const META = 'meta';
/** The largest blob kept: larger ones are read again when used. */
export const MAX_KEPT = 16 * 1024 * 1024;
/** How many bytes of blobs are kept at most, and what a sweep brings them down to. */
const BLOB_BUDGET = 256 * 1024 * 1024;
const BLOB_AFTER_SWEEP = 192 * 1024 * 1024;
/** How many commits' file lists are kept at most. */
const TREE_BUDGET = 24;

let opened: Promise<IDBDatabase> | null = null;

function database(): Promise<IDBDatabase> {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(DB, 2);
        open.addEventListener('upgradeneeded', () => {
            // Version 1 kept blobs without their use and trees by branch: a cache, so it starts again.
            for (const name of Array.from(open.result.objectStoreNames)) open.result.deleteObjectStore(name);
            for (const name of [BLOBS, USE, TREES, META]) open.result.createObjectStore(name);
        });
        open.addEventListener('success', () => {
            resolve(open.result);
            void sweep();
        });
        open.addEventListener('error', () => reject(open.error ?? new Error('IndexedDB failed')));
        open.addEventListener('blocked', () => reject(new Error('IndexedDB is blocked')));
    }).catch((e: unknown) => {
        opened = null;
        throw e;
    });
    return opened;
}

/** Runs the requests `f` makes in one transaction of `stores`, and gives their results; none when IndexedDB failed. */
async function run(stores: string | string[], mode: IDBTransactionMode, f: (tx: IDBTransaction) => readonly { readonly result: unknown }[]): Promise<unknown[]> {
    try {
        const db = await database();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(stores, mode);
            const requests = f(tx);
            tx.addEventListener('complete', () => resolve(requests.map(r => r.result)));
            tx.addEventListener('error', () => reject(tx.error ?? new Error('IndexedDB failed')));
            tx.addEventListener('abort', () => reject(tx.error ?? new Error('IndexedDB failed')));
        });
    } catch {
        return [];
    }
}

/** The kept blobs of `shas`: sha → bytes, for those kept. Each one found counts as used now. */
export async function keptBlobs(shas: readonly string[]): Promise<Map<string, Uint8Array>> {
    if (shas.length === 0) return new Map();
    const found = await run(BLOBS, 'readonly', tx => shas.map(sha => tx.objectStore(BLOBS).get(sha)));
    const out = new Map<string, Uint8Array>();
    found.forEach((v, i) => {
        const sha = shas[i];
        if (sha !== undefined && v instanceof Uint8Array) out.set(sha, v);
    });
    if (out.size > 0) {
        const now = Date.now();
        void run(USE, 'readwrite', tx => [...out].map(([sha, bytes]) => tx.objectStore(USE).put({ size: bytes.length, used: now }, sha)));
    }
    return out;
}

/** Keeps `blobs` (sha → bytes, each the blob of that git SHA), apart from those over `MAX_KEPT`. */
export async function keepBlobs(blobs: Iterable<readonly [string, Uint8Array]>): Promise<void> {
    const kept = [...blobs].filter(([, bytes]) => bytes.length <= MAX_KEPT);
    if (kept.length === 0) return;
    const now = Date.now();
    await run([BLOBS, USE], 'readwrite', tx =>
        kept.flatMap(([sha, bytes]) => [tx.objectStore(BLOBS).put(bytes, sha), tx.objectStore(USE).put({ size: bytes.length, used: now }, sha)]),
    );
}

/** The files of `commit` of `repo` (any key naming one repository) as kept (`keepTree`), or null when they are not. */
export async function keptTree(repo: string, commit: string): Promise<TreeEntry[] | null> {
    const key = `${repo}@${commit}`;
    const [v] = await run(TREES, 'readonly', tx => [tx.objectStore(TREES).get(key)]);
    if (typeof v !== 'object' || v === null) return null;
    const files: unknown = Reflect.get(v, 'files');
    if (!Array.isArray(files) || !files.every(isEntry)) return null;
    void run(TREES, 'readwrite', tx => [tx.objectStore(TREES).put({ files, used: Date.now() }, key)]);
    return files;
}

/** Keeps `files`, the files of `commit` of `repo`. */
export async function keepTree(repo: string, commit: string, files: readonly TreeEntry[]): Promise<void> {
    await run(TREES, 'readwrite', tx => [tx.objectStore(TREES).put({ files, used: Date.now() }, `${repo}@${commit}`)]);
}

/** Makes what is kept `login`'s: what someone else's sessions kept is forgotten first. What was kept before anyone
 *  claimed it is the first person's. */
export async function claim(login: string): Promise<void> {
    const [owner] = await run(META, 'readonly', tx => [tx.objectStore(META).get('login')]);
    if (owner === login) return;
    if (owner === undefined) {
        await run(META, 'readwrite', tx => [tx.objectStore(META).put(login, 'login')]);
        return;
    }
    await run([BLOBS, USE, TREES, META], 'readwrite', tx => [
        tx.objectStore(BLOBS).clear(),
        tx.objectStore(USE).clear(),
        tx.objectStore(TREES).clear(),
        tx.objectStore(META).put(login, 'login'),
    ]);
}

/** Forgets everything kept, for signing out: the next person in this browser starts from nothing. */
export async function forget(): Promise<void> {
    await run([BLOBS, USE, TREES, META], 'readwrite', tx => [
        tx.objectStore(BLOBS).clear(),
        tx.objectStore(USE).clear(),
        tx.objectStore(TREES).clear(),
        tx.objectStore(META).clear(),
    ]);
}

/** Brings what is kept within its budget: once blobs are over `BLOB_BUDGET` bytes, those used longest ago go until
 *  `BLOB_AFTER_SWEEP` are left; file lists used longest ago go until `TREE_BUDGET` are left. */
export async function sweep(): Promise<void> {
    const [keys, uses] = await run(USE, 'readonly', tx => [tx.objectStore(USE).getAllKeys(), tx.objectStore(USE).getAll()]);
    const drop = overBudget(
        entries(keys, uses, (u, sha) => ({ sha, size: num(u, 'size'), used: num(u, 'used') })),
        BLOB_BUDGET,
        BLOB_AFTER_SWEEP,
    );
    if (drop.length > 0) await run([BLOBS, USE], 'readwrite', tx => drop.flatMap(sha => [tx.objectStore(BLOBS).delete(sha), tx.objectStore(USE).delete(sha)]));
    const [treeKeys, trees] = await run(TREES, 'readonly', tx => [tx.objectStore(TREES).getAllKeys(), tx.objectStore(TREES).getAll()]);
    const old = overBudget(
        entries(treeKeys, trees, (t, sha) => ({ sha, size: 1, used: num(t, 'used') })),
        TREE_BUDGET,
        TREE_BUDGET,
    );
    if (old.length > 0) await run(TREES, 'readwrite', tx => old.map(key => tx.objectStore(TREES).delete(key)));
}

/** The keys of `items` to drop, least recently used first, so that what stays comes to at most `after` in size; none
 *  while all of them come to at most `budget`. Precondition: `after` ≤ `budget`. */
export function overBudget(items: readonly { readonly sha: string; readonly size: number; readonly used: number }[], budget: number, after: number): string[] {
    let total = items.reduce((n, x) => n + x.size, 0);
    if (total <= budget) return [];
    const out: string[] = [];
    for (const x of items.toSorted((a, b) => a.used - b.used)) {
        if (total <= after) break;
        out.push(x.sha);
        total -= x.size;
    }
    return out;
}

/** `keys` and `values` of a store read together, as `f` makes each pair; keys that are not strings are left out. */
function entries<T>(keys: unknown, values: unknown, f: (value: unknown, key: string) => T): T[] {
    const vs = Array.isArray(values) ? values : [];
    return (Array.isArray(keys) ? keys : []).flatMap((key: unknown, i) => (typeof key === 'string' ? [f(vs[i], key)] : []));
}

/** The number `x` has at `field`, or 0. */
function num(x: unknown, field: string): number {
    const v: unknown = typeof x === 'object' && x !== null ? Reflect.get(x, field) : undefined;
    return typeof v === 'number' ? v : 0;
}

function isEntry(x: unknown): x is TreeEntry {
    if (typeof x !== 'object' || x === null) return false;
    return typeof Reflect.get(x, 'path') === 'string' && typeof Reflect.get(x, 'sha') === 'string' && typeof Reflect.get(x, 'size') === 'number';
}

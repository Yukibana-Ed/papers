import { TEXTS_PER_CALL } from '#lib/github/api.ts';
import { gitBlobSha } from '#lib/model/blob-sha.ts';
import { keepBlobs, keptBlobs } from '#lib/github/cache.ts';
import { MAX_TEXT } from '#lib/model/needed.ts';

/** Where a `BlobStore` reads blobs it does not keep: a repository on GitHub, or a test's. */
export interface BlobSource {
    /** The texts of `shas` (at most `TEXTS_PER_CALL`) that come as text: sha → text, whose UTF-8 bytes are the blob. A
     *  blob left out is read by `bytes`, so a call that fails for these blobs alone gives an empty map; it throws only
     *  for what fails every read (the sign-in), and every read of the call fails with it. */
    texts(shas: readonly string[]): Promise<ReadonlyMap<string, string>>;
    /** The bytes of blob `sha`; throws when they cannot be had, with why. */
    bytes(sha: string): Promise<Uint8Array>;
}

/** Where a `BlobStore` keeps what it read: this browser's IndexedDB (`cache.ts`), or a test's. */
export interface BlobKeeper {
    /** The kept blobs of `shas`: sha → bytes, for those kept. */
    kept(shas: readonly string[]): Promise<ReadonlyMap<string, Uint8Array>>;
    /** Keeps `blobs` (sha → bytes, each checked against its SHA). */
    keep(blobs: readonly (readonly [string, Uint8Array])[]): Promise<void>;
}

/** The blob could not be read: `message` says why, as a clause to show. */
export class BlobUnread extends Error {}

const browserKeeper: BlobKeeper = { kept: keptBlobs, keep: keepBlobs };

/** How many calls for texts are in flight at most, and how many for bytes. */
const TEXT_CALLS_AT_ONCE = 4;
const BYTE_CALLS_AT_ONCE = 24;

interface Wanted {
    readonly sha: string;
    readonly size: number;
    readonly resolve: (bytes: Uint8Array) => void;
    readonly reject: (e: unknown) => void;
}

/** The one way a session reads the contents of a repository's files: by blob SHA. Reads asked for together (in one
 *  turn of the event loop) go together: what this browser kept first, then texts a hundred to a call (measured
 *  2026-12-04: 300 files in 0.6 to 1.5 s, against 3.6 to 4 s one by one), then the rest one by one, 24 at a time. A
 *  blob asked for again while it is being read is the same read. Every blob read is checked against its SHA (texts by
 *  their source), and kept. */
export class BlobStore {
    readonly #source: BlobSource;
    readonly #keeper: BlobKeeper;
    readonly #reading = new Map<string, Promise<Uint8Array>>();
    #queue: Wanted[] = [];

    constructor(source: BlobSource, keeper: BlobKeeper = browserKeeper) {
        this.#source = source;
        this.#keeper = keeper;
    }

    /** The bytes of blob `sha`, whose size is `size` when known (a file larger than `MAX_TEXT` is not asked for as text).
     *  Promises: the bytes' git SHA is `sha`. Throws `BlobUnread` when they cannot be had, or what the source threw. */
    read(sha: string, size = 0): Promise<Uint8Array> {
        const going = this.#reading.get(sha);
        if (going) return going;
        const p = new Promise<Uint8Array>((resolve, reject) => {
            if (this.#queue.length === 0) setTimeout(() => void this.#flush(), 0);
            this.#queue.push({ sha, size, resolve, reject });
        });
        this.#reading.set(sha, p);
        const forget = (): void => {
            if (this.#reading.get(sha) === p) this.#reading.delete(sha);
        };
        p.then(forget, forget);
        return p;
    }

    async #flush(): Promise<void> {
        const all = this.#queue;
        this.#queue = [];
        const kept = await this.#keeper.kept(all.map(w => w.sha)).catch(() => new Map<string, Uint8Array>());
        const left: Wanted[] = [];
        for (const w of all) {
            const bytes = kept.get(w.sha);
            if (bytes === undefined) left.push(w);
            else w.resolve(bytes);
        }
        const fetched: [string, Uint8Array][] = [];
        const give = (w: Wanted, bytes: Uint8Array): void => {
            fetched.push([w.sha, bytes]);
            w.resolve(bytes);
        };
        const rest = new Set(left);
        const small = left.filter(w => w.size <= MAX_TEXT);
        const calls: Wanted[][] = [];
        for (let i = 0; i < small.length; i += TEXTS_PER_CALL) calls.push(small.slice(i, i + TEXTS_PER_CALL));
        await pool(calls, TEXT_CALLS_AT_ONCE, async call => {
            let texts: ReadonlyMap<string, string>;
            try {
                texts = await this.#source.texts(call.map(w => w.sha));
            } catch (e) {
                for (const w of call) {
                    rest.delete(w);
                    w.reject(e);
                }
                return;
            }
            for (const w of call) {
                const text = texts.get(w.sha);
                if (text === undefined) continue;
                rest.delete(w);
                give(w, new TextEncoder().encode(text));
            }
        });
        await pool([...rest], BYTE_CALLS_AT_ONCE, async w => {
            try {
                const bytes = await this.#source.bytes(w.sha);
                if ((await gitBlobSha(bytes)) === w.sha) give(w, bytes);
                else w.reject(new BlobUnread('GitHub gave other contents'));
            } catch (e) {
                w.reject(e);
            }
        });
        void this.#keeper.keep(fetched).catch(() => {});
    }
}

/** `f` of each of `items`, in their order, run `n` at a time. Rejects with the first error `f` throws (the runs already
 *  started go on). */
export async function pool<T, R>(items: readonly T[], n: number, f: (t: T) => Promise<R>): Promise<R[]> {
    const out: R[] = [];
    let next = 0;
    await Promise.all(
        Array.from({ length: Math.min(n, items.length) }, async () => {
            while (next < items.length) {
                const i = next++;
                const item = items[i];
                if (item !== undefined) out[i] = await f(item);
            }
        }),
    );
    return out;
}

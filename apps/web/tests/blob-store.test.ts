import { describe, expect, it, vi } from 'vitest';
import { BlobStore, BlobUnread, type BlobKeeper, type BlobSource } from '#lib/github/blobs.ts';
import { overBudget } from '#lib/github/cache.ts';
import { gitBlobSha } from '#lib/model/blob-sha.ts';

const enc = new TextEncoder();

/** A repository of `texts` (as their bytes), read through a source that counts its calls. */
async function repository(texts: readonly string[], failTexts = false): Promise<{ shas: string[]; source: BlobSource & { calls: string[] } }> {
    const blobs = new Map(await Promise.all(texts.map(async t => [await gitBlobSha(enc.encode(t)), t] as const)));
    const calls: string[] = [];
    return {
        shas: [...blobs.keys()],
        source: {
            calls,
            texts: vi.fn(async (shas: readonly string[]) => {
                calls.push(`texts ${shas.length}`);
                if (failTexts) return new Map<string, string>();
                return new Map(shas.flatMap(sha => (blobs.has(sha) ? [[sha, blobs.get(sha) ?? ''] as const] : [])));
            }),
            bytes: vi.fn(async (sha: string) => {
                calls.push(`bytes ${sha.slice(0, 4)}`);
                const t = blobs.get(sha);
                if (t === undefined) throw new BlobUnread('GitHub did not give it');
                return enc.encode(t);
            }),
        },
    };
}

/** A keeper that keeps in memory. */
function memory(): BlobKeeper & { store: Map<string, Uint8Array> } {
    const store = new Map<string, Uint8Array>();
    return {
        store,
        kept: async shas => new Map(shas.flatMap(sha => (store.has(sha) ? [[sha, store.get(sha) ?? new Uint8Array()] as const] : []))),
        keep: async blobs => {
            for (const [sha, bytes] of blobs) store.set(sha, bytes);
        },
    };
}

describe('BlobStore', () => {
    it('reads a blob asked for twice, by two files, once', async () => {
        const { shas, source } = await repository(['a\n', 'b\n']);
        const store = new BlobStore(source, memory());
        const [a1, a2, b] = await Promise.all([store.read(shas[0] ?? ''), store.read(shas[0] ?? ''), store.read(shas[1] ?? '')]);
        expect(new TextDecoder().decode(a1)).toBe('a\n');
        expect(a2).toBe(a1);
        expect(new TextDecoder().decode(b)).toBe('b\n');
        expect(source.calls).toEqual(['texts 2']);
    });

    it('gives every file of a blob that several batches share, whichever batch gives nothing', async () => {
        // 150 files over 101 blobs: the shared blob sits in both text calls, and the first call fails.
        const texts = Array.from({ length: 101 }, (_, i) => `file ${i}\n`);
        const { shas, source } = await repository(texts);
        let first = true;
        const flaky: BlobSource = {
            texts: async s => {
                if (first) {
                    first = false;
                    return new Map<string, string>();
                }
                return source.texts(s);
            },
            bytes: sha => source.bytes(sha),
        };
        const store = new BlobStore(flaky, memory());
        const wanted = [...shas, ...shas.slice(0, 49)];
        const got = await Promise.all(wanted.map(sha => store.read(sha)));
        expect(got.map(b => new TextDecoder().decode(b))).toEqual(wanted.map(sha => texts[shas.indexOf(sha)]));
    });

    it('fails every read of a text call that throws (signed out), without reading them one by one', async () => {
        const { shas, source } = await repository(['p\n', 'q\n']);
        const signedOut = new Error('Sign in');
        const store = new BlobStore({ texts: () => Promise.reject(signedOut), bytes: sha => source.bytes(sha) }, memory());
        const reads = shas.map(sha => store.read(sha));
        for (const r of reads) await expect(r).rejects.toBe(signedOut);
        expect(source.calls).toEqual([]);
    });

    it('reads one by one what does not come as text, keeps what it read, and checks bytes against their SHA', async () => {
        const { shas, source } = await repository(['x\n', 'y\n'], true);
        const keeper = memory();
        const store = new BlobStore(source, keeper);
        await store.read(shas[0] ?? '');
        expect(source.calls).toEqual(['texts 1', `bytes ${shas[0]?.slice(0, 4)}`]);
        await vi.waitFor(() => expect(keeper.store.size).toBe(1));
        source.calls.length = 0;
        await store.read(shas[0] ?? '');
        expect(source.calls).toEqual([]);
        // A file over the largest text is not asked for as text.
        await store.read(shas[1] ?? '', 3 * 1024 * 1024);
        expect(source.calls).toEqual([`bytes ${shas[1]?.slice(0, 4)}`]);
        const liar = new BlobStore({ texts: async () => new Map(), bytes: async () => enc.encode('not it') }, memory());
        await expect(liar.read(shas[0] ?? '')).rejects.toBeInstanceOf(BlobUnread);
    });
});

describe('overBudget', () => {
    it('drops the least recently used down to what is left after, only once over the budget', () => {
        const items = [
            { sha: 'a', size: 4, used: 3 },
            { sha: 'b', size: 4, used: 1 },
            { sha: 'c', size: 4, used: 2 },
        ];
        expect(overBudget(items, 12, 8)).toEqual([]);
        expect(overBudget(items, 10, 4)).toEqual(['b', 'c']);
    });
});

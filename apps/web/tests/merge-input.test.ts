import { describe, expect, it, vi } from 'vitest';
import { MergeUnread, mergeInput } from '#lib/project/merge-input.ts';
import { gitBlobSha } from '#lib/model/blob-sha.ts';

const enc = new TextEncoder();
const order = (a: string, b: string): number => a.localeCompare(b);

/** Blob store of `texts`: sha → bytes, and the SHA of each. */
async function blobs(texts: Record<string, string>): Promise<{ sha: Record<string, string>; read: (sha: string) => Promise<Uint8Array> }> {
    const sha: Record<string, string> = {};
    const bytes = new Map<string, Uint8Array>();
    for (const [name, t] of Object.entries(texts)) {
        sha[name] = await gitBlobSha(enc.encode(t));
        bytes.set(sha[name] ?? '', enc.encode(t));
    }
    return {
        sha,
        read: vi.fn(async (s: string) => {
            const b = bytes.get(s);
            if (!b) throw new Error('GitHub did not give it');
            return b;
        }),
    };
}

describe('mergeInput', () => {
    it('merges a file the same whether the session holds it as text or never opened it', async () => {
        const { sha, read } = await blobs({ base: 'a\nb\n', theirs: 'a\nB\n', mine: 'A\nb\n' });
        const tree = (s: string | undefined): Map<string, string> => new Map([['notes.md', s ?? '']]);
        const held = await mergeInput(tree(sha['base']), tree(sha['theirs']), tree(sha['mine']), new Map([['notes.md', 'A\nb\n']]), read, order);
        expect(held.files).toEqual([{ path: 'notes.md', from: null, binary: false, base: 'a\nb\n', incoming: 'a\nB\n', mine: 'A\nb\n' }]);
        // Not opened: the session's file is the committed one, which the new head changed.
        const listed = await mergeInput(tree(sha['base']), tree(sha['theirs']), tree(sha['base']), new Map(), read, order);
        expect(listed.files).toEqual([{ path: 'notes.md', from: null, binary: false, base: 'a\nb\n', incoming: 'a\nB\n', mine: 'a\nb\n' }]);
    });

    it('is not made when a version it needs cannot be read', async () => {
        const { sha, read } = await blobs({ base: 'a\n', mine: 'a\nmine\n' });
        const lost = 'f'.repeat(40);
        const made = mergeInput(new Map([['main.tex', sha['base'] ?? '']]), new Map([['main.tex', lost]]), new Map([['main.tex', sha['mine'] ?? '']]), new Map(), read, order);
        await expect(made).rejects.toBeInstanceOf(MergeUnread);
        await expect(made).rejects.toThrow('Could not read main.tex: GitHub did not give it');
    });

    it('keeps what only the session changed, unread, and leaves alone what both have the same', async () => {
        const { sha, read } = await blobs({ a: 'a\n', b: 'b\n', img: '\u0000PNG' });
        const base = new Map([
            ['same.tex', sha['a'] ?? ''],
            ['mine.tex', sha['a'] ?? ''],
            ['gone.png', sha['img'] ?? ''],
        ]);
        const incoming = new Map(base);
        const mine = new Map([
            ['same.tex', sha['a'] ?? ''],
            ['mine.tex', sha['b'] ?? ''],
            ['new.png', sha['img'] ?? ''],
        ]);
        const input = await mergeInput(base, incoming, mine, new Map([['mine.tex', 'b\n']]), read, order);
        expect(input.files).toEqual([]);
        expect(input.kept.toSorted((x, y) => order(x.path, y.path))).toEqual([
            { path: 'gone.png', file: null },
            { path: 'mine.tex', file: { sha: sha['b'], text: 'b\n' } },
            { path: 'new.png', file: { sha: sha['img'], text: null } },
        ]);
        expect(read).not.toHaveBeenCalled();
    });

    it('gives a file that is not text on some side by its SHAs, added and deleted ones too', async () => {
        const { sha, read } = await blobs({ text: 'x\n', img: '\u0000PNG' });
        const input = await mergeInput(
            new Map([['f', sha['text'] ?? '']]),
            new Map([
                ['f', sha['img'] ?? ''],
                ['added.png', sha['img'] ?? ''],
            ]),
            new Map([['f', sha['text'] ?? '']]),
            new Map(),
            read,
            order,
        );
        expect(input.files).toEqual([
            { path: 'added.png', from: null, binary: true, base: null, incoming: sha['img'], mine: null },
            { path: 'f', from: null, binary: true, base: sha['text'], incoming: sha['img'], mine: sha['text'] },
        ]);
    });
});

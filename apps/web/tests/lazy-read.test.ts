// @vitest-environment happy-dom
import { flushSync } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { ReviewSource } from '#lib/review/source.svelte.ts';
import { Session, type SessionBackend } from '#lib/session.svelte.ts';

const MAIN = 'main.tex';
const NOTES = 'notes.md';
const NOTES_SHA = 'b'.repeat(40);
const NOTES_TEXT = '# Notes\n';

/** A session whose room holds `MAIN`, with `NOTES` committed but not read; `openText` acts as the room does: the file
 *  comes into the room's document, then `opened` makes it committed. */
function session(): { s: Session; sync: () => void; openText: ReturnType<typeof vi.fn> } {
    const doc = new Y.Doc();
    doc.getMap<Y.Text>('files').set(MAIN, new Y.Text('x'));
    const s = new Session({
        repo: { owner: 'o', name: 'r' },
        me: 'me',
        users: {},
        files: { [MAIN]: 'x' },
        order: [MAIN],
        base: { [MAIN]: 'x' },
        branches: { main: { name: 'main', users: [], pr: null } },
        branch: 'main',
        commits: [],
        threads: [],
        presence: [],
        otherFiles: [NOTES],
        blobs: { [NOTES]: NOTES_SHA },
        sizes: { [NOTES_SHA]: NOTES_TEXT.length },
    });
    s.source = new ReviewSource(doc, new Y.Doc(), 'me');
    const sync = (): void => {
        flushSync();
        const tree = s.tree;
        if (!tree) return;
        const now = new Map([...tree.textPaths].map(([key, path]) => [path, tree.files.get(key)?.toJSON() ?? '']));
        for (const [path, text] of now) if (s.files[path] !== text) s.edit(path, text);
        for (const path of Object.keys(s.files)) if (!now.has(path)) s.dropped(path);
        flushSync();
    };
    const openText = vi.fn(async (path: string, _sha: string, text: string) => {
        doc.getMap<Y.Text>('files').set(path, new Y.Text(text));
        s.opened(path, text);
    });
    const backend: SessionBackend = {
        commit: vi.fn(async () => 'c'.repeat(40)),
        blob: vi.fn(async () => new TextEncoder().encode(NOTES_TEXT)),
        upload: vi.fn(),
        prepareMerge: vi.fn(),
        applyMerge: vi.fn(),
        settled: vi.fn(),
        openText,
        remember: vi.fn(),
    };
    s.backend = backend;
    return { s, sync, openText };
}

describe('a file read after the session began', () => {
    it('opens as committed: no change, and no entry left at its path once renamed', async () => {
        const { s, sync } = session();
        await s.read(NOTES);
        sync();
        expect(s.files[NOTES]).toBe(NOTES_TEXT);
        expect(s.changes).toEqual([]);
        s.move([[NOTES, 'docs/notes.md']]);
        sync();
        expect(s.entries).toEqual(['docs/notes.md', MAIN]);
    });

    it('moved before it was read, it opens as a new file at its new path, and the old one is deleted', async () => {
        const { s, sync, openText } = session();
        s.move([[NOTES, 'docs/notes.md']]);
        flushSync();
        await s.read('docs/notes.md');
        sync();
        expect(openText).not.toHaveBeenCalled();
        expect(s.files['docs/notes.md']).toBe(NOTES_TEXT);
        expect(s.changes.map(c => `${c.kind} ${c.file}`).toSorted()).toEqual(['added docs/notes.md']);
        expect(s.treeChanges.map(c => `${c.kind} ${c.path}`)).toEqual([`deleted ${NOTES}`]);
    });

    it('is read again when opened after a failed read', async () => {
        const { s, sync } = session();
        const blob = vi.fn().mockRejectedValueOnce(new Error('GitHub did not answer')).mockResolvedValue(new TextEncoder().encode(NOTES_TEXT));
        if (s.backend) s.backend = { ...s.backend, blob };
        await s.read(NOTES);
        flushSync();
        expect(s.unread[NOTES]).toBe('GitHub did not answer');
        s.openFile(NOTES);
        await vi.waitFor(() => expect(blob).toHaveBeenCalledTimes(2));
        await Promise.resolve();
        sync();
        expect(s.files[NOTES]).toBe(NOTES_TEXT);
    });

    it('stays as committed when the room does not take it, and is asked for again on the next open', async () => {
        const { s, sync, openText } = session();
        // The room refused, or never answered: nothing comes.
        openText.mockResolvedValueOnce(undefined);
        await s.read(NOTES);
        sync();
        expect(s.files[NOTES]).toBeUndefined();
        expect(s.otherTree.get(NOTES)).toBe(NOTES_SHA);
        expect(s.changes).toEqual([]);
        expect(s.treeChanges).toEqual([]);
        expect(s.unread).toEqual({});
        s.openFile(NOTES);
        await vi.waitFor(() => expect(openText).toHaveBeenCalledTimes(2));
        sync();
        expect(s.files[NOTES]).toBe(NOTES_TEXT);
        expect(s.changes).toEqual([]);
    });

    it('tells a build whether the files it looked for came', async () => {
        const { s, sync, openText } = session();
        openText.mockResolvedValueOnce(undefined);
        const missing = [{ message: `File \`${NOTES}' not found.` }];
        expect(s.readMissing([{ message: 'Undefined control sequence.' }])).toBeNull();
        expect(await s.readMissing(missing)).toBe(false);
        const again = s.readMissing(missing);
        expect(again).not.toBeNull();
        expect(await again).toBe(true);
        sync();
        expect(s.files[NOTES]).toBe(NOTES_TEXT);
    });

    it('is not opened while the files of a newer head are still being listed, and is once they are', async () => {
        const { s, sync, openText } = session();
        s.committedElsewhere('d'.repeat(40), []);
        flushSync();
        await s.read(NOTES);
        expect(openText).not.toHaveBeenCalled();
        s.setCommitted('d'.repeat(40), [{ path: NOTES, sha: NOTES_SHA, size: NOTES_TEXT.length }]);
        flushSync();
        await s.read(NOTES);
        sync();
        expect(s.files[NOTES]).toBe(NOTES_TEXT);
    });

    it('is not read on a guess when it is larger than a guess is worth', async () => {
        const { s } = session();
        const blob = vi.fn(async () => new TextEncoder().encode(NOTES_TEXT));
        if (s.backend) s.backend = { ...s.backend, blob };
        s.setCommitted(s.head.hash, [
            { path: MAIN, sha: 'a'.repeat(40), size: 1 },
            { path: NOTES, sha: NOTES_SHA, size: 17 * 1024 * 1024 },
        ]);
        flushSync();
        await s.read(NOTES, { guess: true });
        expect(blob).not.toHaveBeenCalled();
        await s.read(NOTES);
        expect(blob).toHaveBeenCalledOnce();
    });
});

describe('an empty file', () => {
    it('committed empty and opened by another tab is no change', () => {
        const s = new Session({
            repo: { owner: 'o', name: 'r' },
            me: 'me',
            users: {},
            files: { 'empty.tex': '' },
            order: ['empty.tex'],
            base: {},
            branches: { main: { name: 'main', users: [], pr: null } },
            branch: 'main',
            commits: [],
            threads: [],
            presence: [],
            blobs: { 'empty.tex': 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' },
        });
        flushSync();
        expect(s.treeChanges).toEqual([]);
        expect(s.changes).toEqual([]);
    });
});

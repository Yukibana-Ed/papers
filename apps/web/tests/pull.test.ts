import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
    committedAt,
    filesToMerge,
    joinMoves,
    likeness,
    mergedUpdate,
    otherFilesToMerge,
    sessionTexts,
    setLines,
    type FileToMerge,
    type Resolved,
    type TreeFile,
} from '#lib/project/pull.ts';
import { GONE, PATHS, PLACED } from '#lib/room/tree.svelte.ts';

/** A session document with `files` (path → text). */
function session(files: Record<string, string>): Y.Doc {
    const doc = new Y.Doc();
    for (const [path, text] of Object.entries(files)) doc.getMap<Y.Text>('files').set(path, new Y.Text(text));
    return doc;
}

const read = (doc: Y.Doc, path: string): string | undefined => doc.getMap<Y.Text>('files').get(path)?.toJSON();
const map = (o: Record<string, string>): Map<string, string> => new Map(Object.entries(o));
/** Text decisions, each without a move unless it says so. */
const decided = (...files: (Omit<Resolved, 'from'> & { from?: string })[]): Resolved[] => files.map(f => ({ path: f.path, from: f.from ?? null, text: f.text }));
/** `mergedUpdate` for files the session holds as text (`held` paths), with the new head's files `after`. */
function merged(
    state: Uint8Array,
    texts: Resolved[],
    held: readonly string[] = [],
    after: Record<string, TreeFile> = {},
    blobs: { path: string; sha: string | null }[] = [],
): Uint8Array {
    return mergedUpdate(
        state,
        texts,
        blobs,
        p => held.includes(p),
        p => after[p],
    ).update;
}

describe('setLines', () => {
    const cases: [string, string][] = [
        ['a\nb\nc', 'a\nB\nc'],
        ['a\nb\nc\n', 'a\nb\nc\nd\n'],
        ['a\nb', 'a'],
        ['a', 'a\nb'],
        ['a\nb\nc', 'x'],
        ['', 'one\ntwo'],
        ['one\ntwo', ''],
        ['a\nb\nc\nd', 'b\nc'],
        ['a\nb\nc\nd\n', 'A\nb\nc\nD\n'],
    ];
    it.each(cases)('makes %j read %j', (from, to) => {
        const doc = session({ f: from });
        const t = doc.getMap<Y.Text>('files').get('f');
        if (!t) throw new Error('no text');
        setLines(t, to);
        expect(t.toJSON()).toBe(to);
    });

    it('keeps an edit made meanwhile on a line it does not change', () => {
        const doc = session({ f: 'one\ntwo\nthree\n' });
        const state = Y.encodeStateAsUpdate(doc);
        doc.getMap<Y.Text>('files').get('f')?.insert(3, ', typed');
        Y.applyUpdate(doc, merged(state, decided({ path: 'f', text: 'one\ntwo\nTHREE\n' })));
        expect(read(doc, 'f')).toBe('one, typed\ntwo\nTHREE\n');
    });
});

describe('mergedUpdate', () => {
    it('sets, adds and removes files, without changing the document it was made from', () => {
        const doc = session({ 'a.tex': 'a\n', 'gone.tex': 'x\n' });
        const state = Y.encodeStateAsUpdate(doc);
        const update = merged(state, decided({ path: 'a.tex', text: 'A\n' }, { path: 'new.tex', text: 'new\n' }, { path: 'gone.tex', text: null }));
        expect(read(doc, 'a.tex')).toBe('a\n');
        Y.applyUpdate(doc, update);
        expect(read(doc, 'a.tex')).toBe('A\n');
        expect(read(doc, 'new.tex')).toBe('new\n');
        expect(read(doc, 'gone.tex')).toBeUndefined();
    });

    it('changes a file renamed in the session through its committed path, and brings back one deleted there', () => {
        const doc = session({ 'a.tex': 'a\n' });
        doc.getMap<string>(PATHS).set('a.tex', 'b.tex');
        doc.getMap<string>(GONE).set('c.tex', '');
        expect([...sessionTexts(doc)]).toEqual([
            ['b.tex', 'a\n'],
            ['a.tex', 'a\n'],
        ]);
        Y.applyUpdate(doc, merged(Y.encodeStateAsUpdate(doc), decided({ path: 'a.tex', text: 'A\n' }, { path: 'c.tex', text: 'c\n' }), ['a.tex', 'c.tex']));
        expect(read(doc, 'a.tex')).toBe('A\n');
        expect(doc.getMap<string>(PATHS).get('a.tex')).toBe('b.tex');
        expect(read(doc, 'c.tex')).toBe('c\n');
        expect(doc.getMap<string>(GONE).has('c.tex')).toBe(false);
    });
});

describe('filesToMerge', () => {
    const order = (a: string, b: string): number => a.localeCompare(b);

    it('lists each file the new head changed, added or removed, with the session’s text', () => {
        const base = map({ 'a.tex': 'a', 'b.tex': 'b', 'c.tex': 'c', 'unread.tex': 'u' });
        const incoming = map({ 'a.tex': 'A', 'b.tex': 'b', 'new.tex': 'n' });
        const gone = (p: string): boolean => p === 'c.tex';
        const mine = map({ 'a.tex': 'a, mine', 'b.tex': 'b', 'c.tex': 'c' });
        expect(filesToMerge(base, incoming, gone, mine, order)).toEqual([
            { path: 'a.tex', from: null, binary: false, base: 'a', incoming: 'A', mine: 'a, mine' },
            { path: 'c.tex', from: null, binary: false, base: 'c', incoming: null, mine: 'c' },
            { path: 'new.tex', from: null, binary: false, base: null, incoming: 'n', mine: null },
        ]);
    });
});

describe('mergedUpdate of files moved, and of files the session does not hold', () => {
    it('moves a held file to its new path, keeping its shared text and an edit made meanwhile', () => {
        const doc = session({ 'a.tex': 'one\ntwo\n' });
        const state = Y.encodeStateAsUpdate(doc);
        doc.getMap<Y.Text>('files').get('a.tex')?.insert(3, ', typed');
        const r = mergedUpdate(
            state,
            decided({ path: 'b/a.tex', from: 'a.tex', text: 'one\nTWO\n' }),
            [],
            p => p === 'a.tex',
            () => undefined,
        );
        Y.applyUpdate(doc, r.update);
        expect([...sessionTexts(doc)]).toEqual([
            ['b/a.tex', 'one, typed\nTWO\n'],
            ['a.tex', 'one, typed\nTWO\n'],
        ]);
        expect([...r.held]).toEqual(['b/a.tex']);
    });

    it('writes nothing for a file it does not hold whose decision is the new head', () => {
        const doc = session({ 'main.tex': 'm' });
        const state = Y.encodeStateAsUpdate(doc);
        const after = { 'notes.md': { sha: 'n2', text: 'notes 2' }, 'pic.png': { sha: 'p2', text: null } };
        const r = mergedUpdate(
            state,
            decided({ path: 'notes.md', text: 'notes 2' }),
            [{ path: 'pic.png', sha: 'p2' }],
            () => false,
            p => after[p as keyof typeof after],
        );
        const copy = new Y.Doc();
        Y.applyUpdate(copy, state);
        Y.applyUpdate(copy, r.update);
        expect(read(copy, 'notes.md')).toBeUndefined();
        expect(copy.getMap(GONE).size + copy.getMap(PLACED).size).toBe(0);
        expect([...r.held]).toEqual(['main.tex']);
    });

    it('keeps what the session had of a file it does not hold, when that was decided', () => {
        const doc = session({});
        const after = { 'notes.md': { sha: 'n2', text: 'notes 2' }, 'pic.png': { sha: 'p2', text: null }, 'old.png': { sha: 'o2', text: null } };
        const r = mergedUpdate(
            Y.encodeStateAsUpdate(doc),
            decided({ path: 'notes.md', text: 'notes 1' }, { path: 'gone.md', text: null }),
            [
                { path: 'pic.png', sha: 'p1' },
                { path: 'old.png', sha: null },
            ],
            () => false,
            p => after[p as keyof typeof after],
        );
        Y.applyUpdate(doc, r.update);
        expect(read(doc, 'notes.md')).toBe('notes 1');
        expect(doc.getMap(PLACED).get('pic.png')).toBe('p1');
        expect(doc.getMap(GONE).get('old.png')).toBe('o2');
        expect(doc.getMap(GONE).has('gone.md')).toBe(false);
        expect([...r.held]).toEqual(['notes.md']);
    });
});

describe('otherFilesToMerge', () => {
    const files = (o: Record<string, [string, string | null]>): Map<string, TreeFile> => new Map(Object.entries(o).map(([p, [sha, text]]) => [p, { sha, text }]));

    it('merges what the new head changed by text or by blob, and keeps what only the session changed', () => {
        const base = files({ 'a.md': ['a1', 'a'], 'pic.png': ['p1', null], 'same.md': ['s', 's'], 'mine.md': ['m1', 'm'] });
        const incoming = files({ 'a.md': ['a2', 'A'], 'pic.png': ['p2', null], 'same.md': ['s', 's'], 'mine.md': ['m1', 'm'], 'new.md': ['n', 'n'] });
        const mine = files({ 'a.md': ['a1', 'a'], 'pic.png': ['p1', null], 'same.md': ['s', 's'], 'dropped.md': ['d', 'd'] });
        expect(otherFilesToMerge(base, incoming, mine)).toEqual({
            files: [
                { path: 'a.md', from: null, binary: false, base: 'a', incoming: 'A', mine: 'a' },
                { path: 'pic.png', from: null, binary: true, base: 'p1', incoming: 'p2', mine: 'p1' },
                { path: 'new.md', from: null, binary: false, base: null, incoming: 'n', mine: null },
            ],
            kept: [
                { path: 'mine.md', file: null },
                { path: 'dropped.md', file: { sha: 'd', text: 'd' } },
            ],
        });
    });
});

describe('joinMoves', () => {
    const f = (path: string, base: string | null, incoming: string | null, mine: string | null, binary = false): FileToMerge => ({
        path,
        from: null,
        binary,
        base,
        incoming,
        mine,
    });

    it('joins a deleted file and an added one alike enough, most alike first, and leaves the rest', () => {
        const text = 'one\ntwo\nthree\nfour\n';
        const files = [
            f('a.tex', text, null, text),
            f('b/a.tex', null, text.replace('two', 'TWO'), null),
            f('c.tex', 'x\ny\n', null, 'x\ny\n'),
            f('d.tex', null, 'something else\n', null),
            f('pic.png', 'p1', null, 'p1', true),
            f('img/pic.png', null, 'p1', null, true),
        ];
        expect(joinMoves(files)).toEqual([
            { path: 'b/a.tex', from: 'a.tex', binary: false, base: text, incoming: text.replace('two', 'TWO'), mine: text },
            f('c.tex', 'x\ny\n', null, 'x\ny\n'),
            f('d.tex', null, 'something else\n', null),
            { path: 'img/pic.png', from: 'pic.png', binary: true, base: 'p1', incoming: 'p1', mine: 'p1' },
        ]);
    });

    it('measures likeness by shared lines', () => {
        expect(likeness('a\nb', 'a\nb')).toBe(1);
        expect(likeness('a\nb\nc\nd\n', 'a\nb\nx\ny\n')).toBe(0.5);
        expect(likeness('a', 'b')).toBe(0);
        // Blank lines are not shared content.
        expect(likeness('a\n\n', 'b\n\n')).toBe(0);
    });
});

describe('committedAt', () => {
    it('gives the committed state of every file that differs at the new head, gone ones as empty', () => {
        const incoming = new Map([
            ['a.tex', { text: 'A', blob: 'bA' }],
            ['b.tex', { text: 'b', blob: 'bb' }],
        ]);
        expect(committedAt(incoming, p => p === 'c.tex', { 'a.tex': 'a', 'b.tex': 'b', 'c.tex': 'c' })).toEqual([
            { path: 'a.tex', blob: 'bA', text: 'A', items: '' },
            { path: 'c.tex', blob: '', text: '', items: '' },
        ]);
    });
});

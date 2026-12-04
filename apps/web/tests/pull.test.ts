import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { committedAt, filesToMerge, mergedUpdate, sessionTexts, setLines } from '#lib/project/pull.ts';
import { GONE, PATHS } from '#lib/room/tree.svelte.ts';

/** A session document with `files` (path → text). */
function session(files: Record<string, string>): Y.Doc {
    const doc = new Y.Doc();
    for (const [path, text] of Object.entries(files)) doc.getMap<Y.Text>('files').set(path, new Y.Text(text));
    return doc;
}

const read = (doc: Y.Doc, path: string): string | undefined => doc.getMap<Y.Text>('files').get(path)?.toJSON();
const map = (o: Record<string, string>): Map<string, string> => new Map(Object.entries(o));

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
        Y.applyUpdate(doc, mergedUpdate(state, [{ path: 'f', text: 'one\ntwo\nTHREE\n' }]));
        expect(read(doc, 'f')).toBe('one, typed\ntwo\nTHREE\n');
    });
});

describe('mergedUpdate', () => {
    it('sets, adds and removes files, without changing the document it was made from', () => {
        const doc = session({ 'a.tex': 'a\n', 'gone.tex': 'x\n' });
        const state = Y.encodeStateAsUpdate(doc);
        const update = mergedUpdate(state, [
            { path: 'a.tex', text: 'A\n' },
            { path: 'new.tex', text: 'new\n' },
            { path: 'gone.tex', text: null },
        ]);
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
        Y.applyUpdate(
            doc,
            mergedUpdate(Y.encodeStateAsUpdate(doc), [
                { path: 'a.tex', text: 'A\n' },
                { path: 'c.tex', text: 'c\n' },
            ]),
        );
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
            { path: 'a.tex', base: 'a', incoming: 'A', mine: 'a, mine' },
            { path: 'c.tex', base: 'c', incoming: null, mine: 'c' },
            { path: 'new.tex', base: null, incoming: 'n', mine: null },
        ]);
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

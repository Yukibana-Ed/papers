// @vitest-environment happy-dom
import { flushSync } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { ReviewSource } from '#lib/review/source.svelte.ts';
import { rejoin } from '#lib/room/rejoin.ts';
import { Session, type CommittedFile, type SessionSeed } from '#lib/session.svelte.ts';
import { gitBlobSha } from '#lib/model/blob-sha.ts';

const MAIN = 'main.tex';
const INTRO = 'sections/intro.tex';
const FIG = 'figs/plot.png';
const FIG_SHA = 'a'.repeat(40);
const TEXT = '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n';

/** A session on a document of its own holding `MAIN` and `INTRO`, with one image, as a project's session has it. */
function session(doc = docWith()): { s: Session; doc: Y.Doc; sync: () => void } {
    const files: Record<string, string> = {};
    for (const [path, text] of doc.getMap<Y.Text>('files')) files[path] = text.toJSON();
    const seed: SessionSeed = {
        repo: { owner: 'o', name: 'r' },
        me: 'me',
        users: { me: { id: 'me', name: 'Me', initials: 'ME', hue: 10 } },
        files,
        order: Object.keys(files),
        base: { [MAIN]: TEXT, [INTRO]: 'Intro.\n' },
        branches: { main: { name: 'main', users: [], pr: null } },
        branch: 'main',
        commits: [],
        threads: [],
        presence: [],
        assets: { [FIG]: new Uint8Array([1, 2, 3]) },
        blobs: { [FIG]: FIG_SHA },
    };
    const s = new Session(seed);
    s.source = new ReviewSource(doc, new Y.Doc(), 'me');
    /** What the workbench does as the room's files change: the session holds each text at its path. */
    const sync = (): void => {
        flushSync();
        const tree = s.tree;
        if (!tree) return;
        const now = new Map([...tree.textPaths].map(([key, path]) => [path, tree.files.get(key)?.toJSON() ?? '']));
        for (const [path, text] of now) if (s.files[path] !== text) s.edit(path, text);
        for (const path of Object.keys(s.files)) if (!now.has(path)) s.dropped(path);
        flushSync();
    };
    return { s, doc, sync };
}

function docWith(): Y.Doc {
    const doc = new Y.Doc();
    doc.transact(() => {
        doc.getMap<Y.Text>('files').set(MAIN, new Y.Text(TEXT));
        doc.getMap<Y.Text>('files').set(INTRO, new Y.Text('Intro.\n'));
    });
    return doc;
}

describe('the session tree', () => {
    it('makes files and folders, and lists an empty folder until something is in it', () => {
        const { s, sync } = session();
        s.createFolder('appendix');
        expect(s.entries).toContain('appendix/');
        s.createFile('appendix/a.tex');
        sync();
        expect(s.entries).toContain('appendix/a.tex');
        expect(s.entries).not.toContain('appendix/');
        expect(s.activeFile).toBe('appendix/a.tex');
        // An empty new file has no lines: it is committed whole.
        expect(s.treeChanges).toEqual([{ path: 'appendix/a.tex', kind: 'added', sha: null }]);
    });

    it('renames a text file as the same shared text, and its tab and comments follow', () => {
        const { s, doc, sync } = session();
        s.openFile(INTRO);
        s.threads = [{ id: 't', source: 'team', file: INTRO, quote: 'Intro', root: { id: 'tr', author: 'me', when: '', resolved: false, body: 'x', replies: [] } }];
        const text = doc.getMap<Y.Text>('files').get(INTRO);
        s.move([[INTRO, 'parts/intro.tex']]);
        sync();
        expect(s.tree?.text('parts/intro.tex')).toBe(text);
        expect(s.order).toEqual(['parts/intro.tex', MAIN]);
        expect(s.tabs).toContain('parts/intro.tex');
        expect(s.tabs).not.toContain(INTRO);
        expect(s.activeFile).toBe('parts/intro.tex');
        expect(s.threads[0]?.file).toBe('parts/intro.tex');
        expect(s.changes.map(c => [c.file, c.kind])).toEqual([
            ['parts/intro.tex', 'added'],
            [INTRO, 'deleted'],
        ]);
    });

    it('brings an edit made offline into the renamed file', () => {
        const room = docWith();
        const away = new Y.Doc();
        Y.applyUpdate(away, Y.encodeStateAsUpdate(room));
        // Someone without the room edits the introduction; here it is renamed meanwhile.
        away.getMap<Y.Text>('files').get(INTRO)?.insert(0, 'Edited away. ');
        const { s, sync } = session(room);
        s.move([[INTRO, 'parts/intro.tex']]);
        // They come back: as a copy of the room's document, theirs merges whole.
        rejoin({ text: away, review: new Y.Doc() }, { text: room, review: new Y.Doc() }, {});
        sync();
        expect(s.files['parts/intro.tex']).toBe('Edited away. Intro.\n');
        expect(s.files[INTRO]).toBeUndefined();
    });

    it('takes an edit sent after the rename by someone who had not seen it', () => {
        const room = docWith();
        const other = new Y.Doc();
        Y.applyUpdate(other, Y.encodeStateAsUpdate(room));
        const { s, sync } = session(room);
        s.move([[INTRO, 'parts/intro.tex']]);
        other.getMap<Y.Text>('files').get(INTRO)?.insert(6, ' More.');
        Y.applyUpdate(room, Y.encodeStateAsUpdate(other, Y.encodeStateVector(room)));
        sync();
        expect(s.files['parts/intro.tex']).toBe('Intro. More.\n');
    });

    it('deletes a folder with what it holds, offers Undo, and commits a deletion', async () => {
        const { s, sync } = session();
        s.remove([INTRO]);
        sync();
        expect(s.order).toEqual([MAIN]);
        expect(s.lastRemoved?.texts).toEqual([[INTRO, 'Intro.\n']]);
        s.undoRemove();
        sync();
        expect(s.files[INTRO]).toBe('Intro.\n');
        s.remove([INTRO]);
        sync();
        const commit = vi.fn<(m: string, f: readonly CommittedFile[], c: readonly string[]) => Promise<string>>(async () => 'c'.repeat(40));
        s.backend = { commit, blob: vi.fn(), upload: vi.fn(), settled: vi.fn(), prepareMerge: vi.fn(), applyMerge: vi.fn(), openText: vi.fn(), remember: vi.fn() };
        await s.commit();
        expect(commit.mock.calls[0]?.[1]).toEqual([{ path: INTRO, text: '', items: '', gone: true }]);
        expect(INTRO in s.base).toBe(false);
        expect(s.changes).toEqual([]);
    });

    it('moves a file that is not text: the build sees it at its new path, and the commit adds it there', async () => {
        const { s } = session();
        s.move([[FIG, 'plot.png']]);
        flushSync();
        expect(Object.keys(s.assets)).toEqual(['plot.png']);
        expect(s.treeChanges).toEqual([
            { path: FIG, kind: 'deleted', sha: FIG_SHA },
            { path: 'plot.png', kind: 'added', sha: FIG_SHA },
        ]);
        const commit = vi.fn<(m: string, f: readonly CommittedFile[], c: readonly string[]) => Promise<string>>(async () => 'c'.repeat(40));
        s.backend = { commit, blob: vi.fn(), upload: vi.fn(), settled: vi.fn(), prepareMerge: vi.fn(), applyMerge: vi.fn(), openText: vi.fn(), remember: vi.fn() };
        await s.commit();
        expect(commit.mock.calls[0]?.[1]).toEqual([
            { path: FIG, text: '', items: '', gone: true },
            { path: 'plot.png', text: '', items: '', bytes: new Uint8Array([1, 2, 3]) },
        ]);
        expect(s.treeChanges).toEqual([]);
        // Moved back, it is where the commit has it no longer: a change again.
        s.move([['plot.png', FIG]]);
        flushSync();
        expect(s.treeChanges.map(c => c.kind)).toEqual(['added', 'deleted']);
    });

    it('uploads text as a shared text file and anything else as a blob, replacing what is there', async () => {
        const { s, sync } = session();
        const enc = new TextEncoder();
        await s.upload([
            { path: 'appendix/b.tex', bytes: enc.encode('B.\n') },
            { path: INTRO, bytes: enc.encode('New intro.\n') },
            { path: 'figs/new.png', bytes: new Uint8Array([0, 1, 2]) },
        ]);
        sync();
        expect(s.files['appendix/b.tex']).toBe('B.\n');
        expect(s.files[INTRO]).toBe('New intro.\n');
        const sha = await gitBlobSha(new Uint8Array([0, 1, 2]));
        expect(s.treeChanges).toContainEqual({ path: 'figs/new.png', kind: 'added', sha });
        expect(await s.fileBytes('figs/new.png')).toEqual(new Uint8Array([0, 1, 2]));
        expect(Object.keys(s.assets)).toContain('figs/new.png');
    });

    it('names a blob as git does', async () => {
        expect(await gitBlobSha(new Uint8Array())).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
        expect(await gitBlobSha(new TextEncoder().encode('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    });

    it('keeps a folder whose last file moved out, empty', () => {
        const { s, sync } = session();
        s.move([[INTRO, 'intro.tex']]);
        sync();
        expect(s.entries).toContain('sections/');
        expect(s.entries).toContain('intro.tex');
    });
});

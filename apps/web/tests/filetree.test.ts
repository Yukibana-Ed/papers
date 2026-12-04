import { describe, expect, it } from 'vitest';
import {
    allFolders,
    childPath,
    commonFolder,
    emptiedBy,
    entriesIn,
    foldersOf,
    moveInto,
    nameProblem,
    outermost,
    parentOf,
    renameTo,
    takenIn,
    treeRows,
    uploadPaths,
} from '#lib/model/filetree.ts';
import { sortPaths } from '#lib/project/load.ts';

const PATHS = ['paper.tex', 'refs.bib', 'docs/README.md', 'docs/notes/a.md', 'docs/notes/b.md', 'sections/intro.tex', 'sections/deep/er/x.tex'].toSorted(sortPaths);
const show = (closed: string[]): string[] =>
    treeRows(PATHS, new Set(closed)).map(r => `${'  '.repeat(r.depth)}${r.kind === 'folder' ? `${r.name}/${r.open ? '' : ' …'}` : r.name}`);

describe('the file list', () => {
    it('shows each folder as a row before what it holds', () => {
        expect(show([])).toEqual([
            'docs/',
            '  notes/',
            '    a.md',
            '    b.md',
            '  README.md',
            'sections/',
            '  deep/',
            '    er/',
            '      x.tex',
            '  intro.tex',
            'paper.tex',
            'refs.bib',
        ]);
    });

    it('shows nothing of a closed folder but its row, whatever is open inside it', () => {
        expect(show(['docs'])).toEqual(['docs/ …', 'sections/', '  deep/', '    er/', '      x.tex', '  intro.tex', 'paper.tex', 'refs.bib']);
        expect(show(['docs/notes', 'sections/deep'])).toEqual(['docs/', '  notes/ …', '  README.md', 'sections/', '  deep/ …', '  intro.tex', 'paper.tex', 'refs.bib']);
        expect(show([...allFolders(PATHS)])).toEqual(['docs/ …', 'sections/ …', 'paper.tex', 'refs.bib']);
    });

    it('names the folders a file is in, outermost first', () => {
        expect(foldersOf('a/b/c.tex')).toEqual(['a', 'a/b']);
        expect(foldersOf('c.tex')).toEqual([]);
        expect([...allFolders(PATHS)].toSorted()).toEqual(['docs', 'docs/notes', 'sections', 'sections/deep', 'sections/deep/er']);
    });
});

describe('changing the tree', () => {
    const entries = ['figs/', 'sections/a.tex', 'sections/b.tex', 'sections/old/c.tex', 'main.tex'].toSorted(sortPaths);

    it('shows an empty folder as a folder row alone', () => {
        expect(treeRows(['empty/', 'main.tex'], new Set()).map(r => `${r.kind}:${r.path}`)).toEqual(['folder:empty', 'file:main.tex']);
    });

    it('checks a new name: empty, slashes, dots, backslashes and names already there', () => {
        const taken = takenIn(entries);
        expect(nameProblem('', '', false, taken)).toBe('Name it');
        expect(nameProblem('a/b.tex', 'sections', false, taken)).toBe('No / in a name');
        expect(nameProblem('..', '', true, taken)).toBe('Not ..');
        expect(nameProblem('x\\y', '', true, taken)).toBe('No \\ or control characters');
        expect(nameProblem('a.tex', 'sections', false, taken)).toBe('a.tex exists');
        expect(nameProblem('old', 'sections', false, taken)).toBe('old exists');
        expect(nameProblem('old/d.tex', 'sections', true, taken)).toBeNull();
        expect(nameProblem('main.tex/x', '', true, taken)).toBe('main.tex exists');
        expect(nameProblem('d.tex', 'sections', false, taken)).toBeNull();
    });

    it('moves a file or a folder, with what it holds, into a folder', () => {
        expect(moveInto(['main.tex'], 'figs', entries)).toEqual([['main.tex', 'figs/main.tex']]);
        expect(moveInto(['sections/old'], '', entries)).toEqual([['sections/old/c.tex', 'old/c.tex']]);
        expect(moveInto(['figs'], 'sections', entries)).toEqual([['figs/', 'sections/figs/']]);
        // Into its own folder: nothing moves.
        expect(moveInto(['sections/a.tex'], 'sections', entries)).toEqual([]);
    });

    it('refuses a folder into itself or one of its own, and a name the folder has', () => {
        expect(moveInto(['sections'], 'sections/old', entries)).toBeNull();
        expect(moveInto(['sections'], 'sections', entries)).toBeNull();
        expect(moveInto(['sections/a.tex'], '', ['a.tex', 'sections/a.tex'])).toBeNull();
    });

    it('renames a folder with everything in it', () => {
        expect(renameTo('sections', 'parts', entries)).toEqual([
            ['sections/old/c.tex', 'parts/old/c.tex'],
            ['sections/a.tex', 'parts/a.tex'],
            ['sections/b.tex', 'parts/b.tex'],
        ]);
        expect(entriesIn('sections/old', entries)).toEqual(['sections/old/c.tex']);
        expect(parentOf('a/b/c')).toBe('a/b');
        expect(childPath('', 'x')).toBe('x');
    });
});

describe('uploading and downloading', () => {
    const taken = takenIn(['main.tex', 'figs/a.png', 'notes/']);

    it('places uploads in the folder, replacing a file but not a folder, and refuses bad names', () => {
        expect(uploadPaths(['b.png', 'a.png', 'x/y.tex', 'main.tex/z', 'figs', '.git/config', 'ok\\no'], 'figs', taken)).toEqual([
            'figs/b.png',
            'figs/a.png',
            'figs/x/y.tex',
            'figs/main.tex/z',
            'figs/figs',
            null,
            null,
        ]);
        expect(uploadPaths(['main.tex', 'main.tex/z', 'notes', 'notes/n.tex'], '', taken)).toEqual(['main.tex', null, null, 'notes/n.tex']);
    });

    it('finds the folder that holds a selection, and its outermost rows', () => {
        expect(commonFolder(['a/b/c.tex', 'a/b/d.tex'])).toBe('a/b');
        expect(commonFolder(['a/b/c.tex', 'a/e'])).toBe('a');
        expect(commonFolder(['ab/c', 'a/d'])).toBe('');
        expect(commonFolder(['top.tex'])).toBe('');
        expect(outermost(['a', 'a/b.tex', 'ab', 'c/d'])).toEqual(['a', 'ab', 'c/d']);
    });
});

describe('folders left empty by a move', () => {
    const entries = ['a/b/x.tex', 'a/y.tex', 'c/z.tex', 'main.tex'];

    it('keeps the folder a last file moves out of, the deepest only', () => {
        expect(emptiedBy(moveInto(['a/b/x.tex'], 'c', entries) ?? [], entries)).toEqual(['a/b']);
        expect(emptiedBy(moveInto(['a/b/x.tex', 'a/y.tex'], '', entries) ?? [], entries)).toEqual(['a/b']);
        expect(emptiedBy(moveInto(['c/z.tex'], '', entries) ?? [], entries)).toEqual(['c']);
        expect(emptiedBy(moveInto(['a/y.tex'], 'c', entries) ?? [], entries)).toEqual([]);
    });

    it('does not keep a folder that was renamed or moved itself', () => {
        expect(emptiedBy(renameTo('a', 'd', entries), entries)).toEqual([]);
        expect(emptiedBy(moveInto(['a/b'], 'c', entries) ?? [], entries)).toEqual([]);
        expect(emptiedBy(moveInto(['a'], 'c', entries) ?? [], entries)).toEqual([]);
    });
});

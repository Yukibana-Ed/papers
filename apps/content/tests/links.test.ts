import { describe, expect, it } from 'vitest';
import {
    type PageLink,
    joinLines,
    bibtexEntry,
    captionOf,
    floatLabel,
    citationKey,
    destPoint,
    findEntry,
    floatRun,
    hayagrivaEntry,
    isCaption,
    textRows,
    inkRun,
    inkSpan,
    keyAt,
    kindOfName,
    linkAt,
    openable,
} from '#lib/links.ts';

describe('links', () => {
    it('reads what hyperref names say', () => {
        expect(kindOfName('section.2')).toBe('section');
        expect(kindOfName('subsection*.4')).toBe('section');
        expect(kindOfName('figure.1')).toBe('figure');
        expect(kindOfName('table.3')).toBe('figure');
        expect(kindOfName('equation.1')).toBe('equation');
        expect(kindOfName('cite.knuth')).toBe('citation');
        expect(kindOfName('Hfootnote.1')).toBe('footnote');
        expect(kindOfName('intro')).toBe('other');
        expect(kindOfName(null)).toBe('other');
        expect(citationKey('cite.knuth84')).toBe('knuth84');
        expect(citationKey('cite.0@knuth84')).toBe('knuth84');
        expect(citationKey('section.1')).toBeNull();
    });

    it('opens only web and mail addresses', () => {
        expect(openable('https://doi.org/10.1/x')).toBe(true);
        expect(openable('mailto:a@b.org')).toBe(true);
        expect(openable('javascript:alert(1)')).toBe(false);
        expect(openable('file:///etc/passwd')).toBe(false);
        expect(openable('relative/path')).toBe(false);
    });

    it('takes the smallest link under a point', () => {
        const link = (box: { x: number; y: number; width: number; height: number }, dest: string): PageLink => ({ box, parts: [box], url: null, dest });
        const big = link({ x: 0, y: 0, width: 100, height: 20 }, 'a');
        const small = link({ x: 10, y: 5, width: 10, height: 10 }, 'b');
        expect(linkAt([big, small], 12, 8)).toBe(small);
        expect(linkAt([big, small], 50, 8)).toBe(big);
        expect(linkAt([big, small], 50, 30)).toBeNull();
    });

    it('takes a link broken across lines as one', () => {
        const link = (x: number, y: number, dest: string): PageLink => ({ box: { x, y, width: 40, height: 10 }, parts: [{ x, y, width: 40, height: 10 }], url: null, dest });
        // "the data we" at the end of a line, "used" at the start of the next; another link further on that line.
        const joined = joinLines([link(300, 100, 'sec.data'), link(70, 112, 'sec.data'), link(200, 112, 'fig.1'), link(70, 200, 'fig.1')]);
        expect(joined.map(l => l.parts.length)).toEqual([2, 1, 1]);
        expect(linkAt(joined, 80, 115)?.box.x).toBe(300);
        // The same place twice on one line stays two links.
        expect(joinLines([link(70, 100, 'a'), link(200, 100, 'a')])).toHaveLength(2);
    });

    it('reads explicit destinations', () => {
        expect(destPoint([{ num: 1, gen: 0 }, { name: 'XYZ' }, 70, 780, 0])).toEqual({ x: 70, y: 780 });
        expect(destPoint([{ num: 1, gen: 0 }, { name: 'FitH' }, 500])).toEqual({ x: null, y: 500 });
        expect(destPoint([{ num: 1, gen: 0 }, { name: 'Fit' }])).toEqual({ x: null, y: null });
        expect(destPoint([{ num: 1, gen: 0 }, { name: 'XYZ' }, null, null, null])).toEqual({ x: null, y: null });
    });

    it('finds the block of ink a destination starts', () => {
        //            0      1      2      3      4      5      6      7      8      9      10     11
        const rows = [false, false, true, true, false, true, true, false, false, false, true, true];
        // Down from row 1, gaps of one row joined, a gap of three ends it.
        expect(inkRun(rows, 1, 3, false, true)).toEqual({ first: 2, last: 6 });
        // Both ways from the gap at 4.
        expect(inkRun(rows, 4, 2, true, true)).toEqual({ first: 2, last: 6 });
        // Nothing within the gap below.
        expect(inkRun([false, false, false, false, true], 0, 2, false, true)).toBeNull();
        expect(inkRun(rows, 0, 3, false, true, 3)).toEqual({ first: 2, last: 3 });
    });

    it('keeps to the column of a two-column page', () => {
        const cols = [...Array<boolean>(10).fill(true), ...Array<boolean>(6).fill(false), ...Array<boolean>(10).fill(true)];
        cols[3] = false;
        expect(inkSpan(cols, 4, 2)).toEqual({ first: 0, last: 9 });
        expect(inkSpan(cols, 20, 2)).toEqual({ first: 16, last: 25 });
        expect(inkSpan(cols, 12, 2)).toEqual({ first: 0, last: 9 });
    });

    it('reads a BibTeX entry', () => {
        const bib = `% refs
@article{other, title={No}}
@Article{knuth84,
  author  = {Knuth, Donald E. and Lamport, Leslie and Others, A.},
  title   = {Literate {P}rogramming},
  journal = "The Computer Journal",
  year    = 1984,
  doi     = {https://doi.org/10.1093/comjnl/27.2.97},
}
`;
        const e = bibtexEntry(bib, 'refs.bib', 'knuth84');
        expect(e).toEqual({
            key: 'knuth84',
            authors: ['Donald E. Knuth', 'Leslie Lamport', 'A. Others'],
            title: 'Literate Programming',
            venue: 'The Computer Journal',
            year: '1984',
            doi: '10.1093/comjnl/27.2.97',
            url: null,
            file: 'refs.bib',
            line: 3,
        });
        expect(bibtexEntry(bib, 'refs.bib', 'missing')).toBeNull();
        const accented = bibtexEntry('@book{a.b, title = "T" # " U", author={\\"Uber, J\\\'{e}r\\^ome and M{\\"a}dje, L. and Erd{\\H o}s, P. and Gau{\\ss}, C.}}', 'x.bib', 'a.b');
        expect(accented?.title).toBe('T U');
        expect(accented?.authors).toEqual(['Jérôme Über', 'L. Mädje', 'P. Erdős', 'C. Gauß']);
    });

    it('reads a Hayagriva entry', () => {
        const yml = `knuth:
  type: book
  title: The TeXbook
  author: ["Knuth, Donald"]
  date: 1984-01
  serial-number:
    doi: 10.5555/1102013
lamport:
  type: article
  title: "LaTeX"
  author:
    - Lamport, Leslie
  parent:
    type: periodical
    title: TUGboat
`;
        expect(hayagrivaEntry(yml, 'refs.yml', 'knuth')).toMatchObject({ title: 'The TeXbook', authors: ['Donald Knuth'], year: '1984', doi: '10.5555/1102013', line: 1 });
        expect(hayagrivaEntry(yml, 'refs.yml', 'lamport')).toMatchObject({ title: 'LaTeX', authors: ['Leslie Lamport'], venue: 'TUGboat', line: 8 });
        expect(
            findEntry(
                new Map([
                    ['main.typ', 'x'],
                    ['refs.yml', yml],
                ]),
                'lamport',
            )?.file,
        ).toBe('refs.yml');
    });

    it('finds the key cited at a column', () => {
        expect(keyAt('See @knuth84 and @lamport.', 6)).toBe('knuth84');
        expect(keyAt('See @knuth84 and @lamport.', 19)).toBe('lamport');
        expect(keyAt('as in #cite(<knuth84>, form: "prose")', 14)).toBe('knuth84');
        expect(keyAt('\\citep[p.~3]{knuth84, lamport}', 22)).toBe('lamport');
        expect(keyAt('\\cite{knuth84}', 3)).toBe('knuth84');
        expect(keyAt('no citation here', 3)).toBeNull();
    });
});

describe('floats', () => {
    // Rows: text above (0-3), a gap, a picture (8-15), a gap, the caption (19-21), a gap, text below (26-28).
    const ink = Array<boolean>(30).fill(false);
    const text = Array<boolean>(30).fill(false);
    for (const y of [0, 1, 2, 3, 19, 20, 21, 26, 27, 28]) ink[y] = text[y] = true;
    for (let y = 8; y <= 15; y++) ink[y] = true;
    const none: boolean[] = [];
    const caption = Array<boolean>(30).fill(false);
    caption[19] = true;

    it('takes the caption and the picture above it, not the text around them', () => {
        // hyperref: the destination sits just above the caption; Typst: after it.
        expect(floatRun(ink, text, none, 18, 2, 6)).toEqual({ first: 8, last: 21 });
        expect(floatRun(ink, text, none, 23, 2, 6)).toEqual({ first: 8, last: 21 });
        // Nearer the picture than the caption.
        expect(floatRun(ink, text, none, 16, 2, 6)).toEqual({ first: 8, last: 21 });
    });

    it("prefers a caption to nearer text (Typst puts a figure's destination above it)", () => {
        expect(floatRun(ink, text, caption, 4, 2, 6)).toEqual({ first: 8, last: 21 });
        // The caption the reference names, however far from the destination.
        expect(floatRun(ink, text, caption, 0, 2, 6, caption)).toEqual({ first: 8, last: 21 });
        expect(isCaption('Figure 1: A black box')).toBe(true);
        expect(isCaption('Table IV. Results')).toBe(true);
        expect(isCaption('Figures show that')).toBe(false);
        expect(isCaption('Table 1 compares the runs.')).toBe(false);
        expect(isCaption('Fig. 3.2. Layers')).toBe(true);
    });

    it('matches a reference to its caption', () => {
        expect(floatLabel('Figure 1', 'end')).toEqual({ word: 'fig', number: '1' });
        expect(floatLabel('Fig. 3.2. Layers', 'start')).toEqual({ word: 'fig', number: '3.2' });
        expect(captionOf('Table 1', 'Table 1: Loss after training')).toBe(true);
        expect(captionOf('Table 1', 'Figure 1: Two curves')).toBe(false);
        expect(captionOf('2', 'Figure 2. Two curves')).toBe(true);
        expect(captionOf('section 2', 'Figure 2. Two curves')).toBe(false);
    });

    it('takes a table under its caption', () => {
        const i2 = [true, true, false, false, true, true, true, true, false, false, false, false, false, true];
        const t2 = [true, true, false, false, true, false, true, false, false, false, false, false, false, true];
        expect(floatRun(i2, t2, [], 0, 2, 4)).toEqual({ first: 0, last: 7 });
    });

    it('takes the rows of a table between its rules', () => {
        // Caption with the top rule (0-4), header (7-9), mid rule (12), two rows (15-17, 20-22), bottom rule (25),
        // then text after a wide gap (40-42).
        const i3 = Array<boolean>(44).fill(false);
        const t3 = Array<boolean>(44).fill(false);
        for (const y of [0, 1, 2, 7, 8, 9, 15, 16, 17, 20, 21, 22, 40, 41, 42]) i3[y] = t3[y] = true;
        for (const y of [4, 12, 25]) i3[y] = true;
        const c3 = Array<boolean>(44).fill(false);
        c3[0] = true;
        expect(floatRun(i3, t3, c3, 0, 2, 12)).toEqual({ first: 0, last: 25 });
        // Caption below the table, a heading close under it: the caption ends the float.
        const i4 = [...i3.slice(4, 26), false, false, true, true, false, false, true, true];
        const t4 = [...t3.slice(4, 26), false, false, true, true, false, false, true, true];
        const c4 = i4.map((_, y) => y === 24);
        expect(floatRun(i4, t4, c4, 0, 2, 12)).toEqual({ first: 0, last: 25 });
    });

    it('marks the rows text covers', () => {
        expect(
            textRows(
                [
                    { x: 10, y: 2, width: 5, height: 2 },
                    { x: 50, y: 6, width: 5, height: 1 },
                ],
                8,
                0,
                20,
            ),
        ).toEqual([false, false, true, true, false, false, false, false]);
    });
});

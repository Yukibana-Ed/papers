import { assert, integer, oneof, property, tuple } from 'fast-check';
import { describe, expect, it } from 'vitest';
import { latexTokens } from '#lib/align.ts';
import { docWords, preciseMap, type SourceRange } from '#lib/precise.ts';
import type { SourceMap } from '#lib/sourcemap.ts';
import { distinct, longParagraphs, paperSpec, typeset, type DocChar, type Paper, type PaperSpec } from './paper-model.ts';

/** The sync to the word over generated papers: whatever it answers is right, with the coarse map as SyncTeX writes it
 *  and, for selections, with one that reports every line in the wrong file. */

type Token = { readonly file: string; readonly line: number; readonly start: number; readonly end: number };
const id = (t: Token): string => `${t.file}:${t.line}:${t.start}`;

/** The source word of a document character, with its file. */
function tokenOf(c: DocChar | undefined): Token | null {
    const o = c?.origin;
    return o === null || o === undefined || o.token === null ? null : { file: o.file, ...o.token };
}

/** Whether `t` has a character in `r`. */
function touches(t: Token, r: SourceRange): boolean {
    if (t.file !== r.file) return false;
    const afterStart = t.line > r.start.line || (t.line === r.start.line && t.end > r.start.column);
    const beforeEnd = t.line < r.end.line || (t.line === r.end.line && t.start < r.end.column);
    return afterStart && beforeEnd;
}

/** The coarse maps to check `spec`'s paper with: SyncTeX as it should be, and, for a selection, where the two files'
 *  texts can be told apart (`distinct`), one that reports every line in the other file. A selection's words are checked
 *  against one another; a single word has only its neighbours, and two short stretches of the same few function words
 *  cannot be told apart by any reading of their words. */
const maps = (paper: Paper, spec: PaperSpec, selection = false): [string, SourceMap][] => [
    ['SyncTeX', paper.coarse],
    ...(selection && distinct(spec) ? [['SyncTeX with the files swapped', paper.swapped] as [string, SourceMap]] : []),
];

/** A paper and a selection in it: the indices of its first and last characters, neither a space. */
const selected = tuple(oneof(paperSpec, longParagraphs), integer({ min: 0, max: 1e6 }), integer({ min: 0, max: 1e6 }));

describe('the model', () => {
    it("knows the tokens the source's own reading finds", () => {
        assert(
            property(paperSpec, (spec: PaperSpec) => {
                const paper = typeset(spec);
                const truth = new Set(paper.chars.map(tokenOf).flatMap(t => (t === null ? [] : [id(t)])));
                const read = new Set([...paper.sources].flatMap(([file, text]) => latexTokens(text).map(t => id({ file, ...t }))));
                expect(read).toEqual(truth);
            }),
            { numRuns: 200 },
        );
    });
});

describe('a selection in the preview', () => {
    it('maps to a source range that holds the source of no word outside it, cut at the characters it starts and ends on', () => {
        assert(
            property(selected, ([spec, x, y]) => {
                const paper = typeset(spec);
                const words = docWords(paper.texts);
                const chars = paper.chars;
                const a = x % chars.length;
                const b = y % chars.length;
                // As the viewer does: the first and the last character that is not blank.
                let s = Math.min(a, b);
                let e = Math.max(a, b);
                while (s <= e && /\s/u.test(chars[s]?.ch ?? ' ')) s++;
                while (e >= s && /\s/u.test(chars[e]?.ch ?? ' ')) e--;
                const first = chars[s];
                const last = chars[e];
                if (first === undefined || last === undefined || s > e) return;
                const inside = new Set<string>();
                for (let k = s; k <= e; k++) {
                    const t = tokenOf(chars[k]);
                    if (t !== null) inside.add(id(t));
                }
                for (const [name, coarse] of maps(paper, spec, true)) {
                    const map = preciseMap(coarse, words, paper.sources, 'latex');
                    const r = map.selection(first, last);
                    if (r === null) continue;
                    const where = `${name}: ${JSON.stringify(r)}`;
                    expect(r.start.line < r.end.line || (r.start.line === r.end.line && r.start.column <= r.end.column), where).toBe(true);
                    for (const c of chars) {
                        const t = tokenOf(c);
                        if (t !== null && touches(t, r)) expect(inside.has(id(t)), `${where} holds ${id(t)}`).toBe(true);
                    }
                    // An end inside a word is the character selected there.
                    for (const [edge, at, k] of [
                        ['start', r.start, s],
                        ['end', r.end, e],
                    ] as const) {
                        const t = chars.map(tokenOf).find(u => u !== null && u.file === r.file && u.line === at.line && u.start < at.column && at.column < u.end);
                        if (t === undefined || t === null) continue;
                        const own = chars.flatMap((c, i) => (tokenOf(c) !== null && id(tokenOf(c) ?? t) === id(t) ? [i] : []));
                        const offset = own.indexOf(k);
                        expect(offset, `${where}: its ${edge} is inside ${id(t)}, which the selection does not end in`).toBeGreaterThanOrEqual(0);
                        expect(at.column - t.start, `${where}: ${edge}`).toBe(edge === 'start' ? offset : offset + 1);
                    }
                }
            }),
            { numRuns: Number(process.env['RUNS'] ?? 400) },
        );
    });
});

describe('a point in the preview', () => {
    it('leads to the source of the word under it or nowhere', () => {
        assert(
            property(oneof(paperSpec, longParagraphs), spec => {
                const paper = typeset(spec);
                const words = docWords(paper.texts);
                for (const [name, coarse] of maps(paper, spec)) {
                    const map = preciseMap(coarse, words, paper.sources, 'latex');
                    for (const c of paper.chars) {
                        if (!/[\p{L}\p{N}]/u.test(c.ch)) continue;
                        const t = tokenOf(c);
                        for (const hit of [map.charToSource(c.page, c.run, c.offset), map.pointToSource(c.page, c.x, c.y)]) {
                            if (hit === null) continue;
                            const where = `${name}: "${c.ch}" on page ${c.page} run ${c.run} offset ${c.offset} → ${hit.file}:${hit.line}:${hit.start}`;
                            expect(t, `${where}, which no source word shows`).not.toBeNull();
                            expect(id({ file: hit.file, line: hit.line, start: hit.start, end: 0 }), where).toBe(id(t ?? { file: '', line: 0, start: 0, end: 0 }));
                        }
                    }
                }
            }),
            { numRuns: Number(process.env['RUNS'] ?? 100) },
        );
    });
});

describe('a place in the source', () => {
    it('shows on its own word or nowhere', () => {
        assert(
            property(oneof(paperSpec, longParagraphs), spec => {
                const paper = typeset(spec);
                const words = docWords(paper.texts);
                for (const [name, coarse] of maps(paper, spec)) {
                    const map = preciseMap(coarse, words, paper.sources, 'latex');
                    for (const [file, text] of paper.sources) {
                        for (const t of latexTokens(text)) {
                            const box = map.locate({ file, line: t.line, column: t.start });
                            if (box === null) continue;
                            const own = paper.chars.filter(c => {
                                const x = tokenOf(c);
                                return x !== null && x.file === file && x.line === t.line && x.start === t.start;
                            });
                            const where = `${name}: ${file}:${t.line}:${t.start} → page ${box.page} (${box.x}, ${box.y})`;
                            expect(
                                own.some(c => c.page === box.page && c.x >= box.x && c.x <= box.x + box.width && c.y >= box.y && c.y <= box.y + box.height),
                                where,
                            ).toBe(true);
                        }
                    }
                }
            }),
            { numRuns: Number(process.env['RUNS'] ?? 100) },
        );
    });
});

describe('the selection across a citation', () => {
    // The paragraph of the report: a selection from "what" to the middle of "(Lowd & Meek, 2005)".
    const spec: PaperSpec = {
        files: [
            [
                {
                    pieces: ['the', 'reader', 'text', 'that', 'the', 'filter', 'visible', 'hidden'].map(w => ({ kind: 'word' as const, source: w, shows: w })),
                    breaks: [false, false, false, true, false, false, false, false],
                },
            ],
            [
                {
                    pieces: [
                        ...['salt', 'that', 'a', 'classifier', 'sees', 'in', '2005', 'meek'].map(w => ({ kind: 'word' as const, source: w, shows: w })),
                        { kind: 'markup' as const, source: '\\citep{lowd2005}', shows: '(Lowd & Meek, 2005)' },
                        { kind: 'punct' as const, source: ',' },
                        ...['and', 'salt', 'hidden', 'from', 'the', 'reader'].map(w => ({ kind: 'word' as const, source: w, shows: w })),
                    ],
                    breaks: [false, false, false, true, false, false, false, true, false, false, true, false, false, false, false, false],
                },
            ],
        ],
        width: 30,
        perPage: 40,
        hyphenate: false,
    };
    const paper = typeset(spec);
    const map = preciseMap(paper.coarse, docWords(paper.texts), paper.sources, 'latex');
    const text = paper.chars.map(c => c.ch).join('');
    const at = (s: string, k = 0): DocChar => {
        const c = paper.chars[text.indexOf(s) + k];
        if (c === undefined) throw new Error(`no ${s}`);
        return c;
    };
    const intro = (paper.sources.get('intro.tex') ?? '').split('\n');

    it('starts on its first word and takes the citation it ends in', () => {
        const r = map.selection(at('a classifier'), at('Meek,'));
        const cite = (intro[2] ?? '').indexOf('\\citep');
        expect(r).toEqual({ file: 'intro.tex', start: { line: 1, column: (intro[0] ?? '').indexOf('a classifier') }, end: { line: 3, column: cite + '\\citep{lowd2005}'.length } });
    });

    it('takes the citation it starts in', () => {
        const r = map.selection(at('Lowd'), at('salt hidden', 3));
        expect(r).toEqual({ file: 'intro.tex', start: { line: 3, column: (intro[2] ?? '').indexOf('\\citep') }, end: { line: 4, column: (intro[3] ?? '').indexOf('salt') + 4 } });
    });

    it('is the citation when it is all in one', () => {
        const r = map.selection(at('Lowd'), at('2005)', 3));
        const cite = (intro[2] ?? '').indexOf('\\citep');
        expect(r).toEqual({ file: 'intro.tex', start: { line: 3, column: cite }, end: { line: 3, column: cite + '\\citep{lowd2005}'.length } });
    });

    it('says nothing when SyncTeX names the wrong file, rather than another place', () => {
        const wrong = preciseMap(paper.swapped, docWords(paper.texts), paper.sources, 'latex');
        const r = wrong.selection(at('a classifier'), at('Meek,'));
        if (r !== null) expect(r.file).toBe('intro.tex');
    });
});

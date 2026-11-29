import { array, constantFrom, integer, oneof, record, tuple, type Arbitrary } from 'fast-check';
import type { PageBox } from '@yukibana/papers-tex';
import type { PageText, SourceMap } from '#lib/sourcemap.ts';

/** A model of a LaTeX paper and its typesetting, for property tests of the sync to the word: sources with the
 *  constructs that put text in the document the source does not spell (citations, references, macros), and the ones
 *  that spell a word otherwise (accents, ligatures, hyphenation), typeset into lines and pages of one point per
 *  character, with a SyncTeX-like coarse map. Every character the document shows knows the source word it comes from,
 *  if any: the truth the properties check the maps against. */

/** A piece of a paragraph's source and what it shows. */
export type Piece =
    | { readonly kind: 'word'; readonly source: string; readonly shows: string }
    | { readonly kind: 'markup'; readonly source: string; readonly shows: string }
    | { readonly kind: 'punct'; readonly source: string };

/** Words from a small vocabulary, so that the same word comes up many times: words both files use, and words each
 *  file has of its own (an abstract and an introduction say different things in the same function words), some of
 *  them spelt with an accent macro or shown with a ligature. */
const plain = (list: readonly string[]): Arbitrary<Piece> => constantFrom(...list).map(w => ({ kind: 'word' as const, source: w, shows: w }));
const SHARED = ['the', 'a', 'in', 'and', 'of', 'that', '2005', 'meek'];
const OWN = [
    ['reader', 'text', 'filter', 'mail', 'hidden', 'visible', 'sees', 'deems'],
    ['salt', 'classifier', 'benign', 'hash', 'message', 'words', 'attack', 'phishing'],
] as const;
const SPELT = [
    [
        { kind: 'word', source: 'Erd\\H{o}s', shows: 'Erdős' },
        { kind: 'word', source: 'office', shows: 'o\uFB03ce' },
    ],
    [
        { kind: 'word', source: "caf\\'e", shows: 'café' },
        { kind: 'word', source: 'filtered', shows: '\uFB01ltered' },
    ],
] as const satisfies readonly (readonly Piece[])[];
const wordOf = (file: number): Arbitrary<Piece> =>
    oneof({ weight: 6, arbitrary: plain(SHARED) }, { weight: 6, arbitrary: plain(OWN[file] ?? []) }, { weight: 2, arbitrary: constantFrom<Piece>(...(SPELT[file] ?? [])) });

/** Commands that show text the source does not spell, with what they show: author-year and numeric citations whose
 *  words also occur as source words (years, "and", "Meek"), references and macros that expand to numbers or words. */
const markup: Arbitrary<Piece> = constantFrom<Piece>(
    { kind: 'markup', source: '\\citep{lowd2005}', shows: '(Lowd & Meek, 2005)' },
    { kind: 'markup', source: '\\citep{mirzaei2025,dalmiere2025}', shows: '(Mirzaei, 2025; Dalmiere and Others, 2025)' },
    { kind: 'markup', source: '\\cite{lowd2005}', shows: '[3]' },
    { kind: 'markup', source: '\\citet{lowd2005}', shows: 'Lowd and Meek (2005)' },
    { kind: 'markup', source: '\\ref{tab:results}', shows: '3' },
    { kind: 'markup', source: '\\StudyTechniques{}', shows: '19' },
    { kind: 'markup', source: '\\StudyClients{}', shows: 'eight' },
    { kind: 'markup', source: '\\StudyReader{}', shows: 'the reader' },
);

const punct: Arbitrary<Piece> = constantFrom<Piece>({ kind: 'punct', source: ',' }, { kind: 'punct', source: '.' }, { kind: 'punct', source: ':' });

const pieceOf = (file: number): Arbitrary<Piece> => oneof({ weight: 10, arbitrary: wordOf(file) }, { weight: 2, arbitrary: markup }, { weight: 2, arbitrary: punct });

/** A paragraph: its pieces and after which pieces its source breaks the line. */
export interface Paragraph {
    readonly pieces: readonly Piece[];
    readonly breaks: readonly boolean[];
}

const paragraphOf = (file: number, minLength: number): Arbitrary<Paragraph> =>
    array(pieceOf(file), { minLength, maxLength: 45 }).chain(pieces =>
        array(oneof({ weight: 1, arbitrary: constantFrom(true) }, { weight: 6, arbitrary: constantFrom(false) }), { minLength: pieces.length, maxLength: pieces.length }).map(
            breaks => ({
                pieces,
                breaks,
            }),
        ),
    );

/** A paper of two files, each a few paragraphs, typeset one after the other; how wide its lines are, how many to a
 *  page, and which long words it hyphenates at a line's end. */
export interface PaperSpec {
    readonly files: readonly (readonly Paragraph[])[];
    readonly width: number;
    readonly perPage: number;
    readonly hyphenate: boolean;
}

/** Papers whose paragraphs have at least `words` pieces. */
export const paperSpecOf = (words: number): Arbitrary<PaperSpec> =>
    record({
        files: tuple(array(paragraphOf(0, words), { minLength: 1, maxLength: 3 }), array(paragraphOf(1, words), { minLength: 1, maxLength: 3 })),
        width: integer({ min: 24, max: 60 }),
        perPage: integer({ min: 4, max: 30 }),
        hyphenate: constantFrom(true, false),
    });

export const paperSpec = paperSpecOf(3);

/** Papers with paragraphs of a dozen words or more. */
export const longParagraphs = paperSpecOf(12);

/** Whether every paragraph of `spec` has a dozen pieces or more, and a third of them words of its file's own: text
 *  that can be told apart from the other file's, as prose can, though both use the same function words. */
export function distinct(spec: PaperSpec): boolean {
    return spec.files.every(paragraphs =>
        paragraphs.every(p => {
            const own = p.pieces.filter(x => x.kind === 'word' && !SHARED.includes(x.source)).length;
            return p.pieces.length >= 12 && own * 3 >= p.pieces.length;
        }),
    );
}

/** Where a character the document shows comes from: its file and source line (as SyncTeX would say), and the source
 *  word it is a character of, null for text from markup and for punctuation. */
export interface Origin {
    readonly file: string;
    readonly line: number;
    readonly token: { readonly line: number; readonly start: number; readonly end: number } | null;
}

/** A character of the typeset document: where it is (page, run, offset in the run, middle of its glyph) and its origin;
 *  null origin for the spaces between words and the hyphen a line break adds. */
export interface DocChar {
    readonly ch: string;
    readonly page: number;
    readonly run: number;
    readonly offset: number;
    readonly x: number;
    readonly y: number;
    readonly origin: Origin | null;
}

export interface Paper {
    readonly sources: ReadonlyMap<string, string>;
    readonly texts: readonly PageText[];
    readonly chars: readonly DocChar[];
    /** SyncTeX as it should be. */
    readonly coarse: SourceMap;
    /** SyncTeX with the two files' tags swapped: every line of one file reported as the same line of the other. */
    readonly swapped: SourceMap;
}

export const FILES = ['abstract.tex', 'intro.tex'] as const;
const LINE = 14;
const TOP = 20;

/** Typesets `spec`. */
export function typeset(spec: PaperSpec): Paper {
    const sources = new Map<string, string>();
    // The document's characters in reading order, before they are broken into lines: each with its origin; a space
    // between pieces, with none.
    const stream: { ch: string; origin: Origin | null; word: number }[] = [];
    let wordId = 0;
    spec.files.forEach((paragraphs, f) => {
        const file = FILES[f] ?? '';
        const lines: string[] = [];
        let current = '';
        const flush = (): void => {
            lines.push(current);
            current = '';
        };
        paragraphs.forEach((para, p) => {
            if (p > 0) {
                flush();
                lines.push('');
            }
            para.pieces.forEach((piece, i) => {
                const lineNo = lines.length + 1;
                if (piece.kind !== 'punct' && current !== '' && i > 0) current += ' ';
                const start = current.length;
                current += piece.source;
                if (piece.kind === 'punct') {
                    stream.push({ ch: piece.source, origin: { file, line: lineNo, token: null }, word: -1 });
                } else {
                    if (stream.length > 0 && i > 0) stream.push({ ch: ' ', origin: null, word: -1 });
                    else if (i === 0 && stream.length > 0) stream.push({ ch: '\n', origin: null, word: -1 });
                    const token = piece.kind === 'word' ? { line: lineNo, start, end: current.length } : null;
                    // A markup piece shows several words: each a word of its own in the stream.
                    let id = wordId++;
                    for (const ch of piece.shows) {
                        if (ch === ' ') id = wordId++;
                        stream.push({ ch, origin: { file, line: lineNo, token }, word: id });
                    }
                }
                if (para.breaks[i] === true && i < para.pieces.length - 1) flush();
            });
        });
        flush();
        sources.set(file, lines.join('\n'));
    });

    // Lines of at most `width` characters, broken at spaces; a paragraph starts a new line. A word too long for what is
    // left of a line is hyphenated when it is long enough and `hyphenate` is on.
    const typeLines: { ch: string; origin: Origin | null }[][] = [[]];
    let k = 0;
    while (k < stream.length) {
        const c = stream[k];
        if (c === undefined) break;
        let line = typeLines.at(-1) ?? [];
        if (c.ch === '\n') {
            typeLines.push([]);
            k++;
            continue;
        }
        if (c.ch === ' ') {
            if (line.length > 0) line.push({ ch: ' ', origin: null });
            k++;
            continue;
        }
        // A word with what sticks to it (punctuation): up to the next space or paragraph.
        let e = k;
        while (e < stream.length && stream[e]?.ch !== ' ' && stream[e]?.ch !== '\n') e++;
        const chunk = stream.slice(k, e);
        if (line.length + chunk.length > spec.width && line.length > 0) {
            const room = spec.width - line.length - 1;
            const letters = chunk.filter(x => /\p{L}/u.test(x.ch)).length;
            if (
                spec.hyphenate &&
                room >= 3 &&
                letters >= 7 &&
                chunk.slice(0, room).every(x => /\p{L}/u.test(x.ch)) &&
                chunk.slice(room, room + 2).every(x => /\p{L}/u.test(x.ch))
            ) {
                for (const x of chunk.slice(0, room)) line.push({ ch: x.ch, origin: x.origin });
                line.push({ ch: '-', origin: null });
                typeLines.push(chunk.slice(room).map(x => ({ ch: x.ch, origin: x.origin })));
                k = e;
                continue;
            }
            while (line.at(-1)?.ch === ' ') line.pop();
            line = [];
            typeLines.push(line);
        }
        for (const x of chunk) line.push({ ch: x.ch, origin: x.origin });
        k = e;
    }

    const texts: PageText[] = [];
    const chars: DocChar[] = [];
    const placed = typeLines.filter(l => l.length > 0);
    // The typeset lines' boxes, with the origin of each character, for the coarse map.
    const rows: { page: number; y: number; cells: { x: number; origin: Origin | null }[] }[] = [];
    placed.forEach((cells, i) => {
        const page = Math.floor(i / spec.perPage) + 1;
        const row = i % spec.perPage;
        const y = TOP + row * LINE;
        const str = cells.map(c => c.ch).join('');
        const boxes: (PageBox | null)[] = cells.map((c, x) => (c.ch === ' ' ? null : { page, x, y: y - 8, width: 1, height: 10 }));
        texts.push({ page, run: row, str, x: 0, y, width: str.length, height: 10, chars: boxes });
        cells.forEach((c, x) => chars.push({ ch: c.ch, page, run: row, offset: x, x: x + 0.5, y: y - 3, origin: c.origin }));
        rows.push({ page, y, cells: cells.map((c, x) => ({ x, origin: c.origin })) });
    });

    /** A SyncTeX-like map, with `rename` applied to the files it reports. */
    const coarseOf = (rename: (file: string) => string): SourceMap => {
        const lineOf = (cell: { origin: Origin | null } | undefined): { file: string; line: number } | null =>
            cell?.origin === null || cell?.origin === undefined ? null : { file: rename(cell.origin.file), line: cell.origin.line };
        return {
            segments(file, line) {
                const out: PageBox[] = [];
                for (const r of rows) {
                    // From the first character of the line to the next one of another line, as `lineSegments` has it.
                    let start: number | null = null;
                    const close = (end: number): void => {
                        if (start !== null) out.push({ page: r.page, x: start, y: r.y - 10, width: end - start, height: 13 });
                        start = null;
                    };
                    for (const cell of r.cells) {
                        const at = lineOf(cell);
                        if (at === null) continue;
                        const mine = at.file === file && at.line === line;
                        if (mine && start === null) start = cell.x;
                        else if (!mine && start !== null) close(cell.x);
                    }
                    close(r.cells.length);
                }
                return out;
            },
            backward(page, x, y) {
                const r = rows.find(q => q.page === page && y >= q.y - 10 && y <= q.y + 3);
                if (r === undefined) return null;
                const before = r.cells.findLast(c => c.x <= x && c.origin !== null) ?? r.cells.find(c => c.origin !== null);
                return lineOf(before);
            },
        };
    };
    const [a, b] = FILES;
    return { sources, texts, chars, coarse: coarseOf(f => f), swapped: coarseOf(f => (f === a ? b : a)) };
}

import type { PageBox } from '@yukibana/papers-tex';
import { alignment, keyOf, latexTokens, typstTokens, type SourceToken } from '#lib/align.ts';
import type { PageText, SourceMap } from '#lib/sourcemap.ts';

/** A word the document shows, from the PDF's text: its key, its text as shown, and its boxes in PDF points from the
 *  page's top-left (two when a hyphenated word breaks across lines: the part before the break, then the one after). */
export interface DocWord {
    readonly key: string;
    readonly text: string;
    /** From its glyphs where they are known (`chars`). Otherwise first from shares of its run's width, which the viewer
     *  replaces with the text layer's own boxes once a page's text layer is drawn (`refineWords`). */
    readonly parts: PageBox[];
    /** The box of each character of `text` as the page draws its glyph, when every one is known: exact, where shares
     *  of a width are not. */
    readonly chars?: readonly PageBox[];
    /** Where its first part's characters are in the text layer: the page, the run (its span) and the offset there. */
    readonly at?: TextPlace;
    /** Where its last character is in the text layer (in its second part's run, for a hyphenated word). */
    readonly last?: TextPlace;
    /** The marks right before its first character in its run (an opening bracket or quote): the characters after the
     *  last space or word before it. A selection that starts on them takes them in. */
    readonly lead?: Marks;
    /** The marks right after its last character in its run (punctuation, a closing bracket or quote): the characters
     *  up to the next space or word. */
    readonly trail?: Marks;
}

/** Characters of a text run that are neither letters, digits nor spaces, and the box of each, in PDF points from the
 *  page's top-left: from its glyph where the run has them, else its share of the run's width (until `refineWords`). */
export interface Marks {
    readonly text: string;
    readonly boxes: PageBox[];
}

/** A character's place in the text layer: its page (from 1), its run (the index of its span among the page's text
 *  spans) and its offset in that run's text. The text layer's order of runs is the order a selection runs in. */
export interface TextPlace {
    readonly page: number;
    readonly run: number;
    readonly offset: number;
}

/** A character of the text layer with the middle of its glyph, in PDF points from the page's top-left. */
export interface TextChar extends TextPlace {
    readonly x: number;
    readonly y: number;
}

/** A stretch of a source file, from `start` to `end` (exclusive): 1-based lines, 0-based columns. */
export interface SourceRange {
    readonly file: string;
    readonly start: { readonly line: number; readonly column: number };
    readonly end: { readonly line: number; readonly column: number };
}

/** A source position, 1-based line, 0-based column. */
export interface SourceAt {
    readonly file: string;
    readonly line: number;
    readonly column: number;
}

/** Where a point of the document comes from: the word in the source (`start`, `length`) and the column of the
 *  character under the point, which is `start` unless the source spells the word as shown (`exact`). */
export interface SourceHit extends SourceAt {
    readonly start: number;
    readonly length: number;
    readonly exact: boolean;
}

/** The preview's sync to the word: positions in the source to boxes on the pages and back, through an alignment of
 *  the source's words with the document's around the line the coarse map (SyncTeX, or the text map of a Typst build)
 *  points at. Every method returns null when the alignment does not pair the word in question; callers then fall back
 *  to the coarse map's lines, so a position is either right to the word or not given. */
export interface PreciseMap {
    /** The box of the word at `at` (of the character, when the source spells the word as shown), or null. A column
     *  between words takes the next word on its line, else the previous one. */
    locate(at: SourceAt): PageBox | null;
    /** The boxes of the text from `start` to `end` (exclusive, in `start`'s file), word by word, trimmed to the
     *  characters at either end where the source spells those words as shown. The ends are the first and the last word
     *  the range holds any of: a range that starts on a blank line or ends in markup shows the words inside it and none
     *  beside it, and one that holds no word is empty. Null when the first or the last of its words is not paired. */
    range(start: SourceAt, end: SourceAt): PageBox[] | null;
    /** Whether `file`'s `line` has words of its own. A line without any (blank, or markup alone) shows nothing itself,
     *  though the coarse map may put the paragraph it ends on it. */
    hasWords(file: string, line: number): boolean;
    /** The source of the word under (`x`, `y`) on `page`, to the character where the source spells it as shown. */
    pointToSource(page: number, x: number, y: number): SourceHit | null;
    /** The source of character `offset` of text run `run` on `page` (a text-layer span and an offset in its text):
     *  exact where geometry is not, since a run's glyphs are not all the same width. */
    charToSource(page: number, run: number, offset: number): SourceHit | null;
    /** The source of the text selected from `first` to `last` (its first and last characters that are not blank, in
     *  the text layer's order): from the first to the last of its words whose source is known, of the longest run of
     *  them whose sources follow one another in one file (a word paired against that order is left out), cut to the
     *  characters selected where the source spells those words as shown. An end in text that no source word spells (a
     *  citation, a reference, a macro's output) takes the commands that made it, when they stand alone between the
     *  source words the document shows on either side. Null when no word of it has a source and it is not inside such
     *  commands. Promises: it holds the source of no word outside the selection. */
    selection(first: TextChar, last: TextChar): SourceRange | null;
}

/** Whether `p` and `q` are in the same text run. */
const sameRun = (p: TextPlace, q: TextPlace): boolean => p.page === q.page && p.run === q.run;

/** Whether `p` comes before `q` in the text layer (-1), after it (1), or is the same place (0). */
export function comparePlaces(p: TextPlace, q: TextPlace): number {
    return Math.sign(p.page - q.page || p.run - q.run || p.offset - q.offset);
}

/** A word of the text layer: letters and digits, with the spacing accents a font without accented letters (LaTeX's
 *  default OT1) draws beside a letter inside it ("Erd˝os" for Erdős), which its key leaves out. */
const WORD = /[\p{L}\p{N}]+(?:\p{Sk}+[\p{L}\p{N}]+)*/gu;

/** The spellings in TeX and Typst sources of marks the document shows as other characters: curly quotes typed as
 *  backticks, doubled or straight quotes, and dashes typed as hyphens. Every mark is also spelt as itself. */
const MARK_SPELLINGS: Readonly<Record<string, readonly string[]>> = {
    '“': ['``', '"'],
    '”': ["''", '"'],
    '‘': ['`', "'"],
    '’': ["'"],
    '–': ['--'],
    '—': ['---'],
};

/** How many of `marks`, from their start (`step` 1) or their end (-1), `source` spells from offset `at` forwards (1) or
 *  backwards (-1), each as itself or as `MARK_SPELLINGS` has it, without passing offset `limit`: that many marks, and
 *  the number of source characters they take. */
export function spelledMarks(marks: string, source: string, at: number, limit: number, step: 1 | -1): { marks: number; length: number } {
    const list = Array.from(marks);
    if (step < 0) list.reverse();
    let length = 0;
    let n = 0;
    for (const mark of list) {
        const pos = at + step * length;
        const ways = [mark, ...(MARK_SPELLINGS[mark] ?? [])].toSorted((x, y) => y.length - x.length);
        const way = ways.find(w => (step > 0 ? pos + w.length <= limit && source.startsWith(w, pos) : pos - w.length >= limit && source.slice(pos - w.length, pos) === w));
        if (way === undefined) break;
        length += way.length;
        n++;
    }
    return { marks: n, length };
}

/** The smallest box around `boxes`, between `top` and `top + height`. Precondition: `boxes` is not empty. */
function around(boxes: readonly PageBox[], top: number, height: number): PageBox {
    const x = Math.min(...boxes.map(b => b.x));
    return { page: boxes[0]?.page ?? 0, x, y: top, width: Math.max(...boxes.map(b => b.x + b.width)) - x, height };
}

/** The document's words in reading order, from the text layer's runs: each word's box is around its glyphs where the
 *  run has them (`PageText.chars`), else its share of the run's width by its characters.
 *  A word that ends its run with a hyphen and goes on at the start of the next line is joined to that next word, and so
 *  is one that ends its run where the next run goes on with letters, level with it and with no space between. */
export function docWords(texts: readonly PageText[]): DocWord[] {
    const out: {
        key: string;
        text: string;
        parts: PageBox[];
        chars: PageBox[] | null;
        hyphen: boolean;
        y: number;
        /** Where it ends its run with nothing after it but spacing accents: the run's end, baseline and height. */
        open: { x: number; base: number; height: number } | null;
        at?: TextPlace;
        last?: TextPlace;
        lead: Marks | undefined;
        trail: Marks | undefined;
    }[] = [];
    for (const t of texts) {
        if (!t.str || t.width <= 0) continue;
        const per = t.width / t.str.length;
        const top = t.y - t.height * 0.85;
        const matches = [...t.str.matchAll(WORD)];
        /** The run's characters `from`..`to` as marks, or undefined when there are none. */
        const marks = (from: number, to: number): Marks | undefined =>
            to <= from
                ? undefined
                : {
                      text: t.str.slice(from, to),
                      boxes: Array.from(
                          { length: to - from },
                          (_, j) => t.chars?.[from + j] ?? { page: t.page, x: t.x + (from + j) * per, y: top, width: per, height: t.height * 1.1 },
                      ),
                  };
        matches.forEach((m, k) => {
            const i = m.index ?? 0;
            const end = i + m[0].length;
            const before = matches[k - 1];
            const leadFrom = Math.max(before === undefined ? 0 : (before.index ?? 0) + before[0].length, t.str.slice(0, i).search(/\S*$/u));
            const lead = marks(leadFrom, i);
            const trail = marks(end, end + (/^[^\s\p{L}\p{N}]*/u.exec(t.str.slice(end))?.[0].length ?? 0));
            const glyphs = t.chars?.slice(i, i + m[0].length).filter(b => b !== null) ?? [];
            const chars = glyphs.length === m[0].length ? glyphs : null;
            const box: PageBox = chars !== null ? around(chars, top, t.height * 1.1) : { page: t.page, x: t.x + i * per, y: top, width: m[0].length * per, height: t.height * 1.1 };
            const prev = out.at(-1);
            // A run that starts where the one before ended, on its baseline in its size and with no space between,
            // goes on with the same word: a font without the accented letter draws its accent as a run of its own.
            const goesOn =
                prev?.open !== null &&
                prev?.open !== undefined &&
                i === 0 &&
                prev.parts.at(-1)?.page === t.page &&
                Math.abs(prev.open.base - t.y) < t.height * 0.2 &&
                Math.abs(prev.open.height - t.height) < t.height * 0.1 &&
                // An accent is drawn over the letter after it: the next run may start back under it.
                t.x - prev.open.x > -t.height * 0.8 &&
                t.x - prev.open.x < t.height * 0.15;
            if (k === 0 && prev !== undefined && ((prev.hyphen && (box.page !== prev.parts[0]?.page || box.y > prev.y + t.height * 0.5)) || goesOn)) {
                prev.key += keyOf(m[0]);
                prev.text += m[0];
                prev.parts.push(box);
                prev.open = k === matches.length - 1 && /^\p{Sk}*$/u.test(t.str.slice(i + m[0].length)) ? { x: t.x + t.width, base: t.y, height: t.height } : null;
                prev.chars = prev.chars !== null && chars !== null ? [...prev.chars, ...chars] : null;
                prev.hyphen = false;
                prev.trail = trail;
                if (t.run === undefined) delete prev.last;
                else prev.last = { page: t.page, run: t.run, offset: i + m[0].length - 1 };
                return;
            }
            const after = t.str.slice(i + m[0].length);
            const hyphen = k === matches.length - 1 && /^[-‐‑]\s*$/.test(after);
            const open = k === matches.length - 1 && /^\p{Sk}*$/u.test(after) ? { x: t.x + t.width, base: t.y, height: t.height } : null;
            const places = t.run === undefined ? {} : { at: { page: t.page, run: t.run, offset: i }, last: { page: t.page, run: t.run, offset: i + m[0].length - 1 } };
            out.push({ key: keyOf(m[0]), text: m[0], parts: [box], chars, hyphen, y: top, open, lead, trail, ...places });
        });
    }
    return out.map(({ key, text, parts, chars, at, last, lead, trail }): DocWord => {
        const word: { -readonly [K in keyof DocWord]: DocWord[K] } = { key, text, parts };
        if (chars !== null) word.chars = chars;
        if (at === undefined || last === undefined) return word;
        word.at = at;
        word.last = last;
        if (lead !== undefined) word.lead = lead;
        if (trail !== undefined) word.trail = trail;
        return word;
    });
}

/** Replaces the boxes of `page`'s one-part words without glyph boxes, and of their marks, with `boxOf(run, from, to)`:
 *  the box of characters [`from`, `to`) of text run `run`, in PDF points from the page's top-left, or null where it
 *  cannot say. Hyphenated words keep their shares. */
export function refineWords(words: readonly DocWord[], page: number, boxOf: (run: number, from: number, to: number) => PageBox | null): void {
    for (const w of words) {
        if (w.chars !== undefined || w.at === undefined || w.at.page !== page || w.parts.length !== 1) continue;
        const at = w.at;
        const box = boxOf(at.run, at.offset, at.offset + w.text.length);
        if (box !== null) w.parts[0] = box;
        // Its marks too, each character on its own.
        const refine = (marks: Marks | undefined, from: number): void => {
            marks?.boxes.forEach((_, j) => {
                const b = boxOf(at.run, from + j, from + j + 1);
                if (b !== null) marks.boxes[j] = b;
            });
        };
        refine(w.lead, at.offset - (w.lead?.text.length ?? 0));
        refine(w.trail, at.offset + w.text.length);
    }
}

/** How many lines either side of the one in question take part in its alignment: a paragraph's source lines and
 *  typeset lines rarely break at the same places. */
const CONTEXT = 3;

/** The share of the words on one side of an alignment (the side with fewer, counted as at least `EVIDENCE`) that the
 *  two sides must have in common for any pair to stand. */
const AGREEING = 0.6;
const EVIDENCE = 5;

/** How many lines after one the coarse map does not know are looked at for the line that typeset it. */
const READ_AHEAD = 200;

/** The first line after `line` (1-based) of the LaTeX `source` that closes an environment `line` is in and that
 *  `known` accepts, within `READ_AHEAD` lines; null when there is none before the document's own end. */
export function closingLine(source: string, line: number, known: (line: number) => boolean): number | null {
    const lines = source.split('\n');
    let depth = 0;
    for (let next = line + 1; next <= Math.min(lines.length, line + READ_AHEAD); next++) {
        let closes = false;
        for (const m of (lines[next - 1] ?? '').replace(/(?<!\\)%.*$/, '').matchAll(/\\(begin|end)\{([^}]*)\}/g)) {
            if (m[1] === 'begin') depth++;
            else if (m[2] === 'document') return null;
            else if (--depth < 0) closes = true;
        }
        if (closes && known(next)) return next;
    }
    return null;
}

/** Bands of typeset lines closer sideways than this (PDF points) are of one column: less than the space between two. */
const COLUMN_GAP = 4;

/** A LaTeX command with its arguments, for the markup between two source words. */
const COMMAND = /~?\\[A-Za-z@]+\*?(?:\s*(?:\[[^\]]*\]|\{(?:[^{}]|\{[^{}]*\})*\}))*/g;

/** How many words beside a selection, or inside it from either end, are looked at for one whose source is known. */
const NEIGHBOURS = 60;

/** How many words in a row a search over the whole document needs to agree on. */
const FAR_RUN = 3;

/** `sorted` (increasing integers) cut into its runs of consecutive numbers. */
function runsOf(sorted: readonly number[]): number[][] {
    const out: number[][] = [];
    for (const i of sorted) {
        const run = out.at(-1);
        if (run !== undefined && run.at(-1) === i - 1) run.push(i);
        else out.push([i]);
    }
    return out;
}

/** `run` cut before each element `starts` holds for (but the first). */
function splitWhere(run: readonly number[], starts: (i: number) => boolean): number[][] {
    const out: number[][] = [];
    for (const i of run) {
        const last = out.at(-1);
        if (last === undefined || starts(i)) out.push([i]);
        else last.push(i);
    }
    return out;
}

/** Pairs (index into `keys`, index into `words`) for the stretches of `keys` that `words` shows: at least `FAR_RUN`
 *  keys in a row equal to words in a row none of which is in `used`, where those words' keys appear in a row nowhere
 *  else in `words`. The longest such stretch is taken first; a key is paired at most once.
 *  Precondition: `starts` has, for each key, the indices of the words of that key, increasing.
 *  Promises: a stretch the document shows in two places is not paired with either. */
function soleRuns(
    keys: readonly string[],
    words: readonly { readonly key: string }[],
    starts: ReadonlyMap<string, readonly number[]>,
    used: ReadonlySet<number>,
): [number, number][] {
    const out: [number, number][] = [];
    /** How many keys from `a` on equal the words from `d` on. */
    const length = (a: number, d: number, most: number): number => {
        let n = 0;
        while (n < most && a + n < keys.length && keys[a + n] === words[d + n]?.key) n++;
        return n;
    };
    const taken = new Set<number>();
    const search = (from: number, to: number): void => {
        if (to - from < FAR_RUN) return;
        let best: { a: number; d: number; n: number } | null = null;
        for (let a = from; a + FAR_RUN <= to; a++) {
            for (const d of starts.get(keys[a] ?? '') ?? []) {
                const n = length(a, d, to - a);
                if (n >= FAR_RUN && (best === null || n > best.n)) best = { a, d, n };
            }
        }
        if (best === null) return;
        const { a, d, n } = best;
        const places = (starts.get(keys[a] ?? '') ?? []).filter(e => length(a, e, n) === n).length;
        let free = true;
        for (let k = 0; k < n; k++) free &&= !used.has(d + k) && !taken.has(d + k);
        if (places === 1 && free) {
            for (let k = 0; k < n; k++) {
                out.push([a + k, d + k]);
                taken.add(d + k);
            }
        }
        search(from, a);
        search(a + n, to);
    };
    search(0, keys.length);
    return out.toSorted((x, y) => x[0] - y[0]);
}

/** The longest run of `known` (in document order) whose tokens are of one file and increase. */
function longestRun<T extends { readonly file: string; readonly ti: number }>(known: readonly T[]): T[] {
    let best: T[] = [];
    for (const file of new Set(known.map(k => k.file))) {
        const of = known.filter(k => k.file === file);
        // Longest strictly increasing subsequence by `ti`, by patience sorting.
        const tails: number[] = [];
        const prev: number[] = [];
        of.forEach((k, i) => {
            let lo = 0;
            let hi = tails.length;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if ((of[tails[mid] ?? 0]?.ti ?? 0) < k.ti) lo = mid + 1;
                else hi = mid;
            }
            prev[i] = lo > 0 ? (tails[lo - 1] ?? -1) : -1;
            tails[lo] = i;
        });
        const run: T[] = [];
        for (let i = tails.at(-1) ?? -1; i >= 0; i = prev[i] ?? -1) {
            const k = of[i];
            if (k !== undefined) run.push(k);
        }
        run.reverse();
        if (run.length > best.length) best = run;
    }
    return best;
}

/** A `PreciseMap` over `coarse`, for a build whose document shows `words` and whose sources are `sources` (path →
 *  text). Only the files of the build's `format` take part (`.tex` for LaTeX, `.typ` for Typst): a project may hold
 *  both, and the other kind's words must not pair with this document's. */
export function preciseMap(coarse: SourceMap, words: readonly DocWord[], sources: ReadonlyMap<string, string>, format: 'latex' | 'typst'): PreciseMap {
    const tokensOf = new Map<string, SourceToken[]>();
    const tokens = (file: string): SourceToken[] => {
        let t = tokensOf.get(file);
        if (t === undefined) {
            const text = sources.get(file);
            t = text === undefined ? [] : format === 'typst' ? (file.endsWith('.typ') ? typstTokens(text) : []) : file.endsWith('.tex') ? latexTokens(text) : [];
            tokensOf.set(file, t);
        }
        return t;
    };

    /** The document words on the typeset lines that show `file`'s lines `from`..`to`, in reading order. */
    const wordsShowing = (file: string, from: number, to: number): number[] => {
        // Only where lines with words show: the coarse map puts a whole paragraph on the line that ends it too, and
        // a blank line after the paragraph before would bring that paragraph's words in.
        const worded = new Set<number>();
        for (const t of tokens(file)) if (t.line >= from && t.line <= to) worded.add(t.line);
        const bands: PageBox[] = [];
        for (const l of worded) {
            const own = coarse.segments(file, l, false);
            bands.push(...own);
            if (own.length > 0) continue;
            // A line the coarse map does not know was read ahead as an argument (a beamer frame's body, by its
            // `\end{frame}`): its words show where the end of an environment around it does.
            const end = format === 'latex' ? closingLine(sources.get(file) ?? '', l, next => coarse.segments(file, next, false).length > 0) : null;
            if (end !== null) bands.push(...coarse.segments(file, end, false));
        }
        if (bands.length === 0) return [];
        // A band is a part of a typeset line; the line is as wide as its column. The bands of a page that touch
        // sideways make up a column: the words level with a band in its column show there, and not those level
        // with it in the column beside.
        const columns = new Map<number, { left: number; right: number }[]>();
        for (const page of new Set(bands.map(b => b.page))) {
            const spans: { left: number; right: number }[] = [];
            for (const b of bands.filter(k => k.page === page).toSorted((p, q) => p.x - q.x)) {
                const last = spans.at(-1);
                if (last !== undefined && b.x <= last.right + COLUMN_GAP) last.right = Math.max(last.right, b.x + b.width);
                else spans.push({ left: b.x, right: b.x + b.width });
            }
            columns.set(page, spans);
        }
        const columnOf = (b: PageBox): { left: number; right: number } | undefined => columns.get(b.page)?.find(c => b.x >= c.left - 0.5 && b.x <= c.right + 0.5);
        const out: number[] = [];
        words.forEach((w, i) => {
            const first = w.parts[0];
            if (first === undefined) return;
            const mid = first.y + first.height / 2;
            const centre = first.x + first.width / 2;
            const shows = bands.some(b => {
                if (b.page !== first.page || mid < b.y || mid > b.y + b.height) return false;
                const column = columnOf(b);
                return column === undefined || (centre >= column.left - COLUMN_GAP && centre <= column.right + COLUMN_GAP);
            });
            if (shows) out.push(i);
        });
        return out;
    };

    let byKey: Map<string, number[]> | null = null;
    /** The indices of the document's words, by key. */
    const wordsOfKey = (): Map<string, number[]> => {
        if (byKey === null) {
            byKey = new Map();
            for (const [i, w] of words.entries()) {
                const list = byKey.get(w.key);
                if (list === undefined) byKey.set(w.key, [i]);
                else list.push(i);
            }
        }
        return byKey;
    };

    const cache = new Map<string, Map<number, number>>();
    /** Source token index (in `tokens(file)`) → document word index, for the tokens of lines around `line`. */
    const pairsAround = (file: string, line: number): Map<number, number> => {
        const id = `${file}\n${line}`;
        const hit = cache.get(id);
        if (hit !== undefined) return hit;
        const all = tokens(file);
        const from = Math.max(1, line - CONTEXT);
        const to = line + CONTEXT;
        const src: number[] = [];
        all.forEach((t, i) => {
            if (t.line >= from && t.line <= to) src.push(i);
        });
        const doc = wordsShowing(file, from, to);
        const pairs = new Map<number, number>();
        const aligned = alignment(
            src.map(i => all[i] ?? { key: '' }),
            doc.map(i => words[i] ?? { key: '' }),
        );
        // Words the coarse map puts here that have only a few words in common with these lines' text are another
        // text's: the map is wrong here (a file's lines reported as another's), and none of its pairs stands.
        if (aligned.common >= AGREEING * Math.max(EVIDENCE, Math.min(src.length, doc.length))) {
            for (const [a, b] of aligned.pairs) {
                const s = src[a];
                const d = doc[b];
                if (s !== undefined && d !== undefined) pairs.set(s, d);
            }
        }
        // The unpaired tokens around `line` (a footnote's text sits in its paragraph's source but at the foot of
        // the page) are looked for in the whole document, where a word alone proves nothing: only three or more
        // tokens in a row that the document shows as words in a row, in one place only, are paired.
        const lone = src.filter(i => !pairs.has(i));
        if (lone.some(i => all[i]?.line === line)) {
            const used = new Set(pairs.values());
            // Tokens in a row only where the document shows them in a row: not across a command that shows words.
            for (const run of runsOf(lone).flatMap(r => splitWhere(r, i => all[i]?.joined !== true))) {
                if (run.length < FAR_RUN) continue;
                for (const [a, d] of soleRuns(
                    run.map(i => all[i]?.key ?? ''),
                    words,
                    wordsOfKey(),
                    used,
                )) {
                    const s = run[a];
                    if (s !== undefined) pairs.set(s, d);
                }
            }
        }
        cache.set(id, pairs);
        byDoc.set(id, new Map([...pairs].map(([t, d]) => [d, t])));
        return pairs;
    };
    /** Document word index → source token index, for the tokens of lines around `line` (`pairsAround`, turned). */
    const byDoc = new Map<string, Map<number, number>>();
    const tokenAround = (file: string, line: number, word: number): number | undefined => {
        pairsAround(file, line);
        return byDoc.get(`${file}\n${line}`)?.get(word);
    };

    /** The token at or after `column` on `line` (else the last before it), as an index into `tokens(file)`. */
    const tokenAt = (file: string, line: number, column: number): number | null => {
        const all = tokens(file);
        let before: number | null = null;
        for (let i = 0; i < all.length; i++) {
            const t = all[i];
            if (t === undefined || t.line < line) continue;
            if (t.line > line) break;
            if (column < t.end) return i;
            before = i;
        }
        return before;
    };

    /** The part of `word` that holds its character `k`, cut to the characters from `k` to `upTo` (exclusive) that are
     *  in that part: around their glyphs where known, else by shares of the part's width. */
    const charBox = (word: DocWord, k: number, upTo: number): PageBox | null => {
        const first = word.chars?.[k];
        if (word.chars !== undefined && first !== undefined) {
            const part = word.parts.find(
                p =>
                    p.page === first.page &&
                    first.x + first.width / 2 >= p.x &&
                    first.x + first.width / 2 <= p.x + p.width &&
                    first.y < p.y + p.height &&
                    first.y + first.height > p.y,
            );
            if (part !== undefined) {
                const inPart = word.chars.slice(k, Math.max(k + 1, upTo)).filter(c => c.page === part.page && c.y < part.y + part.height && c.y + c.height > part.y);
                return around(inPart.length > 0 ? inPart : [first], part.y, part.height);
            }
        }
        let offset = 0;
        for (const p of word.parts) {
            // A part's share of the word's characters, by width.
            const total = word.parts.reduce((a, q) => a + q.width, 0);
            const chars = Math.round((p.width / total) * word.text.length);
            if (k < offset + chars) {
                const per = p.width / Math.max(1, chars);
                const a = k - offset;
                const b = Math.min(chars, upTo - offset);
                return { ...p, x: p.x + a * per, width: Math.max(per, (b - a) * per) };
            }
            offset += chars;
        }
        return null;
    };

    /** Whether the token spells the word as shown, so character offsets carry over. */
    const sameSpelling = (t: SourceToken, w: DocWord): boolean => t.exact && t.end - t.start === w.text.length;

    const placed = (at: SourceAt): { token: SourceToken; word: DocWord; index: number } | null => {
        const ti = tokenAt(at.file, at.line, at.column);
        return ti === null ? null : placedToken(at.file, ti);
    };

    /** Token `ti` of `file` with the document word the alignment around its line pairs it with. */
    const placedToken = (file: string, ti: number): { token: SourceToken; word: DocWord; index: number } | null => {
        const token = tokens(file)[ti];
        if (token === undefined) return null;
        const di = pairsAround(file, token.line).get(ti);
        const word = di === undefined ? undefined : words[di];
        if (token === undefined || word === undefined || di === undefined) return null;
        return { token, word, index: di };
    };

    /** The lines of each file that hold a token of each key, for the words the line the coarse map gives does not
     *  pair. */
    let linesByKey: Map<string, { file: string; line: number }[]> | null = null;
    const linesOfKey = (key: string): readonly { file: string; line: number }[] => {
        if (linesByKey === null) {
            linesByKey = new Map();
            for (const [file] of sources) {
                for (const t of tokens(file)) {
                    const list = linesByKey.get(t.key) ?? [];
                    if (list.at(-1)?.file !== file || list.at(-1)?.line !== t.line) list.push({ file, line: t.line });
                    linesByKey.set(t.key, list);
                }
            }
        }
        return linesByKey.get(key) ?? [];
    };

    /** Document word `hit`'s token as the alignment around a line pairs it, as (file, index into `tokens(file)`): first
     *  through the line the coarse map gives at (`x`, `y`) on `page`, then through every line with a token of the
     *  word's key. */
    const pairedToken = (hit: number, page: number, x: number, y: number): { file: string; ti: number } | null => {
        const word = words[hit];
        if (word === undefined) return null;
        const near = coarse.backward(page, x, y);
        const candidates = near === null ? linesOfKey(word.key) : [near, ...linesOfKey(word.key)];
        for (const c of candidates) {
            const ti = tokenAround(c.file, c.line, hit);
            if (ti !== undefined) return { file: c.file, ti };
        }
        return null;
    };

    const neighbourCache = new Map<number, { file: string; ti: number } | null>();
    /** `pairedToken` of document word `i`, by the middle of its first part. */
    const pairedOfIndex = (i: number): { file: string; ti: number } | null => {
        let t = neighbourCache.get(i);
        if (t === undefined) {
            const box = words[i]?.parts[0];
            t = box === undefined ? null : pairedToken(i, box.page, box.x + box.width / 2, box.y + box.height / 2);
            neighbourCache.set(i, t);
        }
        return t;
    };

    /** The nearest document word before (`step` -1) or after (1) word `i`, within `NEIGHBOURS` words, that is paired. */
    const pairedNeighbour = (i: number, step: 1 | -1): { file: string; ti: number } | null => {
        for (let k = i + step, n = 0; k >= 0 && k < words.length && n < NEIGHBOURS; k += step, n++) {
            const t = pairedOfIndex(k);
            if (t !== null) return t;
        }
        return null;
    };

    /** `pairedToken`, where the words around agree: its token is in order with those of the nearest paired words on
     *  either side where they are of its file, and of their file where those two agree with each other. A word paired
     *  against its neighbours is paired with another place's word of the same spelling, and has no source here. */
    const tokenOfWord = (hit: number, page: number, x: number, y: number): { file: string; ti: number } | null => {
        const t = pairedToken(hit, page, x, y);
        if (t === null) return null;
        const before = pairedNeighbour(hit, -1);
        const after = pairedNeighbour(hit, 1);
        if (before !== null && before.file === t.file && before.ti >= t.ti) return null;
        if (after !== null && after.file === t.file && after.ti <= t.ti) return null;
        if (before !== null && after !== null && before.file === after.file && before.ti < after.ti && t.file !== before.file) return null;
        return t;
    };

    /** The source of document word `hit` whose box holds (`x`, `y`) on `page`, and of its character `k` if known. */
    function sourceOf(hit: number, word: DocWord, k: number | null, page: number, x: number, y: number): SourceHit | null {
        const found = tokenOfWord(hit, page, x, y);
        const token = found === null ? undefined : tokens(found.file)[found.ti];
        if (found === null || token === undefined) return null;
        let column = token.start;
        const exact = sameSpelling(token, word) && word.parts.length === 1;
        if (exact && k !== null) column += Math.min(word.text.length - 1, Math.max(0, k));
        return { file: found.file, line: token.line, column, start: token.start, length: token.end - token.start, exact };
    }

    const tokenCache = new Map<number, { file: string; ti: number } | null>();
    /** The token of document word `i`, by the middle of its first part. */
    const tokenOfIndex = (i: number): { file: string; ti: number } | null => {
        let t = tokenCache.get(i);
        if (t === undefined) {
            const box = words[i]?.parts[0];
            t = box === undefined ? null : tokenOfWord(i, box.page, box.x + box.width / 2, box.y + box.height / 2);
            tokenCache.set(i, t);
        }
        return t;
    };

    /** The source position `offset` characters into `file`'s text, as a line and a column. */
    const positionOf = (file: string, offset: number): { line: number; column: number } => {
        const text = sources.get(file) ?? '';
        let line = 1;
        let from = 0;
        for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) {
            line++;
            from = i + 1;
        }
        return { line, column: offset - from };
    };
    const offsetOf = (file: string, line: number, column: number): number => {
        const text = sources.get(file) ?? '';
        let from = 0;
        for (let l = 1; l < line; l++) {
            const i = text.indexOf('\n', from);
            if (i < 0) break;
            from = i + 1;
        }
        return from + column;
    };

    /** The commands between tokens `a` and `a + 1` of `file` (offsets into its text, from the first command's
     *  backslash to the end of the last one's arguments), or null when there are none. Text between two tokens next to
     *  each other is markup alone: what it shows comes from those commands. */
    const commandsAfter = (file: string, a: number): { from: number; to: number } | null => {
        const all = tokens(file);
        const left = all[a];
        const right = all[a + 1];
        if (left === undefined || right === undefined) return null;
        const text = sources.get(file) ?? '';
        const start = offsetOf(file, left.line, left.end);
        const gap = text.slice(start, offsetOf(file, right.line, right.start));
        let from: number | null = null;
        let to = 0;
        for (const m of gap.matchAll(COMMAND)) {
            const lineStart = gap.lastIndexOf('\n', m.index) + 1;
            if (/(?<!\\)%/.test(gap.slice(lineStart, m.index))) continue;
            from ??= m.index;
            to = m.index + m[0].length;
        }
        return from === null ? null : { from: start + from, to: start + to };
    };

    /** The index of the first document word that ends at or after `p`; the number of words when none does. */
    const firstAfter = (p: TextPlace): number => {
        const i = words.findIndex(w => w.last !== undefined && comparePlaces(w.last, p) >= 0);
        return i < 0 ? words.length : i;
    };

    /** The first document word (index) at or after `from` in the direction `step` whose token is known, within
     *  `NEIGHBOURS` words; null when there is none. */
    const pairedFrom = (from: number, step: 1 | -1): { i: number; file: string; ti: number } | null => {
        for (let i = from, n = 0; i >= 0 && i < words.length && n < NEIGHBOURS; i += step, n++) {
            const t = tokenOfIndex(i);
            if (t !== null) return { i, ...t };
        }
        return null;
    };

    return {
        locate(at) {
            const p = placed(at);
            if (p === null) return null;
            const inside = at.column >= p.token.start && at.column < p.token.end;
            if (inside && sameSpelling(p.token, p.word)) return charBox(p.word, at.column - p.token.start, at.column - p.token.start + 1);
            return p.word.parts[0] ?? null;
        },

        range(start, end) {
            // The first and the last token with a character in the range.
            let first = -1;
            let last = -1;
            tokens(start.file).forEach((t, i) => {
                const afterStart = t.line > start.line || (t.line === start.line && t.end > start.column);
                const beforeEnd = t.line < end.line || (t.line === end.line && t.start < end.column);
                if (!afterStart || !beforeEnd) return;
                if (first < 0) first = i;
                last = i;
            });
            if (first < 0) return [];
            const a = placedToken(start.file, first);
            const b = placedToken(start.file, last);
            if (a === null || b === null || b.index < a.index) return null;
            const out: PageBox[] = [];
            // The marks before its first word and after its last that the range holds, as the source spells them.
            const text = sources.get(start.file) ?? '';
            if (a.token.line === start.line && start.column < a.token.start && a.word.lead !== undefined) {
                const lineStart = offsetOf(start.file, start.line, 0);
                const n = spelledMarks(a.word.lead.text, text, lineStart + a.token.start, lineStart + start.column, -1).marks;
                if (n > 0) out.push(...a.word.lead.boxes.slice(-n));
            }
            for (let i = a.index; i <= b.index; i++) {
                const w = words[i];
                if (w === undefined) continue;
                const from = i === a.index && a.token.line === start.line && sameSpelling(a.token, w) ? Math.max(0, start.column - a.token.start) : 0;
                const to = i === b.index && b.token.line === end.line && sameSpelling(b.token, w) ? Math.min(w.text.length, end.column - b.token.start) : w.text.length;
                if (from === 0 && to === w.text.length) out.push(...w.parts);
                else {
                    const box = charBox(w, from, to);
                    if (box !== null) out.push(box);
                }
            }
            if (b.token.line === end.line && end.column > b.token.end && b.word.trail !== undefined) {
                const lineStart = offsetOf(start.file, end.line, 0);
                out.push(...b.word.trail.boxes.slice(0, spelledMarks(b.word.trail.text, text, lineStart + b.token.end, lineStart + end.column, 1).marks));
            }
            return out;
        },

        hasWords(file, line) {
            return tokens(file).some(t => t.line === line);
        },

        pointToSource(page, x, y) {
            // The word under the point: the one whose box holds it, else the nearest on that text line within a space.
            let hit = -1;
            let gap = Infinity;
            words.forEach((w, i) => {
                for (const p of w.parts) {
                    if (p.page !== page || y < p.y || y > p.y + p.height) continue;
                    const d = x < p.x ? p.x - x : x > p.x + p.width ? x - p.x - p.width : 0;
                    if (d < gap) {
                        gap = d;
                        hit = i;
                    }
                }
            });
            const word = words[hit];
            if (word === undefined || gap > 3) return null;
            // The character under the point: the last glyph that starts at or before it, else by its share of the
            // word's width.
            const part = word.parts.length === 1 ? word.parts[0] : undefined;
            const k =
                part === undefined
                    ? null
                    : word.chars !== undefined
                      ? Math.max(
                            0,
                            word.chars.findLastIndex(c => c.x <= x),
                        )
                      : Math.floor(((x - part.x) / part.width) * word.text.length);
            return sourceOf(hit, word, k, page, x, y);
        },

        selection(first, last) {
            if (comparePlaces(first, last) > 0) return null;
            // The words the selection has any character of, in the text layer's order.
            const inside: number[] = [];
            words.forEach((w, i) => {
                if (w.at !== undefined && w.last !== undefined && comparePlaces(w.at, last) <= 0 && comparePlaces(w.last, first) >= 0) inside.push(i);
            });
            // The tokens of its words, from both ends inwards: enough to find the ends and check them against each
            // other, without asking for every word of a long selection.
            const look = inside.length <= 2 * NEIGHBOURS ? inside : [...inside.slice(0, NEIGHBOURS), ...inside.slice(-NEIGHBOURS)];
            const known = look.flatMap(i => {
                const t = tokenOfIndex(i);
                return t === null ? [] : [{ i, ...t }];
            });
            // The tokens must run in the document's order through one file: the longest such run of them stands, a
            // word paired against that order is left out.
            const chain = longestRun(known);
            if (chain.length === 0) {
                // No word of its own: the commands between the words on either side, if they are next to each other.
                const before = pairedFrom((inside[0] ?? firstAfter(first)) - 1, -1);
                const after = pairedFrom((inside.at(-1) ?? firstAfter(first) - 1) + 1, 1);
                if (before === null || after === null || before.file !== after.file || after.ti !== before.ti + 1) return null;
                const gap = commandsAfter(before.file, before.ti);
                return gap === null ? null : { file: before.file, start: positionOf(before.file, gap.from), end: positionOf(before.file, gap.to) };
            }
            const head = chain[0];
            const tail = chain.at(-1);
            const all = tokens(head?.file ?? '');
            const a = head === undefined ? undefined : all[head.ti];
            const b = tail === undefined ? undefined : all[tail.ti];
            const wa = head === undefined ? undefined : words[head.i];
            const wb = tail === undefined ? undefined : words[tail.i];
            if (head === undefined || tail === undefined || a === undefined || b === undefined || wa === undefined || wb === undefined) return null;
            const file = head.file;
            // Cut to the characters selected in its end words, where the source spells them as shown.
            const startAt = wa.at !== undefined && comparePlaces(first, wa.at) > 0 && sameSpelling(a, wa) && wa.parts.length === 1 ? first.offset - wa.at.offset : 0;
            const endAt =
                wb.at !== undefined && wb.last !== undefined && comparePlaces(last, wb.last) < 0 && sameSpelling(b, wb) && wb.parts.length === 1
                    ? last.offset - wb.at.offset + 1
                    : b.end - b.start;
            let start = { line: a.line, column: a.start + startAt };
            let end = { line: b.line, column: b.start + endAt };
            // An end on the marks beside its end word (punctuation, a bracket, a quote) takes them in, as far as the
            // source spells them right there.
            const text = sources.get(file) ?? '';
            const lineStart = offsetOf(file, a.line, 0);
            if (startAt === 0 && wa.lead !== undefined && wa.at !== undefined && sameRun(first, wa.at) && first.offset < wa.at.offset) {
                const marks = wa.lead.text.slice(Math.max(0, wa.lead.text.length - (wa.at.offset - first.offset)));
                start = { line: a.line, column: a.start - spelledMarks(marks, text, lineStart + a.start, lineStart, -1).length };
            }
            if (endAt === b.end - b.start && wb.trail !== undefined && wb.last !== undefined && sameRun(last, wb.last) && last.offset > wb.last.offset) {
                const marks = wb.trail.text.slice(0, last.offset - wb.last.offset);
                const from = offsetOf(file, b.line, b.end);
                const lineEnd = text.indexOf('\n', from);
                end = { line: b.line, column: b.end + spelledMarks(marks, text, from, lineEnd < 0 ? text.length : lineEnd, 1).length };
            }
            // An end in words no source word spells: the commands that made them, when they alone stand between the
            // word the selection's source ends on and the next one the document shows.
            const unspelt = (from: number, to: number): boolean => inside.some(i => i > from && i < to && tokenOfIndex(i) === null);
            if (unspelt(-1, head.i)) {
                const before = pairedFrom(head.i - 1, -1);
                const gap = before !== null && before.file === file && before.ti === head.ti - 1 ? commandsAfter(file, before.ti) : null;
                if (gap !== null && before !== null && before.i < (inside[0] ?? 0)) start = positionOf(file, gap.from);
            }
            if (unspelt(tail.i, Infinity)) {
                const after = pairedFrom(tail.i + 1, 1);
                const gap = after !== null && after.file === file && after.ti === tail.ti + 1 ? commandsAfter(file, tail.ti) : null;
                if (gap !== null && after !== null && after.i > (inside.at(-1) ?? Infinity)) end = positionOf(file, gap.to);
            }
            return { file, start, end };
        },

        charToSource(page, run, offset) {
            const hit = words.findIndex(w => w.at !== undefined && w.at.page === page && w.at.run === run && offset >= w.at.offset && offset < w.at.offset + w.text.length);
            const word = words[hit];
            const box = word?.parts[0];
            if (word === undefined || word.at === undefined || box === undefined) return null;
            return sourceOf(hit, word, word.parts.length === 1 ? offset - word.at.offset : null, box.page, box.x + box.width / 2, box.y + box.height / 2);
        },
    };
}

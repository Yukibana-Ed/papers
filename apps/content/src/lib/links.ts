/** The links a built PDF carries, as the preview shows and follows them: what each one points to, what kind of thing
 *  that is, and, for a citation, its entry in the paper's bibliography sources. Nothing here depends on the engine: a
 *  link is whatever the PDF has, so the preview offers exactly the links the exported PDF has. */

import type { Rect } from '#lib/rects.ts';

/** A link of a page: its box in PDF points from the page's top-left, and where it goes. */
export interface PageLink {
    /** Its first box: where its text starts. */
    readonly box: Rect;
    /** All its boxes, one per line for a link whose text breaks across lines; `box` is the first. */
    readonly parts: readonly Rect[];
    /** A web address (http, https or mailto), or null for a link inside the document. */
    readonly url: string | null;
    /** The destination inside the document: a name, or an explicit destination array; null with `url`. */
    readonly dest: string | readonly unknown[] | null;
}

/** A place in the document: a page (from 1) and a point on it in PDF points from the page's top-left (null where the
 *  destination leaves that coordinate open). `name` is the destination's name, when it had one. */
export interface Place {
    readonly page: number;
    readonly x: number | null;
    readonly y: number | null;
    readonly name: string | null;
}

/** What a destination is, as far as its name or the source at it tells. */
export type TargetKind = 'section' | 'figure' | 'equation' | 'citation' | 'footnote' | 'other';

/** The kind of a destination named `name`: hyperref's names say it (`section.2`, `figure.1`, `cite.knuth`); any
 *  other name (a Typst label) says nothing. */
export function kindOfName(name: string | null): TargetKind {
    if (name === null) return 'other';
    if (/^(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph|appendix)\*?\./.test(name)) return 'section';
    if (/^(?:figure|table|subfigure|subtable|lstlisting|algorithm)\./.test(name)) return 'figure';
    if (/^(?:equation|AMS)\./.test(name)) return 'equation';
    if (name.startsWith('cite.')) return 'citation';
    if (/^H?footnote\./.test(name)) return 'footnote';
    return 'other';
}

/** The citation key of a hyperref citation destination (`cite.knuth`, biblatex's `cite.0@knuth`), or null. */
export function citationKey(name: string | null): string | null {
    const m = name === null ? null : /^cite\.(?:\d+@)?(.+)$/.exec(name);
    return m?.[1] ?? null;
}

/** Whether `url` is a web address the preview may open: http, https or mailto. */
export function openable(url: string): boolean {
    try {
        const u = new URL(url);
        return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:';
    } catch {
        return false;
    }
}

/** The link of `links` under the point (`x`, `y`), in PDF points from the page's top-left; the smallest when they
 *  overlap; null when none. */
export function linkAt(links: readonly PageLink[], x: number, y: number): PageLink | null {
    let best: PageLink | null = null;
    let area = Infinity;
    for (const l of links)
        for (const b of l.parts) {
            if (x < b.x || x > b.x + b.width || y < b.y || y > b.y + b.height) continue;
            if (b.width * b.height < area) {
                best = l;
                area = b.width * b.height;
            }
        }
    return best;
}

/** `links` (in the page's order) with each link whose text breaks across lines as one: a link joins the one before
 *  it when both go to the same place and it starts on the next line, within two lines of it. */
export function joinLines(links: readonly PageLink[]): PageLink[] {
    const out: PageLink[] = [];
    const same = (a: PageLink, b: PageLink): boolean => a.url === b.url && JSON.stringify(a.dest) === JSON.stringify(b.dest);
    for (const l of links) {
        const prev = out.at(-1);
        const last = prev?.parts.at(-1);
        const first = l.parts[0];
        if (prev !== undefined && last !== undefined && first !== undefined && same(prev, l)) {
            const below = first.y >= last.y + last.height / 2 && first.y <= last.y + last.height * 2.5;
            if (below) {
                out[out.length - 1] = { ...prev, parts: [...prev.parts, ...l.parts] };
                continue;
            }
        }
        out.push(l);
    }
    return out;
}

/** Where an explicit destination (`[page, {name}, ...args]` as PDF.js gives it) points on its page, as PDF
 *  coordinates (origin bottom-left; null where it leaves a coordinate open). */
export function destPoint(dest: readonly unknown[]): { x: number | null; y: number | null } {
    const kind = dest[1];
    const name = typeof kind === 'object' && kind !== null && 'name' in kind && typeof kind.name === 'string' ? kind.name : '';
    const num = (i: number): number | null => {
        const v = dest[i];
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
    };
    switch (name) {
        case 'XYZ':
            return { x: num(2), y: num(3) };
        case 'FitH':
        case 'FitBH':
            return { x: null, y: num(2) };
        case 'FitV':
        case 'FitBV':
            return { x: num(2), y: null };
        case 'FitR':
            return { x: num(2), y: num(5) };
        default:
            return { x: null, y: null };
    }
}

// --- ink ---------------------------------------------------------------------------------------------------------------

/** For each row of a picture `width` × `height` (RGBA, `data`), between columns `x0` and `x1`, whether any pixel there
 *  is not paper (darker than 240 in any channel, or not opaque white). */
export function inkRows(data: Uint8ClampedArray, width: number, height: number, x0: number, x1: number): boolean[] {
    const rows: boolean[] = [];
    const a = Math.max(0, Math.floor(x0));
    const b = Math.min(width, Math.ceil(x1));
    for (let y = 0; y < height; y++) {
        let ink = false;
        for (let x = a; x < b && !ink; x++) {
            const i = (y * width + x) * 4;
            if ((data[i] ?? 255) < 240 || (data[i + 1] ?? 255) < 240 || (data[i + 2] ?? 255) < 240) ink = true;
        }
        rows.push(ink);
    }
    return rows;
}

/** For each column between rows `y0` and `y1`, whether it has ink (as `inkRows`). */
export function inkColumns(data: Uint8ClampedArray, width: number, height: number, y0: number, y1: number): boolean[] {
    const cols: boolean[] = [];
    const a = Math.max(0, Math.floor(y0));
    const b = Math.min(height, Math.ceil(y1));
    for (let x = 0; x < width; x++) {
        let ink = false;
        for (let y = a; y < b && !ink; y++) {
            const i = (y * width + x) * 4;
            if ((data[i] ?? 255) < 240 || (data[i + 1] ?? 255) < 240 || (data[i + 2] ?? 255) < 240) ink = true;
        }
        cols.push(ink);
    }
    return cols;
}

/** The run of `rows` around `from` that a gap of fewer than `gap` empty rows does not break: its first and last rows
 *  with ink, grown upward when `up` and downward when `down`, at most `limit` rows from `from` either way. Null when
 *  no row with ink is within `gap` of `from` in a direction it grows. */
export function inkRun(rows: readonly boolean[], from: number, gap: number, up: boolean, down: boolean, limit = Infinity): { first: number; last: number } | null {
    const start = Math.max(0, Math.min(rows.length - 1, Math.round(from)));
    let first = -1;
    let last = -1;
    if (down) {
        let blank = 0;
        for (let y = start; y < rows.length && y - start <= limit; y++) {
            if (rows[y]) {
                if (first < 0) first = y;
                last = y;
                blank = 0;
            } else if (++blank >= gap && (first >= 0 || y - start >= gap)) break;
        }
    }
    if (up) {
        let blank = 0;
        for (let y = start - 1; y >= 0 && start - y <= limit; y--) {
            if (rows[y]) {
                first = y;
                if (last < 0) last = y;
                blank = 0;
            } else if (++blank >= gap) break;
        }
    }
    return first < 0 ? null : { first, last };
}

/** The run of `cols` with ink that holds column `at` (or the nearest such run), joining runs apart by fewer than `gap`
 *  empty columns: the text column of a two-column page, not both. Null when no column has ink. */
export function inkSpan(cols: readonly boolean[], at: number, gap: number): { first: number; last: number } | null {
    const runs: { first: number; last: number }[] = [];
    for (let x = 0; x < cols.length; x++) {
        if (!cols[x]) continue;
        const prev = runs.at(-1);
        if (prev !== undefined && x - prev.last <= gap) prev.last = x;
        else runs.push({ first: x, last: x });
    }
    const away = (r: { first: number; last: number }): number => (at < r.first ? r.first - at : at > r.last ? at - r.last : 0);
    return runs.reduce<{ first: number; last: number } | null>((best, r) => (best === null || away(r) < away(best) ? r : best), null);
}

// --- bibliography ------------------------------------------------------------------------------------------------------

/** A bibliography entry, as the preview shows it. */
export interface Entry {
    readonly key: string;
    readonly authors: readonly string[];
    readonly title: string | null;
    /** The journal, book or conference it appeared in, or its publisher. */
    readonly venue: string | null;
    readonly year: string | null;
    readonly doi: string | null;
    readonly url: string | null;
    /** Where the entry is in the sources: the file, and its first line (from 1). */
    readonly file: string;
    readonly line: number;
}

/** TeX's accent commands, as Unicode's combining marks. */
const ACCENTS: Readonly<Record<string, string>> = {
    '`': '\u0300',
    "'": '\u0301',
    '^': '\u0302',
    '~': '\u0303',
    '=': '\u0304',
    u: '\u0306',
    '.': '\u0307',
    '"': '\u0308',
    r: '\u030a',
    H: '\u030b',
    v: '\u030c',
    d: '\u0323',
    c: '\u0327',
    k: '\u0328',
    b: '\u0331',
};
/** TeX's commands for letters of their own. */
const LETTERS: Readonly<Record<string, string>> = { ss: 'ß', o: 'ø', O: 'Ø', aa: 'å', AA: 'Å', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', l: 'ł', L: 'Ł', i: 'ı', j: 'ȷ' };

/** TeX markup in a field's value made plain: accents and special letters as Unicode (`\"a` is ä), braces and
 *  `\emph{x}`-style commands dropped, `~` and runs of space as one space. */
function plain(s: string): string {
    return s
        .replace(/\\(ss|aa|AA|ae|AE|oe|OE|o|O|l|L|i|j)(?![A-Za-z])\s*/g, (_, l: string) => LETTERS[l] ?? l)
        .replace(/\\([`'^"~=.uvHtcdbrk])\s*\{?\s*([A-Za-zıȷ])\}?/g, (_, a: string, l: string) => `${l}${ACCENTS[a] ?? ''}`.normalize('NFC'))
        .replace(/\\(?:emph|textit|textbf|textsc|textrm|mathrm|url|texttt)\s*\{/g, '{')
        .replace(/\\&/g, '&')
        .replace(/\\([A-Za-z]+)\s*/g, '$1')
        .replace(/[{}]/g, '')
        .replace(/~/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** The value of a BibTeX field that starts at `i` in `s` (a brace group, a quoted string, or a bare word), and the
 *  offset after it. */
function bibValue(s: string, i: number): { value: string; end: number } {
    const parts: string[] = [];
    let at = i;
    for (;;) {
        while (/\s/.test(s[at] ?? '')) at++;
        const c = s[at];
        if (c === '{' || c === '"') {
            const close = c === '{' ? '}' : '"';
            let depth = 0;
            let j = at + 1;
            for (; j < s.length; j++) {
                const d = s[j];
                if (d === '\\') {
                    j++;
                    continue;
                }
                if (d === '{') depth++;
                else if (d === '}' && depth > 0 && close !== '}') depth--;
                else if (d === close && depth === 0) break;
                else if (d === '}') depth--;
            }
            parts.push(s.slice(at + 1, j));
            at = j + 1;
        } else {
            const m = /^[^,}#\s]+/.exec(s.slice(at));
            parts.push(m?.[0] ?? '');
            at += m?.[0].length ?? 0;
        }
        while (/\s/.test(s[at] ?? '')) at++;
        if (s[at] !== '#') break;
        at++;
    }
    return { value: parts.join(''), end: at };
}

/** The entry `key` of the BibTeX text `text` (file `file`), or null when it has none. */
export function bibtexEntry(text: string, file: string, key: string): Entry | null {
    const head = new RegExp(`@\\s*(\\w+)\\s*[{(]\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*,`, 'g');
    const m = head.exec(text);
    if (m === null) return null;
    const fields = new Map<string, string>();
    let at = m.index + m[0].length;
    for (;;) {
        const f = /^\s*([A-Za-z][\w-]*)\s*=\s*/.exec(text.slice(at));
        if (f === null) break;
        const v = bibValue(text, at + f[0].length);
        fields.set((f[1] ?? '').toLowerCase(), v.value);
        at = v.end;
        if (text[at] !== ',') break;
        at++;
    }
    const get = (...names: string[]): string | null => {
        for (const n of names) {
            const v = fields.get(n);
            if (v !== undefined && v.trim() !== '') return plain(v);
        }
        return null;
    };
    const authors = (fields.get('author') ?? fields.get('editor') ?? '')
        .split(/\s+and\s+/)
        .map(a => plain(a))
        .filter(a => a !== '')
        .map(a => (a.includes(',') ? `${a.slice(a.indexOf(',') + 1).trim()} ${a.slice(0, a.indexOf(',')).trim()}` : a));
    const doi = get('doi');
    return {
        key,
        authors,
        title: get('title'),
        venue: get('journal', 'journaltitle', 'booktitle', 'publisher', 'school', 'institution', 'howpublished'),
        year: get('year') ?? get('date')?.slice(0, 4) ?? null,
        doi: doi === null ? null : doi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//, ''),
        url: get('url'),
        file,
        line: text.slice(0, m.index).split('\n').length,
    };
}

/** The entry `key` of the Hayagriva (Typst's YAML bibliography) text `text`, or null: the fields read are `title`,
 *  `author`, `date`, `doi` (also under `serial-number`), `url` and the `parent`'s title. */
export function hayagrivaEntry(text: string, file: string, key: string): Entry | null {
    const lines = text.split('\n');
    const start = lines.findIndex(l => l.replace(/\s+$/, '') === `${key}:` || l.replace(/\s+$/, '') === `"${key}":`);
    if (start < 0) return null;
    const body: string[] = [];
    for (const l of lines.slice(start + 1)) {
        if (l.trim() !== '' && !/^\s/.test(l)) break;
        body.push(l);
    }
    const scalar = (v: string): string => v.trim().replace(/^["']|["']$/g, '');
    const field = (name: string, within: readonly string[]): string | null => {
        for (const l of within) {
            const m = new RegExp(`^\\s*${name}:\\s*(.*)$`).exec(l);
            if (m !== null && (m[1] ?? '').trim() !== '') return scalar(m[1] ?? '');
        }
        return null;
    };
    const top = body.filter(l => /^\s{1,4}\S/.test(l) && !/^\s{5,}/.test(l));
    const parentAt = body.findIndex(l => /^\s*parent:\s*$/.test(l));
    const parent = parentAt < 0 ? [] : body.slice(parentAt + 1).filter(l => /^\s{4,}\S/.test(l));
    let authors: string[] = [];
    const a = body.findIndex(l => /^\s*author:/.test(l));
    if (a >= 0) {
        const inline = /^\s*author:\s*(.*)$/.exec(body[a] ?? '')?.[1]?.trim() ?? '';
        if (inline.startsWith('['))
            authors = inline
                .slice(1, -1)
                .split(/",\s*"|',\s*'|\]\s*,|,\s*(?=["'])/)
                .map(scalar);
        else if (inline !== '') authors = [scalar(inline)];
        else
            for (const l of body.slice(a + 1)) {
                const m = /^\s*-\s*(.*)$/.exec(l);
                if (m === null) break;
                authors.push(scalar(m[1] ?? ''));
            }
    }
    authors = authors.filter(x => x !== '').map(x => (x.includes(',') ? `${x.slice(x.indexOf(',') + 1).trim()} ${x.slice(0, x.indexOf(',')).trim()}` : x));
    return {
        key,
        authors,
        title: field('title', top),
        venue: field('title', parent) ?? field('publisher', top),
        year: field('date', top)?.slice(0, 4) ?? null,
        doi: field('doi', body),
        url: field('url', top) ?? field('value', body),
        file,
        line: start + 1,
    };
}

/** The entry `key` in the bibliography files among `sources` (path → text: `.bib`, `.yml`, `.yaml`), or null. */
export function findEntry(sources: ReadonlyMap<string, string>, key: string): Entry | null {
    for (const [path, text] of sources) {
        if (path.endsWith('.bib')) {
            const e = bibtexEntry(text, path, key);
            if (e !== null) return e;
        } else if (path.endsWith('.yml') || path.endsWith('.yaml')) {
            const e = hayagrivaEntry(text, path, key);
            if (e !== null) return e;
        }
    }
    return null;
}

/** The citation key cited at `column` (0-based) of `line` in Typst or LaTeX source: `@key`, `#cite(<key>)` or a key
 *  of `\cite{a,b}`. Null when no citation is there. */
export function keyAt(line: string, column: number): string | null {
    const res = [/@([\p{L}\p{N}_:.-]*[\p{L}\p{N}_])/gu, /cite\(\s*<([^>]+)>/g, /\\[A-Za-z]*cite[A-Za-z]*\*?\s*(?:\[[^\]]*\]\s*){0,2}\{([^}]*)\}/g];
    for (const re of res) {
        for (const m of line.matchAll(re)) {
            const start = m.index;
            const end = start + m[0].length;
            if (column < start - 1 || column > end) continue;
            const inner = m[1] ?? '';
            if (!inner.includes(',')) return inner.trim();
            // The key of the list the column is on.
            let at = start + m[0].indexOf(inner);
            for (const part of inner.split(',')) {
                if (column <= at + part.length) return part.trim();
                at += part.length + 1;
            }
            return inner.split(',').at(-1)?.trim() ?? null;
        }
    }
    return null;
}

/** The rows of a float a destination points to: the caption (the nearest block with a row of `captions`, within
 *  four reaches of row `at`; else the nearest block of graphics, else the nearest block, within `reach` rows) together with the blocks of graphics next to it (above it first, else below it), each no more than `reach`
 *  rows from the last, and text blocks no more than half of `reach` from the last that close rows of text lead on
 *  to a rule (a table's rows); other text, and another float's caption, stop it. `ink` and `text` say per row whether it has ink, and
 *  whether a text line covers it (graphics are ink no text covers: pictures, rules, drawings). Blocks are runs of ink
 *  rows that fewer than `gap` empty rows break. `named` marks the rows of the caption the reference names, wherever it
 *  is on the page: it is taken first. Null when no block is within `reach` of `at`. */
export function floatRun(
    ink: readonly boolean[],
    text: readonly boolean[],
    captions: readonly boolean[],
    at: number,
    gap: number,
    reach: number,
    named: readonly boolean[] = [],
): { first: number; last: number } | null {
    const blocks: { first: number; last: number; graphic: boolean; caption: boolean; named: boolean }[] = [];
    let blank = gap;
    for (let y = 0; y < ink.length; y++) {
        if (!ink[y]) {
            blank++;
            continue;
        }
        const prev = blocks.at(-1);
        if (prev !== undefined && blank < gap) prev.last = y;
        else blocks.push({ first: y, last: y, graphic: false, caption: false, named: false });
        const b = blocks.at(-1);
        if (b !== undefined && !text[y]) b.graphic = true;
        if (b !== undefined && captions[y]) b.caption = true;
        if (b !== undefined && named[y]) b.named = true;
        blank = 0;
    }
    const away = (b: { first: number; last: number }): number => (at < b.first ? b.first - at : at > b.last ? at - b.last : 0);
    // The nearest caption (a block with a line that starts "Figure 1", "Table 2", ...) a few reaches away at most, else
    // the nearest block.
    let c = -1;
    for (const [i, b] of blocks.entries()) if (b.named && (c < 0 || away(b) < away(blocks[c] ?? b))) c = i;
    if (c < 0) for (const [i, b] of blocks.entries()) if (b.caption && away(b) <= reach * 4 && (c < 0 || away(b) < away(blocks[c] ?? b))) c = i;
    // Else the nearest picture (Typst's destination sits above a figure, whose caption may be far below), else any block.
    if (c < 0) for (const [i, b] of blocks.entries()) if (b.graphic && away(b) <= reach && (c < 0 || away(b) < away(blocks[c] ?? b))) c = i;
    if (c < 0) for (const [i, b] of blocks.entries()) if (away(b) <= reach && (c < 0 || away(b) < away(blocks[c] ?? b))) c = i;
    const caption = blocks[c];
    if (caption === undefined) return null;
    // The graphics beside the caption, joined to it while each is within reach of the last, and the text close to them.
    const tight = Math.floor(reach / 2);
    // Whether the text block `i` is inside a table: close rows of text go on, the way of `step`, to a rule.
    const ruled = (i: number, step: -1 | 1): boolean => {
        for (let j = i; j >= 0 && j < blocks.length; j += step) {
            const b = blocks[j];
            const next = blocks[j + step];
            if (b === undefined || next === undefined) return false;
            if ((step < 0 ? b.first - next.last : next.first - b.last) > (next.graphic ? reach : tight)) return false;
            // Another float's caption is not this table's.
            if (next.caption) return false;
            if (next.graphic) return true;
        }
        return false;
    };
    const grow = (step: -1 | 1): { first: number; last: number; captioned: boolean } | null => {
        let first = caption.first;
        let last = caption.last;
        let found = false;
        let captioned = false;
        for (let i = c + step; i >= 0 && i < blocks.length; i += step) {
            const b = blocks[i];
            if (b === undefined) break;
            // A picture's parts may stand apart; a table's rows of text sit close between its rules.
            const apart = step < 0 ? first - b.last : b.first - last;
            if (apart > (b.graphic ? reach : tight)) break;
            // One caption to a float.
            if (b.caption && caption.caption) break;
            if (!b.graphic && !b.caption && !ruled(i, step)) break;
            first = Math.min(first, b.first);
            last = Math.max(last, b.last);
            found = true;
            // A caption ends the float on its side.
            if (b.caption) {
                captioned = true;
                break;
            }
        }
        return found ? { first, last, captioned } : null;
    };
    const grown = grow(-1) ?? grow(1) ?? { first: caption.first, last: caption.last, captioned: false };
    const run = { first: grown.first, last: grown.last };
    if (!caption.graphic || caption.caption || grown.captioned) return run;
    // The destination was nearer the picture than its caption: the caption is the text just below it, or above it.
    const after = blocks.findIndex(b => b.first > run.last);
    const next = after < 0 ? undefined : blocks[after];
    if (next !== undefined && !next.graphic && next.first - run.last <= reach) return { first: run.first, last: next.last };
    const before = blocks.findLastIndex(b => b.last < run.first);
    const prev = before < 0 ? undefined : blocks[before];
    if (prev !== undefined && !prev.graphic && run.first - prev.last <= reach) return { first: prev.first, last: run.last };
    return run;
}

/** For each row of a page `height` rows tall, whether one of the text boxes `boxes` (in rows and columns) covers it
 *  between columns `x0` and `x1`. */
export function textRows(boxes: readonly Rect[], height: number, x0: number, x1: number): boolean[] {
    const rows = Array<boolean>(height).fill(false);
    for (const b of boxes) {
        if (b.x > x1 || b.x + b.width < x0) continue;
        for (let y = Math.max(0, Math.floor(b.y)); y < Math.min(height, Math.ceil(b.y + b.height)); y++) rows[y] = true;
    }
    return rows;
}

const FLOAT_WORD = String.raw`Figure|Fig\.|Table|Tab\.|Listing|Algorithm|Abbildung|Abb\.|Tabelle|Figura|Tabla|Tableau`;

/** The float a reference's text or a caption names: its kind word ("fig", "tab", ...: the first three letters, null
 *  when the text has only the number, as hyperref links `Figure~\ref{x}`) and its number. `at` says where the label
 *  is: all of a reference's text (`end`), or the start of a caption. Null when the text names no number. */
export function floatLabel(text: string, at: 'end' | 'start'): { word: string | null; number: string } | null {
    const label = String.raw`(?:(${FLOAT_WORD})\s*)?([\dIVXLC]+(?:\.\d+)*|[A-Z]\.?\d+)`;
    const m = new RegExp(at === 'end' ? `^\\s*${label}\\s*$` : `^\\s*${label}`, 'u').exec(text);
    if (m === null || m[2] === undefined) return null;
    return { word: m[1] === undefined ? null : m[1].slice(0, 3).toLowerCase(), number: m[2] };
}

/** Whether `caption` is the caption of the float that a reference reading `ref` names (same number, and same kind
 *  when the reference says it). */
export function captionOf(ref: string, caption: string): boolean {
    const r = floatLabel(ref, 'end');
    const c = floatLabel(caption, 'start');
    return r !== null && c !== null && r.number === c.number && (r.word === null || r.word === c.word);
}

/** Whether a line of text starts a float's caption: "Figure 1:", "Fig. 2.", "Table IV:", "Listing 3 —", ... The mark
 *  after the number tells a caption from a line that starts with a reference ("Table 1 compares the runs"). */
export function isCaption(line: string): boolean {
    return /^\s*(?:Figure|Fig\.|Table|Tab\.|Listing|Algorithm|Abbildung|Abb\.|Tabelle|Figura|Tabla|Tableau)\s*(?:[\dIVXLC]+|[A-Z]\.?\d)(?:\.\d+)*\s*[:.|—–-]/u.test(line);
}

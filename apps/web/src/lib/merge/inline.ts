import { matches, regions } from '#lib/model/merge.ts';

/** Characters `start` to `end` (exclusive) of a text. */
export interface Span {
    readonly start: number;
    readonly end: number;
}

/** Above this many tokens on a side, a change is not compared inside its lines: the comparison is quadratic. */
const MAX_TOKENS = 4000;

/** `text` cut into the pieces an inline comparison matches: each word, each run of white space, and each other
 *  character alone. Joined, they give `text` back. */
export function tokens(text: string): string[] {
    return text.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? [];
}

/** Where `from` and `to` differ, by tokens: the spans of `from` that `to` does not keep (`removed`) and the spans of
 *  `to` that are new (`added`), each run of neighbouring tokens as one span. Null when either text is too long to
 *  compare (`MAX_TOKENS`). */
export function inlineDiff(from: string, to: string): { removed: Span[]; added: Span[] } | null {
    const a = tokens(from);
    const b = tokens(to);
    if (a.length > MAX_TOKENS || b.length > MAX_TOKENS) return null;
    const m = matches(a, b);
    const kept = new Uint8Array(b.length);
    for (const j of m) if (j >= 0) kept[j] = 1;
    return { removed: runs(a, i => (m[i] ?? -1) < 0), added: runs(b, j => kept[j] === 0) };
}

/** The spans of the tokens `ts` (joined) where `marked` holds; neighbours, and spans apart by white space alone, are
 *  joined (two changed words read as one change). */
function runs(ts: readonly string[], marked: (i: number) => boolean): Span[] {
    const out: Span[] = [];
    let at = 0;
    // Where the last span ends, as far as white space after it goes.
    let reach = -1;
    for (let i = 0; i < ts.length; i++) {
        const t = ts[i] ?? '';
        const last = out.at(-1);
        if (marked(i)) {
            if (last && reach === at) out[out.length - 1] = { start: last.start, end: at + t.length };
            else out.push({ start: at, end: at + t.length });
            reach = at + t.length;
        } else if (reach === at && /^\s+$/.test(t)) reach = at + t.length;
        at += t.length;
    }
    return out;
}

/** The merge of `a` and `b`, both edited from `base`, by tokens instead of lines: what the merge window's "Resolve
 *  simple conflicts" puts in place of a conflict. Each side's edits are taken where the other side left those tokens
 *  as the base has them, and an edit both made the same way is taken once. Null when both sides changed the same
 *  tokens differently, or one side's edit touches the other's (a real conflict), or a text is too long to compare.
 *  Promises: `a === base` gives `b`, `b === base` gives `a`, `a === b` gives `a`. */
export function mergeTokens(base: string, a: string, b: string): string | null {
    if (a === b || b === base) return a;
    if (a === base) return b;
    const o = tokens(base);
    const x = tokens(a);
    const y = tokens(b);
    if (o.length > MAX_TOKENS || x.length > MAX_TOKENS || y.length > MAX_TOKENS) return null;
    const out: string[] = [];
    let io = 0;
    for (const r of regions(o, x, y)) {
        if (r.kind === 'conflict') return null;
        out.push(...o.slice(io, r.base.start));
        out.push(...(r.kind === 'b' ? y.slice(r.b.start, r.b.end) : x.slice(r.a.start, r.a.end)));
        io = r.base.end;
    }
    out.push(...o.slice(io));
    return out.join('');
}

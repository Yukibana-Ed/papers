/** A three-way merge of text by lines, as `git merge-file` does it. */

export interface Merged {
    readonly text: string;
    /** How many places both sides changed differently: each is kept as both versions between git's conflict markers. */
    readonly conflicts: number;
}

/** For each line of `a`, the index of the line of `b` it is matched with in a longest common subsequence, or -1.
 *  Quadratic in the lines that differ once the common prefix and suffix are left out. */
export function matches(a: readonly string[], b: readonly string[]): Int32Array {
    const out = new Int32Array(a.length).fill(-1);
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) {
        out[start] = start;
        start++;
    }
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
        endA--;
        endB--;
        out[endA] = endB;
    }
    const n = endA - start;
    const m = endB - start;
    if (n === 0 || m === 0) return out;
    // The table of LCS lengths of the suffixes, then one walk through it.
    const table = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            table[i * (m + 1) + j] =
                a[start + i] === b[start + j] ? (table[(i + 1) * (m + 1) + j + 1] ?? 0) + 1 : Math.max(table[(i + 1) * (m + 1) + j] ?? 0, table[i * (m + 1) + j + 1] ?? 0);
        }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[start + i] === b[start + j]) {
            out[start + i] = start + j;
            i++;
            j++;
        } else if ((table[(i + 1) * (m + 1) + j] ?? 0) >= (table[i * (m + 1) + j + 1] ?? 0)) i++;
        else j++;
    }
    return out;
}

/** Lines `start` to `end` (exclusive) of a text split at `\n`. */
export interface LineRange {
    readonly start: number;
    readonly end: number;
}

/** A place where `a` or `b` (or both) differ from the base they were edited from: the lines of each of the three
 *  there. `kind` says who changed it: only `a`, only `b`, both the same way (`same`), or both differently
 *  (`conflict`). */
export interface Region {
    readonly base: LineRange;
    readonly a: LineRange;
    readonly b: LineRange;
    readonly kind: 'a' | 'b' | 'same' | 'conflict';
}

/** The places where `a` and `b`, both edited from `base` (each a text split at `\n`), differ from it, in order: what a
 *  three-way merge has to decide, as `git merge-file` sees it. Between two regions every line is the base's, kept by
 *  both. Where both sides only changed lines in place (as many lines as the base has there), each run of lines of the
 *  same kind is its own region: neighbouring lines edited by one side each are not a conflict (git would call them
 *  one). Promises: regions are disjoint and ordered in all three texts, and none is empty in all three. Quadratic in
 *  the lines that differ from `base`. */
export function regions(base: readonly string[], a: readonly string[], b: readonly string[]): Region[] {
    const toA = matches(base, a);
    const toB = matches(base, b);
    const out: Region[] = [];
    const same = (x: readonly string[], y: readonly string[]): boolean => x.length === y.length && x.every((line, k) => line === y[k]);
    let io = 0;
    let ia = 0;
    let ib = 0;
    while (io <= base.length) {
        // The next line of the base that both sides kept, or the end: everything before it is one region.
        let next = io;
        while (next < base.length && (toA[next] === -1 || toB[next] === -1)) next++;
        const endA = next < base.length ? (toA[next] ?? a.length) : a.length;
        const endB = next < base.length ? (toB[next] ?? b.length) : b.length;
        const o = base.slice(io, next);
        const x = a.slice(ia, endA);
        const y = b.slice(ib, endB);
        const region = (kind: Region['kind'], k: number, end: number): Region => ({
            base: { start: io + k, end: io + end },
            a: { start: ia + k, end: ia + end },
            b: { start: ib + k, end: ib + end },
            kind,
        });
        if (same(x, o) && same(y, o)) {
            // Nobody changed anything here.
        } else if (x.length === o.length && y.length === o.length) {
            let k = 0;
            const kindAt = (n: number): Region['kind'] | null => (x[n] === o[n] ? (y[n] === o[n] ? null : 'b') : y[n] === o[n] ? 'a' : x[n] === y[n] ? 'same' : 'conflict');
            while (k < o.length) {
                const kind = kindAt(k);
                let end = k + 1;
                while (end < o.length && kindAt(end) === kind) end++;
                if (kind !== null) out.push(region(kind, k, end));
                k = end;
            }
        } else
            out.push({
                base: { start: io, end: next },
                a: { start: ia, end: endA },
                b: { start: ib, end: endB },
                kind: same(x, y) ? 'same' : same(y, o) ? 'a' : same(x, o) ? 'b' : 'conflict',
            });
        if (next >= base.length) break;
        io = next + 1;
        ia = endA + 1;
        ib = endB + 1;
    }
    return out;
}

/** `ours` and `theirs`, both edited from `base`, as one text: a change only one side made is taken; a place both
 *  changed the same way is taken once; a place both changed differently is a conflict, kept as
 *  `<<<<<<< oursName`, ours, `=======`, theirs, `>>>>>>> theirsName`, as git writes it. Where both sides only
 *  changed lines in place, neighbouring lines changed by one side each are not a conflict (git would call them one).
 *
 *  Promises: `ours === base` gives `theirs`, `theirs === base` gives `ours`, and equal sides give that text, each
 *  with no conflicts. Lines are split at `\n`. Quadratic in the lines that differ from `base`. */
export function merge3(base: string, ours: string, theirs: string, oursName = 'ours', theirsName = 'theirs'): Merged {
    if (ours === theirs || theirs === base) return { text: ours, conflicts: 0 };
    if (ours === base) return { text: theirs, conflicts: 0 };
    const o = base.split('\n');
    const a = ours.split('\n');
    const b = theirs.split('\n');
    const out: string[] = [];
    let conflicts = 0;
    let at = 0;
    for (const r of regions(o, a, b)) {
        out.push(...o.slice(at, r.base.start));
        const x = a.slice(r.a.start, r.a.end);
        const y = b.slice(r.b.start, r.b.end);
        if (r.kind === 'conflict') {
            conflicts++;
            out.push(`<<<<<<< ${oursName}`, ...x, '=======', ...y, `>>>>>>> ${theirsName}`);
        } else out.push(...(r.kind === 'b' ? y : x));
        at = r.base.end;
    }
    out.push(...o.slice(at));
    return { text: out.join('\n'), conflicts };
}

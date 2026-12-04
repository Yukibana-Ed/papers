import { regions, type LineRange, type Region } from '#lib/model/merge.ts';
import { mergeTokens } from './inline.ts';

/** The two sides of the merge window: `incoming` (the branch's new head, shown on the left) and `mine` (the session,
 *  shown on the right). The result is between them. */
export type Side = 'incoming' | 'mine';

/** What became of one side of a change: `none` (that side did not change it), `pending` (not decided yet), `applied`
 *  (its lines are in the result) or `ignored` (left out on purpose). */
export type SideState = 'none' | 'pending' | 'applied' | 'ignored';

/** One change of a file in the merge, as the result has it now: where the change is in the incoming text, in mine and
 *  in the base, what each side's part became, and where it is in the result. */
export interface Change {
    readonly base: LineRange;
    readonly incoming: LineRange;
    readonly mine: LineRange;
    /** Both sides changed it, differently. */
    readonly conflict: boolean;
    /** Both sides changed it the same way: taking either takes both. */
    readonly same: boolean;
    /** Its lines in the result. */
    readonly result: LineRange;
    readonly sides: Readonly<Record<Side, SideState>>;
    /** Someone typed in its lines of the result: it counts as decided. */
    readonly edited: boolean;
}

/** A change of the result's lines: lines `start` to `end` (exclusive) become `lines`. */
export interface LineEdit {
    readonly start: number;
    readonly end: number;
    readonly lines: readonly string[];
}

/** Whether `c` is decided: neither side waits, or it was edited by hand. */
export function resolved(c: Change): boolean {
    return c.edited || (c.sides.incoming !== 'pending' && c.sides.mine !== 'pending');
}

/** The changes of a three-way merge of `incoming` and `mine`, both edited from `base` (texts split at `\n`), with the
 *  result as it starts: the base, every change pending. */
export function changesOf(base: readonly string[], incoming: readonly string[], mine: readonly string[]): Change[] {
    return regions(base, incoming, mine).map((r: Region) => ({
        base: r.base,
        incoming: r.a,
        mine: r.b,
        conflict: r.kind === 'conflict',
        same: r.kind === 'same',
        result: r.base,
        sides: { incoming: r.kind === 'b' ? 'none' : 'pending', mine: r.kind === 'a' ? 'none' : 'pending' },
        edited: false,
    }));
}

/** `changes` after the result's lines `start` to `end` (exclusive) became `count` lines: a change before the edit
 *  stays, one after it moves by the difference, and one the edit reaches into grows to cover it, and is marked
 *  `edited` when `byHand`. An empty change (a place between two lines) counts as before an edit that starts there. */
export function shifted(changes: readonly Change[], start: number, end: number, count: number, byHand: boolean): Change[] {
    const delta = count - (end - start);
    return changes.map(c => {
        const { start: rs, end: re } = c.result;
        const moved = (): Change => (delta === 0 ? c : { ...c, result: { start: rs + delta, end: re + delta } });
        if (rs === re) {
            if (rs <= start) return c;
            if (rs >= end) return moved();
            return { ...c, result: { start, end: start + count }, edited: c.edited || byHand };
        }
        if (re <= start) return c;
        if (rs >= end) return moved();
        return { ...c, result: { start: Math.min(rs, start), end: Math.max(re, end) + delta }, edited: c.edited || byHand };
    });
}

/** The edit that takes `side`'s part of change `i` into the result, and the changes after it; null when that side has
 *  nothing pending there. When the other side's part is in already (a conflict where both are wanted), this side's
 *  lines go after it; otherwise they replace the change's lines. Taking either side of a change both made the same
 *  way takes both. */
export function take(changes: readonly Change[], i: number, side: Side, text: Readonly<Record<Side, readonly string[]>>): { edit: LineEdit; changes: Change[] } | null {
    const c = changes[i];
    if (!c || c.sides[side] === 'none' || c.sides[side] === 'applied') return null;
    const other: Side = side === 'incoming' ? 'mine' : 'incoming';
    const range = c[side];
    const lines = text[side].slice(range.start, range.end);
    const append = c.sides[other] === 'applied' && !c.same;
    const edit: LineEdit = append ? { start: c.result.end, end: c.result.end, lines } : { start: c.result.start, end: c.result.end, lines };
    const next = shifted(changes, edit.start, edit.end, lines.length, false);
    const result = append ? { start: c.result.start, end: c.result.end + lines.length } : { start: c.result.start, end: c.result.start + lines.length };
    const sides: Record<Side, SideState> = { ...c.sides, [side]: 'applied' };
    if (c.same && sides[other] === 'pending') sides[other] = 'applied';
    next[i] = { ...c, result, sides };
    return { edit, changes: next };
}

/** The changes after `side`'s part of change `i` is left out: nothing in the result changes. */
export function ignore(changes: readonly Change[], i: number, side: Side): Change[] {
    return changes.map((c, k) => (k === i && c.sides[side] === 'pending' ? { ...c, sides: { ...c.sides, [side]: 'ignored' } } : c));
}

/** The edits (last first, so each one's lines are still where it says) that take every pending change only one side
 *  made, or both made the same way, and the changes after them; conflicts stay as they are. With `from`, only the
 *  changes of that side are taken. */
export function takeNonConflicting(changes: readonly Change[], text: Readonly<Record<Side, readonly string[]>>, from?: Side): { edits: LineEdit[]; changes: Change[] } {
    let now: Change[] = [...changes];
    const edits: LineEdit[] = [];
    for (let i = now.length - 1; i >= 0; i--) {
        const c = now[i];
        if (!c || c.conflict || c.edited || resolved(c)) continue;
        const side: Side = c.sides.incoming === 'pending' ? 'incoming' : 'mine';
        if (from !== undefined && side !== from && !c.same) continue;
        const t = take(now, i, side, text);
        if (!t) continue;
        edits.push(t.edit);
        now = t.changes;
    }
    return { edits, changes: now };
}

/** The lines that resolve conflict `c` when its two sides changed different parts of its lines (`mergeTokens`): both
 *  sides' edits together. Null when `c` is not a pending conflict, or its sides' edits meet. `text` is the three texts
 *  split at `\n`. */
export function simpleLines(c: Change, text: Readonly<Record<Side | 'base', readonly string[]>>): string[] | null {
    if (!c.conflict || c.edited || c.sides.incoming !== 'pending' || c.sides.mine !== 'pending') return null;
    // An empty part and a line with nothing on it read the same once joined: only parts with lines are merged.
    if (c.base.start === c.base.end || c.incoming.start === c.incoming.end || c.mine.start === c.mine.end) return null;
    const part = (lines: readonly string[], r: LineRange): string => lines.slice(r.start, r.end).join('\n');
    return mergeTokens(part(text.base, c.base), part(text.incoming, c.incoming), part(text.mine, c.mine))?.split('\n') ?? null;
}

/** The edits (last first) that resolve each pending conflict `simpleLines` resolves (only change `only`, when given):
 *  its lines become both sides' edits together, and both sides count as taken. Everything else stays as it is. */
export function resolveSimple(changes: readonly Change[], text: Readonly<Record<Side | 'base', readonly string[]>>, only?: number): { edits: LineEdit[]; changes: Change[] } {
    let now: Change[] = [...changes];
    const edits: LineEdit[] = [];
    for (let i = now.length - 1; i >= 0; i--) {
        const c = now[i];
        if (!c || (only !== undefined && i !== only)) continue;
        const lines = simpleLines(c, text);
        if (lines === null) continue;
        const edit: LineEdit = { start: c.result.start, end: c.result.end, lines };
        now = shifted(now, edit.start, edit.end, lines.length, false);
        now[i] = { ...c, result: { start: c.result.start, end: c.result.start + lines.length }, sides: { incoming: 'applied', mine: 'applied' } };
        edits.push(edit);
    }
    return { edits, changes: now };
}

/** The changes after the whole result was made `side`'s text: every change takes that side and leaves the other out. */
export function takeAll(changes: readonly Change[], side: Side): Change[] {
    const other: Side = side === 'incoming' ? 'mine' : 'incoming';
    return changes.map(c => {
        const sides: Record<Side, SideState> = { incoming: c.sides.incoming, mine: c.sides.mine };
        if (sides[side] !== 'none') sides[side] = 'applied';
        if (sides[other] !== 'none') sides[other] = c.same ? 'applied' : 'ignored';
        return { ...c, result: c[side], sides, edited: false };
    });
}

/** Line `line` of one text in another, given the ranges of each change in both (`from` and `to`, in order): lines
 *  between changes keep their distance to the change before, and lines inside a change are placed in proportion. */
export function mapLine(pairs: readonly { readonly from: LineRange; readonly to: LineRange }[], line: number): number {
    let offset = 0;
    for (const p of pairs) {
        if (line < p.from.start) break;
        if (line < p.from.end) {
            const f = (line - p.from.start) / (p.from.end - p.from.start);
            return p.to.start + f * (p.to.end - p.to.start);
        }
        offset = p.to.end - p.from.end;
    }
    return line + offset;
}

/** How change `c` looks on `side` (or in the result, `result`), as the merge editor colours it: a conflict, lines
 *  added where the base had none, lines that side removed, or lines it changed. */
export function kindOf(c: Change, side: Side | 'result'): 'conflict' | 'added' | 'deleted' | 'modified' {
    if (c.conflict) return 'conflict';
    if (c.base.start === c.base.end) return 'added';
    const r = side === 'result' ? (c.sides.incoming !== 'none' ? c.incoming : c.mine) : c[side];
    return r.start === r.end ? 'deleted' : 'modified';
}

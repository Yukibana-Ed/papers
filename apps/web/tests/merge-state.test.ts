import { describe, expect, it } from 'vitest';
import { changesOf, ignore, mapLine, resolveSimple, resolved, shifted, take, takeAll, takeNonConflicting, type Change, type LineEdit } from '#lib/merge/state.ts';

const L = (s: string): string[] => s.split('\n');

/** `lines` after `edits`, applied in the order given. */
function apply(lines: readonly string[], edits: readonly LineEdit[]): string[] {
    let out = [...lines];
    for (const e of edits) out = [...out.slice(0, e.start), ...e.lines, ...out.slice(e.end)];
    return out;
}

const base = L('a\nb\nc\nd\ne\n');
const incoming = L('a\nB\nc\nd\ne\nf\n');
const mine = L('a\nb\nc\nD\ne\n');

describe('changesOf', () => {
    it('finds each side’s changes, with the result starting as the base', () => {
        const cs = changesOf(base, incoming, mine);
        expect(cs.map(c => [c.base, c.sides, c.conflict])).toEqual([
            [{ start: 1, end: 2 }, { incoming: 'pending', mine: 'none' }, false],
            [{ start: 3, end: 4 }, { incoming: 'none', mine: 'pending' }, false],
            [{ start: 5, end: 5 }, { incoming: 'pending', mine: 'none' }, false],
        ]);
        expect(cs.every(c => c.result.start === c.base.start && c.result.end === c.base.end)).toBe(true);
        expect(cs.some(resolved)).toBe(false);
    });

    it('marks a place both changed differently as a conflict, and the same way as one change', () => {
        const [c] = changesOf(L('x\ny'), L('x\nY1'), L('x\nY2'));
        expect(c?.conflict).toBe(true);
        const [s] = changesOf(L('x\ny'), L('x\nY'), L('x\nY'));
        expect(s?.same).toBe(true);
    });
});

describe('take', () => {
    const text = { incoming, mine };

    it('puts a side’s lines in place of the change and moves the changes after it', () => {
        let cs = changesOf(base, incoming, mine);
        let result = [...base];
        const t = take(cs, 2, 'incoming', text);
        if (!t) throw new Error('nothing taken');
        result = apply(result, [t.edit]);
        cs = t.changes;
        expect(result.join('\n')).toBe('a\nb\nc\nd\ne\nf\n');
        expect(resolved(cs[2] as Change)).toBe(true);
        const t2 = take(cs, 0, 'incoming', text);
        if (!t2) throw new Error('nothing taken');
        expect(apply(result, [t2.edit]).join('\n')).toBe('a\nB\nc\nd\ne\nf\n');
        expect(take(t2.changes, 0, 'incoming', text)).toBeNull();
    });

    it('keeps both sides of a conflict when both are taken, the second after the first', () => {
        const b = L('x\ny\nz');
        const inc = L('x\nY1\nz');
        const my = L('x\nY2\nz');
        let cs = changesOf(b, inc, my);
        let result = [...b];
        for (const side of ['mine', 'incoming'] as const) {
            const t = take(cs, 0, side, { incoming: inc, mine: my });
            if (!t) throw new Error('nothing taken');
            result = apply(result, [t.edit]);
            cs = t.changes;
        }
        expect(result).toEqual(['x', 'Y2', 'Y1', 'z']);
        expect(cs[0]?.result).toEqual({ start: 1, end: 3 });
        expect(resolved(cs[0] as Change)).toBe(true);
    });

    it('takes both sides of a change both made the same way', () => {
        const cs = changesOf(L('x\ny'), L('x\nY'), L('x\nY'));
        const t = take(cs, 0, 'mine', { incoming: L('x\nY'), mine: L('x\nY') });
        expect(t?.changes[0]?.sides).toEqual({ incoming: 'applied', mine: 'applied' });
    });
});

describe('ignore, takeNonConflicting, takeAll', () => {
    it('leaves a side out without touching the result', () => {
        const cs = ignore(changesOf(base, incoming, mine), 0, 'incoming');
        expect(cs[0]?.sides.incoming).toBe('ignored');
        expect(resolved(cs[0] as Change)).toBe(true);
    });

    it('takes every change only one side made, in one go', () => {
        const b = L('1\n2\n3\n4\n5');
        const inc = L('1\nTWO\n3\n4\nFIVE');
        const my = L('one\n2\n3\n4\nfive');
        const cs = changesOf(b, inc, my);
        const r = takeNonConflicting(cs, { incoming: inc, mine: my });
        expect(apply(b, r.edits)).toEqual(['one', 'TWO', '3', '4', '5']);
        expect(r.changes.filter(c => !resolved(c))).toHaveLength(1);
    });

    it('takes only one side’s changes when asked for that side', () => {
        const b = L('1\n2\n3');
        const inc = L('ONE\n2\n3');
        const my = L('1\n2\nthree');
        const r = takeNonConflicting(changesOf(b, inc, my), { incoming: inc, mine: my }, 'mine');
        expect(apply(b, r.edits)).toEqual(['1', '2', 'three']);
        expect(r.changes.map(resolved)).toEqual([false, true]);
    });

    it('resolves a conflict whose sides changed different words, and leaves a real one', () => {
        const b = L('x = 1 + y;\nkeep\nz = 1;');
        const inc = L('x = 2 + y;\nkeep\nz = 2;');
        const my = L('x = 1 + w;\nkeep\nz = 3;');
        const cs = changesOf(b, inc, my);
        const r = resolveSimple(cs, { base: b, incoming: inc, mine: my });
        expect(apply(b, r.edits)).toEqual(['x = 2 + w;', 'keep', 'z = 1;']);
        expect(r.changes.map(resolved)).toEqual([true, false]);
    });

    it('makes every change take one side when the whole file does', () => {
        const cs = takeAll(changesOf(base, incoming, mine), 'mine');
        expect(cs.every(resolved)).toBe(true);
        expect(cs.map(c => c.result)).toEqual(cs.map(c => c.mine));
    });
});

describe('shifted', () => {
    it('moves changes after an edit, keeps those before, and marks a change typed into', () => {
        const cs = changesOf(base, incoming, mine);
        const after = shifted(cs, 0, 1, 3, true);
        expect(after.map(c => c.result.start)).toEqual([3, 5, 7]);
        const typed = shifted(cs, 3, 4, 1, true);
        expect(typed[1]?.edited).toBe(true);
        expect(typed[0]?.edited).toBe(false);
        expect(resolved(typed[1] as Change)).toBe(true);
    });

    it('leaves an empty change where it is when lines go in before the next line', () => {
        const cs = changesOf(base, incoming, mine);
        expect(shifted(cs, 5, 5, 2, true)[2]?.result).toEqual({ start: 5, end: 5 });
        expect(shifted(cs, 4, 5, 1, true)[2]?.result).toEqual({ start: 5, end: 5 });
    });
});

describe('mapLine', () => {
    const pairs = [
        { from: { start: 2, end: 4 }, to: { start: 2, end: 2 } },
        { from: { start: 6, end: 6 }, to: { start: 4, end: 7 } },
    ];
    it('keeps the distance to the change before, and places lines inside a change in proportion', () => {
        expect(mapLine(pairs, 1)).toBe(1);
        expect(mapLine(pairs, 3)).toBe(2);
        expect(mapLine(pairs, 5)).toBe(3);
        expect(mapLine(pairs, 8)).toBe(9);
    });
});

describe('MergeFile', () => {
    it('is decided only once every change is, and takes a whole side without an editor', async () => {
        const { MergeFile } = await import('#lib/merge/model.svelte.ts');
        const f = new MergeFile({ path: 'a.tex', from: null, binary: false, base: 'a\nb\n', incoming: 'a\nB\n', mine: 'A\nb\n' });
        expect(f.done).toBe(false);
        expect(f.resolvedText()).toBe('a\nb\n');
        f.takeWhole('incoming');
        expect(f.done).toBe(true);
        expect(f.resolvedText()).toBe('a\nB\n');
        const gone = new MergeFile({ path: 'g.tex', from: null, binary: false, base: 'x', incoming: null, mine: 'x' });
        gone.takeWhole('incoming');
        expect(gone.resolvedText()).toBeNull();
        // The deletion taken change by change: the file goes too.
        const byChange = new MergeFile({ path: 'h.tex', from: null, binary: false, base: 'x', incoming: null, mine: 'x' });
        byChange.changes = take(byChange.changes, 0, 'incoming', byChange.lines)?.changes ?? [];
        byChange.result = '';
        expect(byChange.resolvedText()).toBeNull();
        // A file added on GitHub whose lines are left out: it stays out.
        const left = new MergeFile({ path: 'n.tex', from: null, binary: false, base: null, incoming: 'n\n', mine: null });
        left.changes = ignore(left.changes, 0, 'incoming');
        expect(left.done).toBe(true);
        expect(left.resolvedText()).toBeNull();
    });
});

describe('MergeFile taken whole', () => {
    it('takes a file that is not text, and a rename without line changes, only whole', async () => {
        const { MergeFile } = await import('#lib/merge/model.svelte.ts');
        const binary = new MergeFile({ path: 'p.png', from: null, binary: true, base: 'p1', incoming: 'p2', mine: 'p1' });
        const renamed = new MergeFile({ path: 'b/a.tex', from: 'a.tex', binary: false, base: 'a\n', incoming: 'a\n', mine: 'a\n' });
        for (const f of [binary, renamed]) {
            expect(f.entire).toBe(true);
            expect(f.done).toBe(false);
        }
        expect(renamed.kind('incoming')).toBe('moved');
        binary.takeWhole('incoming');
        expect(binary.resolve()).toEqual({ texts: [], blobs: [{ path: 'p.png', sha: 'p2' }] });
        renamed.takeWhole('incoming');
        expect(renamed.resolve()).toEqual({ texts: [{ path: 'b/a.tex', from: 'a.tex', text: 'a\n' }], blobs: [] });
        renamed.takeWhole('mine');
        expect(renamed.resolve()).toEqual({
            texts: [
                { path: 'a.tex', from: null, text: 'a\n' },
                { path: 'b/a.tex', from: null, text: null },
            ],
            blobs: [],
        });
    });

    it('merges a text file one side lacks by lines, the missing side read as empty, or takes it whole', async () => {
        const { MergeFile } = await import('#lib/merge/model.svelte.ts');
        const added = new MergeFile({ path: 'n.tex', from: null, binary: false, base: null, incoming: 'n\nm\n', mine: null });
        expect(added.entire).toBe(false);
        expect(added.kind('incoming')).toBe('added');
        added.takeWhole('mine');
        expect(added.resolve()).toEqual({ texts: [{ path: 'n.tex', from: null, text: null }], blobs: [] });
        // Line by line: the new file's text, edited before it is taken.
        const edited = new MergeFile({ path: 'n.tex', from: null, binary: false, base: null, incoming: 'n\nm\n', mine: null });
        edited.changes = take(edited.changes, 0, 'incoming', edited.lines)?.changes ?? [];
        edited.result = 'n\n';
        expect(edited.done).toBe(true);
        expect(edited.resolve().texts).toEqual([{ path: 'n.tex', from: null, text: 'n\n' }]);
        // Deleted on GitHub, changed in the session: a conflict to settle by lines, or the deletion taken whole.
        const gone = new MergeFile({ path: 'g.tex', from: null, binary: false, base: 'x\n', incoming: null, mine: 'x\ny\n' });
        expect(gone.entire).toBe(false);
        expect(gone.conflicts + gone.left).toBeGreaterThan(0);
        gone.takeWhole('incoming');
        expect(gone.resolvedText()).toBeNull();
    });

    it('merges a renamed file with changed lines by lines, and moves the result', async () => {
        const { MergeFile } = await import('#lib/merge/model.svelte.ts');
        const f = new MergeFile({ path: 'b/a.tex', from: 'a.tex', binary: false, base: 'a\nb\n', incoming: 'a\nB\n', mine: 'A\nb\n' });
        expect(f.entire).toBe(false);
        expect(f.done).toBe(false);
        f.changes = takeAll(f.changes, 'mine');
        f.result = 'A\nb\n';
        expect(f.done).toBe(true);
        expect(f.resolve().texts).toEqual([{ path: 'b/a.tex', from: 'a.tex', text: 'A\nb\n' }]);
    });
});

describe('resolveSimple of one change', () => {
    it('resolves only the change asked for', () => {
        const b = L('x = 1 + y;\nkeep\na b');
        const inc = L('x = 2 + y;\nkeep\nA b');
        const my = L('x = 1 + w;\nkeep\na B');
        const cs = changesOf(b, inc, my);
        const r = resolveSimple(cs, { base: b, incoming: inc, mine: my }, 1);
        expect(apply(b, r.edits)).toEqual(['x = 1 + y;', 'keep', 'A B']);
        expect(r.changes.map(resolved)).toEqual([false, true]);
    });
});

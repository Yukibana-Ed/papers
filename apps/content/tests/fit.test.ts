import { array, assert, double, integer, property, record, tuple } from 'fast-check';
import { describe, expect, it } from 'vitest';
import { runStretches, type Stretch } from '#lib/frame/fit.ts';

/** A run of text and words in it with their glyphs' edges, as the text layer lays one out: in order and apart, each
 *  of at least one character, drawn from anywhere on the page (a word may be drawn left of the one before it). */
const runs = integer({ min: 1, max: 80 }).chain(length =>
    tuple(
        array(
            record({
                a: integer({ min: 0, max: length - 1 }),
                b: integer({ min: 0, max: length - 1 }),
                left: double({ min: 0, max: 600, noNaN: true }),
                width: double({ min: 0, max: 60, noNaN: true }),
            }),
            {
                maxLength: 12,
            },
        ),
        double({ min: 0, max: 600, noNaN: true }),
        double({ min: 0, max: 600, noNaN: true }),
    ).map(([raw, left, width]) => {
        const words: Stretch[] = [];
        let at = 0;
        for (const r of [...raw].sort((p, q) => Math.min(p.a, p.b) - Math.min(q.a, q.b))) {
            const from = Math.max(Math.min(r.a, r.b), at);
            const to = Math.max(r.a, r.b) + 1;
            if (from >= to || to > length) continue;
            words.push({ from, to, left: r.left, right: r.left + r.width });
            at = to;
        }
        return { length, words, left, right: left + width };
    }),
);

describe('runStretches', () => {
    it("covers the run's text in order, each stretch drawn after the one before, and each word on its glyphs when it is right of the one before", () => {
        assert(
            property(runs, ({ length, words, left, right }) => {
                const out = runStretches(length, words, left, right);
                expect(out[0]?.from).toBe(0);
                expect(out[0]?.left).toBeGreaterThanOrEqual(left);
                expect(out.at(-1)?.to).toBe(length);
                for (const [i, s] of out.entries()) {
                    expect(s.to).toBeGreaterThan(s.from);
                    expect(s.right).toBeGreaterThanOrEqual(s.left);
                    const before = out[i - 1];
                    if (before !== undefined) {
                        expect(s.from).toBe(before.to);
                        expect(s.left).toBeGreaterThanOrEqual(before.right);
                    }
                }
                let end = left;
                for (const w of words) {
                    const own = out.find(s => s.from === w.from && s.to === w.to);
                    expect(own).toBeDefined();
                    if (w.left >= end) expect(own).toEqual(w);
                    end = Math.max(end, w.right, w.left);
                }
            }),
            { numRuns: 500 },
        );
    });

    it('lays out "800 by 600 CSS pixels" with the spaces between the words', () => {
        const words: Stretch[] = [
            { from: 0, to: 3, left: 55.4, right: 70.6 },
            { from: 4, to: 6, left: 73.3, right: 82.6 },
            { from: 7, to: 10, left: 85.3, right: 100.6 },
        ];
        expect(runStretches(10, words, 55.4, 100.6)).toEqual([
            { from: 0, to: 3, left: 55.4, right: 70.6 },
            { from: 3, to: 4, left: 70.6, right: 73.3 },
            { from: 4, to: 6, left: 73.3, right: 82.6 },
            { from: 6, to: 7, left: 82.6, right: 85.3 },
            { from: 7, to: 10, left: 85.3, right: 100.6 },
        ]);
    });
});

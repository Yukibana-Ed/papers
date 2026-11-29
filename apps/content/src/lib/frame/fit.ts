/** A stretch of a text run's text, characters [`from`, `to`), and the stretch of the page it is drawn in, from `left`
 *  to `right` (PDF points from the page's left edge). */
export interface Stretch {
    readonly from: number;
    readonly to: number;
    readonly left: number;
    readonly right: number;
}

/** The stretches that lay out a text run of `length` characters drawn from `left` to `right` so that its characters
 *  sit on their glyphs: each of `words` where its glyphs are, and the text before, between and after them (spaces,
 *  punctuation, words whose glyphs are not known) in the room between.
 *  Preconditions: `words` are in order, do not overlap and are within [0, `length`); each has `left` ≤ `right`.
 *  Promises: the stretches cover [0, `length`) in order with no gap and none empty, and their page stretches follow one
 *  another, each from where the one before ends or (a word just after another) right of it; a word drawn left of the
 *  end of the one before starts there. */
export function runStretches(length: number, words: readonly Stretch[], left: number, right: number): Stretch[] {
    const out: Stretch[] = [];
    let at = 0;
    let x = left;
    for (const w of words) {
        const l = Math.max(w.left, x);
        if (w.from > at) out.push({ from: at, to: w.from, left: x, right: l });
        x = Math.max(w.right, l);
        out.push({ from: w.from, to: w.to, left: l, right: x });
        at = w.to;
    }
    if (at < length) out.push({ from: at, to: length, left: x, right: Math.max(right, x) });
    return out;
}

/** The class of the inline blocks that `fitRuns` lays a run's text out in. */
export const PIECE = 'pv-piece';

/** Lays out each text run of a PDF.js text layer in its stretches (`runStretches`), so that the selectable text is
 *  where the page draws it: a run's text goes into one inline block (`span.pv-piece`) per stretch, scaled to the
 *  stretch's width and moved to its left edge. PDF.js scales a run as a whole to the run's width, in a font of its
 *  own choosing whose letters are not as wide as the page's: along a line, its characters drift from their glyphs by
 *  as much as a character, and so would what a selection holds from what it covers.
 *  Preconditions: each `span` is a text layer span that is not rotated, with its text alone in it, as PDF.js made it;
 *  `pageLeft` is the page's left edge in the viewport and `perPoint` the CSS pixels a PDF point is shown as there.
 *  Promises: each span's text stays the same, in the same order; its blocks are its only children. */
export function fitRuns(runs: readonly { span: HTMLElement; stretches: readonly Stretch[] }[], pageLeft: number, perPoint: number): void {
    // Written all, read all, written all: one layout for the page, not one per run.
    const laid = runs.map(({ span, stretches }) => {
        const text = span.textContent;
        span.style.setProperty('--scale-x', '1');
        const pieces = stretches.map(s => {
            const piece = document.createElement('span');
            piece.className = PIECE;
            piece.textContent = text.slice(s.from, s.to);
            return piece;
        });
        span.replaceChildren(...pieces);
        return { span, stretches, pieces };
    });
    const natural = laid.map(({ pieces }) => pieces.map(p => p.getBoundingClientRect().width / perPoint));
    for (const [k, { span, stretches, pieces }] of laid.entries()) {
        // An em of the run is its font's height in points, whatever the zoom.
        const em = Number.parseFloat(span.style.getPropertyValue('--font-height')) || 1;
        const start = (span.getBoundingClientRect().left - pageLeft) / perPoint;
        let x = start;
        for (const [i, s] of stretches.entries()) {
            const piece = pieces[i];
            const width = natural[k]?.[i] ?? 0;
            if (piece === undefined) continue;
            const room = s.right - s.left;
            piece.style.marginLeft = `${(s.left - x) / em}em`;
            // Its box keeps its own width in the line; the margin after it makes the line go on where it ends.
            piece.style.marginRight = `${(room - width) / em}em`;
            piece.style.transform = `scaleX(${width > 0 ? room / width : 1})`;
            x = s.right;
        }
    }
}

/** The offset in the text of the text run `span` of the place at `offset` in `node` (a node in `span`). */
export function offsetInRun(span: Element, node: Node, offset: number): number {
    const r = document.createRange();
    r.setStart(span, 0);
    r.setEnd(node, offset);
    return r.toString().length;
}

/** The text node and offset in it of the place before character `offset` of the text run `span` (after the last
 *  character for its length); of two nodes that meet there, the earlier's end when `end`, else the later's start.
 *  Null when `span` has no text. Precondition: 0 ≤ `offset` ≤ the length of `span`'s text. */
export function placeInRun(span: Element, offset: number, end = false): { node: Text; offset: number } | null {
    const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
    let last: Text | null = null;
    let seen = 0;
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        if (!(n instanceof Text)) continue;
        last = n;
        if (offset < seen + n.length || (end && offset === seen + n.length)) return { node: n, offset: offset - seen };
        seen += n.length;
    }
    return last === null ? null : { node: last, offset: last.length };
}

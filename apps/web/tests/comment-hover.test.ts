import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommentHover, HOVER_DELAY } from '#lib/comments/hover.svelte.ts';

const at = { left: 10, top: 20, right: 80, bottom: 36 };

describe('the comment hover card', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('opens after the pointer rests on a mark, and not when it passes over', () => {
        const h = new CommentHover();
        h.over(['t1'], at, 'editor');
        vi.advanceTimersByTime(HOVER_DELAY - 1);
        expect(h.open).toBe(false);
        h.leave();
        vi.advanceTimersByTime(HOVER_DELAY * 2);
        expect(h.open).toBe(false);
        h.over(['t1'], at, 'editor');
        vi.advanceTimersByTime(HOVER_DELAY);
        expect(h.ids).toEqual(['t1']);
    });

    it('stays while the pointer reaches the card, and closes after it leaves both', () => {
        const h = new CommentHover();
        h.show(['t1'], at);
        h.leave();
        h.pointerInside(true);
        vi.advanceTimersByTime(HOVER_DELAY * 2);
        expect(h.open).toBe(true);
        h.pointerInside(false);
        vi.advanceTimersByTime(HOVER_DELAY);
        expect(h.open).toBe(false);
    });

    it('stays pinned until hidden', () => {
        const h = new CommentHover();
        h.show(['t1'], at);
        h.pinned = true;
        h.leave();
        h.over(['t2'], at, 'preview');
        vi.advanceTimersByTime(HOVER_DELAY * 3);
        expect(h.ids).toEqual(['t1']);
        h.hide();
        expect(h.open).toBe(false);
        expect(h.pinned).toBe(false);
    });
});

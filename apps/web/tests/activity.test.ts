import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HIDDEN_AWAY_MS, IDLE_MS, watchActivity } from '#lib/room/activity.ts';

/** A page: a window whose document can be hidden and shown, and focus put in a frame. */
function page(): { win: Window; hide(): void; show(): void; focusFrame(): void; log: string[] } {
    const win = new EventTarget();
    const doc = new EventTarget();
    let hidden = false;
    let frame = false;
    Object.defineProperties(doc, {
        visibilityState: { get: () => (hidden ? 'hidden' : 'visible') },
        activeElement: { get: () => ({ tagName: frame ? 'IFRAME' : 'BODY' }) },
        hasFocus: { value: () => true },
    });
    Object.assign(win, { document: doc });
    return {
        win: win as unknown as Window,
        hide: () => {
            hidden = true;
            doc.dispatchEvent(new Event('visibilitychange'));
        },
        show: () => {
            hidden = false;
            doc.dispatchEvent(new Event('visibilitychange'));
        },
        focusFrame: () => (frame = true),
        log: [],
    };
}

function watch(p: ReturnType<typeof page>): () => void {
    return watchActivity(p.win, { idle: i => p.log.push(i ? 'idle' : 'active'), away: a => p.log.push(a ? 'away' : 'back') });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('watchActivity', () => {
    it('goes idle after IDLE_MS without input, and active again at the next', () => {
        const p = page();
        const stop = watch(p);
        vi.advanceTimersByTime(IDLE_MS - 1000);
        p.win.dispatchEvent(new Event('keydown'));
        vi.advanceTimersByTime(IDLE_MS - 1);
        expect(p.log).toEqual([]);
        vi.advanceTimersByTime(1);
        expect(p.log).toEqual(['idle']);
        p.win.dispatchEvent(new Event('pointermove'));
        p.win.dispatchEvent(new Event('pointermove'));
        expect(p.log).toEqual(['idle', 'active']);
        stop();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('stays active while focus is in the preview, whose input it cannot see', () => {
        const p = page();
        const stop = watch(p);
        p.focusFrame();
        vi.advanceTimersByTime(5 * IDLE_MS);
        expect(p.log).toEqual([]);
        stop();
    });

    it('is idle at once when hidden, away after HIDDEN_AWAY_MS hidden, and back and active when shown', () => {
        const p = page();
        const stop = watch(p);
        p.hide();
        expect(p.log).toEqual(['idle']);
        vi.advanceTimersByTime(HIDDEN_AWAY_MS);
        expect(p.log).toEqual(['idle', 'away']);
        p.show();
        expect(p.log).toEqual(['idle', 'away', 'back', 'active']);
        // Shown again before the time: never away.
        p.hide();
        vi.advanceTimersByTime(HIDDEN_AWAY_MS - 1);
        p.show();
        vi.advanceTimersByTime(1000);
        expect(p.log.slice(4)).toEqual(['idle', 'active']);
        stop();
    });

    it('is away when the page is left, and back when it is restored from the back-forward cache', () => {
        const p = page();
        const stop = watch(p);
        p.win.dispatchEvent(new Event('pagehide'));
        expect(p.log).toEqual(['away']);
        p.win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
        expect(p.log).toEqual(['away', 'back']);
        stop();
    });
});

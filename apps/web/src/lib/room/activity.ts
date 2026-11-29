/** How long without input before someone shows as idle. */
export const IDLE_MS = 2 * 60 * 1000;
/** How long a page may stay hidden before it leaves the room, until it is shown again: sooner than browsers start
 *  holding a hidden page's timers back for a minute at a time, which would starve the heartbeat. */
export const HIDDEN_AWAY_MS = 4 * 60 * 1000;

export interface ActivityEvents {
    /** Whether the person is idle: the page is hidden, or nothing was typed, clicked or scrolled for IDLE_MS while
     *  focus was outside the preview's frame (whose input this page cannot see). */
    idle(idle: boolean): void;
    /** Whether the page should be out of the room: it is being left (`pagehide`), or has been hidden for
     *  HIDDEN_AWAY_MS. */
    away(away: boolean): void;
}

const INPUT = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

/** Watches `win`'s page for the person's activity and reports each change of `idle` and `away` once, starting from
 *  active and present (nothing is reported for that). Returns the function that stops watching; after it, nothing is
 *  reported. */
export function watchActivity(win: Window, on: ActivityEvents): () => void {
    const doc = win.document;
    let idle = false;
    let away = false;
    let lastInput = Date.now();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;

    const setIdle = (next: boolean): void => {
        if (next !== idle) on.idle((idle = next));
    };
    const setAway = (next: boolean): void => {
        if (next !== away) on.away((away = next));
    };
    /** Whether focus is in a frame (the preview), where input does not reach this page. */
    const inFrame = (): boolean => doc.activeElement?.tagName === 'IFRAME' && doc.hasFocus();

    // One timer, armed for when the last input will be IDLE_MS old; input meanwhile only moves `lastInput`.
    const armIdle = (): void => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(
            () => {
                idleTimer = undefined;
                if (doc.visibilityState === 'hidden') return;
                if (inFrame()) lastInput = Date.now();
                if (Date.now() - lastInput >= IDLE_MS) setIdle(true);
                else armIdle();
            },
            Math.max(0, lastInput + IDLE_MS - Date.now()),
        );
    };
    const onInput = (): void => {
        lastInput = Date.now();
        if (doc.visibilityState === 'hidden') return;
        setIdle(false);
        if (idleTimer === undefined) armIdle();
    };
    const onVisibility = (): void => {
        clearTimeout(hiddenTimer);
        hiddenTimer = undefined;
        if (doc.visibilityState === 'hidden') {
            setIdle(true);
            hiddenTimer = setTimeout(() => setAway(true), HIDDEN_AWAY_MS);
        } else {
            setAway(false);
            onInput();
        }
    };
    const onPageHide = (): void => setAway(true);
    const onPageShow = (e: PageTransitionEvent): void => {
        // A page restored from the back-forward cache comes back; a first show is the start, already present.
        if (e.persisted && doc.visibilityState !== 'hidden') setAway(false);
    };

    for (const type of INPUT) win.addEventListener(type, onInput, { capture: true, passive: true });
    doc.addEventListener('visibilitychange', onVisibility);
    win.addEventListener('pagehide', onPageHide);
    win.addEventListener('pageshow', onPageShow);
    if (doc.visibilityState === 'hidden') onVisibility();
    else armIdle();

    return () => {
        for (const type of INPUT) win.removeEventListener(type, onInput, { capture: true });
        doc.removeEventListener('visibilitychange', onVisibility);
        win.removeEventListener('pagehide', onPageHide);
        win.removeEventListener('pageshow', onPageShow);
        clearTimeout(idleTimer);
        clearTimeout(hiddenTimer);
    };
}

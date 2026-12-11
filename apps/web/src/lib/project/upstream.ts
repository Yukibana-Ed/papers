/** How often an open page asks GitHub where its branch is, while the page is shown. */
export const UPSTREAM_POLL_MS = 30_000;

/** Where the branch is, as `read` tells it: its head, or null when it is where the last answer (tagged `etag`) said. */
export type ReadHead = (etag: string | null) => Promise<{ sha: string; etag: string | null } | null>;

/** Watches a branch from an open page: asks `read` now, every `everyMs` while the page is shown, when the window gets
 *  focus and when the page is shown again, never two at a time; tells `onHead` each head it learns (the first one too,
 *  and again only after a change). A failed read is tried again at the next occasion. Returns the function that stops
 *  watching, and `now`, which asks again once any read under way is done (as when a commit met a moved branch). */
export function watchBranch(read: ReadHead, onHead: (sha: string) => void, everyMs = UPSTREAM_POLL_MS, win: Window = window): { stop: () => void; now: () => Promise<void> } {
    let etag: string | null = null;
    let last: string | null = null;
    let busy: Promise<void> | null = null;
    let stopped = false;
    const doc = win.document;
    const ask = (): Promise<void> => {
        if (stopped) return Promise.resolve();
        if (busy) return busy;
        busy = read(etag)
            .then(r => {
                if (stopped || r === null) return;
                etag = r.etag;
                if (r.sha === last) return;
                last = r.sha;
                onHead(r.sha);
            })
            .catch(() => {
                // Asked again at the next occasion.
            })
            .finally(() => (busy = null));
        return busy;
    };
    const shown = (): void => {
        if (doc.visibilityState === 'visible') void ask();
    };
    const timer = win.setInterval(shown, everyMs);
    win.addEventListener('focus', shown);
    doc.addEventListener('visibilitychange', shown);
    void ask();
    return {
        stop: () => {
            stopped = true;
            win.clearInterval(timer);
            win.removeEventListener('focus', shown);
            doc.removeEventListener('visibilitychange', shown);
        },
        // A read under way may have left before what `now` is asked for: a fresh one follows it.
        now: async () => {
            await busy;
            await ask();
        },
    };
}

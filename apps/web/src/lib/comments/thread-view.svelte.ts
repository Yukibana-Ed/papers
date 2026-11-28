import type { Comment, Thread } from '#lib/model/types.ts';
import { isShown } from '#lib/model/threads.ts';

/** What one shown thread (a card in the panel, or a hover card) has open: the one reply box and where it is, the
 *  comment being edited, which replies are folded, which resolved replies are shown, and the drafts. Every comment of
 *  the thread reads and writes this one object, so there is at most one box per thread. */
export class ThreadView {
    /** The comment the reply box is under; null: no box. */
    compose = $state<string | null>(null);
    /** The comment being edited in place; null: none. */
    editing = $state<string | null>(null);
    /** Replies folded (false) or unfolded (true) by hand, by comment id. A comment's replies show unless folded. */
    folds = $state<Record<string, boolean>>({});
    /** Resolved replies shown by hand, by comment id. */
    shownResolved = $state<Record<string, boolean>>({});
    /** Drafts by box: `r:<id>` for a reply under `id`, `e:<id>` for an edit of `id`. */
    drafts = $state<Record<string, string>>({});
    /** Whether the thread's first comment shows its replies; the card that shows the thread sets it. */
    rootOpen = $state(false);

    /** Opens the reply box under comment `id`, unfolding it, and closes any edit. */
    replyTo(id: string): void {
        this.compose = id;
        this.editing = null;
        this.folds[id] = true;
    }

    /** Moves the reply box to comment `id`, taking what was typed with it. */
    moveReply(id: string): void {
        const from = this.compose;
        if (from === null || from === id) return;
        this.drafts[`r:${id}`] = this.drafts[`r:${from}`] ?? '';
        delete this.drafts[`r:${from}`];
        this.replyTo(id);
    }

    /** Starts editing comment `id` from its current `body`, and closes the reply box. */
    edit(id: string, body: string): void {
        this.editing = id;
        this.compose = null;
        this.drafts[`e:${id}`] = body;
    }
}

/** The comments of `t` a reply can go under, top to bottom: none in a resolved thread, only the first comment of a
 *  GitHub thread (GitHub's are flat), otherwise every shown comment that is not deleted and not in a resolved reply. */
export function replyTargets(t: Thread): string[] {
    if (t.root.resolved) return [];
    if (t.source === 'github') return [t.root.id];
    const out: string[] = [];
    const go = (c: Comment, isRoot: boolean): void => {
        if (!isShown(c) || (c.resolved && !isRoot)) return;
        if (c.deleted !== true) out.push(c.id);
        c.replies.forEach(r => go(r, false));
    };
    go(t.root, true);
    return out;
}

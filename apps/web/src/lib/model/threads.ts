import type { Comment } from './types.ts';

/** `c` with the comment `id` replaced by `fn` of it. Unchanged subtrees are shared. */
export function mapTree(c: Comment, id: string, fn: (c: Comment) => Comment): Comment {
    if (c.id === id) return fn(c);
    let changed = false;
    const replies = c.replies.map(r => {
        const n = mapTree(r, id, fn);
        if (n !== r) changed = true;
        return n;
    });
    return changed ? { ...c, replies } : c;
}

/** `c` and everything under it, resolved. */
export function resolveAll(c: Comment): Comment {
    return { ...c, resolved: true, replies: c.replies.map(resolveAll) };
}

/** The ids from `c` down to the comment `id`, both included; null if `id` is not under `c`. */
export function pathTo(c: Comment, id: string): string[] | null {
    if (c.id === id) return [c.id];
    for (const r of c.replies) {
        const p = pathTo(r, id);
        if (p) return [c.id, ...p];
    }
    return null;
}

/** The comment `id` under `c`, or null. */
export function findComment(c: Comment, id: string): Comment | null {
    if (c.id === id) return c;
    for (const r of c.replies) {
        const f = findComment(r, id);
        if (f) return f;
    }
    return null;
}

/** `root` with `reply` added under `parentId`. A reply under a resolved comment reopens that level and every level
 *  above it: a new answer is an open question again. */
export function addReply(root: Comment, parentId: string, reply: Comment): Comment {
    let r = root;
    for (const id of pathTo(root, parentId) ?? []) r = mapTree(r, id, c => ({ ...c, resolved: false }));
    return mapTree(r, parentId, c => ({ ...c, replies: [...c.replies, reply] }));
}

/** `root` with the comment `id` resolved (with all under it) or reopened (itself only). */
export function setResolved(root: Comment, id: string, resolved: boolean): Comment {
    return mapTree(root, id, c => (resolved ? resolveAll(c) : { ...c, resolved: false }));
}

/** Whether `c` is shown: it is not deleted, or a reply under it is shown. A deleted comment with replies stays as
 *  "Deleted comment" above them, since someone may be answering it in the shared document right now. */
export function isShown(c: Comment): boolean {
    return c.deleted !== true || c.replies.some(isShown);
}

/** The comments under `c` that are shown and not deleted, in reading order (`c` itself not included). */
export function repliesUnder(c: Comment): Comment[] {
    const out: Comment[] = [];
    const go = (x: Comment): void => {
        if (!isShown(x)) return;
        if (x.deleted !== true) out.push(x);
        x.replies.forEach(go);
    };
    c.replies.forEach(go);
    return out;
}

/** `root` with the text of comment `id` replaced by `body`, marked edited `when`. An unchanged text changes nothing. */
export function withEdited(root: Comment, id: string, body: string, when: string): Comment {
    return mapTree(root, id, c => (c.body === body ? c : { ...c, body, edited: when }));
}

/** `root` with comment `id` deleted: its text, offered replacement and reactions gone, its replies kept. */
export function withDeleted(root: Comment, id: string): Comment {
    return mapTree(root, id, ({ replacement: _, edited: __, reactions: ___, ...c }) => ({ ...c, body: '', deleted: true }));
}

/** `root` with `user`'s `emoji` reaction on comment `id` toggled: added when they had not reacted with it, else taken
 *  back. An emoji no one reacts with any more leaves no key, and a comment with no reactions has no `reactions`. */
export function withReaction(root: Comment, id: string, emoji: string, user: string): Comment {
    return mapTree(root, id, ({ reactions, ...c }) => {
        const all = { ...reactions };
        const who = all[emoji] ?? [];
        const next = who.includes(user) ? who.filter(u => u !== user) : [...who, user];
        if (next.length > 0) all[emoji] = next;
        else delete all[emoji];
        return Object.keys(all).length > 0 ? { ...c, reactions: all } : c;
    });
}

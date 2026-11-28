import { describe, expect, it } from 'vitest';
import { changedLines } from '#lib/model/diff.ts';
import { addReply, findComment, isShown, pathTo, repliesUnder, setResolved, withDeleted, withEdited } from '#lib/model/threads.ts';
import type { Comment } from '#lib/model/types.ts';

const c = (id: string, resolved: boolean, replies: Comment[] = []): Comment => ({ id, author: 'a', when: 'now', resolved, body: id, replies });

describe('threads', () => {
    const tree = c('r', false, [c('a', true, [c('a1', true)]), c('b', false)]);

    it('finds paths', () => {
        expect(pathTo(tree, 'a1')).toEqual(['r', 'a', 'a1']);
        expect(pathTo(tree, 'zz')).toBeNull();
    });

    it('reopens the levels above a new reply', () => {
        const t = addReply(tree, 'a1', c('new', false));
        expect(findComment(t, 'a')?.resolved).toBe(false);
        expect(findComment(t, 'a1')?.replies.map(x => x.id)).toEqual(['new']);
        expect(findComment(t, 'b')).toBe(findComment(tree, 'b'));
    });

    it('resolves a level with everything under it, and reopens only the level', () => {
        const done = setResolved(tree, 'r', true);
        expect(findComment(done, 'b')?.resolved).toBe(true);
        const again = setResolved(done, 'r', false);
        expect(again.resolved).toBe(false);
        expect(findComment(again, 'b')?.resolved).toBe(true);
    });
});

describe('editing and deleting comments', () => {
    const tree = c('r', false, [c('a', false, [c('a1', false)]), c('b', false)]);

    it('marks an edit only when the text changes', () => {
        expect(withEdited(tree, 'b', 'b', 'now')).toBe(tree);
        const t = withEdited(tree, 'b', 'new text', 'now');
        expect(findComment(t, 'b')).toMatchObject({ body: 'new text', edited: 'now' });
    });

    it('keeps a deleted comment with replies as a tombstone, and hides one without', () => {
        const t = withDeleted({ ...tree, replies: [{ ...c('a', false, [c('a1', false)]), replacement: 'x' }, c('b', false)] }, 'a');
        const a = findComment(t, 'a');
        expect(a).toMatchObject({ deleted: true, body: '' });
        expect(a?.replacement).toBeUndefined();
        expect(a && isShown(a)).toBe(true);
        expect(repliesUnder(t).map(x => x.id)).toEqual(['a1', 'b']);
        const gone = withDeleted(withDeleted(t, 'a1'), 'b');
        expect(findComment(gone, 'a') && isShown(findComment(gone, 'a')!)).toBe(false);
        expect(isShown(withDeleted(gone, 'r'))).toBe(false);
        expect(isShown(gone)).toBe(true);
    });
});

describe('changedLines', () => {
    it('counts like a diffstat', () => {
        expect(changedLines('a\nb\nc', 'a\nb\nc')).toEqual({ add: 0, del: 0 });
        expect(changedLines('a\nb\nc', 'a\nx\nc')).toEqual({ add: 1, del: 1 });
        expect(changedLines('a\nc', 'a\nb\nc')).toEqual({ add: 1, del: 0 });
        expect(changedLines('a\nb\nc\nd', 'b\nd\ne')).toEqual({ add: 1, del: 2 });
    });
});

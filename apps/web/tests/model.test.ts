import { describe, expect, it } from 'vitest';
import { changedLines } from '#lib/model/diff.ts';
import { addReply, findComment, isShown, pathTo, repliesUnder, setResolved, withDeleted, withEdited, withReaction } from '#lib/model/threads.ts';
import { REACTIONS, reactionsFor } from '#lib/model/reactions.ts';
import { anchorOf } from '#lib/comments/lines-anchor.ts';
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

describe('reactions', () => {
    const tree = c('r', false, [c('a', false)]);

    it('adds a reaction, then takes it back, leaving no empty keys', () => {
        const one = withReaction(tree, 'a', '🔥', 'ada');
        const two = withReaction(one, 'a', '🔥', 'ben');
        expect(findComment(two, 'a')?.reactions).toEqual({ '🔥': ['ada', 'ben'] });
        const back = withReaction(two, 'a', '🔥', 'ada');
        expect(findComment(back, 'a')?.reactions).toEqual({ '🔥': ['ben'] });
        expect(findComment(withReaction(back, 'a', '🔥', 'ben'), 'a')).not.toHaveProperty('reactions');
        expect(findComment(two, 'r')?.reactions).toBeUndefined();
    });

    it('goes with a deleted comment', () => {
        const t = withDeleted(withReaction(c('r', false, [c('a', false, [c('a1', false)])]), 'a', '👍', 'ada'), 'a');
        expect(findComment(t, 'a')).not.toHaveProperty('reactions');
    });

    it("offers GitHub's eight on a GitHub thread, and ours too on a team thread", () => {
        expect(reactionsFor('github').map(r => r.emoji)).toEqual(['👍', '👎', '😄', '🎉', '😕', '❤️', '🚀', '👀']);
        expect(reactionsFor('team')).toBe(REACTIONS);
        expect(REACTIONS.map(r => r.emoji)).toContain('🔥');
        expect(REACTIONS.map(r => r.emoji)).toContain('❓');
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

describe('a thread from the preview selection', () => {
    const text = 'first line\n  second line here\nthird';

    it('anchors to the characters when the preview knows them', () => {
        expect(anchorOf(text, { startLine: 2, endLine: 2, startColumn: 3, endColumn: 9 })).toEqual({
            range: { startLineNumber: 2, startColumn: 3, endLineNumber: 2, endColumn: 9 },
            quote: 'second',
        });
        expect(anchorOf(text, { startLine: 1, endLine: 3, startColumn: 7, endColumn: 3 })?.quote).toBe('line\n  second line here\nth');
    });

    it('takes whole lines from their first non-blank character, clamped to the file', () => {
        expect(anchorOf(text, { startLine: 2, endLine: 9 })).toEqual({
            range: { startLineNumber: 2, startColumn: 3, endLineNumber: 3, endColumn: 6 },
            quote: 'second line here\nthird',
        });
        expect(anchorOf('a\n   \nb', { startLine: 2, endLine: 2 })).toBeNull();
    });
});

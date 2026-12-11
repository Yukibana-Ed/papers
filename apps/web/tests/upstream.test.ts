// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubError, headIfChanged } from '#lib/github/api.ts';
import { watchBranch, type ReadHead } from '#lib/project/upstream.ts';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('watchBranch', () => {
    it('asks at once, every interval while shown and on focus, and tells each new head once', async () => {
        vi.useFakeTimers();
        const heads = ['h1', 'h1', 'h2'];
        const asked: (string | null)[] = [];
        const read: ReadHead = async etag => {
            asked.push(etag);
            const sha = heads.shift();
            return sha === undefined ? null : { sha, etag: `"${sha}"` };
        };
        const seen: string[] = [];
        const w = watchBranch(read, sha => seen.push(sha), 1000);
        await vi.advanceTimersByTimeAsync(0);
        expect(seen).toEqual(['h1']);
        await vi.advanceTimersByTimeAsync(1000);
        expect(seen).toEqual(['h1']);
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(0);
        expect(seen).toEqual(['h1', 'h2']);
        expect(asked).toEqual([null, '"h1"', '"h1"']);
        w.stop();
        await vi.advanceTimersByTimeAsync(5000);
        expect(asked).toHaveLength(3);
    });

    it('does not ask twice at a time, and asks again after a failure', async () => {
        let calls = 0;
        let fail = true;
        const read: ReadHead = async () => {
            calls++;
            if (fail) throw new Error('offline');
            return { sha: 'h', etag: null };
        };
        const seen: string[] = [];
        const w = watchBranch(read, sha => seen.push(sha), 60_000);
        // The read made at the start, then one fresh read both share.
        await Promise.all([w.now(), w.now()]);
        expect(calls).toBe(2);
        fail = false;
        await w.now();
        expect(seen).toEqual(['h']);
        w.stop();
    });

    it('makes `now` read afresh after a read already under way', async () => {
        let release: () => void = () => {};
        const answers = ['old', 'new'];
        let reads = 0;
        const read: ReadHead = () => {
            reads++;
            const sha = answers.shift() ?? 'new';
            return reads === 1 ? new Promise(done => (release = () => done({ sha, etag: null }))) : Promise.resolve({ sha, etag: null });
        };
        const seen: string[] = [];
        const w = watchBranch(read, sha => seen.push(sha), 60_000);
        const now = w.now();
        release();
        await now;
        expect(seen).toEqual(['old', 'new']);
        w.stop();
    });
});

describe('headIfChanged', () => {
    it('sends the tag it was given, and gives null for 304', async () => {
        const sent: (string | null)[] = [];
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            const tag = new Headers(init.headers).get('If-None-Match');
            sent.push(tag);
            if (tag === '"t1"') return new Response(null, { status: 304 });
            return Response.json({ ref: 'refs/heads/main', object: { sha: 'abc' } }, { headers: { ETag: '"t1"' } });
        });
        expect(await headIfChanged('t', 'ada', 'paper', 'main', null)).toEqual({ sha: 'abc', etag: '"t1"' });
        expect(await headIfChanged('t', 'ada', 'paper', 'main', '"t1"')).toBeNull();
        expect(sent).toEqual([null, '"t1"']);
    });

    it('refuses an answer for another branch', async () => {
        vi.stubGlobal('fetch', async () => Response.json({ ref: 'refs/heads/other', object: { sha: 'abc' } }));
        await expect(headIfChanged('t', 'ada', 'paper', 'main', null)).rejects.toBeInstanceOf(GitHubError);
    });
});

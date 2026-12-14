import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerInput } from '#lib/lsp/latex-lsp.ts';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe('the LaTeX server’s worker', () => {
    it('keeps nothing of what the frame sends once the server’s files are missing, and closes', async () => {
        const posted: unknown[] = [];
        let closed = 0;
        const scope = Object.assign(new EventTarget(), {
            postMessage: (m: unknown) => void posted.push(m),
            close: () => {
                closed++;
            },
        });
        vi.stubGlobal('self', scope);
        vi.stubGlobal('fetch', async () => new Response('not found', { status: 404 }));
        const send = (data: WorkerInput): boolean => scope.dispatchEvent(new MessageEvent('message', { data }));

        const worker = await import('#lib/lsp/latex-lsp-worker.ts');
        send({ kind: 'project', texts: [['main.tex', '\\documentclass{article}']], paths: [], main: 'main.tex' });
        await vi.waitFor(() => expect(posted).toEqual([{ failed: expect.stringContaining('HTTP 404') }]));
        expect(worker.waiting()).toBe(0);
        expect(closed).toBe(1);

        // What a closing worker may still be given is dropped, not queued for a server that never comes.
        for (let i = 0; i < 2000; i++) send({ kind: 'files', changes: [{ text: ['main.tex', `x${i}`.repeat(500)] }] });
        expect(worker.waiting()).toBe(0);
        expect(posted).toHaveLength(1);
        expect(closed).toBe(1);
    });
});

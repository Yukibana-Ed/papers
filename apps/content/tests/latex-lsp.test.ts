import { describe, expect, it } from 'vitest';
import { latexLspAssetKey, latexLspUrl } from '#lib/latex-lsp-assets.ts';
import { LatexServer, MAX_RESTARTS, applyChange, field, isServerText, offsetAt, type LspExports, type Rpc } from '#lib/lsp/latex-lsp.ts';
import { latexLspBuild } from '../scripts/latex-lsp-build.ts';

interface Call {
    readonly fn: 'host' | 'message';
    readonly text: string;
}

const OUT = 65_536;

/** A stand-in for lsp.wasm: every call is recorded per instance, a call whose JSON `trap` matches traps, and every
 *  request is answered with its method (`answerStart` answers the Start message instead). */
function fake(trap: (text: string) => boolean, answerStart: Rpc[] = []): { instances: Call[][]; instantiate: () => LspExports } {
    const instances: Call[][] = [];
    const encoder = new TextEncoder();
    const instantiate = (): LspExports => {
        const memory = new WebAssembly.Memory({ initial: 4 });
        const calls: Call[] = [];
        instances.push(calls);
        let len = 0;
        const answer = (out: unknown[]): void => {
            const bytes = encoder.encode(JSON.stringify(out));
            new Uint8Array(memory.buffer, OUT, bytes.length).set(bytes);
            len = bytes.length;
        };
        const run =
            (fn: Call['fn']) =>
            (ptr: number, n: number): void => {
                const text = new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, n));
                calls.push({ fn, text });
                len = 0;
                if (trap(text)) throw new WebAssembly.RuntimeError('unreachable');
                const value: unknown = JSON.parse(text);
                if (fn === 'host') return answer(field(value, 'kind') === 'Start' ? answerStart : []);
                const batch: unknown[] = Array.isArray(value) ? value : [value];
                answer(batch.filter(m => field(m, 'id') !== undefined).map(m => ({ jsonrpc: '2.0', id: field(m, 'id'), result: field(m, 'method') })));
            };
        return {
            memory,
            lsp_alloc: () => 0,
            lsp_host: run('host'),
            lsp_message: run('message'),
            lsp_idle: () => {
                len = 0;
                return 0;
            },
            lsp_out_ptr: () => OUT,
            lsp_out_len: () => len,
        };
    };
    return { instances, instantiate };
}

/** A server over `fake(trap)`, with what it posts and whether it stopped. */
function server(trap: (text: string) => boolean = () => false, answerStart: Rpc[] = []) {
    const f = fake(trap, answerStart);
    const posted: Rpc[] = [];
    const stopped: string[] = [];
    const s = new LatexServer(
        f.instantiate,
        new TextEncoder().encode('[]'),
        m => void posted.push(m),
        d => void stopped.push(d),
    );
    const rpc = (message: Rpc): void => s.receive({ kind: 'rpc', message });
    const run = (): void => {
        while (s.step());
    };
    const open = (text: string): void => {
        s.receive({ kind: 'project', texts: [['main.tex', text]], paths: ['fig.png'], main: 'main.tex' });
        rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        rpc({ jsonrpc: '2.0', method: 'initialized', params: {} });
        rpc({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: 'file:///project/main.tex', languageId: 'latex', version: 1, text } } });
        run();
    };
    let version = 1;
    const type = (text: string): void =>
        rpc({
            jsonrpc: '2.0',
            method: 'textDocument/didChange',
            params: {
                textDocument: { uri: 'file:///project/main.tex', version: ++version },
                contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text }],
            },
        });
    return { s, f, posted, stopped, rpc, run, open, type };
}

describe('the LaTeX language server driver', () => {
    it('reads as text the files the server parses, and everything else as a path', () => {
        expect(['a.tex', 'b.sty', 'c.cls', 'd.bib', 'e.bbl'].every(isServerText)).toBe(true);
        expect(['fig.png', 'main.pdf', 'notes.md', 'tex'].some(isServerText)).toBe(false);
    });

    it('applies an editor change as the server reads positions: past a line or the text, at its end', () => {
        expect(offsetAt('ab\ncd', { line: 1, character: 1 })).toBe(4);
        expect(offsetAt('ab\ncd', { line: 0, character: 9 })).toBe(2);
        expect(offsetAt('ab\ncd', { line: 5, character: 0 })).toBe(5);
        expect(applyChange('ab\ncd', { range: { start: { line: 0, character: 1 }, end: { line: 1, character: 1 } }, text: 'X' })).toBe('aXd');
        expect(applyChange('ab', { text: 'whole' })).toBe('whole');
    });

    it('holds the editor’s messages until the project has come, then sends them as one batch', () => {
        const t = server();
        t.rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        expect(t.s.step()).toBe(false);
        expect(t.s.running).toBe(false);
        t.s.receive({ kind: 'project', texts: [['main.tex', 'x']], paths: [], main: 'main.tex' });
        t.run();
        expect(t.f.instances).toHaveLength(1);
        const calls = t.f.instances[0] ?? [];
        expect(calls.map(c => c.fn)).toEqual(['host', 'message']);
        expect(JSON.parse(calls[0]?.text ?? '')).toEqual({ kind: 'Start', files: [['main.tex', 'x']], paths: [], main: 'main.tex', contracts: [] });
        expect(t.posted).toEqual([{ jsonrpc: '2.0', id: 1, result: 'initialize' }]);
    });

    it('passes the project’s changes on at once', () => {
        const t = server();
        t.open('x');
        t.s.receive({ kind: 'files', changes: [{ text: ['a.tex', 'y'] }, { gone: 'fig.png' }] });
        expect(JSON.parse(t.f.instances[0]?.at(-1)?.text ?? '')).toEqual({ kind: 'Files', changes: [{ text: ['a.tex', 'y'] }, { gone: 'fig.png' }] });
    });

    it('answers a request that trapped with an error, and replays the editor’s state into a new instance', () => {
        const t = server(text => text.includes('textDocument/hover'));
        t.open('a');
        t.type('b');
        t.rpc({ jsonrpc: '2.0', id: 7, method: 'textDocument/hover', params: {} });
        t.run();
        expect(t.posted.find(m => m.id === 7)?.error?.code).toBe(-32603);
        expect(t.s.running).toBe(true);
        expect(t.stopped).toEqual([]);
        expect(t.f.instances).toHaveLength(2);
        const replay: unknown = JSON.parse(t.f.instances[1]?.[1]?.text ?? '');
        expect(Array.isArray(replay) ? replay.map(m => field(m, 'method')) : []).toEqual(['initialize', 'initialized', 'textDocument/didOpen']);
        expect(JSON.stringify(replay)).toContain('"text":"ba"');
        // The replayed initialize is answered to the driver, not to the editor.
        expect(t.posted.filter(m => m.result === 'initialize')).toHaveLength(1);
    });

    it('gives a new instance the snapshot and the probes’ answers it had, and an empty snapshot for none', () => {
        const t = server(text => text.includes('textDocument/hover'));
        t.open('a');
        const key = { id: 'k1', main: 'main.tex', files: [['main.tex', 'a', true] as const], absent: [], present: [] };
        t.s.receive({ kind: 'snapshot', snapshot: { dump: '{"n":"x","c":"call","p":false,"m":""}', key } });
        t.s.receive({ kind: 'probed', key: 'k1', answers: [{ name: 'x', variant: 'A', ok: true, defined: [] }] });
        t.rpc({ jsonrpc: '2.0', id: 7, method: 'textDocument/hover', params: {} });
        t.run();
        const hosted = (i: number): unknown[] => (t.f.instances[i] ?? []).filter(c => c.fn === 'host').map(c => field(JSON.parse(c.text), 'kind'));
        expect(hosted(0)).toEqual(['Start', 'Snapshot', 'Probed']);
        expect(hosted(1)).toEqual(['Start', 'Snapshot', 'Probed']);
        expect(JSON.parse(t.f.instances[1]?.[1]?.text ?? '')).toEqual({ kind: 'Snapshot', snapshot: '{"n":"x","c":"call","p":false,"m":""}', key });
        t.s.receive({ kind: 'snapshot', snapshot: null });
        expect(JSON.parse(t.f.instances[1]?.at(-1)?.text ?? '')).toEqual({ kind: 'Snapshot', snapshot: '', key: { id: '', main: '' } });
    });

    it('stops when the text it replayed traps again', () => {
        const t = server(text => text.includes('BOOM'));
        t.open('a');
        t.type('BOOM');
        t.run();
        expect(t.f.instances).toHaveLength(2);
        expect(t.stopped).toHaveLength(1);
        expect(t.s.running).toBe(false);
        t.rpc({ jsonrpc: '2.0', id: 9, method: 'textDocument/completion', params: {} });
        expect(t.posted.find(m => m.id === 9)?.error?.code).toBe(-32603);
    });

    it(`restarts at most ${MAX_RESTARTS} times`, () => {
        const t = server(text => text.includes('textDocument/hover'));
        t.open('a');
        for (let i = 0; i <= MAX_RESTARTS; i++) {
            t.type(String(i));
            t.rpc({ jsonrpc: '2.0', id: 100 + i, method: 'textDocument/hover', params: {} });
            t.run();
        }
        expect(t.f.instances).toHaveLength(MAX_RESTARTS + 1);
        expect(t.stopped).toHaveLength(1);
    });

    it('stops when the project cannot be opened, with the server’s reason', () => {
        const t = server(() => false, [{ jsonrpc: '2.0', method: 'window/logMessage', params: { type: 1, message: 'no file starts a document' } }]);
        t.open('plain text');
        expect(t.stopped).toEqual(['no file starts a document']);
        expect(t.posted.find(m => m.id === 1)?.error?.message).toBe('no file starts a document');
    });
});

describe('the LaTeX language server’s assets', () => {
    it('are asked for by the build of the crate’s sources', () => {
        const url = new URL(latexLspUrl('lsp.wasm'), 'https://x.test');
        expect(url.pathname.endsWith('/engine/latex-lsp/lsp.wasm')).toBe(true);
        expect(url.searchParams.get('build')).toBe(latexLspBuild());
        expect(latexLspAssetKey('lsp.wasm', url.searchParams)).toBe(`latex-lsp/${latexLspBuild()}/lsp.wasm`);
    });

    it('are only the server’s files, of a build that could exist', () => {
        const build = new URLSearchParams({ build: '0123456789abcdef' });
        expect(latexLspAssetKey('package-data.json', build)).toBe('latex-lsp/0123456789abcdef/package-data.json');
        expect(latexLspAssetKey('../secret', build)).toBeNull();
        expect(latexLspAssetKey('lsp.wasm', new URLSearchParams({ build: '../x' }))).toBeNull();
        expect(latexLspAssetKey('lsp.wasm', new URLSearchParams())).toBeNull();
    });
});

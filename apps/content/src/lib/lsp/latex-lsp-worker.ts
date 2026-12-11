/// <reference lib="webworker" />
import { latexLspUrl } from '#lib/latex-lsp-assets.ts';
import { LatexServer, lspExports, type WorkerInput } from './latex-lsp.ts';

/** The LaTeX language server in a worker of the content frame: lsp.wasm and its package data from this origin, driven
 *  by `LatexServer`. The frame sends `WorkerInput`s (the project, its changes, the editor's JSON-RPC) and relays what
 *  this worker posts: the server's JSON-RPC, then `{ready, ms}` once it has started, or `{failed}` when it cannot start
 *  or has stopped for good. Work runs in steps, with the event loop in between, so the editor's next messages are read
 *  between two slices of analysis and come to the server together as one batch. */

declare const self: DedicatedWorkerGlobalScope;

/** To the frame. A worker's postMessage takes no target origin (the rule is for windows). */
function post(message: unknown): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    self.postMessage(message);
}

let server: LatexServer | null = null;
const early: WorkerInput[] = [];
let scheduled = false;
let ready = false;
const t0 = performance.now();
const tick = new MessageChannel();

/** Runs `step` after the messages already waiting have been read (a MessageChannel, which no timer clamping slows). */
function schedule(): void {
    if (scheduled || server === null) return;
    scheduled = true;
    tick.port2.postMessage(null);
}

tick.port1.addEventListener('message', () => {
    scheduled = false;
    if (server?.step()) schedule();
});
tick.port1.start();

/** Gives the server what the frame said; says `ready` once the project has started it. */
function take(m: WorkerInput): void {
    if (server === null) return void early.push(m);
    server.receive(m);
    if (!ready && server.running) {
        ready = true;
        post({ ready: true, ms: Math.round(performance.now() - t0) });
    }
    schedule();
}

self.addEventListener('message', (e: MessageEvent<WorkerInput>) => take(e.data));

void (async () => {
    try {
        // Fetched first, so a missing file is reported with its HTTP status rather than as a WebAssembly error.
        const [wasm, data] = await Promise.all([fetch(latexLspUrl('lsp.wasm')), fetch(latexLspUrl('package-data.json'))]);
        for (const r of [wasm, data]) if (!r.ok) throw new Error(`assets missing: ${r.url} answered HTTP ${r.status}`);
        const [module, packageData] = await Promise.all([WebAssembly.compileStreaming(wasm), data.arrayBuffer()]);
        server = new LatexServer(
            () => lspExports(new WebAssembly.Instance(module, {})),
            new Uint8Array(packageData),
            post,
            detail => post({ failed: detail }),
        );
        for (const m of early.splice(0)) take(m);
    } catch (e) {
        post({ failed: e instanceof Error ? e.message : String(e) });
    }
})();

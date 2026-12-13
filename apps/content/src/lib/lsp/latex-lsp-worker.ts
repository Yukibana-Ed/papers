/// <reference lib="webworker" />
import { latexLspUrl } from '#lib/latex-lsp-assets.ts';
import { field, LatexServer, lspExports, type Answer, type Probe, type Rpc, type WorkerInput } from './latex-lsp.ts';
import type { FromProbes, ToProbes } from './probe-messages.ts';

/** The LaTeX language server in a worker of the content frame: lsp.wasm and its package data from this origin, driven
 *  by `LatexServer`. The frame sends `WorkerInput`s (the project, its changes, the editor's JSON-RPC) and `Probes`, the
 *  port to the probe worker (latex-probe-worker.ts), and relays what this worker posts: the server's JSON-RPC, then
 *  `{ready, ms}` once it has started, or `{failed}` when it cannot start or has stopped for good, after which the worker
 *  closes itself and what it held is freed. Work runs in steps, with the event loop in between, so the editor's next
 *  messages are read between two slices of analysis and come to the server together as one batch.
 *
 *  The probe worker sends the snapshots; the server asks for document probes (`papers/probe`, which stays here) and
 *  gets their answers once all have come. A probe worker that the frame ended for a probe that did not come back
 *  (`hung`) is followed by another, which sends the same snapshot again: the probe it was running counts as one that
 *  did not run to its end, and the others are asked for again. */

declare const self: DedicatedWorkerGlobalScope;

/** To the frame. A worker's postMessage takes no target origin (the rule is for windows). */
function post(message: unknown): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    self.postMessage(message);
}

/** The frame's port to the probe worker: `hung` says that the worker before it was ended in a probe. */
export interface Probes {
    readonly kind: 'probes';
    readonly port: MessagePort;
    readonly hung: boolean;
}

let server: LatexServer | null = null;
/** What the frame said before the server's files had loaded; dropped for good once they cannot. */
const early: WorkerInput[] = [];
let failed = false;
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
    if (failed) return;
    if (server === null) return void early.push(m);
    server.receive(m);
    if (!ready && server.running) {
        ready = true;
        post({ ready: true, ms: Math.round(performance.now() - t0) });
    }
    schedule();
}

let probes: MessagePort | null = null;
/** The id of the snapshot the server has, and the probes it asked for in it, with their answers by index so far. */
let snapshotId: string | null = null;
let asked: { readonly key: string; readonly probes: readonly Probe[]; readonly answers: (Answer | null | undefined)[] } | null = null;
let hung = false;

function toProbes(m: ToProbes): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort takes no target origin
    probes?.postMessage(m);
}

/** Asks the probe worker for the probes from the first one not answered: that one does not count when the worker
 *  before was ended in it. */
function resume(a: NonNullable<typeof asked>): void {
    let from = a.answers.findIndex(x => x === undefined);
    if (from < 0) from = a.answers.length;
    if (from >= a.probes.length) return;
    const lost = a.probes[from];
    if (hung && lost !== undefined) {
        a.answers[from] = { name: lost.name, variant: lost.variant, ok: false, defined: [] };
        hung = false;
        if (answered(a)) return;
        from++;
    }
    const ok = a.answers.filter((x): x is Answer => x !== null && x !== undefined && x.ok).map(x => x.name);
    toProbes({ type: 'probe', key: a.key, probes: a.probes, from, ok });
}

/** Gives the server the answers once every probe has one. */
function answered(a: NonNullable<typeof asked>): boolean {
    if (a.answers.length < a.probes.length || a.answers.includes(undefined)) return false;
    take({ kind: 'probed', key: a.key, answers: a.answers.filter((x): x is Answer => x !== null && x !== undefined) });
    return true;
}

function fromProbes(m: FromProbes): void {
    if (m.type === 'snapshot') {
        // The same snapshot from a new probe worker: the probes go on.
        if (m.key.id === snapshotId) {
            if (asked !== null && asked.key === snapshotId) resume(asked);
            return;
        }
        snapshotId = m.key.id;
        asked = null;
        hung = false;
        return take({ kind: 'snapshot', snapshot: { dump: m.dump, key: m.key } });
    }
    const a = asked;
    if (a === null || a.key !== m.key || a.answers[m.index] !== undefined) return;
    a.answers[m.index] = m.answer;
    if (a.answers.length < a.probes.length) a.answers.length = a.probes.length;
    answered(a);
}

/** The server's messages: its requests for probes stay here, the rest go to the frame. */
function fromServer(m: Rpc): void {
    if (m.method !== 'papers/probe') return post(m);
    const key = field(m.params, 'key');
    const given = field(m.params, 'probes');
    if (typeof key !== 'string' || !Array.isArray(given)) return;
    const list = given.filter(isProbe);
    // Asked again for answers it was given (a new instance): given again.
    if (asked !== null && asked.key === key) {
        answered(asked);
        return;
    }
    asked = { key, probes: list, answers: Array.from({ length: list.length }, () => undefined) };
    if (list.length === 0) return void answered(asked);
    toProbes({ type: 'probe', key, probes: asked.probes, from: 0, ok: [] });
}

function isProbe(x: unknown): x is Probe {
    return typeof field(x, 'name') === 'string' && typeof field(x, 'variant') === 'string' && typeof field(x, 'call') === 'string';
}

self.addEventListener('message', (e: MessageEvent<WorkerInput | Probes>) => {
    const m = e.data;
    if (m.kind !== 'probes') {
        if (m.kind === 'snapshot' && m.snapshot === null) {
            snapshotId = null;
            asked = null;
        }
        return take(m);
    }
    probes?.close();
    probes = m.port;
    hung = m.hung;
    probes.addEventListener('message', (f: MessageEvent<FromProbes>) => fromProbes(f.data));
    probes.start();
});

/** Says that the server cannot run, and ends this worker: nothing it was sent is kept, and nothing more is read. */
function fail(detail: string): void {
    if (failed) return;
    failed = true;
    early.length = 0;
    post({ failed: detail });
    self.close();
}

/** How many of the frame's messages wait for the server's files (for the tests). */
export function waiting(): number {
    return early.length;
}

void (async () => {
    try {
        // Fetched first, so a missing file is reported with its HTTP status rather than as a WebAssembly error.
        const [wasm, data] = await Promise.all([fetch(latexLspUrl('lsp.wasm')), fetch(latexLspUrl('package-data.json'))]);
        for (const r of [wasm, data]) if (!r.ok) throw new Error(`assets missing: ${r.url} answered HTTP ${r.status}`);
        const [module, packageData] = await Promise.all([WebAssembly.compileStreaming(wasm), data.arrayBuffer()]);
        server = new LatexServer(() => lspExports(new WebAssembly.Instance(module, {})), new Uint8Array(packageData), fromServer, fail);
        for (const m of early.splice(0)) take(m);
    } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
    }
})();

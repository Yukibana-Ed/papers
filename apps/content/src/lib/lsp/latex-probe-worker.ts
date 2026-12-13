/// <reference lib="webworker" />
import { Machine, PDFTEX_LAYOUTS, treeWith, type RemoteTree } from '@yukibana/papers-tex-engine';
import { FORMAT_FILE, PDFTEX_BUILD, pdftexUrl } from '#lib/pdftex-assets.ts';
import recorded from '#lib/tl-follows.json' with { type: 'json' };
import { aheadFor } from '../frame/tl-ahead.ts';
import { Ahead, compile, download, fetchTexLive, PDFLATEX_FORMAT, program, ROOT, texLive } from '../frame/tex-live.ts';
import { Gate, type GateEngine } from './latex-probe.ts';
import type { FromProbes, FromProbeWorker, ToProbes, ToProbeWorker } from './probe-messages.ts';

/** The engine's side of the LaTeX server's checking, in a worker of the content frame beside the server's: our pdfTeX
 *  runs the document's preamble as the build does (latex-probe.ts), sends the server the snapshot at the end of
 *  `\begin{document}` with its key, runs the document probes the server asks for, and runs the preamble again once an
 *  edit changed what it read (after a pause in the typing). The TeX Live files the preamble is known to read are
 *  fetched together first, as the build fetches them (tl-ahead.ts). Every engine call marks the time it must be back by in the
 *  frame's word (`beat`): the frame ends this worker when it is late, and starts another. */

declare const self: DedicatedWorkerGlobalScope;

/** Milliseconds the engine runs the preamble before the worker reads its messages. */
const SLICE_MS = 40;
/** Milliseconds of typing pause after which an edit that changed what the preamble read runs it again. */
const REGATE_MS = 500;
/** A probe's engine time, in milliseconds, and the time the frame gives it before it ends the worker. */
const PROBE_MS = 300;
const PROBE_LATE_MS = 600;
/** The time the frame gives a slice of the preamble, which may fetch TeX Live's files. */
const SLICE_LATE_MS = 10_000;
/** Milliseconds of probes between two looks at the messages. */
const PROBES_MS = 30;

function post(message: FromProbeWorker): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    self.postMessage(message);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** The TeX Live files fetched ahead of the gate. */
const ahead = new Ahead();
let server: MessagePort | null = null;
let beat: Float64Array | null = null;
const sources = new Map<string, Uint8Array>();
let root = '';
let engine: { readonly gate: GateEngine; readonly machine: Machine; readonly texLive: RemoteTree } | null = null;
let gate: Gate | null = null;
/** The probes asked for in the current gate's snapshot, from `next` on. */
let asked: { readonly msg: ToProbes; next: number; readonly ok: Set<string> } | null = null;
let timer = 0;
let working = false;

/** Runs `fn`, telling the frame it must be back within `late` milliseconds. */
function watched<T>(late: number, fn: () => T): T {
    if (beat !== null) beat[0] = Date.now() + late;
    try {
        return fn();
    } finally {
        if (beat !== null) beat[0] = 0;
    }
}

const channel = new MessageChannel();
/** A turn of the event loop, for the messages that came meanwhile. */
function turn(): Promise<void> {
    return new Promise(resolve => {
        channel.port1.addEventListener('message', () => resolve(), { once: true });
        channel.port1.start();
        channel.port2.postMessage(null);
    });
}

function toServer(m: FromProbes): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort takes no target origin
    server?.postMessage(m);
}

/** The gate of the project as it is now, run to the end of `\begin{document}` a slice at a time; its snapshot to the
 *  server. A newer gate, started meanwhile, ends this one. */
async function regate(): Promise<void> {
    if (engine === null || root === '' || !sources.has(root)) return;
    const loaded = engine;
    const texts = new Map<string, string>();
    for (const [path, bytes] of sources) if (/\.(tex|cls|sty|ltx)$/i.test(path)) texts.set(path, decoder.decode(bytes));
    ahead.fetch(aheadFor(root, texts, recorded));
    const own = new Gate(loaded.gate, loaded.machine, new Map(sources), root, Math.floor(Date.now() / 1000));
    gate = own;
    asked = null;
    while (ahead.pending) {
        // oxlint-disable-next-line no-await-in-loop -- each round waits for what the round before it left
        await ahead.give(loaded.texLive);
        if (gate !== own) return;
    }
    while (watched(SLICE_LATE_MS, () => own.step(performance.now() + SLICE_MS))) {
        // oxlint-disable-next-line no-await-in-loop -- the engine works a slice at a time, with the messages in between
        await turn();
        if (gate !== own) return;
    }
    if (!own.ready) return;
    // An edit while it ran that changed what it read after the edit: again, once the typing pauses.
    if (!own.fits(new Map(sources))) {
        gate = null;
        return later(REGATE_MS);
    }
    const key = own.key();
    if (key === null) return;
    toServer({ type: 'snapshot', dump: own.snapshot(), key });
    post({ type: 'gated' });
}

/** Runs the probes asked for, a few at a time between looks at the messages. */
async function probe(): Promise<void> {
    if (working) return;
    working = true;
    try {
        for (;;) {
            const g = gate;
            const a = asked;
            if (g === null || a === null || !g.ready || a.next >= a.msg.probes.length) return;
            for (const until = performance.now() + PROBES_MS; performance.now() < until;) {
                const index = a.next;
                const p = a.msg.probes[index];
                if (p === undefined) break;
                a.next++;
                if ((p.variant === 'L1' || p.variant === 'L2') && a.ok.has(p.name)) {
                    toServer({ type: 'answer', key: a.msg.key, index, answer: null });
                    continue;
                }
                const r = watched(PROBE_LATE_MS, () => g.probe(p.call, PROBE_MS));
                if (r.ok) a.ok.add(p.name);
                toServer({ type: 'answer', key: a.msg.key, index, answer: { name: p.name, variant: p.variant, ok: r.ok, defined: r.defined } });
            }
            // oxlint-disable-next-line no-await-in-loop -- probes run a few at a time, with the messages in between
            await turn();
        }
    } finally {
        working = false;
    }
}

function fromServer(m: ToProbes): void {
    if (m.type !== 'probe' || gate?.ready !== true || gate.key()?.id !== m.key) return;
    asked = { msg: m, next: m.from, ok: new Set(m.ok) };
    void probe();
}

function files(m: Extract<ToProbeWorker, { type: 'files' }>): void {
    for (const [path, contents] of m.changes) {
        if (contents === null) sources.delete(path);
        else sources.set(path, typeof contents === 'string' ? encoder.encode(contents) : contents);
    }
    const first = root === '';
    // An edit after what the preamble read keeps the gate (and the server's key holds too), or lets it go on.
    if (m.root === root && gate?.fits(new Map(sources)) === true) return;
    root = m.root;
    gate = null;
    asked = null;
    later(first ? 0 : REGATE_MS);
}

/** Runs the preamble again in `ms` milliseconds, unless an edit comes first. */
function later(ms: number): void {
    clearTimeout(timer);
    timer = self.setTimeout(() => void regate(), ms);
}

self.addEventListener('message', (e: MessageEvent<ToProbeWorker>) => {
    const m = e.data;
    if (m.type === 'start') {
        server = m.port;
        beat = new Float64Array(m.beat);
        server.addEventListener('message', (f: MessageEvent<ToProbes>) => fromServer(f.data));
        server.start();
    } else files(m);
});

void (async () => {
    const layout = PDFTEX_LAYOUTS[PDFTEX_BUILD];
    if (layout === undefined) return post({ type: 'unavailable', detail: `no layout of pdfTeX ${PDFTEX_BUILD}` });
    try {
        const [module, format, tree] = await Promise.all([
            compile(pdftexUrl('pdftex.wasm')),
            download(pdftexUrl(FORMAT_FILE)),
            texLive(path => {
                const rel = path.slice(ROOT.length + 1);
                return ahead.take(rel) ?? fetchTexLive(rel);
            }),
        ]);
        engine = {
            gate: { build: PDFTEX_BUILD, layout, tree: treeWith(tree, new Map([[PDFLATEX_FORMAT, format]])), program: program('pdftex'), format: PDFLATEX_FORMAT },
            machine: new Machine(module),
            texLive: tree,
        };
        if (gate === null) await regate();
    } catch (e) {
        post({ type: 'unavailable', detail: e instanceof Error ? e.message : String(e) });
    }
})();

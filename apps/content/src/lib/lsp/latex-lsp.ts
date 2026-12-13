/** The LaTeX language server (packages/latex-lsp) driven as its WebAssembly module expects (the module's contract is
 *  in packages/latex-lsp/src/driver.rs): the project and the package data through `lsp_host`, JSON-RPC through
 *  `lsp_message`, idle time through `lsp_idle`, every call on one thread and never nested.
 *
 *  `LatexServer` is the whole driver except scheduling: the worker (latex-lsp-worker.ts) calls `step` again after
 *  yielding to its event loop for as long as `step` says there is more to do. It keeps what a new instance needs, the
 *  project's files and the editor's open documents, so that it can start one after a trap (a panic, or memory past the
 *  module's maximum) and replay the editor's state, and when the file the engine compiles changes. A trap ends an
 *  instance for good. The text that caused it causes it again, so the state is replayed once: a second trap before the
 *  editor's text changes, or more than `MAX_RESTARTS` restarts, stops the server for good (`onStopped`). */

/** What lsp.wasm exports. */
export interface LspExports {
    readonly memory: WebAssembly.Memory;
    lsp_alloc(len: number): number;
    lsp_host(ptr: number, len: number): void;
    lsp_message(ptr: number, len: number): void;
    lsp_idle(budget: number): number;
    lsp_out_ptr(): number;
    lsp_out_len(): number;
}

/** A JSON-RPC message. */
export interface Rpc {
    readonly jsonrpc?: '2.0';
    readonly id?: number | string | null;
    readonly method?: string;
    readonly params?: unknown;
    readonly result?: unknown;
    readonly error?: { readonly code: number; readonly message: string };
}

/** A change of a project file, as the server's host takes it (`host::FileChange`): its new text, a file that is not
 *  text (an image), or a file gone. */
export type FileChange = { readonly text: readonly [string, string] } | { readonly other: string } | { readonly gone: string };

/** The key of a snapshot, as the server takes it (`core::SnapshotKey`): every file of the project the gate read, with
 *  the text it read from the file's start and whether that is the whole file; the paths it was told are not there, and
 *  those it was told are there without reading them. `id` names the snapshot. */
export interface SnapshotKey {
    readonly id: string;
    readonly main: string;
    readonly files: readonly (readonly [path: string, text: string, whole: boolean])[];
    readonly absent: readonly string[];
    readonly present: readonly string[];
}

/** A call the server asks for (`probes::Probe`), and what it did (`probes::Answer`). */
export interface Probe {
    readonly name: string;
    readonly variant: string;
    readonly call: string;
}
export interface Answer {
    readonly name: string;
    readonly variant: string;
    readonly ok: boolean;
    readonly defined: readonly string[];
}

/** What the worker is told. `project` starts the server (and starts it again for a new project); `main` is the file
 *  the engine compiles (null: the server's own choice); `rpc` is a message from the editor; `snapshot` is the engine's
 *  names at `\begin{document}` with their key (null: none, for another engine); `probed` answers the document probes
 *  the server asked for in the snapshot of key `key` (`papers/probe`). */
export type WorkerInput =
    | { readonly kind: 'project'; readonly texts: readonly (readonly [string, string])[]; readonly paths: readonly string[]; readonly main: string | null }
    | { readonly kind: 'files'; readonly changes: readonly FileChange[] }
    | { readonly kind: 'main'; readonly main: string | null }
    | { readonly kind: 'rpc'; readonly message: Rpc }
    | { readonly kind: 'snapshot'; readonly snapshot: { readonly dump: string; readonly key: SnapshotKey } | null }
    | { readonly kind: 'probed'; readonly key: string; readonly answers: readonly Answer[] };

/** Restarts after traps, at most, in the life of one `LatexServer`. */
export const MAX_RESTARTS = 10;

/** Idle work per `lsp_idle` call, in the server's work units: adapted so that a call takes about 4 to 16 ms. */
const BUDGET = { start: 30_000, min: 1_000, max: 1 << 20 };

/** The files the server reads as text (`core::is_source`, and databases); every other file reaches it as a path. */
export function isServerText(path: string): boolean {
    return /\.(tex|sty|cls|ltx|bbl|tikz|pgf|bib)$/.test(path);
}

interface LspPosition {
    readonly line: number;
    readonly character: number;
}

/** The UTF-16 offset of `p` in `text`: a line past the end is the end, a character past a line's end is that end, as
 *  the server reads positions. */
export function offsetAt(text: string, p: LspPosition): number {
    let at = 0;
    for (let line = 0; line < p.line; line++) {
        const nl = text.indexOf('\n', at);
        if (nl < 0) return text.length;
        at = nl + 1;
    }
    const nl = text.indexOf('\n', at);
    return Math.min(at + Math.max(0, p.character), nl < 0 ? text.length : nl);
}

/** `text` after one `contentChanges` entry of `didChange`: a range replaced, or the whole text without a range. */
export function applyChange(text: string, change: { readonly range?: { readonly start: LspPosition; readonly end: LspPosition }; readonly text: string }): string {
    if (change.range === undefined) return change.text;
    const a = offsetAt(text, change.range.start);
    const z = Math.max(a, offsetAt(text, change.range.end));
    return text.slice(0, a) + change.text + text.slice(z);
}

interface Document {
    readonly languageId: string;
    version: number;
    text: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const REPLAY_ID = 'latex-lsp/replay';
/** The editor's messages that a new instance gets as the state they made (`#start`). */
const STATE = new Set(['initialize', 'initialized', 'textDocument/didOpen', 'textDocument/didChange', 'textDocument/didClose']);

export class LatexServer {
    #wasm: LspExports | null = null;
    /** The project as the frame last said: texts of the files the server reads, the other paths, the main file. */
    readonly #texts = new Map<string, string>();
    readonly #paths = new Set<string>();
    #main: string | null = null;
    /** The engine's snapshot and the answers of its probes, as the host last said: a new instance is told them too. */
    #snapshot: { readonly dump: string; readonly key: SnapshotKey } | null = null;
    #probed: { readonly key: string; readonly answers: readonly Answer[] } | null = null;
    #started = false;
    /** The editor's `initialize` parameters, once sent, and its open documents by URI. */
    #initialize: unknown = undefined;
    #initialized = false;
    readonly #documents = new Map<string, Document>();
    /** Messages from the editor not passed yet: one batch for the next `step`. */
    #queue: Rpc[] = [];
    #idle = false;
    #budget = BUDGET.start;
    /** Counts changes of the text the server reads, to tell whether a restart would replay new text. */
    #generation = 0;
    #restartedAt = -1;
    #restarts = 0;
    #stopped: string | null = null;

    /** Precondition: `instantiate` gives a fresh instance of lsp.wasm each call; `packageData` is the server's package
     *  data (a JSON array of contracts). `post` receives every message for the editor, in order; `onStopped` hears once
     *  that the server stopped for good, and why. `now` is a clock in milliseconds. */
    readonly #instantiate: () => LspExports;
    readonly #packageData: Uint8Array;
    readonly #post: (m: Rpc) => void;
    readonly #onStopped: (detail: string) => void;
    readonly #now: () => number;

    constructor(instantiate: () => LspExports, packageData: Uint8Array, post: (m: Rpc) => void, onStopped: (detail: string) => void, now: () => number = () => performance.now()) {
        this.#instantiate = instantiate;
        this.#packageData = packageData;
        this.#post = post;
        this.#onStopped = onStopped;
        this.#now = now;
    }

    /** Whether the server was started and has not stopped. */
    get running(): boolean {
        return this.#wasm !== null;
    }

    /** Takes what the frame says. Promise: nothing reaches the instance until the next `step`, except a new project
     *  or main file, which starts a new instance at once. */
    receive(m: WorkerInput): void {
        if (this.#stopped !== null) {
            if (m.kind === 'rpc' && m.message.id !== undefined && m.message.method !== undefined) this.#post(failure(m.message.id, this.#stopped));
            return;
        }
        switch (m.kind) {
            case 'project':
                this.#texts.clear();
                this.#paths.clear();
                for (const [path, text] of m.texts) this.#texts.set(path, text);
                for (const path of m.paths) this.#paths.add(path);
                this.#main = m.main;
                this.#generation++;
                this.#start(false);
                return;
            case 'main':
                if (m.main === this.#main) return;
                this.#main = m.main;
                if (this.#started) this.#start(false);
                return;
            case 'files':
                for (const c of m.changes) {
                    if ('text' in c) {
                        this.#paths.delete(c.text[0]);
                        this.#texts.set(c.text[0], c.text[1]);
                    } else {
                        const path = 'other' in c ? c.other : c.gone;
                        this.#texts.delete(path);
                        if ('other' in c) this.#paths.add(path);
                        else this.#paths.delete(path);
                    }
                }
                this.#generation++;
                if (this.#wasm !== null) this.#call('lsp_host', { kind: 'Files', changes: m.changes }, []);
                return;
            case 'rpc':
                this.#track(m.message);
                this.#queue.push(m.message);
                return;
            case 'snapshot':
                this.#snapshot = m.snapshot;
                this.#probed = null;
                if (this.#wasm !== null) this.#call('lsp_host', snapshotMessage(m.snapshot), []);
                return;
            case 'probed':
                this.#probed = { key: m.key, answers: m.answers };
                if (this.#wasm !== null) this.#call('lsp_host', { kind: 'Probed', key: m.key, answers: m.answers }, []);
                return;
        }
    }

    /** Does one piece of work: the queued messages as one batch, else a slice of idle work. Returns whether there is
     *  more to do. Before the project has come, messages wait. */
    step(): boolean {
        if (this.#wasm === null) return false;
        if (this.#queue.length > 0) {
            const batch = this.#queue;
            this.#queue = [];
            this.#call('lsp_message', batch, batch);
            this.#idle = true;
        } else if (this.#idle) {
            const t = this.#now();
            const wasm = this.#wasm;
            let more = 0;
            try {
                more = wasm.lsp_idle(this.#budget);
            } catch (e) {
                this.#trapped(e, []);
                return this.#wasm !== null;
            }
            const ms = this.#now() - t;
            this.#deliver(read(wasm));
            if (ms > 16) this.#budget = Math.max(BUDGET.min, this.#budget >> 1);
            else if (ms < 4) this.#budget = Math.min(BUDGET.max, this.#budget * 2);
            this.#idle = more === 1;
        }
        return this.#wasm !== null && (this.#queue.length > 0 || this.#idle);
    }

    /** Keeps the editor's state that a new instance needs: `initialize`, and each open document's text and version. */
    #track(m: Rpc): void {
        const p = (m.params ?? {}) as {
            textDocument?: { uri?: string; languageId?: string; version?: number; text?: string };
            contentChanges?: { range?: { start: LspPosition; end: LspPosition }; text: string }[];
        };
        const uri = p.textDocument?.uri ?? '';
        switch (m.method) {
            case 'initialize':
                this.#initialize = m.params;
                return;
            case 'initialized':
                this.#initialized = true;
                return;
            case 'textDocument/didOpen':
                this.#documents.set(uri, { languageId: p.textDocument?.languageId ?? 'latex', version: p.textDocument?.version ?? 0, text: p.textDocument?.text ?? '' });
                this.#generation++;
                return;
            case 'textDocument/didChange': {
                const d = this.#documents.get(uri);
                if (d === undefined) return;
                for (const c of p.contentChanges ?? []) d.text = applyChange(d.text, c);
                d.version = p.textDocument?.version ?? d.version + 1;
                this.#generation++;
                return;
            }
            case 'textDocument/didClose':
                this.#documents.delete(uri);
                this.#generation++;
                return;
        }
    }

    /** A new instance with the project, and the editor's state replayed when it had started one. `afterTrap`: the
     *  instance replaced ended in a trap. */
    #start(afterTrap: boolean): void {
        if (afterTrap) {
            this.#restartedAt = this.#generation;
            this.#restarts++;
        }
        let wasm: LspExports;
        try {
            wasm = this.#instantiate();
        } catch (e) {
            return this.#stop(`the LaTeX server could not start: ${message(e)}`);
        }
        this.#wasm = wasm;
        const head = encoder.encode(
            `{"kind":"Start","files":${JSON.stringify([...this.#texts])},"paths":${JSON.stringify([...this.#paths])},"main":${JSON.stringify(this.#main)},"contracts":`,
        );
        const bytes = new Uint8Array(head.length + this.#packageData.length + 1);
        bytes.set(head);
        bytes.set(this.#packageData, head.length);
        bytes[bytes.length - 1] = 0x7d; // }
        const opened = this.#callBytes('lsp_host', bytes, []);
        if (opened === null) return;
        const failed = opened.find(m => m.method === 'window/logMessage' && field(m.params, 'type') === 1);
        if (failed !== undefined) return this.#stop(said(failed));
        this.#started = true;
        if (this.#snapshot !== null) this.#call('lsp_host', snapshotMessage(this.#snapshot), []);
        if (this.#probed !== null) this.#call('lsp_host', { kind: 'Probed', key: this.#probed.key, answers: this.#probed.answers }, []);
        if (this.#wasm !== wasm) return;
        // The editor's state as one batch: its initialize (the editor's own while it waits in the queue, else again
        // with an id whose answer is not passed on), initialized, every open document as it is now, then the rest of
        // the queue. The queue's document notifications are in that state already.
        const queued = this.#queue;
        this.#queue = [];
        if (this.#initialize === undefined) {
            this.#queue = queued;
            return;
        }
        const batch: Rpc[] = [queued.find(m => m.method === 'initialize') ?? { jsonrpc: '2.0', id: REPLAY_ID, method: 'initialize', params: this.#initialize }];
        if (this.#initialized) batch.push({ jsonrpc: '2.0', method: 'initialized', params: {} });
        for (const [uri, d] of this.#documents)
            batch.push({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: d.languageId, version: d.version, text: d.text } } });
        batch.push(...queued.filter(m => !STATE.has(m.method ?? '')));
        this.#call('lsp_message', batch, batch);
        this.#idle = true;
    }

    /** Calls `fn` with `value` as JSON; see `#callBytes`. */
    #call(fn: 'lsp_host' | 'lsp_message', value: unknown, batch: readonly Rpc[]): void {
        this.#callBytes(fn, encoder.encode(JSON.stringify(value)), batch);
    }

    /** Calls `fn` with `bytes` and delivers its answer; returns the answer, or null after a trap (the requests of
     *  `batch`, the messages it held, are then answered with an error). */
    #callBytes(fn: 'lsp_host' | 'lsp_message', bytes: Uint8Array, batch: readonly Rpc[]): Rpc[] | null {
        const wasm = this.#wasm;
        if (wasm === null) return null;
        try {
            const at = wasm.lsp_alloc(bytes.length);
            new Uint8Array(wasm.memory.buffer, at, bytes.length).set(bytes);
            wasm[fn](at, bytes.length);
        } catch (e) {
            this.#trapped(e, batch);
            return null;
        }
        const out = read(wasm);
        this.#deliver(out);
        return out;
    }

    #deliver(out: readonly Rpc[]): void {
        for (const m of out) if (m.id !== REPLAY_ID) this.#post(m);
    }

    /** The instance trapped: it is dropped, the requests it held are answered with an error, and a new one replays the
     *  editor's state, unless that state is the one replayed at the last restart. */
    #trapped(e: unknown, batch: readonly Rpc[]): void {
        const wasm = this.#wasm;
        this.#wasm = null;
        this.#idle = false;
        // A panic's message, which the module left as a window/logMessage; nothing for other traps.
        let last = '';
        try {
            if (wasm !== null && wasm.lsp_out_len() > 0) {
                const out = read(wasm);
                this.#deliver(out);
                last = out.map(said).join(' ');
            }
        } catch {
            // Nothing readable.
        }
        const detail = last || `the LaTeX server stopped: ${message(e)}`;
        for (const m of batch) if (m.id !== undefined && m.method !== undefined) this.#post(failure(m.id, detail));
        if (this.#generation === this.#restartedAt || this.#restarts >= MAX_RESTARTS) return this.#stop(detail);
        this.#start(true);
    }

    #stop(detail: string): void {
        this.#wasm = null;
        this.#idle = false;
        if (this.#stopped !== null) return;
        this.#stopped = detail;
        for (const m of this.#queue.splice(0)) if (m.id !== undefined && m.method !== undefined) this.#post(failure(m.id, detail));
        this.#onStopped(detail);
    }
}

/** The host message of a snapshot (`HostMessage::Snapshot`); none is an empty one, which reports nothing. */
function snapshotMessage(snapshot: { readonly dump: string; readonly key: SnapshotKey } | null): unknown {
    return { kind: 'Snapshot', snapshot: snapshot?.dump ?? '', key: snapshot?.key ?? { id: '', main: '' } };
}

/** lsp.wasm's exports, from an instance of it. Throws when `instance` is not of lsp.wasm. */
export function lspExports(instance: WebAssembly.Instance): LspExports {
    const x = instance.exports;
    const fns = ['lsp_alloc', 'lsp_host', 'lsp_message', 'lsp_idle', 'lsp_out_ptr', 'lsp_out_len'];
    const is = (e: WebAssembly.Exports): e is WebAssembly.Exports & LspExports => e['memory'] instanceof WebAssembly.Memory && fns.every(f => typeof e[f] === 'function');
    if (!is(x)) throw new Error('not the LaTeX server: its exports differ');
    return x;
}

/** Whether `x` is a JSON-RPC message, as far as the driver reads one. */
function isRpc(x: unknown): x is Rpc {
    if (typeof x !== 'object' || x === null) return false;
    const id = field(x, 'id');
    const method = field(x, 'method');
    return (id === undefined || id === null || typeof id === 'number' || typeof id === 'string') && (method === undefined || typeof method === 'string');
}

/** `x[key]` when `x` is an object, else undefined. */
export function field(x: unknown, key: string): unknown {
    return typeof x === 'object' && x !== null ? (Object.getOwnPropertyDescriptor(x, key)?.value as unknown) : undefined;
}

/** What a `window/logMessage` says, or nothing. */
function said(m: Rpc): string {
    const text = field(m.params, 'message');
    return typeof text === 'string' ? text : '';
}

/** The messages the last call of `wasm` answered. */
function read(wasm: LspExports): Rpc[] {
    const bytes = new Uint8Array(wasm.memory.buffer, wasm.lsp_out_ptr(), wasm.lsp_out_len());
    if (bytes.length === 0) return [];
    const out: unknown = JSON.parse(decoder.decode(bytes));
    return Array.isArray(out) ? out.filter(isRpc) : [];
}

function failure(id: number | string | null, detail: string): Rpc {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: detail } };
}

function message(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

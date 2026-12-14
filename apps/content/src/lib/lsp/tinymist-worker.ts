/// <reference lib="webworker" />
import init, { ProxyContext, TinymistLanguageServer } from './vendor/tinymist/tinymist.js';
import { LspPackages, type PackageSpec } from './typst-packages.ts';

/** tinymist, the Typst language server, in a worker of the content frame: its official web build driven the way its
 *  VS Code web worker drives it (editors/vscode/src/web/server.ts at v0.15.12). JSON-RPC messages come and go as plain
 *  objects over `postMessage`; the frame relays them to and from the editor.
 *
 *  The server's own requests (configuration, workspace edits) go out with its ids, and their responses come back to
 *  `on_response`. Events the server queues while handling a message are run after the reply is sent, as upstream does.
 *
 *  Typst Universe packages come from the content origin, as the compiler's do (`LspPackages`). The server reads files by
 *  asking to watch them; its asks for package files are answered here, and only those for the project's files go to the
 *  app. A package's files are all given to the server once it has resolved the package, rather than one by one as it
 *  asks for them (each ask comes only after the last answer, and with a check of the paper between). */

declare const self: DedicatedWorkerGlobalScope;

interface Rpc {
    readonly jsonrpc?: '2.0';
    readonly id?: number | string;
    readonly method?: string;
    readonly params?: unknown;
    readonly result?: unknown;
    readonly error?: unknown;
}

import { ASSETS } from '#lib/asset-path.ts';

const WASM = `${ASSETS}/engine/tinymist/tinymist_bg.wasm`;

/** To the frame. A worker's postMessage takes no target origin (the rule is for windows). */
function post(message: unknown): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    self.postMessage(message);
}

let server: TinymistLanguageServer | null = null;
const events: number[] = [];
const pending: Rpc[] = [];
const packages = new LspPackages();

/** Gives the server `files` as a change, as the app gives it the project's (lib/lsp/tinymist.ts in the app). */
function change(s: TinymistLanguageServer, files: ReturnType<LspPackages['fresh']>): void {
    if (files.length > 0) void Promise.resolve(s.on_request('tinymist/fsChange', { inserts: files, removes: [], isSync: false })).catch(() => undefined);
}

/** Runs the events the server queued, and gives it the files of packages it resolved meanwhile, until there are none. */
function drain(): void {
    const s = server;
    if (s === null) return;
    for (;;) {
        if (events.length > 0) for (const e of events.splice(0)) s.on_event(e);
        else {
            const files = packages.fresh();
            if (files.length === 0) return;
            change(s, files);
        }
    }
}

/** A request from the server: to the frame, except the package files of a watch request, which are answered here once
 *  the server's current call has returned (it cannot be called into from inside one). */
function serverRequest(r: { id: number; method: string; params: unknown }): void {
    if (r.method !== 'tinymist/fs/watch') return post({ jsonrpc: '2.0', id: r.id, method: r.method, params: r.params });
    const { local, rest } = packages.watch(r.params);
    if (rest !== null) post({ jsonrpc: '2.0', id: r.id, method: r.method, params: rest });
    queueMicrotask(() => {
        const s = server;
        if (s === null) return;
        if (rest === null) s.on_response({ id: r.id, result: null });
        change(s, local);
        drain();
    });
}

function isErrorShape(x: unknown): x is { code: number; message: string } {
    return typeof x === 'object' && x !== null && 'code' in x && 'message' in x && !('result' in x);
}

async function handle(m: Rpc): Promise<void> {
    const s = server;
    if (s === null) return void pending.push(m);
    if (m.method !== undefined && m.id !== undefined) {
        let result: unknown;
        try {
            result = await Promise.resolve(s.on_request(m.method, m.params ?? null));
        } catch (e) {
            post({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(e) } });
            drain();
            return;
        }
        // Upstream returns an error object instead of throwing; an LSP result is never shaped like one.
        if (isErrorShape(result)) post({ jsonrpc: '2.0', id: m.id, error: result });
        else post({ jsonrpc: '2.0', id: m.id, result: result ?? null });
        drain();
        return;
    }
    if (m.method !== undefined) {
        s.on_notification(m.method, m.params ?? null);
        drain();
        return;
    }
    if (m.id !== undefined) {
        s.on_response(m.error === undefined ? { id: m.id, result: m.result ?? null } : { id: m.id, error: m.error });
        drain();
    }
}

self.addEventListener('message', (e: MessageEvent<Rpc>) => void handle(e.data));

void (async () => {
    const t0 = performance.now();
    try {
        // Fetched first, so a missing file is reported with its HTTP status rather than as a WebAssembly error.
        const wasm = await fetch(WASM);
        if (!wasm.ok) throw new Error(`assets missing: ${WASM} answered HTTP ${wasm.status}`);
        await init({ module_or_path: wasm });
        const untar = new ProxyContext(null);
        server = new TinymistLanguageServer({
            sendEvent: (event: number): void => void events.push(event),
            sendRequest: serverRequest,
            sendNotification: (n: { method: string; params: unknown }): void => post({ jsonrpc: '2.0', method: n.method, params: n.params }),
            resolveFn: (spec: PackageSpec): string | undefined => {
                // Its files go to the server once this call into it has returned.
                queueMicrotask(drain);
                return packages.resolve(spec, (archive, entry) => untar.untar(archive, entry));
            },
        });
        post({ ready: true, ms: Math.round(performance.now() - t0), version: TinymistLanguageServer.version() });
        for (const m of pending.splice(0)) await handle(m);
    } catch (e) {
        post({ failed: e instanceof Error ? e.message : String(e) });
    }
})();

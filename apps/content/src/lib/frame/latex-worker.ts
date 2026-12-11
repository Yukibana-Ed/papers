/// <reference lib="webworker" />
import { Latex, RemoteTree, treeWith, type Flavor, type Project, type Tree } from '@yukibana/papers-tex-engine';
import type { FileContents } from '@yukibana/papers-frame-protocol';
import { FORMAT_FILE, FORMAT_PATH, pdftexUrl, TL_FILE_PATH, TL_FILE_TIME } from '#lib/pdftex-assets.ts';
import { FONT_INDEX_FILE, FONT_INDEX_PATH, XE_FORMAT_FILE, XE_FORMAT_PATH, xetexUrl } from '#lib/xetex-assets.ts';
import { FONT_NAMES_FILE, FONT_NAMES_PATH, LUA_FORMAT_FILE, LUA_FORMAT_PATH, LUAOTFLOAD_CONF, LUAOTFLOAD_CONF_PATH, luatexUrl } from '#lib/luatex-assets.ts';
import recorded from '#lib/tl-follows.json' with { type: 'json' };
import type { FromLatexWorker, ToLatexWorker } from './latex-messages.ts';
import { aheadFor, type Follows } from './tl-ahead.ts';

/** Our pdfTeX, LuaTeX and XeTeX in a worker of the content frame, keeping the project's LaTeX document built: after
 *  each change, the passes go on from the last snapshot the change did not reach (packages/tex-engine), and each
 *  finished pass is sent to the frame. LuaTeX, its format and the database of TeX Live's fonts are fetched for the
 *  first LuaLaTeX build; XeTeX, xdvipdfmx, XeTeX's format and its index of TeX Live's fonts for the first XeLaTeX
 *  build.
 *
 *  The engine sees a TeX Live installation at `/texlive`: its file database comes with the engine, and each file is
 *  fetched from the store the first time a run reads it, with a synchronous request (the engine cannot wait otherwise),
 *  which the browser's cache answers from then on. The files that loading the project's class and packages is known
 *  to read (tl-ahead.ts) are fetched together before that, while the engine itself loads. */

declare const self: DedicatedWorkerGlobalScope;

/** Where the engine has TeX Live. */
const ROOT = '/texlive';
/** Milliseconds the engine works before the worker looks for a newer message. */
const SLICE_MS = 40;

/** To the frame. A worker's postMessage takes no target origin (the rule is for windows). */
function post(message: FromLatexWorker, transfer: Transferable[] = []): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    self.postMessage(message, transfer);
}

async function download(url: string): Promise<Uint8Array> {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url.slice(url.lastIndexOf('/') + 1)}: HTTP ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
}

async function compile(url: string): Promise<WebAssembly.Module> {
    const r = await fetch(url);
    const file = url.slice(url.lastIndexOf('/') + 1, url.indexOf('?') < 0 ? url.length : url.indexOf('?'));
    if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
    return WebAssembly.compileStreaming(r);
}

/** The file TeX Live has at `path`, fetched now. Throws when the store does not answer with it. */
function fetchNow(path: string): Uint8Array {
    const rel = path.slice(ROOT.length + 1);
    const early = came.get(rel);
    if (early !== undefined) return early;
    const request = new XMLHttpRequest();
    request.open('GET', `${TL_FILE_PATH}${rel.split('/').map(encodeURIComponent).join('/')}`, false);
    request.responseType = 'arraybuffer';
    request.send();
    const body: unknown = request.response;
    if (request.status !== 200 || !(body instanceof ArrayBuffer)) throw new Error(`TeX Live's ${rel}: HTTP ${request.status}`);
    // Only a file that came is worth fetching ahead next time.
    fetchedNow.add(rel);
    return new Uint8Array(body);
}

const FOLLOWS: Follows = recorded;
/** The TeX Live files fetched one at a time (`fetchNow`), from TeX Live's root: the app keeps them for a first build
 *  elsewhere to fetch ahead. */
const fetchedNow = new Set<string>();
/** pdfTeX's map of fonts to their files, from TeX Live's root. */
const FONT_MAP = 'texmf-var/fonts/map/pdftex/updmap/pdftex.map';
/** How many requests for files ahead are in flight at most. */
const AHEAD_AT_ONCE = 32;

/** The files fetched ahead, by path from TeX Live's root, each asked for once: its bytes, or null when the request
 *  failed (the engine then asks for it itself). */
const ahead = new Map<string, Promise<Uint8Array | null>>();
/** Those of them that have come, for `fetchNow` to take while the tree is not given them yet. */
const came = new Map<string, Uint8Array>();
/** Those of them the tree was not given yet. */
const ungiven = new Set<string>();
const queue: (() => Promise<void>)[] = [];
let flying = 0;

function pump(): void {
    while (flying < AHEAD_AT_ONCE) {
        const next = queue.shift();
        if (next === undefined) return;
        flying++;
        void next().finally(() => {
            flying--;
            pump();
        });
    }
}

/** Starts fetching the files that loading the classes and packages named in the document of `root` reads, apart from
 *  those already asked for. */
function fetchAhead(root: string): void {
    const texts = new Map<string, string>();
    for (const [path, bytes] of sources) if (/\.(tex|cls|sty|ltx)$/i.test(path)) texts.set(path, decoder.decode(bytes));
    fetchAll(aheadFor(root, texts, FOLLOWS));
}

/** Starts fetching `paths` (from TeX Live's root), apart from those already asked for. */
function fetchAll(paths: Iterable<string>): void {
    for (const path of new Set(paths)) {
        if (ahead.has(path)) continue;
        ungiven.add(path);
        ahead.set(
            path,
            new Promise(resolve => {
                queue.push(async () => {
                    try {
                        const bytes = await download(`${TL_FILE_PATH}${path.split('/').map(encodeURIComponent).join('/')}`);
                        came.set(path, bytes);
                        resolve(bytes);
                    } catch {
                        resolve(null);
                    }
                });
            }),
        );
    }
    pump();
}

/** Gives `tree` every file fetched ahead that it does not have, once those asked for so far have all come. */
async function giveAhead(tree: RemoteTree): Promise<void> {
    const paths = [...ungiven];
    const fetched = await Promise.all(paths.map(p => ahead.get(p) ?? Promise.resolve(null)));
    paths.forEach((path, i) => {
        ungiven.delete(path);
        came.delete(path);
        const bytes = fetched[i];
        if (bytes !== null && bytes !== undefined && tree.wants(`${ROOT}/${path}`)) tree.give(`${ROOT}/${path}`, bytes);
    });
}

/** What every flavor runs with: BibTeX, and TeX Live with its file database. */
interface Engine {
    readonly bibtex: WebAssembly.Module;
    readonly tree: RemoteTree;
}

async function load(): Promise<Engine> {
    const [bibtex, dist, variable, cnf, map] = await Promise.all([
        compile(pdftexUrl('bibtex8.wasm')),
        download(`${TL_FILE_PATH}texmf-dist/ls-R`),
        download(`${TL_FILE_PATH}texmf-var/ls-R`),
        download(`${TL_FILE_PATH}texmf-dist/web2c/texmf.cnf`),
        // Every document with a page of text reads the fonts' map.
        download(`${TL_FILE_PATH}${FONT_MAP}`),
    ]);
    const tree = new RemoteTree(
        new Map([
            // Where an installation has its programs: kpathsea finds TeX Live from there.
            [`${ROOT}/bin/x86_64-linux/pdftex`, new Uint8Array(0)],
            [`${ROOT}/bin/x86_64-linux/bibtex8`, new Uint8Array(0)],
            [`${ROOT}/bin/x86_64-linux/luahbtex`, new Uint8Array(0)],
            [`${ROOT}/bin/x86_64-linux/xetex`, new Uint8Array(0)],
            [`${ROOT}/bin/x86_64-linux/xdvipdfmx`, new Uint8Array(0)],
            [`${ROOT}/texmf-dist/ls-R`, dist],
            [`${ROOT}/texmf-var/ls-R`, variable],
            [`${ROOT}/texmf-dist/web2c/texmf.cnf`, cnf],
            [`${ROOT}/${FONT_MAP}`, map],
        ]),
        fetchNow,
        { time: TL_FILE_TIME },
    );
    return { bibtex, tree };
}

/** The engine of a flavor and what it runs with: its format over the tree, and what its cache starts with. */
interface Flavored {
    readonly engine: WebAssembly.Module;
    readonly tree: Tree;
    readonly program: string;
    readonly format: string;
    readonly cache: Project;
    /** XeLaTeX's: xdvipdfmx, and the path of the index of fonts in the tree. */
    readonly xdvipdfmx?: WebAssembly.Module;
    readonly fontIndex?: string;
}

/** Downloads the engine of `flavor` and what it runs with; only the flavor a document asks for is downloaded. */
async function fetchFlavor(flavor: Flavor, tree: RemoteTree): Promise<Flavored> {
    if (flavor === 'pdflatex') {
        const [engine, format] = await Promise.all([compile(pdftexUrl('pdftex.wasm')), download(pdftexUrl(FORMAT_FILE))]);
        return {
            engine,
            tree: treeWith(tree, new Map([[`${ROOT}/${FORMAT_PATH}`, format]])),
            program: `${ROOT}/bin/x86_64-linux/pdftex`,
            format: `${ROOT}/${FORMAT_PATH}`,
            cache: new Map(),
        };
    }
    if (flavor === 'xelatex') {
        const [engine, xdvipdfmx, format, index] = await Promise.all([
            compile(xetexUrl('xetex.wasm')),
            compile(xetexUrl('xdvipdfmx.wasm')),
            download(xetexUrl(XE_FORMAT_FILE)),
            download(xetexUrl(FONT_INDEX_FILE)),
        ]);
        return {
            engine,
            xdvipdfmx,
            tree: treeWith(
                tree,
                new Map([
                    [`${ROOT}/${XE_FORMAT_PATH}`, format],
                    [`${ROOT}/${FONT_INDEX_PATH}`, index],
                ]),
            ),
            program: `${ROOT}/bin/x86_64-linux/xetex`,
            format: `${ROOT}/${XE_FORMAT_PATH}`,
            fontIndex: `${ROOT}/${FONT_INDEX_PATH}`,
            cache: new Map(),
        };
    }
    const [engine, format, names] = await Promise.all([compile(luatexUrl('luahbtex.wasm')), download(luatexUrl(LUA_FORMAT_FILE)), download(luatexUrl(FONT_NAMES_FILE))]);
    return {
        engine,
        tree: treeWith(tree, new Map([[`${ROOT}/${LUA_FORMAT_PATH}`, format]])),
        program: `${ROOT}/bin/x86_64-linux/luahbtex`,
        format: `${ROOT}/${LUA_FORMAT_PATH}`,
        cache: new Map([
            [FONT_NAMES_PATH, names],
            [LUAOTFLOAD_CONF_PATH, encoder.encode(LUAOTFLOAD_CONF)],
        ]),
    };
}

const flavors = new Map<Flavor, Promise<Flavored>>();

/** Loads the engine of `flavor`, once; a load that failed is tried again by the next build of that flavor. */
function loadFlavor(flavor: Flavor, tree: RemoteTree): Promise<Flavored> {
    let loading = flavors.get(flavor);
    if (loading === undefined) {
        loading = fetchFlavor(flavor, tree);
        flavors.set(flavor, loading);
        loading.catch(() => flavors.delete(flavor));
    }
    return loading;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The project as the frame last described it, with the bytes the engine is given for each file: a file that did not
 *  change keeps its array, which is how the engine knows at once. */
const sources = new Map<string, Uint8Array>();

let engine: Engine | null = null;
/** The document being built, and the builder of each flavor, with the local day it was made on: a document's `\today`
 *  is that day. */
let latex: Latex | null = null;
const builders = new Map<Flavor, { readonly latex: Latex; readonly day: string }>();
/** The build the engine works on, and whether the frame still wants it. */
let current = 0;
let wanted = false;
let working = false;
/** A build asked for before the engine was loaded. */
let waiting: Extract<ToLatexWorker, { type: 'build' }> | null = null;

function apply(changes: readonly (readonly [string, FileContents | null])[]): void {
    for (const [path, contents] of changes) {
        if (contents === null) sources.delete(path);
        else sources.set(path, typeof contents === 'string' ? encoder.encode(contents) : contents);
    }
}

/** A turn of the event loop, so that a message that came meanwhile is handled before the engine works on. */
const channel = new MessageChannel();
function turn(): Promise<void> {
    return new Promise(resolve => {
        channel.port1.addEventListener('message', () => resolve(), { once: true });
        channel.port1.start();
        channel.port2.postMessage(null);
    });
}

async function work(): Promise<void> {
    if (working) return;
    working = true;
    try {
        for (;;) {
            const engineNow = latex;
            if (!wanted || engineNow === null || !engineNow.working) return;
            const id = current;
            let finished: boolean;
            try {
                finished = engineNow.work(performance.now() + SLICE_MS);
            } catch (e) {
                // The run is over, and nothing of it is kept: the next build starts from the snapshots before it.
                wanted = false;
                post({ type: 'failed', id, message: e instanceof Error ? e.message : String(e) });
                return;
            }
            const result = engineNow.result;
            if (finished && result !== null) {
                const pdf = result.pdf;
                post(
                    {
                        type: 'pass',
                        id,
                        ok: result.ok,
                        pdf,
                        synctex: result.synctex === null ? null : decoder.decode(result.synctex),
                        log: result.log || result.terminal,
                        pass: result.pass,
                        settled: result.settled,
                        ms: result.ms,
                        fetched: [...fetchedNow],
                    },
                    pdf === null ? [] : [pdf.buffer],
                );
            }
            // oxlint-disable-next-line no-await-in-loop -- the engine works a slice at a time, with the messages in between
            await turn();
        }
    } finally {
        working = false;
    }
}

/** The build the frame asked for last, while its files ahead (and LuaTeX) are awaited. */
let preparing: { readonly id: number; readonly root: string; readonly flavor: Flavor } | null = null;
/** Whether `start` is waiting for files ahead. */
let starting = false;

function build(m: Extract<ToLatexWorker, { type: 'build' }>): void {
    apply(m.changes);
    fetchAhead(m.root);
    if (engine === null) {
        waiting = { ...m, changes: [] };
        return;
    }
    preparing = { id: m.id, root: m.root, flavor: m.flavor };
    // The engine may be at work on a text that is gone.
    wanted = false;
    if (!starting) void start(engine);
}

/** Starts the build asked for last, once the files fetched ahead for it are in the tree. */
async function start(loaded: Engine): Promise<void> {
    starting = true;
    try {
        // A build asked for meanwhile may name more: until nothing is left to give.
        // oxlint-disable-next-line no-await-in-loop -- each round waits for what the round before it left
        while (ungiven.size > 0) await giveAhead(loaded.tree);
    } finally {
        starting = false;
    }
    const asked = preparing;
    if (asked === null) return;
    let flavored: Flavored;
    try {
        flavored = await loadFlavor(asked.flavor, loaded.tree);
    } catch (e) {
        if (preparing === asked) {
            preparing = null;
            post({ type: 'unavailable', flavor: asked.flavor, detail: e instanceof Error ? e.message : String(e) });
        }
        return;
    }
    // A build asked for meanwhile is started by its own call.
    if (preparing !== asked) return;
    preparing = null;
    const today = new Date().toDateString();
    let builder = builders.get(asked.flavor);
    if (builder === undefined || builder.day !== today) {
        const now = new Date();
        const made = new Latex({
            flavor: asked.flavor,
            engine: flavored.engine,
            bibtex: loaded.bibtex,
            tree: flavored.tree,
            program: flavored.program,
            format: flavored.format,
            ...(flavored.xdvipdfmx === undefined ? {} : { xdvipdfmx: flavored.xdvipdfmx }),
            ...(flavored.fontIndex === undefined ? {} : { fontIndex: flavored.fontIndex }),
            time: Math.floor(now.getTime() / 1000),
            zone: -now.getTimezoneOffset() * 60,
            // What fonts the builder of the day before worked out is good today.
            cache: builder?.latex.cache ?? flavored.cache,
        });
        builder = { latex: made, day: today };
        builders.set(asked.flavor, builder);
    }
    latex = builder.latex;
    current = asked.id;
    wanted = true;
    const project: Project = new Map(sources);
    latex.set(project, asked.root);
    void work();
}

self.addEventListener('message', (e: MessageEvent<ToLatexWorker>) => {
    if (e.data.type === 'stop') {
        wanted = false;
        preparing = null;
    } else if (e.data.type === 'ahead') fetchAll(e.data.paths);
    else build(e.data);
});

const t0 = performance.now();
load().then(
    loaded => {
        engine = loaded;
        post({ type: 'ready', ms: Math.round(performance.now() - t0) });
        if (waiting !== null) build(waiting);
        waiting = null;
    },
    (e: unknown) => post({ type: 'unavailable', detail: e instanceof Error ? e.message : String(e) }),
);

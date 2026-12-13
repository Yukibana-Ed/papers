import { RemoteTree } from '@yukibana/papers-tex-engine';
import { FORMAT_PATH, TL_FILE_PATH, TL_FILE_TIME } from '#lib/pdftex-assets.ts';

/** TeX Live as the content frame's engines see it (latex-worker.ts, and the LaTeX server's probes): an installation at
 *  `ROOT` whose file database, configuration and font map come first, and every other file the first time a run reads
 *  it, from the store. */

/** Where the engines have TeX Live. */
export const ROOT = '/texlive';
/** pdfTeX's map of fonts to their files, from TeX Live's root. */
const FONT_MAP = 'texmf-var/fonts/map/pdftex/updmap/pdftex.map';
/** Where pdfLaTeX's format is in the tree. */
export const PDFLATEX_FORMAT = `${ROOT}/${FORMAT_PATH}`;

/** Where kpathsea takes the program `name` (pdftex, xetex, luahbtex, bibtex8, xdvipdfmx) to be: TeX Live is found from
 *  there. */
export function program(name: string): string {
    return `${ROOT}/bin/x86_64-linux/${name}`;
}

/** The bytes at `url`. Rejects when it does not answer with them. */
export async function download(url: string): Promise<Uint8Array> {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url.slice(url.lastIndexOf('/') + 1)}: HTTP ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
}

/** The WebAssembly module at `url`, compiled as it streams. Rejects when it does not answer with one. */
export async function compile(url: string): Promise<WebAssembly.Module> {
    const r = await fetch(url);
    const file = url.slice(url.lastIndexOf('/') + 1, url.indexOf('?') < 0 ? url.length : url.indexOf('?'));
    if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
    return WebAssembly.compileStreaming(r);
}

/** The file TeX Live has at `rel` (from its root), fetched now, with a synchronous request: an engine cannot wait
 *  otherwise. Only in a worker. Throws when the store does not answer with it. */
export function fetchTexLive(rel: string): Uint8Array {
    const request = new XMLHttpRequest();
    request.open('GET', `${TL_FILE_PATH}${rel.split('/').map(encodeURIComponent).join('/')}`, false);
    request.responseType = 'arraybuffer';
    request.send();
    const body: unknown = request.response;
    if (request.status !== 200 || !(body instanceof ArrayBuffer)) throw new Error(`TeX Live's ${rel}: HTTP ${request.status}`);
    return new Uint8Array(body);
}

/** TeX Live's tree, its file database, configuration and font map downloaded now; every other file is what `fetch`
 *  gives for its absolute path when a run first reads it. */
export async function texLive(fetch: (path: string) => Uint8Array): Promise<RemoteTree> {
    const [dist, variable, cnf, map] = await Promise.all([
        download(`${TL_FILE_PATH}texmf-dist/ls-R`),
        download(`${TL_FILE_PATH}texmf-var/ls-R`),
        download(`${TL_FILE_PATH}texmf-dist/web2c/texmf.cnf`),
        // Every document with a page of text reads the fonts' map.
        download(`${TL_FILE_PATH}${FONT_MAP}`),
    ]);
    return new RemoteTree(
        new Map([
            ...['pdftex', 'bibtex8', 'luahbtex', 'xetex', 'xdvipdfmx'].map((p): [string, Uint8Array] => [program(p), new Uint8Array(0)]),
            [`${ROOT}/texmf-dist/ls-R`, dist],
            [`${ROOT}/texmf-var/ls-R`, variable],
            [`${ROOT}/texmf-dist/web2c/texmf.cnf`, cnf],
            [`${ROOT}/${FONT_MAP}`, map],
        ]),
        fetch,
        { time: TL_FILE_TIME },
    );
}

/** How many requests for files ahead are in flight at most. */
const AHEAD_AT_ONCE = 32;

/** TeX Live's files fetched together ahead of a run (tl-ahead.ts names them), for a run to find in its tree instead of
 *  asking for each with a synchronous request when it reaches it. */
export class Ahead {
    /** Each file asked for, once, by path from TeX Live's root: its bytes, or null when the request failed. */
    readonly #asked = new Map<string, Promise<Uint8Array | null>>();
    /** Those that have come, until a tree is given them. */
    readonly #came = new Map<string, Uint8Array>();
    /** Those no tree was given yet. */
    readonly #ungiven = new Set<string>();
    readonly #queue: (() => Promise<void>)[] = [];
    #flying = 0;

    /** Whether some file asked for was not given to a tree yet. */
    get pending(): boolean {
        return this.#ungiven.size > 0;
    }

    /** Starts fetching `paths` (from TeX Live's root), apart from those already asked for. */
    fetch(paths: Iterable<string>): void {
        for (const path of new Set(paths)) {
            if (this.#asked.has(path)) continue;
            this.#ungiven.add(path);
            this.#asked.set(
                path,
                new Promise(resolve => {
                    this.#queue.push(async () => {
                        try {
                            const bytes = await download(`${TL_FILE_PATH}${path.split('/').map(encodeURIComponent).join('/')}`);
                            this.#came.set(path, bytes);
                            resolve(bytes);
                        } catch {
                            resolve(null);
                        }
                    });
                }),
            );
        }
        this.#pump();
    }

    /** The file at `path` (from TeX Live's root) if it has come and no tree was given it yet; else undefined. */
    take(path: string): Uint8Array | undefined {
        return this.#came.get(path);
    }

    /** Gives `tree` every file asked for that it was not given and wants, once those asked for so far have all come
     *  (or failed: the run then asks for those itself). */
    async give(tree: RemoteTree): Promise<void> {
        const paths = [...this.#ungiven];
        const fetched = await Promise.all(paths.map(p => this.#asked.get(p) ?? Promise.resolve(null)));
        paths.forEach((path, i) => {
            this.#ungiven.delete(path);
            this.#came.delete(path);
            const bytes = fetched[i];
            if (bytes !== null && bytes !== undefined && tree.wants(`${ROOT}/${path}`)) tree.give(`${ROOT}/${path}`, bytes);
        });
    }

    #pump(): void {
        while (this.#flying < AHEAD_AT_ONCE) {
            const next = this.#queue.shift();
            if (next === undefined) return;
            this.#flying++;
            void next().finally(() => {
                this.#flying--;
                this.#pump();
            });
        }
    }
}

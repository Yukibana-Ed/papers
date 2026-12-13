/** A LaTeX document kept built while its sources are edited: passes of pdfLaTeX, LuaLaTeX or XeLaTeX that go on from
 *  snapshots, BibTeX when the document asks for it, and passes again until nothing a pass reads has changed. */
import type { Project, Tree } from './files.ts';
import { Machine } from './memory.ts';
import { Run, type JobSettings } from './run.ts';
import { Session } from './session.ts';

/** The LaTeX a document is built with, named as its command is: pdfTeX's, LuaHBTeX's or XeTeX's. */
export type Flavor = 'pdflatex' | 'lualatex' | 'xelatex';

export interface LatexSettings {
    /** Default 'pdflatex'. */
    readonly flavor?: Flavor;
    /** The engine of `flavor` (pdfTeX of the pdftex-wasm package, LuaHBTeX of the luatex-wasm package, XeTeX of the
     *  xetex-wasm package) and, to make bibliographies, BibTeX (bibtex8 of the pdftex-wasm package): the modules,
     *  compiled. */
    readonly engine: WebAssembly.Module;
    readonly bibtex: WebAssembly.Module | null;
    /** For XeLaTeX, which writes XDV: xdvipdfmx of the xetex-wasm package, compiled, which makes the PDF of it, as the
     *  `xelatex` command has it made. Required for XeLaTeX. */
    readonly xdvipdfmx?: WebAssembly.Module;
    /** For XeLaTeX: the path, in `tree`, of the index of the installation's fonts that XeTeX finds fonts by name in
     *  (see the xetex-wasm package). Without one, fonts are found by file name only. */
    readonly fontIndex?: string;
    readonly tree: Tree;
    /** The path, in `tree`, that kpathsea takes the program to be at: its configuration is looked for from there. */
    readonly program: string;
    /** The path of the LaTeX format in `tree`, made by this engine. */
    readonly format: string;
    /** What LuaLaTeX starts with in its cache, by path in the cache: what an installation keeps there for every
     *  document (luaotfload's database of font names, at `luatex-cache/generic/names/`: without one the first pass
     *  reads every font of the installation to make it), luaotfload's configuration (`config/luaotfload/luaotfload.conf`:
     *  for an installation whose fonts are fetched, one that keeps luaotfload from reading every font again when a name
     *  is not in that database), and what earlier documents left there (`Latex.cache` then). */
    readonly cache?: Project;
    /** The time the document is told it is, in seconds since 1970, and how far its local time is ahead of UTC, in
     *  seconds. */
    readonly time: number;
    readonly zone: number;
    /** Milliseconds of engine time between snapshots. Default 30. */
    readonly snapshotEvery?: number;
    /** Bytes the snapshots may hold. Default 256 MiB. */
    readonly budget?: number;
    /** Passes at most for one state of the sources. Default 5. */
    readonly maxPasses?: number;
    readonly now?: () => number;
}

/** What the latest finished pass made. */
export interface LatexResult {
    /** The pass ended without an error and wrote a PDF. */
    readonly ok: boolean;
    readonly pdf: Uint8Array | null;
    /** The SyncTeX of `pdf`, as text. */
    readonly synctex: Uint8Array | null;
    readonly log: string;
    /** What the engine printed: all there is to go by when it could not start the job. */
    readonly terminal: string;
    /** BibTeX's log, when BibTeX ran for these sources. */
    readonly bibtexLog: string | null;
    /** Which pass of the current sources this is, from 1. */
    readonly pass: number;
    /** No further pass would change anything: this is the document. */
    readonly settled: boolean;
    /** Milliseconds of work since the sources were set. */
    readonly ms: number;
}

/** Where the project is in the engine's file system. */
const ROOT = '/project';
/** The directory of the project where LuaLaTeX keeps what it works out once (how each font it used is made up, which
 *  file has the font of a name): its files are generated like an .aux, but are good for every document. It is the
 *  installation's tree of a user's own generated files (TEXMFVAR), the one place outside the document's directory
 *  where LuaTeX lets its Lua libraries make directories. */
const CACHE_DIR = '.texmf-var';
const CACHE = `${ROOT}/${CACHE_DIR}`;
/** Outputs that no later pass reads. */
const FINAL = /\.(pdf|xdv|log|synctex|blg)$/;

const decoder = new TextDecoder();

function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
    if (a === undefined || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

/** What the engine of a flavor is told beyond its command line. LuaTeX's Lua libraries look for the program's
 *  directory on PATH, and keep their cache where TEXMFCACHE says; XeTeX finds fonts by name in FONTCONFIG_INDEX. */
function environment(flavor: Flavor, program: string, fontIndex?: string): Record<string, string> {
    if (flavor === 'lualatex') return { PATH: program.slice(0, program.lastIndexOf('/')) || '/', TEXMFVAR: CACHE, TEXMFCACHE: CACHE, XDG_CONFIG_HOME: `${CACHE}/config` };
    if (flavor === 'xelatex' && fontIndex !== undefined) return { FONTCONFIG_INDEX: fontIndex };
    return {};
}

/** The command line of a format's dump, after the program, as the installation's `fmtutil.cnf` has it. */
const DUMP: Readonly<Record<Flavor, readonly string[]>> = {
    pdflatex: ['-ini', '-jobname=pdflatex', '-progname=pdflatex', '-translate-file=cp227.tcx', '*pdflatex.ini'],
    lualatex: ['-ini', '-jobname=lualatex', '-progname=lualatex', 'lualatex.ini'],
    xelatex: ['-ini', '-jobname=xelatex', '-progname=xelatex', '-etex', 'xelatex.ini'],
};

/** The LaTeX format of `flavor` (default pdfLaTeX) of the TeX Live in `tree`, dumped by `engine` as the installation's
 *  own `fmtutil` has it dumped (XeTeX told to write no PDF, which it would have xdvipdfmx make). `program` is the path, in `tree`, that kpathsea takes the program to be at. Throws,
 *  with what the engine printed, when no format was made. A format is only good for the engine that made it. */
export function dumpFormat(engine: WebAssembly.Module, tree: Tree, program: string, time: number, flavor: Flavor = 'pdflatex'): Uint8Array {
    const cwd = '/format';
    const job: JobSettings = {
        tree,
        root: cwd,
        cwd,
        args: [program, ...DUMP[flavor], ...(flavor === 'xelatex' ? ['-no-pdf'] : [])],
        env: environment(flavor, program),
        time,
        zone: 0,
    };
    const run = new Run({ machine: new Machine(engine), job, project: new Map() });
    run.go();
    const out = run.outputs();
    const format = out.get(`${cwd}/${flavor}.fmt`);
    if (run.exitCode !== 0 || format === undefined)
        throw new Error(
            `no format was made:\n${(decoder.decode(out.get('<stdout>')) + decoder.decode(out.get('<stderr>')) + decoder.decode(out.get(`${cwd}/${flavor}.log`))).slice(-4000)}`,
        );
    return format.slice();
}

/** The job of a pass of the document whose main file is `root` (a path of the project), as `Latex` runs it: the
 *  project at `/project`, the run in the main file's directory, the command line of the flavor's command. Anything
 *  else that runs the document's own job (to read its state where a pass would be) takes it from here. */
export function latexJob(settings: Pick<LatexSettings, 'flavor' | 'tree' | 'program' | 'format' | 'fontIndex' | 'time' | 'zone'>, root: string): JobSettings {
    const slash = root.lastIndexOf('/');
    const flavor = settings.flavor ?? 'pdflatex';
    return {
        tree: settings.tree,
        root: ROOT,
        cwd: slash < 0 ? ROOT : `${ROOT}/${root.slice(0, slash)}`,
        args: [
            settings.program,
            `-fmt=${settings.format}`,
            `-progname=${flavor}`,
            '-interaction=nonstopmode',
            '-synctex=-1',
            '-no-shell-escape',
            ...(flavor === 'xelatex' ? ['-no-pdf'] : []),
            root.slice(slash + 1),
        ],
        env: environment(flavor, settings.program, settings.fontIndex),
        time: settings.time,
        zone: settings.zone,
    };
}

export class Latex {
    readonly #settings: LatexSettings;
    readonly #now: () => number;
    #root = '';
    #session: Session | null = null;
    /** For XeLaTeX: xdvipdfmx's runs, which go on from where it has read its configuration and font maps. */
    #xdvipdfmx: Session | null = null;
    #sources: Project = new Map();
    /** What passes and BibTeX wrote for later passes to read (.aux, .toc, .bbl, ...), by project path. */
    #generated = new Map<string, Uint8Array>();
    /** For each generated file that was written over a source of the same path: that source, as it was then. */
    #over = new Map<string, Uint8Array>();
    /** The latest BibTeX run. */
    #bibtex: Run | null = null;
    #bibtexLog: string | null = null;
    #pass = 0;
    #working = false;
    #ms = 0;
    #result: LatexResult | null = null;

    /** Precondition: `settings.xdvipdfmx` is given when the flavor is XeLaTeX. */
    constructor(settings: LatexSettings) {
        if (settings.flavor === 'xelatex' && settings.xdvipdfmx === undefined) throw new Error('XeLaTeX needs xdvipdfmx');
        this.#settings = settings;
        this.#generated = new Map([...(settings.cache ?? [])].map(([rel, bytes]) => [`${CACHE_DIR}/${rel}`, bytes]));
        this.#now = settings.now ?? ((): number => performance.now());
    }

    /** The latest finished pass of the current or an earlier state of the sources; null before the first. */
    get result(): LatexResult | null {
        return this.#result;
    }

    /** Whether `work` has something to do. */
    get working(): boolean {
        return this.#working;
    }

    /** The cache now, by path in the cache: what it started with and what the passes so far wrote there. Another
     *  `Latex` of the same engine and installation may be given it to start from. A file that did not change keeps its
     *  array. Empty for pdfLaTeX, which keeps none. */
    get cache(): Project {
        const cache = new Map<string, Uint8Array>();
        for (const [rel, bytes] of this.#generated) if (rel.startsWith(`${CACHE_DIR}/`)) cache.set(rel.slice(CACHE_DIR.length + 1), bytes);
        return cache;
    }

    /** Bytes the snapshots hold. */
    get held(): number {
        return this.#session?.held ?? 0;
    }

    /** Sets the sources: the project's files by path, and `root`, the path of the document's main file among them.
     *  What was generated for the earlier sources is kept: the new sources mostly write the same. */
    set(sources: Project, root: string): void {
        if (root !== this.#root) {
            // Another document: another job, with nothing to go on from.
            const slash = root.lastIndexOf('/');
            const name = root.slice(slash + 1);
            const flavor = this.#settings.flavor ?? 'pdflatex';
            const job = latexJob(this.#settings, root);
            this.#session = new Session({
                module: this.#settings.engine,
                job,
                ...(this.#settings.snapshotEvery === undefined ? {} : { snapshotEvery: this.#settings.snapshotEvery }),
                ...(this.#settings.budget === undefined ? {} : { budget: this.#settings.budget }),
                ...(this.#settings.now === undefined ? {} : { now: this.#settings.now }),
            });
            const xdvipdfmx = this.#settings.xdvipdfmx;
            const stem = name.replace(/\.tex$/, '');
            this.#xdvipdfmx =
                flavor === 'xelatex' && xdvipdfmx !== undefined
                    ? new Session({
                          module: xdvipdfmx,
                          job: { ...job, args: [this.#settings.program.replace(/[^/]*$/, 'xdvipdfmx'), '-q', '-E', '-o', `${stem}.pdf`, `${stem}.xdv`], env: {} },
                          // A snapshot at its one pause, after its configuration.
                          snapshotEvery: 0,
                          ...(this.#settings.now === undefined ? {} : { now: this.#settings.now }),
                      })
                    : null;
            this.#root = root;
            // The cache is good for every document.
            this.#generated = new Map([...this.#generated].filter(([rel]) => rel.startsWith(`${CACHE_DIR}/`)));
            this.#over = new Map();
            this.#bibtex = null;
            this.#bibtexLog = null;
        }
        this.#sources = sources;
        this.#pass = 0;
        this.#ms = 0;
        this.#working = true;
        this.#session?.edit(this.#project());
    }

    /** Works until the clock passes `deadline` or nothing is left to do. Returns true when a pass finished, so that
     *  `result` is new. */
    work(deadline: number): boolean {
        const session = this.#session;
        if (session === null || !this.#working) return false;
        const t0 = this.#now();
        try {
            if (session.advance({ deadline }) !== 'done') return false;
            this.#pass++;
            const run = session.run;
            const out = run.outputs();
            const base = `${run.job.cwd}/${this.#name()}`;
            const next = this.#collect(out);
            const changedBibliography = this.#bibliography(next);
            // A pass on what is generated now would be this pass again exactly when it would be told the same things.
            const settled = !changedBibliography && run.repeats(this.#merge(next));
            this.#generated = next;
            const again = !settled && this.#pass < (this.#settings.maxPasses ?? 5);
            this.#working = again;
            const driver = this.#driver(out, next);
            const pdf = driver === null ? (out.get(`${base}.pdf`)?.slice() ?? null) : driver.pdf;
            this.#result = {
                ok: run.exitCode === 0 && pdf !== null && (driver === null || driver.ok),
                pdf,
                synctex: out.get(`${base}.synctex`)?.slice() ?? null,
                log: decoder.decode(out.get(`${base}.log`)),
                terminal: decoder.decode(out.get('<stdout>')) + decoder.decode(out.get('<stderr>')) + (driver?.terminal ?? ''),
                bibtexLog: this.#bibtexLog,
                pass: this.#pass,
                settled: !again,
                ms: this.#ms + (this.#now() - t0),
            };
            if (again) session.edit(this.#project());
            return true;
        } finally {
            this.#ms += this.#now() - t0;
        }
    }

    /** For XeLaTeX, the PDF that xdvipdfmx makes of the XDV file of a pass, with XeTeX's own command for it, whose
     *  outputs are `out`, reading the files the pass could (`generated` over the sources: the images the document
     *  includes); null for the other flavors. */
    #driver(
        out: ReadonlyMap<string, Uint8Array>,
        generated: ReadonlyMap<string, Uint8Array>,
    ): { readonly ok: boolean; readonly pdf: Uint8Array | null; readonly terminal: string } | null {
        const driver = this.#xdvipdfmx;
        if (driver === null) return null;
        const cwd = driver.job.cwd;
        const name = this.#name();
        const xdv = out.get(`${cwd}/${name}.xdv`);
        if (xdv === undefined) return { ok: false, pdf: null, terminal: '' };
        const dir = cwd === ROOT ? '' : `${cwd.slice(ROOT.length + 1)}/`;
        driver.edit(new Map([...this.#merge(generated), [`${dir}${name}.xdv`, xdv]]));
        driver.advance();
        const run = driver.run;
        const made = run.outputs();
        return {
            ok: run.exitCode === 0,
            pdf: made.get(`${cwd}/${name}.pdf`)?.slice() ?? null,
            terminal: decoder.decode(made.get('<stdout>')) + decoder.decode(made.get('<stderr>')),
        };
    }

    /** The main file's name without its directory and `.tex`: the name of the job. */
    #name(): string {
        return this.#root.slice(this.#root.lastIndexOf('/') + 1).replace(/\.tex$/, '');
    }

    /** The files a pass reads: the sources, and what was generated. As in a directory that programs write into, a
     *  generated file takes the place of a source of the same path (an .aux the project brings) until that source
     *  changes. */
    #merge(generated: ReadonlyMap<string, Uint8Array>): Project {
        const project = new Map(this.#sources);
        for (const [rel, bytes] of generated) {
            const source = this.#sources.get(rel);
            if (source === undefined || sameBytes(this.#over.get(rel), source)) project.set(rel, bytes);
        }
        return project;
    }

    #project(): Project {
        return this.#merge(this.#generated);
    }

    /** Notes that the generated file `rel` was written now, over the source of that path if there is one. */
    #wrote(rel: string): void {
        const source = this.#sources.get(rel);
        if (source === undefined) this.#over.delete(rel);
        else this.#over.set(rel, source);
    }

    /** What a pass wrote for later passes, by project path. A file with the bytes it had keeps its array, so that a
     *  snapshot that read it still fits. */
    #collect(out: ReadonlyMap<string, Uint8Array>): Map<string, Uint8Array> {
        const next = new Map<string, Uint8Array>();
        for (const [path, bytes] of out) {
            if (!path.startsWith(`${ROOT}/`) || FINAL.test(path)) continue;
            const rel = path.slice(ROOT.length + 1);
            const old = this.#generated.get(rel);
            next.set(rel, sameBytes(old, bytes) ? (old ?? bytes) : bytes.slice());
            this.#wrote(rel);
        }
        // The bibliography is BibTeX's, not a pass's: it stays until BibTeX runs again. And what is in the cache stays
        // until a pass writes it anew.
        for (const [rel, bytes] of this.#generated) if ((rel.endsWith('.bbl') || rel.startsWith(`${CACHE_DIR}/`)) && !next.has(rel)) next.set(rel, bytes);
        return next;
    }

    /** Runs BibTeX when the document asks for a bibliography and what BibTeX reads has changed since it last ran, and
     *  settles which .bbl the next pass reads: BibTeX's, or the one the project brings when BibTeX could not open a
     *  database (a project that brings its bibliography made, without what it was made from). Returns whether that
     *  .bbl changed. */
    #bibliography(generated: Map<string, Uint8Array>): boolean {
        const module = this.#settings.bibtex;
        const session = this.#session;
        if (module === null || session === null) return false;
        const dir = session.job.cwd === ROOT ? '' : `${session.job.cwd.slice(ROOT.length + 1)}/`;
        const name = this.#name();
        const aux = generated.get(`${dir}${name}.aux`);
        const bbl = `${dir}${name}.bbl`;
        if (aux === undefined || !/\\bibdata\{/.test(decoder.decode(aux))) return false;
        const project = this.#merge(generated);
        if (this.#bibtex?.repeats(project) === true) return false;
        const job: JobSettings = {
            tree: this.#settings.tree,
            root: ROOT,
            cwd: session.job.cwd,
            args: [this.#settings.program.replace(/[^/]*$/, 'bibtex8'), name],
            env: {},
            time: this.#settings.time,
            zone: this.#settings.zone,
        };
        const run = new Run({ machine: new Machine(module), job, project });
        run.go();
        this.#bibtex = run;
        const out = run.outputs();
        const log = decoder.decode(out.get(`${session.job.cwd}/${name}.blg`));
        this.#bibtexLog = log;
        const before = project.get(bbl);
        const made = out.get(`${session.job.cwd}/${name}.bbl`);
        if (made === undefined || (this.#sources.has(bbl) && log.includes("I couldn't open database file"))) {
            generated.delete(bbl);
        } else {
            const old = generated.get(bbl);
            generated.set(bbl, sameBytes(old, made) ? (old ?? made) : made.slice());
            this.#wrote(bbl);
        }
        const after = this.#merge(generated).get(bbl);
        return !(before === after || (before !== undefined && after !== undefined && sameBytes(before, after)));
    }
}

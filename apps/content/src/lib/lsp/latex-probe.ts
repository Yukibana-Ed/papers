/** The engine's side of the LaTeX language server's checking (packages/latex-lsp): the paper's own pdfLaTeX job run to
 *  the end of `\begin{document}` (the gate), the names the engine has there (the snapshot), what the run read to get
 *  there (the snapshot's key), and document probes run from there.
 *
 *  The gate is the build's job (`latexJob`) with one addition: a hook at the end of `\begin{document}` that inputs
 *  `/lsp/gate.tex`, where the run pauses. A probe goes on from that pause with the text the server asks for in
 *  `/lsp/call.tex`, and stops when the engine looks for `/lsp/after.tex`, which the text after the call inputs: the
 *  call ran to its end, with what follows it read as text (the canary), or it did not. Every probe starts from the
 *  gate's memory, so nothing one probe does reaches the next. A probe that never asks the engine's host anything again
 *  (an endless expansion) is stopped from outside: its worker is ended (frame.ts). */
import {
    changedNames,
    latexJob,
    PdftexNames,
    Run,
    type DirEntry,
    type JobSettings,
    type Kind,
    type Machine,
    type MemoryImage,
    type Observed,
    type PdftexLayout,
    type Project,
    type Snapshot,
    type Tree,
} from '@yukibana/papers-tex-engine';
import { isServerText, type SnapshotKey } from './latex-lsp.ts';

/** The engine a gate runs: pdfTeX of `build`, whose layout is `layout`, with the format at `format` and the program at
 *  `program` in `tree`, as the build has them. */
export interface GateEngine {
    readonly build: string;
    readonly layout: PdftexLayout;
    readonly tree: Tree;
    readonly program: string;
    readonly format: string;
}

const GATE = '/lsp/gate.tex';
const CALL = '/lsp/call.tex';
const AFTER = '/lsp/after.tex';
const END = '/lsp/end.tex';
/** The names the probes' own text defines. */
const OWN = new Set(['lspmark', 'lspafter', 'lspend', 'lspmarksent']);
/** The names a probe's marks enter in the engine's table when it reads them (within a group too, which forgets what
 *  they mean but not that they were met): the sentinel right after the call, then the canary. */
const MARKS = ['lspmarksent', 'lspmark98', 'lspmark99'];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What the gate inputs: the probes' macros, then work for the engine to pause in (it asks its host whether to pause
 *  every 256 turns of its main loop), then the call. */
const GATE_TEXT = encoder.encode(
    [
        String.raw`\def\lspmark#1{\expandafter\ifx\csname lspmark#1\endcsname\relax\fi}%`,
        String.raw`\def\lspafter{\csname @@input\endcsname ${AFTER} }%`,
        String.raw`\def\lspend{\csname @@input\endcsname ${END} }%`,
        ...Array.from({ length: 600 }, () => String.raw`\relax`),
        String.raw`\csname @@input\endcsname ${CALL} %`,
        '',
    ].join('\n'),
);

/** Thrown from the tree when a probe's engine looks for the file after the call, or the one after the canary. */
class Reached extends Error {
    readonly file: string;
    constructor(file: string) {
        super(`the probe reached ${file}`);
        this.file = file;
    }
}

/** The build's tree with the probes' files over it. The call changes from probe to probe; it is read only after the
 *  gate's pause, so no snapshot holds it. */
class ProbeTree implements Tree {
    readonly #tree: Tree;
    call: Uint8Array = new Uint8Array(0);
    /** Whether the engine opened the gate. */
    gated = false;

    constructor(tree: Tree) {
        this.#tree = tree;
    }

    #own(path: string): Uint8Array | null {
        if (path === AFTER || path === END) throw new Reached(path);
        if (path === GATE) {
            this.gated = true;
            return GATE_TEXT;
        }
        return path === CALL ? this.call : null;
    }

    read(path: string): Uint8Array | null {
        return path.startsWith('/lsp/') ? this.#own(path) : this.#tree.read(path);
    }

    kind(path: string): Kind {
        if (path === '/lsp') return 2;
        return path.startsWith('/lsp/') ? (this.#own(path) === null ? 0 : 1) : this.#tree.kind(path);
    }

    list(path: string): readonly DirEntry[] {
        return path === '/lsp' ? [GATE, CALL].map((p): DirEntry => ({ name: p.slice(5), kind: 1 })) : this.#tree.list(path);
    }

    size(path: string): number {
        return path.startsWith('/lsp/') ? (this.#own(path)?.length ?? 0) : this.#tree.size(path);
    }

    time(path: string): number | null {
        return path.startsWith('/lsp/') ? null : this.#tree.time(path);
    }
}

/** One gate of one document: started on a project, run a slice at a time (`step`) until the engine is at the end of
 *  `\begin{document}`; from there, its snapshot, key and probes. */
export class Gate {
    readonly #engine: GateEngine;
    readonly #machine: Machine;
    readonly #tree: ProbeTree;
    readonly #job: JobSettings;
    readonly project: Project;
    readonly root: string;
    readonly #run: Run;
    #at: { readonly snapshot: Snapshot; readonly image: MemoryImage; readonly names: ReadonlySet<string>; readonly dump: string } | null = null;
    #over = false;
    #key: SnapshotKey | null | undefined = undefined;

    /** Precondition: `machine` runs the engine of `engine`; `root` is the path of the main file in `project`. The
     *  machine is the gate's from now on (a probe restores its memory). */
    constructor(engine: GateEngine, machine: Machine, project: Project, root: string, time: number) {
        this.#engine = engine;
        this.#machine = machine;
        this.#tree = new ProbeTree(engine.tree);
        this.project = project;
        this.root = root;
        const job = latexJob({ tree: this.#tree, program: engine.program, format: engine.format, time, zone: 0 }, root);
        const name = root.slice(root.lastIndexOf('/') + 1);
        // The document as the build runs it, with the gate at the end of \begin{document}.
        const first = String.raw`\AddToHook{begindocument/end}{\csname @@input\endcsname ${GATE} }\input{${name}}`;
        this.#job = { ...job, args: [...job.args.slice(0, -1), `-jobname=${name.replace(/\.tex$/, '')}`, first] };
        this.#run = new Run({ machine, job: this.#job, project, pauseAfter: GATE });
    }

    /** Whether the engine is at the gate. */
    get ready(): boolean {
        return this.#at !== null;
    }

    /** Whether the run ended without reaching the gate, or failed: the document has no snapshot. */
    get over(): boolean {
        return this.#over;
    }

    /** Runs the engine until the clock (`performance.now()`) passes `deadline` or it reaches the gate. Returns whether
     *  there is more to run. A failure of the engine ends the gate (`over`). */
    step(deadline: number): boolean {
        if (this.#at !== null || this.#over) return false;
        try {
            const stop = this.#run.go({ deadline });
            const last = this.#run.last;
            if (stop === 'paused' && this.#tree.gated && last !== null) {
                const entries = new PdftexNames(this.#machine.bytes(), this.#engine.layout).entries();
                this.#at = {
                    snapshot: last,
                    image: last.memory,
                    names: new Set(entries.filter(e => e.c !== 'catcodes').map(e => e.n)),
                    dump: entries.map(e => JSON.stringify(e)).join('\n'),
                };
                return false;
            }
            if (stop === 'paused') return true;
        } catch {
            // Nothing of a run that failed is kept.
        }
        this.#over = true;
        return false;
    }

    /** The engine's names at the gate, one JSON entry a line (`engine::Entry`). Precondition: `ready`. */
    snapshot(): string {
        if (this.#at === null) throw new Error('not at the gate');
        return this.#at.dump;
    }

    /** What the run read of the project to get to the gate, as the server checks it; null when it observed something
     *  the server cannot check (a directory's entries). Precondition: `ready`. */
    key(): SnapshotKey | null {
        if (this.#at === null) throw new Error('not at the gate');
        if (this.#key === undefined) this.#key = snapshotKey(Run.observed(this.#at.snapshot), this.project, this.root, this.#engine.build);
        return this.#key;
    }

    /** Whether the gate is of `project` too: everything the run read so far (to the gate, once there) is the same in
     *  it. A gate on its way that fits may go on: it reads the rest from the project it started with, which `fits`
     *  tells again once it is there. */
    fits(project: Project): boolean {
        const at = this.#at?.snapshot ?? this.#run.last;
        return at !== null && !this.#over && Run.fits(at, project);
    }

    /** Runs `call` from the gate, for at most `limit` milliseconds of engine time: whether it ran to its end with the
     *  text after it read as text, and the names with letters only it defined that were not defined at the gate.
     *  Precondition: `ready`. */
    probe(call: string, limit: number): { ok: boolean; defined: string[] } {
        const at = this.#at;
        if (at === null) throw new Error('not at the gate');
        this.#tree.call = encoder.encode(String.raw`${call}\lspmark{sent}\relax\textbf{\lspmark{98}}\mbox{\lspmark{99}}\lspafter\par\lspend` + '\n');
        const run = new Run({ machine: this.#machine, job: this.#job, project: this.project, from: at.snapshot });
        let reached = '';
        try {
            run.go({ deadline: performance.now() + limit });
        } catch (e) {
            if (e instanceof Reached) reached = e.file;
        }
        if (reached !== AFTER) return { ok: false, defined: [] };
        const bytes = this.#machine.bytes();
        const now = new PdftexNames(bytes, this.#engine.layout);
        if (!MARKS.every(m => now.entry(m) >= 0)) return { ok: false, defined: [] };
        const changed = changedNames(at.image, this.#machine.capture(), now, this.#machine.bytes(), this.#engine.layout);
        const defined = changed.filter(c => c.defined && /^[A-Za-z]+$/.test(c.name) && !at.names.has(c.name) && !OWN.has(c.name)).map(c => c.name);
        return { ok: true, defined: defined.toSorted() };
    }
}

/** The key of a snapshot whose run observed `observed` of `project` on its way to the gate of the document whose main
 *  file is `root`, with the engine of `build`: what it read of each file, whole when it saw the file end or asked for
 *  its length (a file of the server's text whose length alone was asked for counts whole), and the paths it found
 *  missing or there; null when it observed what the server cannot check (a directory's entries). The project's root
 *  directory is always there. */
export function snapshotKey(observed: Observed, project: Project, root: string, build: string): SnapshotKey | null {
    const { files, paths } = observed;
    const read: [string, string, boolean][] = [...files].map(([path, f]) => [path, decoder.decode(f.bytes), f.whole]);
    const absent = new Set<string>();
    const present = new Set<string>();
    for (const o of paths) {
        const path = o[1];
        if (path === '' || files.has(path)) continue;
        if (o[0] === 'list') return null;
        const kind = o[0] === 'absent' ? 0 : o[2];
        if (kind === 0) absent.add(path);
        else if (o[0] === 'stat' && kind === 1 && isServerText(path)) read.push([path, decoder.decode(project.get(path)), true]);
        else present.add(path);
    }
    read.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const key = { main: root, files: read, absent: [...absent].toSorted(), present: [...present].toSorted() };
    return { id: `${build}:${digest(JSON.stringify(key))}`, ...key };
}

/** A 64-bit FNV-1a digest of `text`, in hex: names a key within one page's life. */
function digest(text: string): string {
    let h = 0xcbf29ce484222325n;
    for (const b of encoder.encode(text)) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
    return h.toString(16).padStart(16, '0');
}

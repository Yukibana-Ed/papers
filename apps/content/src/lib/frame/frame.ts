import type { AppMessage, CheckingPause, ServiceFailure, Engine, FileContents, LanguageServer } from '@yukibana/papers-frame-protocol';
import { syncTexMap, textMap } from '#lib/sourcemap.ts';
import { parseSynctex } from '@yukibana/papers-tex';
import { parseTexLog } from '#lib/texlog.ts';
import { Bridge } from './bridge.ts';
import { bibliographyTool, TexEngine, type BuildOutput } from './engine.ts';
import { keepBuild, lastBuild } from './last-build.ts';
import { IncrementalTex } from './incremental.ts';
import { FORMAT_FILE, pdftexUrl } from '#lib/pdftex-assets.ts';
import { LUA_FORMAT_FILE, luatexUrl } from '#lib/luatex-assets.ts';
import { XE_FORMAT_FILE, xetexUrl } from '#lib/xetex-assets.ts';
import { TypstEngine } from './typst-engine.ts';
import { spansMap } from '#lib/typst-spans.ts';
import { Viewer } from './viewer.ts';
import { MarkdownView } from '#lib/markdown/view.ts';
import { field, isServerText, type FileChange, type WorkerInput } from '#lib/lsp/latex-lsp.ts';
import type { Probes } from '#lib/lsp/latex-lsp-worker.ts';
import type { FromProbeWorker, ToProbeWorker } from '#lib/lsp/probe-messages.ts';

/** How often the frame looks whether the probe worker's engine is late (`beat`), in milliseconds. */
const WATCH_MS = 100;

/** How long the frame waits after the last change before building. */
const DEBOUNCE_MS = 300;
/** The same when the build goes on from where the last one was: long enough to take a burst of changes as one. */
const INCREMENTAL_DEBOUNCE_MS = 40;

/** The content frame: the bridge to the app, the project's files, the engine and the viewer, wired together.
 *
 *  Builds the root after every change (debounced), keeps the last good pages when a build fails, and answers the app's
 *  navigation and overlay messages from the latest good build's SyncTeX. */
export class Frame {
    readonly #bridge: Bridge;
    readonly #viewer: Viewer;
    readonly #markdown: MarkdownView;
    readonly #scroller: HTMLElement;
    #engine = new TexEngine();
    /** Our pdfTeX, which keeps a pdfLaTeX document built while it is typed; `#engine` builds what it cannot. */
    #incremental = new IncrementalTex();
    /** The project's key (`project`), under which its last PDF is kept in this browser; null when the app named none. */
    #key: string | null = null;
    /** Whether a build of this frame showed pages: a kept PDF is not shown after that. */
    #shownBuilt = false;
    /** Whether the user wants builds to go on from where the last one was: the app says so. */
    #incrementalOn = false;
    #typst = new TypstEngine();
    /** The part of the build service that last failed to start, until a build works again. */
    #failure: ServiceFailure | null = null;
    readonly #servers = new Map<LanguageServer, Worker>();
    readonly #files = new Map<string, FileContents>();
    #root: string | null = null;
    #engineName: Engine = 'pdflatex';
    #timer = 0;
    #building = false;
    #again = false;
    #started = false;
    #builder: 'browser' | 'external' = 'browser';
    /** The LaTeX server's engine side (latex-probe-worker.ts), while the document is built by our pdfTeX here and the
     *  tab is seen: the worker, the word its engine says when it must be back by, and whether it has sent a snapshot. */
    #probe: { readonly worker: Worker; readonly beat: Float64Array; readonly watch: number; gated: boolean } | null = null;
    /** The probe worker was ended before it sent a snapshot: none is started again until the project changes. */
    #probeHung = false;
    /** The probe worker cannot run in this browser (its files, or our pdfTeX's layout, are missing). */
    #probeUnavailable = false;
    /** Whether the LaTeX server reports (`papers/checking`), and what the app was told last. */
    #serverChecking = false;
    #checking: CheckingPause | null | undefined = undefined;

    /** Precondition: `scroller` and `markdown` are empty elements that scroll vertically, `markdown` hidden; `appOrigin`
     *  is the app's origin. */
    constructor(scroller: HTMLElement, markdown: HTMLElement, appOrigin: string) {
        this.#scroller = scroller;
        this.#markdown = new MarkdownView(markdown, {
            jump: (at, word) => this.#bridge.send({ type: 'jump', at, word }),
            open: url => this.#bridge.send({ type: 'open', url }),
        });
        this.#viewer = new Viewer(scroller, {
            scale: scale => this.#bridge.send({ type: 'scale', scale }),
            zoomed: zoom => this.#bridge.send({ type: 'zoomed', zoom }),
            page: page => this.#bridge.send({ type: 'page', page }),
            jump: (at, word) => this.#bridge.send({ type: 'jump', at, word }),
            marksHover: (ids, rect, x) => this.#bridge.send({ type: 'marks-hover', ids, rect, x }),
            open: url => this.#bridge.send({ type: 'open', url }),
            selection: (lines, text) => this.#bridge.send({ type: 'selection', lines, text }),
            selectionBox: rect => this.#bridge.send({ type: 'selection-box', rect }),
        });
        this.#bridge = new Bridge(
            appOrigin,
            m => this.#handle(m),
            () => {
                this.#bridge.send({ type: 'scale', scale: this.#viewer.scale });
                if (this.#viewer.currentPage > 0) this.#bridge.send({ type: 'page', page: this.#viewer.currentPage });
                this.#bridge.send({ type: 'status', status: 'idle' });
            },
        );
        window.addEventListener('keydown', this.#onKey, true);
        document.addEventListener('visibilitychange', this.#onVisibility);
    }

    #handle(m: AppMessage): void {
        switch (m.type) {
            case 'project':
                this.#files.clear();
                for (const [path, contents] of Object.entries(m.files)) this.#files.set(path, contents);
                this.#root = m.root;
                this.#engineName = m.engine;
                this.#key = m.key;
                this.#markdown.changed(this.#files, Object.keys(m.files));
                this.#toLatexServer(this.#latexProject());
                this.#schedule(0);
                void this.#showKept(m.key, m.root);
                // Another project: another probe worker.
                this.#probeHung = false;
                this.#stopProbe();
                this.#checkingChanged();
                return;
            case 'files':
                for (const c of m.changes) {
                    if (c.contents === null) this.#files.delete(c.path);
                    else this.#files.set(c.path, c.contents);
                }
                this.#markdown.changed(
                    this.#files,
                    m.changes.map(c => c.path),
                );
                this.#toLatexServer({ kind: 'files', changes: m.changes.map(c => latexChange(c.path, c.contents)) });
                this.#schedule(this.#incrementally() ? INCREMENTAL_DEBOUNCE_MS : DEBOUNCE_MS);
                this.#probeHung = false;
                this.#toProbe({ type: 'files', changes: m.changes.map(c => [c.path, c.contents]), root: this.#root ?? '' });
                this.#checkingChanged();
                return;
            case 'root':
                this.#root = m.root;
                this.#engineName = m.engine;
                this.#toLatexServer({ kind: 'main', main: latexMain(m.root) });
                this.#schedule(0);
                this.#toProbe({ type: 'files', changes: [], root: m.root });
                this.#checkingChanged();
                return;
            case 'reveal':
                if (this.#markdown.file !== null) this.#markdown.reveal(m.at, m.mode);
                else this.#viewer.reveal(m.at, m.mode);
                return;
            case 'mirror':
                this.#viewer.setMirror(m.lines);
                return;
            case 'marks':
                this.#viewer.setMarks(m.marks);
                return;
            case 'presence':
                this.#viewer.setPresence(m.presence);
                return;
            case 'zoom':
                this.#viewer.setZoom(m.zoom);
                return;
            case 'page':
                this.#viewer.goToPage(m.page);
                return;
            case 'centre?':
                this.#bridge.send({ type: 'centre', at: this.#markdown.file !== null ? this.#markdown.centre() : this.#viewer.centre() });
                return;
            case 'theme':
                document.documentElement.dataset['theme'] = m.dark ? 'dark' : 'light';
                this.#markdown.setDark(m.dark);
                return;
            case 'ahead':
                if (this.#incrementalOn) this.#incremental.fetchAhead(m.paths);
                return;
            case 'builder':
                this.#builder = m.builder;
                if (m.builder === 'browser') this.#schedule(0);
                else clearTimeout(this.#timer);
                this.#checkingChanged();
                return;
            case 'incremental':
                if (m.on === this.#incrementalOn) return;
                this.#incrementalOn = m.on;
                // What the engine held is given back at once.
                if (!m.on) this.#incremental.close();
                this.#schedule(0);
                this.#checkingChanged();
                return;
            case 'output':
                void this.#showOutput(m);
                return;
            case 'lsp-start':
                this.#startServer(m.server);
                return;
            case 'lsp':
                this.#servers.get(m.server)?.postMessage(m.server === 'latex' ? { kind: 'rpc', message: m.message } : m.message);
                return;
            case 'retry':
                // Fresh engines: whatever failed to load is fetched again.
                this.#engine = new TexEngine();
                this.#incremental.close();
                this.#incremental = new IncrementalTex();
                this.#typst = new TypstEngine();
                this.#schedule(0);
                this.#probeUnavailable = false;
                this.#checkingChanged();
                return;
            case 'print':
                void this.#viewer.print();
                return;
            case 'pdf?':
                this.#bridge.send({ type: 'pdf', pdf: this.#viewer.pdf });
                return;
            case 'markdown':
                this.#markdown.show(m.file, this.#files);
                // The pages stay laid out under the Markdown, so their fit and place are kept for coming back.
                this.#scroller.inert = m.file !== null;
                return;
            case 'lsp-stop':
                this.#servers.get(m.server)?.terminate();
                this.#servers.delete(m.server);
                if (m.server === 'latex') this.#stopProbe();
                this.#checkingChanged();
                return;
        }
    }

    /** Reports that a part of the build service could not start, with what the browser got for its files. */
    async #fail(what: ServiceFailure['what'], message: string, probe: readonly string[]): Promise<void> {
        const statuses = await Promise.all(
            probe.map(async url => {
                try {
                    const r = await fetch(url, { method: 'HEAD', cache: 'no-store' });
                    return r.ok ? null : `${url.split('/').pop() ?? url}: HTTP ${r.status}`;
                } catch {
                    return `${url.split('/').pop() ?? url}: unreachable`;
                }
            }),
        );
        const missing = statuses.filter((x): x is string => x !== null);
        this.#failure = { what, detail: missing.length ? missing.join(', ') : message };
        this.#bridge.send({ type: 'service', failure: this.#failure });
    }

    /** After a build that ran: the service works (again). */
    #recovered(): void {
        if (this.#failure === null) return;
        this.#failure = null;
        this.#bridge.send({ type: 'service', failure: null });
    }

    /** A build from the user's computer: shown like one of ours. Only PDFs and SyncTeX cross; the frame parses both, as
     *  for its own builds, since they come from the project's (untrusted) sources either way. */
    async #showOutput(m: Extract<AppMessage, { type: 'output' }>): Promise<void> {
        if (m.ok && m.pdf !== null) {
            this.#viewer.setSources(textSources(this.#files), 'latex');
            const sync = m.synctex === null ? null : syncTexMap(parseSynctex(await synctexText(m.synctex)));
            await this.#viewer.show(m.pdf, sync);
        }
        this.#bridge.send({ type: 'built', ok: m.ok, pages: this.#viewer.pageCount, ms: m.ms, diagnostics: m.diagnostics });
    }

    #schedule(delay: number): void {
        clearTimeout(this.#timer);
        if (this.#builder !== 'browser') return;
        this.#timer = window.setTimeout(() => void this.#build(), delay);
    }

    /** Whether the document is one our pdfTeX, LuaTeX or XeTeX keeps built: pdfLaTeX, LuaLaTeX or XeLaTeX, without
     *  biber, while the user wants it and the engine could be loaded. */
    #incrementally(): boolean {
        const flavor = this.#engineName;
        if (!this.#incrementalOn || (flavor !== 'pdflatex' && flavor !== 'lualatex' && flavor !== 'xelatex') || !this.#incremental.available(flavor)) return false;
        const sources: string[] = [];
        for (const c of this.#files.values()) if (typeof c === 'string') sources.push(c);
        return bibliographyTool(sources) !== 'biber';
    }

    async #build(): Promise<void> {
        if (this.#building) {
            this.#again = true;
            // The build that runs is of a text that is gone: it gives way.
            this.#incremental.stop();
            return;
        }
        const root = this.#root;
        if (root === null || !this.#files.has(root)) return;
        this.#building = true;
        try {
            this.#bridge.send({ type: 'status', status: this.#started ? 'compiling' : 'loading' });
            this.#started = true;
            const files = new Map(this.#files);
            this.#viewer.setSources(textSources(files), this.#engineName === 'typst' ? 'typst' : 'latex');
            if (this.#engineName === 'typst') {
                await this.#buildTypst(files, root);
                return;
            }
            if (this.#incrementally()) {
                const flavor = this.#engineName === 'lualatex' || this.#engineName === 'xelatex' ? this.#engineName : 'pdflatex';
                const out = await this.#incremental.build(files, root, flavor, pass => void this.#showPass(pass));
                if (out === 'superseded') return;
                if (out !== 'unavailable') {
                    if (out.failure !== undefined)
                        await this.#fail(
                            'tex-engine',
                            out.failure,
                            flavor === 'lualatex'
                                ? [luatexUrl('luahbtex.wasm'), luatexUrl(LUA_FORMAT_FILE)]
                                : flavor === 'xelatex'
                                  ? [xetexUrl('xetex.wasm'), xetexUrl('xdvipdfmx.wasm'), xetexUrl(XE_FORMAT_FILE)]
                                  : [pdftexUrl('pdftex.wasm'), pdftexUrl(FORMAT_FILE)],
                        );
                    else await this.#built(out, files, root);
                    return;
                }
            }
            const out = await this.#engine.build(files, root, this.#engineName);
            if (out.failure !== undefined) {
                await this.#fail('tex-engine', out.failure, ['/engine/busytex.js', '/engine/busytex.wasm', '/engine/texlive-basic.data']);
                return;
            }
            await this.#built(out, files, root);
        } finally {
            this.#building = false;
            this.#bridge.send({ type: 'status', status: 'idle' });
            if (this.#again) {
                this.#again = false;
                this.#schedule(0);
            }
        }
    }

    /** The pages document `root` of the project of `key` last built in this browser, until a build of this frame shows
     *  its own. */
    async #showKept(key: string, root: string): Promise<void> {
        const kept = await lastBuild(`${key}\0${root}`);
        if (kept === null || this.#shownBuilt || this.#key !== key || this.#root !== root) return;
        await this.#viewer.show(kept.pdf, kept.synctex === null ? null : syncTexMap(parseSynctex(kept.synctex)), null, false);
    }

    /** A pass that is not the build's last: its pages are shown, and the build's report waits for the last. */
    async #showPass(out: BuildOutput): Promise<void> {
        if (out.pdf !== null) this.#shownBuilt = true;
        if (out.pdf !== null) await this.#viewer.show(out.pdf, out.synctex === null ? null : syncTexMap(parseSynctex(out.synctex)), null, false);
    }

    /** A TeX build that ran: its pages are shown when it made any, and the app is told how it went. */
    async #built(out: BuildOutput, files: ReadonlyMap<string, FileContents>, root: string): Promise<void> {
        this.#recovered();
        const diagnostics = parseTexLog(out.log, root, p => files.has(p));
        if (out.ok && out.pdf !== null) {
            this.#shownBuilt = true;
            if (this.#key !== null) void keepBuild(`${this.#key}\0${root}`, { pdf: out.pdf, synctex: out.synctex });
            await this.#viewer.show(out.pdf, out.synctex === null ? null : syncTexMap(parseSynctex(out.synctex)));
        }
        this.#bridge.send({
            type: 'built',
            ok: out.ok,
            pages: this.#viewer.pageCount,
            ms: Math.round(out.ms),
            log: out.log.slice(-256 * 1024),
            ...(out.fetched === undefined ? {} : { fetched: out.fetched }),
            diagnostics: out.ok
                ? diagnostics
                : diagnostics.some(d => d.severity === 'error')
                  ? diagnostics
                  : [...diagnostics, { file: root, line: 1, severity: 'error', message: lastError(out.log) }],
        });
    }

    /** Starts a language server in a worker, once. Its JSON-RPC goes to the app as it comes; the worker's first message
     *  says whether it started. The LaTeX server is also given the project, and its changes as they come. */
    #startServer(server: LanguageServer): void {
        if (this.#servers.has(server)) return;
        this.#bridge.send({ type: 'lsp-status', server, status: 'starting' });
        const worker =
            server === 'latex'
                ? new Worker(new URL('../lsp/latex-lsp-worker.ts', import.meta.url), { type: 'module', name: server })
                : new Worker(new URL('../lsp/tinymist-worker.ts', import.meta.url), { type: 'module', name: server });
        worker.addEventListener('message', (e: MessageEvent<unknown>) => {
            const data = e.data;
            if (typeof data === 'object' && data !== null && 'ready' in data) {
                const ms = 'ms' in data ? Number(data.ms) : 0;
                return this.#bridge.send({ type: 'lsp-status', server, status: 'ready', detail: `${ms} ms` });
            }
            if (typeof data === 'object' && data !== null && 'failed' in data)
                return this.#bridge.send({ type: 'lsp-status', server, status: 'failed', detail: String(data.failed) });
            if (field(data, 'method') === 'papers/checking') {
                this.#serverChecking = field(field(data, 'params'), 'on') === true;
                return this.#checkingChanged();
            }
            this.#bridge.send({ type: 'lsp', server, message: data });
        });
        // A worker that cannot load or throws: the server crashed, and says so instead of leaving the editor waiting.
        worker.addEventListener('error', e => this.#bridge.send({ type: 'lsp-status', server, status: 'failed', detail: `crashed: ${e.message || 'the worker failed'}` }));
        worker.addEventListener('messageerror', () => this.#bridge.send({ type: 'lsp-status', server, status: 'failed', detail: 'crashed: a message could not be read' }));
        this.#servers.set(server, worker);
        if (server === 'latex') {
            this.#toLatexServer(this.#latexProject());
            // The probe worker's port was to the worker before.
            this.#stopProbe();
            this.#serverChecking = false;
            this.#checkingChanged();
        }
    }

    /** Why the LaTeX server's problems are held back, or null when they are not (or no LaTeX server runs). They are
     *  reported only for a document built by our pdfTeX in this tab, on a device that can run it beside the server, and
     *  only while the server's snapshot is of the document's preamble as it is. */
    #checkingPause(): CheckingPause | null {
        if (!this.#servers.has('latex')) return null;
        if (this.#builder !== 'browser' || this.#engineName !== 'pdflatex' || !this.#incrementally() || this.#probeUnavailable) return 'engine';
        // Chromium says how much memory the device has, rounded down to 0.25, 0.5, 1, 2, 4 or 8 GiB.
        const memory = (navigator as Navigator & { readonly deviceMemory?: number }).deviceMemory;
        if ((memory !== undefined && memory < 4) || typeof SharedArrayBuffer === 'undefined') return 'device';
        return this.#serverChecking ? null : 'preamble';
    }

    /** Tells the app why checking is paused when that changed, and starts or stops the probe worker to match: it runs
     *  while the document can be checked and the tab is seen. A snapshot of our pdfTeX is dropped for another engine. */
    #checkingChanged(): void {
        const pause = this.#checkingPause();
        if (pause === 'engine' && this.#checking !== 'engine' && this.#servers.has('latex')) this.#toLatexServer({ kind: 'snapshot', snapshot: null });
        if (pause !== this.#checking) {
            this.#checking = pause;
            this.#bridge.send({ type: 'checking', paused: pause });
        }
        const wanted = this.#servers.has('latex') && pause !== 'engine' && pause !== 'device' && document.visibilityState === 'visible' && !this.#probeHung;
        if (wanted && this.#probe === null) this.#startProbe(false);
        else if (!wanted) this.#stopProbe();
    }

    #onVisibility = (): void => this.#checkingChanged();

    /** Starts a probe worker, connected to the LaTeX server's worker; `hung`: the one before was ended in a probe. */
    #startProbe(hung: boolean): void {
        const server = this.#servers.get('latex');
        if (server === undefined || this.#root === null) return;
        const worker = new Worker(new URL('../lsp/latex-probe-worker.ts', import.meta.url), { type: 'module', name: 'latex-probe' });
        const channel = new MessageChannel();
        const probes: Probes = { kind: 'probes', port: channel.port1, hung };
        server.postMessage(probes, [channel.port1]);
        const shared = new SharedArrayBuffer(8);
        const start: ToProbeWorker = { type: 'start', port: channel.port2, beat: shared };
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker takes no target origin
        worker.postMessage(start, [channel.port2]);
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker takes no target origin
        worker.postMessage(this.#probeFiles());
        const beat = new Float64Array(shared);
        const probe = { worker, beat, watch: window.setInterval(() => this.#watchProbe(), WATCH_MS), gated: false };
        worker.addEventListener('message', (e: MessageEvent<FromProbeWorker>) => {
            if (e.data.type === 'gated') probe.gated = true;
            else {
                this.#probeUnavailable = true;
                this.#checkingChanged();
            }
        });
        this.#probe = probe;
    }

    /** Ends a probe worker whose engine is late: one stuck in a probe is followed by another, which goes on with the
     *  probes after that one; one stuck before its first snapshot is not, until the project changes. */
    #watchProbe(): void {
        const probe = this.#probe;
        if (probe === null) return;
        const by = probe.beat[0] ?? 0;
        if (by === 0 || Date.now() <= by) return;
        this.#stopProbe();
        if (!probe.gated) {
            this.#probeHung = true;
            return;
        }
        this.#startProbe(true);
    }

    #stopProbe(): void {
        if (this.#probe === null) return;
        clearInterval(this.#probe.watch);
        this.#probe.worker.terminate();
        this.#probe = null;
    }

    /** The whole project and its main file, for a probe worker that starts. */
    #probeFiles(): ToProbeWorker {
        return { type: 'files', changes: [...this.#files], root: this.#root ?? '' };
    }

    #toProbe(m: ToProbeWorker): void {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker takes no target origin
        this.#probe?.worker.postMessage(m);
    }

    /** The project as the LaTeX server takes it: the texts it reads, every other path, and the file the engine compiles
     *  when that is a LaTeX file. Null until the app has sent the project. */
    #latexProject(): WorkerInput | null {
        if (this.#root === null) return null;
        const texts: [string, string][] = [];
        const paths: string[] = [];
        for (const [path, contents] of this.#files) {
            if (typeof contents === 'string' && isServerText(path)) texts.push([path, contents]);
            else paths.push(path);
        }
        return { kind: 'project', texts, paths, main: latexMain(this.#root) };
    }

    #toLatexServer(m: WorkerInput | null): void {
        if (m !== null) this.#servers.get('latex')?.postMessage(m);
    }

    /** A Typst build: typst.ts to PDF, then a source map from the PDF's text and the project's Typst sources (Typst's PDF
     *  carries no SyncTeX). */
    async #buildTypst(files: Map<string, FileContents>, root: string): Promise<void> {
        const out = await this.#typst.build(files, root);
        if (out.failure !== undefined) {
            await this.#fail('typst-compiler', out.failure, ['/engine/typst/typst_ts_web_compiler_bg.wasm']);
            return;
        }
        this.#recovered();
        if (out.ok && out.pdf !== null) {
            this.#shownBuilt = true;
            if (this.#key !== null) void keepBuild(`${this.#key}\0${root}`, { pdf: out.pdf, synctex: null });
            // To the character from the compiler's own record of each glyph's source; the text map stays for lines.
            await this.#viewer.show(out.pdf, null, out.spans === null ? null : spansMap(out.spans, textSources(files)));
            const sources = new Map<string, string>();
            for (const [path, c] of files) if (path.endsWith('.typ') && typeof c === 'string') sources.set(path, c);
            this.#viewer.setSourceMap(textMap(await this.#viewer.pageTexts(), sources));
        }
        this.#bridge.send({
            type: 'built',
            ok: out.ok,
            pages: this.#viewer.pageCount,
            ms: Math.round(out.ms),
            diagnostics: out.diagnostics,
            packages: await this.#typst.packages(),
        });
    }

    /** Keyboard shortcuts belong to the app: the frame forwards Ctrl/⌘ combinations, except copying, selecting all and
     *  the keys that move a selection's end, which act on the preview's text. Typing with text selected starts a
     *  comment on it: a printable key or Enter goes to the app's comment box. */
    #onKey = (e: KeyboardEvent): void => {
        const ctrl = e.ctrlKey || e.metaKey;
        if (!ctrl && !e.altKey && !e.isComposing && this.#viewer.hasSelection && (printable(e.key) || e.key === 'Enter')) {
            e.preventDefault();
            e.stopPropagation();
            this.#bridge.send({ type: 'type', text: e.key === 'Enter' ? '' : e.key });
            return;
        }
        if (!ctrl) return;
        const k = e.key.toLowerCase();
        if (!e.altKey && !e.shiftKey && (k === 'c' || k === 'a')) return;
        if (k === 'control' || k === 'meta' || k === 'shift' || k === 'alt') return;
        // The arrows, Home and End move the end of the preview's selection (`Viewer`).
        if (k.startsWith('arrow') || k === 'home' || k === 'end') return;
        e.preventDefault();
        e.stopPropagation();
        this.#bridge.send({ type: 'key', key: e.key, code: e.code, ctrl, shift: e.shiftKey, alt: e.altKey });
    };

    dispose(): void {
        for (const w of this.#servers.values()) w.terminate();
        this.#stopProbe();
        document.removeEventListener('visibilitychange', this.#onVisibility);
        this.#incremental.close();
        window.removeEventListener('keydown', this.#onKey, true);
        this.#bridge.dispose();
        this.#markdown.dispose();
        this.#viewer.dispose();
    }
}

/** The file the LaTeX server is told the engine compiles: the root when it is a LaTeX file, else none (the server
 *  then takes the file that starts a document). */
function latexMain(root: string): string | null {
    return root.endsWith('.tex') ? root : null;
}

/** A change of the project file `path` (`contents` null: deleted) as the LaTeX server takes it. */
function latexChange(path: string, contents: FileContents | null): FileChange {
    if (contents === null) return { gone: path };
    return typeof contents === 'string' && isServerText(path) ? { text: [path, contents] } : { other: path };
}

/** Whether a key's `key` is a character it types: one, or one outside the Basic Multilingual Plane (a surrogate pair);
 *  the names of other keys ("Tab", "F1") are longer. */
function printable(key: string): boolean {
    return key.length === 1 || (key.length === 2 && (key.codePointAt(0) ?? 0) > 0xffff);
}

/** SyncTeX's text from its bytes, gunzipped when they are gzip (magic 1f 8b). */
async function synctexText(bytes: Uint8Array): Promise<string> {
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new TextDecoder().decode(bytes);
    const stream = new Blob([bytes.slice()]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).text();
}

/** The log's last `!` line, or a generic message when there is none (the engine failed before TeX ran). */
function lastError(log: string): string {
    const lines = log.split('\n').filter(l => l.startsWith('!'));
    return (lines.at(-1) ?? '! Build failed').slice(1).trim();
}

/** The project's text files (path → text), which the preview aligns with the document for its sync to the word. */
function textSources(files: ReadonlyMap<string, FileContents>): Map<string, string> {
    const out = new Map<string, string>();
    for (const [path, c] of files) if (typeof c === 'string') out.set(path, c);
    return out;
}

<script lang="ts">
    import type { FileContents, FrameMessage, LanguageServer, PreviewMark, PreviewPresence, SourcePoint, ViewportRect, Zoom } from '@yukibana/papers-frame-protocol';
    import type { BuildState, Session } from '#lib/session.svelte.ts';
    import { onDestroy } from 'svelte';
    import { RunnerClient } from '#lib/runner/client.ts';
    import { FrameClient } from './frame-client.ts';
    import { pdfName } from './pdf-name.ts';
    import { saveFile } from '#lib/ui/save.ts';
    import { engineOf } from './engine.ts';
    import { buildSettings } from './settings.svelte.ts';
    import type { Presence, User } from '#lib/model/types.ts';
    import { presenceTip } from '#lib/model/user.ts';
    import { tipAt } from '#lib/ui/tip-at.svelte.ts';
    import type { Rect } from '#lib/ui/place.ts';

    /** The preview: the content frame, fed with the session's files and told where the cursor is. Everything it
     *  says back is untrusted (it runs user content) and only ever used as positions and plain text. */
    let {
        session,
        contentOrigin,
        onJump,
        onSelectionBox,
        onType,
        onKey,
        onMarksHover,
    }: {
        session: Session;
        contentOrigin: string;
        onJump: (at: SourcePoint, word: string | null) => void;
        /** Where the preview's selection is (the app's viewport), once made and as it scrolls; null: none in view. */
        onSelectionBox: (rect: ViewportRect | null) => void;
        /** Typed in the preview with text selected there ("" for Enter). */
        onType: (text: string) => void;
        onKey: (m: Extract<FrameMessage, { type: 'key' }>) => void;
        /** The pointer, at `x`, is on the marks `ids` in `rect` (the app's viewport), or on none (`rect` null). */
        onMarksHover: (ids: readonly string[], rect: ViewportRect | null, x: number) => void;
    } = $props();

    /** The download the person asked for, until the frame hands the PDF over (or does not). */
    let saving: { readonly name: string } | null = null;
    /** The zoom the frame last said the person set there, until the session's zoom is another. */
    let zoomed: Zoom | null = null;
    let frame = $state<HTMLIFrameElement | null>(null);
    let client: FrameClient | null = null;
    /** How many builds came: a failed one held back for files being read is shown only if no later one came. */
    let builds = 0;
    let sent: Record<string, FileContents> = {};
    let centreWaiter: ((at: SourcePoint | null) => void) | null = null;
    /** The presence last sent to the frame, which `presence-hover` counts in. */
    let presenceSent: readonly Presence[] = [];
    /** The index in `presenceSent` whose tooltip shows, or null. */
    let presenceTipIndex: number | null = null;

    // The engine reads the root file, so it is recomputed on every edit of it, but it changes (and with it the effect
    // that sends `root`) only when the root file's packages do.
    const engine = $derived(engineOf(session.root, session.files[session.root] ?? ''));

    function handle(m: FrameMessage): void {
        switch (m.type) {
            case 'built': {
                const n = ++builds;
                if (m.fetched !== undefined) session.rememberFetched(m.fetched);
                const build: BuildState = {
                    status: 'idle',
                    ok: m.ok,
                    pages: m.pages,
                    ms: m.ms,
                    // From user content: only ever shown as text and used as positions.
                    diagnostics: m.diagnostics.map((d) => ({
                        file: String(d.file),
                        line: Number(d.line) || 1,
                        severity: d.severity === 'warning' ? 'warning' : d.severity === 'info' ? 'info' : 'error',
                        message: String(d.message),
                        ...(d.endLine === undefined ? {} : { endLine: Number(d.endLine) }),
                        ...(d.excerpt === undefined ? {} : { excerpt: String(d.excerpt) }),
                    })),
                    log: typeof m.log === 'string' ? m.log : '',
                };
                // A build that looked for files of the project not read yet: they are read, and it runs again; a build
                // that failed for them is shown only if none of them came.
                const reading = session.readMissing(build.diagnostics);
                if (reading !== null && !m.ok)
                    void reading.then((came) => {
                        if (!came && n === builds) session.acceptBuild(build);
                    });
                else session.acceptBuild(build);
                break;
            }
            case 'service':
                session.service = m.failure === null ? null : { what: m.failure.what, detail: String(m.failure.detail) };
                break;
            case 'status':
                session.build = { ...session.build, status: m.status };
                break;
            case 'jump':
                onJump(m.at, m.word);
                break;
            case 'selection':
                session.mirror = m.lines;
                break;
            case 'selection-box': {
                const f = frame?.getBoundingClientRect();
                const r = m.rect;
                onSelectionBox(f && r ? { left: f.left + r.left, top: f.top + r.top, right: f.left + r.right, bottom: f.top + r.bottom } : null);
                break;
            }
            case 'type':
                onType(m.text);
                break;
            case 'marks-hover': {
                const f = frame?.getBoundingClientRect();
                const r = m.rect;
                onMarksHover(m.ids, f && r ? { left: f.left + r.left, top: f.top + r.top, right: f.left + r.right, bottom: f.top + r.bottom } : null, (f?.left ?? 0) + m.x);
                break;
            }
            case 'presence-hover': {
                const f = frame?.getBoundingClientRect();
                const p = m.index === null ? undefined : presenceSent[m.index];
                const anchor = f === undefined || m.rect === null ? null : inFrame(f, m.rect);
                if (p === undefined || anchor === null) {
                    presenceTipIndex = null;
                    tipAt.current = null;
                    break;
                }
                presenceTipIndex = m.index;
                const t = presenceTip(session.users[p.user], p.user, p.user === session.me, p);
                tipAt.current = { name: t.name, hint: t.hint, anchor };
                break;
            }
            case 'centre':
                centreWaiter?.(m.at);
                centreWaiter = null;
                break;
            case 'scale':
                session.scale = m.scale;
                break;
            case 'pdf':
                // Only when the person has just asked for it, and under the name the app chose.
                if (saving !== null && m.pdf !== null) saveFile(m.pdf, saving.name);
                saving = null;
                break;
            case 'zoomed':
                zoomed = m.zoom;
                session.zoomTo(m.zoom);
                break;
            case 'page':
                session.page = m.page;
                break;
            case 'key':
                onKey(m);
                break;
            case 'open':
                // The guard let only http, https and mailto through; the new tab gets no handle on this one.
                window.open(m.url, '_blank', 'noopener,noreferrer');
                break;
            case 'lsp':
                lspListeners.get(m.server)?.(m.message);
                break;
            case 'lsp-status':
                lspStatusListeners.get(m.server)?.(m.status, m.detail ?? '');
                break;
        }
    }

    /** The whole state, to a frame that has just connected; a reloaded one has lost its language servers too. */
    function sendAll(reconnected: boolean): void {
        if (!client) return;
        sent = { ...session.assets, ...session.files };
        // Before the project, whose build it decides.
        client.send({ type: 'incremental', on: buildSettings.incremental });
        client.send({ type: 'ahead', paths: [...session.ahead] });
        client.send({ type: 'project', files: { ...sent }, root: session.root, engine, key: `${session.repo.owner}/${session.repo.name}#${session.branch}` });
        client.send({ type: 'theme', dark: session.dark });
        client.send({ type: 'zoom', zoom: session.zoom });
        client.send({ type: 'builder', builder: session.builder === 'computer' ? 'external' : 'browser' });
        client.send({ type: 'markdown', file: session.markdown });
        if (reconnected) for (const lost of lspLostListeners.values()) lost();
    }

    /** For browser tests only: with `?test-frame` in the page's address, the build results come from
     *  `window.papersTestFrame(message)` instead of the frame, so tests can show each preview state without a TeX engine.
     *  Harmless otherwise: it only feeds this page what its own script could set anyway. */
    const testFrame = typeof location !== 'undefined' && new URLSearchParams(location.search).has('test-frame');
    const fromFrame = (m: FrameMessage): void => {
        if (testFrame && (m.type === 'built' || m.type === 'service' || m.type === 'status')) return;
        handle(m);
    };
    if (testFrame) Object.assign(window, { papersTestFrame: handle });

    $effect(() => {
        if (!frame) return;
        const c = new FrameClient(frame, contentOrigin, fromFrame, sendAll);
        client = c;
        return () => {
            c.dispose();
            client = null;
        };
    });

    // Every edit, as the files that changed since the last message (build inputs too: they move and go).
    $effect(() => {
        const now: Record<string, FileContents> = { ...session.assets, ...session.files };
        const changes: { path: string; contents: FileContents | null }[] = [];
        for (const [path, text] of Object.entries(now)) if (sent[path] !== text) changes.push({ path, contents: text });
        for (const path of Object.keys(sent)) if (!(path in now)) changes.push({ path, contents: null });
        if (!changes.length || !client) return;
        sent = { ...now };
        client.send({ type: 'files', changes });
    });

    // What the project's earlier builds read, as soon as the room says (the frame fetches each path once).
    $effect(() => {
        const paths = session.ahead;
        if (paths.length > 0) client?.send({ type: 'ahead', paths: [...paths] });
    });

    // A Markdown file in front: the frame shows it, rendered, in place of the document.
    $effect(() => {
        const file = session.markdown;
        client?.send({ type: 'markdown', file });
    });

    $effect(() => {
        const root = session.root;
        const e = engine;
        if (root) client?.send({ type: 'root', root, engine: e });
    });

    // The preview follows the cursor, gliding only when the spot is off-screen; a cursor it placed itself moves nothing.
    $effect(() => {
        const c = session.cursor;
        if (c.file) client?.send({ type: 'reveal', at: { file: c.file, line: c.line, column: c.col }, mode: session.cursorFrom === 'preview' ? 'stay' : 'follow' });
    });

    $effect(() => {
        const lines = $state.snapshot(session.selection);
        // A selection the source took from the preview is the preview's own already.
        if (session.selectionFrom === 'source') client?.send({ type: 'mirror', lines });
    });

    $effect(() => {
        const marks: PreviewMark[] = [];
        for (const t of session.visibleThreads) {
            const a = session.anchors[t.id];
            if (!a || t.root.resolved) continue;
            // With columns: the preview marks the commented words, not their lines, where it can place them.
            const kind = t.id === session.activeThread ? 'active' : 'comment';
            marks.push({ id: t.id, file: t.file, startLine: a.startLine, endLine: a.endLine, startColumn: a.startColumn, endColumn: a.endColumn, kind });
        }
        for (const s of session.suggestions) {
            const kind = s.id === session.activeThread ? 'active' : 'suggestion';
            // The struck text, when it is on one line (an insertion marks the word it is in).
            const oneLine = !s.oldText.includes('\n');
            const columns = oneLine ? { startColumn: s.col, endColumn: s.col + Math.max(1, s.oldText.length) } : {};
            marks.push({ id: s.id, file: s.file, startLine: s.line, endLine: s.line, ...columns, kind });
        }
        client?.send({ type: 'marks', marks });
    });

    $effect(() => {
        const shown = session.presence;
        // The tooltip is for someone else now, or no one: it goes. Either way the frame says again what the pointer is
        // over once it has drawn the new list.
        if (presenceTipIndex !== null && shown[presenceTipIndex]?.user !== presenceSent[presenceTipIndex]?.user) {
            presenceTipIndex = null;
            tipAt.current = null;
        }
        presenceSent = shown;
        const list = shown.map((p) => previewPresence(p, session.users[p.user]));
        client?.send({ type: 'presence', presence: list });
    });

    $effect(() => {
        // Not back to the frame what the frame has just said: in the middle of a pinch it is further already.
        const zoom = session.zoom;
        if (zoom === zoomed) return;
        zoomed = null;
        client?.send({ type: 'zoom', zoom });
    });

    $effect(() => {
        client?.send({ type: 'theme', dark: session.dark });
    });

    // --- Build on this computer ---------------------------------------------------------------------------------------

    let runner: RunnerClient | null = null;
    let runnerTimer = 0;
    onDestroy(() => {
        clearTimeout(runnerTimer);
        runner?.close();
        runner = null;
        tipAt.current = null;
    });

    /** What the frame is told of `p`, whose user is `u` (when known): where they are, and how to draw their avatar. */
    function previewPresence(p: Presence, u: User | undefined): PreviewPresence {
        const shown: PreviewPresence = { user: p.user, file: p.file, line: p.line, initial: u?.initials ?? '?', hue: u?.hue ?? 0 };
        return u?.picture === undefined ? shown : { ...shown, picture: u.picture };
    }

    /** `r`, in the frame's viewport pixels, in the page's, cut to the frame's box `f`: the frame says where, and cannot
     *  place a tooltip outside itself. Null when none of it is in the frame. */
    function inFrame(f: DOMRect, r: ViewportRect): Rect | null {
        const left = Math.max(f.left, f.left + r.left);
        const top = Math.max(f.top, f.top + r.top);
        const right = Math.min(f.right, f.left + r.right);
        const bottom = Math.min(f.bottom, f.top + r.bottom);
        return right > left && bottom > top ? { left, top, width: right - left, height: bottom - top } : null;
    }

    /** Scrolls the preview to the top of page `page` (from 1; past the last, the last). */
    export function goToPage(page: number): void {
        client?.send({ type: 'page', page });
    }

    /** Connects to `papers serve` with a paired token; the builder menu calls it. */
    export function connectComputer(token: string): void {
        runner?.close();
        const r = new RunnerClient(token, {
            ready: (info) => {
                session.computer = info;
                session.builder = 'computer';
            },
            status: () => (session.build = { ...session.build, status: 'compiling' }),
            built: (b) => {
                client?.send({ type: 'output', ok: b.ok, pdf: b.pdf, synctex: b.synctex, ms: b.ms, diagnostics: b.diagnostics.map((d) => ({ file: d.file ?? session.root, line: d.line ?? 1, severity: d.severity, message: d.message })) });
            },
            closed: (reason) => {
                if (runner !== r) return;
                runner = null;
                session.computer = null;
                session.builder = 'browser';
                session.flash(reason);
            },
        });
        runner = r;
    }

    $effect(() => {
        client?.send({ type: 'builder', builder: session.builder === 'computer' ? 'external' : 'browser' });
    });

    $effect(() => {
        client?.send({ type: 'incremental', on: buildSettings.incremental });
    });

    // On this computer: the files and a build, shortly after every change.
    $effect(() => {
        if (session.builder !== 'computer') return;
        const files = { ...session.assets, ...session.files };
        const root = session.root;
        clearTimeout(runnerTimer);
        runnerTimer = window.setTimeout(() => {
            if (!runner || !root) return;
            session.build = { ...session.build, status: 'compiling' };
            runner.build(files, root);
        }, 400);
    });

    /** Asks the frame to start whatever failed to load again, and build. */
    /** Prints the shown build: the frame opens the browser's print dialog for its pages (the sandbox's `allow-modals`
     *  is for that dialog). Nothing happens when no build is shown. */
    export function print(): void {
        client?.send({ type: 'print' });
    }

    /** Saves the shown build's PDF as a file named after `name` (`pdfName`). The frame hands the PDF over and the app
     *  saves it, unopened: a download started inside a cross-origin frame does not work in every browser. Nothing
     *  happens when no build is shown, or when the frame does not answer within five seconds. */
    export function download(name: string): void {
        const asked = { name: pdfName(name) };
        saving = asked;
        client?.send({ type: 'pdf?' });
        setTimeout(() => {
            if (saving === asked) saving = null;
        }, 5000);
    }

    export function retry(): void {
        session.service = null;
        client?.send({ type: 'retry' });
    }

    /** Shows `at`, always, with a flash. */
    export function show(at: SourcePoint): void {
        client?.send({ type: 'reveal', at, mode: 'jump' });
    }

    /** The source line in the middle of the preview, or null. */
    export function centre(): Promise<SourcePoint | null> {
        return new Promise((resolve) => {
            centreWaiter = resolve;
            client?.send({ type: 'centre?' });
            setTimeout(() => {
                if (centreWaiter === resolve) {
                    centreWaiter = null;
                    resolve(null);
                }
            }, 500);
        });
    }

    /** Moves the keyboard focus into the preview frame. */
    export function focus(): void {
        frame?.focus();
    }

    // --- language servers, which run in the frame ------------------------------------------------------------------------

    const lspListeners = new Map<LanguageServer, (message: unknown) => void>();
    const lspStatusListeners = new Map<LanguageServer, (status: 'starting' | 'ready' | 'failed', detail: string) => void>();
    const lspLostListeners = new Map<LanguageServer, () => void>();

    /** Starts `server` in the frame; its messages go to `listener`, what the frame says of it to `onStatus`, and
     *  `onLost` is called when the frame reloaded and the server is gone (the caller starts it again, client and all). */
    export function startServer(
        server: LanguageServer,
        listener: (message: unknown) => void,
        onStatus: (status: 'starting' | 'ready' | 'failed', detail: string) => void,
        onLost: () => void,
    ): void {
        lspListeners.set(server, listener);
        lspStatusListeners.set(server, onStatus);
        lspLostListeners.set(server, onLost);
        client?.send({ type: 'lsp-start', server });
    }

    /** Stops `server` in the frame, for a retry. */
    export function stopServer(server: LanguageServer): void {
        lspListeners.delete(server);
        lspStatusListeners.delete(server);
        lspLostListeners.delete(server);
        client?.send({ type: 'lsp-stop', server });
    }

    /** Sends `message` to `server` in the frame, queued until the frame has connected. */
    export function lspSend(server: LanguageServer, message: unknown): void {
        client?.send({ type: 'lsp', server, message });
    }
</script>

<iframe
    bind:this={frame}
    class="pv-frame"
    title="Preview"
    src="{contentOrigin}/frame"
    allow="cross-origin-isolated; clipboard-write"
    sandbox="allow-scripts allow-same-origin allow-modals"
    referrerpolicy="no-referrer"
    data-pane="preview"
></iframe>

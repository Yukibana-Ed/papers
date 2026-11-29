<script lang="ts">
    import { dialogFocus } from '#lib/ui/focus.ts';
    import { commandFor } from './commands.ts';
    import { keepInView, under } from '#lib/ui/place.ts';
    import { chooseTheme, readTheme } from '@yukibana/design/theme';
    import type { FrameMessage, SourceLines, SourcePoint, ViewportRect, Zoom } from '@yukibana/papers-frame-protocol';
    import { anchorOf } from '#lib/comments/lines-anchor.ts';
    import { onDestroy, onMount, untrack } from 'svelte';
    import { SvelteSet } from 'svelte/reactivity';
    import { allFolders, foldersOf, treeRows } from '#lib/model/filetree.ts';
    import { sortPaths } from '#lib/project/load.ts';
    import { sourceFiles, sourcesName } from '#lib/project/sources.ts';
    import { saveFile } from '#lib/ui/save.ts';
    import type { CommentOps } from '#lib/comments/ops.ts';
    import type { SourceEditor } from '#lib/editor/source-editor.ts';
    import BuilderMenu from '#lib/preview/BuilderMenu.svelte';
    import { nextProblem, type Problem } from '#lib/problems/model.ts';
    import PreviewErrors from '#lib/problems/PreviewErrors.svelte';
    import ProblemsPanel from '#lib/problems/ProblemsPanel.svelte';
    import ServiceState from '#lib/problems/ServiceState.svelte';
    import Preview from '#lib/preview/Preview.svelte';
    import PageField from '#lib/preview/PageField.svelte';
    import ZoomField from '#lib/preview/ZoomField.svelte';
    import type { RoomClient } from '#lib/room/client.ts';
    import type { Session } from '#lib/session.svelte.ts';
    import Icon from '#lib/ui/Icon.svelte';
    import type { IconName } from '#lib/ui/icons.ts';
    import TooltipLayer from '#lib/ui/TooltipLayer.svelte';
    import { tip } from '#lib/ui/tooltip.ts';
    import type { Command } from './commands.ts';
    import { createDock, type Dock, type Front } from './dock.svelte.ts';
    import Header from './Header.svelte';
    import { CommentHover } from '#lib/comments/hover.svelte.ts';
    import Palette from './Palette.svelte';

    /** The editor: header, rail and panels, source, preview. */
    let { session: s, contentOrigin, room = null }: { session: Session; contentOrigin: string; room?: RoomClient | null } = $props();

    let host = $state<HTMLDivElement | null>(null);
    let dockEl = $state<HTMLDivElement | null>(null);
    let dock = $state<Dock | null>(null);
    let editor = $state<SourceEditor | null>(null);
    let preview = $state<ReturnType<typeof Preview> | null>(null);
    /** The fits the zoom's popover offers. */
    const ZOOMS: readonly { zoom: Zoom; name: string }[] = [
        { zoom: 'page', name: 'Fit page' },
        { zoom: 'width', name: 'Fit width' },
        { zoom: 1, name: '100%' },
    ];
    let selButton = $state<number | null>(null);

    /** The side panel's width in pixels, as the user dragged it; kept across visits. */
    const PANEL = { key: 'papers.panel', initial: 300, min: 200, max: 640, step: 16 };
    let panelWidth = $state(PANEL.initial);
    onMount(() => {
        try {
            const kept = Number(localStorage.getItem(PANEL.key));
            if (Number.isFinite(kept) && kept >= PANEL.min) panelWidth = Math.min(kept, PANEL.max);
        } catch {
            // Storage is off: the panel keeps its first width.
        }
    });

    /** Sets the panel's width, within its limits and never more than 60% of the window, and remembers it. */
    function setPanelWidth(w: number): void {
        panelWidth = Math.round(Math.max(PANEL.min, Math.min(w, PANEL.max, window.innerWidth * 0.6)));
        try {
            localStorage.setItem(PANEL.key, String(panelWidth));
        } catch {
            // Storage is off: the width lasts for this visit.
        }
    }

    /** Dragging the panel's edge: the edge moves as far as the pointer does. The handle captures the pointer, so the
     *  drag goes on over the preview's frame. */
    function onPanelDrag(e: PointerEvent & { currentTarget: HTMLElement }): void {
        if (e.button !== 0) return;
        e.preventDefault();
        const handle = e.currentTarget;
        const from = { x: e.clientX, width: panelWidth };
        handle.setPointerCapture(e.pointerId);
        const move = (m: PointerEvent): void => setPanelWidth(from.width + m.clientX - from.x);
        const end = (): void => {
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', end);
            handle.removeEventListener('pointercancel', end);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
    }

    function onPanelKey(e: KeyboardEvent): void {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home') return;
        e.preventDefault();
        setPanelWidth(e.key === 'Home' ? PANEL.initial : panelWidth + (e.key === 'ArrowRight' ? PANEL.step : -PANEL.step));
    }
    const short = (f: string): string => f.split('/').pop() ?? f;
    const narrow = (): boolean => matchMedia('(max-width: 900px)').matches;

    onMount(() => {
        s.theme = readTheme();
        const media = matchMedia('(prefers-color-scheme: dark)');
        const onMedia = (): void => {
            s.systemDark = media.matches;
        };
        onMedia();
        media.addEventListener('change', onMedia);
        // The page's theme is the one source of truth (the editor follows it by itself); the session mirrors it for the
        // chrome and the preview, whoever changes it.
        const themeObserver = new MutationObserver(() => (s.theme = readTheme()));
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        let disposed = false;
        let ed: SourceEditor | null = null;
        // The layout first: the editor is made in the part of it that `host` is.
        const made = dockEl === null ? null : createDock(dockEl, s, { editor: editorPart, preview: previewPart, fileTab, before, after });
        dock = made;
        void import('#lib/editor/source-editor.ts').then(({ SourceEditor }) => {
            if (disposed || !host) return;
            ed = new SourceEditor(host, s.files, s.activeFile, s.me, {
                change: (f, text) => s.edit(f, text),
                cursor: (c) => s.setCursor(c, fromPreview || jumping ? 'preview' : 'source'),
                selection: (sel) => {
                    s.selectionFrom = fromPreview ? 'preview' : 'source';
                    if (!fromPreview) previewSelected = false;
                    s.selection = sel;
                },
                openThread: (id, opts) => focusItem(id, opts),
                anchors: (a) => (s.anchors = { ...a }),
                suggestions: (list) => (s.suggestions = [...list]),
                selectionButton: (top) => (selButton = top),
                open: (f, line, col) => openFile(f, line, col),
                hoverThreads: (ids, at, x) => {
                    if (at) hover.over(ids, at, 'editor', x);
                    else hover.leave();
                },
            });
            editor = ed;
            // Browser tests read the editor's state through this; nothing else does.
            if (navigator.webdriver) Reflect.set(window, '__papersTest', { editor: ed, session: s });
        });
        return () => {
            disposed = true;
            media.removeEventListener('change', onMedia);
            themeObserver.disconnect();
            ed?.dispose();
            made?.dispose();
        };
    });

    // The layout follows the session's tabs and the file in front.
    $effect(() => dock?.sync());

    // The editor follows the session.
    $effect(() => editor?.show(s.activeFile));
    $effect(() => editor?.setThreads(s.visibleThreads, s.activeThread));
    $effect(() => editor?.setSuggestMode(s.suggestMode));
    $effect(() => editor?.setReadOnly(s.readOnly));
    $effect(() => editor?.setPresence(s.presence, s.users));
    // One selection: text selected in the preview is the source editor's selection, and goes when the preview's does.
    $effect(() => {
        const lines = s.mirror;
        const ed = editor;
        if (!ed) return;
        untrack(() => {
            if (lines !== null && Object.hasOwn(s.files, lines.file)) {
                asPreview(() => ed.selectLines(lines, false));
                previewSelected = true;
            } else if (previewSelected) {
                previewSelected = false;
                asPreview(() => ed.collapseSelection());
            }
        });
    });
    $effect(() => editor?.setProjectPaths([...Object.keys(s.files), ...Object.keys(s.assets)]));
    // The settled build's problems (language servers mark their own); notes only when the Problems panel shows them.
    $effect(() =>
        editor?.setDiagnostics(
            s.problems.filter((p) => p.sources.includes('build') && (p.severity !== 'info' || s.showNotes)).map((p) => ({ file: p.file, line: p.line, severity: p.severity, message: p.message })),
        ),
    );
    let seeded = false;
    $effect(() => {
        if (editor && !seeded && !room) {
            seeded = true;
            void import('#lib/demo/project.ts').then(({ SUGGESTIONS }) => editor?.addSuggestions(SUGGESTIONS, s.users));
        }
    });

    // Typst projects get tinymist, which runs in the content frame: started once the editor's models exist, so they open
    // on it at once.
    let languageClient: { dispose(): void } | null = null;
    let lspStarts = $state(0);

    /** Starts tinymist in the frame and its client here. The status shown is the client's, told by the frame when the
     *  server fails (missing files, a crash), and "the preview frame cannot be reached" when the frame never said a word. */
    function startTypstServer(p: NonNullable<typeof preview>): void {
        // Disposing before the modules have loaded cancels the start: no server, no client.
        let cancelled = false;
        let c: { dispose(): void } | null = null;
        languageClient = {
            dispose: () => {
                cancelled = true;
                c?.dispose();
            },
        };
        s.languageServer = { status: 'starting', detail: '' };
        void Promise.all([import('#lib/lsp/client.ts'), import('#lib/lsp/tinymist.ts')]).then(([{ LanguageClient }, { tinymistProfile }]) => {
            if (cancelled) return;
            let client: InstanceType<typeof LanguageClient> | null = null;
            let heard = false;
            // The server first, then the client, whose first message (initialize) must find it.
            p.startServer(
                'tinymist',
                (m) => client?.receive(m as Parameters<InstanceType<typeof LanguageClient>['receive']>[0]),
                (status, detail) => {
                    heard = true;
                    if (status === 'failed') client?.fail(detail);
                },
                // A reloaded frame lost the server: a new client, whose initialize the new server answers.
                retryLanguageServer,
            );
            client = new LanguageClient('typst', 'tinymist', (m) => p.lspSend('tinymist', m), tinymistProfile((path) => s.assets[path]), (st) => {
                if (cancelled) return;
                if (st.status === 'unavailable') s.languageServer = { status: 'failed', detail: heard ? st.detail : 'the preview frame cannot be reached' };
                else s.languageServer = { status: st.status, detail: '' };
            }, (file, items) => s.setLanguageProblems('tinymist', file, items));
            c = client;
        });
    }

    /** Stops the Typst language server and starts it again. */
    function retryLanguageServer(): void {
        const p = preview;
        if (!p) return;
        languageClient?.dispose();
        languageClient = null;
        p.stopServer('tinymist');
        lspStarts++;
    }

    $effect(() => {
        void lspStarts;
        const p = preview;
        // Only once Typst is in use (its document or a Typst file open): the server is 8.5 MB, which a LaTeX paper
        // would load for nothing on its first visit.
        if (!editor || !p || languageClient || !(s.root.endsWith('.typ') || s.activeFile.endsWith('.typ'))) return;
        startTypstServer(p);
    });
    onDestroy(() => languageClient?.dispose());

    // A repository's session: every file of the room bound to its model, and files others open bound as they come.
    $effect(() => {
        const ed = editor;
        // The demo has no room, but a document of its own (`Session.source`).
        const files = room?.files ?? s.source?.files;
        if (!ed || !files) return;
        for (const [path, text] of files) ed.bind(path, text);
        // Only paths that got a (new) text: edits inside a text do not reach this observer, and a deleted path has none.
        const onFiles = (e: { changes: { keys: Map<string, { action: 'add' | 'update' | 'delete' }> } }): void => {
            for (const [path, change] of e.changes.keys) {
                if (change.action === 'delete') continue;
                const text = files.get(path);
                if (text) ed.bind(path, text);
            }
        };
        files.observe(onFiles);
        return () => files.unobserve(onFiles);
    });

    /** Saves the built PDF under the document's name: `paper/main.tex` gives `main.pdf`. */
    function downloadPdf(): void {
        preview?.download(s.root.replace(/\.[^./]*$/, ''));
    }

    /** How far the sources' zip is, while it is being made: files packed of all. */
    let zipping = $state<{ done: number; total: number } | null>(null);

    /** Saves every file of the project, as it is now, as `<repository>-<branch>.zip`: the files not loaded are read
     *  from GitHub first. One at a time: asked again while one is being made, nothing more happens. */
    async function downloadSources(): Promise<void> {
        if (zipping !== null) return;
        zipping = { done: 0, total: 0 };
        const name = sourcesName(s);
        const backend = s.backend;
        try {
            const { zip } = await import('#lib/project/zip.ts');
            const files = sourceFiles(s, name, backend === null ? null : (path) => backend.read(path));
            const archive = await zip(files, (done, total) => (zipping = { done, total }));
            saveFile(archive, `${name}.zip`);
        } catch (e) {
            s.flash(e instanceof Error ? `Download failed: ${e.message}` : 'Download failed');
        } finally {
            zipping = null;
        }
    }

    function setTheme(t: 'light' | 'dark' | 'system'): void {
        chooseTheme(t);
        s.theme = t;
    }

    // --- actions -----------------------------------------------------------------------------------------------------

    function openFile(f: string, line?: number, col = 1): void {
        s.openFile(f);
        if (line !== undefined) setTimeout(() => editor?.reveal(f, line, col), 0);
    }

    function focusItem(id: string, opts: { open?: boolean; fromText?: boolean } = {}): void {
        if (opts.open) hover.hide();
        s.activeThread = id;
        if (opts.open) s.panel = 'comments';
        if (opts.fromText) return;
        const file = s.threads.find((t) => t.id === id)?.file ?? s.suggestions.find((x) => x.id === id)?.file;
        if (file) s.openFile(file);
        setTimeout(() => editor?.revealItem(id), 0);
    }

    /** Comment (Ctrl+Alt+M): on a selection, starts a thread on it; on commented text, opens its comments there. */
    function newComment(): void {
        const sel = editor?.selection();
        const here = sel ? null : editor?.threadsAtCursor();
        if (here) {
            hover.show(here.ids, here.at);
            hover.pinned = true;
            return;
        }
        if (!sel) return s.flash('Select text first');
        s.startThread(sel.file, sel.quote, sel.range);
    }

    /** The comment card over commented text, in the editor or the preview. */
    const hover = new CommentHover();

    const ops: CommentOps = {
        get session() {
            return s;
        },
        focusItem,
        newComment,
        acceptReplacement(threadId, commentId) {
            const text = s.replacementOf(threadId, commentId);
            if (text === null) return;
            editor?.replaceAnchor(threadId, text);
            s.replacementAccepted(threadId, commentId, text);
        },
        acceptSuggestion(id) {
            const by = s.suggestions.find((x) => x.id === id)?.author ?? s.me;
            // What accepting inserts is credited to whoever suggested it.
            if (s.source) s.source.accepting(by, () => editor?.acceptSuggestion(id));
            else editor?.acceptSuggestion(id);
        },
        rejectSuggestion: (id) => editor?.rejectSuggestion(id),
        discussSuggestion(id, body) {
            const place = editor?.suggestionPlace(id);
            if (place) s.comment(place.file, place.quote, place.range, body);
        },
    };

    async function jumpOther(): Promise<void> {
        if (narrow()) {
            s.narrowPane = s.narrowPane === 'source' ? 'preview' : 'source';
            preview?.show({ file: s.cursor.file, line: s.cursor.line });
            return;
        }
        if (document.activeElement?.matches('[data-pane="preview"]')) {
            const at = await preview?.centre();
            if (at) openFile(at.file, at.line);
        } else {
            // With the column: the preview flashes the word the cursor is in, where it can place it.
            preview?.show({ file: s.cursor.file, line: s.cursor.line, column: s.cursor.col });
            preview?.focus();
        }
    }

    /** A click in the preview: open its source at the word clicked, selected. */
    /** The editor takes the keyboard a moment after a click in the preview has shown the source, unless the click
     *  became a double or triple click there (which selects in the preview, and must keep the focus to finish). */
    let focusAfterJump = 0;
    const JUMP_FOCUS_MS = 300;
    $effect(() => {
        if (s.mirror !== null) clearTimeout(focusAfterJump);
    });

    /** True while the editor's selection is being set from the preview: the editor's news of it says so. */
    let fromPreview = false;
    /** True while the editor's selection is the one made in the preview. */
    let previewSelected = false;
    function asPreview(run: () => void): void {
        fromPreview = true;
        try {
            run();
        } finally {
            fromPreview = false;
        }
    }

    /** True from a click in the preview until the caret is where it points: the caret's moves in between are the click's. */
    let jumping = false;

    function onJump(at: SourcePoint, word: string | null): void {
        // The frame may point into files the build made (paper.bbl): only project files open.
        if (!Object.hasOwn(s.files, at.file)) return;
        if (narrow()) s.narrowPane = 'source';
        jumping = true;
        s.openFile(at.file);
        clearTimeout(focusAfterJump);
        focusAfterJump = window.setTimeout(() => editor?.focus(), JUMP_FOCUS_MS);
        // A column from the frame is exact, to the character the click was on: the caret goes there at once.
        if (at.column !== undefined) {
            const column = at.column;
            // The click cleared the preview's own selection and highlight: the caret is not news to it.
            setTimeout(() => {
                asPreview(() => editor?.reveal(at.file, at.line, column, { focus: false }));
                jumping = false;
            }, 0);
            return;
        }
        // Only the line is known: the first place the clicked word appears on it.
        const text = editor?.lineText(at.file, at.line) ?? '';
        const i = word ? text.indexOf(word) : -1;
        const col = i >= 0 ? i + 1 : 1;
        // From the preview too: what it selects in the source is not news to the preview, which may have a selection
        // of its own by now (the second and third click of three).
        setTimeout(() => {
            asPreview(() => {
                if (word && i >= 0) editor?.reveal(at.file, at.line, col, { focus: false, select: { startLineNumber: at.line, startColumn: col, endLineNumber: at.line, endColumn: col + word.length } });
                else editor?.reveal(at.file, at.line, col, { focus: false });
            });
            jumping = false;
        }, 0);
    }

    /** Where the preview's selection is, for the comment box under it, and the source lines it was on. */
    let selectionBox = $state<ViewportRect | null>(null);
    let selectionLines: SourceLines | null = null;
    let previewBox = $state<{ type(text: string): void } | null>(null);

    function onSelectionBox(rect: ViewportRect | null): void {
        selectionBox = rect;
        if (rect !== null && s.mirror !== null) selectionLines = s.mirror;
    }

    /** Posts a team thread with `body` on the text last selected in the preview, at its source, and shows it in the
     *  Comments panel. */
    function postFromPreview(body: string): void {
        const lines = selectionLines;
        const text = lines && Object.hasOwn(s.files, lines.file) ? s.files[lines.file] : undefined;
        const at = lines && text !== undefined ? anchorOf(text, lines) : null;
        if (!lines || !at) return s.flash('Select text first');
        s.comment(lines.file, at.quote, at.range, body);
        s.panel = 'comments';
    }

    // --- commands and shortcuts --------------------------------------------------------------------------------------

    const commands = $derived<Command[]>([
        { id: 'commit', name: 'Commit', kbd: 'Ctrl+S', run: () => void (s.readOnly || (s.popover = 'commit')) },
        { id: 'close-tab', name: 'Close tab', kbd: 'Ctrl+Alt+W', run: () => s.activeFile && s.closeTab(s.activeFile) },
        { id: 'new', name: 'New paper', run: () => location.assign('/new') },
        { id: 'suggest', name: s.suggestMode ? 'Stop suggesting' : 'Suggest edits', kbd: 'Ctrl+Alt+S', run: () => (s.suggestMode = !s.suggestMode) },
        { id: 'comment', name: 'Comment', kbd: 'Ctrl+Alt+M', run: newComment },
        { id: 'jump', name: 'Jump to the other side', kbd: 'Ctrl+J', run: () => void jumpOther() },
        { id: 'outline', name: 'Outline', kbd: 'Ctrl+Shift+O', run: () => s.togglePanel('outline') },
        { id: 'files', name: 'Files', kbd: 'Ctrl+Shift+E', run: () => s.togglePanel('files') },
        { id: 'comments', name: 'Comments', kbd: 'Ctrl+Shift+M', run: () => s.togglePanel('comments') },
        { id: 'problems', name: 'Problems', kbd: 'Ctrl+Shift+Y', run: () => s.togglePanel('problems') },
        { id: 'problem-next', name: 'Next problem', kbd: 'F8', run: () => stepProblem(1) },
        { id: 'problem-prev', name: 'Previous problem', kbd: 'Shift+F8', run: () => stepProblem(-1) },
        { id: 'build-log', name: 'Show build log', run: showLog },
        { id: 'log', name: 'Show log', run: () => (s.popover = 'log') },
        ...s.branchNames.filter((b) => b !== s.branch).map((b) => ({ id: `br-${b}`, name: `Switch to ${b}`, run: () => s.switchBranch(b) })),
        { id: 'newbranch', name: 'New branch', run: () => (s.popover = 'branch') },
        ...s.order.map((f) => ({ id: `f-${f}`, name: f, kind: 'file' as const, run: () => openFile(f) })),
        { id: 'print', name: 'Print', kbd: 'Ctrl+P', run: () => preview?.print() },
        { id: 'download', name: 'Download PDF', run: downloadPdf },
        { id: 'download-sources', name: 'Download sources', run: () => void downloadSources() },
        { id: 'zoomin', name: 'Zoom in', kbd: 'Ctrl+=', run: () => s.zoomStep(1, 0.1) },
        { id: 'zoomout', name: 'Zoom out', kbd: 'Ctrl+-', run: () => s.zoomStep(-1, 0.1) },
        { id: 'fitpage', name: 'Fit page', run: () => s.zoomTo('page') },
        { id: 'fitwidth', name: 'Fit width', run: () => s.zoomTo('width') },
        { id: 'actualsize', name: 'Actual size', run: () => s.zoomTo(1) },
        { id: 'theme-light', name: 'Light theme', run: () => setTheme('light') },
        { id: 'theme-dark', name: 'Dark theme', run: () => setTheme('dark') },
        { id: 'theme-system', name: 'System theme', run: () => setTheme('system') },
    ]);

    const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

    function runKey(id: string): void {
        if (id === 'palette') s.palette = !s.palette;
        else if (id === 'commit') {
            if (s.popover === 'commit') void s.commit();
            else if (s.uncommitted && !s.readOnly) s.popover = 'commit';
        } else commands.find((c) => c.id === id)?.run();
    }

    function onKeydown(e: KeyboardEvent): void {
        // AltGr is Ctrl+Alt to the browser on Windows: it types a character, it is no shortcut.
        if (e.getModifierState('AltGraph')) return;
        const id = commandFor({ key: e.key, code: e.code, ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey, alt: e.altKey, mac: MAC });
        if (!id) return;
        // In a comment's editor Ctrl+K makes a link; the palette is Ctrl+Shift+P there.
        if (id === 'palette' && !e.shiftKey && e.target instanceof Element && e.target.closest('.ProseMirror')) return;
        e.preventDefault();
        e.stopPropagation();
        runKey(id);
    }

    /** The shortcuts the content frame may forward: the frame runs untrusted content, so a forwarded key can only open
     *  or move things (or ask the frame to print what it shows), never commit, accept, delete or change the document. */
    const FRAME_SAFE: ReadonlySet<string> = new Set(['palette', 'jump', 'outline', 'files', 'comments', 'zoomin', 'zoomout', 'print']);

    function onFrameKey(m: Extract<FrameMessage, { type: 'key' }>): void {
        const id = commandFor({ ...m, mac: MAC });
        if (id && FRAME_SAFE.has(id)) runKey(id);
        // Ctrl+S from the preview opens the commit popover; committing takes a key press in the app itself.
        else if (id === 'commit' && s.popover !== 'commit' && s.uncommitted) s.popover = 'commit';
    }

    function onMousedown(e: MouseEvent): void {
        if (s.popover && e.target instanceof Element && !e.target.closest('.popover, [data-popover-anchor], .yk-toast')) s.popover = null;
    }

    /** What a revert did, for its toast: deleting a new file, restoring a deleted one, or reverting changes. */
    function revertSaid(file: string, before: string, after: string): string {
        const name = file.split('/').pop() ?? file;
        if (after === '' && !(s.base[file] ?? '')) return `Deleted ${name}`;
        if (before === '') return `Restored ${name}`;
        return after === (s.base[file] ?? '') ? `Reverted ${name}` : `Reverted a change in ${name}`;
    }
    /** Hides the revert toast after six seconds, unless a newer revert replaced it. */
    function expire(key: number): () => void {
        return () => {
            const t = setTimeout(() => {
                if (s.lastRevert?.key === key) s.lastRevert = null;
            }, 6000);
            return () => clearTimeout(t);
        };
    }

    function onEscape(e: KeyboardEvent): void {
        if (e.key === 'Escape' && s.popover) s.popover = null;
    }

    const rail: readonly { id: 'outline' | 'files' | 'comments' | 'problems'; icon: IconName; name: string; kbd: string }[] = [
        { id: 'outline', icon: 'outline', name: 'Outline', kbd: 'Ctrl+Shift+O' },
        { id: 'files', icon: 'files', name: 'Files', kbd: 'Ctrl+Shift+E' },
        { id: 'comments', icon: 'comment', name: 'Comments', kbd: 'Ctrl+Shift+M' },
        { id: 'problems', icon: 'alert', name: 'Problems', kbd: 'Ctrl+Shift+Y' },
    ];

    /** Opens a problem's place in the source. */
    function openProblem(p: Problem): void {
        openFile(p.file, p.line, p.column ?? 1);
    }

    /** F8 / Shift+F8: the next or previous problem from the cursor, in document order. */
    function stepProblem(dir: 1 | -1): void {
        const p = nextProblem(s.problems, s.order, s.cursor.file, s.cursor.line, dir);
        if (p) openProblem(p);
    }

    function showLog(): void {
        s.showLog = true;
        s.panel = 'problems';
    }

    // --- the file list: folders open and close ------------------------------------------------------------------------
    /** Every file the list shows: all of the repository's, those the editor does not open too. */
    const listed = $derived([...new Set([...s.order, ...Object.keys(s.unread), ...s.otherFiles])].toSorted(sortPaths));
    /** The closed folders, kept per project in this browser. Until one is toggled, a large project has its folders
     *  closed and a small one has them open. */
    const foldersKey = untrack(() => `papers.folders.${s.repo.owner}/${s.repo.name}`);
    function keptFolders(): string[] | null {
        try {
            const kept: unknown = JSON.parse(localStorage.getItem(foldersKey) ?? 'null');
            return Array.isArray(kept) ? kept.filter((k): k is string => typeof k === 'string') : null;
        } catch {
            return null;
        }
    }
    const closedFolders = new SvelteSet<string>(untrack(() => keptFolders() ?? (listed.length > 40 ? allFolders(listed) : [])));
    const fileRows = $derived(treeRows(listed, closedFolders));
    // The folders of the file in the editor are open: the list always shows where one is.
    $effect(() => {
        for (const folder of foldersOf(s.activeFile)) closedFolders.delete(folder);
    });
    function setFolder(path: string, open: boolean): void {
        if (open) closedFolders.delete(path);
        else closedFolders.add(path);
        try {
            localStorage.setItem(foldersKey, JSON.stringify([...closedFolders]));
        } catch {
            // Without storage the folders are as they are until the page is left.
        }
    }
    /** The list by the keyboard, as a tree: Up and Down move between rows, Left closes a folder and Right opens it. */
    function onFilesKey(e: KeyboardEvent): void {
        const row = e.target instanceof HTMLElement ? e.target.closest<HTMLElement>('.row-btn') : null;
        const list = row?.closest('.filelist');
        if (row === null || list == null || e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const rows = [...list.querySelectorAll<HTMLElement>('button.row-btn')];
            rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
        } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && row.dataset['folder'] !== undefined) setFolder(row.dataset['folder'], e.key === 'ArrowRight');
        else return;
        e.preventDefault();
    }
    /** The worst problem in the files of `folder`, which a closed folder shows for them. */
    function folderProblem(folder: string): 'error' | 'warning' | undefined {
        let worst: 'error' | 'warning' | undefined;
        for (const [file, severity] of problemFiles) {
            if (!file.startsWith(`${folder}/`)) continue;
            if (severity === 'error') return 'error';
            if (severity === 'warning') worst = 'warning';
        }
        return worst;
    }

    /** Problems by file, for the file list's marks. */
    const problemFiles = $derived.by(() => {
        const m = new Map<string, 'error' | 'warning'>();
        for (const p of s.problems) {
            if (p.severity === 'error') m.set(p.file, 'error');
            else if (p.severity === 'warning' && !m.has(p.file)) m.set(p.file, 'warning');
        }
        return m;
    });
</script>

{#snippet fileTab(f: string)}
    {@const dirty = s.changes.some((c) => c.file === f)}
    <!-- Out of the tab order, like the tab itself (the dock's keys reach it); the keyboard closes with Ctrl+Alt+W. -->
    <span class="file-tab" role="presentation" data-file={f} onauxclick={(e) => e.button === 1 && s.closeTab(f)} {...tip(f, null, dirty ? 'uncommitted edits' : null)}>
        <span class="file-tab-name">{short(f)}</span>
    </span>
    <button
        type="button"
        tabindex="-1"
        class="tab-x"
        onpointerdown={(e) => e.stopPropagation()}
        onmousedown={(e) => e.stopPropagation()}
        onclick={(e) => {
            e.stopPropagation();
            s.closeTab(f);
        }}
        {...tip(`Close ${short(f)}`, 'Ctrl+Alt+W')}
    >
        <Icon name="x" size={12} />
    </button>
    {#if dirty}<span class="tab-dot"></span>{/if}
{/snippet}

{#snippet editorPart(_: null)}
    <div class="editor-host-wrap">
        <div class="editor-host" bind:this={host}></div>
        {#if selButton !== null}
            <button type="button" class="sel-comment yk-icon-btn" style:top="{selButton}px" onmousedown={(e) => e.preventDefault()} onclick={newComment} {...tip('Comment', 'Ctrl+Alt+M', null, 'right')}>
                <Icon name="comment" />
            </button>
        {/if}
    </div>
{/snippet}

{#snippet before(front: Front)}
    {#if front === 'preview'}
            {#if s.roots.length > 1}
                <button type="button" class="pv-doc" class:is-open={s.popover === 'doc'} data-popover-anchor onclick={() => s.togglePopover('doc')} {...tip('Document', null, s.pinnedRoot ? 'pinned' : 'follows the file you edit')}>
                    {#if s.pinnedRoot}<Icon name="pin" size={12} />{/if}
                    {short(s.root)}
                    <Icon name="chevron" size={12} />
                </button>
            {:else}
                <span class="pv-doc static">{short(s.root)}</span>
            {/if}
            {#if s.problemCounts.error > 0}
                <button type="button" class="pv-count sev-error" onclick={() => (s.panel = 'problems')} {...tip('Problems', 'Ctrl+Shift+Y', `${s.problemCounts.error} ${s.problemCounts.error === 1 ? 'error' : 'errors'}`)}>
                    <Icon name="alert" size={13} />{s.problemCounts.error}
                </button>
            {/if}
            {#if s.problemCounts.warning > 0}
                <button type="button" class="pv-count sev-warning" onclick={() => (s.panel = 'problems')} {...tip('Problems', 'Ctrl+Shift+Y', `${s.problemCounts.warning} ${s.problemCounts.warning === 1 ? 'warning' : 'warnings'}`)}>
                    <Icon name="warning" size={13} />{s.problemCounts.warning}
                </button>
            {/if}
    {/if}
{/snippet}

{#snippet after(front: Front)}
    {#if front === 'preview'}
            {#if s.build.status !== 'idle'}
                <span class="yk-spinner pv-spin" role="status" aria-label={s.build.status === 'loading' ? 'Loading TeX' : 'Compiling'}></span>
            {/if}
            {#if s.build.pages > 0}
                <PageField page={s.page} pages={s.build.pages} ms={s.build.ms} onGo={(n) => preview?.goToPage(n)} />
            {/if}
            <button type="button" class="yk-icon-btn icon-xs" onclick={() => s.zoomStep(-1, 0.1)} {...tip('Zoom out', 'Ctrl+-')}><Icon name="minus" size={14} /></button>
            <ZoomField session={s} />
            <button type="button" class="yk-icon-btn icon-xs" onclick={() => s.zoomStep(1, 0.1)} {...tip('Zoom in', 'Ctrl+=')}><Icon name="plus" size={14} /></button>
            <button type="button" class="yk-icon-btn icon-xs" disabled={s.build.pages === 0} onclick={downloadPdf} {...tip('Download', null, 'the PDF')}><Icon name="download" size={14} /></button>
            <button
                type="button"
                class="backend"
                class:is-open={s.popover === 'builder'}
                data-popover-anchor
                onclick={() => s.togglePopover('builder')}
                {...tip(s.builder === 'computer' ? 'This computer' : 'Browser', null, s.builder === 'computer' ? 'papers serve, sandboxed' : 'TeX Live 2026, in this tab')}
            >
                <Icon name={s.builder === 'computer' ? 'doc' : 'globe'} size={12} />
                {s.builder === 'computer' ? 'Computer' : 'Browser'}
            </button>
    {:else if front === 'file'}
            {#if s.languageServer && s.languageServer.status === 'starting'}
                <span class="lsp-state" role="status" data-lsp="starting" {...tip('Typst language server', null, 'starting')}><span class="yk-spinner lsp-spin"></span></span>
            {:else if s.languageServer && s.languageServer.status === 'failed'}
                <button type="button" class="lsp-state is-failed" data-lsp="failed" onclick={retryLanguageServer} {...tip('Typst language server', null, `${s.languageServer.detail} · retry`)}>
                    <Icon name="alert" size={13} />
                </button>
            {/if}
            {#if s.suggestMode}
                <span class="yk-chip yk-chip--violet" {...tip('Suggesting', 'Ctrl+Alt+S', 'your edits wait for review')}><Icon name="suggest" />Suggesting</span>
            {/if}
    {/if}
{/snippet}

{#snippet previewPart(_: null)}
    {#if s.popover === 'builder'}
        <BuilderMenu session={s} onPaired={(token) => preview?.connectComputer(token)} />
    {/if}
    {#if s.popover === 'zoom'}
        <div class="popover pop-zoom" role="dialog" aria-label="Zoom" {@attach under('.zoom-n')} {@attach keepInView} {@attach dialogFocus}>
            {#each ZOOMS as z (z.zoom)}
                <button
                    type="button"
                    class="row-btn"
                    class:is-current={s.zoom === z.zoom}
                    onclick={() => {
                        s.zoomTo(z.zoom);
                        s.popover = null;
                    }}>{z.name}</button
                >
            {/each}
        </div>
    {/if}
    {#if s.popover === 'doc'}
        <div class="popover pop-doc" role="dialog" {@attach keepInView} {@attach dialogFocus} aria-label="Document">
            {#each s.roots as r (r)}
                <button
                    type="button"
                    class="row-btn"
                    class:is-current={r === s.root}
                    onclick={() => {
                        if (s.pinnedRoot) s.pinnedRoot = r;
                        else openFile(r);
                        s.popover = null;
                    }}
                >
                    <Icon name="doc" size={14} />
                    {r}
                </button>
            {/each}
            <div class="pop-sep"></div>
            <button
                type="button"
                class="row-btn"
                aria-pressed={s.pinnedRoot !== null}
                onclick={() => {
                    s.pinnedRoot = s.pinnedRoot ? null : s.root;
                    s.popover = null;
                }}
                {...tip(s.pinnedRoot ? 'Unpin' : 'Pin', null, s.pinnedRoot ? 'follow the file you edit' : 'keep this document')}
            >
                <Icon name="pin" size={14} />
                {s.pinnedRoot ? 'Unpin' : 'Pin'}
            </button>
        </div>
    {/if}
    <!-- The preview's states: a service failure fills it; errors list themselves at its top, over the last good PDF
         (dimmed, still scrollable and clickable) or, without one, filling it. -->
    <div class="pv-body" class:has-errors={!s.service && s.buildErrors.length > 0} class:no-pdf={s.service !== null || (s.buildErrors.length > 0 && s.shownBuild.pages === 0)}>
        {#if s.service}
            <ServiceState failure={s.service} onRetry={() => preview?.retry()} />
        {:else}
            <PreviewErrors session={s} onOpen={openProblem} onLog={showLog} />
        {/if}
        <Preview
            bind:this={preview}
            session={s}
            {contentOrigin}
            {onJump}
            {onSelectionBox}
            onType={(text) => previewBox?.type(text)}
            onKey={onFrameKey}
            onMarksHover={(ids, rect, x) => {
                // The frame's ids are only looked up: those that are not shown threads are dropped.
                const shown = ids.filter((id) => s.visibleThreads.some((t) => t.id === id && !t.root.resolved));
                if (rect && shown.length > 0) hover.over(shown, rect, 'preview', x);
                else hover.leave();
            }}
        />
    </div>
{/snippet}

<svelte:window onkeydowncapture={onKeydown} onmousedown={onMousedown} onkeydown={onEscape} />

<div class="app narrow-{s.narrowPane}" class:rail-open={s.panel !== null} style:--panel-w="{panelWidth}px">
    <Header
        session={s}
        onOpenFile={(f) => openFile(f)}
        onGoTo={(f, line, col) => openFile(f, line, col)}
        onPalette={() => (s.palette = true)}
        onShowReview={() => {
            s.commentFilter = 'github';
            s.panel = 'comments';
        }}
    />

    <nav class="rail" aria-label="Panels">
        {#each rail as r (r.id)}
            <button type="button" class="rail-btn" class:is-on={s.panel === r.id} aria-pressed={s.panel === r.id} onclick={() => s.togglePanel(r.id)} {...tip(r.name, r.kbd, null, 'right')}>
                <Icon name={r.icon} size={18} />
                {#if r.id === 'comments' && s.openCount > 0}<span class="rail-badge">{s.openCount}</span>{/if}
                {#if r.id === 'files' && s.changes.length > 0}<span class="rail-dot"></span>{/if}
                {#if r.id === 'problems' && s.problemCounts.error > 0}<span class="rail-badge rail-badge-error">{s.problemCounts.error}</span>
                {:else if r.id === 'problems' && s.problemCounts.warning > 0}<span class="rail-dot rail-dot-warning"></span>{/if}
            </button>
        {/each}
        <span class="grow"></span>
        <button type="button" class="rail-btn" onclick={() => setTheme(s.dark ? 'light' : 'dark')} {...tip(s.dark ? 'Light theme' : 'Dark theme', null, null, 'right')}>
            <Icon name={s.dark ? 'sun' : 'moon'} size={18} />
        </button>
    </nav>

    {#if s.panel}
        <aside class="panel panel-{s.panel}" aria-label={s.panel}>
            {#if s.panel === 'outline'}
                <div class="panel-head">
                    <span>Outline</span>
                    <span class="muted mono">{short(s.root)}</span>
                </div>
                <ul class="outline">
                    {#each s.headings as h (`${h.file}:${h.line}`)}
                        <li>
                            <button type="button" class="row-btn {h.kind}" class:is-current={h === s.currentHeading} onclick={() => openFile(h.file, h.line)}>
                                <span class="pv-num">{h.num}</span>
                                <span>{h.title}</span>
                            </button>
                        </li>
                    {/each}
                </ul>
            {:else if s.panel === 'files'}
                <div class="panel-head">
                    <span>Files</span>
                    <span class="grow"></span>
                    {#if zipping}<span class="muted zip-count" role="status">{zipping.done} / {zipping.total}</span>{/if}
                    <button type="button" class="yk-icon-btn icon-xs" disabled={zipping !== null} onclick={() => void downloadSources()} {...tip('Download sources', null, 'as zip')}>
                        {#if zipping}<span class="yk-spinner zip-spin" aria-label="Preparing zip"></span>{:else}<Icon name="download" size={14} />{/if}
                    </button>
                </div>
                <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                <ul class="filelist" onkeydown={onFilesKey}>
                    {#each fileRows as row (`${row.kind}:${row.path}`)}
                        {#if row.kind === 'folder'}
                            {@const worst = row.open ? undefined : folderProblem(row.path)}
                            <li>
                                <button
                                    type="button"
                                    class="row-btn folder"
                                    class:is-closed={!row.open}
                                    aria-expanded={row.open}
                                    style:padding-left="{10 + row.depth * 14}px"
                                    data-folder={row.path}
                                    onclick={() => setFolder(row.path, !row.open)}
                                    {...tip(row.path)}
                                >
                                    <Icon name="chevron" size={14} />
                                    <span>{row.name}</span>
                                    <span class="grow"></span>
                                    {#if worst === 'error'}<span class="file-problem sev-error" {...tip('Errors')}><Icon name="alert" size={12} /></span>
                                    {:else if worst === 'warning'}<span class="file-problem sev-warning" {...tip('Warnings')}><Icon name="warning" size={12} /></span>{/if}
                                </button>
                            </li>
                        {:else if s.files[row.path] === undefined}
                            {@const why = s.unread[row.path]}
                            <li>
                                <span class="row-btn is-unread" style:padding-left="{10 + row.depth * 14}px" {...tip(row.path, null, why === undefined ? 'not text' : `not loaded: ${why}`)}>
                                    <Icon name="files" size={14} />
                                    <span>{row.name}</span>
                                </span>
                            </li>
                        {:else}
                            {@const f = row.path}
                            {@const isRoot = s.roots.includes(f)}
                            <li>
                                <button
                                    type="button"
                                    class="row-btn"
                                    class:is-current={f === s.activeFile}
                                    style:padding-left="{10 + row.depth * 14}px"
                                    onclick={() => openFile(f)}
                                    {...isRoot ? tip(f, null, 'compiles by itself') : tip(f)}
                                >
                                    <Icon name={isRoot ? 'doc' : 'files'} size={14} />
                                    <span class:strong={row.depth === 0}>{row.name}</span>
                                    <span class="grow"></span>
                                    {#if problemFiles.get(f) === 'error'}<span class="file-problem sev-error" {...tip('Errors')}><Icon name="alert" size={12} /></span>
                                    {:else if problemFiles.get(f) === 'warning'}<span class="file-problem sev-warning" {...tip('Warnings')}><Icon name="warning" size={12} /></span>{/if}
                                    {#if s.changes.some((c) => c.file === f)}<span class="mod" role="img" aria-label="uncommitted">M</span>{/if}
                                </button>
                            </li>
                        {/if}
                    {/each}
                </ul>
            {:else if s.panel === 'problems'}
                <ProblemsPanel session={s} onOpen={openProblem} />
            {:else}
                {#await import('#lib/comments/CommentsPanel.svelte') then { default: CommentsPanel }}
                    <CommentsPanel {ops} />
                {/await}
            {/if}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
            <div
                class="panel-resize"
                role="separator"
                aria-orientation="vertical"
                aria-valuenow={panelWidth}
                aria-valuemin={PANEL.min}
                aria-valuemax={PANEL.max}
                tabindex="0"
                onpointerdown={onPanelDrag}
                ondblclick={() => setPanelWidth(PANEL.initial)}
                onkeydown={onPanelKey}
                {...tip('Resize', null, 'drag, or double-click to reset', 'right')}
            ></div>
        </aside>
    {/if}

    <div class="dock" bind:this={dockEl}></div>

    {#if s.palette}<Palette {commands} onClose={() => (s.palette = false)} />{/if}
    {#if selectionBox !== null || previewBox !== null}
        {#await import('#lib/comments/PreviewCommentBox.svelte') then { default: PreviewCommentBox }}
            <PreviewCommentBox bind:this={previewBox} anchor={selectionBox} onPost={postFromPreview} />
        {/await}
    {/if}
    {#if hover.open}
        {#await import('#lib/comments/CommentHoverCard.svelte') then { default: CommentHoverCard }}
            <CommentHoverCard {hover} {ops} />
        {/await}
    {/if}
    <TooltipLayer />
    {#if s.lastRevert}
        {#key s.lastRevert.key}
            <div class="yk-toast" role="status" {@attach expire(s.lastRevert.key)}>
                <span>{revertSaid(s.lastRevert.file, s.lastRevert.before, s.lastRevert.after)}</span>
                <button type="button" class="toast-undo" onclick={() => s.undoRevert()} {...tip('Undo', null, 'put the lines back')}>Undo</button>
            </div>
        {/key}
    {:else if s.toast}
        {#key s.toast.key}
            <div class="yk-toast" role="status"><span>{s.toast.text}</span></div>
        {/key}
    {/if}
</div>

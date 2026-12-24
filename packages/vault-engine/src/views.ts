// Views: what a leaf shows. The base View and ItemView plugins extend, the empty view, file and text views, and the
// Markdown view with its editor and reading view.

import type { EditorView } from '@codemirror/view';
import type { App } from './app.ts';
import { clipboardEvents, ClipboardManager } from './clipboard.ts';
import { MarkdownEditMode } from './edit-mode.ts';
import { createEditorView, Editor, linkClicks, openText, setLivePreview, updateEditorInfo, type EditorPosition } from './editor.ts';
import { editorMenu } from './editor-menu.ts';
import { type MarkdownFileInfo, mirrored } from './editor-state.ts';
import { Component } from './events.ts';
import { setIcon, setTooltip } from './icons.ts';
import { resolveSubpath } from './metadata.ts';
import type { MetadataEditor } from './metadata-editor.ts';
import { addProperty, metadataEditorOf, propertiesIn } from './property-block.ts';
import { MarkdownRenderer, renderMarkdownInto } from './render.ts';
import { Menu, Scope } from './ui.ts';
import { debounce, getFrontMatterInfo, isRecord, type Debouncer } from './util.ts';
import { TFile, type TAbstractFile } from './vault.ts';
import type { WorkspaceLeaf } from './workspace.ts';

import type { ViewStateResult } from 'obsidian';

function isPosition(value: unknown): value is EditorPosition {
    return isRecord(value) && typeof value['line'] === 'number' && typeof value['ch'] === 'number';
}

/** What a leaf shows. */
export abstract class View extends Component {
    app: App;
    icon = 'lucide-file';
    navigation = false;
    leaf: WorkspaceLeaf;
    containerEl: HTMLElement;
    scope: Scope | null = null;

    constructor(leaf: WorkspaceLeaf) {
        super();
        this.app = leaf.app;
        this.leaf = leaf;
        this.containerEl = createDiv('workspace-leaf-content');
    }

    /** Called once the view is in its leaf. */
    onOpen(): Promise<void> {
        return Promise.resolve();
    }

    /** Called before the view leaves its leaf. */
    onClose(): Promise<void> {
        return Promise.resolve();
    }

    /** Whether close was called: what was still loading then is not to be shown. */
    protected closed = false;

    /**
     * Starts onClose and unloads the view while that finishes: views of plugins still have in `onunload` what their
     * `onClose` lets go of in the end (Excalidraw, Kanban). Resolves when onClose has finished.
     */
    async close(): Promise<void> {
        if (!this._loaded) return;
        this.closed = true;
        const closing = this.onClose();
        try {
            this.unload();
        } finally {
            await closing;
        }
    }

    abstract getViewType(): string;
    abstract getDisplayText(): string;

    getState(): Record<string, unknown> {
        return {};
    }

    setState(_state: unknown, _result: ViewStateResult): Promise<void> {
        return Promise.resolve();
    }

    getEphemeralState(): Record<string, unknown> {
        return {};
    }

    setEphemeralState(_state: unknown): void {}

    getIcon(): string {
        return this.icon;
    }

    onResize(): void {}

    onPaneMenu(_menu: Menu, _source: string): void {}

    onTabMenu(_menu: Menu): void {}
}

/** A view with a header and a content element. */
export abstract class ItemView extends View {
    headerEl: HTMLElement;
    titleEl: HTMLElement;
    actionsEl: HTMLElement;
    contentEl: HTMLElement;

    constructor(leaf: WorkspaceLeaf) {
        super(leaf);
        this.headerEl = this.containerEl.createDiv('view-header');
        this.titleEl = this.headerEl.createDiv('view-header-title-container').createDiv('view-header-title');
        this.actionsEl = this.headerEl.createDiv('view-actions');
        this.contentEl = this.containerEl.createDiv('view-content');
    }

    private navButtons: [HTMLElement, HTMLElement] | null = null;

    /** Loads the view; a view with `navigation` gets back and forward buttons in its header. */
    override load(): void {
        this.containerEl.setAttr('data-type', this.getViewType());
        this.titleEl.setText(this.getDisplayText());
        if (this.navigation && !this.navButtons) {
            const nav = createDiv('view-header-nav-buttons');
            this.headerEl.prepend(nav);
            const button = (step: -1 | 1, icon: string, name: string, id: string) => {
                const el = nav.createDiv('clickable-icon');
                setIcon(el, icon);
                el.addEventListener('mouseenter', () => setTooltip(el, this.app.workspace.describeCommand(name, id)));
                el.addEventListener('click', () => void this.leaf.navigate(step).catch((e: unknown) => console.error(e)));
                return el;
            };
            this.navButtons = [button(-1, 'lucide-arrow-left', 'Navigate back', 'app:go-back'), button(1, 'lucide-arrow-right', 'Navigate forward', 'app:go-forward')];
            this.updateNavButtons();
        }
        super.load();
    }

    /** Greys out the back and forward buttons when the leaf's history has nothing that way. */
    updateNavButtons(): void {
        if (!this.navButtons) return;
        const { backHistory, forwardHistory } = this.leaf.history;
        this.navButtons[0].toggleClass('is-disabled', !backHistory.length);
        this.navButtons[1].toggleClass('is-disabled', !forwardHistory.length);
    }

    /** Adds an icon button to the header; returns it. */
    addAction(icon: string, title: string, callback: (evt: MouseEvent) => unknown): HTMLElement {
        const el = this.actionsEl.createEl('a', { cls: 'view-action clickable-icon' });
        setIcon(el, icon);
        setTooltip(el, title);
        el.addEventListener('click', e => void Promise.resolve(callback(e)).catch((err: unknown) => console.error(err)));
        return el;
    }
}

/** The view of a new, empty leaf: actions to create a note or open one. */
export class EmptyView extends ItemView {
    getViewType(): string {
        return 'empty';
    }

    getDisplayText(): string {
        return 'New tab';
    }

    override onOpen(): Promise<void> {
        const list = this.contentEl.createDiv('empty-state').createDiv('empty-state-action-list');
        for (const [name, id] of [
            ['Create new note', 'file-explorer:new-file'],
            ['Go to file', 'switcher:open'],
        ] as const) {
            const action = list.createDiv({ cls: 'empty-state-action tappable', text: name });
            const keys = this.app.hotkeyManager.printHotkeyForCommand(id);
            if (keys) action.createSpan({ cls: 'empty-state-action-hotkey', text: keys });
            action.addEventListener('click', () => this.app.commands.executeCommandById(id));
        }
        return Promise.resolve();
    }
}

/** A view of one file. */
export abstract class FileView extends ItemView {
    allowNoFile = false;
    file: TFile | null = null;
    override navigation = true;

    getDisplayText(): string {
        return this.file?.basename ?? 'No file';
    }

    override getState(): Record<string, unknown> {
        return this.file ? { file: this.file.path } : {};
    }

    override async setState(state: unknown, result: ViewStateResult): Promise<void> {
        const path = state && typeof state === 'object' && 'file' in state ? state.file : undefined;
        if (typeof path === 'string') {
            const file = this.app.vault.getFileByPath(path);
            if (file && file !== this.file) await this.loadFile(file);
        }
        await super.setState(state, result);
    }

    /** Swaps in `file`. */
    async loadFile(file: TFile): Promise<void> {
        if (this.file) await this.onUnloadFile(this.file);
        this.file = file;
        this.titleEl.setText(this.getDisplayText());
        await this.onLoadFile(file);
        this.leaf.updateHeader();
        if (this.app.workspace.activeLeaf === this.leaf) this.app.workspace.trigger('file-open', file);
    }

    onLoadFile(_file: TFile): Promise<void> {
        return Promise.resolve();
    }

    onUnloadFile(_file: TFile): Promise<void> {
        return Promise.resolve();
    }

    /** Unloads the file as switching to another does (a text view saves it), then lets go of it. */
    override async onClose(): Promise<void> {
        if (this.file) await this.onUnloadFile(this.file);
        this.file = null;
    }

    onRename(_file: TFile): Promise<void> {
        this.leaf.updateHeader();
        return Promise.resolve();
    }

    canAcceptExtension(_extension: string): boolean {
        return false;
    }
}

/** A file view that can be edited. */
export abstract class EditableFileView extends FileView {}

/** A file view over the file's text: getViewData and setViewData, saved two seconds after a change, and at once when the page is hidden or left. */
export abstract class TextFileView extends EditableFileView {
    data = '';
    requestSave: Debouncer<[], Promise<void>>;

    constructor(leaf: WorkspaceLeaf) {
        super(leaf);
        this.requestSave = debounce(() => this.save(), 2000, true);
        // A tab switched away from or closed may never run its timers again: what was typed is written now.
        const flush = () => void this.requestSave.run()?.catch((e: unknown) => console.error(e));
        this.registerDomEvent(document, 'visibilitychange', () => {
            if (document.visibilityState === 'hidden') flush();
        });
        this.registerDomEvent(window, 'pagehide', flush);
        this.registerEvent(this.app.vault.on('modify', (f: TAbstractFile) => void this.reloadIfChanged(f).catch((e: unknown) => console.error(e))));
    }

    /** Shows what a plugin wrote to this view's file, unless the view has edits of its own not saved yet. */
    private async reloadIfChanged(file: TAbstractFile): Promise<void> {
        if (file !== this.file || !(file instanceof TFile) || this.getViewData() !== this.data) return;
        const text = await this.app.vault.read(file);
        if (text === this.data || this.getViewData() !== this.data) return;
        this.data = text;
        this.setViewData(text, false);
    }

    /** Reads the file and shows it, unless the view was closed or given another file meanwhile. */
    override async onLoadFile(file: TFile): Promise<void> {
        const data = await this.app.vault.read(file);
        if (this.closed || this.file !== file) return;
        this.data = data;
        this.setViewData(data, true);
    }

    override async onUnloadFile(_file: TFile): Promise<void> {
        this.requestSave.cancel();
        await this.save();
        this.clear();
    }

    /** Writes the view's text to the file when it changed. */
    async save(_clear?: boolean): Promise<void> {
        if (!this.file) return;
        const data = this.getViewData();
        if (data === this.data) return;
        this.data = data;
        await this.app.vault.modify(this.file, data);
    }

    abstract getViewData(): string;
    abstract setViewData(data: string, clear: boolean): void;
    abstract clear(): void;
}

/** The reading view of a Markdown view. */
export class MarkdownPreviewView extends MarkdownRenderer {
    readonly type = 'preview';
    private readonly view: MarkdownView;
    private scroll = 0;

    constructor(view: MarkdownView, containerEl: HTMLElement) {
        super(view.app, containerEl);
        this.view = view;
    }

    /** The text the view shows. */
    get(): string {
        return this.view.getViewData();
    }

    /** Shows `data` (the view's text is the source; this re-renders it). */
    set(_data: string, _clear: boolean): void {
        this.rerender(true);
    }

    clear(): void {
        this.containerEl.empty();
    }

    get file(): TFile | null {
        return this.view.file;
    }

    show(): void {
        this.containerEl.parentElement?.show();
    }

    hide(): void {
        this.containerEl.parentElement?.hide();
    }

    /** Called when the text is rendered; plugins wrap it. */
    onRenderComplete(): void {}

    /** Renders the view's text again. */
    rerender(_full?: boolean): void {
        void this.render().catch((e: unknown) => console.error(e));
    }

    /** Renders the view's text; resolves when post-processors finish. */
    async render(): Promise<void> {
        this.containerEl.empty();
        const sizer = this.containerEl.createDiv('markdown-preview-sizer markdown-preview-section');
        for (const c of this._children.slice()) this.removeChild(c);
        const { app, file } = this.view;
        const text = this.view.getViewData();
        if (app.vault.getConfig('propertiesInDocument') === 'visible') sizer.append(this.view.metadataEditor.containerEl);
        await renderMarkdownInto(app, text, sizer, file?.path ?? '', this);
        this.onRenderComplete();
    }

    getScroll(): number {
        return this.scroll;
    }

    applyScroll(scroll: number): void {
        this.scroll = scroll;
        this.containerEl.scrollTop = scroll;
    }
}

/** Obsidian's Markdown view: the CodeMirror 6 editor and the reading view. */
export class MarkdownView extends TextFileView implements MarkdownFileInfo {
    private readonly editorInstance: Editor;
    readonly previewMode: MarkdownPreviewView;
    readonly editMode: MarkdownEditMode;
    readonly modes: { source: MarkdownEditMode; preview: MarkdownPreviewView };
    currentMode: MarkdownEditMode | MarkdownPreviewView;
    hoverPopover = null;
    private readonly sourceEl: HTMLElement;
    private settingData = false;
    private readonly modeButton: HTMLElement;
    /** Whether editing shows live preview; source mode otherwise. */
    private live: boolean;
    readonly cmView: EditorView;

    constructor(leaf: WorkspaceLeaf) {
        super(leaf);
        this.icon = 'lucide-file-text';
        this.contentEl.addClass('markdown-source-view-container');
        this.live = leaf.app.vault.getConfig('livePreview') !== false;
        this.sourceEl = this.contentEl.createDiv('markdown-source-view cm-s-obsidian mod-cm6');
        this.sourceEl.toggleClass('is-live-preview', this.live);
        const previewEl = this.contentEl.createDiv('markdown-reading-view').createDiv('markdown-preview-view markdown-rendered');
        previewEl.parentElement?.hide();
        const app = leaf.app;
        this.cmView = createEditorView(app, {
            parent: this.sourceEl,
            doc: '',
            info: () => ({ app, file: null }),
            live: this.live,
            onChange: update => {
                if (!update.docChanged || this.settingData) return;
                this.requestSave();
                app.workspace.trigger('editor-change', this.editor, this);
                // What is typed in a table cell gets its suggestions in the cell's own editor.
                if (this.file && update.transactions.some(t => t.isUserEvent('input') && !t.annotation(mirrored))) app.workspace.triggerEditorSuggest(this.editor, this.file);
            },
            local: [
                linkClicks((link, place) => {
                    if (link.external) window.open(link.target, '_blank', 'noopener');
                    else void app.workspace.openLinkText(link.target, this.file?.path ?? '', place).catch((e: unknown) => console.error(e));
                }),
                clipboardEvents(() => this.editMode.clipboardManager),
                editorMenu(app, () => ({ editor: this.editor, info: this, cell: null })),
            ],
        });
        app.workspace.editorViews.add(this.cmView);
        this.editorInstance = new Editor(this.cmView);
        updateEditorInfo(this.cmView, this);
        this.previewMode = new MarkdownPreviewView(this, previewEl);
        this.editMode = new MarkdownEditMode(this.sourceEl, this.cmView, new ClipboardManager(app, this));
        this.modes = { source: this.editMode, preview: this.previewMode };
        this.currentMode = this.editMode;
        this.modeButton = this.addAction('lucide-book-open', 'Reading view', () => this.setMode(this.currentMode.type === 'source' ? 'preview' : 'source'));
    }

    override async onOpen(): Promise<void> {
        await super.onOpen();
        if (this.app.vault.getConfig('defaultViewMode') === 'preview') await this.setMode('preview');
    }

    /** The note's editor. */
    get editor(): Editor {
        return this.editorInstance;
    }

    get app_(): App {
        return this.app;
    }

    getViewType(): string {
        return 'markdown';
    }

    override getIcon(): string {
        return 'lucide-file-text';
    }

    override onload(): void {
        this.addChild(this.previewMode);
    }

    override onunload(): void {
        this.app.workspace.editorViews.delete(this.cmView);
        this.cmView.destroy();
    }

    getViewData(): string {
        return this.cmView.state.doc.toString();
    }

    setViewData(data: string, clear: boolean): void {
        this.settingData = true;
        try {
            // A note opens with the cursor after its properties.
            if (clear) openText(this.cmView, data, getFrontMatterInfo(data).contentStart);
            else this.cmView.dispatch({ changes: { from: 0, to: this.cmView.state.doc.length, insert: data } });
        } finally {
            this.settingData = false;
        }
        updateEditorInfo(this.cmView, this);
        if (this.currentMode.type === 'preview') this.previewMode.rerender(true);
    }

    clear(): void {
        this.setViewData('', true);
    }

    /** The note's properties, as plugins reach them. */
    get metadataEditor(): MetadataEditor {
        return metadataEditorOf(this.cmView);
    }

    /** Whether a property can be added where the note is shown now: the reading view may show none. */
    get canAddProperty(): boolean {
        return this.file !== null && (this.currentMode.type === 'source' || this.app.vault.getConfig('propertiesInDocument') === 'visible');
    }

    /** Adds a property to the note: a field for it where the note shows its properties, else a line in its front matter. */
    addProperty(): void {
        if (this.currentMode.type === 'preview') this.metadataEditor.addProperty();
        else addProperty(this.cmView);
    }

    override onPaneMenu(menu: Menu, source: string): void {
        super.onPaneMenu(menu, source);
        if (this.canAddProperty)
            menu.addItem(item =>
                item
                    .setSection('action')
                    .setTitle('Add file property')
                    .setIcon('lucide-archive')
                    .onClick(() => this.addProperty()),
            );
    }

    /** 'source' or 'preview'. */
    getMode(): 'source' | 'preview' {
        return this.currentMode.type;
    }

    override getState(): Record<string, unknown> {
        return { ...super.getState(), mode: this.currentMode.type, source: !this.live };
    }

    override async setState(state: unknown, result: ViewStateResult): Promise<void> {
        await super.setState(state, result);
        const mode = state && typeof state === 'object' && 'mode' in state ? state.mode : undefined;
        const source = state && typeof state === 'object' && 'source' in state ? state.source : undefined;
        if (typeof source === 'boolean') this.setLive(!source);
        if (mode === 'preview' || mode === 'source') await this.setMode(mode);
    }

    /** Whether editing shows live preview, rather than source mode. */
    isLivePreview(): boolean {
        return this.live;
    }

    /** Switches editing between live preview and source mode. */
    setLive(live: boolean): void {
        if (live === this.live) return;
        this.live = live;
        this.sourceEl.toggleClass('is-live-preview', live);
        setLivePreview(this.cmView, live);
        this.app.workspace.trigger('layout-change');
    }

    /** Switches between editing and reading. */
    async setMode(mode: 'source' | 'preview'): Promise<void> {
        const changed = mode !== this.currentMode.type;
        this.currentMode.hide();
        this.currentMode = this.modes[mode];
        this.currentMode.show();
        if (mode === 'source') propertiesIn(this.cmView).append(this.metadataEditor.containerEl);
        setIcon(this.modeButton, mode === 'source' ? 'lucide-book-open' : 'lucide-pencil');
        setTooltip(this.modeButton, this.app.workspace.describeCommand(mode === 'source' ? 'Reading view' : 'Editing view', 'markdown:toggle-preview'));
        if (changed) this.app.workspace.trigger('layout-change');
        if (mode === 'preview') await this.previewMode.render();
    }

    showSearch(_replace?: boolean): void {}

    override getEphemeralState(): Record<string, unknown> {
        return { cursor: { from: this.editor.getCursor('from'), to: this.editor.getCursor('to') } };
    }

    override setEphemeralState(state: unknown): void {
        if (!state || typeof state !== 'object') return;
        const s = state as { line?: unknown; subpath?: unknown; cursor?: { from?: unknown; to?: unknown } };
        if (isPosition(s.cursor?.from) && isPosition(s.cursor.to)) this.editor.setSelection(s.cursor.from, s.cursor.to);
        if (typeof s.line === 'number') this.editor.setCursor({ line: s.line, ch: 0 });
        if (typeof s.subpath === 'string' && this.file) {
            const cache = this.app.metadataCache.getFileCache(this.file);
            const target = cache ? resolveSubpath(cache, s.subpath) : null;
            if (target) this.editor.setCursor({ line: target.start.line, ch: 0 });
        }
    }

    override canAcceptExtension(extension: string): boolean {
        return extension === 'md';
    }
}

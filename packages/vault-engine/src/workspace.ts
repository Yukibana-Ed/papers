// The workspace: leaves in tab groups in the root split and two side docks, the views they show (Markdown, empty, and
// plugins' own), and Obsidian's workspace events.

import { Compartment } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { App } from './app.ts';
import { createEditorView, Editor, updateEditorInfo, type MarkdownFileInfo } from './editor.ts';
import { Component, Events } from './events.ts';
import { setIcon, setTooltip } from './icons.ts';
import { resolveSubpath } from './metadata.ts';
import { MarkdownRenderer, renderMarkdownInto } from './render.ts';
import { Menu, Scope } from './ui.ts';
import { debounce, parseLinktext, type Debouncer } from './util.ts';
import { TFile, type TAbstractFile } from './vault.ts';

import type { ViewState, ViewStateResult } from 'obsidian';
export type { ViewState, ViewStateResult } from 'obsidian';

export interface OpenViewState {
    state?: Record<string, unknown>;
    eState?: Record<string, unknown>;
    active?: boolean;
    group?: WorkspaceLeaf;
}

export type ViewCreator = (leaf: WorkspaceLeaf) => View;

let leafCounter = 0;

/** Something in the workspace tree. */
export abstract class WorkspaceItem extends Events {
    parent: WorkspaceParent | null = null;
    containerEl: HTMLElement;
    app: App;

    constructor(app: App, containerEl: HTMLElement) {
        super();
        this.app = app;
        this.containerEl = containerEl;
    }

    /** The topmost split this item is in. */
    getRoot(): WorkspaceItem {
        return this.parent ? this.parent.getRoot() : this;
    }

    /** The window-level container: the item's root when that is one, else the main window's root split. */
    getContainer(): WorkspaceContainer {
        const root = this.getRoot();
        return root instanceof WorkspaceContainer ? root : this.app.workspace.rootSplit;
    }
}

/** An item with children. */
export abstract class WorkspaceParent extends WorkspaceItem {
    children: WorkspaceItem[] = [];

    insertChild(index: number, child: WorkspaceItem): void {
        child.parent = this;
        this.children.splice(index, 0, child);
        const before = this.childContainer().children[index] ?? null;
        this.childContainer().insertBefore(child.containerEl, before);
    }

    removeChild(child: WorkspaceItem): void {
        this.children.remove(child);
        child.containerEl.detach();
        child.parent = null;
    }

    protected childContainer(): HTMLElement {
        return this.containerEl;
    }
}

/** A row or column of items. */
export class WorkspaceSplit extends WorkspaceParent {
    direction: 'vertical' | 'horizontal';

    constructor(app: App, direction: 'vertical' | 'horizontal', cls = '') {
        super(app, createDiv(`workspace-split mod-${direction} ${cls}`.trim()));
        this.direction = direction;
    }
}

/** A split that fills a window, with the window and document it is in. */
export class WorkspaceContainer extends WorkspaceSplit {
    get win(): Window {
        return this.containerEl.win;
    }

    get doc(): Document {
        return this.containerEl.doc;
    }
}

/** The root split, where notes open. */
export class WorkspaceRoot extends WorkspaceContainer {
    constructor(app: App) {
        super(app, 'vertical', 'mod-root');
    }
}

/** A side dock, which can collapse. */
export class WorkspaceSidedock extends WorkspaceSplit {
    collapsed = false;
    side: 'left' | 'right';

    constructor(app: App, side: 'left' | 'right') {
        super(app, 'horizontal', `mod-sidedock mod-${side}-split`);
        this.side = side;
    }

    toggle(): void {
        if (this.collapsed) this.expand();
        else this.collapse();
    }

    collapse(): void {
        this.collapsed = true;
        this.containerEl.addClass('is-collapsed');
    }

    expand(): void {
        this.collapsed = false;
        this.containerEl.removeClass('is-collapsed');
    }
}

export class WorkspaceMobileDrawer extends WorkspaceSidedock {}
export class WorkspaceFloating extends WorkspaceParent {}
export class WorkspaceWindow extends WorkspaceContainer {}

/** A group of leaves shown as tabs; one is visible. */
export class WorkspaceTabs extends WorkspaceParent {
    tabHeaderContainerEl: HTMLElement;
    tabContainerEl: HTMLElement;
    currentTab = 0;

    constructor(app: App) {
        super(app, createDiv('workspace-tabs'));
        this.tabHeaderContainerEl = this.containerEl.createDiv('workspace-tab-header-container').createDiv('workspace-tab-header-container-inner');
        this.tabContainerEl = this.containerEl.createDiv('workspace-tab-container');
    }

    protected override childContainer(): HTMLElement {
        return this.tabContainerEl;
    }

    override insertChild(index: number, child: WorkspaceItem): void {
        super.insertChild(index, child);
        if (child instanceof WorkspaceLeaf) this.tabHeaderContainerEl.insertBefore(child.tabHeaderEl, this.tabHeaderContainerEl.children[index] ?? null);
        this.selectTab(child);
    }

    override removeChild(child: WorkspaceItem): void {
        if (child instanceof WorkspaceLeaf) child.tabHeaderEl.detach();
        super.removeChild(child);
        const next = this.children[Math.min(this.currentTab, this.children.length - 1)];
        if (next) this.selectTab(next);
    }

    /** Shows `child` and hides the other tabs. */
    selectTab(child: WorkspaceItem): void {
        this.currentTab = Math.max(0, this.children.indexOf(child));
        for (const c of this.children) {
            const on = c === child;
            c.containerEl.toggle(on);
            if (c instanceof WorkspaceLeaf) c.tabHeaderEl.toggleClass('is-active', on);
        }
    }
}

/** A ribbon button: its id (`plugin-id:title`), icon, title, callback, element, and whether it is hidden. */
export interface RibbonItem {
    id: string;
    icon: string;
    title: string;
    callback: (evt: MouseEvent) => unknown;
    buttonEl: HTMLElement;
    hidden: boolean;
}

/** A ribbon of icon buttons beside a dock. */
export class WorkspaceRibbon {
    containerEl: HTMLElement;
    /** The buttons in order; after changing `hidden`, call `onChange`. */
    items: RibbonItem[] = [];

    /** The element that holds the buttons. */
    get ribbonItemsEl(): HTMLElement {
        return this.containerEl;
    }

    constructor(side: 'left' | 'right') {
        this.containerEl = createDiv(`workspace-ribbon side-dock-ribbon mod-${side}`);
    }

    /** Adds a button; returns it. */
    addRibbonItemButton(id: string, icon: string, title: string, callback: (evt: MouseEvent) => unknown): HTMLElement {
        const el = this.containerEl.createDiv({
            cls: 'side-dock-ribbon-action clickable-icon',
            attr: { 'data-ribbon-id': id },
        });
        setIcon(el, icon);
        setTooltip(el, title, { placement: 'right' });
        el.addEventListener('click', e => void Promise.resolve(callback(e)).catch((err: unknown) => console.error(err)));
        this.items.push({ id, icon, title, callback, buttonEl: el, hidden: false });
        return el;
    }

    /** Shows the items as `items` says: hidden ones are hidden. `_save` asks to keep the change; the engine keeps none. */
    onChange(_save?: boolean): void {
        for (const item of this.items) item.buttonEl.toggle(!item.hidden);
    }
}

/** A pane that shows one view. */
export class WorkspaceLeaf extends WorkspaceItem {
    /** Whether the leaf waits to load its view until shown; the engine loads every view at once. */
    get isDeferred(): boolean {
        return false;
    }

    id: string;
    view: View;
    tabHeaderEl: HTMLElement;
    tabHeaderInnerTitleEl: HTMLElement;
    tabHeaderInnerIconEl: HTMLElement;
    pinned = false;
    group: string | null = null;
    working = false;
    private ephemeral: Record<string, unknown> = {};

    constructor(app: App) {
        super(app, createDiv('workspace-leaf'));
        this.id = (++leafCounter).toString(16).padStart(16, '0');
        this.tabHeaderEl = createDiv('workspace-tab-header tappable');
        const inner = this.tabHeaderEl.createDiv('workspace-tab-header-inner');
        this.tabHeaderInnerIconEl = inner.createDiv('workspace-tab-header-inner-icon');
        this.tabHeaderInnerTitleEl = inner.createDiv('workspace-tab-header-inner-title');
        this.view = new EmptyView(this);
    }

    /** Opens `file` in this leaf, in the view its extension calls for. */
    async openFile(file: TFile, openState?: OpenViewState): Promise<void> {
        const type = this.app.viewRegistry.getTypeByExtension(file.extension) ?? 'markdown';
        await this.setViewState({ type, state: { ...openState?.state, file: file.path }, active: openState?.active ?? true });
        if (openState?.eState) this.setEphemeralState(openState.eState);
    }

    /** Shows `view` in this leaf. */
    async open(view: View): Promise<View> {
        await this.swapView(view);
        return view;
    }

    private async swapView(view: View): Promise<void> {
        const old = this.view;
        if (old !== view) {
            await old.close();
            old.containerEl.detach();
        }
        this.view = view;
        this.containerEl.appendChild(view.containerEl);
        if (!view._loaded) {
            view.load();
            await view.onOpen();
        }
        this.updateHeader();
    }

    /** Shows the view of `viewState.type` with its state. */
    async setViewState(viewState: ViewState, eState?: Record<string, unknown>): Promise<void> {
        const creator = this.app.viewRegistry.getViewCreatorByType(viewState.type);
        let view: View = this.view;
        if (view.getViewType() !== viewState.type) view = creator ? creator(this) : new EmptyView(this);
        await this.swapView(view);
        await view.setState(viewState.state ?? {}, { history: false });
        if (eState) this.setEphemeralState(eState);
        this.updateHeader();
        if (viewState.active) this.app.workspace.setActiveLeaf(this, { focus: true });
        this.app.workspace.trigger('layout-change');
    }

    getViewState(): ViewState {
        return { type: this.view.getViewType(), state: this.view.getState(), pinned: this.pinned };
    }

    /** Replaces the view with a fresh one of the same type and state; a leaf showing no registered type keeps its view. */
    async rebuildView(): Promise<void> {
        const state = this.getViewState();
        const creator = this.app.viewRegistry.getViewCreatorByType(state.type);
        if (!creator) return;
        await this.swapView(creator(this));
        await this.view.setState(state.state ?? {}, { history: false });
        this.updateHeader();
    }

    getEphemeralState(): Record<string, unknown> {
        return { ...this.ephemeral, ...this.view.getEphemeralState() };
    }

    setEphemeralState(state: Record<string, unknown>): void {
        this.ephemeral = state;
        this.view.setEphemeralState(state);
    }

    /** Refreshes the tab title and icon. */
    updateHeader(): void {
        this.tabHeaderInnerTitleEl.setText(this.view.getDisplayText());
        setIcon(this.tabHeaderInnerIconEl, this.view.getIcon());
        this.tabHeaderEl.setAttribute('aria-label', this.view.getDisplayText());
    }

    getDisplayText(): string {
        return this.view.getDisplayText();
    }

    getIcon(): string {
        return this.view.getIcon();
    }

    setPinned(pinned: boolean): void {
        this.pinned = pinned;
    }

    togglePinned(): void {
        this.pinned = !this.pinned;
    }

    setGroup(group: string): void {
        this.group = group;
    }

    setGroupMember(other: WorkspaceLeaf): void {
        this.group = other.group;
    }

    onResize(): void {
        this.view.onResize();
    }

    /** Loads a deferred view (the engine never defers). */
    loadIfDeferred(): Promise<void> {
        return Promise.resolve();
    }

    /**
     * Removes the leaf at once and closes its view; another leaf becomes active only once the view has closed, so the
     * view's own event handlers are gone before the workspace announces the change.
     */
    detach(): void {
        const parent = this.parent;
        parent?.removeChild(this);
        void this.view
            .close()
            .catch((e: unknown) => console.error(e))
            .then(() => this.app.workspace.onLeafDetached(this, parent));
    }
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

    /** Unloads the view after onClose. */
    async close(): Promise<void> {
        if (!this._loaded) return;
        try {
            await this.onClose();
        } finally {
            this.unload();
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

    override load(): void {
        this.containerEl.setAttr('data-type', this.getViewType());
        this.titleEl.setText(this.getDisplayText());
        super.load();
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

/** The view of a new, empty leaf. */
export class EmptyView extends ItemView {
    getViewType(): string {
        return 'empty';
    }

    getDisplayText(): string {
        return 'New tab';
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

/** A file view over the file's text: getViewData and setViewData, saved two seconds after a change. */
export abstract class TextFileView extends EditableFileView {
    data = '';
    requestSave: Debouncer<[], Promise<void>>;

    constructor(leaf: WorkspaceLeaf) {
        super(leaf);
        this.requestSave = debounce(() => this.save(), 2000, true);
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

    override async onLoadFile(file: TFile): Promise<void> {
        this.data = await this.app.vault.read(file);
        this.setViewData(this.data, true);
    }

    override async onUnloadFile(_file: TFile): Promise<void> {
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

    /** Renders the view's text again. */
    rerender(_full?: boolean): void {
        void this.render().catch((e: unknown) => console.error(e));
    }

    /** Renders the view's text; resolves when post-processors finish. */
    async render(): Promise<void> {
        this.containerEl.empty();
        const sizer = this.containerEl.createDiv('markdown-preview-sizer markdown-preview-section');
        for (const c of this._children.slice()) this.removeChild(c);
        await renderMarkdownInto(this.view.app, this.view.getViewData(), sizer, this.view.file?.path ?? '', this);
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
    previewMode: MarkdownPreviewView;
    currentMode: { type: 'source' | 'preview' };
    hoverPopover = null;
    private readonly sourceEl: HTMLElement;
    private readonly previewEl: HTMLElement;
    private settingData = false;
    private readonly modeButton: HTMLElement;
    readonly cmView: EditorView;

    constructor(leaf: WorkspaceLeaf) {
        super(leaf);
        this.icon = 'lucide-file-text';
        this.contentEl.addClass('markdown-source-view-container');
        this.sourceEl = this.contentEl.createDiv('markdown-source-view cm-s-obsidian mod-cm6 is-live-preview');
        this.previewEl = this.contentEl.createDiv('markdown-reading-view').createDiv('markdown-preview-view markdown-rendered');
        this.previewEl.parentElement?.hide();
        const app = leaf.app;
        this.cmView = createEditorView(
            this.sourceEl,
            '',
            () => ({ app, file: null }),
            app.workspace.editorExtensionCompartment,
            app.workspace.editorExtensions(),
            update => {
                if (!update.docChanged || this.settingData) return;
                this.requestSave();
                app.workspace.trigger('editor-change', this.editor, this);
                if (this.file && update.transactions.some(t => t.isUserEvent('input'))) app.workspace.triggerEditorSuggest(this.editor, this.file);
            },
        );
        app.workspace.editorViews.add(this.cmView);
        this.editorInstance = new Editor(this.cmView);
        updateEditorInfo(this.cmView, this);
        this.previewMode = new MarkdownPreviewView(this, this.previewEl);
        this.currentMode = { type: 'source' };
        this.modeButton = this.addAction('lucide-book-open', 'Reading view', () => this.setMode(this.currentMode.type === 'source' ? 'preview' : 'source'));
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

    setViewData(data: string, _clear: boolean): void {
        this.settingData = true;
        try {
            this.cmView.dispatch({ changes: { from: 0, to: this.cmView.state.doc.length, insert: data } });
        } finally {
            this.settingData = false;
        }
        updateEditorInfo(this.cmView, this);
        if (this.currentMode.type === 'preview') this.previewMode.rerender(true);
    }

    clear(): void {
        this.setViewData('', true);
    }

    /** 'source' or 'preview'. */
    getMode(): 'source' | 'preview' {
        return this.currentMode.type;
    }

    override getState(): Record<string, unknown> {
        return { ...super.getState(), mode: this.currentMode.type, source: false };
    }

    override async setState(state: unknown, result: ViewStateResult): Promise<void> {
        await super.setState(state, result);
        const mode = state && typeof state === 'object' && 'mode' in state ? state.mode : undefined;
        if (mode === 'preview' || mode === 'source') await this.setMode(mode);
    }

    /** Switches between editing and reading. */
    async setMode(mode: 'source' | 'preview'): Promise<void> {
        this.currentMode = { type: mode };
        setIcon(this.modeButton, mode === 'source' ? 'lucide-book-open' : 'lucide-pencil');
        const keys = this.app.hotkeyManager.printHotkeyForCommand('markdown:toggle-preview');
        const name = mode === 'source' ? 'Reading view' : 'Editing view';
        setTooltip(this.modeButton, keys ? `${name} · ${keys}` : name);
        this.sourceEl.toggle(mode === 'source');
        this.previewEl.parentElement?.toggle(mode === 'preview');
        if (mode === 'preview') await this.previewMode.render();
    }

    showSearch(_replace?: boolean): void {}

    override getEphemeralState(): Record<string, unknown> {
        return { cursor: { from: this.editor.getCursor('from'), to: this.editor.getCursor('to') } };
    }

    override setEphemeralState(state: unknown): void {
        if (!state || typeof state !== 'object') return;
        const s = state as { line?: unknown; subpath?: unknown };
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

/** Obsidian's Workspace. */
export class Workspace extends Events {
    app: App;
    containerEl: HTMLElement;
    leftSplit: WorkspaceSidedock;
    rightSplit: WorkspaceSidedock;
    rootSplit: WorkspaceRoot;
    leftRibbon: WorkspaceRibbon;
    rightRibbon: WorkspaceRibbon;
    activeLeaf: WorkspaceLeaf | null = null;
    layoutReady = false;
    requestSaveLayout: Debouncer<[], void>;
    editorExtensionCompartment = new Compartment();
    editorViews = new Set<EditorView>();
    editorSuggests: { trigger(editor: Editor, file: TFile): Promise<void> }[] = [];
    readonly registeredEditorExtensions: unknown[][] = [];
    private readonly layoutReadyCallbacks: (() => unknown)[] = [];
    private recentFiles: string[] = [];

    constructor(app: App, containerEl: HTMLElement) {
        super();
        this.app = app;
        this.containerEl = containerEl;
        this.leftRibbon = new WorkspaceRibbon('left');
        this.rightRibbon = new WorkspaceRibbon('right');
        this.leftSplit = new WorkspaceSidedock(app, 'left');
        this.rootSplit = new WorkspaceRoot(app);
        this.rightSplit = new WorkspaceSidedock(app, 'right');
        containerEl.append(this.leftRibbon.containerEl, this.leftSplit.containerEl, this.rootSplit.containerEl, this.rightSplit.containerEl, this.rightRibbon.containerEl);
        for (const split of [this.leftSplit, this.rootSplit, this.rightSplit]) split.insertChild(0, new WorkspaceTabs(app));
        this.requestSaveLayout = debounce(() => undefined, 1000);
    }

    /** The CodeMirror extensions plugins registered, flattened. */
    editorExtensions(): never[] {
        return this.registeredEditorExtensions.flat() as never[];
    }

    /** Re-reads plugins' editor extensions into every open editor (plugins call this after changing their arrays). */
    updateOptions(): void {
        const ext = this.editorExtensions();
        for (const view of this.editorViews) view.dispatch({ effects: this.editorExtensionCompartment.reconfigure(ext) });
    }

    /** Runs `callback` once the layout is ready (now, if it is). */
    onLayoutReady(callback: () => unknown): void {
        if (this.layoutReady) queueMicrotask(() => void callback());
        else this.layoutReadyCallbacks.push(callback);
    }

    /** Marks the layout ready and runs the waiting callbacks. */
    markLayoutReady(): void {
        this.layoutReady = true;
        for (const cb of this.layoutReadyCallbacks.splice(0)) {
            try {
                cb();
            } catch (e) {
                console.error(e);
            }
        }
        this.trigger('layout-ready');
        this.trigger('layout-change');
    }

    private tabsOf(split: WorkspaceSplit): WorkspaceTabs {
        const found = split.children.find((c): c is WorkspaceTabs => c instanceof WorkspaceTabs);
        if (found) return found;
        const tabs = new WorkspaceTabs(this.app);
        split.insertChild(split.children.length, tabs);
        return tabs;
    }

    private addLeaf(tabs: WorkspaceTabs): WorkspaceLeaf {
        const leaf = new WorkspaceLeaf(this.app);
        tabs.insertChild(tabs.children.length, leaf);
        leaf.updateHeader();
        leaf.tabHeaderEl.addEventListener('click', () => this.setActiveLeaf(leaf, { focus: true }));
        return leaf;
    }

    /** A leaf in the root split: the active one, or a new tab ('tab'/true), a new split ('split'), or (as a tab) 'window'. */
    getLeaf(newLeaf?: boolean | 'tab' | 'split' | 'window', _direction?: 'vertical' | 'horizontal'): WorkspaceLeaf {
        if (newLeaf === 'split') {
            const tabs = new WorkspaceTabs(this.app);
            this.rootSplit.insertChild(this.rootSplit.children.length, tabs);
            return this.addLeaf(tabs);
        }
        if (!newLeaf) {
            const active = this.activeLeaf;
            if (active && active.getRoot() === this.rootSplit && !active.pinned) return active;
            const existing = this.getRootLeaves()[0];
            if (existing && !existing.pinned) return existing;
        }
        const activeTabs = this.activeLeaf?.parent instanceof WorkspaceTabs && this.activeLeaf.getRoot() === this.rootSplit ? this.activeLeaf.parent : this.tabsOf(this.rootSplit);
        return this.addLeaf(activeTabs);
    }

    /** A leaf in the right dock: a new one in a new group when `split`. */
    getRightLeaf(split: boolean): WorkspaceLeaf {
        return split ? this.addLeaf(this.newTabs(this.rightSplit)) : this.addLeaf(this.tabsOf(this.rightSplit));
    }

    /** A leaf in the left dock. */
    getLeftLeaf(split: boolean): WorkspaceLeaf {
        return split ? this.addLeaf(this.newTabs(this.leftSplit)) : this.addLeaf(this.tabsOf(this.leftSplit));
    }

    private newTabs(split: WorkspaceSplit): WorkspaceTabs {
        const tabs = new WorkspaceTabs(this.app);
        split.insertChild(split.children.length, tabs);
        return tabs;
    }

    /** A leaf of `type` in a dock: an existing one, or a new one there. */
    async ensureSideLeaf(
        type: string,
        side: 'left' | 'right',
        options?: { active?: boolean; split?: boolean; reveal?: boolean; state?: Record<string, unknown> },
    ): Promise<WorkspaceLeaf> {
        const existing = this.getLeavesOfType(type)[0];
        if (existing) return existing;
        const leaf = side === 'left' ? this.getLeftLeaf(options?.split ?? false) : this.getRightLeaf(options?.split ?? false);
        await leaf.setViewState({ type, active: options?.active ?? false, state: options?.state ?? {} });
        return leaf;
    }

    /** A new leaf beside `leaf`. */
    createLeafBySplit(leaf: WorkspaceLeaf, _direction?: 'vertical' | 'horizontal', _before?: boolean): WorkspaceLeaf {
        const split = leaf.getRoot();
        return split instanceof WorkspaceSplit ? this.addLeaf(this.newTabs(split)) : this.getLeaf('split');
    }

    splitActiveLeaf(direction?: 'vertical' | 'horizontal'): WorkspaceLeaf {
        return this.createLeafBySplit(this.activeLeaf ?? this.getLeaf(), direction);
    }

    async duplicateLeaf(leaf: WorkspaceLeaf, leafType?: boolean | 'tab' | 'split' | 'window'): Promise<WorkspaceLeaf> {
        const copy = this.getLeaf(leafType ?? 'tab');
        await copy.setViewState(leaf.getViewState());
        return copy;
    }

    getUnpinnedLeaf(): WorkspaceLeaf {
        return this.getLeaf(false);
    }

    /** Every leaf, docks included. */
    getAllLeaves(): WorkspaceLeaf[] {
        const out: WorkspaceLeaf[] = [];
        this.iterateAllLeaves(l => {
            out.push(l);
        });
        return out;
    }

    private getRootLeaves(): WorkspaceLeaf[] {
        const out: WorkspaceLeaf[] = [];
        this.iterateRootLeaves(l => {
            out.push(l);
        });
        return out;
    }

    /** Calls `callback` on every leaf; stops when it returns true. */
    iterateAllLeaves(callback: (leaf: WorkspaceLeaf) => unknown): void {
        for (const split of [this.leftSplit, this.rootSplit, this.rightSplit]) if (this.iterateLeaves(split, callback)) return;
    }

    /** Calls `callback` on every leaf of the root split. */
    iterateRootLeaves(callback: (leaf: WorkspaceLeaf) => unknown): void {
        this.iterateLeaves(this.rootSplit, callback);
    }

    /** Calls `callback` on every leaf under `item`; true when it stopped. */
    iterateLeaves(item: WorkspaceItem, callback: (leaf: WorkspaceLeaf) => unknown): boolean {
        if (item instanceof WorkspaceLeaf) return callback(item) === true;
        if (item instanceof WorkspaceParent) for (const c of item.children) if (this.iterateLeaves(c, callback)) return true;
        return false;
    }

    getLeavesOfType(viewType: string): WorkspaceLeaf[] {
        return this.getAllLeaves().filter(l => l.view.getViewType() === viewType);
    }

    getLeafById(id: string): WorkspaceLeaf | null {
        return this.getAllLeaves().find(l => l.id === id) ?? null;
    }

    getGroupLeaves(group: string): WorkspaceLeaf[] {
        return this.getAllLeaves().filter(l => l.group === group);
    }

    getMostRecentLeaf(root?: WorkspaceParent): WorkspaceLeaf | null {
        if (this.activeLeaf && (!root || this.activeLeaf.getRoot() === root)) return this.activeLeaf;
        const leaves: WorkspaceLeaf[] = [];
        this.iterateLeaves(root ?? this.rootSplit, l => {
            leaves.push(l);
        });
        return leaves[0] ?? null;
    }

    /** Closes every leaf of `viewType`. */
    detachLeavesOfType(viewType: string): void {
        for (const leaf of this.getLeavesOfType(viewType)) leaf.detach();
    }

    /** Shows `leaf`: its tab selected, its dock expanded. */
    revealLeaf(leaf: WorkspaceLeaf): Promise<void> {
        if (leaf.parent instanceof WorkspaceTabs) leaf.parent.selectTab(leaf);
        const root = leaf.getRoot();
        if (root instanceof WorkspaceSidedock) root.expand();
        return Promise.resolve();
    }

    /** Makes `leaf` the active one and tells listeners. */
    setActiveLeaf(leaf: WorkspaceLeaf, params?: { focus?: boolean } | boolean): void {
        this.editorOverride = undefined;
        if (leaf.parent instanceof WorkspaceTabs) leaf.parent.selectTab(leaf);
        if (this.activeLeaf === leaf) return;
        this.activeLeaf?.containerEl.removeClass('mod-active');
        this.activeLeaf = leaf;
        leaf.containerEl.addClass('mod-active');
        this.trigger('active-leaf-change', leaf);
        const file = leaf.view instanceof FileView ? leaf.view.file : null;
        if (leaf.view instanceof FileView || leaf.getRoot() === this.rootSplit) this.trigger('file-open', file);
        if (file) this.recentFiles = [file.path, ...this.recentFiles.filter(p => p !== file.path)].slice(0, 10);
        const focus = typeof params === 'boolean' ? params : params?.focus;
        if (focus && leaf.view instanceof MarkdownView) leaf.view.editor.focus();
    }

    /** The active view if it is a `type`. */
    getActiveViewOfType<T extends View>(type: abstract new (...args: never[]) => T): T | null {
        const view = this.activeLeaf?.view;
        return view instanceof type ? view : null;
    }

    /** The active view if it shows a file. */
    getActiveFileView(): FileView | null {
        return this.getActiveViewOfType(FileView);
    }

    /** Hover link sources by id (plugins also register through Plugin.registerHoverLinkSource). */
    hoverLinkSources: Record<string, { display: string; defaultMod: boolean }> = {};

    registerHoverLinkSource(id: string, info: { display: string; defaultMod: boolean }): void {
        this.hoverLinkSources[id] = info;
    }

    unregisterHoverLinkSource(id: string): void {
        delete this.hoverLinkSources[id];
    }

    /** Obsidian's `obsidian://` dispatcher; handlers are on the App. */
    get protocolHandler(): { handlers: Map<string, (params: Record<string, string>) => unknown> } {
        return { handlers: this.app.protocolHandlers };
    }

    /** The editor suggesters, as Obsidian keeps them (`workspace.editorSuggest.suggests`). */
    get editorSuggest(): { suggests: { trigger(editor: Editor, file: TFile): Promise<void> }[] } {
        return { suggests: this.editorSuggests };
    }

    /** Popout windows' split; the engine has one window, so it stays empty. */
    get floatingSplit(): WorkspaceFloating {
        this.floating ??= new WorkspaceFloating(this.app, createDiv('workspace-split mod-floating'));
        return this.floating;
    }

    private floating: WorkspaceFloating | undefined;

    /** A new leaf as child `index` of `parent`. */
    createLeafInParent(parent: WorkspaceParent, index: number): WorkspaceLeaf {
        const leaf = new WorkspaceLeaf(this.app);
        parent.insertChild(index, leaf);
        return leaf;
    }

    /** Popouts open as tabs: the engine has one window. */
    openPopoutLeaf(_data?: unknown): WorkspaceLeaf {
        return this.getLeaf('tab');
    }

    moveLeafToPopout(_leaf: WorkspaceLeaf, _data?: unknown): WorkspaceWindow | null {
        return null;
    }

    onDragLeaf(_evt: DragEvent, _leaf: WorkspaceLeaf): void {}

    updateTitle(): void {
        const file = this.getActiveFile();
        document.title = file ? `${file.basename} - ${this.app.vault.getName()}` : this.app.vault.getName();
    }

    /** Calls `cb` with every open CodeMirror editor. */
    iterateCodeMirrors(cb: (cm: EditorView) => unknown): void {
        for (const view of this.editorViews) cb(view);
    }

    /** Fills `menu` with the actions for a link, and fires `file-menu` for its target if it exists. */
    handleLinkContextMenu(menu: Menu, linktext: string, sourcePath: string): void {
        const file = this.app.metadataCache.getFirstLinkpathDest(parseLinktext(linktext).path, sourcePath);
        menu.addItem(item =>
            item
                .setTitle('Open in new tab')
                .setIcon('lucide-file-plus')
                .onClick(() => void this.openLinkText(linktext, sourcePath, 'tab')),
        );
        if (file) this.trigger('file-menu', menu, file, 'link-context-menu');
    }

    /** The file of the active file view. */
    getActiveFile(): TFile | null {
        const view = this.activeLeaf?.view;
        if (view instanceof FileView) return view.file;
        return null;
    }

    private editorOverride: MarkdownFileInfo | null | undefined = undefined;

    /**
     * The active Markdown editor, as Obsidian's `activeEditor`: the active leaf's Markdown view, unless a plugin set one
     * (an editor embedded in its own view) since the active leaf last changed.
     */
    get activeEditor(): MarkdownFileInfo | null {
        if (this.editorOverride !== undefined) return this.editorOverride;
        const view = this.activeLeaf?.view;
        return view instanceof MarkdownView ? view : null;
    }

    set activeEditor(editor: MarkdownFileInfo | null) {
        this.editorOverride = editor;
    }

    getLastOpenFiles(): string[] {
        return [...this.recentFiles];
    }

    /** Opens the note `linktext` names from `sourcePath`, creating it when it does not exist. */
    async openLinkText(linktext: string, sourcePath: string, newLeaf?: boolean | 'tab' | 'split' | 'window', openViewState?: OpenViewState): Promise<void> {
        const { path, subpath } = parseLinktext(linktext);
        let file = path === '' ? this.app.vault.getFileByPath(sourcePath) : this.app.metadataCache.getFirstLinkpathDest(path, sourcePath);
        if (!file) {
            const ext = /\.([^./]+)$/.exec(path)?.[1];
            const target = ext && this.app.viewRegistry.isExtensionRegistered(ext) ? path : `${path}.md`;
            file = await this.app.vault.create(target, '');
        }
        const leaf = this.getLeaf(newLeaf);
        await leaf.openFile(file, { ...openViewState, eState: { ...openViewState?.eState, subpath } });
    }

    /** Called by a leaf that detached itself. */
    onLeafDetached(leaf: WorkspaceLeaf, parent: WorkspaceParent | null): void {
        if (this.activeLeaf === leaf) {
            this.activeLeaf = null;
            const selected = parent instanceof WorkspaceTabs ? parent.children[parent.currentTab] : undefined;
            const next =
                (selected instanceof WorkspaceLeaf ? selected : undefined) ??
                parent?.children.find((c): c is WorkspaceLeaf => c instanceof WorkspaceLeaf) ??
                this.getRootLeaves()[0];
            if (next) this.setActiveLeaf(next);
        }
        this.trigger('layout-change');
    }

    /** Asks the registered editor suggesters whether to open. */
    triggerEditorSuggest(editor: Editor, file: TFile): void {
        for (const s of this.editorSuggests) void s.trigger(editor, file).catch((e: unknown) => console.error(e));
    }

    /** Tells file views their file moved. */
    onFileRename(file: TAbstractFile): void {
        for (const leaf of this.getAllLeaves()) if (leaf.view instanceof FileView && file instanceof TFile && leaf.view.file === file) void leaf.view.onRename(file);
    }

    changeLayout(_workspace: unknown): Promise<void> {
        return Promise.resolve();
    }

    getLayout(): Record<string, unknown> {
        return { main: { type: 'split', children: this.getRootLeaves().map(l => ({ id: l.id, type: 'leaf', state: l.getViewState() })) } };
    }

    /** Shows a menu of file actions, which plugins extend through `file-menu`. */
    openFileMenu(evt: MouseEvent, file: TAbstractFile, source = 'file-explorer'): Menu {
        const menu = new Menu();
        this.trigger('file-menu', menu, file, source, null);
        menu.showAtMouseEvent(evt);
        return menu;
    }
}

export { TFile };

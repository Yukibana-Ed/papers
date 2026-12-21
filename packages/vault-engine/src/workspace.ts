// The workspace: leaves in tab groups in the root split and two side docks, the views they show (Markdown, empty, and
// plugins' own), and Obsidian's workspace events.

import { Compartment } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { App } from './app.ts';
import { createEditorView, Editor, modClickLinks, updateEditorInfo, type EditorPosition, type MarkdownFileInfo } from './editor.ts';
import { Component, Events } from './events.ts';
import { setIcon, setTooltip } from './icons.ts';
import { resolveSubpath } from './metadata.ts';
import { MarkdownRenderer, renderMarkdownInto } from './render.ts';
import { Menu, Scope } from './ui.ts';
import { debounce, parseLinktext, resolveRelative, type Debouncer } from './util.ts';
import { TFile, type TAbstractFile } from './vault.ts';

import type { PaneType, SplitDirection, ViewState, ViewStateResult } from 'obsidian';
export type { ViewState, ViewStateResult } from 'obsidian';

export interface OpenViewState {
    state?: Record<string, unknown>;
    eState?: Record<string, unknown>;
    active?: boolean;
    group?: WorkspaceLeaf;
}

export type ViewCreator = (leaf: WorkspaceLeaf) => View;

/** Something in the workspace tree. */
export abstract class WorkspaceItem extends Events {
    parent: WorkspaceParent | null = null;
    containerEl: HTMLElement;
    app: App;
    /** Its share of its split's length, as a flex weight; null shares equally. */
    dimension: number | null = null;
    /** The edge that resizes it against its next sibling, made when it first goes into a split. */
    resizeHandleEl: HTMLElement | null = null;

    constructor(app: App, containerEl: HTMLElement) {
        super();
        this.app = app;
        this.containerEl = containerEl;
    }

    /** The topmost split this item is in. */
    getRoot(): WorkspaceItem {
        return this.parent ? this.parent.getRoot() : this;
    }

    /** Sets the item's share of its split's length (a flex weight); null shares equally. */
    setDimension(dimension: number | null): void {
        this.dimension = dimension;
        this.containerEl.style.flexGrow = dimension === null ? '' : String(dimension);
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
        this.childContainer().insertBefore(child.containerEl, this.children[index + 1]?.containerEl ?? null);
    }

    /** Puts `child` where `old` is. Requires: `old` is a child of this. */
    replaceChild(old: WorkspaceItem, child: WorkspaceItem): void {
        const index = this.children.indexOf(old);
        this.removeChild(old);
        this.insertChild(index, child);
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

    override insertChild(index: number, child: WorkspaceItem): void {
        super.insertChild(index, child);
        if (child.resizeHandleEl) return;
        child.resizeHandleEl = child.containerEl.createEl('hr', { cls: 'workspace-leaf-resize-handle' });
        child.resizeHandleEl.addEventListener('pointerdown', evt => this.app.workspace.resizeItem(child, evt));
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

    /** Its width in pixels. */
    size = 260;

    constructor(app: App, side: 'left' | 'right') {
        super(app, 'horizontal', `mod-sidedock mod-${side}-split`);
        this.side = side;
        this.containerEl.createEl('hr', { cls: 'workspace-leaf-resize-handle' }).addEventListener('pointerdown', evt => app.workspace.resizeDock(this, evt));
    }

    /** Sets its width in pixels. */
    setSize(size: number): void {
        this.size = size;
        this.containerEl.style.width = `${size}px`;
    }

    toggle(): void {
        if (this.collapsed) this.expand();
        else this.collapse();
    }

    collapse(): void {
        this.collapsed = true;
        this.containerEl.addClass('is-collapsed');
        this.app.workspace.requestSaveLayout();
    }

    expand(): void {
        this.collapsed = false;
        this.containerEl.removeClass('is-collapsed');
        this.app.workspace.requestSaveLayout();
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
        const header = this.containerEl.createDiv('workspace-tab-header-container');
        this.tabHeaderContainerEl = header.createDiv('workspace-tab-header-container-inner');
        const add = header.createDiv('workspace-tab-header-new-tab clickable-icon');
        setIcon(add, 'lucide-plus');
        add.addEventListener('mouseenter', () => setTooltip(add, app.workspace.describeCommand('New tab', 'workspace:new-tab')));
        add.addEventListener('click', () => app.workspace.setActiveLeaf(app.workspace.newTabIn(this), { focus: true }));
        this.tabContainerEl = this.containerEl.createDiv('workspace-tab-container');
        for (const el of [header, this.tabContainerEl]) {
            el.addEventListener('dragover', evt => app.workspace.dragOver(this, evt));
            el.addEventListener('drop', evt => app.workspace.drop(this, evt));
        }
    }

    protected override childContainer(): HTMLElement {
        return this.tabContainerEl;
    }

    override insertChild(index: number, child: WorkspaceItem): void {
        super.insertChild(index, child);
        if (child instanceof WorkspaceLeaf) this.tabHeaderContainerEl.insertBefore(child.tabHeaderEl, this.tabHeaderContainerEl.children[index] ?? null);
        this.selectTab(child);
    }

    /** Removes `child`; the selected tab stays selected, and when that was `child`, the tab that took its place is. */
    override removeChild(child: WorkspaceItem): void {
        const selected = this.children[this.currentTab];
        const index = this.children.indexOf(child);
        if (child instanceof WorkspaceLeaf) child.tabHeaderEl.detach();
        super.removeChild(child);
        const next = selected && selected !== child ? selected : this.children[Math.min(index, this.children.length - 1)];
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
    /** The element that holds the buttons (after the dock's toggle button). */
    ribbonItemsEl: HTMLElement;
    /** The buttons in order; after changing `hidden`, call `onChange`. */
    items: RibbonItem[] = [];

    constructor(side: 'left' | 'right') {
        this.containerEl = createDiv(`workspace-ribbon side-dock-ribbon mod-${side}`);
        this.ribbonItemsEl = this.containerEl.createDiv('side-dock-actions');
    }

    /** Adds a button; returns it. */
    addRibbonItemButton(id: string, icon: string, title: string, callback: (evt: MouseEvent) => unknown): HTMLElement {
        const el = this.ribbonItemsEl.createDiv({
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

/** One entry of a leaf's history: what it showed, and where. */
export interface LeafHistoryEntry {
    state: ViewState;
    eState: Record<string, unknown>;
}

/** What a leaf showed before (for Navigate back) and after (for Navigate forward), oldest first. */
export interface LeafHistory {
    backHistory: LeafHistoryEntry[];
    forwardHistory: LeafHistoryEntry[];
}

/** How many entries a leaf's history keeps each way. */
const HISTORY_LIMIT = 50;

/** A pane that shows one view, with its tab. */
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
    tabHeaderStatusPinEl: HTMLElement;
    tabHeaderCloseEl: HTMLElement;
    pinned = false;
    group: string | null = null;
    working = false;
    /** When the leaf was last made active (milliseconds since the epoch); 0 when never. */
    activeTime = 0;
    history: LeafHistory = { backHistory: [], forwardHistory: [] };
    private ephemeral: Record<string, unknown> = {};
    /** The state of a view whose type is not registered yet; the leaf shows it once its type is. */
    private pendingState: ViewState | null = null;

    constructor(app: App) {
        super(app, createDiv('workspace-leaf'));
        // Random, as in Obsidian: a restored layout brings ids from earlier sessions.
        this.id = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
        const header = (this.tabHeaderEl = createDiv({ cls: 'workspace-tab-header tappable', attr: { draggable: 'true' } }));
        const inner = header.createDiv('workspace-tab-header-inner');
        this.tabHeaderInnerIconEl = inner.createDiv('workspace-tab-header-inner-icon');
        this.tabHeaderInnerTitleEl = inner.createDiv('workspace-tab-header-inner-title');
        this.tabHeaderStatusPinEl = inner.createDiv('workspace-tab-header-status-icon mod-pinned clickable-icon');
        setIcon(this.tabHeaderStatusPinEl, 'lucide-pin');
        setTooltip(this.tabHeaderStatusPinEl, 'Unpin');
        this.tabHeaderStatusPinEl.hide();
        this.tabHeaderStatusPinEl.addEventListener('click', evt => {
            evt.stopPropagation();
            this.setPinned(false);
        });
        this.tabHeaderCloseEl = inner.createDiv('workspace-tab-header-inner-close-button clickable-icon');
        setIcon(this.tabHeaderCloseEl, 'lucide-x');
        this.tabHeaderCloseEl.addEventListener('mouseenter', () => setTooltip(this.tabHeaderCloseEl, app.workspace.describeCommand('Close', 'workspace:close')));
        this.tabHeaderCloseEl.addEventListener('click', evt => {
            evt.stopPropagation();
            this.detach();
        });
        header.addEventListener('click', () => app.workspace.setActiveLeaf(this, { focus: true }));
        // A middle-click closes the tab, as in browsers; without preventDefault, Chromium starts scrolling on press.
        header.addEventListener('mousedown', evt => {
            if (evt.button === 1) evt.preventDefault();
        });
        header.addEventListener('auxclick', evt => {
            if (evt.button !== 1) return;
            evt.preventDefault();
            this.detach();
        });
        header.addEventListener('contextmenu', evt => {
            evt.preventDefault();
            app.workspace.showTabMenu(this, evt);
        });
        header.addEventListener('dragstart', evt => app.workspace.onDragLeaf(evt, this));
        header.addEventListener('dragend', () => app.workspace.dragEnd());
        this.containerEl.addEventListener('mousedown', () => app.workspace.setActiveLeaf(this), true);
        this.view = new EmptyView(this);
        void this.swapView(this.view).catch((e: unknown) => console.error(e));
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

    /**
     * Shows the view of `viewState.type` with its state. Leaving one file for another (or for another kind of view)
     * adds what it showed to Navigate back. A type no plugin has registered yet is kept and shown once one does.
     */
    async setViewState(viewState: ViewState, eState?: Record<string, unknown>): Promise<void> {
        this.remember(viewState);
        await this.applyViewState(viewState, eState);
    }

    private async applyViewState(viewState: ViewState, eState?: Record<string, unknown>): Promise<void> {
        const creator = this.app.viewRegistry.getViewCreatorByType(viewState.type);
        let view: View = this.view;
        if (view.getViewType() !== viewState.type) view = creator ? creator(this) : new EmptyView(this);
        await this.swapView(view);
        // Only now: while the view swaps, the leaf still counts as showing the kept type.
        this.pendingState = creator || viewState.type === 'empty' ? null : viewState;
        if (creator) await view.setState(viewState.state ?? {}, { history: false });
        if (eState) this.setEphemeralState(eState);
        if (viewState.pinned !== undefined) this.setPinned(viewState.pinned);
        this.updateHeader();
        if (viewState.active) this.app.workspace.setActiveLeaf(this, { focus: true });
        this.app.workspace.trigger('layout-change');
    }

    /** Adds what the leaf shows to its back history when `next` shows another file or kind of view. */
    private remember(next: ViewState): void {
        const view = this.view;
        if (!(view instanceof FileView) || !view.file) return;
        if (next.type === view.getViewType() && next.state?.['file'] === view.file.path) return;
        this.history.backHistory.push({ state: this.getViewState(), eState: this.getEphemeralState() });
        if (this.history.backHistory.length > HISTORY_LIMIT) this.history.backHistory.shift();
        this.history.forwardHistory = [];
    }

    /** Shows the previous (`step` -1) or next (1) entry of the leaf's history; false when there is none. */
    async navigate(step: -1 | 1): Promise<boolean> {
        const [from, to] = step < 0 ? [this.history.backHistory, this.history.forwardHistory] : [this.history.forwardHistory, this.history.backHistory];
        const entry = from.pop();
        if (!entry) return false;
        to.push({ state: this.getViewState(), eState: this.getEphemeralState() });
        await this.applyViewState({ ...entry.state, active: true }, entry.eState);
        return true;
    }

    /** Shows the kept state, now that its view type is registered. */
    async showPending(type: string): Promise<void> {
        if (this.pendingState?.type === type) await this.applyViewState(this.pendingState);
    }

    /** The view's type, or the kept type of a view not registered yet. */
    getViewType(): string {
        return this.pendingState?.type ?? this.view.getViewType();
    }

    getViewState(): ViewState {
        return this.pendingState ? { ...this.pendingState, pinned: this.pinned } : { type: this.view.getViewType(), state: this.view.getState(), pinned: this.pinned };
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

    /** Refreshes the tab title and icon, and the view's back and forward buttons. */
    updateHeader(): void {
        const title = this.view.getDisplayText();
        this.tabHeaderInnerTitleEl.setText(title);
        setIcon(this.tabHeaderInnerIconEl, this.view.getIcon());
        setTooltip(this.tabHeaderEl, title);
        if (this.view instanceof ItemView) this.view.updateNavButtons();
    }

    getDisplayText(): string {
        return this.view.getDisplayText();
    }

    getIcon(): string {
        return this.view.getIcon();
    }

    setPinned(pinned: boolean): void {
        this.pinned = pinned;
        this.tabHeaderEl.toggleClass('is-pinned', pinned);
        this.tabHeaderStatusPinEl.toggle(pinned);
        this.app.workspace.requestSaveLayout();
    }

    togglePinned(): void {
        this.setPinned(!this.pinned);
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
        this.app.workspace.onLeafClosing(this);
        parent?.removeChild(this);
        if (parent) this.app.workspace.prune(parent);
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
            // Mod+click follows a link: here, in a new tab with Shift, beside this group with Alt.
            [
                modClickLinks((link, evt) => {
                    if (link.external) window.open(link.target, '_blank', 'noopener');
                    else
                        void app.workspace
                            .openLinkText(link.target, this.file?.path ?? '', evt.altKey ? 'split' : evt.shiftKey ? 'tab' : false)
                            .catch((e: unknown) => console.error(e));
                }),
            ],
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
        setTooltip(this.modeButton, this.app.workspace.describeCommand(mode === 'source' ? 'Reading view' : 'Editing view', 'markdown:toggle-preview'));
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

/** A workspace item as `getLayout` describes it: Obsidian's `workspace.json` shape. */
export type LayoutItem =
    | { type: 'leaf'; id: string; state: ViewState; dimension?: number }
    | { type: 'tabs'; children: LayoutItem[]; currentTab: number; dimension?: number }
    | { type: 'split'; direction: SplitDirection; children: LayoutItem[]; dimension?: number };

/** A side dock as `getLayout` describes it. */
export interface LayoutDock {
    type: 'split';
    direction: SplitDirection;
    children: LayoutItem[];
    width: number;
    collapsed: boolean;
}

/** The whole layout: the root split, the docks, the active leaf's id and the files opened last. */
export interface Layout {
    main: LayoutItem;
    left: LayoutDock;
    right: LayoutDock;
    active: string | null;
    lastOpenFiles: string[];
}

/** The local-storage key of the layout this browser keeps for a vault. */
const LAYOUT_KEY = 'workspace';

/** The drag data type of a file dragged from a file list; its value is the file's path. */
export const FILE_DRAG_TYPE = 'application/x-vault-file';

/** The drag data type of a dragged tab. */
const LEAF_DRAG_TYPE = 'application/x-vault-leaf';

/** How many closed tabs `workspace:undo-close-pane` can bring back. */
const CLOSED_LIMIT = 20;

/** The narrowest a pane gets when resizing, in pixels. */
const MIN_PANE = 100;

/** The narrowest a side dock gets, in pixels; the widest is half the window. */
const MIN_DOCK = 160;

/** Where a drop lands: in `tabs` at `index`, or in a new group split off `tabs` (`split` set); `rect` is what the overlay covers. */
interface DropTarget {
    tabs: WorkspaceTabs;
    index: number;
    split: { direction: SplitDirection; before: boolean } | null;
    rect: { left: number; top: number; width: number; height: number };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPosition(value: unknown): value is EditorPosition {
    return isRecord(value) && typeof value['line'] === 'number' && typeof value['ch'] === 'number';
}

/** The view state `data` describes, or null when it names no view type. */
function readViewState(data: unknown): ViewState | null {
    if (!isRecord(data) || typeof data['type'] !== 'string') return null;
    return { type: data['type'], state: isRecord(data['state']) ? data['state'] : {}, pinned: data['pinned'] === true };
}

/** Follows a pointer drag started by `evt` on its target: `onMove` gets the offset from the start, `onEnd` runs at release. */
function trackPointer(evt: PointerEvent, onMove: (dx: number, dy: number) => void, onEnd: () => void): void {
    const el = evt.currentTarget;
    if (!(el instanceof HTMLElement)) return;
    evt.preventDefault();
    el.setPointerCapture(evt.pointerId);
    const move = (e: PointerEvent) => onMove(e.clientX - evt.clientX, e.clientY - evt.clientY);
    const end = () => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', end);
        el.removeEventListener('pointercancel', end);
        onEnd();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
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
    /** The root tabs closed last, newest last, for `workspace:undo-close-pane`. */
    readonly closedLeaves: LeafHistoryEntry[] = [];
    private readonly layoutReadyCallbacks: (() => unknown)[] = [];
    private recentFiles: string[] = [];
    /** Whether the layout is saved for this browser (set by loadLayout). */
    private keepsLayout = false;
    private activeClock = 0;
    private dragged: WorkspaceLeaf | null = null;
    private readonly dropOverlayEl: HTMLElement;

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
        for (const [ribbon, dock, name, id] of [
            [this.leftRibbon, this.leftSplit, 'Toggle left sidebar', 'app:toggle-left-sidebar'],
            [this.rightRibbon, this.rightSplit, 'Toggle right sidebar', 'app:toggle-right-sidebar'],
        ] as const) {
            const toggle = createDiv('sidebar-toggle-button clickable-icon');
            ribbon.containerEl.prepend(toggle);
            setIcon(toggle, `lucide-panel-${dock.side}`);
            toggle.addEventListener('mouseenter', () => setTooltip(toggle, this.describeCommand(name, id), { placement: dock.side === 'left' ? 'right' : 'left' }));
            toggle.addEventListener('click', () => dock.toggle());
        }
        this.dropOverlayEl = containerEl.createDiv('workspace-drop-overlay');
        this.dropOverlayEl.hide();
        containerEl.addEventListener('dragleave', evt => {
            if (!(evt.relatedTarget instanceof Node && containerEl.contains(evt.relatedTarget))) this.dropOverlayEl.hide();
        });
        this.requestSaveLayout = debounce(() => this.saveLayout(), 500);
        this.on('layout-change', () => this.requestSaveLayout());
        this.on('active-leaf-change', () => this.requestSaveLayout());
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

    /** "name · hotkey" for a tooltip, or the name alone when the command has no key in this browser. */
    describeCommand(name: string, commandId: string): string {
        const keys = this.app.hotkeyManager.printHotkeyForCommand(commandId);
        return keys ? `${name} · ${keys}` : name;
    }

    private tabsOf(split: WorkspaceSplit): WorkspaceTabs {
        const found = split.children.find((c): c is WorkspaceTabs => c instanceof WorkspaceTabs);
        if (found) return found;
        const tabs = new WorkspaceTabs(this.app);
        split.insertChild(split.children.length, tabs);
        return tabs;
    }

    private addLeaf(tabs: WorkspaceTabs, index = tabs.children.length): WorkspaceLeaf {
        const leaf = new WorkspaceLeaf(this.app);
        tabs.insertChild(index, leaf);
        leaf.updateHeader();
        return leaf;
    }

    /** A new tab at the end of `tabs` (the group's new-tab button). */
    newTabIn(tabs: WorkspaceTabs): WorkspaceLeaf {
        return this.addLeaf(tabs);
    }

    /**
     * A leaf in the root split, near the leaf used last there: that leaf itself unless it is pinned (`newLeaf` false), a
     * new tab right after it ('tab', true, and 'window', since the engine has one window), or a new group beside it
     * ('split', side by side for 'vertical').
     */
    getLeaf(newLeaf?: boolean | PaneType, direction: SplitDirection = 'vertical'): WorkspaceLeaf {
        const recent = this.getMostRecentLeaf();
        if (!recent) return this.addLeaf(this.tabsOf(this.rootSplit));
        if (newLeaf === 'split') return this.createLeafBySplit(recent, direction);
        if (!newLeaf && !recent.pinned) return recent;
        return recent.parent instanceof WorkspaceTabs ? this.addLeaf(recent.parent, recent.parent.children.indexOf(recent) + 1) : this.addLeaf(this.tabsOf(this.rootSplit));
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

    /**
     * A new leaf in a new group right after `leaf`'s group (or `before` it): side by side for 'vertical', stacked for
     * 'horizontal'. The two groups share the space the old one had.
     */
    createLeafBySplit(leaf: WorkspaceLeaf, direction: SplitDirection = 'vertical', before = false): WorkspaceLeaf {
        const tabs = new WorkspaceTabs(this.app);
        const created = this.addLeaf(tabs);
        this.insertBeside(leaf.parent ?? this.tabsOf(this.rootSplit), tabs, direction, before);
        return created;
    }

    /**
     * Puts `item` after `target` (or `before` it) in a split running `direction`; when `target`'s split runs the other
     * way, `target` first gets a split of its own. Requires: `target` is in a split.
     */
    private insertBeside(target: WorkspaceItem, item: WorkspaceItem, direction: SplitDirection, before: boolean): void {
        let split = target.parent;
        if (!(split instanceof WorkspaceSplit)) throw new Error('The item is not in a split');
        if (split.direction !== direction) {
            const wrapper = new WorkspaceSplit(this.app, direction);
            wrapper.setDimension(target.dimension);
            split.replaceChild(target, wrapper);
            target.setDimension(null);
            wrapper.insertChild(0, target);
            split = wrapper;
        }
        const half = target.dimension === null ? null : target.dimension / 2;
        target.setDimension(half);
        item.setDimension(half);
        split.insertChild(split.children.indexOf(target) + (before ? 0 : 1), item);
    }

    /**
     * Removes the groups and nested splits that `item` and its ancestors leave empty, folds a nested split down to one
     * child into its place, and gives an emptied root split a new empty tab.
     */
    prune(item: WorkspaceParent): void {
        let node: WorkspaceParent = item;
        for (let up = node.parent; up && !node.children.some(c => c instanceof WorkspaceLeaf); up = node.parent) {
            if (node.children.length > 1) break;
            const only = node.children[0];
            if (only) {
                node.removeChild(only);
                only.setDimension(node.dimension);
                up.replaceChild(node, only);
                break;
            }
            up.removeChild(node);
            node = up;
        }
        if (!this.getRootLeaves().length) this.addLeaf(this.tabsOf(this.rootSplit));
    }

    splitActiveLeaf(direction?: SplitDirection): WorkspaceLeaf {
        return this.getLeaf('split', direction);
    }

    /** A new leaf showing what `leaf` shows: a new tab, or a new group beside `leaf` for 'split'. */
    async duplicateLeaf(leaf: WorkspaceLeaf, leafType: boolean | PaneType = 'tab', direction?: SplitDirection): Promise<WorkspaceLeaf> {
        const copy = leafType === 'split' ? this.createLeafBySplit(leaf, direction) : this.getLeaf(leafType);
        await copy.setViewState({ ...leaf.getViewState(), pinned: false }, leaf.getEphemeralState());
        return copy;
    }

    /** Shows what `leaf` shows in a new group beside it (Split right for 'vertical', Split down for 'horizontal'), active. */
    async splitLeaf(leaf: WorkspaceLeaf, direction: SplitDirection): Promise<void> {
        this.setActiveLeaf(await this.duplicateLeaf(leaf, 'split', direction), { focus: true });
    }

    /** Closes the other tabs of `leaf`'s group, except pinned ones. */
    closeOthers(leaf: WorkspaceLeaf): void {
        for (const other of leaf.parent?.children.slice() ?? []) if (other !== leaf && other instanceof WorkspaceLeaf && !other.pinned) other.detach();
    }

    /** Opens the tab closed last again, in the current tab when that is empty, else in a new tab; false when none is left. */
    async reopenClosedLeaf(): Promise<boolean> {
        const entry = this.closedLeaves.pop();
        if (!entry) return false;
        const recent = this.getMostRecentLeaf();
        const leaf = recent?.getViewType() === 'empty' ? recent : this.getLeaf('tab');
        await leaf.setViewState({ ...entry.state, active: true }, entry.eState);
        return true;
    }

    /** Remembers a root tab that is closing, for `workspace:undo-close-pane`. */
    onLeafClosing(leaf: WorkspaceLeaf): void {
        if (leaf.getRoot() !== this.rootSplit || leaf.getViewType() === 'empty') return;
        this.closedLeaves.push({ state: leaf.getViewState(), eState: leaf.getEphemeralState() });
        if (this.closedLeaves.length > CLOSED_LIMIT) this.closedLeaves.shift();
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

    /** The leaves showing `viewType`, and those waiting for it to be registered. */
    getLeavesOfType(viewType: string): WorkspaceLeaf[] {
        return this.getAllLeaves().filter(l => l.getViewType() === viewType);
    }

    getLeafById(id: string): WorkspaceLeaf | null {
        return this.getAllLeaves().find(l => l.id === id) ?? null;
    }

    getGroupLeaves(group: string): WorkspaceLeaf[] {
        return this.getAllLeaves().filter(l => l.group === group);
    }

    /** The leaf under `root` (the root split by default) that was active last, or its first leaf; null when it has none. */
    getMostRecentLeaf(root: WorkspaceParent = this.rootSplit): WorkspaceLeaf | null {
        let best: WorkspaceLeaf | null = null;
        this.iterateLeaves(root, l => {
            if (!best || l.activeTime > best.activeTime) best = l;
        });
        return best;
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

    /**
     * Makes `leaf` the active one (its tab selected, it and its group marked) and tells listeners when that changed;
     * `focus` puts the keyboard in its editor.
     */
    setActiveLeaf(leaf: WorkspaceLeaf, params?: { focus?: boolean } | boolean): void {
        this.editorOverride = undefined;
        if (leaf.parent instanceof WorkspaceTabs) leaf.parent.selectTab(leaf);
        for (const el of this.containerEl.querySelectorAll('.workspace-tabs.mod-active, .workspace-leaf.mod-active')) el.removeClass('mod-active');
        leaf.containerEl.addClass('mod-active');
        leaf.parent?.containerEl.addClass('mod-active');
        const focus = typeof params === 'boolean' ? params : params?.focus;
        if (this.activeLeaf !== leaf) {
            this.activeLeaf = leaf;
            leaf.activeTime = this.activeClock = Math.max(Date.now(), this.activeClock + 1);
            this.trigger('active-leaf-change', leaf);
            const file = leaf.view instanceof FileView ? leaf.view.file : null;
            if (leaf.view instanceof FileView || leaf.getRoot() === this.rootSplit) this.trigger('file-open', file);
            if (file) this.recentFiles = [file.path, ...this.recentFiles.filter(p => p !== file.path)].slice(0, 10);
        }
        if (focus && leaf.view instanceof MarkdownView && leaf.view.getMode() === 'source') leaf.view.editor.focus();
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
            // A `./` or `../` link makes its note beside the linking note; one that climbs out of the vault makes none.
            const sourceFolder = sourcePath.includes('/') ? sourcePath.slice(0, sourcePath.lastIndexOf('/')) : '';
            const where = path.startsWith('./') || path.startsWith('../') ? resolveRelative(path, sourceFolder) : path;
            if (!where) return;
            const ext = /\.([^./]+)$/.exec(where)?.[1];
            const target = ext && this.app.viewRegistry.isExtensionRegistered(ext) ? where : `${where}.md`;
            file = await this.app.vault.create(target, '');
        }
        const leaf = this.getLeaf(newLeaf);
        await leaf.openFile(file, { ...openViewState, eState: { ...openViewState?.eState, subpath } });
    }

    /**
     * Called by a leaf that detached itself: when it was active, its group's selected tab (else the root's last) is, and
     * takes the keyboard if the closed leaf had it.
     */
    onLeafDetached(leaf: WorkspaceLeaf, parent: WorkspaceParent | null): void {
        if (this.activeLeaf === leaf) {
            this.activeLeaf = null;
            const selected = parent instanceof WorkspaceTabs ? parent.children[parent.currentTab] : undefined;
            const next = (selected instanceof WorkspaceLeaf ? selected : null) ?? this.getMostRecentLeaf();
            if (next) this.setActiveLeaf(next, { focus: !document.activeElement || document.activeElement === document.body });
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

    /** The layout: every split, group and leaf with what it shows, the docks' widths, the active leaf and recent files. */
    getLayout(): Layout {
        const dock = (d: WorkspaceSidedock): LayoutDock => ({ type: 'split', direction: d.direction, children: this.describeChildren(d), width: d.size, collapsed: d.collapsed });
        return {
            main: { type: 'split', direction: this.rootSplit.direction, children: this.describeChildren(this.rootSplit) },
            left: dock(this.leftSplit),
            right: dock(this.rightSplit),
            active: this.activeLeaf?.id ?? null,
            lastOpenFiles: this.getLastOpenFiles(),
        };
    }

    private describeChildren(parent: WorkspaceParent): LayoutItem[] {
        return parent.children.flatMap((item): LayoutItem[] => {
            const dimension = item.dimension === null ? {} : { dimension: item.dimension };
            if (item instanceof WorkspaceLeaf) return [{ type: 'leaf', id: item.id, state: item.getViewState(), ...dimension }];
            if (item instanceof WorkspaceTabs) return [{ type: 'tabs', children: this.describeChildren(item), currentTab: item.currentTab, ...dimension }];
            if (item instanceof WorkspaceSplit) return [{ type: 'split', direction: item.direction, children: this.describeChildren(item), ...dimension }];
            return [];
        });
    }

    /**
     * Replaces the layout with `layout` (as getLayout gives it, or Obsidian's workspace.json): the root split and each dock
     * it names. A leaf whose file is gone opens empty; one whose view type is not registered yet shows it once it is.
     */
    async changeLayout(layout: unknown): Promise<void> {
        if (!isRecord(layout)) return;
        const old: WorkspaceLeaf[] = [];
        this.activeLeaf = null;
        const views: [WorkspaceLeaf, ViewState][] = [];
        for (const [split, data] of [
            [this.rootSplit, layout['main']],
            [this.leftSplit, layout['left']],
            [this.rightSplit, layout['right']],
        ] as const) {
            if (data === undefined) continue;
            this.iterateLeaves(split, l => {
                old.push(l);
            });
            for (const child of split.children.slice()) split.removeChild(child);
            const item = this.buildItem(data, views);
            const children = item instanceof WorkspaceSplit && item.direction === split.direction ? item.children.slice() : item ? [item] : [];
            for (const child of children) {
                child.parent?.removeChild(child);
                split.insertChild(split.children.length, child);
            }
            if (split instanceof WorkspaceSidedock && isRecord(data)) {
                if (typeof data['width'] === 'number') split.setSize(Math.max(MIN_DOCK, data['width']));
                if (data['collapsed'] === true) split.collapse();
                else split.expand();
            }
        }
        for (const leaf of old) void leaf.view.close().catch((e: unknown) => console.error(e));
        if (!this.getRootLeaves().length) this.addLeaf(this.tabsOf(this.rootSplit));
        const gone = (state: ViewState) => typeof state.state?.['file'] === 'string' && !this.app.vault.getAbstractFileByPath(state.state['file']);
        await Promise.all(views.map(([leaf, state]) => leaf.setViewState(gone(state) ? { type: 'empty' } : state).catch((e: unknown) => console.error(e))));
        const files = layout['lastOpenFiles'];
        if (Array.isArray(files)) this.recentFiles = files.filter((f): f is string => typeof f === 'string').slice(0, 10);
        const active = typeof layout['active'] === 'string' ? this.getLeafById(layout['active']) : null;
        const next = active ?? this.getMostRecentLeaf();
        if (next) this.setActiveLeaf(next);
        this.trigger('layout-change');
    }

    /** The item `data` describes, with its leaves' view states added to `views`; null when it describes none. */
    private buildItem(data: unknown, views: [WorkspaceLeaf, ViewState][]): WorkspaceItem | null {
        if (!isRecord(data)) return null;
        let item: WorkspaceItem;
        if (data['type'] === 'leaf') {
            const leaf = new WorkspaceLeaf(this.app);
            if (typeof data['id'] === 'string') leaf.id = data['id'];
            const state = readViewState(data['state']);
            if (state) views.push([leaf, state]);
            item = leaf;
        } else if ((data['type'] === 'tabs' || data['type'] === 'split') && Array.isArray(data['children'])) {
            const parent = data['type'] === 'tabs' ? new WorkspaceTabs(this.app) : new WorkspaceSplit(this.app, data['direction'] === 'horizontal' ? 'horizontal' : 'vertical');
            for (const c of data['children']) {
                let child = this.buildItem(c, views);
                // Leaves live in groups; a group holds only leaves.
                if (child instanceof WorkspaceLeaf && parent instanceof WorkspaceSplit) {
                    const tabs = new WorkspaceTabs(this.app);
                    tabs.insertChild(0, child);
                    child = tabs;
                }
                if (child && (parent instanceof WorkspaceSplit || child instanceof WorkspaceLeaf)) parent.insertChild(parent.children.length, child);
            }
            const selected = parent.children[typeof data['currentTab'] === 'number' ? data['currentTab'] : 0] ?? parent.children[0];
            if (!selected) return null;
            if (parent instanceof WorkspaceTabs) parent.selectTab(selected);
            item = parent;
        } else return null;
        if (typeof data['dimension'] === 'number' && data['dimension'] > 0) item.setDimension(data['dimension']);
        return item;
    }

    /** Restores the layout this browser keeps for the vault and keeps it from now on; false when none was kept. */
    async loadLayout(): Promise<boolean> {
        if (!this.keepsLayout) window.addEventListener('pagehide', () => this.requestSaveLayout.run());
        this.keepsLayout = true;
        const saved = this.app.loadLocalStorage(LAYOUT_KEY);
        if (!isRecord(saved)) return false;
        await this.changeLayout(saved);
        return true;
    }

    private saveLayout(): void {
        if (this.keepsLayout && this.layoutReady) this.app.saveLocalStorage(LAYOUT_KEY, this.getLayout());
    }

    /** Resizes `item` against its next sibling as the pointer that pressed its edge moves. */
    resizeItem(item: WorkspaceItem, evt: PointerEvent): void {
        const split = item.parent;
        const next = split?.children[split.children.indexOf(item) + 1];
        if (!(split instanceof WorkspaceSplit) || !next) return;
        const across = split.direction === 'vertical';
        const size = (c: WorkspaceItem) => {
            const r = c.containerEl.getBoundingClientRect();
            return across ? r.width : r.height;
        };
        // Weights in pixels, so moving the edge by one pixel moves it by one pixel.
        for (const c of split.children) c.setDimension(size(c));
        const [a, b] = [size(item), size(next)];
        trackPointer(
            evt,
            (dx, dy) => {
                const d = Math.max(MIN_PANE - a, Math.min(b - MIN_PANE, across ? dx : dy));
                item.setDimension(a + d);
                next.setDimension(b - d);
            },
            () => this.resized(),
        );
    }

    /** Resizes `dock` as the pointer that pressed its inner edge moves. */
    resizeDock(dock: WorkspaceSidedock, evt: PointerEvent): void {
        const start = dock.size;
        trackPointer(
            evt,
            dx => dock.setSize(Math.max(MIN_DOCK, Math.min(window.innerWidth / 2, start + (dock.side === 'left' ? dx : -dx)))),
            () => this.resized(),
        );
    }

    private resized(): void {
        this.iterateAllLeaves(l => l.onResize());
        this.trigger('resize');
        this.requestSaveLayout();
    }

    /** Starts dragging `leaf` (its tab, or a view header icon a plugin made draggable). */
    onDragLeaf(evt: DragEvent, leaf: WorkspaceLeaf): void {
        this.dragged = leaf;
        evt.dataTransfer?.setData(LEAF_DRAG_TYPE, leaf.id);
        if (evt.dataTransfer) evt.dataTransfer.effectAllowed = 'move';
    }

    /** Ends a drag, dropped or not. */
    dragEnd(): void {
        this.dragged = null;
        this.dropOverlayEl.hide();
    }

    /** Shows where a dragged tab or file would land in `tabs`, and lets it drop there. */
    dragOver(tabs: WorkspaceTabs, evt: DragEvent): void {
        const target = this.dropTarget(tabs, evt);
        if (!target) return;
        evt.preventDefault();
        if (evt.dataTransfer) evt.dataTransfer.dropEffect = 'move';
        const { left, top, width, height } = target.rect;
        Object.assign(this.dropOverlayEl.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
        this.dropOverlayEl.show();
    }

    /** Moves the dragged tab, or opens the dragged file, where it was dropped in `tabs`. */
    drop(tabs: WorkspaceTabs, evt: DragEvent): void {
        const target = evt.defaultPrevented ? null : this.dropTarget(tabs, evt);
        const leaf = this.dragged;
        const file = leaf ? null : this.app.vault.getFileByPath(evt.dataTransfer?.getData(FILE_DRAG_TYPE) ?? '');
        this.dragEnd();
        if (!target || (!leaf && !file)) return;
        evt.preventDefault();
        let group = target.tabs;
        if (target.split) {
            group = new WorkspaceTabs(this.app);
            this.insertBeside(target.tabs, group, target.split.direction, target.split.before);
        }
        const index = target.split ? 0 : target.index;
        if (leaf) return this.moveLeaf(leaf, group, index);
        if (!file) return;
        const opened = this.addLeaf(group, index);
        void opened.openFile(file).catch((e: unknown) => console.error(e));
    }

    /**
     * Where a drop at `evt` over `tabs` lands: over the tab bar, between the tabs nearest the pointer; over the content,
     * a new group on the side whose edge (the outer quarter) the pointer is in, else the end of the group. Null when
     * nothing droppable is dragged.
     */
    private dropTarget(tabs: WorkspaceTabs, evt: DragEvent): DropTarget | null {
        if (!this.dragged && !evt.dataTransfer?.types.includes(FILE_DRAG_TYPE)) return null;
        const body = tabs.tabContainerEl.getBoundingClientRect();
        if (evt.clientY < body.top) {
            const headers = tabs.children.flatMap(c => (c instanceof WorkspaceLeaf ? [c.tabHeaderEl.getBoundingClientRect()] : []));
            const index = headers.filter(r => r.left + r.width / 2 < evt.clientX).length;
            const bar = tabs.tabHeaderContainerEl.getBoundingClientRect();
            const x = headers[index]?.left ?? headers.at(-1)?.right ?? bar.left;
            return { tabs, index, split: null, rect: { left: x - 1, top: bar.top, width: 2, height: bar.height } };
        }
        const fx = (evt.clientX - body.left) / body.width;
        const fy = (evt.clientY - body.top) / body.height;
        const sides = [
            { d: fx, direction: 'vertical', before: true },
            { d: 1 - fx, direction: 'vertical', before: false },
            { d: fy, direction: 'horizontal', before: true },
            { d: 1 - fy, direction: 'horizontal', before: false },
        ] as const;
        const side = sides.reduce((a, b) => (b.d < a.d ? b : a));
        if (side.d >= 0.25) return this.dragged?.parent === tabs ? null : { tabs, index: tabs.children.length, split: null, rect: body };
        const half = side.direction === 'vertical' ? { width: body.width / 2, height: body.height } : { width: body.width, height: body.height / 2 };
        const left = side.direction === 'vertical' && !side.before ? body.left + half.width : body.left;
        const top = side.direction === 'horizontal' && !side.before ? body.top + half.height : body.top;
        return { tabs, index: 0, split: { direction: side.direction, before: side.before }, rect: { left, top, ...half } };
    }

    /** Moves `leaf` to `group` at `index` (counted before the move), makes it active and folds what it left empty. */
    private moveLeaf(leaf: WorkspaceLeaf, group: WorkspaceTabs, index: number): void {
        const from = leaf.parent;
        const at = from === group && group.children.indexOf(leaf) < index ? index - 1 : index;
        from?.removeChild(leaf);
        group.insertChild(at, leaf);
        if (from && from !== group) this.prune(from);
        this.setActiveLeaf(leaf, { focus: true });
        this.trigger('layout-change');
    }

    /** Shows the menu of `leaf`'s tab: close, pin, split, and what its view and plugins add. */
    showTabMenu(leaf: WorkspaceLeaf, evt: MouseEvent): void {
        const menu = new Menu();
        const others = leaf.parent?.children.some(c => c !== leaf && c instanceof WorkspaceLeaf && !c.pinned) ?? false;
        const add = (title: string, icon: string, run: () => unknown) => menu.addItem(i => i.setTitle(title).setIcon(icon).onClick(run));
        add('Close', 'lucide-x', () => leaf.detach());
        if (others) add('Close others', 'lucide-copy-x', () => this.closeOthers(leaf));
        menu.addSeparator();
        add(leaf.pinned ? 'Unpin' : 'Pin', leaf.pinned ? 'lucide-pin-off' : 'lucide-pin', () => leaf.togglePinned());
        menu.addSeparator();
        add('Split right', 'lucide-separator-vertical', () => this.splitLeaf(leaf, 'vertical'));
        add('Split down', 'lucide-separator-horizontal', () => this.splitLeaf(leaf, 'horizontal'));
        leaf.view.onTabMenu(menu);
        const file = leaf.view instanceof FileView ? leaf.view.file : null;
        if (file) this.trigger('file-menu', menu, file, 'tab-header', leaf);
        menu.showAtMouseEvent(evt);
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

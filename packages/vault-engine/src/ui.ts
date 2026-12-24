// Obsidian's interface pieces that plugins build with: keymaps and scopes, notices, modals, suggesters and menus.

import type { App } from './app.ts';
import { Component } from './events.ts';
import { compileModifiers, isMac, isMatch, modifiersOf, vkeyOf, type KeymapInfo, type Modifier } from './hotkeys.ts';
import { setIcon } from './icons.ts';
import { prepareFuzzySearch, renderResults, type SearchResult } from './search.ts';

import type { Instruction } from 'obsidian';
export type { Instruction } from 'obsidian';

export type { KeymapInfo, Modifier } from './hotkeys.ts';

/** A key handler registered on a Scope. */
export interface KeymapEventHandler {
    scope: Scope;
    modifiers: string | null;
    key: string | null;
    func: (evt: KeyboardEvent, ctx: KeymapContext) => unknown;
}

/** What a key handler is told about the key press: its compiled modifiers, its key, and the key's US label. */
export interface KeymapContext extends KeymapInfo {
    vkey: string;
}

/** A layer of key handlers; a key press goes to the innermost scope first, then to its parents. */
export class Scope {
    keys: KeymapEventHandler[] = [];
    parent: Scope | undefined;

    constructor(parent?: Scope) {
        this.parent = parent;
    }

    /** Handles `key` with `modifiers` (null = any modifiers, null key = any key); returns the handler. */
    register(modifiers: Modifier[] | null, key: string | null, func: KeymapEventHandler['func']): KeymapEventHandler {
        const handler: KeymapEventHandler = { scope: this, modifiers: modifiers === null ? null : compileModifiers(modifiers), key, func };
        this.keys.push(handler);
        return handler;
    }

    /** Removes `handler`. */
    unregister(handler: KeymapEventHandler): void {
        this.keys.remove(handler);
    }

    /** Runs the matching handlers; false when one returned false (the event is handled). */
    handleKey(evt: KeyboardEvent, ctx: KeymapContext): boolean {
        for (const h of this.keys.toReversed()) {
            if (!isMatch(h, evt)) continue;
            if (h.func(evt, ctx) === false) return false;
        }
        return this.parent ? this.parent.handleKey(evt, ctx) : true;
    }
}

/** The app's stack of scopes, and Obsidian's static modifier helpers. */
export class Keymap {
    private readonly scopes: Scope[] = [];
    readonly root: Scope;

    constructor(root: Scope) {
        this.root = root;
    }

    getRootScope(): Scope {
        return this.root;
    }

    /** Makes `scope` the innermost. */
    pushScope(scope: Scope): void {
        this.scopes.remove(scope);
        this.scopes.push(scope);
    }

    /** Removes `scope`. */
    popScope(scope: Scope): void {
        this.scopes.remove(scope);
    }

    /** Sends a key press to the innermost scope; false when a handler handled it. */
    handleKey(evt: KeyboardEvent): boolean {
        const scope = this.scopes[this.scopes.length - 1] ?? this.root;
        return scope.handleKey(evt, { modifiers: modifiersOf(evt), key: evt.key, vkey: vkeyOf(evt) });
    }

    /** Whether no modal, menu or suggester holds the keyboard: only then do command hotkeys run. */
    isRootActive(): boolean {
        return this.scopes.length === 0;
    }

    /** Whether `info` describes the key press in `ctx` (compiled modifiers; key by US label or typed character). */
    static isMatch(info: KeymapInfo, ctx: KeymapContext): boolean {
        if (info.modifiers !== null && info.modifiers !== ctx.modifiers) return false;
        if (info.key === null) return true;
        const key = info.key.toLowerCase();
        return key === ctx.vkey.toLowerCase() || key === (ctx.key ?? '').toLowerCase();
    }

    /** Whether `modifier` is held during `evt`. */
    static isModifier(evt: MouseEvent | TouchEvent | KeyboardEvent, modifier: Modifier): boolean {
        if (!('ctrlKey' in evt)) return false;
        switch (modifier) {
            case 'Mod':
                return isMac ? evt.metaKey : evt.ctrlKey;
            case 'Ctrl':
                return evt.ctrlKey;
            case 'Meta':
                return evt.metaKey;
            case 'Shift':
                return evt.shiftKey;
            case 'Alt':
                return evt.altKey;
            default:
                return false;
        }
    }

    /** Where a click with modifiers opens a link: 'tab' with Mod, 'split' with Mod+Alt, 'window' with Mod+Alt+Shift. */
    static isModEvent(evt?: UserEvent | null): boolean | 'tab' | 'split' | 'window' {
        if (!evt || !('ctrlKey' in evt)) return false;
        const mod = Keymap.isModifier(evt, 'Mod');
        if (mod && evt.altKey && evt.shiftKey) return 'window';
        if (mod && evt.altKey) return 'split';
        if (mod || (evt instanceof MouseEvent && evt.button === 1)) return 'tab';
        return false;
    }
}

export type UserEvent = MouseEvent | KeyboardEvent | TouchEvent | PointerEvent;

/** A message in the corner that hides itself after `duration` ms (0 keeps it until clicked). */
export class Notice {
    noticeEl: HTMLElement;
    containerEl: HTMLElement;
    messageEl: HTMLElement;

    constructor(message: string | DocumentFragment, duration?: number) {
        const host = document.body.querySelector('.notice-container') ?? document.body.createDiv('notice-container');
        this.containerEl = host.createDiv('notice');
        this.noticeEl = this.containerEl;
        this.messageEl = this.containerEl.createDiv('notice-message');
        this.setMessage(message);
        const el = this.containerEl;
        el.addEventListener('click', () => el.detach());
        const ms = duration ?? 5000;
        if (ms > 0) window.setTimeout(() => el.detach(), ms);
    }

    /** Replaces the message. */
    setMessage(message: string | DocumentFragment): this {
        this.messageEl.setText(message);
        return this;
    }

    /** Hides the notice now. */
    hide(): void {
        this.containerEl.detach();
    }
}

/** A dialog over the workspace; Escape and the close button close it. */
export class Modal {
    app: App;
    scope: Scope;
    containerEl: HTMLElement;
    modalEl: HTMLElement;
    headerEl: HTMLElement;
    titleEl: HTMLElement;
    contentEl: HTMLElement;
    shouldRestoreSelection = true;
    closeCallback: (() => unknown) | undefined;
    private focusBefore: Element | null = null;

    constructor(app: App) {
        this.app = app;
        this.scope = new Scope(app.scope);
        this.containerEl = createDiv('modal-container mod-dim');
        this.containerEl.createDiv('modal-bg').addEventListener('click', () => this.close());
        this.modalEl = this.containerEl.createDiv({ cls: 'modal', attr: { role: 'dialog', 'aria-modal': 'true', tabindex: '-1' } });
        const close = this.modalEl.createDiv('modal-close-button');
        setIcon(close, 'lucide-x');
        close.addEventListener('click', () => this.close());
        this.headerEl = this.modalEl.createDiv('modal-header');
        this.titleEl = this.headerEl.createDiv('modal-title');
        this.contentEl = this.modalEl.createDiv('modal-content');
        this.scope.register([], 'Escape', () => {
            this.close();
            return false;
        });
        this.containerEl.addEventListener('keydown', e => this.keepFocusInside(e));
    }

    /** Shows the dialog, takes the keyboard (so typing no longer reaches the note behind it) and calls onOpen; does nothing when it is open. */
    open(): void {
        if (this.containerEl.isConnected) return;
        this.focusBefore = document.activeElement;
        document.body.appendChild(this.containerEl);
        this.app.keymap.pushScope(this.scope);
        void Promise.resolve(this.onOpen()).catch((e: unknown) => console.error(e));
        if (!this.modalEl.contains(document.activeElement)) this.modalEl.focus();
    }

    /** Tab and Shift+Tab cycle through the dialog's own controls. */
    private keepFocusInside(evt: KeyboardEvent): void {
        if (evt.key !== 'Tab') return;
        const focusable = [...this.modalEl.querySelectorAll<HTMLElement>('input, select, textarea, button, a[href], [tabindex]:not([tabindex="-1"])')].filter(
            el => !el.hasAttribute('disabled') && el.offsetParent !== null,
        );
        const first = focusable[0];
        const last = focusable.at(-1);
        if (!first || !last) return;
        const at = document.activeElement;
        if (evt.shiftKey && (at === first || at === this.modalEl)) {
            evt.preventDefault();
            last.focus();
        } else if (!evt.shiftKey && at === last) {
            evt.preventDefault();
            first.focus();
        }
    }

    /** Back navigation (Android's back button); closes the dialog. Returns whether it handled it. */
    onHistoryBack(): boolean {
        this.close();
        return true;
    }

    /** Hides the dialog, gives focus back to where it was (the editor, usually) and calls onClose. */
    close(): void {
        if (!this.containerEl.isConnected) return;
        this.app.keymap.popScope(this.scope);
        this.containerEl.detach();
        if (this.shouldRestoreSelection && this.focusBefore instanceof HTMLElement && this.focusBefore.isConnected) this.focusBefore.focus();
        this.focusBefore = null;
        void Promise.resolve(this.onClose()).catch((e: unknown) => console.error(e));
        this.closeCallback?.();
    }

    /** Override to fill the dialog. */
    onOpen(): Promise<void> | void {}

    /** Override to tear down. */
    onClose(): Promise<void> | void {
        this.contentEl.empty();
    }

    /** Sets the title. */
    setTitle(title: string | DocumentFragment): this {
        this.titleEl.setText(title);
        return this;
    }

    /** Replaces the content. */
    setContent(content: string | DocumentFragment): this {
        this.contentEl.setText(content);
        return this;
    }

    /** Whether the page behind the dialog is dimmed; it is at first. Undocumented; Excalidraw calls it. */
    setDimBackground(dim: boolean): this {
        this.containerEl.toggleClass('mod-dim', dim);
        return this;
    }

    /** Runs `callback` after the dialog closes. */
    setCloseCallback(callback: () => unknown): this {
        this.closeCallback = callback;
        return this;
    }
}

/** Keeps one item of a list selected and renders the list. */
class SuggestionList<T> {
    values: T[] = [];
    suggestions: HTMLElement[] = [];
    selectedItem = 0;
    readonly containerEl: HTMLElement;
    private readonly owner: { renderSuggestion(value: T, el: HTMLElement): void; selectSuggestion(value: T, evt: MouseEvent | KeyboardEvent): void };

    constructor(containerEl: HTMLElement, owner: SuggestionList<T>['owner']) {
        this.containerEl = containerEl;
        this.owner = owner;
    }

    /** Shows `values`, the one at `selected` chosen; -1 for none. */
    setSuggestions(values: T[], selected = 0): void {
        this.containerEl.empty();
        this.containerEl.scrollTop = 0;
        this.values = values;
        this.suggestions = values.map((v, i) => {
            const el = this.containerEl.createDiv('suggestion-item');
            this.owner.renderSuggestion(v, el);
            el.addEventListener('mousedown', e => {
                e.preventDefault();
                this.setSelectedItem(i);
                this.owner.selectSuggestion(v, e);
            });
            el.addEventListener('mousemove', () => this.setSelectedItem(i));
            return el;
        });
        this.selectedItem = -1;
        if (selected >= 0) this.setSelectedItem(selected);
    }

    /** Selects the suggestion at `index` (wrapping around); `scroll` brings it into view, as the arrow keys do. */
    setSelectedItem(index: number, scroll = false): void {
        const n = this.suggestions.length;
        if (n === 0) return;
        const i = ((index % n) + n) % n;
        this.suggestions[this.selectedItem]?.removeClass('is-selected');
        this.selectedItem = i;
        this.suggestions[i]?.addClass('is-selected');
        if (scroll) this.suggestions[i]?.scrollIntoView({ block: 'nearest' });
    }

    moveUp(): void {
        this.setSelectedItem(Math.max(this.selectedItem, 0) - 1, true);
    }

    moveDown(): void {
        this.setSelectedItem(this.selectedItem + 1, true);
    }

    useSelectedItem(evt: MouseEvent | KeyboardEvent): boolean {
        const v = this.values[this.selectedItem];
        if (v === undefined) return false;
        this.owner.selectSuggestion(v, evt);
        return true;
    }
}

/** A modal with a text field and a list of suggestions for what is typed. */
export abstract class SuggestModal<T> extends Modal {
    limit = 100;
    emptyStateText = 'No results found.';
    inputEl: HTMLInputElement;
    resultContainerEl: HTMLElement;
    instructionsEl: HTMLElement;
    chooser: SuggestionList<T>;

    constructor(app: App) {
        super(app);
        this.modalEl.addClass('prompt');
        this.headerEl.detach();
        const inputContainer = this.modalEl.createDiv('prompt-input-container');
        this.inputEl = inputContainer.createEl('input', { cls: 'prompt-input', attr: { enterkeyhint: 'done' } });
        this.resultContainerEl = this.modalEl.createDiv('prompt-results');
        this.instructionsEl = this.modalEl.createDiv('prompt-instructions');
        this.contentEl.detach();
        this.chooser = new SuggestionList<T>(this.resultContainerEl, this);
        this.inputEl.addEventListener('input', () => void this.updateSuggestions());
        this.scope.register([], 'ArrowUp', () => {
            this.chooser.moveUp();
            return false;
        });
        this.scope.register([], 'ArrowDown', () => {
            this.chooser.moveDown();
            return false;
        });
        this.scope.register([], 'Enter', e => {
            this.selectActiveSuggestion(e);
            return false;
        });
    }

    /** Chooses the highlighted suggestion, as Enter does. */
    selectActiveSuggestion(evt: MouseEvent | KeyboardEvent): void {
        this.chooser.useSelectedItem(evt);
    }

    override open(): void {
        super.open();
        this.inputEl.focus();
        void this.updateSuggestions();
    }

    /** Recomputes the list from the text field. */
    async updateSuggestions(): Promise<void> {
        const values = (await this.getSuggestions(this.inputEl.value)).slice(0, this.limit);
        this.chooser.setSuggestions(values);
        if (values.length === 0) {
            this.onNoSuggestion();
        }
    }

    /** Shows the empty state. */
    onNoSuggestion(): void {
        this.resultContainerEl.empty();
        this.resultContainerEl.createDiv({ cls: 'suggestion-empty', text: this.emptyStateText });
    }

    /** Sets the text field's placeholder. */
    setPlaceholder(placeholder: string): void {
        this.inputEl.setAttribute('placeholder', placeholder);
    }

    /** Shows key hints. */
    setInstructions(instructions: Instruction[]): void {
        this.instructionsEl.empty();
        for (const i of instructions) {
            const el = this.instructionsEl.createDiv('prompt-instruction');
            el.createSpan({ cls: 'prompt-instruction-command', text: i.command });
            el.createSpan({ text: i.purpose });
        }
    }

    /** Closes the modal and hands `value` to onChooseSuggestion. */
    selectSuggestion(value: T, evt: MouseEvent | KeyboardEvent): void {
        this.close();
        this.onChooseSuggestion(value, evt);
    }

    abstract getSuggestions(query: string): T[] | Promise<T[]>;
    abstract renderSuggestion(value: T, el: HTMLElement): void;
    abstract onChooseSuggestion(item: T, evt: MouseEvent | KeyboardEvent): void;
}

/** Obsidian's FuzzyMatch. */
export interface FuzzyMatch<T> {
    item: T;
    match: SearchResult;
}

/** A SuggestModal that matches the typed text fuzzily against each item's text. */
export abstract class FuzzySuggestModal<T> extends SuggestModal<FuzzyMatch<T>> {
    getSuggestions(query: string): FuzzyMatch<T>[] {
        const search = prepareFuzzySearch(query.trim());
        const out: FuzzyMatch<T>[] = [];
        // A plugin's getItems may return nothing when it has nothing to offer (after a Notice); that is an empty list.
        for (const item of (this.getItems() as T[] | undefined) ?? []) {
            const match = search(this.getItemText(item));
            if (match) out.push({ item, match });
        }
        if (query.trim()) out.sort((a, b) => b.match.score - a.match.score);
        return out;
    }

    renderSuggestion(item: FuzzyMatch<T>, el: HTMLElement): void {
        renderResults(el, this.getItemText(item.item), item.match);
    }

    onChooseSuggestion(item: FuzzyMatch<T>, evt: MouseEvent | KeyboardEvent): void {
        this.onChooseItem(item.item, evt);
    }

    abstract getItems(): T[];
    abstract getItemText(item: T): string;
    abstract onChooseItem(item: T, evt: MouseEvent | KeyboardEvent): void;
}

/** A floating list of suggestions under some element. */
export abstract class PopoverSuggest<T> {
    app: App;
    scope: Scope;
    suggestEl: HTMLElement;
    suggestions: SuggestionList<T>;
    isOpen = false;

    constructor(app: App, scope?: Scope) {
        this.app = app;
        this.scope = scope ?? new Scope();
        this.suggestEl = createDiv('suggestion-container');
        this.suggestions = new SuggestionList<T>(this.suggestEl.createDiv('suggestion'), this);
        // The list's own keys, which plugins look up in `scope.keys` to replace or remove.
        this.scope.register([], 'ArrowUp', e => {
            e.preventDefault();
            this.suggestions.moveUp();
            return false;
        });
        this.scope.register([], 'ArrowDown', e => {
            e.preventDefault();
            this.suggestions.moveDown();
            return false;
        });
        this.scope.register([], 'Enter', e => {
            // With nothing chosen the key is the field's.
            if (!this.suggestions.useSelectedItem(e)) return true;
            e.preventDefault();
            return false;
        });
        this.scope.register([], 'Escape', () => {
            this.close();
            return false;
        });
    }

    /** Shows the list. */
    open(): void {
        if (this.isOpen) return;
        this.isOpen = true;
        document.body.appendChild(this.suggestEl);
        this.app.keymap.pushScope(this.scope);
    }

    onHistoryBack(): boolean {
        this.close();
        return true;
    }

    /** Hides the list. */
    close(): void {
        if (!this.isOpen) return;
        this.isOpen = false;
        this.suggestEl.detach();
        this.app.keymap.popScope(this.scope);
    }

    abstract renderSuggestion(value: T, el: HTMLElement): void;
    abstract selectSuggestion(value: T, evt: MouseEvent | KeyboardEvent): void;
}

/** Suggestions for what is typed in a text field. */
export abstract class AbstractInputSuggest<T> extends PopoverSuggest<T> {
    limit = 100;
    textInputEl: HTMLInputElement | HTMLDivElement;
    /** Whether the first suggestion is chosen before one is pointed at. */
    protected preselect = true;
    private selectCallback: ((value: T, evt: MouseEvent | KeyboardEvent) => unknown) | undefined;

    constructor(app: App, textInputEl: HTMLInputElement | HTMLDivElement) {
        super(app);
        this.textInputEl = textInputEl;
        textInputEl.addEventListener('input', () => void this.onInputChanged());
        textInputEl.addEventListener('focus', () => void this.onInputChanged());
        textInputEl.addEventListener('blur', () => this.close());
    }

    /** Recomputes suggestions for the field's current text. */
    async onInputChanged(): Promise<void> {
        const values = (await this.getSuggestions(this.getValue())).slice(0, this.limit);
        if (values.length === 0) {
            this.close();
            return;
        }
        this.suggestions.setSuggestions(values, this.preselect ? 0 : -1);
        this.open();
        const r = this.textInputEl.getBoundingClientRect();
        this.suggestEl.setCssStyles({ position: 'fixed', left: `${r.left}px`, top: `${r.bottom}px`, minWidth: `${r.width}px` });
    }

    /** The field's text. */
    getValue(): string {
        return this.textInputEl instanceof HTMLInputElement ? this.textInputEl.value : (this.textInputEl.textContent ?? '');
    }

    /** Sets the field's text. */
    setValue(value: string): void {
        if (this.textInputEl instanceof HTMLInputElement) this.textInputEl.value = value;
        else this.textInputEl.textContent = value;
    }

    /** Runs `callback` when a suggestion is chosen. */
    onSelect(callback: (value: T, evt: MouseEvent | KeyboardEvent) => unknown): this {
        this.selectCallback = callback;
        return this;
    }

    selectSuggestion(value: T, evt: MouseEvent | KeyboardEvent): void {
        this.selectCallback?.(value, evt);
        this.close();
    }

    protected abstract getSuggestions(query: string): T[] | Promise<T[]>;
}

/** One entry of a Menu. */
export class MenuItem {
    dom: HTMLElement;
    titleEl: HTMLElement;
    iconEl: HTMLElement;
    callback: ((evt: MouseEvent | KeyboardEvent) => unknown) | undefined;
    disabled = false;
    checked: boolean | null = null;
    section = '';
    submenu: Menu | null = null;
    menu: Menu;

    constructor(menu: Menu) {
        this.menu = menu;
        this.dom = createDiv('menu-item');
        this.iconEl = this.dom.createDiv('menu-item-icon');
        this.titleEl = this.dom.createDiv('menu-item-title');
    }

    setTitle(title: string | DocumentFragment): this {
        this.titleEl.setText(title);
        return this;
    }

    setIcon(icon: string | null): this {
        if (icon) setIcon(this.iconEl, icon);
        else this.iconEl.empty();
        return this;
    }

    setChecked(checked: boolean | null): this {
        this.checked = checked;
        this.dom.toggleClass('mod-checked', checked === true);
        this.dom.querySelector('.menu-item-check')?.remove();
        if (checked) setIcon(this.dom.createDiv('menu-item-icon menu-item-check'), 'lucide-check');
        return this;
    }

    setDisabled(disabled: boolean): this {
        this.disabled = disabled;
        this.dom.toggleClass('is-disabled', disabled);
        return this;
    }

    setWarning(isWarning: boolean): this {
        this.dom.toggleClass('mod-warning', isWarning);
        return this;
    }

    setIsLabel(isLabel: boolean): this {
        this.dom.toggleClass('is-label', isLabel);
        return this;
    }

    setSection(section: string): this {
        this.section = section;
        this.dom.dataset['section'] = section;
        return this;
    }

    onClick(callback: (evt: MouseEvent | KeyboardEvent) => unknown): this {
        this.callback = callback;
        return this;
    }

    /** Gives this item a submenu, returned. */
    setSubmenu(): Menu {
        if (!this.submenu) {
            this.submenu = new Menu();
            this.dom.addClass('has-submenu');
            setIcon(this.dom.createDiv('menu-item-icon mod-submenu'), 'lucide-chevron-right');
        }
        return this.submenu;
    }
}

/** Menu items whose listeners are attached; a menu may be shown more than once. */
const wiredItems = new WeakSet<MenuItem>();

/** A context menu. Items of the same section stand together, sections in the order they were first used. */
export class Menu extends Component {
    dom: HTMLElement;
    items: (MenuItem | 'separator')[] = [];
    private hideCallbacks: (() => unknown)[] = [];
    /** The menu this is a submenu of. */
    private parentMenu: Menu | null = null;
    /** The item whose submenu is open. */
    private opened: MenuItem | null = null;
    private selected: MenuItem | null = null;

    constructor() {
        super();
        this.dom = createDiv('menu');
        // The focus stays where it is, but for a field a plugin put in the menu: an item acts on the editor the menu was opened in.
        this.dom.addEventListener('mousedown', evt => {
            if (!(evt.target instanceof Element && evt.target.closest('input, textarea, select, [contenteditable]'))) evt.preventDefault();
        });
    }

    /** Adds an item that `cb` sets up. */
    addItem(cb: (item: MenuItem) => unknown): this {
        const item = new MenuItem(this);
        cb(item);
        this.items.push(item);
        return this;
    }

    addSeparator(): this {
        this.items.push('separator');
        return this;
    }

    setNoIcon(): this {
        this.dom.addClass('mod-no-icon');
        return this;
    }

    setUseNativeMenu(_useNativeMenu: boolean): this {
        return this;
    }

    /** The items by section, separators only between items. */
    private groups(): (MenuItem | 'separator')[] {
        const sections = new Map<string, (MenuItem | 'separator')[]>();
        let section = '';
        for (const item of this.items) {
            if (item !== 'separator') section = item.section;
            const group = sections.get(section) ?? [];
            sections.set(section, group);
            group.push(item);
        }
        const all: (MenuItem | 'separator')[] = [];
        for (const group of sections.values()) all.push('separator', ...group);
        return all.filter(
            (item, i) =>
                item !== 'separator' || (all.slice(0, i).some(other => other !== 'separator') && all[i - 1] !== 'separator' && all.slice(i).some(other => other !== 'separator')),
        );
    }

    private render(): void {
        this.dom.empty();
        for (const item of this.groups()) {
            if (item === 'separator') {
                this.dom.createDiv('menu-separator');
                continue;
            }
            this.dom.appendChild(item.dom);
            if (wiredItems.has(item)) continue;
            wiredItems.add(item);
            item.dom.addEventListener('mouseenter', () => {
                this.select(item);
                this.openSubmenu(item);
            });
            item.dom.addEventListener('click', evt => this.use(item, evt));
        }
    }

    /** Hides the menu and those it was opened from. */
    private hideAll(): void {
        if (this.parentMenu) this.parentMenu.hideAll();
        else this.hide();
    }

    private use(item: MenuItem, evt: MouseEvent | KeyboardEvent): void {
        if (item.disabled) return;
        if (item.submenu) {
            this.openSubmenu(item);
            return;
        }
        this.hideAll();
        void Promise.resolve(item.callback?.(evt)).catch((err: unknown) => console.error(err));
    }

    private select(item: MenuItem | null): void {
        this.selected?.dom.removeClass('selected');
        this.selected = item;
        item?.dom.addClass('selected');
    }

    /** Shows `item`'s submenu beside it, in place of another item's. */
    private openSubmenu(item: MenuItem): void {
        if (this.opened === item) return;
        this.opened?.submenu?.hide();
        this.opened = item.submenu && !item.disabled ? item : null;
        const menu = this.opened?.submenu;
        if (!menu) return;
        menu.parentMenu = this;
        const { left, right, top } = item.dom.getBoundingClientRect();
        menu.showAtPosition({ x: right, y: top - 5 });
        // Without room on the right it goes to the left, never over its item.
        const { width } = menu.dom.getBoundingClientRect();
        if (right + width > window.innerWidth) menu.dom.setCssStyles({ left: `${Math.max(0, left - width)}px` });
    }

    /** The arrow keys, Enter and Escape, for the innermost open menu. Returns whether the key was for a menu. */
    private onKey(evt: KeyboardEvent): boolean {
        if (this.opened?.submenu?.onKey(evt)) return true;
        const items = this.groups().filter((item): item is MenuItem => item !== 'separator' && !item.disabled);
        const at = this.selected ? items.indexOf(this.selected) : -1;
        const step = (to: number) => this.select(items[(to + items.length) % items.length] ?? null);
        if (evt.key === 'ArrowDown') step(at + 1);
        else if (evt.key === 'ArrowUp') step(at < 0 ? -1 : at - 1);
        else if (evt.key === 'ArrowRight' && this.selected?.submenu) {
            this.openSubmenu(this.selected);
            this.selected.submenu.onKey(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
        } else if (evt.key === 'Escape' || (evt.key === 'ArrowLeft' && this.parentMenu)) this.hide();
        else if (evt.key === 'Enter' && this.selected) this.use(this.selected, evt);
        // What is typed does not go to the editor behind the menu.
        else return evt.key.length === 1 && !evt.ctrlKey && !evt.metaKey;
        return true;
    }

    private holds(target: EventTarget | null): boolean {
        return target instanceof Node && (this.dom.contains(target) || this.opened?.submenu?.holds(target) === true);
    }

    /** Shows the menu at the mouse position of `evt`. */
    showAtMouseEvent(evt: MouseEvent): this {
        return this.showAtPosition({ x: evt.clientX, y: evt.clientY });
    }

    /** Shows the menu at a point, moved as far as it takes to be inside the window. */
    showAtPosition(position: { x: number; y: number; width?: number; overlap?: boolean; left?: boolean }, _doc?: Document): this {
        this.render();
        document.body.appendChild(this.dom);
        const { width, height } = this.dom.getBoundingClientRect();
        const left = Math.max(0, Math.min(position.x, window.innerWidth - width));
        const top = Math.max(0, position.y + height > window.innerHeight ? (this.parentMenu ? window.innerHeight : position.y) - height : position.y);
        this.dom.setCssStyles({ position: 'fixed', left: `${left}px`, top: `${top}px` });
        this.load();
        if (this.parentMenu) return this;
        const away = (e: MouseEvent): void => {
            if (!this.holds(e.target)) this.hide();
        };
        const keys = (e: KeyboardEvent): void => {
            if (!this.onKey(e)) return;
            e.preventDefault();
            e.stopImmediatePropagation();
        };
        window.setTimeout(() => document.addEventListener('mousedown', away), 0);
        window.addEventListener('keydown', keys, true);
        this.register(() => {
            document.removeEventListener('mousedown', away);
            window.removeEventListener('keydown', keys, true);
        });
        return this;
    }

    /** Hides the menu, and its open submenu. */
    hide(): this {
        this.opened?.submenu?.hide();
        this.opened = null;
        this.select(null);
        if (this.parentMenu?.opened?.submenu === this) this.parentMenu.opened = null;
        this.dom.detach();
        this.unload();
        for (const cb of this.hideCallbacks) cb();
        return this;
    }

    /** The element the menu is attached to, for focus return; the engine attaches menus to the body. */
    setParentElement(_parent: HTMLElement): this {
        return this;
    }

    onHistoryBack(): boolean {
        this.hide();
        return true;
    }

    close(): void {
        this.hide();
    }

    onHide(callback: () => unknown): void {
        this.hideCallbacks.push(callback);
    }

    /** A menu for `evt`, to fill and show. */
    static forEvent(evt: PointerEvent | MouseEvent): Menu {
        const m = new Menu();
        const show = m.showAtMouseEvent.bind(m);
        m.showAtMouseEvent = () => show(evt);
        return m;
    }
}

/** A hover preview container. */
export class HoverPopover extends Component {
    hoverEl: HTMLElement;
    state = 0;
    parent: unknown;
    targetEl: HTMLElement | null;

    constructor(parent: unknown, targetEl: HTMLElement | null, _waitTime?: number, _staticPos?: { x: number; y: number } | null) {
        super();
        this.parent = parent;
        this.targetEl = targetEl;
        this.hoverEl = createDiv('popover hover-popover');
    }
}

/** A modal with a button row, for confirmations. */
export class ConfirmationModal extends Modal {
    buttonContainerEl: HTMLElement;

    constructor(app: App) {
        super(app);
        this.buttonContainerEl = this.modalEl.createDiv('modal-button-container');
    }

    /** Adds a button that runs `callback`; returns the modal. */
    addButton(cls: string, text: string, callback: (evt: MouseEvent) => unknown): this {
        this.buttonContainerEl.createEl('button', { cls, text }).addEventListener('click', evt => {
            callback(evt);
        });
        return this;
    }

    addClass(cls: string): this {
        this.modalEl.addClass(cls);
        return this;
    }

    /** Adds a checkbox with `label` before the buttons; `callback` gets its state on change. */
    addCheckbox(label: string, callback: (checked: boolean) => unknown): this {
        const row = this.contentEl.createEl('label', { cls: 'mod-checkbox' });
        const box = row.createEl('input', { type: 'checkbox' });
        row.appendText(` ${label}`);
        box.addEventListener('change', () => callback(box.checked));
        return this;
    }

    addCancelButton(): this {
        return this.addButton('', 'Cancel', () => this.close());
    }
}

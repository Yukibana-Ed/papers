// The properties at the top of a note (Help: Properties), in live preview and the reading view: a row for each, its name
// and value typed in where they stand. The note's YAML is the truth: every change is written to it at once, through the
// note's editor, so undo, saving and plugins see one text. Names of members and classes are what plugins look for.

import { redo, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import type { App } from './app.ts';
import { editorInfoField, type MarkdownFileInfo, mirrored } from './editor-state.ts';
import { frontMatterOf, propertiesOf, sameValue, withoutProperties, withProperty, withRenamedProperty } from './front-matter.ts';
import { setIcon, setTooltip } from './icons.ts';
import { convertValue, type FieldFocus, focusText, type PropertyField, type PropertyWidget, suggestIn } from './property-fields.ts';
import { hasFixedType } from './property-types.ts';
import { Keymap, Menu } from './ui.ts';
import { changeBetween } from './util.ts';

/** A property as a row shows it. */
export interface PropertyEntry {
    key: string;
    /** The type of the field that shows the value. */
    type: string;
    value: unknown;
}

/** The types a property can be given, in the menu's order. */
const TYPES = ['text', 'multitext', 'number', 'checkbox', 'date', 'datetime'];

/** The property editor that has the keyboard, or null. */
const focusedProperties = (): Element | null => document.activeElement?.closest('.metadata-container') ?? null;

/** Whether what is typed goes to a property, not to a note's text. */
export const isInProperties = (): boolean => focusedProperties() !== null;

/** A property on the page: its icon, name and value. */
class PropertyRow {
    readonly containerEl = createDiv({ cls: 'metadata-property', attr: { tabindex: '-1' } });
    readonly keyEl = this.containerEl.createDiv('metadata-property-key');
    readonly iconEl = this.keyEl.createSpan('metadata-property-icon');
    readonly keyInputEl = this.keyEl.createEl('input', {
        cls: 'metadata-property-key-input',
        type: 'text',
        attr: { autocapitalize: 'none', spellcheck: 'false', 'aria-label': 'Property name' },
    });
    readonly valueEl = this.containerEl.createDiv('metadata-property-value');
    readonly warningEl = this.containerEl.createDiv('metadata-property-warning');
    entry: PropertyEntry;
    private readonly editor: MetadataEditor;
    private field: PropertyField | null = null;
    /** Stops the drawn field from reporting. */
    private retire: () => void = () => {};

    /** Requires: `entry` is a property of the note `editor` is for, or has the name '' and is yet to be one. */
    constructor(editor: MetadataEditor, entry: PropertyEntry) {
        this.editor = editor;
        this.entry = entry;
        const { app } = editor;
        this.iconEl.addEventListener('click', evt => this.showMenu(evt));
        this.keyEl.addEventListener('contextmenu', evt => {
            evt.preventDefault();
            this.showMenu(evt);
        });
        this.keyInputEl.addEventListener('blur', () => editor.rename(this, this.keyInputEl.value.trim()));
        this.keyInputEl.addEventListener('keydown', evt => {
            if (evt.defaultPrevented || evt.isComposing || !(evt.key === 'Enter' || (evt.key === 'Tab' && !evt.shiftKey))) return;
            evt.preventDefault();
            this.focusValue();
        });
        this.valueEl.addEventListener('click', evt => {
            if (evt.target === this.valueEl) this.focusValue();
        });
        suggestIn(app, this.keyInputEl, {
            linksIn: null,
            find: () => editor.freeNames(),
            choose: name => {
                this.keyInputEl.value = name;
                this.focusValue();
            },
        });
        this.renderProperty(entry, true);
    }

    get isFocused(): boolean {
        return this.containerEl.contains(document.activeElement);
    }

    /** Shows `entry`; with `force`, also when it is what the row shows. */
    renderProperty(entry: PropertyEntry, force = false): void {
        const { app } = this.editor;
        const { inferred, expected } = app.metadataTypeManager.getTypeInfo(entry);
        const fits = expected.validate(entry.value);
        const widget = this.keeps(entry.value) ?? (fits ? expected : inferred);
        const same = !force && this.field?.type === widget.type && sameValue(entry.value, this.entry.value);
        // A name being typed stays, unless the note names the property otherwise now.
        if (entry.key !== this.entry.key || document.activeElement !== this.keyInputEl) this.keyInputEl.value = entry.key;
        this.entry = { key: entry.key, value: entry.value, type: widget.type };
        this.containerEl.setAttribute('data-property-key', entry.key);
        this.containerEl.setAttribute('data-property-type', widget.type);
        this.warningEl.empty();
        if (!fits) {
            setIcon(this.warningEl, 'lucide-alert-triangle');
            setTooltip(this.warningEl, `Type mismatch · expects ${expected.name()}`);
        }
        if (same) return;
        setIcon(this.iconEl, widget.icon);
        setTooltip(this.iconEl, widget.name());
        this.draw(widget);
    }

    /** The widget that shows the value now, if the value is being typed in it: the field does not change under the cursor. */
    private keeps(value: unknown): PropertyWidget | null {
        const manager = this.editor.app.metadataTypeManager;
        if (!this.field || !this.valueEl.contains(document.activeElement) || manager.getAssignedWidget(this.entry.key)) return null;
        const widget = manager.getWidget(this.field.type);
        return widget.validate(value) ? widget : null;
    }

    private draw(widget: PropertyWidget): void {
        const { editor, valueEl } = this;
        const focused = valueEl.contains(document.activeElement);
        let live = true;
        this.retire();
        this.retire = () => {
            live = false;
        };
        valueEl.empty();
        const name = () => this.entry.key;
        this.field = widget.render(valueEl, this.entry.value, {
            app: editor.app,
            get key() {
                return name();
            },
            sourcePath: editor.owner.file?.path ?? '',
            onChange: (next, typing = false) => {
                if (!live) return;
                this.entry.value = next;
                editor.setValue(this, typing);
            },
            blur: () => {
                if (live) editor.focusAfter(this);
            },
        });
        if (focused) this.field.focus('end');
    }

    /** Takes the row off the page. */
    detach(): void {
        this.retire();
        this.containerEl.detach();
    }

    focusProperty(): void {
        this.containerEl.focus();
    }

    focusKey(at: FieldFocus = 'end'): void {
        focusText(this.keyInputEl, at);
    }

    focusValue(at: FieldFocus = 'end'): void {
        // Leaving the name names the property, or goes to the one that has the name.
        if (document.activeElement === this.keyInputEl) {
            this.keyInputEl.blur();
            if (!this.containerEl.isConnected || isInProperties()) return;
        }
        this.field?.focus(at);
    }

    private showMenu(evt: MouseEvent): void {
        const { editor, entry } = this;
        const { app } = editor;
        const menu = new Menu();
        if (entry.key && !hasFixedType(entry.key))
            menu.addItem(item => {
                const types = item.setTitle('Property type').setIcon(app.metadataTypeManager.getWidget(entry.type).icon).setSubmenu();
                for (const type of TYPES) {
                    const widget = app.metadataTypeManager.getWidget(type);
                    types.addItem(choice =>
                        choice
                            .setTitle(widget.name())
                            .setIcon(widget.icon)
                            .setChecked(type === app.metadataTypeManager.getTypeInfo(entry).expected.type)
                            .onClick(() => editor.setType(this, type)),
                    );
                }
            });
        menu.addItem(item =>
            item
                .setSection('danger')
                .setTitle('Remove')
                .setIcon('lucide-trash-2')
                .setWarning(true)
                .onClick(() => editor.remove([this])),
        );
        menu.showAtMouseEvent(evt);
    }
}

/** The properties of the note an editor holds. */
export class MetadataEditor {
    readonly app: App;
    readonly containerEl = createDiv('metadata-container');
    readonly contentEl: HTMLElement;
    readonly propertyListEl: HTMLElement;
    readonly addPropertyButtonEl: HTMLElement;
    /** The rows of the note's properties, in their order. */
    rendered: PropertyRow[] = [];
    private readonly cm: EditorView;
    /** The row of a property that has no name yet. */
    private pending: PropertyRow | null = null;
    /** The rows selected together, and the one the selection started from. */
    private selected: PropertyRow[] = [];
    private anchor: PropertyRow | null = null;
    private readonly unsubscribe: () => void;

    /** Requires: `cm` says which app it is in (editor-state.ts). */
    constructor(app: App, cm: EditorView) {
        this.app = app;
        this.cm = cm;
        this.containerEl.createDiv('metadata-properties-heading').createDiv({ cls: 'metadata-properties-title', text: 'Properties' });
        this.contentEl = this.containerEl.createDiv('metadata-content');
        this.propertyListEl = this.contentEl.createDiv('metadata-properties');
        this.addPropertyButtonEl = this.contentEl.createDiv({ cls: 'metadata-add-button', attr: { role: 'button', tabindex: '0' } });
        setIcon(this.addPropertyButtonEl.createSpan('metadata-add-button-icon'), 'lucide-plus');
        this.addPropertyButtonEl.createSpan({ text: 'Add property' });
        this.addPropertyButtonEl.addEventListener('click', () => this.addProperty());
        this.containerEl.addEventListener('keydown', evt => this.onKey(evt));
        this.containerEl.addEventListener('focusin', evt => {
            if (!this.selected.some(row => row.containerEl === evt.target)) this.select([]);
        });
        this.containerEl.addEventListener('focusout', () => queueMicrotask(() => this.settle()));
        const { metadataTypeManager } = app;
        const ref = metadataTypeManager.on('changed', () => this.update());
        this.unsubscribe = () => metadataTypeManager.offref(ref);
        this.update();
    }

    /** The view or other thing the editor belongs to, with its file. */
    get owner(): MarkdownFileInfo {
        return this.cm.state.field(editorInfoField);
    }

    /** The note's properties. */
    get properties(): PropertyEntry[] {
        return this.rendered.map(({ entry }) => entry);
    }

    /** Whether there is anything to show: a property, or one being added. */
    get isEmpty(): boolean {
        return !this.rendered.length && !this.pending;
    }

    destroy(): void {
        this.unsubscribe();
        for (const row of this.rendered) row.detach();
        this.containerEl.detach();
    }

    /**
     * Shows what the note says now, and leaves the keyboard where it is, or next to it if its property is gone. A note whose
     * front matter is not a list of properties shows none.
     */
    update(): void {
        const properties = propertiesOf(frontMatterOf(this.cm.state.doc)) ?? [];
        const before = this.rendered;
        const { activeElement } = document;
        const focused = this.rows.findIndex(row => row.isFocused);
        const inside = this.containerEl.contains(activeElement);
        const keys = new Set(properties.map(({ key }) => key));
        /** The row at `i` if its property has another name now, as after undoing a new name. */
        const renamed = (i: number) => {
            const row = before.length === properties.length ? before[i] : undefined;
            return row && !keys.has(row.entry.key) ? row : undefined;
        };
        const rows = properties.map(({ key }, i) => before.find(r => r.entry.key === key) ?? renamed(i));
        this.rendered = properties.map(({ key, value }, i) => {
            const entry = { key, value, type: '' };
            const row = rows[i];
            if (!row) return new PropertyRow(this, entry);
            row.renderProperty(entry);
            return row;
        });
        for (const row of before) if (!this.rendered.includes(row)) row.detach();
        this.arrange();
        // With no property left there is nothing to have the keyboard here, the button included.
        if (inside && this.isEmpty) queueMicrotask(() => this.focusText());
        if (focused < 0 || document.activeElement !== document.body) return;
        if (activeElement instanceof HTMLElement && activeElement.isConnected) activeElement.focus();
        else this.recoverFocus(focused);
    }

    /** Shows the note that is in the editor now, which is another than before. */
    reset(): void {
        for (const row of this.rows) row.detach();
        this.rendered = [];
        this.pending = null;
        this.select([]);
        this.update();
    }

    /** Draws the values that name notes again: which of those there are has changed. */
    refreshLinks(): void {
        for (const row of this.rendered) if (!row.isFocused && JSON.stringify(row.entry.value)?.includes('[[')) row.renderProperty(row.entry, true);
    }

    /** Puts the rows on the page in their order. */
    private arrange(): void {
        const rows = this.rows;
        rows.forEach(({ containerEl }, i) => {
            const there = this.propertyListEl.children[i];
            if (there !== containerEl) this.propertyListEl.insertBefore(containerEl, there ?? null);
        });
        this.containerEl.setAttribute('data-property-count', String(this.rendered.length));
        this.containerEl.toggle(!this.isEmpty);
        this.cm.requestMeasure();
    }

    /** The rows shown, with the one being added. */
    private get rows(): PropertyRow[] {
        return this.pending ? [...this.rendered, this.pending] : this.rendered;
    }

    /** Brings fields that waited for the keyboard to leave them in line with their values. */
    private settle(): void {
        for (const row of this.rendered) if (!row.isFocused) row.renderProperty(row.entry);
    }

    /** Writes `next` in place of the note's front matter. */
    private write(next: (frontMatter: string) => string, userEvent: string): void {
        const { state } = this.cm;
        const before = frontMatterOf(state.doc);
        const after = next(before);
        if (before === after) return;
        // A front matter comes and goes with the line break after it.
        const changes =
            before && after ? (changeBetween(before, after) ?? []) : { from: 0, to: before ? Math.min(before.length + 1, state.doc.length) : 0, insert: after && `${after}\n` };
        const set = state.changes(changes);
        // A cursor at the start of the note stays with the text there.
        this.cm.dispatch({ changes: set, selection: state.selection.map(set, 1), userEvent, annotations: mirrored.of(true) });
    }

    /** Writes `row`'s value to the note. */
    setValue(row: PropertyRow, typing: boolean): void {
        const { key, value } = row.entry;
        if (key) this.write(text => withProperty(text, key, value), typing ? 'input.type' : 'input.property');
    }

    /** Gives the property of `row` the name `name`. One without a name goes; a name another property has is not taken. */
    rename(row: PropertyRow, name: string): void {
        const { key } = row.entry;
        if (name === key || !this.rows.includes(row)) {
            if (row === this.pending && !name) this.dropPending();
            return;
        }
        const other = this.rendered.find(r => r !== row && r.entry.key.toLowerCase() === name.toLowerCase());
        if (!name || other) {
            if (row === this.pending) this.dropPending();
            else row.keyInputEl.value = key;
            other?.focusValue();
            return;
        }
        row.entry.key = name;
        if (row === this.pending) {
            this.pending = null;
            this.rendered = [...this.rendered, row];
            row.renderProperty({ key: name, value: null, type: '' });
            this.write(text => withProperty(text, name, null), 'input.property');
        } else {
            row.renderProperty(row.entry);
            this.write(text => withRenamedProperty(text, key, name), 'input.property');
        }
    }

    private dropPending(): void {
        this.pending?.detach();
        this.pending = null;
        this.arrange();
        this.recoverFocus(this.rendered.length);
    }

    /** Gives the keyboard to the property at `at`, the last one or the text, if what had it is gone and nothing else takes it. */
    private recoverFocus(at: number): void {
        queueMicrotask(() => {
            if (document.activeElement !== document.body) return;
            const row = this.rows[Math.min(at, this.rows.length - 1)];
            if (row) row.focusProperty();
            else this.focusText();
        });
    }

    /** Sets the type of `row`'s property for the vault, and makes its value one of that type where nothing is lost. */
    setType(row: PropertyRow, type: string): void {
        const { key, value } = row.entry;
        const converted = convertValue(value, type);
        row.entry.value = converted;
        if (!sameValue(value, converted)) this.write(text => withProperty(text, key, converted), 'input.property');
        this.app.metadataTypeManager.setType(key, type).catch((e: unknown) => console.error(e));
        row.renderProperty(row.entry, true);
    }

    /** Takes the properties of `rows` out of the note, and gives the keyboard to the next one. */
    remove(rows: readonly PropertyRow[]): void {
        const all = this.rows;
        const at = Math.min(...rows.map(row => all.indexOf(row)));
        if (this.pending && rows.includes(this.pending)) this.dropPending();
        const keys = rows.map(row => row.entry.key);
        this.select([]);
        this.write(text => withoutProperties(text, keys), 'input.property');
        const next = this.rows[Math.min(at, this.rows.length - 1)];
        if (next) next.focusProperty();
        else this.focusText();
    }

    /** The property names other notes have and this one does not. */
    freeNames(): { text: string; value: string }[] {
        const used = new Set(this.rendered.map(({ entry }) => entry.key.toLowerCase()));
        const known = Object.values(this.app.metadataTypeManager.getAllProperties()).map(({ name }) => name);
        const names = new Map(['tags', 'aliases', 'cssclasses', ...known].map(name => [name.toLowerCase(), name]));
        return [...names].filter(([key]) => !used.has(key)).map(([, name]) => ({ text: name, value: name }));
    }

    /** Shows a row for a new property, the cursor in its name. */
    addProperty(): void {
        this.pending ??= new PropertyRow(this, { key: '', type: 'text', value: null });
        this.arrange();
        this.pending.focusKey();
    }

    /**
     * Adds `values` to the note's properties, as a template does: a property the note has keeps its value, unless it has
     * none; lists are joined.
     */
    insertProperties(values: Record<string, unknown>): void {
        this.write(
            text =>
                Object.entries(values).reduce((now, [key, value]) => {
                    const own = propertiesOf(now)?.find(p => p.key === key)?.value ?? null;
                    if (Array.isArray(own)) {
                        const added = (Array.isArray(value) ? value : [value]).filter(v => v !== null && !own.some(o => sameValue(o, v)));
                        return added.length ? withProperty(now, key, [...own, ...added]) : now;
                    }
                    return own === null || own === '' ? withProperty(now, key, value) : now;
                }, text),
            'input.property',
        );
    }

    /** Puts the cursor in the value of property `key`. */
    focusValue(key: string, at?: FieldFocus): void {
        this.rendered.find(row => row.entry.key === key)?.focusValue(at);
    }

    /** Puts the cursor in the name of property `key`. */
    focusKey(key: string): void {
        this.rendered.find(row => row.entry.key === key)?.focusKey();
    }

    /** Focuses the last property, coming from the text below. Returns whether there is one. */
    focusLast(): boolean {
        const row = this.rows.at(-1);
        row?.focusProperty();
        return row !== undefined;
    }

    /** Goes on after `row`'s value: to the next property, or the button for a new one. */
    focusAfter(row: PropertyRow): void {
        const next = this.rendered[this.rendered.indexOf(row) + 1];
        if (next) next.focusProperty();
        else this.addPropertyButtonEl.focus();
    }

    /** Puts the cursor at the start of the note's text. */
    private focusText(): void {
        const { cm } = this;
        const end = frontMatterOf(cm.state.doc).length;
        cm.focus();
        cm.dispatch({ selection: { anchor: Math.min(end && end + 1, cm.state.doc.length) }, scrollIntoView: true, userEvent: 'select' });
    }

    private select(rows: PropertyRow[]): void {
        for (const row of this.selected) row.containerEl.removeClass('is-selected');
        this.selected = rows;
        for (const row of rows) row.containerEl.addClass('is-selected');
        if (!rows.length) this.anchor = null;
    }

    /** Selects from where the selection started to `to`, which gets the keyboard. */
    private selectTo(from: PropertyRow, to: PropertyRow): void {
        const { rendered } = this;
        this.anchor ??= from;
        const [a, b] = [rendered.indexOf(this.anchor), rendered.indexOf(to)].toSorted((x, y) => x - y);
        this.select(rendered.slice(a, (b ?? 0) + 1));
        to.focusProperty();
    }

    /** Undoes or redoes a change of the note, without scrolling to where its cursor is. */
    private runHistory(command: typeof undo): void {
        const { cm } = this;
        command({ state: cm.state, dispatch: tr => cm.update([tr, tr.state.update({ effects: EditorView.scrollIntoView(0, { y: 'nearest' }) })]) });
    }

    private onKey(evt: KeyboardEvent): void {
        if (evt.defaultPrevented || evt.isComposing) return;
        if (this.handleKey(evt)) {
            evt.preventDefault();
            evt.stopPropagation();
        }
    }

    /** Handles a key the field it was pressed in had no use for (Help: Properties, Hotkeys). Returns whether it did. */
    private handleKey(evt: KeyboardEvent): boolean {
        const { rows } = this;
        const row = rows.find(r => r.containerEl.contains(evt.target instanceof Node ? evt.target : null));
        const mod = Keymap.isModifier(evt, 'Mod');
        const key = evt.key.toLowerCase();
        if (mod && (key === 'z' || key === 'y')) {
            this.runHistory(key === 'y' || evt.shiftKey ? redo : undo);
            return true;
        }
        if (evt.altKey && key === 'arrowdown') {
            this.focusText();
            return true;
        }
        if (!row) return this.handleButtonKey(key, evt.shiftKey);
        const at = rows.indexOf(row);
        if (evt.target !== row.containerEl) {
            if (key === 'escape') row.focusProperty();
            else if (!mod && !evt.shiftKey && !evt.altKey && (key === 'arrowup' || key === 'arrowdown') && isOneLine(evt.target)) {
                const next = rows[at + (key === 'arrowup' ? -1 : 1)];
                if (!next) {
                    if (key === 'arrowdown') this.addPropertyButtonEl.focus();
                } else if (row.keyEl.contains(evt.target)) next.focusKey();
                else next.focusValue();
            } else return false;
            return true;
        }
        const back = key === 'arrowup' || (key === 'tab' && evt.shiftKey);
        if (mod && key === 'a') {
            this.anchor = this.rendered[0] ?? null;
            this.select(this.rendered);
        } else if (mod && (key === 'backspace' || key === 'delete')) this.remove(this.selected.length ? this.selected : [row]);
        else if (mod || evt.altKey) return false;
        else if (back || key === 'arrowdown' || key === 'tab') {
            const next = rows[at + (back ? -1 : 1)];
            if (evt.shiftKey && key !== 'tab') {
                if (next && next !== this.pending) this.selectTo(row, next);
                return true;
            }
            this.select([]);
            if (next) next.focusProperty();
            else if (!back) this.addPropertyButtonEl.focus();
        } else if (key === 'arrowleft') row.focusKey();
        else if (key === 'arrowright' || key === 'enter') row.focusValue();
        else if (key === 'escape') this.select([]);
        else return false;
        return true;
    }

    private handleButtonKey(key: string, shift: boolean): boolean {
        const textShown = this.cm.contentDOM.isShown();
        if (key === 'enter' || key === ' ') this.addProperty();
        else if (key === 'arrowup' || (key === 'tab' && shift)) this.focusLast();
        else if (textShown && (key === 'arrowdown' || key === 'escape' || key === 'tab')) this.focusText();
        else return false;
        return true;
    }
}

/** Whether the up and down keys have nothing to do in `target`: a line of text, or a checkbox. */
function isOneLine(target: EventTarget | null): target is HTMLElement {
    if (target instanceof HTMLInputElement) return target.type === 'text' || target.type === 'checkbox';
    if (!(target instanceof HTMLElement)) return false;
    return target.clientHeight < 2 * parseFloat(getComputedStyle(target).lineHeight || '20');
}

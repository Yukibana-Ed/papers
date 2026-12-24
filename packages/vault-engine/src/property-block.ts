// Where a note's properties stand in the editor: in live preview they are drawn in place of the front matter (the setting
// "Properties in document" can hide them, or show the YAML). The cursor stays out of a front matter that is not shown, and
// what is typed can't change it. A front matter being typed, or one that is not a list of properties, shows as text.

import { EditorState, type Extension, type Range, StateEffect, StateField, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import { editorInfoField, editorLivePreviewField, mirrored, revealedField } from './editor-state.ts';
import { frontMatterOf, propertiesOf } from './front-matter.ts';
import { MetadataEditor } from './metadata-editor.ts';

/** Shows the properties of a note that has none, for the first to be typed. */
const showEmpty = StateEffect.define<boolean>();

interface FrontMatterState {
    readonly text: string;
    /** Whether `text` holds properties, or there is none. */
    readonly valid: boolean;
    /** Whether it shows as text because it is being typed. */
    readonly typed: boolean;
    /** Whether properties show although there are none. */
    readonly empty: boolean;
}

/** The front matter, and whether it shows as text while live preview draws properties. */
export const frontMatterField = StateField.define<FrontMatterState>({
    create: state => read(frontMatterOf(state.doc)),
    update(value, tr) {
        const text = tr.docChanged ? frontMatterOf(tr.newDoc) : value.text;
        const next = text === value.text ? value : { ...value, ...read(text) };
        const wasDrawn = value.text !== '' && isDrawn(tr.startState);
        const typing = value.typed || tr.isUserEvent('input') || tr.isUserEvent('delete');
        const typed = text !== '' && !wasDrawn && typing && !tr.annotation(mirrored) && tr.state.field(revealedField).focused && tr.newSelection.main.from <= text.length;
        // Once a note has properties they show for themselves.
        let empty = value.empty && text === '';
        for (const e of tr.effects) if (e.is(showEmpty)) empty = e.value;
        return next === value && typed === value.typed && empty === value.empty ? value : { ...next, typed, empty };
    },
});

function read(text: string): FrontMatterState {
    return { text, valid: text === '' || propertiesOf(text) !== null, typed: false, empty: false };
}

/** Whether live preview shows something else in place of the front matter `state` has, or would for one it had. */
function isDrawn(state: EditorState): boolean {
    const { valid, typed } = state.field(frontMatterField);
    const { app } = state.field(editorInfoField);
    return valid && !typed && state.field(editorLivePreviewField) && app?.vault.getConfig('propertiesInDocument') !== 'source';
}

/** Forgets the properties of the note that was in `view`, and shows those of the one that is. */
export function resetProperties(view: EditorView): void {
    editors.get(view)?.properties.reset();
    if (view.state.field(frontMatterField).empty) view.dispatch({ effects: showEmpty.of(false) });
}

/** Where the text after a front matter that does not show starts; 0 when there is none. */
function bodyStart(state: EditorState): number {
    const { text } = state.field(frontMatterField);
    return text && isDrawn(state) ? Math.min(text.length + 1, state.doc.length) : 0;
}

const editors = new WeakMap<EditorView, { readonly properties: MetadataEditor; readonly el: HTMLElement }>();

function editorOf(view: EditorView): { readonly properties: MetadataEditor; readonly el: HTMLElement } {
    const known = editors.get(view);
    if (known) return known;
    const properties = new MetadataEditor(view.state.field(editorInfoField).app, view);
    const el = createDiv('cm-embed-block cm-properties');
    el.append(properties.containerEl);
    const made = { properties, el };
    editors.set(view, made);
    return made;
}

/** The editor of the properties of the note in `view`. */
export const metadataEditorOf = (view: EditorView): MetadataEditor => editorOf(view).properties;

/** The element that holds the properties in `view`; a reading view may have taken them. */
export const propertiesIn = (view: EditorView): HTMLElement => editorOf(view).el;

class PropertiesWidget extends WidgetType {
    override eq(other: WidgetType): boolean {
        return other instanceof PropertiesWidget;
    }

    toDOM(view: EditorView): HTMLElement {
        return propertiesIn(view);
    }

    override ignoreEvent(): boolean {
        return true;
    }
}

const widget = new PropertiesWidget();

/** What live preview draws for the front matter; nothing while it shows as text. */
export function drawnFrontMatter(state: EditorState): Range<Decoration>[] {
    if (!isDrawn(state)) return [];
    const { text, empty } = state.field(frontMatterField);
    const hidden = state.field(editorInfoField).app.vault.getConfig('propertiesInDocument') === 'hidden';
    if (text) return [Decoration.replace({ block: true, ...(hidden ? {} : { widget }) }).range(0, text.length)];
    return empty && !hidden ? [Decoration.widget({ widget, block: true, side: -1 }).range(0)] : [];
}

/** Whether `tr` may change what `drawnFrontMatter` gives. */
export const changesFrontMatter = (tr: Transaction): boolean => tr.startState.field(frontMatterField) !== tr.state.field(frontMatterField);

/**
 * Adds a property to the note in `view`: shows a field for its name where the note shows properties, else puts the cursor
 * on a new line of the front matter.
 */
export function addProperty(view: EditorView): void {
    const { state } = view;
    const { text } = state.field(frontMatterField);
    if (isDrawn(state) && state.field(editorInfoField).app.vault.getConfig('propertiesInDocument') !== 'hidden') {
        const properties = metadataEditorOf(view);
        // The top of a long note is on the page only once it is scrolled to.
        view.dispatch({ effects: [...(text ? [] : [showEmpty.of(true)]), EditorView.scrollIntoView(0)] });
        if (properties.containerEl.isConnected) properties.addProperty();
        else view.requestMeasure({ read: () => null, write: () => properties.addProperty() });
        return;
    }
    const at = text ? text.lastIndexOf('\n') : 4;
    view.dispatch({
        changes: text ? { from: at, insert: '\n' } : { from: 0, insert: '---\n\n---\n' },
        selection: { anchor: text ? at + 1 : at },
        scrollIntoView: true,
        userEvent: 'input',
    });
    view.focus();
}

/** Gives the keyboard to the last property, when a line up from the cursor, at `next`, is past the start of the text. Returns whether it is. */
export function enterProperties(view: EditorView, next: number): boolean {
    const start = bodyStart(view.state);
    if (!start || (next >= start && next !== view.state.selection.main.head)) return false;
    if (view.state.field(editorInfoField).app.vault.getConfig('propertiesInDocument') !== 'hidden') metadataEditorOf(view).focusLast();
    return true;
}

/** Puts text typed right after a front matter that ends the note on a line of its own. */
const apart = EditorState.transactionFilter.of(tr => {
    const { text } = tr.startState.field(frontMatterField);
    const joins = tr.docChanged && tr.isUserEvent('input') && !tr.annotation(mirrored) && text !== '' && isDrawn(tr.startState) && tr.startState.doc.length === text.length;
    return joins ? [tr, { changes: { from: text.length, insert: '\n' }, sequential: true }] : tr;
});

/** Keeps what is typed, deleted or moved from changing a front matter that does not show. */
const protect = EditorState.changeFilter.of(tr => {
    const start = bodyStart(tr.startState);
    if (!start || tr.annotation(mirrored)) return true;
    if (tr.isUserEvent('move')) return tr.changes.touchesRange(0, start - 1) === false;
    return tr.isUserEvent('input') || tr.isUserEvent('delete') ? [0, start] : true;
});

/** `---` typed at the very beginning of a note adds a property (Help: Properties). */
const typedFence = EditorView.inputHandler.of((view, from, to, text) => {
    const { state } = view;
    if (text !== '-' || from !== 2 || to !== 2 || state.doc.line(1).text !== '--' || state.field(frontMatterField).text || !isDrawn(state)) return false;
    if (state.field(editorInfoField).app.vault.getConfig('propertiesInDocument') === 'hidden') return false;
    view.dispatch({ changes: { from: 0, to: 2 }, userEvent: 'delete' });
    addProperty(view);
    return true;
});

/** Keeps the properties of a view in line with its text, and the cursor behind a front matter that does not show. */
const follow = ViewPlugin.fromClass(
    class {
        private readonly view: EditorView;
        private pending = false;

        constructor(view: EditorView) {
            this.view = view;
        }

        update({ startState, state, view, transactions }: ViewUpdate): void {
            if (!transactions.length || !state.field(editorInfoField).app) return;
            if (startState.field(frontMatterField).text !== state.field(frontMatterField).text) editors.get(view)?.properties.update();
            if (this.pending || state.selection.main.from >= bodyStart(state)) return;
            this.pending = true;
            queueMicrotask(() => {
                this.pending = false;
                this.confine();
            });
        }

        private confine(): void {
            const { view } = this;
            const start = bodyStart(view.state);
            const { main } = view.state.selection;
            if (main.from >= start || !view.hasFocus) return;
            view.dispatch({ selection: { anchor: Math.max(main.anchor, start), head: Math.max(main.head, start) } });
        }

        destroy(): void {
            editors.get(this.view)?.properties.destroy();
            editors.delete(this.view);
        }
    },
);

/** The properties of a note in its editor. Live preview draws what `drawnFrontMatter` gives. */
export const propertyBlock: Extension = [frontMatterField, apart, protect, typedFence, follow];

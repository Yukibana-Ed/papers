// What an editor's state says beyond its text: the file it is of, its view, and what live preview shows as Markdown.
// Plugins read the exported fields.

import { Annotation, type Extension, StateEffect, StateField, type TransactionSpec } from '@codemirror/state';
import { type EditorView, ViewPlugin } from '@codemirror/view';
import type { App } from './app.ts';
import type { Editor } from './editor.ts';
import type { TFile } from './vault.ts';

/** What `editorInfoField` holds: the file and editor of an editor state. */
export interface MarkdownFileInfo {
    app: App;
    file: TFile | null;
    editor?: Editor;
    hoverPopover?: unknown;
}

/** On transactions that carry what is typed in a field live preview draws, a table's cell or a property, to the note, or back. */
export const mirrored = Annotation.define<boolean>();

const setInfo = StateEffect.define<MarkdownFileInfo>();
const setView = StateEffect.define<EditorView>();
const setLivePreview = StateEffect.define<boolean>();

/** The file and editor an editor state belongs to. */
export const editorInfoField = StateField.define<MarkdownFileInfo>({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Set by createEditorView before any extension reads it.
    create: () => ({ app: null as unknown as App, file: null }),
    update: (value, tr) => {
        for (const e of tr.effects) if (e.is(setInfo)) return e.value;
        return value;
    },
});

/** The same field, by its older name. */
export const editorViewField = editorInfoField;

/** The EditorView an editor state is shown in. */
export const editorEditorField = StateField.define<EditorView>({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Set by createEditorView before any extension reads it.
    create: () => null as unknown as EditorView,
    update: (value, tr) => {
        for (const e of tr.effects) if (e.is(setView)) return e.value;
        return value;
    },
});

/** Whether the editor is in live preview; false in source mode. */
export const editorLivePreviewField = StateField.define<boolean>({
    create: () => true,
    update: (value, tr) => {
        for (const e of tr.effects) if (e.is(setLivePreview)) return e.value;
        return value;
    },
});

/** What says which file `view`'s state is of. */
export function editorInfo(info: MarkdownFileInfo, view?: EditorView): TransactionSpec {
    return { effects: view ? [setInfo.of(info), setView.of(view)] : setInfo.of(info) };
}

/** What switches an editor to live preview, or to source mode. */
export function livePreview(on: boolean): TransactionSpec {
    return { effects: setLivePreview.of(on) };
}

const setFocused = StateEffect.define<boolean>();
const setHeld = StateEffect.define<boolean>();

/** The parts of the text whose Markdown live preview shows. */
export interface Revealed {
    readonly focused: boolean;
    readonly held: boolean;
    readonly ranges: readonly { readonly from: number; readonly to: number }[];
}

/**
 * The parts of the text whose Markdown live preview shows: the selection, while the editor has the focus. It stays as it was
 * while a mouse button is down, so the text does not move under a drag.
 */
export const revealedField = StateField.define<Revealed>({
    create: () => ({ focused: false, held: false, ranges: [] }),
    update: (value, tr) => {
        let { focused, held } = value;
        for (const e of tr.effects) {
            if (e.is(setFocused)) focused = e.value;
            else if (e.is(setHeld)) held = e.value;
        }
        if (focused === value.focused && held === value.held && !tr.docChanged && !tr.selection) return value;
        let ranges: Revealed['ranges'] = [];
        if (held) ranges = value.ranges.map(r => ({ from: tr.changes.mapPos(r.from, -1), to: tr.changes.mapPos(r.to, 1) }));
        else if (focused) ranges = tr.state.selection.ranges.map(({ from, to }) => ({ from, to }));
        return { focused, held, ranges };
    },
});

/** Whether live preview shows the Markdown of [from, to]: the selection touches it. */
export function isRevealed({ ranges }: Revealed, from: number, to: number): boolean {
    return ranges.some(r => r.from <= to && r.to >= from);
}

/** Live preview's state plugin: whether a mouse button is down in the editor. It also tells the state about that and the focus. */
export const livePreviewState = ViewPlugin.fromClass(
    class {
        mousedown = false;
        private readonly view: EditorView;
        private readonly release = () => {
            document.removeEventListener('mouseup', this.release);
            document.removeEventListener('dragend', this.release);
            this.mousedown = false;
            this.view.dispatch({ effects: setHeld.of(false) });
        };

        constructor(view: EditorView) {
            this.view = view;
        }

        hold(): void {
            if (this.mousedown) return;
            this.mousedown = true;
            document.addEventListener('mouseup', this.release);
            document.addEventListener('dragend', this.release);
            this.view.dispatch({ effects: setHeld.of(true) });
        }

        /** Reads the focus once the event is over; the window losing it leaves the editor the page's active element. */
        readFocus(): void {
            queueMicrotask(() => {
                const { view } = this;
                const focused = view.root.activeElement === view.contentDOM;
                if (view.dom.isConnected && focused !== view.state.field(revealedField).focused) view.dispatch({ effects: setFocused.of(focused) });
            });
        }

        destroy(): void {
            document.removeEventListener('mouseup', this.release);
            document.removeEventListener('dragend', this.release);
        }
    },
    {
        eventObservers: {
            mousedown(evt) {
                if (evt.button === 0) this.hold();
            },
            focus() {
                this.readFocus();
            },
            blur() {
                this.readFocus();
            },
        },
    },
);

/** The fields and plugin above, for a new editor that starts in live preview or, without `live`, in source mode. */
export function editorState(live: boolean): Extension {
    return [editorInfoField, editorEditorField, editorLivePreviewField.init(() => live), revealedField, livePreviewState];
}

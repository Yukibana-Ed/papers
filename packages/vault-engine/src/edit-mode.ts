// The editing half of a Markdown view, as plugins reach it: `view.editMode`, and `view.currentMode` while editing.

import type { EditorView } from '@codemirror/view';
import type { ClipboardManager } from './clipboard.ts';
import { openText } from './editor.ts';
import { editorLivePreviewField } from './editor-state.ts';
import { applyFoldInfo, getFoldInfo, type FoldInfo } from './folding.ts';
import { openCell, type TableCell } from './table-editor.ts';

/** A Markdown view's editor, beside `previewMode`, its reading view. Undocumented but for what `MarkdownSubView` says. */
export class MarkdownEditMode {
    readonly type = 'source';
    readonly containerEl: HTMLElement;
    readonly editorEl: HTMLElement;
    readonly cm: EditorView;
    readonly clipboardManager: ClipboardManager;

    constructor(containerEl: HTMLElement, cm: EditorView, clipboardManager: ClipboardManager) {
        this.containerEl = containerEl;
        this.editorEl = cm.dom;
        this.cm = cm;
        this.clipboardManager = clipboardManager;
    }

    /** Whether this shows plain Markdown, rather than live preview. Plugins that edit tables (Advanced Tables) leave them to the app when it does not. */
    get sourceMode(): boolean {
        return !this.cm.state.field(editorLivePreviewField);
    }

    /** The table cell being edited, or null. */
    get tableCell(): TableCell | null {
        return openCell(this.cm);
    }

    show(): void {
        this.containerEl.show();
    }

    hide(): void {
        this.containerEl.hide();
    }

    /** The text. */
    get(): string {
        return this.cm.state.doc.toString();
    }

    /** Replaces the text; `clear` also puts the cursor at the start and forgets what could be undone. */
    set(data: string, clear: boolean): void {
        if (clear) openText(this.cm, data, 0);
        else this.cm.dispatch({ changes: { from: 0, to: this.cm.state.doc.length, insert: data } });
    }

    /** The line at the top of the editor, from 0. */
    getScroll(): number {
        const { cm } = this;
        return cm.state.doc.lineAt(cm.lineBlockAtHeight(cm.scrollDOM.scrollTop).from).number - 1;
    }

    /** Scrolls line `scroll` to the top. */
    applyScroll(scroll: number): void {
        const { doc } = this.cm.state;
        const line = doc.line(Math.min(Math.max(Math.floor(scroll), 0), doc.lines - 1) + 1);
        this.cm.scrollDOM.scrollTop = this.cm.lineBlockAt(line.from).top;
    }

    getFoldInfo(): FoldInfo {
        return getFoldInfo(this.cm);
    }

    applyFoldInfo(info: FoldInfo): void {
        applyFoldInfo(this.cm, info);
    }
}

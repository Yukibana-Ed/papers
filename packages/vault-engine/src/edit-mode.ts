// The editing half of a Markdown view, as plugins reach it: `view.editMode`, and `view.currentMode` while editing.

import type { EditorView } from '@codemirror/view';
import type { ClipboardManager } from './clipboard.ts';
import { applyFoldInfo, getFoldInfo, type FoldInfo } from './folding.ts';

/**
 * A Markdown view's editor, beside `previewMode`, its reading view. Undocumented but for what `MarkdownSubView` says.
 * There is no `sourceMode` here: plugins that edit tables (Advanced Tables) take `sourceMode: false` to mean that the
 * app itself edits them in live preview, which shows their Markdown instead.
 */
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

    /** Replaces the text; `clear` also puts the cursor at the start. */
    set(data: string, clear: boolean): void {
        this.cm.dispatch({ changes: { from: 0, to: this.cm.state.doc.length, insert: data }, ...(clear ? { selection: { anchor: 0 } } : {}) });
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

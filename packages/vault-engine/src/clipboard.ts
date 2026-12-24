// What a Markdown editor does with what is pasted into it or dropped on it: plugins hear of it first, and files become
// attachments embedded where they land.

import { EditorView } from '@codemirror/view';
import moment from 'moment';
import type { App } from './app.ts';
import type { Editor } from './editor.ts';
import type { MarkdownFileInfo } from './editor-state.ts';

/** Handles an editor's paste, drag and drop events. Undocumented; plugins wrap its methods on the prototype. */
export class ClipboardManager {
    readonly app: App;
    readonly info: MarkdownFileInfo;

    constructor(app: App, info: MarkdownFileInfo) {
        this.app = app;
        this.info = info;
    }

    /** The path of the note being edited. */
    getPath(): string {
        return this.info.file?.path ?? '';
    }

    /** Whether the paste is dealt with; the editor pastes the text otherwise. */
    handlePaste(evt: ClipboardEvent): boolean {
        const { editor } = this.info;
        if (!editor) return false;
        this.app.workspace.trigger('editor-paste', evt, editor, this.info);
        if (evt.defaultPrevented) return true;
        // Programs that copy a picture of a text, as spreadsheets do, copy the text too.
        const files = evt.clipboardData?.types.includes('text/plain') ? [] : [...(evt.clipboardData?.files ?? [])];
        return this.attach(evt, files, editor, file =>
            file.type.startsWith('image/') ? `Pasted image ${moment().format('YYYYMMDDHHmmss')}.${extensionOf(file.name)}` : file.name,
        );
    }

    handleDragOver(evt: DragEvent): void {
        if (evt.dataTransfer?.types.includes('Files')) evt.dataTransfer.dropEffect = 'copy';
    }

    /** Whether the drop is dealt with; the editor inserts dropped text otherwise. */
    handleDrop(evt: DragEvent): boolean {
        const { editor } = this.info;
        if (!editor) return false;
        this.app.workspace.trigger('editor-drop', evt, editor, this.info);
        if (evt.defaultPrevented) return true;
        const files = [...(evt.dataTransfer?.files ?? [])];
        if (files.length) editor.setCursor(editor.offsetToPos(editor.cm.posAtCoords({ x: evt.clientX, y: evt.clientY }, false)));
        return this.attach(evt, files, editor, file => file.name);
    }

    private attach(evt: Event, files: File[], editor: Editor, nameOf: (file: File) => string): boolean {
        if (!files.length) return false;
        evt.preventDefault();
        void this.insertFiles(files, editor, nameOf).catch((e: unknown) => console.error(e));
        return true;
    }

    /** Saves `files` where the vault's settings put attachments, and links them at the cursor, a line each. */
    private async insertFiles(files: File[], editor: Editor, nameOf: (file: File) => string): Promise<void> {
        const { fileManager, vault } = this.app;
        const links: string[] = [];
        for (const file of files) {
            const path = await fileManager.getAvailablePathForAttachment(nameOf(file), this.getPath());
            const folder = path.slice(0, Math.max(0, path.lastIndexOf('/')));
            if (folder && !vault.getAbstractFileByPath(folder)) await vault.createFolder(folder);
            links.push(fileManager.generateMarkdownLink(await vault.createBinary(path, await file.arrayBuffer()), this.getPath()));
        }
        editor.replaceSelection(links.join('\n'));
    }
}

const extensionOf = (name: string): string => name.slice(name.lastIndexOf('.') + 1);

/** Sends an editor's paste, drag and drop events to `manager`, looked up for each. */
export const clipboardEvents = (manager: () => ClipboardManager) =>
    EditorView.domEventHandlers({
        paste: evt => manager().handlePaste(evt),
        dragover: evt => {
            manager().handleDragOver(evt);
            return false;
        },
        drop: evt => manager().handleDrop(evt),
    });

// Embeds (`app.embedRegistry`): what fills `![[file]]` by the file's extension, and the Markdown embed plugins create to
// get an editor of their own. Plugins (Kanban, TaskNotes and others) create a Markdown embed, call `showEditor()`, and
// take the class two prototypes above `editMode` as the embeddable editor to subclass: constructed with
// `(app, containerEl, owner)`, it has `cm`, `editor`, `set`, `buildLocalExtensions` and `onUpdate`.

import { Compartment, type Extension } from '@codemirror/state';
import type { EditorView, ViewUpdate } from '@codemirror/view';
import type { App } from './app.ts';
import { createEditorView, Editor, type MarkdownFileInfo } from './editor.ts';
import { Component } from './events.ts';
import { MarkdownRenderer } from './render.ts';
import type { TFile } from './vault.ts';

/** Where an embed goes and for which link. */
export interface EmbedContext {
    app: App;
    containerEl: HTMLElement;
    state?: Record<string, unknown>;
    linktext?: string;
    sourcePath?: string;
    depth?: number;
}

/** What an embed creator returns: a component that shows the file once `loadFile` is called. */
export interface EmbedComponent extends Component {
    loadFile?(): unknown;
}

/** Makes the embed for `file` (null for a new, empty one) at `subpath`. */
export type EmbedCreator = (context: EmbedContext, file: TFile | null, subpath?: string) => EmbedComponent;

/**
 * A Markdown editor that lives inside some other view: a component around a CodeMirror 6 view in `containerEl`. Subclasses
 * add extensions with `buildLocalExtensions` and hear about changes in `onUpdate`. Requires: `owner.app` is the app.
 */
export class EmbeddableMarkdownEditor extends Component {
    readonly app: App;
    readonly containerEl: HTMLElement;
    readonly owner: MarkdownFileInfo;
    readonly editorEl: HTMLElement;
    readonly cm: EditorView;
    readonly editor: Editor;
    private setting = false;
    private readonly localExtensions = new Compartment();

    constructor(app: App, containerEl: HTMLElement, owner: MarkdownFileInfo) {
        super();
        this.app = app;
        this.containerEl = containerEl;
        this.owner = owner;
        this.editorEl = containerEl.createDiv('markdown-source-view cm-s-obsidian mod-cm6 is-live-preview');
        this.cm = createEditorView(
            this.editorEl,
            '',
            () => ({ app, file: owner.file, editor: this.editor }),
            app.workspace.editorExtensionCompartment,
            app.workspace.editorExtensions(),
            update => {
                this.onUpdate(update, update.docChanged && !this.setting);
            },
            [this.localExtensions.of([])],
        );
        app.workspace.editorViews.add(this.cm);
        this.editor = new Editor(this.cm);
    }

    /** Adds the editor's own extensions, once subclasses have set what they need in their constructors. */
    override onload(): void {
        this.cm.dispatch({ effects: this.localExtensions.reconfigure(this.buildLocalExtensions()) });
    }

    /** The editor's own extensions, added after the app's when the editor loads; subclasses extend the list from `super`. */
    buildLocalExtensions(): Extension[] {
        return [];
    }

    /** Called on every editor update; `changed` is true when the user (not `set`) changed the text. */
    onUpdate(_update: ViewUpdate, _changed: boolean): void {}

    /** The text. */
    get(): string {
        return this.cm.state.doc.toString();
    }

    /** Replaces the text without reporting a change; `clear` also forgets the selection. */
    set(text: string, clear = false): void {
        this.setting = true;
        try {
            this.cm.dispatch({ changes: { from: 0, to: this.cm.state.doc.length, insert: text }, ...(clear ? { selection: { anchor: 0 } } : {}) });
        } finally {
            this.setting = false;
        }
    }

    clear(): void {
        this.set('', true);
    }

    focus(): void {
        this.cm.focus();
    }

    /** Hook for editors that pad their bottom; nothing to do here. */
    updateBottomPadding(_height?: number): void {}

    /** Removes the editor; safe to call more than once. */
    destroy(): void {
        if (!this.app.workspace.editorViews.has(this.cm)) return;
        this.app.workspace.editorViews.delete(this.cm);
        this.cm.destroy();
        this.editorEl.detach();
    }

    override onunload(): void {
        this.destroy();
    }
}

/** The editing mode of a Markdown embed. */
export class MarkdownEmbedEditMode extends EmbeddableMarkdownEditor {}

/** A Markdown file shown inside something else: reading view by default, an editor after `showEditor()`. */
export class MarkdownEmbed extends Component {
    readonly app: App;
    readonly containerEl: HTMLElement;
    readonly file: TFile | null;
    readonly subpath: string;
    editable = false;
    editMode: MarkdownEmbedEditMode | null = null;
    private text = '';
    private readonly previewEl: HTMLElement;

    constructor(context: EmbedContext, file: TFile | null, subpath = '') {
        super();
        this.app = context.app;
        this.containerEl = context.containerEl;
        this.file = file;
        this.subpath = subpath;
        this.previewEl = this.containerEl.createDiv('markdown-preview-view markdown-rendered');
    }

    get editor(): Editor | undefined {
        return this.editMode?.editor;
    }

    /** Reads the file and shows it. */
    async loadFile(): Promise<void> {
        if (this.file) this.set(await this.app.vault.cachedRead(this.file));
    }

    /** Shows `text`, in the editor when one is open. */
    set(text: string, clear = false): void {
        this.text = text;
        if (this.editMode) this.editMode.set(text, clear);
        else this.showPreview();
    }

    /** Opens the editor in place of the reading view, when the embed is editable; keeps an open editor. */
    showEditor(): void {
        if (!this.editable || this.editMode) return;
        this.previewEl.hide();
        this.editMode = this.addChild(new MarkdownEmbedEditMode(this.app, this.containerEl, { app: this.app, file: this.file }));
        this.editMode.set(this.text, true);
    }

    /** Closes the editor and renders the text. */
    showPreview(): void {
        if (this.editMode) {
            this.text = this.editMode.get();
            this.removeChild(this.editMode);
            this.editMode = null;
        }
        this.previewEl.show();
        this.previewEl.empty();
        void MarkdownRenderer.render(this.app, this.text, this.previewEl, this.file?.path ?? '', this);
    }
}

/** `app.embedRegistry`: embed creators by file extension. Markdown is registered from the start. */
export class EmbedRegistry {
    embedByExtension: Record<string, EmbedCreator> = {
        md: (context, file, subpath) => new MarkdownEmbed(context, file, subpath),
    };

    /** Registers `creator` for `extension`. Requires: no creator is registered for it. */
    registerExtension(extension: string, creator: EmbedCreator): void {
        if (extension in this.embedByExtension) throw new Error(`Attempting to register an existing embed extension: ${extension}`);
        this.embedByExtension[extension] = creator;
    }

    registerExtensions(extensions: string[], creator: EmbedCreator): void {
        for (const e of extensions) this.registerExtension(e, creator);
    }

    unregisterExtension(extension: string): void {
        delete this.embedByExtension[extension];
    }

    unregisterExtensions(extensions: string[]): void {
        for (const e of extensions) this.unregisterExtension(e);
    }

    isExtensionRegistered(extension: string): boolean {
        return extension in this.embedByExtension;
    }

    /** The creator for `file`'s extension, if any. */
    getEmbedCreator(file: TFile): EmbedCreator | null {
        return this.embedByExtension[file.extension] ?? null;
    }
}

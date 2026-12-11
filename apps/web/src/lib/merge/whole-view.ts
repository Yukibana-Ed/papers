import { languageOf, monaco } from '#lib/editor/monaco.ts';

/** A read-only editor that shows one text of a file the merge takes whole (added, deleted or renamed), coloured as the
 *  file's language. Import it only in the browser. */
export class WholeView {
    readonly #editor: ReturnType<typeof monaco.editor.create>;
    #model: ReturnType<typeof monaco.editor.createModel> | null = null;

    constructor(host: HTMLElement) {
        this.#editor = monaco.editor.create(host, {
            theme: 'yk',
            readOnly: true,
            domReadOnly: true,
            fontFamily: "'JetBrains Mono', ui-monospace, monospace",
            fontLigatures: false,
            fontSize: 13,
            lineHeight: 20,
            wordWrap: 'on',
            wrappingIndent: 'same',
            minimap: { enabled: false },
            lineNumbersMinChars: 3,
            folding: false,
            renderLineHighlight: 'none',
            overviewRulerLanes: 0,
            hideCursorInOverviewRuler: true,
            overviewRulerBorder: false,
            scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8, useShadows: false },
            padding: { top: 8, bottom: 8 },
            automaticLayout: true,
            unicodeHighlight: { ambiguousCharacters: false },
            contextmenu: false,
            useShadowDOM: false,
            guides: { indentation: false },
            stickyScroll: { enabled: false },
            occurrencesHighlight: 'off',
            selectionHighlight: false,
        });
    }

    /** Shows `text` as the file at `path` reads it. */
    show(path: string, text: string): void {
        const old = this.#model;
        this.#model = monaco.editor.createModel(text, languageOf(path));
        this.#editor.setModel(this.#model);
        old?.dispose();
    }

    dispose(): void {
        this.#editor.dispose();
        this.#model?.dispose();
    }
}

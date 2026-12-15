/** Monaco, as the editor uses it: the core API and the contributions a writing editor with a language server needs,
 *  without the bundled languages (LaTeX and BibTeX are ours) or the diff editor. Import it only in the browser. */
import * as monaco from 'monaco-editor/editor/editor.api';
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching';
import 'monaco-editor/editor/contrib/clipboard/browser/clipboard';
import 'monaco-editor/editor/contrib/codeAction/browser/codeActionContributions';
import 'monaco-editor/editor/contrib/comment/browser/comment';
import 'monaco-editor/editor/contrib/contextmenu/browser/contextmenu';
import 'monaco-editor/editor/contrib/cursorUndo/browser/cursorUndo';
import 'monaco-editor/editor/contrib/find/browser/findController';
import 'monaco-editor/editor/contrib/folding/browser/folding';
import 'monaco-editor/editor/contrib/format/browser/formatActions';
import 'monaco-editor/editor/contrib/gotoError/browser/gotoError';
import 'monaco-editor/editor/contrib/gotoSymbol/browser/goToCommands';
import 'monaco-editor/editor/contrib/gotoSymbol/browser/link/goToDefinitionAtPosition';
import 'monaco-editor/editor/contrib/hover/browser/hoverContribution';
import 'monaco-editor/editor/contrib/linesOperations/browser/linesOperations';
import 'monaco-editor/editor/contrib/links/browser/links';
import 'monaco-editor/editor/contrib/multicursor/browser/multicursor';
import 'monaco-editor/editor/contrib/rename/browser/rename';
import 'monaco-editor/editor/contrib/smartSelect/browser/smartSelect';
import 'monaco-editor/editor/contrib/snippet/browser/snippetController2';
import 'monaco-editor/editor/contrib/suggest/browser/suggestController';
import 'monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter';
import 'monaco-editor/editor/contrib/wordOperations/browser/wordOperations';
import 'monaco-editor/editor/standalone/browser/referenceSearch/standaloneReferenceSearch';
// Vite builds `?worker` imports into a worker constructor; the import plugin cannot see that default export.
// oxlint-disable-next-line import/default
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import EDITOR from '@yukibana/design/editor.json' with { type: 'json' };
import { isMarkdownPath } from '@yukibana/papers-frame-protocol';
import { bibLanguage, latexLanguage, typstLanguage } from './languages.ts';
import { markdownFolds } from './markdown.ts';
import { conf as markdownConf, language as markdownLanguage } from 'monaco-editor/languages/definitions/markdown/markdown';

globalThis.MonacoEnvironment = { getWorker: () => new EditorWorker() };

monaco.languages.register({ id: 'latex', extensions: ['.tex', '.sty', '.cls'] });
monaco.languages.setMonarchTokensProvider('latex', latexLanguage);
monaco.languages.setLanguageConfiguration('latex', {
    comments: { lineComment: '%' },
    brackets: [
        ['{', '}'],
        ['[', ']'],
    ],
    autoClosingPairs: [
        { open: '{', close: '}' },
        { open: '[', close: ']' },
        { open: '$', close: '$' },
    ],
});
monaco.languages.register({ id: 'bibtex', extensions: ['.bib'] });
monaco.languages.setMonarchTokensProvider('bibtex', bibLanguage);
monaco.languages.register({ id: 'typst', extensions: ['.typ'] });
monaco.languages.setMonarchTokensProvider('typst', typstLanguage);
monaco.languages.setLanguageConfiguration('typst', {
    comments: { lineComment: '//', blockComment: ['/*', '*/'] },
    brackets: [
        ['{', '}'],
        ['[', ']'],
        ['(', ')'],
    ],
    autoClosingPairs: [
        { open: '{', close: '}' },
        { open: '[', close: ']' },
        { open: '(', close: ')' },
        { open: '"', close: '"' },
        { open: '$', close: '$' },
    ],
});

monaco.languages.register({ id: 'markdown', extensions: ['.md', '.markdown'] });
monaco.languages.setMonarchTokensProvider('markdown', markdownLanguage);
monaco.languages.setLanguageConfiguration('markdown', markdownConf);
monaco.languages.registerFoldingRangeProvider('markdown', {
    provideFoldingRanges: model =>
        markdownFolds(model.getValue()).map(f => {
            const kind = f.kind === 'region' ? monaco.languages.FoldingRangeKind.Region : f.kind === 'comment' ? monaco.languages.FoldingRangeKind.Comment : undefined;
            return kind === undefined ? { start: f.start, end: f.end } : { start: f.start, end: f.end, kind };
        }),
});

export { monaco };

/** Binds `keybinding` (a `KeyMod | KeyCode` number) to `run` in `editor` alone, while `when` (a context expression)
 *  holds there, and returns what unbinds it. Use it rather than `addCommand`, whose keybindings are every editor's (Enter
 *  bound in the source editor would run in the merge window's result too) and are never removed. */
export function bindKey(editor: monaco.editor.IStandaloneCodeEditor, id: string, keybinding: number, run: () => void, when?: string): monaco.IDisposable {
    return editor.addAction({ id, label: id, keybindings: [keybinding], ...(when === undefined ? {} : { keybindingContext: when }), run: () => run() });
}

/** The folder the project's files live in, as URIs: under a folder rather than at `/`, because language servers take
 *  their workspace root from it (tinymist's web build cannot use `/` as one). */
export const PROJECT_ROOT_URI = 'file:///project';

/** The URI of the model of the project file `path`. */
export function modelUri(path: string): ReturnType<typeof monaco.Uri.parse> {
    return monaco.Uri.parse(`${PROJECT_ROOT_URI}/${path}`);
}

/** The language id for a project file. */
export function languageOf(path: string): string {
    if (path.endsWith('.bib')) return 'bibtex';
    if (/\.(tex|sty|cls|ltx|dtx)$/.test(path)) return 'latex';
    if (path.endsWith('.typ')) return 'typst';
    if (isMarkdownPath(path)) return 'markdown';
    return 'plaintext';
}

/** Whether the page shows its dark scheme now: the single source of truth is the page itself, `data-theme` on `<html>`
 *  (set by the design package's theme boot script and by `chooseTheme`), or, when it is absent ("system"), the
 *  system's preference. */
export function pageIsDark(root: HTMLElement = document.documentElement, systemDark = matchMedia('(prefers-color-scheme: dark)').matches): boolean {
    const shown = root.getAttribute('data-theme');
    return shown === 'dark' || (shown !== 'light' && systemDark);
}

/** Keeps Monaco's `yk` theme the page's from now on: applied at once, then on every change of `data-theme` and of the
 *  system's scheme (which matters while the choice is "system"). Returns the function that stops following. */
export function followPageTheme(): () => void {
    const media = matchMedia('(prefers-color-scheme: dark)');
    let shown: boolean | null = null;
    const sync = (): void => {
        const dark = pageIsDark(document.documentElement, media.matches);
        if (dark === shown) return;
        shown = dark;
        applyTheme(dark);
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    media.addEventListener('change', sync);
    return () => {
        observer.disconnect();
        media.removeEventListener('change', sync);
    };
}

/** Defines and applies the `yk` theme, `dark` or light, in the design system's editor colours
 *  (`@yukibana/design/editor.json`), the ones Light's editor shows: the code background and current line, the faint info
 *  selection, line numbers and syntax raised to 7:1, widgets on the surface. A type takes the function blue as in
 *  Light; a heading command is that blue in bold, and brackets are comment grey, which LaTeX has and Light does not.
 *  Call after the page's theme (`data-theme` on `<html>`) changes. */
export function applyTheme(dark: boolean): void {
    const c = dark ? EDITOR.dark : EDITOR.light;
    const t = (hex: string): string => hex.slice(1);
    monaco.editor.defineTheme('yk', {
        base: dark ? 'vs-dark' : 'vs',
        inherit: true,
        rules: [
            { token: '', foreground: t(c.text.plain) },
            { token: 'comment', foreground: t(c.text.comment), fontStyle: 'italic' },
            { token: 'keyword', foreground: t(c.text.keyword) },
            { token: 'keyword.heading', foreground: t(c.text.function), fontStyle: 'bold' },
            { token: 'type', foreground: t(c.text.function) },
            { token: 'string', foreground: t(c.text.string) },
            { token: 'number', foreground: t(c.text.number) },
            { token: 'delimiter', foreground: t(c.text.comment) },
            // Markdown's
            { token: 'strong', fontStyle: 'bold' },
            { token: 'emphasis', fontStyle: 'italic' },
        ],
        colors: {
            'editor.background': c.background,
            'editor.foreground': c.text.plain,
            'editorGutter.background': c.background,
            'editorLineNumber.foreground': c.lineNumber,
            'editorLineNumber.activeForeground': c.activeLineNumber,
            'editor.lineHighlightBackground': c.currentLine,
            'editor.lineHighlightBorder': c.currentLine,
            'editorCursor.foreground': c.cursor,
            'editor.selectionBackground': c.selection,
            'editorIndentGuide.background1': c.widget.border,
            'editorWidget.background': c.widget.background,
            'editorWidget.border': c.widget.border,
            'editorHoverWidget.background': c.widget.background,
            'editorHoverWidget.border': c.widget.border,
            'editorSuggestWidget.background': c.widget.background,
            'editorSuggestWidget.border': c.widget.border,
            'editorSuggestWidget.selectedBackground': c.widget.chosen,
            'editorSuggestWidget.selectedForeground': c.widget.ink,
            'editorSuggestWidget.selectedIconForeground': c.widget.ink,
            'editorSuggestWidget.focusHighlightForeground': c.widget.match,
            'list.hoverBackground': c.widget.hover,
            focusBorder: c.widget.ink,
            'scrollbarSlider.background': `${c.widget.border}99`,
            'scrollbarSlider.hoverBackground': `${c.lineNumber}66`,
            'menu.background': c.widget.background,
            'menu.foreground': c.widget.ink,
            'menu.selectionBackground': c.widget.hover,
            'menu.selectionForeground': c.widget.ink,
            'menu.separatorBackground': c.widget.border,
            'menu.border': c.widget.border,
            // The references view (Shift+F12).
            'peekView.border': c.widget.border,
            'peekViewTitle.background': c.widget.hover,
            'peekViewTitleLabel.foreground': c.widget.ink,
            'peekViewTitleDescription.foreground': c.widget.soft,
            'peekViewEditor.background': c.background,
            'peekViewEditorGutter.background': c.background,
            'peekViewEditor.matchHighlightBackground': c.selection,
            'peekViewResult.background': c.widget.background,
            'peekViewResult.fileForeground': c.widget.ink,
            'peekViewResult.lineForeground': c.widget.soft,
            'peekViewResult.matchHighlightBackground': c.selection,
            'peekViewResult.selectionBackground': c.widget.chosen,
            'peekViewResult.selectionForeground': c.widget.ink,
        },
    });
    monaco.editor.setTheme('yk');
}

/** Monaco measures character widths once. If JetBrains Mono arrives after that, the widths it measured (the
 *  fallback font's) put clicks and the cursor in the wrong place, so measure again whenever fonts finish loading.
 *  Returns the function that stops listening. */
export function remeasureWhenFontsLoad(): () => void {
    const remeasure = (): void => monaco.editor.remeasureFonts();
    void document.fonts.load("14px 'JetBrains Mono'").then(remeasure);
    void document.fonts.ready.then(remeasure);
    document.fonts.addEventListener('loadingdone', remeasure);
    return () => document.fonts.removeEventListener('loadingdone', remeasure);
}

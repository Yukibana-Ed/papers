// The Markdown editor: CodeMirror 6 with Obsidian's Editor API over it, the state fields plugins read, and EditorSuggest.

import {
    defaultKeymap,
    history,
    historyKeymap,
    redo,
    undo,
    cursorLineUp,
    cursorLineDown,
    cursorCharLeft,
    cursorCharRight,
    cursorDocStart,
    cursorDocEnd,
    cursorGroupLeft,
    cursorGroupRight,
    insertNewlineAndIndent,
    moveLineUp,
    moveLineDown,
    deleteLine,
} from '@codemirror/commands';
import { deleteMarkupBackward, insertNewlineContinueMarkupCommand, markdownLanguage } from '@codemirror/lang-markdown';
import { closeSearchPanel, search } from '@codemirror/search';
import { ensureSyntaxTree, foldAll, indentUnit, type Language, unfoldAll, toggleFold } from '@codemirror/language';
import { Compartment, EditorSelection, EditorState, type Extension, type StateCommand } from '@codemirror/state';
import { EditorView, keymap, type ViewUpdate } from '@codemirror/view';
import type { App } from './app.ts';
import { editorMenu } from './editor-menu.ts';
import { editorInfo, editorInfoField, editorState, livePreview, type MarkdownFileInfo, mirrored } from './editor-state.ts';
import { cellLanguage, noteLanguage, treeClasses } from './editor-tree.ts';
import { noteFolding } from './folding.ts';
import * as format from './formatting.ts';
import { breakIndentedLine, indentationOf, indentKeys, indentLines, unindentLines } from './indenting.ts';
import { livePreviewExtensions, previewedLinkAt } from './live-preview.ts';
import { resetProperties } from './property-block.ts';
import { type CellEditor, openCell as openTableCell } from './table-editor.ts';
import { Keymap, PopoverSuggest, type Instruction } from './ui.ts';
import type { TFile } from './vault.ts';

import type { EditorChange, EditorPosition, EditorRange, EditorSuggestTriggerInfo, EditorTransaction } from 'obsidian';
export type { EditorChange, EditorPosition, EditorRange, EditorSuggestTriggerInfo, EditorTransaction } from 'obsidian';

export interface EditorSelectionRange {
    anchor: EditorPosition;
    head: EditorPosition;
}

const EXEC: Record<string, (view: EditorView) => boolean> = {
    goUp: cursorLineUp,
    goDown: cursorLineDown,
    goLeft: cursorCharLeft,
    goRight: cursorCharRight,
    goStart: cursorDocStart,
    goEnd: cursorDocEnd,
    goWordLeft: cursorGroupLeft,
    goWordRight: cursorGroupRight,
    indentMore: indentLines,
    indentLess: unindentLines,
    newlineAndIndent: insertNewlineAndIndent,
    swapLineUp: moveLineUp,
    swapLineDown: moveLineDown,
    deleteLine,
    undo,
    redo,
    toggleFold,
    foldAll,
    unfoldAll,
};

/** Obsidian's Editor over a CodeMirror 6 view. */
export class Editor {
    cm: EditorView;

    constructor(cm: EditorView) {
        this.cm = cm;
    }

    /** The editor's element. */
    get containerEl(): HTMLElement {
        return this.cm.dom;
    }

    private get doc(): EditorState['doc'] {
        return this.cm.state.doc;
    }

    posToOffset(pos: EditorPosition): number {
        const line = this.doc.line(Math.min(Math.max(pos.line, 0), this.doc.lines - 1) + 1);
        return Math.min(line.from + Math.max(pos.ch, 0), line.to);
    }

    offsetToPos(offset: number): EditorPosition {
        const line = this.doc.lineAt(Math.min(Math.max(offset, 0), this.doc.length));
        return { line: line.number - 1, ch: offset - line.from };
    }

    getDoc(): this {
        return this;
    }

    refresh(): void {
        this.cm.requestMeasure();
    }

    getValue(): string {
        return this.doc.toString();
    }

    setValue(content: string): void {
        this.cm.dispatch({ changes: { from: 0, to: this.doc.length, insert: content } });
    }

    getLine(line: number): string {
        if (line < 0 || line >= this.doc.lines) return '';
        return this.doc.line(line + 1).text;
    }

    setLine(n: number, text: string): void {
        const line = this.doc.line(n + 1);
        this.cm.dispatch({ changes: { from: line.from, to: line.to, insert: text } });
    }

    lineCount(): number {
        return this.doc.lines;
    }

    lastLine(): number {
        return this.doc.lines - 1;
    }

    getSelection(): string {
        const r = this.cm.state.selection.main;
        return this.cm.state.sliceDoc(r.from, r.to);
    }

    somethingSelected(): boolean {
        return !this.cm.state.selection.main.empty;
    }

    getRange(from: EditorPosition, to: EditorPosition): string {
        return this.cm.state.sliceDoc(this.posToOffset(from), this.posToOffset(to));
    }

    replaceSelection(replacement: string, _origin?: string): void {
        this.cm.dispatch(this.cm.state.replaceSelection(replacement));
    }

    replaceRange(replacement: string, from: EditorPosition, to?: EditorPosition, _origin?: string): void {
        const a = this.posToOffset(from);
        const b = to ? this.posToOffset(to) : a;
        this.cm.dispatch({ changes: { from: Math.min(a, b), to: Math.max(a, b), insert: replacement } });
    }

    getCursor(side: 'from' | 'to' | 'head' | 'anchor' = 'head'): EditorPosition {
        const r = this.cm.state.selection.main;
        const offset = side === 'from' ? r.from : side === 'to' ? r.to : side === 'anchor' ? r.anchor : r.head;
        return this.offsetToPos(offset);
    }

    listSelections(): EditorSelectionRange[] {
        return this.cm.state.selection.ranges.map(r => ({ anchor: this.offsetToPos(r.anchor), head: this.offsetToPos(r.head) }));
    }

    setCursor(pos: EditorPosition | number, ch?: number): void {
        const p = typeof pos === 'number' ? { line: pos, ch: ch ?? 0 } : pos;
        this.cm.dispatch({ selection: { anchor: this.posToOffset(p) } });
    }

    setSelection(anchor: EditorPosition, head?: EditorPosition): void {
        this.cm.dispatch({ selection: { anchor: this.posToOffset(anchor), head: this.posToOffset(head ?? anchor) } });
    }

    setSelections(ranges: EditorSelectionRange[], main?: number): void {
        if (ranges.length === 0) return;
        this.cm.dispatch({
            selection: EditorSelection.create(
                ranges.map(r => EditorSelection.range(this.posToOffset(r.anchor), this.posToOffset(r.head ?? r.anchor))),
                main ?? ranges.length - 1,
            ),
        });
    }

    focus(): void {
        this.cm.focus();
    }

    blur(): void {
        this.cm.contentDOM.blur();
    }

    hasFocus(): boolean {
        return this.cm.hasFocus;
    }

    getScrollInfo(): { top: number; left: number } {
        return { top: this.cm.scrollDOM.scrollTop, left: this.cm.scrollDOM.scrollLeft };
    }

    scrollTo(x?: number | null, y?: number | null): void {
        if (typeof x === 'number') this.cm.scrollDOM.scrollLeft = x;
        if (typeof y === 'number') this.cm.scrollDOM.scrollTop = y;
    }

    scrollIntoView(range: EditorRange, center?: boolean): void {
        this.cm.dispatch({ effects: EditorView.scrollIntoView(this.posToOffset(range.from), { y: center ? 'center' : 'nearest' }) });
    }

    undo(): void {
        undo(this.cm);
    }

    redo(): void {
        redo(this.cm);
    }

    /** Undocumented; Editing Toolbar calls it: turns the selected lines into tasks and ticks them, or with `cycle` goes through text, list item and task. */
    toggleCheckList(cycle = false): void {
        if (cycle) format.cycleChecklist(this.cm);
        else format.toggleChecklist(this.cm);
    }

    /** Undocumented; Editing Toolbar calls these, for its buttons of the same names. */
    toggleMarkdownFormatting(kind: keyof typeof format.MARKS): void {
        format.toggleMark(this.cm, format.MARKS[kind]);
    }

    toggleBulletList(): void {
        format.toggleBulletList(this.cm);
    }

    toggleNumberList(): void {
        format.toggleNumberList(this.cm);
    }

    indentList(): void {
        indentLines(this.cm);
    }

    unindentList(): void {
        unindentLines(this.cm);
    }

    exec(command: string): void {
        EXEC[command]?.(this.cm);
    }

    transaction(tx: EditorTransaction, _origin?: string): void {
        const changes = (tx.changes ?? []).map(c => {
            const a = this.posToOffset(c.from);
            const b = c.to ? this.posToOffset(c.to) : a;
            return { from: Math.min(a, b), to: Math.max(a, b), insert: c.text };
        });
        const sels = tx.selections ?? (tx.selection ? [tx.selection] : undefined);
        if (tx.replaceSelection !== undefined) {
            this.replaceSelection(tx.replaceSelection);
        }
        const spec: Parameters<EditorView['dispatch']>[0] = { changes };
        if (sels && sels.length > 0) {
            const mapped = EditorState.create({ doc: this.cm.state.doc }).update({ changes }).state;
            const off = (p: EditorPosition): number => {
                const line = mapped.doc.line(Math.min(Math.max(p.line, 0), mapped.doc.lines - 1) + 1);
                return Math.min(line.from + p.ch, line.to);
            };
            spec.selection = EditorSelection.create(sels.map(s => EditorSelection.range(off(s.from), off(s.to ?? s.from))));
        }
        this.cm.dispatch(spec);
    }

    wordAt(pos: EditorPosition): EditorRange | null {
        const r = this.cm.state.wordAt(this.posToOffset(pos));
        return r ? { from: this.offsetToPos(r.from), to: this.offsetToPos(r.to) } : null;
    }

    processLines<T>(
        read: (line: number, lineText: string) => T | null,
        write: (line: number, lineText: string, value: T | null) => EditorChange | void,
        ignoreEmpty = false,
    ): void {
        const changes: EditorChange[] = [];
        for (let i = 0; i < this.lineCount(); i++) {
            const text = this.getLine(i);
            if (ignoreEmpty && text.trim() === '') continue;
            const value = read(i, text);
            const c = write(i, text, value);
            if (c) changes.push(c);
        }
        this.transaction({ changes });
    }
}

export interface EditorSuggestContext extends EditorSuggestTriggerInfo {
    editor: Editor;
    file: TFile;
}

/** Suggestions while typing in the editor, as a plugin defines them. */
export abstract class EditorSuggest<T> extends PopoverSuggest<T> {
    context: EditorSuggestContext | null = null;
    limit = 100;
    instructionsEl: HTMLElement;

    constructor(app: App) {
        super(app);
        this.instructionsEl = this.suggestEl.createDiv('prompt-instructions');
    }

    setInstructions(instructions: Instruction[]): void {
        this.instructionsEl.empty();
        for (const i of instructions) {
            const el = this.instructionsEl.createDiv('prompt-instruction');
            el.createSpan({ cls: 'prompt-instruction-command', text: i.command });
            el.createSpan({ text: i.purpose });
        }
    }

    /** Asks this suggester whether to open after an edit; opens or closes it. */
    async trigger(editor: Editor, file: TFile): Promise<void> {
        const cursor = editor.getCursor();
        const info = this.onTrigger(cursor, editor, file);
        if (!info) {
            this.close();
            return;
        }
        this.context = { ...info, editor, file };
        const values = (await this.getSuggestions(this.context)).slice(0, this.limit);
        if (values.length === 0) {
            this.close();
            return;
        }
        this.suggestions.setSuggestions(values);
        this.open();
        const coords = editor.cm.coordsAtPos(editor.posToOffset(cursor));
        if (coords) this.suggestEl.setCssStyles({ position: 'fixed', left: `${coords.left}px`, top: `${coords.bottom}px` });
    }

    abstract onTrigger(cursor: EditorPosition, editor: Editor, file: TFile | null): EditorSuggestTriggerInfo | null;
    abstract getSuggestions(context: EditorSuggestContext): T[] | Promise<T[]>;
}

/** One of lang-markdown's commands, which read a tree of its own, on this editor's text; it runs only on lines with a list's or a quote's mark. */
function markupCommand(command: StateCommand): (view: EditorView) => boolean {
    return view => {
        const { doc, selection } = view.state;
        const { text } = doc.lineAt(selection.main.head);
        if (!/^\s*(?:>|[-*+]\s|\d+[.)]\s)/.test(text)) return false;
        // A new item is indented with what this one has.
        const unit = indentUnit.of(text.startsWith('\t') ? '\t' : ' ');
        const state = EditorState.create({ doc, selection, extensions: [markdownLanguage.extension, EditorState.allowMultipleSelections.of(true), unit] });
        ensureSyntaxTree(state, selection.main.to, 200);
        return command({ state, dispatch: tr => view.dispatch({ changes: tr.changes, selection: tr.selection, scrollIntoView: true, userEvent: 'input' }) });
    };
}

const markupKeymap = keymap.of([
    { key: 'Enter', run: markupCommand(insertNewlineContinueMarkupCommand({ nonTightLists: false })) },
    { key: 'Enter', run: breakIndentedLine },
    { key: 'Backspace', run: markupCommand(deleteMarkupBackward) },
]);

export interface EditorOptions {
    parent: HTMLElement;
    doc: string;
    /** The file and editor of the view, asked once the view exists. */
    info: () => MarkdownFileInfo;
    /** Whether the editor starts in live preview; in source mode otherwise. */
    live: boolean;
    onChange: (update: ViewUpdate) => void;
    /** Extensions of this editor alone, after everyone's. */
    local?: Extension[];
    /** What the text is: a note, unless given. */
    language?: Language;
}

/** Opens an editor for a table cell of the note in `outer`. Plugins' extensions and suggestions work in it as in any other. */
function openCell(app: App, outer: EditorView, parent: HTMLElement, text: string, local: Extension[]): CellEditor {
    const { file } = outer.state.field(editorInfoField);
    const cm = createEditorView(app, {
        parent: parent.createDiv('markdown-source-view cm-s-obsidian mod-cm6 is-live-preview'),
        doc: text,
        info: () => ({ app, file }),
        live: true,
        language: cellLanguage,
        onChange: update => {
            if (file && update.transactions.some(tr => tr.isUserEvent('input') && !tr.annotation(mirrored))) app.workspace.triggerEditorSuggest(editor, file);
        },
        local: [...local, editorMenu(app, () => ({ editor, info, cell: openTableCell(outer) }))],
    });
    const editor = new Editor(cm);
    const info = { app, file, editor };
    updateEditorInfo(cm, info);
    app.workspace.editorViews.add(cm);
    return {
        cm,
        editor,
        destroy: () => {
            app.workspace.editorViews.delete(cm);
            cm.destroy();
        },
    };
}

const undoHistory = new Compartment();

/** Replaces the text of `view` with another note's: undo does not go back past it. The cursor goes to `cursor`. */
export function openText(view: EditorView, text: string, cursor: number): void {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: cursor }, effects: undoHistory.reconfigure([]) });
    view.dispatch({ effects: undoHistory.reconfigure(history()) });
    resetProperties(view);
}

/** Creates a Markdown editor, with the extensions plugins registered in a compartment the app reconfigures. */
export function createEditorView(app: App, { parent, doc, info, live, onChange, local = [], language = noteLanguage }: EditorOptions): EditorView {
    const view = new EditorView({
        parent,
        state: EditorState.create({
            doc,
            extensions: [
                undoHistory.of(history()),
                search({ top: true }),
                markupKeymap,
                keymap.of([...defaultKeymap, ...historyKeymap, { key: 'Escape', run: closeSearchPanel, scope: 'editor search-panel' }]),
                language.extension,
                noteFolding,
                EditorView.lineWrapping,
                editorState(live),
                app.workspace.editorExtensionCompartment.of(app.workspace.editorExtensions()),
                indentKeys,
                indentationOf(app),
                // After plugins' extensions: where a plugin draws something in place of a text, that is what shows.
                livePreviewExtensions((outer, cell, text, extensions) => openCell(app, outer, cell, text, extensions)),
                // Last, so that what others mark in a token lies inside the token's element.
                treeClasses,
                EditorView.updateListener.of(onChange),
                ...local,
            ],
        }),
    });
    view.dispatch(editorInfo(info(), view));
    return view;
}

/** Puts `view` in live preview, or in source mode. */
export function setLivePreview(view: EditorView, on: boolean): void {
    view.dispatch(livePreview(on));
}

/** A link in a line of Markdown: the note or URL it points at, and whether it is a URL (http, https or mailto). */
export interface LineLink {
    target: string;
    external: boolean;
}

/** The schemes a click opens outside the vault; a `javascript:` or `data:` link is never opened. */
const OPENABLE = /^(https?|mailto):/i;

const WIKILINK = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;
const MARKDOWN_LINK = /\[[^\]]*\]\((?:<([^>]*)>|([^)\s]*))(?:\s+"[^"]*")?\)/g;
const BARE_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>()[\]]+/gi;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** The link in `line` that column `ch` is on (a wikilink, a Markdown link or a bare URL), or null; null too for a URL whose scheme is not http, https or mailto. */
export function linkAt(line: string, ch: number): LineLink | null {
    const at = (m: RegExpMatchArray) => m.index !== undefined && ch >= m.index && ch <= m.index + m[0].length;
    const wiki = [...line.matchAll(WIKILINK)].find(at)?.[1];
    if (wiki !== undefined) return { target: wiki, external: false };
    const md = [...line.matchAll(MARKDOWN_LINK)].find(at);
    const target = md ? (md[1] ?? md[2] ?? '') : [...line.matchAll(BARE_URL)].find(at)?.[0];
    if (!target) return null;
    if (SCHEME.test(target)) return OPENABLE.test(target) ? { target, external: true } : null;
    try {
        return { target: decodeURI(target), external: false };
    } catch {
        return { target, external: false };
    }
}

/** Where a click opens a link: false is the active tab. */
type LinkPlace = false | 'tab' | 'split' | 'window';

/** Where a click opens a link whose Markdown shows; null when it opens none. Mod+click opens it, in a new tab with Shift too. */
function sourcePlace(evt: MouseEvent): LinkPlace | null {
    if (!Keymap.isModifier(evt, 'Mod')) return null;
    if (evt.altKey) return evt.shiftKey ? 'window' : 'split';
    return evt.shiftKey ? 'tab' : false;
}

/** Where a click opens a link live preview shows as a link: a plain click in the active tab, Mod+click in a new one. */
function previewPlace(evt: MouseEvent): LinkPlace | null {
    const place = Keymap.isModEvent(evt);
    return typeof place === 'boolean' ? (evt.altKey || evt.shiftKey ? null : false) : place;
}

/**
 * Follows links on a click. In live preview a link away from the cursor opens like one in the reading view; where the
 * Markdown of a link shows, a click places the cursor and Mod+click follows it, instead of adding a cursor there. `open`
 * gets the link and where to open it.
 */
export function linkClicks(open: (link: LineLink, place: LinkPlace) => void): Extension {
    return EditorView.domEventHandlers({
        mousedown(evt, view) {
            if (evt.button !== 0) return false;
            const pos = view.posAtCoords({ x: evt.clientX, y: evt.clientY });
            if (pos === null) return false;
            const { state } = view;
            const line = state.doc.lineAt(pos);
            const link = linkAt(line.text, pos - line.from);
            if (!link) return false;
            // Beside a link's text, as after the end of its line, a click is no click on it.
            const onLink = evt.target instanceof Element && evt.target.closest('.cm-hmd-internal-link, .cm-link, .cm-url') !== null;
            const shown = onLink && previewedLinkAt(state, pos) !== null;
            const place = shown ? previewPlace(evt) : sourcePlace(evt);
            if (place === null) return false;
            if (!shown || place !== false) {
                evt.preventDefault();
                open(link, place);
                return true;
            }
            // A plain press may start a drag that selects: only a click that goes nowhere opens the link, and leaves the cursor where it was.
            const before = state.selection;
            const release = (up: MouseEvent) => {
                if (Math.hypot(up.clientX - evt.clientX, up.clientY - evt.clientY) > 4 || !view.dom.isConnected || view.state.doc !== state.doc) return;
                view.dispatch({ selection: before });
                open(link, place);
            };
            document.addEventListener('mouseup', release, { once: true });
            return false;
        },
    });
}

/** Says that `view` is the editor of `info` now. */
export function updateEditorInfo(view: EditorView, info: MarkdownFileInfo): void {
    view.dispatch(editorInfo(info));
}

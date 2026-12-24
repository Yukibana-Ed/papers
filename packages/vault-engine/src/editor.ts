// The Markdown editor: CodeMirror 6 with Obsidian's Editor API over it, the state fields plugins read, and EditorSuggest.

import {
    defaultKeymap,
    history,
    historyKeymap,
    indentLess,
    indentMore,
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
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { search } from '@codemirror/search';
import { HighlightStyle, syntaxHighlighting, foldAll, unfoldAll, toggleFold } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { Compartment, EditorSelection, EditorState, type Extension, StateEffect, StateField } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import type { App } from './app.ts';
import { Keymap, PopoverSuggest, type Instruction } from './ui.ts';
import type { TFile } from './vault.ts';

import type { EditorChange, EditorPosition, EditorRange, EditorSuggestTriggerInfo, EditorTransaction } from 'obsidian';
export type { EditorChange, EditorPosition, EditorRange, EditorSuggestTriggerInfo, EditorTransaction } from 'obsidian';

export interface EditorSelectionRange {
    anchor: EditorPosition;
    head: EditorPosition;
}

/** What `editorInfoField` holds: the file and editor of an editor state. */
export interface MarkdownFileInfo {
    app: App;
    file: TFile | null;
    editor?: Editor;
    hoverPopover?: unknown;
}

const setInfo = StateEffect.define<MarkdownFileInfo>();
const setView = StateEffect.define<EditorView>();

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

/** Whether the editor is in live preview (the engine's editor always is). */
export const editorLivePreviewField = StateField.define<boolean>({ create: () => true, update: v => v });

/** Live preview's state plugin: whether a mouse button is down in the editor. */
export const livePreviewState = ViewPlugin.fromClass(
    class {
        mousedown = false;
    },
);

const EXEC: Record<string, (view: EditorView) => boolean> = {
    goUp: cursorLineUp,
    goDown: cursorLineDown,
    goLeft: cursorCharLeft,
    goRight: cursorCharRight,
    goStart: cursorDocStart,
    goEnd: cursorDocEnd,
    goWordLeft: cursorGroupLeft,
    goWordRight: cursorGroupRight,
    indentMore,
    indentLess,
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

const TASK = /^(\s*(?:[-*+]|\d+[.)])\s+)\[(.)\]\s/;
const ITEM = /^(\s*(?:[-*+]|\d+[.)])\s+)/;

/** Changes each selected line: `change` gives what replaces a part of its text, by column. */
function changeLines(cm: EditorView, change: (text: string) => { from: number; to?: number; insert: string }): void {
    const { doc, selection } = cm.state;
    const lines = new Set<number>();
    for (const r of selection.ranges) for (let l = doc.lineAt(r.from).number; l <= doc.lineAt(r.to).number; l++) lines.add(l);
    const changes = [...lines].map(n => {
        const line = doc.line(n);
        const { from, to = from, insert } = change(line.text);
        return { from: line.from + from, to: line.from + to, insert };
    });
    cm.dispatch({ changes });
}

const indentOf = (text: string): number => /^\s*/.exec(text)?.[0].length ?? 0;

/** Turns the selected lines: text → open task → done task → open task (a list item gains a checkbox). */
export function toggleChecklist(cm: EditorView): void {
    changeLines(cm, text => {
        const task = TASK.exec(text);
        if (task?.[1] !== undefined) return { from: task[1].length + 1, to: task[1].length + 2, insert: task[2] === ' ' ? 'x' : ' ' };
        const item = ITEM.exec(text);
        if (item?.[1] !== undefined) return { from: item[1].length, insert: '[ ] ' };
        return { from: indentOf(text), insert: '- [ ] ' };
    });
}

/** Turns the selected lines: text → list item → open task → text. */
export function cycleChecklist(cm: EditorView): void {
    changeLines(cm, text => {
        const task = TASK.exec(text);
        if (task) return { from: indentOf(text), to: task[0].length, insert: '' };
        const item = ITEM.exec(text);
        return item?.[1] === undefined ? { from: indentOf(text), insert: '- ' } : { from: item[1].length, insert: '[ ] ' };
    });
}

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
        if (cycle) cycleChecklist(this.cm);
        else toggleChecklist(this.cm);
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

/**
 * Creates a Markdown editor view in `parent`, with the app's plugin extensions in a compartment the app reconfigures and
 * `local` extensions (an embedded editor's own) after them.
 */
export function createEditorView(
    parent: HTMLElement,
    doc: string,
    info: () => MarkdownFileInfo,
    pluginExtensions: Compartment,
    pluginExtension: Extension,
    onChange: (update: ViewUpdate) => void,
    local: Extension[] = [],
): EditorView {
    const view = new EditorView({
        parent,
        state: EditorState.create({
            doc,
            extensions: [
                history(),
                search({ top: true }),
                keymap.of([...defaultKeymap, ...historyKeymap]),
                markdown({ base: markdownLanguage }),
                syntaxHighlighting(obsidianHighlight),
                EditorView.lineWrapping,
                editorInfoField,
                editorEditorField,
                editorLivePreviewField,
                livePreviewState,
                pluginExtensions.of(pluginExtension),
                EditorView.updateListener.of(onChange),
                ...local,
            ],
        }),
    });
    view.dispatch({ effects: [setInfo.of(info()), setView.of(view)] });
    return view;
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

/** Calls `open` on a Mod+click (Cmd on macOS) on a link, instead of adding a cursor there. */
export function modClickLinks(open: (link: LineLink, evt: MouseEvent) => void): Extension {
    return EditorView.domEventHandlers({
        mousedown(evt, view) {
            if (evt.button !== 0 || !Keymap.isModifier(evt, 'Mod')) return false;
            const pos = view.posAtCoords({ x: evt.clientX, y: evt.clientY });
            if (pos === null) return false;
            const line = view.state.doc.lineAt(pos);
            const link = linkAt(line.text, pos - line.from);
            if (!link) return false;
            evt.preventDefault();
            open(link, evt);
            return true;
        },
    });
}

/** Obsidian's editor token classes (cm-header-1, cm-strong, cm-link…), which themes and plugin styles target. */
const obsidianHighlight = HighlightStyle.define([
    { tag: t.heading1, class: 'cm-header cm-header-1' },
    { tag: t.heading2, class: 'cm-header cm-header-2' },
    { tag: t.heading3, class: 'cm-header cm-header-3' },
    { tag: t.heading4, class: 'cm-header cm-header-4' },
    { tag: t.heading5, class: 'cm-header cm-header-5' },
    { tag: t.heading6, class: 'cm-header cm-header-6' },
    { tag: t.strong, class: 'cm-strong' },
    { tag: t.emphasis, class: 'cm-em' },
    { tag: t.strikethrough, class: 'cm-strikethrough' },
    { tag: t.link, class: 'cm-link' },
    { tag: t.url, class: 'cm-url' },
    { tag: t.monospace, class: 'cm-inline-code' },
    { tag: t.quote, class: 'cm-quote' },
    { tag: [t.processingInstruction, t.meta, t.contentSeparator], class: 'cm-formatting' },
    { tag: t.comment, class: 'cm-comment' },
]);

/** Points an editor state's `editorInfoField` at `info`. */
export function updateEditorInfo(view: EditorView, info: MarkdownFileInfo): void {
    view.dispatch({ effects: setInfo.of(info) });
}

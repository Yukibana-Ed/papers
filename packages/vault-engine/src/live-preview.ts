// Live preview: the editor's text with its Markdown shown as what it stands for, except where the cursor is.
// Marks inside a line are hidden, or drawn as a widget, by a view plugin over what is on screen. Whole blocks (tables,
// callouts, maths, embeds, properties, code a plugin renders) are drawn by a state field, because CodeMirror takes
// decorations that change the line structure only from one. A block's widget is the reading view of its Markdown.

import { ensureSyntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { type Extension, Prec, type Range, StateEffect, StateField, type Transaction } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view';
import type { SyntaxNode, SyntaxNodeRef, Tree } from '@lezer/common';
import type { App } from './app.ts';
import { editorInfoField, editorLivePreviewField, isRevealed, revealedField } from './editor-state.ts';
import { noteTree, topBlocks } from './editor-tree.ts';
import { Component } from './events.ts';
import { setIcon, setTooltip } from './icons.ts';
import { frontMatterValues, renderProperties } from './properties.ts';
import { MarkdownPreviewRenderer, renderInlineInto, renderMarkdownInto, renderMath, texOf } from './render.ts';
import { parseLinktext } from './util.ts';

/** What makes live preview draw its blocks again: a code block processor came or went, or links resolve differently. */
export const refreshPreview = StateEffect.define();

type BlockKind = 'callout' | 'code' | 'embed' | 'html' | 'math' | 'properties' | 'table';

/** The element classes of a drawn block, by kind; plugins and themes select these. */
const BLOCK_CLASS: Record<BlockKind, string> = {
    callout: 'cm-embed-block markdown-rendered cm-callout',
    code: 'cm-embed-block markdown-rendered cm-preview-code-block',
    embed: 'cm-embed-block markdown-rendered cm-embed',
    html: 'cm-embed-block markdown-rendered cm-html-embed',
    math: 'cm-embed-block markdown-rendered cm-math-block',
    properties: 'cm-embed-block',
    table: 'cm-embed-block markdown-rendered cm-table-widget',
};

/** What a click in a drawn block does itself, instead of going to its Markdown. */
const INTERACTIVE = 'a, button, input, select, textarea, label, summary, video, audio, iframe, .clickable-icon, .callout.is-collapsible > .callout-title, [contenteditable="true"]';

/** Whether a press of the mouse on `el` is for its Markdown: the main button, and on nothing that reacts itself. */
function editsOnPress(evt: MouseEvent, el: HTMLElement): boolean {
    const inner = evt.target instanceof Element ? evt.target.closest(INTERACTIVE) : null;
    return evt.button === 0 && !(inner && el.contains(inner));
}

/** Heights drawn blocks had, by what they draw: a block scrolled back into view keeps its room until it is drawn again. */
const heights = new Map<string, number>();

function rememberHeight(key: string, height: number): void {
    heights.delete(key);
    heights.set(key, height);
    const oldest = heights.size > 500 ? heights.keys().next().value : undefined;
    if (oldest !== undefined) heights.delete(oldest);
}

/** The components of what widgets drew, by element: they unload when the element leaves the editor. */
const owners = new WeakMap<HTMLElement, Component>();

/** A widget that draws Markdown of the note `path`; two are the same when they draw the same text the same way. */
abstract class MarkdownWidget extends WidgetType {
    protected readonly app: App;
    protected readonly source: string;
    protected readonly path: string;
    /** What else decides how the text looks, such as where its links lead now. */
    private readonly key: string;

    constructor(app: App, source: string, path: string, kind: string, links = '') {
        super();
        this.app = app;
        this.source = source;
        this.path = path;
        this.key = `${kind}\n${path}\n${links}\n${source}`;
    }

    override eq(other: WidgetType): boolean {
        return other instanceof MarkdownWidget && other.key === this.key;
    }

    override get estimatedHeight(): number {
        return heights.get(this.key) ?? -1;
    }

    protected abstract element(): HTMLElement;
    /** Draws into the element; the drawing is done when what it returns resolves. */
    protected abstract draw(el: HTMLElement, component: Component, view: EditorView): Promise<void> | void;

    toDOM(view: EditorView): HTMLElement {
        const el = this.element();
        const component = new Component();
        component.load();
        owners.set(el, component);
        const height = heights.get(this.key);
        if (height !== undefined) el.style.minHeight = `${height}px`;
        const drawn = () => {
            el.style.minHeight = '';
            view.requestMeasure();
        };
        Promise.resolve(this.draw(el, component, view)).then(drawn, (e: unknown) => {
            console.error(e);
            drawn();
        });
        // Pictures load and plugins render when they like: the editor measures the block again whenever its size changes.
        const observer = new ResizeObserver(() => {
            if (!el.isConnected || el.style.minHeight) return;
            rememberHeight(this.key, el.offsetHeight);
            view.requestMeasure();
        });
        observer.observe(el);
        component.register(() => observer.disconnect());
        return el;
    }

    override destroy(el: HTMLElement): void {
        owners.get(el)?.unload();
    }

    override ignoreEvent(): boolean {
        return true;
    }
}

/** Puts the cursor at `pos`, which shows the Markdown there. */
function edit(view: EditorView, pos: number): void {
    view.focus();
    view.dispatch({ selection: { anchor: Math.min(pos, view.state.doc.length) }, scrollIntoView: true });
}

/** Where the text of cell `column` of a table row ends in the row's line. */
export function cellEnd(line: string, column: number): number {
    let from = /^\s*\|?/.exec(line)?.[0].length ?? 0;
    for (let c = 0; ; c++) {
        let to = from;
        while (to < line.length && line[to] !== '|') to += line[to] === '\\' ? 2 : 1;
        to = Math.min(to, line.length);
        if (c === column || to === line.length) return Math.max(from, to - (/\s*$/.exec(line.slice(from, to))?.[0].length ?? 0));
        from = to + 1;
    }
}

/** A block drawn as the reading view draws it. A click on it goes to its Markdown, except on what the block itself reacts to. */
class BlockWidget extends MarkdownWidget {
    private readonly kind: BlockKind;

    constructor(app: App, source: string, path: string, kind: BlockKind, links: string) {
        super(app, source, path, kind, links);
        this.kind = kind;
    }

    protected element(): HTMLElement {
        return createDiv(BLOCK_CLASS[this.kind]);
    }

    protected draw(el: HTMLElement, component: Component, view: EditorView): Promise<void> | void {
        const { app, kind, path, source } = this;
        const start = () => view.posAtDOM(el);
        if (kind === 'code' || kind === 'callout') {
            const button = createDiv('edit-block-button');
            setIcon(button, 'lucide-code-2');
            setTooltip(button, 'Edit this block');
            button.addEventListener('click', () => edit(view, view.state.doc.lineAt(start()).to + 1));
            component.register(() => button.detach());
            // Processors may empty their element, so the button goes in last.
            const drawn = this.render(el, component, view);
            return drawn.finally(() => el.append(button));
        }
        el.addEventListener('mousedown', evt => {
            if (!editsOnPress(evt, el)) return;
            evt.preventDefault();
            const { doc } = view.state;
            const first = doc.lineAt(start());
            const cell = evt.target instanceof Element ? evt.target.closest('td, th') : null;
            const row = cell?.closest('tr');
            if (kind === 'table' && cell instanceof HTMLTableCellElement && row) {
                // The line after the header's is the table's delimiters.
                const line = doc.line(Math.min(doc.lines, first.number + (row.rowIndex ? row.rowIndex + 1 : 0)));
                edit(view, line.from + cellEnd(line.text, cell.cellIndex));
            } else edit(view, kind === 'embed' ? first.to : start() + (source.indexOf('\n') + 1));
        });
        if (kind === 'embed') return renderInlineInto(app, source, el, path, component);
        if (kind === 'math') return el.append(renderMath(texOf(source.trim()).tex, true));
        if (kind === 'properties') return renderProperties(app, source, el, path, value => setCheckbox(view, start(), value));
        return this.render(el, component, view);
    }

    private render(el: HTMLElement, component: Component, view: EditorView): Promise<void> {
        const frontmatter = this.app.metadataCache.getCache(this.path)?.frontmatter ?? null;
        const now = () => ({ text: view.state.doc.toString(), line: view.state.doc.lineAt(view.posAtDOM(el)).number - 1 });
        // A block in a list is indented in the note, not on its own.
        const indent = /^[ \t]*/.exec(this.source)?.[0] ?? '';
        const source = indent ? this.source.replaceAll(`\n${indent}`, '\n').slice(indent.length) : this.source;
        return renderMarkdownInto(this.app, source, el, this.path, component, { flat: true, within: { frontmatter, now } });
    }
}

/** Sets a checkbox property in the front matter that starts at `from`. */
function setCheckbox(view: EditorView, from: number, { key, checked }: { key: string; checked: boolean }): void {
    const { doc } = view.state;
    for (let n = doc.lineAt(from).number + 1; n <= doc.lines; n++) {
        const line = doc.line(n);
        if (line.text.startsWith('---')) return;
        const m = /^("?)(.*?)\1:[ \t]*(true|false)?[ \t]*$/.exec(line.text);
        if (m?.[2] !== key) continue;
        const colon = line.from + line.text.lastIndexOf(':') + 1;
        view.dispatch({ changes: { from: colon, to: line.to, insert: ` ${checked}` } });
        return;
    }
}

/** An embed or image between other text. */
class InlineEmbedWidget extends MarkdownWidget {
    protected element(): HTMLElement {
        return createSpan('cm-embed');
    }

    protected draw(el: HTMLElement, component: Component, view: EditorView): Promise<void> {
        el.addEventListener('mousedown', evt => {
            if (!editsOnPress(evt, el)) return;
            evt.preventDefault();
            edit(view, view.posAtDOM(el) + this.source.length);
        });
        return renderInlineInto(this.app, this.source, el, this.path, component);
    }
}

/** Maths in a line. A click puts the cursor in its TeX. */
class MathWidget extends WidgetType {
    private readonly source: string;

    constructor(source: string) {
        super();
        this.source = source;
    }

    override eq(other: MathWidget): boolean {
        return other.source === this.source;
    }

    toDOM(view: EditorView): HTMLElement {
        const { tex, display } = texOf(this.source);
        const el = renderMath(tex, display);
        el.addEventListener('mousedown', evt => {
            if (evt.button !== 0) return;
            evt.preventDefault();
            edit(view, view.posAtDOM(el) + (display ? 2 : 1));
        });
        return el;
    }

    override ignoreEvent(): boolean {
        return true;
    }
}

/** A task's checkbox. Ticking it changes the mark; a plugin that handles the click itself prevents that (Tasks does). */
class CheckboxWidget extends WidgetType {
    private readonly mark: string;

    constructor(mark: string) {
        super();
        this.mark = mark;
    }

    override eq(other: CheckboxWidget): boolean {
        return other.mark === this.mark;
    }

    toDOM(view: EditorView): HTMLElement {
        const label = createEl('label', { cls: 'task-list-label', attr: { contenteditable: 'false' } });
        const box = label.createEl('input', { cls: 'task-list-item-checkbox', type: 'checkbox', attr: { 'data-task': this.mark } });
        box.checked = this.mark !== ' ';
        // The editor keeps the focus.
        label.addEventListener('mousedown', evt => evt.preventDefault());
        box.addEventListener('change', () => {
            const at = view.posAtDOM(box);
            const found = /\[(.)\]/.exec(view.state.doc.lineAt(at).text.slice(at - view.state.doc.lineAt(at).from));
            if (!found) return;
            const from = at + found.index + 1;
            view.dispatch({ changes: { from, to: from + 1, insert: this.mark === ' ' ? 'x' : ' ' }, userEvent: 'input' });
        });
        return label;
    }

    override ignoreEvent(): boolean {
        return true;
    }
}

class RuleWidget extends WidgetType {
    override eq(): boolean {
        return true;
    }

    toDOM(): HTMLElement {
        return createEl('hr');
    }

    override ignoreEvent(): boolean {
        return false;
    }
}

/** A code block's language, in the corner of its first line; a click copies the code. */
class FlairWidget extends WidgetType {
    private readonly language: string;

    constructor(language: string) {
        super();
        this.language = language;
    }

    override eq(other: FlairWidget): boolean {
        return other.language === this.language;
    }

    toDOM(view: EditorView): HTMLElement {
        const el = createSpan({ cls: 'code-block-flair', text: this.language || 'Copy' });
        setTooltip(el, 'Copy');
        el.addEventListener('mousedown', evt => evt.preventDefault());
        el.addEventListener('click', () => {
            const code = noteTree(view.state).resolveInner(view.posAtDOM(el), 1);
            const fence = code.name === 'FencedCode' ? code : code.parent;
            const text = fence?.getChildren('CodeText').map(n => view.state.sliceDoc(n.from, n.to));
            if (text) void navigator.clipboard.writeText(text.join('')).catch((e: unknown) => console.error(e));
        });
        return el;
    }

    override ignoreEvent(): boolean {
        return true;
    }
}

/** A block live preview draws, from the start of its first line to the end of its last, counted from its top-level block's start. */
interface Drawable {
    readonly kind: BlockKind;
    readonly from: number;
    readonly to: number;
    readonly source: string;
    /** The language of a code block. */
    readonly language?: string;
}

const drawables = new WeakMap<Tree, Drawable[]>();
const WHOLE_LINE = /^[ \t]*$/;

/** The blocks to draw in a top-level block, which starts at `at`; found once, for Lezer keeps the block while its text stays the same. */
function drawablesOf(block: Tree, at: number, state: EditorState): Drawable[] {
    const known = drawables.get(block);
    if (known) return known;
    const found: Drawable[] = [];
    const { doc } = state;
    const add = (node: SyntaxNode, kind: BlockKind, language?: string) => {
        // A block's node starts after its line's indent.
        const first = doc.lineAt(at + node.from);
        const last = doc.lineAt(at + node.to);
        if (!WHOLE_LINE.test(doc.sliceString(first.from, at + node.from)) || !WHOLE_LINE.test(doc.sliceString(at + node.to, last.to))) return;
        found.push({ kind, from: first.from - at, to: last.to - at, source: doc.sliceString(first.from, last.to), ...(language === undefined ? {} : { language }) });
    };
    const visit = (node: SyntaxNode): void => {
        const text = () => doc.sliceString(at + node.from, at + node.to);
        switch (node.name) {
            case 'Table':
                return add(node, 'table');
            case 'HTMLBlock':
                return add(node, 'html');
            case 'MathBlock':
                if (node.getChildren('MathMark').length > 1) add(node, 'math');
                return;
            case 'FencedCode': {
                const info = node.getChild('CodeInfo');
                const language = info ? /^[^\s`]*/.exec(doc.sliceString(at + info.from, at + info.to))?.[0] : undefined;
                if (language) add(node, 'code', language);
                return;
            }
            case 'InlineMath':
                if (text().startsWith('$$')) add(node, 'math');
                return;
            case 'Embed':
            case 'Image':
                return add(node, 'embed');
            case 'Blockquote':
                if (/^>[ \t]*\[![^\]]+\]/.test(text())) return add(node, 'callout');
        }
        for (let c = node.firstChild; c; c = c.nextSibling) visit(c);
    };
    visit(block.topNode);
    drawables.set(block, found);
    return found;
}

/** Where the links of `source` lead now, for a widget to be drawn again when that changes. */
function linksIn(app: App, source: string, path: string): string {
    const targets = [...source.matchAll(/\[\[([^\]|\n]+)|\]\(([^)\s]+)/g)].map(m => m[1] ?? m[2] ?? '');
    return targets.map(t => app.metadataCache.getFirstLinkpathDest(parseLinktext(t).path, path)?.path ?? '').join('\n');
}

/** Whether a code block processor draws code of `language`. */
const isProcessed = (language: string): boolean => language === 'mermaid' || MarkdownPreviewRenderer.codeBlockProcessors.has(language);

function drawBlocks(state: EditorState): DecorationSet {
    const { app, file } = state.field(editorInfoField);
    if (!state.field(editorLivePreviewField) || !app) return Decoration.none;
    const revealed = state.field(revealedField);
    const path = file?.path ?? '';
    const found: Range<Decoration>[] = [];
    const draw = ({ kind, source, language }: Drawable, from: number, to: number) => {
        if (language !== undefined && !isProcessed(language)) return;
        const widget = new BlockWidget(app, source, path, kind, linksIn(app, source, path));
        if (!isRevealed(revealed, from, to)) found.push(Decoration.replace({ widget, block: true }).range(from, to));
        // While a picture or a formula is edited, what it stands for stays below it.
        else if (kind === 'embed' || kind === 'math') found.push(Decoration.widget({ widget, block: true, side: 1 }).range(to));
    };
    for (const { block, from } of topBlocks(noteTree(state))) {
        if (block.type.name === 'FrontMatter') {
            const shown = app.vault.getConfig('propertiesInDocument');
            // The front matter's node ends after its last line break.
            const source = state.doc.sliceString(from, from + block.length).replace(/\n$/, '');
            const to = from + source.length;
            if (shown === 'source' || !frontMatterValues(source)) continue;
            if (shown !== 'hidden') draw({ kind: 'properties', from, to, source }, from, to);
            else if (!isRevealed(revealed, from, to)) found.push(Decoration.replace({ block: true }).range(from, to));
            continue;
        }
        for (const d of drawablesOf(block, from, state)) draw(d, from + d.from, from + d.to);
    }
    return Decoration.set(found, true);
}

/** Whether `tr` may change what live preview draws. */
function changesPreview(tr: Transaction): boolean {
    const { startState: a, state: b } = tr;
    return (
        tr.docChanged ||
        noteTree(a) !== noteTree(b) ||
        a.field(revealedField) !== b.field(revealedField) ||
        a.field(editorLivePreviewField) !== b.field(editorLivePreviewField) ||
        a.field(editorInfoField) !== b.field(editorInfoField) ||
        tr.effects.some(e => e.is(refreshPreview))
    );
}

const drawnBlocks = StateField.define<DecorationSet>({
    create: drawBlocks,
    update(value, tr) {
        if (!changesPreview(tr)) return value;
        const drawn = drawBlocks(tr.state);
        // Past where the parser is, what was drawn stays until it gets there.
        const parsed = noteTree(tr.state).length;
        if (parsed >= tr.state.doc.length || !tr.state.field(editorLivePreviewField)) return drawn;
        const rest: Range<Decoration>[] = [];
        value.map(tr.changes).between(parsed, tr.state.doc.length, (from, to, deco) => {
            if (from >= parsed) rest.push(deco.range(from, to));
        });
        return drawn.update({ add: rest, sort: true });
    },
    provide: field => EditorView.decorations.from(field),
});

const hidden = Decoration.replace({});
const rule = Decoration.replace({ widget: new RuleWidget() });
const bullet = Decoration.mark({ class: 'list-bullet' });
const number = Decoration.mark({ class: 'list-number' });
const unresolved = Decoration.mark({ class: 'is-unresolved' });

/** The inline nodes whose marks are hidden away from the cursor. */
const MARKED = new Set(['Emphasis', 'StrongEmphasis', 'Strikethrough', 'Highlight', 'InlineCode', 'Autolink', 'FootnoteRef']);

/** The width of a list item's indent: half an em for each column before its mark; a mark takes 1.6em. */
const INDENT = 0.5;
const MARK = 1.6;

function columns(text: string, tabSize: number): number {
    let n = 0;
    for (const c of text) n += c === '\t' ? tabSize - (n % tabSize) : 1;
    return n;
}

class InlinePreview {
    decorations: DecorationSet;

    constructor(view: EditorView) {
        this.decorations = this.build(view);
    }

    update(update: ViewUpdate): void {
        if (update.viewportChanged || update.transactions.some(changesPreview)) this.decorations = this.build(update.view);
    }

    private build(view: EditorView): DecorationSet {
        const { state } = view;
        const { app, file } = state.field(editorInfoField);
        if (!state.field(editorLivePreviewField) || !app) return Decoration.none;
        const path = file?.path ?? '';
        const revealed = state.field(revealedField);
        const { doc } = state;
        const found: Range<Decoration>[] = [];
        const hide = (from: number, to: number) => {
            // A decoration of a view plugin can't span a line break.
            if (to > from && doc.lineAt(from).to >= to) found.push(hidden.range(from, to));
        };
        /** Hides a mark that starts a line, with the space after it. */
        const hideLead = (from: number, to: number) => hide(from, doc.sliceString(to, to + 1) === ' ' ? to + 1 : to);
        const lineRevealed = (pos: number) => {
            const line = doc.lineAt(pos);
            return isRevealed(revealed, line.from, line.to);
        };

        const enter = (ref: SyntaxNodeRef): boolean | void => {
            const { name, from, to } = ref;
            if (MARKED.has(name)) {
                if (isRevealed(revealed, from, to)) return;
                for (let c = ref.node.firstChild; c; c = c.nextSibling) if (c.name.endsWith('Mark') && (c.from === from || c.to === to)) hide(c.from, c.to);
                return;
            }
            switch (name) {
                case 'HeaderMark':
                    if (ref.node.parent?.name.startsWith('Setext') || lineRevealed(from)) return;
                    if (from === ref.node.parent?.from) hideLead(from, to);
                    else hide(from - (/[ \t]*$/.exec(doc.sliceString(doc.lineAt(from).from, from))?.[0].length ?? 0), to);
                    return;
                case 'QuoteMark':
                    if (!lineRevealed(from)) hideLead(from, to);
                    return;
                case 'Escape':
                    if (!isRevealed(revealed, from, to)) hide(from, from + 1);
                    return;
                case 'HorizontalRule':
                    if (!isRevealed(revealed, from, to)) found.push(rule.range(from, to));
                    return;
                case 'Link': {
                    const marks = ref.node.getChildren('LinkMark');
                    const [open, close] = marks;
                    if (!open || !close || !ref.node.getChild('URL') || isRevealed(revealed, from, to)) return;
                    hide(open.from, open.to);
                    hide(close.from, to);
                    return;
                }
                case 'WikiLink': {
                    const target = ref.node.getChild('WikiLinkTarget');
                    const alias = ref.node.getChild('WikiLinkAlias');
                    if (!target) return;
                    const { path: linkpath } = parseLinktext(doc.sliceString(target.from, target.to).trim());
                    if (linkpath && !app.metadataCache.getFirstLinkpathDest(linkpath, path)) found.push(unresolved.range(target.from, to - 2));
                    if (isRevealed(revealed, from, to)) return;
                    hide(from, alias && alias.to > alias.from ? alias.from : target.from);
                    hide(to - 2, to);
                    return;
                }
                case 'Image':
                case 'Embed':
                    if (isRevealed(revealed, from, to) || doc.lineAt(from).to < to) return false;
                    found.push(
                        Decoration.replace({ widget: new InlineEmbedWidget(app, doc.sliceString(from, to), path, 'inline', linksIn(app, doc.sliceString(from, to), path)) }).range(
                            from,
                            to,
                        ),
                    );
                    return false;
                case 'InlineMath':
                    if (!isRevealed(revealed, from, to) && doc.lineAt(from).to >= to)
                        found.push(Decoration.replace({ widget: new MathWidget(doc.sliceString(from, to)) }).range(from, to));
                    return false;
                case 'ListItem':
                    return this.listItem(ref.node, view, found, hideLead);
                case 'FencedCode': {
                    const [open, close] = ref.node.getChildren('CodeMark');
                    if (!open || isRevealed(revealed, from, to)) return false;
                    const info = ref.node.getChild('CodeInfo');
                    const language = info ? doc.sliceString(info.from, info.to).split(/\s/, 1)[0] : '';
                    found.push(Decoration.replace({ widget: new FlairWidget(language ?? '') }).range(open.from, doc.lineAt(open.from).to));
                    if (close) hide(close.from, close.to);
                    return false;
                }
            }
        };
        for (const { from, to } of view.visibleRanges) noteTree(state).iterate({ from, to, enter });
        return Decoration.set(found, true);
    }

    /** A list item's mark, checkbox and indent. */
    private listItem(item: SyntaxNode, view: EditorView, found: Range<Decoration>[], hideLead: (from: number, to: number) => void): void {
        const { state } = view;
        const { doc } = state;
        const mark = item.getChild('ListMark');
        if (!mark) return;
        // The item's node may start inside its indent, where its parent's text starts.
        const line = doc.lineAt(mark.from);
        const lead = doc.sliceString(line.from, mark.from);
        // In a quote the marks before the item are not an indent.
        if (lead.trim()) return;
        const indent = columns(lead, state.tabSize) * INDENT;
        found.push(Decoration.line({ attributes: { style: `--list-indent:${indent}em` } }).range(line.from));
        if (lead) found.push(Decoration.mark({ class: 'cm-indent', attributes: { style: `width:${indent}em` } }).range(line.from, mark.from));
        // The item's further lines start where its text does.
        const nested = item.getChildren('BulletList')[0] ?? item.getChildren('OrderedList')[0];
        const last = nested ? doc.lineAt(nested.from).number - 1 : doc.lineAt(item.to).number;
        for (let n = line.number + 1; n <= last; n++) {
            const next = doc.line(n);
            const spaces = /^[ \t]*/.exec(next.text)?.[0].length ?? 0;
            if (spaces) found.push(Decoration.mark({ class: 'cm-indent', attributes: { style: `width:${indent + MARK}em` } }).range(next.from, next.from + spaces));
        }
        const marker = item.getChild('Task')?.getChild('TaskMarker');
        const ordered = item.parent?.name === 'OrderedList';
        if (marker) {
            const done = doc.sliceString(marker.from + 1, marker.to - 1);
            found.push(Decoration.line({ attributes: { 'data-task': done } }).range(line.from));
            if (!isRevealed(state.field(revealedField), mark.from, marker.to)) {
                if (!ordered) hideLead(mark.from, mark.to);
                const to = doc.sliceString(marker.to, marker.to + 1) === ' ' ? marker.to + 1 : marker.to;
                found.push(Decoration.replace({ widget: new CheckboxWidget(done) }).range(marker.from, to));
                return;
            }
        }
        found.push((ordered ? number : bullet).range(mark.from, mark.to));
    }
}

/** Moves the cursor (with `extend`, the selection's end) a line up or down into a drawn block, which CodeMirror's own motion steps over. */
function enterBlock(view: EditorView, forward: boolean, extend: boolean): boolean {
    const { state } = view;
    const { main, ranges } = state.selection;
    if (ranges.length > 1 || (!extend && !main.empty)) return false;
    const { doc } = state;
    const next = view.moveVertically(main, forward).head;
    const passed: number[] = [];
    state.field(drawnBlocks).between(Math.min(main.head, next), Math.max(main.head, next), (from, to) => {
        if (from < to && (forward ? from > main.head : to < main.head)) passed.push(forward ? from : to);
    });
    const nearest = forward ? passed[0] : passed.at(-1);
    if (nearest === undefined) return false;
    const target = doc.lineAt(nearest);
    const head = Math.min(target.to, target.from + main.head - doc.lineAt(main.head).from);
    view.dispatch({ selection: { anchor: extend ? main.anchor : head, head }, scrollIntoView: true, userEvent: 'select' });
    return true;
}

const blockKeys = Prec.high(
    keymap.of([
        { key: 'ArrowDown', run: view => enterBlock(view, true, false), shift: view => enterBlock(view, true, true) },
        { key: 'ArrowUp', run: view => enterBlock(view, false, false), shift: view => enterBlock(view, false, true) },
    ]),
);

/** Live preview, for an editor with the fields of editor-state.ts and the language of editor-tree.ts. */
export function livePreviewExtensions(): Extension {
    return [drawnBlocks, blockKeys, ViewPlugin.fromClass(InlinePreview, { decorations: plugin => plugin.decorations })];
}

/** Draws live preview again in `view`; see refreshPreview. */
export function refreshLivePreview(view: EditorView): void {
    view.dispatch({ effects: refreshPreview.of(null) });
}

/** The link node at `pos` that live preview shows without its Markdown, or null. */
export function previewedLinkAt(state: EditorState, pos: number): { from: number; to: number } | null {
    if (!state.field(editorLivePreviewField)) return null;
    ensureSyntaxTree(state, pos, 50);
    for (let node: SyntaxNode | null = noteTree(state).resolveInner(pos, 1); node; node = node.parent) {
        if (!['WikiLink', 'Link', 'Autolink', 'URL'].includes(node.name)) continue;
        if (node.name === 'URL' && node.parent && ['Link', 'Autolink'].includes(node.parent.name)) continue;
        return isRevealed(state.field(revealedField), node.from, node.to) ? null : { from: node.from, to: node.to };
    }
    return null;
}

// The editor's syntax tree, in two forms. `syntaxTree(state)` is the one plugins read: flat, one node for each run of text
// with the same CSS classes (`tokenClassNodeProp`, the classes joined by `_` as the node's name), inside a node for its line
// when the line has classes of its own (`lineClassNodeProp`). The shape and the two props are those of Obsidian's MIT-licensed
// fork of @codemirror/language; the names are HyperMD's and CodeMirror 5's (both MIT), plus those plugins look for.
// `noteTree(state)` is the structured tree (editor-grammar.ts) the flat one is made from, for the engine's own features.

import { defineLanguageFacet, ensureSyntaxTree, Language, languageDataProp, syntaxTree } from '@codemirror/language';
import type { EditorState, Range } from '@codemirror/state';
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { NodeProp, NodeSet, NodeType, Parser, Tree, TreeFragment, type Input, type PartialParse, type SyntaxNode } from '@lezer/common';
import type { MarkdownParser } from '@lezer/markdown';
import { inlineParser, noteParser } from './editor-grammar.ts';
import { FRONT_MATTER } from './util.ts';

/** The CSS classes (without `cm-`) of a token node, separated by spaces. */
export const tokenClassNodeProp = new NodeProp<string>();
/** The CSS classes of a line node, separated by spaces. */
export const lineClassNodeProp = new NodeProp<string>();

const structure = new NodeProp<Tree>({ perNode: true });

/**
 * The note's structured tree (nodes of editor-grammar.ts, and FrontMatter), as far as the note is parsed; with `upTo`, at
 * least to there, unless parsing that far takes over `ms` milliseconds.
 */
export function noteTree(state: EditorState, upTo = 0, ms = 200): Tree {
    const tree = (upTo && ensureSyntaxTree(state, upTo, ms)) || syntaxTree(state);
    return tree.prop(structure) ?? Tree.empty;
}

// The node types of the flat tree: one for each set of classes met so far. The set grows; ids stay.
const types: NodeType[] = [NodeType.none];
const typeSet = new NodeSet(types);
const typeIds = new Map<string, number>();

function typeId(classes: string, prop: NodeProp<string>): number {
    const key = `${prop === lineClassNodeProp ? 'line' : 'token'} ${classes}`;
    let id = typeIds.get(key);
    if (id === undefined) {
        id = types.length;
        types.push(NodeType.define({ id, name: classes.replaceAll(' ', '_'), props: [prop.add(() => classes)] }));
        typeIds.set(key, id);
    }
    return id;
}

/** What the text of a node inherits from the nodes around it: classes, and how deep in quotes and lists it is. */
interface Context {
    readonly inline: string;
    readonly quote: number;
    readonly list: number;
}

const OUTSIDE: Context = { inline: '', quote: 0, list: 0 };

const join = (...classes: string[]): string => classes.filter(Boolean).join(' ');
const listClass = (depth: number): string => (depth ? `list-${((depth - 1) % 3) + 1}` : '');
const quoteClass = (depth: number): string => (depth ? `quote quote-${depth}` : '');
/** The classes of text in `cx`, with `own` added. */
const within = (cx: Context, own = ''): string => join(cx.inline, own, quoteClass(cx.quote), listClass(cx.list));

/** Classes a node gives its text, marks included. */
const CONTENT: Record<string, string> = {
    Emphasis: 'em',
    StrongEmphasis: 'strong',
    Strikethrough: 'strikethrough',
    Highlight: 'highlight',
    InlineCode: 'inline-code hmd-inline-code',
    Link: 'link',
    Image: 'image image-alt-text link',
    Autolink: 'link',
    URL: 'url',
    LinkReference: 'link',
    WikiLinkTarget: 'hmd-internal-link',
    WikiLinkBar: 'hmd-internal-link link-alias-pipe',
    WikiLinkAlias: 'hmd-internal-link link-alias',
    FootnoteRef: 'footref hmd-barelink link',
    FootnoteLabel: 'hmd-footnote link',
    InlineMath: 'math',
    InlineComment: 'comment',
    CommentTextBlock: 'comment',
    Comment: 'comment',
    CommentBlock: 'comment',
    BlockId: 'blockid',
    HTMLTag: 'bracket tag',
    HTMLBlock: 'bracket tag',
    HorizontalRule: 'hr',
    CodeBlock: 'hmd-codeblock hmd-indented-code',
    MathBlock: 'math',
    Entity: 'entity',
};

/** Classes a mark adds, by the node it is in. */
const MARKS: Record<string, string> = {
    Emphasis: 'formatting formatting-em',
    StrongEmphasis: 'formatting formatting-strong',
    Strikethrough: 'formatting formatting-strikethrough',
    Highlight: 'formatting formatting-highlight',
    InlineCode: 'formatting formatting-code',
    Link: 'formatting formatting-link',
    Autolink: 'formatting formatting-link',
    Image: 'formatting formatting-image',
    WikiLink: 'formatting formatting-link',
    Embed: 'formatting formatting-embed formatting-link',
    FootnoteRef: 'formatting formatting-link',
};

interface TokenLine {
    tokens: { from: number; to: number; classes: string }[];
    classes: Set<string>;
    /** How many quotes and lists the line is in, and whether it starts a list item. */
    quote: number;
    list: number;
    bullet: boolean;
}

/** Writes one block's tokens, in order, then builds its flat tree. */
class TokenWriter {
    private readonly text: string;
    private readonly starts: number[] = [0];
    private readonly lines: TokenLine[] = [];
    private at = 0;

    constructor(text: string) {
        this.text = text;
        for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) this.starts.push(i + 1);
        for (let i = 0; i < this.starts.length; i++) this.lines.push({ tokens: [], classes: new Set(), quote: 0, list: 0, bullet: false });
    }

    lineOf(pos: number): number {
        let lo = 0;
        let hi = this.starts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if ((this.starts[mid] ?? 0) <= pos) lo = mid;
            else hi = mid - 1;
        }
        return lo;
    }

    startOf(line: number): number {
        return this.starts[line] ?? 0;
    }

    private endOf(line: number): number {
        const next = this.starts[line + 1];
        return next === undefined ? this.text.length : next - 1;
    }

    /** Gives [from, to) `classes`, but for what an earlier token took; a space at `to` joins with `space`. */
    token(from: number, to: number, classes: string, space = false): void {
        let start = Math.max(from, this.at);
        const end = space && this.text[to] === ' ' ? to + 1 : to;
        if (end <= start) return;
        this.at = end;
        if (!classes) return;
        const sorted = [...new Set(classes.split(' '))].toSorted().join(' ');
        for (let l = this.lineOf(start); start < end; l++) {
            const stop = Math.min(end, this.endOf(l));
            const tokens = this.lines[l]?.tokens;
            const last = tokens?.at(-1);
            if (last?.to === start && last.classes === sorted) last.to = stop;
            else if (stop > start) tokens?.push({ from: start, to: stop, classes: sorted });
            start = this.endOf(l) + 1;
        }
    }

    private *between(from: number, to: number): Generator<TokenLine> {
        for (let l = this.lineOf(from), last = this.lineOf(Math.max(from, to)); l <= last; l++) {
            const line = this.lines[l];
            if (line) yield line;
        }
    }

    /** Adds classes to the lines from the one `from` is on to the one `to` is on. */
    line(from: number, to: number, classes: string): void {
        for (const line of this.between(from, to)) for (const c of classes.split(' ')) line.classes.add(c);
    }

    /** Says how deep in quotes the lines from `from` to `to` are; inner quotes come after outer ones. */
    quote(from: number, to: number, depth: number): void {
        for (const line of this.between(from, to)) line.quote = depth;
    }

    /** Says that a list item `depth` lists deep has the lines from `from` to `to`; inner items come after outer ones. */
    item(from: number, to: number, depth: number): void {
        for (const line of this.between(from, to)) line.list = depth;
        const [first] = this.between(from, from);
        if (first) first.bullet = true;
    }

    build(): Tree {
        const buffer: number[] = [];
        this.lines.forEach((line, l) => {
            const { classes, quote, list } = line;
            const from = this.startOf(l);
            const to = this.endOf(l);
            let { tokens } = line;
            if (quote) for (const c of ['HyperMD-quote', `HyperMD-quote-${quote}`]) classes.add(c);
            if (list) {
                for (const c of ['HyperMD-list-line', `HyperMD-list-line-${list}`]) classes.add(c);
                if (!line.bullet) classes.add('HyperMD-list-line-nobullet');
                // The spaces a line of a list starts with are a token of their own.
                const indent = from + (/^[ \t]*/.exec(this.text.slice(from, to))?.[0].length ?? 0);
                if (indent > from) {
                    const rest = tokens.filter(t => t.to > indent).map(({ from: start, to: end, classes: names }) => ({ from: Math.max(start, indent), to: end, classes: names }));
                    tokens = [{ from, to: indent, classes: `hmd-list-indent hmd-list-indent-${list}` }, ...rest];
                }
            }
            for (const t of tokens) buffer.push(typeId(t.classes, tokenClassNodeProp), t.from, t.to, 4);
            if (classes.size) buffer.push(typeId([...classes].toSorted().join(' '), lineClassNodeProp), from, to, (tokens.length + 1) * 4);
        });
        return Tree.build({ buffer, nodeSet: typeSet, topID: 0, length: this.text.length });
    }
}

/** Writes the tokens of `node`; `text` is what the writer writes, and starts at `base` in the block's own positions. */
function writeNode(node: SyntaxNode, base: number, out: TokenWriter, text: string, outer: Context): void {
    const { name } = node;
    const from = node.from - base;
    const to = node.to - base;
    let cx = outer;
    const level = /^(?:ATX|Setext)Heading([1-6])$/.exec(name)?.[1];
    if (level !== undefined) {
        cx = { ...cx, inline: `header header-${level}` };
        out.line(from, from, `HyperMD-header HyperMD-header-${level}`);
    } else if (name === 'Blockquote') {
        cx = { ...cx, quote: cx.quote + 1 };
        out.quote(from, to, cx.quote);
    } else if (name === 'ListItem') {
        cx = { ...cx, list: cx.list + 1 };
        out.item(from, to, cx.list);
    } else if (name === 'Task') out.line(from, from, 'HyperMD-task-line');
    else if (name === 'HorizontalRule') out.line(from, to, 'HyperMD-hr HyperMD-hr-bg');
    else if (name === 'FencedCode' || name === 'CodeBlock') out.line(from, to, 'HyperMD-codeblock HyperMD-codeblock-bg');
    else if (name === 'Table') out.line(from, to, 'HyperMD-table-row');
    if (name === 'FencedCode') return writeFence(node, base, out, cx);

    const link = name === 'Link' || name === 'Image';
    cx = { ...cx, inline: join(cx.inline, CONTENT[name] ?? '') };
    let at = from;
    for (let c = node.firstChild; c; c = c.nextSibling) {
        const start = c.from - base;
        const end = c.to - base;
        const mark = text.slice(start, end);
        const opening = start === from;
        out.token(at, start, within(cx));
        at = end;
        if (c.name === 'QuoteMark') {
            const line = out.startOf(out.lineOf(start));
            const depth = text.slice(line, end).split('>').length - 1;
            out.token(start, end, `formatting formatting-quote formatting-quote-${depth} ${quoteClass(depth)}`, true);
        } else if (c.name === 'HeaderMark') {
            if (name.startsWith('Setext')) out.line(start, end, `HyperMD-header-line HyperMD-header-line-${level}`);
            out.token(start, end, within(cx, `formatting formatting-header formatting-header-${level}`), opening);
        } else if (c.name === 'ListMark') out.token(start, end, `formatting formatting-list formatting-list-${/\d/.test(mark) ? 'ol' : 'ul'} ${listClass(cx.list)}`, true);
        else if (c.name === 'TaskMarker') out.token(start, end, `formatting formatting-task ${mark === '[ ]' ? 'meta' : 'property'}`);
        else if (c.name === 'HashtagMark') {
            const tag = text.slice(end, to);
            out.token(start, end, within(outer, `formatting formatting-hashtag hashtag hashtag-begin meta tag-${tag}`));
            cx = { ...outer, inline: join(outer.inline, `hashtag hashtag-end meta tag-${tag}`) };
        } else if (c.name === 'MathMark') {
            // A closing mark carries the class `math-`: plugins that match whole node names expect it.
            const kind = !opening ? 'formatting-math-end math-' : `formatting-math-begin math-${mark === '$$' ? 'block' : 'inline'}`;
            out.token(start, end, join(outer.inline, `formatting formatting-math keyword math ${kind}`));
            if (!opening) cx = outer;
        } else if (c.name === 'CommentMark') {
            out.token(start, end, within(cx, `formatting comment-${opening ? 'start' : 'end'}`));
            if (!opening) cx = outer;
        } else if (c.name === 'WikiLinkMark') out.token(start, end, within(outer, `${MARKS[name] ?? ''} formatting-link-${opening ? 'start' : 'end'}`));
        else if (c.name === 'TableDelimiter') out.token(start, end, 'hmd-table-sep');
        else if (link && c.name === 'LinkMark' && mark.startsWith('![')) {
            out.token(start, start + 1, within(outer, 'formatting formatting-image image image-marker'));
            out.token(start + 1, end, within(cx, 'formatting formatting-image'));
        } else if (link && ((c.name === 'LinkMark' && /^[()]/.test(mark)) || c.name === 'URL' || c.name === 'LinkTitle')) {
            out.token(start, end, within(outer, `${c.name === 'LinkMark' ? 'formatting formatting-link-string ' : ''}string url`));
        } else if (c.name.endsWith('Mark')) out.token(start, end, within(cx, MARKS[name] ?? 'formatting'));
        else if (c.name === 'Escape') {
            out.token(start, start + 1, within(cx, 'formatting formatting-escape hmd-escape-backslash'));
            out.token(start + 1, end, within(cx, 'escape hmd-escape-char'));
        } else writeNode(c, base, out, text, cx);
    }
    out.token(at, to, within(cx));
}

/** A fenced block: its first and last line are marks, the lines between them code. */
function writeFence(node: SyntaxNode, base: number, out: TokenWriter, cx: Context): void {
    const from = node.from - base;
    const to = node.to - base;
    const marks = node.getChildren('CodeMark');
    const first = out.lineOf(from);
    const fence = within(cx, 'formatting formatting-code-block hmd-codeblock');
    out.line(from, from, 'HyperMD-codeblock-begin HyperMD-codeblock-begin-bg');
    out.token(from, Math.min(to, out.startOf(first + 1) || to), fence);
    const last = marks.length > 1 ? marks.at(-1) : undefined;
    if (last) {
        const close = last.from - base;
        out.token(from, close, within(cx, 'hmd-codeblock'));
        out.line(close, close, 'HyperMD-codeblock-end HyperMD-codeblock-end-bg');
        out.token(close, to, fence);
    } else out.token(from, to, within(cx, 'hmd-codeblock'));
}

/** The flat tree of each block of the structured tree, which Lezer reuses while a block's text stays the same; `lead` is the text before the block on its first line. */
const flatBlocks = new WeakMap<Tree, { lead: string; tree: Tree }>();

function flatBlock(block: Tree, at: number, input: Input): { lead: string; tree: Tree } {
    const before = input.read(Math.max(0, at - 16), at);
    const lead = before.slice(before.lastIndexOf('\n') + 1);
    const known = flatBlocks.get(block);
    if (known?.lead === lead) return known;
    const text = lead + input.read(at, Math.min(input.length, at + block.length));
    const out = new TokenWriter(text);
    // The block's own nodes count from its start; the text from its line's.
    writeNode(block.topNode, -lead.length, out, text, OUTSIDE);
    const made = { lead, tree: out.build() };
    flatBlocks.set(block, made);
    return made;
}

/** The blocks of the structured tree, in order, with where each starts. */
export function* topBlocks(tree: Tree, offset = 0): Generator<{ block: Tree; from: number }> {
    for (const [i, child] of tree.children.entries()) {
        const from = offset + (tree.positions[i] ?? 0);
        if (!(child instanceof Tree)) continue;
        if (child.type.isAnonymous) yield* topBlocks(child, from);
        else yield { block: child, from };
    }
}

const frontMatterType = NodeType.define({ id: 1, name: 'FrontMatter' });
const languageData = defineLanguageFacet({ commentTokens: { block: { open: '%%', close: '%%' } } });
const documentType = NodeType.define({ id: 0, name: 'Document', top: true, props: [languageDataProp.add(() => languageData)] });

/** The flat tree of a note, holding the structured tree it comes from. */
function flatten(tree: Tree, frontMatter: number, input: Input): Tree {
    const chunks: Tree[] = [];
    const positions: number[] = [];
    if (frontMatter) {
        const out = new TokenWriter(input.read(0, frontMatter));
        out.token(0, frontMatter, 'hmd-frontmatter');
        chunks.push(out.build());
        positions.push(0);
    }
    for (const { block, from } of topBlocks(tree)) {
        if (block.type === frontMatterType) continue;
        const { lead, tree: flat } = flatBlock(block, from, input);
        chunks.push(flat);
        positions.push(from - lead.length);
    }
    return new Tree(documentType, chunks, positions, tree.length, [[structure, tree]]).balance();
}

/** One parse: front matter first, in one step; the grammar's parser for the rest; then the flat tree. */
class NoteParse implements PartialParse {
    private readonly input: Input;
    /** Where the text after the front matter starts; 0 without front matter. */
    private readonly body: number;
    private readonly inner: PartialParse;

    constructor(input: Input, fragments: readonly TreeFragment[], grammar: MarkdownParser) {
        this.input = input;
        this.body = grammar === noteParser && input.read(0, Math.min(3, input.length)) === '---' ? (FRONT_MATTER.exec(input.read(0, input.length))?.[0].length ?? 0) : 0;
        const structured = fragments.flatMap(f => {
            const tree = f.tree.prop(structure);
            return tree ? [new TreeFragment(f.from, f.to, tree, f.offset, f.openStart, f.openEnd)] : [];
        });
        this.inner = grammar.startParse(input, structured, [{ from: this.body, to: input.length }]);
    }

    get parsedPos(): number {
        return this.inner.parsedPos;
    }

    get stoppedAt(): number | null {
        return this.inner.stoppedAt;
    }

    stopAt(pos: number): void {
        this.inner.stopAt(Math.max(pos, this.body));
    }

    advance(): Tree | null {
        const rest = this.inner.advance();
        if (!rest) return null;
        const { body } = this;
        const tree = body
            ? new Tree(rest.type, [new Tree(frontMatterType, [], [], body), ...rest.children], [0, ...rest.positions.map(p => p + body)], body + rest.length, rest.propValues)
            : rest;
        return flatten(tree, body, this.input);
    }
}

class NoteParser extends Parser {
    private readonly grammar: MarkdownParser;

    constructor(grammar: MarkdownParser) {
        super();
        this.grammar = grammar;
    }

    createParse(input: Input, fragments: readonly TreeFragment[]): PartialParse {
        return new NoteParse(input, fragments, this.grammar);
    }
}

/** The editor's language: Obsidian's Markdown, with the tree plugins read. */
export const noteLanguage = new Language(languageData, new NoteParser(noteParser), [], 'markdown');

/** The language of a table cell: a line of Markdown, in which nothing starts a block. */
export const cellLanguage = new Language(languageData, new NoteParser(inlineParser), [], 'markdown');

/** Puts the tree's classes on the page: a line's on its `cm-line`, a token's with `cm-` before each. */
export const treeClasses = ViewPlugin.fromClass(
    class {
        decorations: DecorationSet;
        private tree: Tree;

        constructor(view: EditorView) {
            this.tree = syntaxTree(view.state);
            this.decorations = this.build(view);
        }

        update(update: ViewUpdate): void {
            const tree = syntaxTree(update.state);
            // While the parser is behind, or an input method composes, what is there moves with the text.
            if (tree.length < update.view.viewport.to || update.view.compositionStarted) this.decorations = this.decorations.map(update.changes);
            else if (tree !== this.tree || update.viewportChanged) {
                this.tree = tree;
                this.decorations = this.build(update.view);
            }
        }

        private build(view: EditorView): DecorationSet {
            const found: Range<Decoration>[] = [];
            let line = -1;
            for (const { from, to } of view.visibleRanges) {
                this.tree.iterate({
                    from,
                    to,
                    enter: node => {
                        const lineClasses = node.type.prop(lineClassNodeProp);
                        if (lineClasses !== undefined && node.from > line) {
                            line = node.from;
                            found.push(decorationOf(lineClasses, true).range(node.from));
                        }
                        const classes = node.type.prop(tokenClassNodeProp);
                        if (classes !== undefined && node.to > node.from) found.push(decorationOf(classes, false).range(node.from, node.to));
                    },
                });
            }
            return Decoration.set(found, true);
        }
    },
    { decorations: plugin => plugin.decorations },
);

const decorations = new Map<string, Decoration>();

function decorationOf(classes: string, line: boolean): Decoration {
    const key = line ? `line ${classes}` : classes;
    let made = decorations.get(key);
    if (!made) {
        made = line ? Decoration.line({ class: classes }) : Decoration.mark({ class: classes.replace(/(^| )/g, '$1cm-') });
        decorations.set(key, made);
    }
    return made;
}

// The Markdown the editor reads: CommonMark and GitHub's tables, strikethrough and bare links, with Obsidian's own syntax
// (wikilinks, embeds, highlights, maths, comments, tags, footnotes, block ids, tasks with any mark) as Lezer nodes.
// Nothing here needs the text after a construct to decide what its first line is, so an edit only re-parses its own block.

import {
    Autolink,
    parser as commonmark,
    Strikethrough,
    Table,
    type BlockContext,
    type BlockParser,
    type Element,
    type InlineContext,
    type InlineParser,
    type LeafBlockParser,
    type Line,
    type MarkdownConfig,
} from '@lezer/markdown';
import { FOOTNOTE_REF_AT, INLINE_MATH_AT, isTagName, TAG_AT, WIKILINK_AT } from './markdown-parse.ts';

const CHAR = { bang: 33, hash: 35, dollar: 36, percent: 37, equals: 61, bracket: 91, caret: 94 };

/**
 * A block of whole lines from one that starts with `marker` to the one with the next `marker`, or to the end of the note; one
 * that closes on its first line is not a block. What follows the closing mark on its line is inline content in the block:
 * blocks end with a line, or Lezer can't reuse them.
 */
function lineBlock(name: string, markName: string, marker: string): BlockParser {
    const opens = (cx: BlockContext, line: Line) => cx.depth === 1 && line.text.startsWith(marker) && !line.text.includes(marker, marker.length);
    return {
        name,
        before: 'FencedCode',
        endLeaf: opens,
        parse(cx, line) {
            if (!opens(cx, line)) return false;
            const from = cx.lineStart;
            const marks = [cx.elt(markName, from, from + marker.length)];
            while (cx.nextLine()) {
                const at = line.text.indexOf(marker);
                if (at === -1) continue;
                const end = cx.lineStart + at + marker.length;
                marks.push(cx.elt(markName, end - marker.length, end), ...cx.parser.parseInline(line.text.slice(at + marker.length), end));
                cx.nextLine();
                cx.addElement(cx.elt(name, from, cx.prevLineEnd(), marks));
                return true;
            }
            cx.addElement(cx.elt(name, from, cx.prevLineEnd(), marks));
            return true;
        },
    };
}

/** An inline node of `markLength` characters of marks around some text, where `pattern` matches at the character `start`. */
function delimited(name: string, markName: string, start: number, pattern: RegExp): InlineParser {
    return {
        name,
        before: 'Escape',
        parse(cx, next, pos) {
            const text = next === start ? pattern.exec(cx.slice(pos, cx.end))?.[0] : undefined;
            if (text === undefined) return -1;
            const size = /^(?:\$\$|%%)/.test(text) ? 2 : 1;
            const to = pos + text.length;
            return cx.addElement(cx.elt(name, pos, to, [cx.elt(markName, pos, pos + size), cx.elt(markName, to - size, to)]));
        },
    };
}

/** `[[target|alias]]`, and `![[target|alias]]` as an Embed; in a table the bar is written `\|`. */
function parseWikilink(cx: InlineContext, next: number, pos: number): number {
    if (next !== CHAR.bang && next !== CHAR.bracket) return -1;
    if (cx.slice(pos, pos + 3) !== '![[' && cx.slice(pos, pos + 2) !== '[[') return -1;
    const m = WIKILINK_AT.exec(cx.slice(pos, cx.end));
    if (!m) return -1;
    const open = pos + (m[1] ? 3 : 2);
    const to = pos + m[0].length;
    const inner = m[2] ?? '';
    const children: Element[] = [cx.elt('WikiLinkMark', pos, open)];
    const bar = /\\?\|/.exec(inner);
    if (bar) {
        const at = open + bar.index;
        children.push(cx.elt('WikiLinkTarget', open, at), cx.elt('WikiLinkBar', at, at + bar[0].length), cx.elt('WikiLinkAlias', at + bar[0].length, to - 2));
    } else children.push(cx.elt('WikiLinkTarget', open, to - 2));
    children.push(cx.elt('WikiLinkMark', to - 2, to));
    return cx.addElement(cx.elt(m[1] ? 'Embed' : 'WikiLink', pos, to, children));
}

function parseFootnote(cx: InlineContext, next: number, pos: number): number {
    if (next !== CHAR.bracket || cx.char(pos + 1) !== CHAR.caret) return -1;
    const m = FOOTNOTE_REF_AT.exec(cx.slice(pos, cx.end));
    if (!m) return -1;
    const to = pos + m[0].length;
    return cx.addElement(cx.elt('FootnoteRef', pos, to, [cx.elt('FootnoteMark', pos, pos + 2), cx.elt('FootnoteMark', to - 1, to)]));
}

function parseTag(cx: InlineContext, next: number, pos: number): number {
    if (next !== CHAR.hash || (pos > cx.offset && !/[\s,;(]/.test(cx.slice(pos - 1, pos)))) return -1;
    const m = TAG_AT.exec(cx.slice(pos, cx.end));
    if (!m || !isTagName(m[1] ?? '')) return -1;
    return cx.addElement(cx.elt('Hashtag', pos, pos + m[0].length, [cx.elt('HashtagMark', pos, pos + 1)]));
}

/** ` ^id` at the end of a line. */
function parseBlockId(cx: InlineContext, next: number, pos: number): number {
    if (next !== CHAR.caret || (pos > cx.offset && !/\s/.test(cx.slice(pos - 1, pos)))) return -1;
    const id = /^\^[A-Za-z0-9-]+(?=[ \t]*(?:\n|$))/.exec(cx.slice(pos, cx.end))?.[0];
    return id === undefined ? -1 : cx.addElement(cx.elt('BlockId', pos, pos + id.length));
}

const highlightDelimiter = { resolve: 'Highlight', mark: 'HighlightMark' };

function parseHighlight(cx: InlineContext, next: number, pos: number): number {
    if (next !== CHAR.equals || cx.char(pos + 1) !== CHAR.equals || cx.char(pos + 2) === CHAR.equals) return -1;
    const space = /^\s?$/;
    return cx.addDelimiter(highlightDelimiter, pos, pos + 2, !space.test(cx.slice(pos + 2, pos + 3)), !space.test(cx.slice(pos - 1, pos)));
}

/** A leaf block whose first `label` characters are a node of their own, before its inline content. */
function labelled(name: string, markName: string, label: number): LeafBlockParser {
    return {
        nextLine(_cx, _line, leaf) {
            // `[^1]: word` also starts a link reference: its parser would end the block after this line.
            leaf.parsers.splice(0, leaf.parsers.length, this);
            return false;
        },
        finish(cx, leaf) {
            const { start, content } = leaf;
            const text = cx.parser.parseInline(content.slice(label), start + label);
            cx.addLeafElement(leaf, cx.elt(name, start, start + content.length, [cx.elt(markName, start, start + label), ...text]));
            return true;
        },
    };
}

const obsidianMarkdown: MarkdownConfig = {
    defineNodes: [
        { name: 'MathBlock', block: true },
        { name: 'CommentTextBlock', block: true },
        { name: 'FootnoteDefinition', block: true },
        { name: 'Task', block: true },
        'TaskMarker',
        'FootnoteLabel',
        'MathMark',
        'CommentMark',
        'InlineMath',
        'InlineComment',
        'WikiLink',
        'Embed',
        'WikiLinkMark',
        'WikiLinkTarget',
        'WikiLinkBar',
        'WikiLinkAlias',
        'FootnoteRef',
        'FootnoteMark',
        'Hashtag',
        'HashtagMark',
        'BlockId',
        'Highlight',
        'HighlightMark',
    ],
    parseBlock: [
        lineBlock('MathBlock', 'MathMark', '$$'),
        lineBlock('CommentTextBlock', 'CommentMark', '%%'),
        {
            name: 'FootnoteDefinition',
            before: 'LinkReference',
            leaf(_cx, leaf) {
                const label = /^\[\^[^\]\s]+\]:/.exec(leaf.content)?.[0];
                return label === undefined ? null : labelled('FootnoteDefinition', 'FootnoteLabel', label.length);
            },
        },
        {
            name: 'TaskList',
            before: 'LinkReference',
            leaf: (cx, leaf) => (/^\[[^\]\n]\](?:[ \t]|$)/.test(leaf.content) && cx.parentType().name === 'ListItem' ? labelled('Task', 'TaskMarker', 3) : null),
        },
    ],
    parseInline: [
        delimited('InlineMath', 'MathMark', CHAR.dollar, INLINE_MATH_AT),
        delimited('InlineComment', 'CommentMark', CHAR.percent, /^%%[\s\S]+?%%/),
        { name: 'WikiLink', parse: parseWikilink, before: 'Escape' },
        { name: 'FootnoteRef', parse: parseFootnote, before: 'Escape' },
        { name: 'Hashtag', parse: parseTag, before: 'Escape' },
        { name: 'BlockId', parse: parseBlockId, before: 'Escape' },
        { name: 'Highlight', parse: parseHighlight, after: 'Emphasis' },
    ],
};

/** The parser of the editor's Markdown, without front matter (see editor-tree.ts). */
export const noteParser = commonmark.configure([Table, Strikethrough, Autolink, obsidianMarkdown]);

/** The same Markdown without its blocks, for text that is one line of a note, such as a table cell's. */
export const inlineParser = noteParser.configure({
    // prettier-ignore
    remove: [
        'LinkReference', 'IndentedCode', 'FencedCode', 'Blockquote', 'HorizontalRule', 'BulletList', 'OrderedList', 'ATXHeading', 'HTMLBlock', 'SetextHeading',
        'Table', 'MathBlock', 'CommentTextBlock', 'FootnoteDefinition', 'TaskList', 'BlockId',
    ],
});

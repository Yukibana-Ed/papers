// Reads a note into Obsidian's CachedMetadata: sections, headings, links, embeds, tags, list items, blocks, footnotes and
// front matter, with Obsidian's positions. Pure: runs without a DOM, so the vault index can run in a worker or in Node.

import type { SyntaxNode, Tree } from '@lezer/common';
import { GFM, parser as baseParser } from '@lezer/markdown';
import { parse as parseYamlText } from 'yaml';

import type { BlockCache, CachedMetadata, FootnoteCache, FrontmatterLinkCache, HeadingCache, LinkCache, ListItemCache, Loc, Pos, SectionCache, TagCache } from 'obsidian';

import { FRONT_MATTER } from './util.ts';

// The shapes are obsidian.d.ts's own.
export type { BlockCache, CachedMetadata, FootnoteCache, FrontmatterLinkCache, HeadingCache, LinkCache, ListItemCache, Loc, Pos, SectionCache, TagCache } from 'obsidian';

const parser = baseParser.configure([GFM]);

/** Maps offsets of one text to lines and columns. */
class Lines {
    readonly starts: number[] = [0];
    readonly text: string;
    constructor(text: string) {
        this.text = text;
        for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) this.starts.push(i + 1);
    }

    loc(offset: number): Loc {
        let lo = 0;
        let hi = this.starts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if ((this.starts[mid] ?? 0) <= offset) lo = mid;
            else hi = mid - 1;
        }
        return { line: lo, col: offset - (this.starts[lo] ?? 0), offset };
    }

    pos(from: number, to: number): Pos {
        return { start: this.loc(from), end: this.loc(to) };
    }

    lineStart(offset: number): number {
        return this.starts[this.loc(offset).line] ?? 0;
    }

    lineEnd(line: number): number {
        const next = this.starts[line + 1];
        return next === undefined ? this.text.length : next - 1;
    }
}

/** The text with [from, to) replaced by spaces, newlines kept, so offsets stay put. */
function mask(text: string, from: number, to: number): string {
    return text.slice(0, from) + text.slice(from, to).replace(/[^\n]/g, ' ') + text.slice(to);
}

function trimEnd(text: string, from: number, to: number): number {
    let end = to;
    while (end > from && /\s/.test(text[end - 1] ?? '')) end--;
    return end;
}

/** The display text Obsidian derives from link text: the alias, or the target with `#` shown as ` > `. */
function displayOf(target: string, alias: string | undefined): string {
    if (alias !== undefined) return alias;
    if (target.startsWith('#')) return target.slice(1);
    return target.replace('#', ' > ');
}

// Obsidian's inline syntax, as the index reads it here and the reading view renders it (render.ts).

/** A tag at the start of the text: `#` and its name (group 1); a tag starts the line or follows whitespace, `,`, `;` or `(`. */
export const TAG_AT = /^#([^\s!"#$%&'()*+,.:;<=>?@^`{|}~[\]\\\u3000-\u303F]+)/u;
const TAG = new RegExp(`(?:^|(?<=[\\s,;(]))${TAG_AT.source.slice(1)}`, 'gu');
const WIKI = /(!?)\[\[([^\]\n]*?)\]\]/g;
/** A block id ending a line: ` ^id` (group 1). */
export const BLOCK_ID = /\s\^([A-Za-z0-9-]+)\s*$/;

/** A block id that is a whole paragraph. */
export const OWN_LINE_ID = /^\^([A-Za-z0-9-]+)$/;
/** A footnote reference at the start of the text: `[^id]`, not a definition's `[^id]:` (group 1). */
export const FOOTNOTE_REF_AT = /^\[\^([^\]\s]+)\](?!:)/;
const FOOTNOTE_REF = new RegExp(FOOTNOTE_REF_AT.source.slice(1), 'g');

/** A wikilink or embed at the start of the text: `!` or nothing (group 1), and what the brackets hold (group 2). */
export const WIKILINK_AT = /^(!?)\[\[([^\]\n]*[^\]\s][^\]\n]*)\]\]/;
/** Maths in a line at the start of the text: `$…$` without spaces inside the dollars, or `$$…$$`, shown on a line of its own. */
export const INLINE_MATH_AT = /^(?:\$\$(?!\$)(?:\\.|[^\\$])+\$\$|\$(?![\s$])(?:\\.|[^\\$])*?(?<!\s)\$)/;

/** Whether a name `TAG_AT` matched is a tag: not only digits. */
export function isTagName(name: string): boolean {
    return !/^[0-9]+$/.test(name);
}

interface Scan {
    links: LinkCache[];
    embeds: LinkCache[];
    tags: TagCache[];
    footnoteRefs: FootnoteCache[];
}

const MD_LINK = /(!?)\[([^\]\n]*)\]\(([^()\s]+)\)/g;

/** Where text is scanned: a table row cuts a wiki link at an unescaped `|`; a comment has no block structure. */
type Context = 'block' | 'table' | 'comment';

/**
 * Finds links, embeds, tags and footnote references in `text` between `from` and `to`; `text` has code masked out.
 * In a comment, Markdown links are found by their shape, as Obsidian reads a comment's text without blocks.
 */
function scanInline(text: string, lines: Lines, from: number, to: number, out: Scan, tree: Tree | undefined, context: Context = 'block'): void {
    const part = text.slice(from, to);
    let masked = part;
    for (const m of part.matchAll(WIKI)) {
        const at = from + (m.index ?? 0);
        const inner = m[2] ?? '';
        if (context === 'table' && /(?<!\\)\|/.test(inner)) continue;
        const bar = inner.indexOf('|');
        // In a table the bar is written escaped, `\|`; the backslash belongs to the bar, not to the target.
        const head = bar === -1 ? inner : inner.slice(0, bar);
        const target = (context === 'table' && head.endsWith('\\') ? head.slice(0, -1) : head).trim();
        const alias = bar === -1 ? undefined : inner.slice(bar + 1);
        const entry: LinkCache = { link: target, original: m[0], displayText: displayOf(target, alias), position: lines.pos(at, at + m[0].length) };
        if (target === '' && alias === undefined) continue;
        (m[1] === '!' ? out.embeds : out.links).push(entry);
        masked = mask(masked, m.index ?? 0, (m.index ?? 0) + m[0].length);
    }
    const external = (url: string) => /^[a-z][a-z0-9+.-]*:/i.test(url);
    const decoded = (url: string) => {
        try {
            return decodeURI(url);
        } catch {
            return url;
        }
    };
    if (!tree) {
        for (const m of masked.matchAll(MD_LINK)) {
            const url = m[3] ?? '';
            if (external(url)) continue;
            const at = from + (m.index ?? 0);
            (m[1] === '!' ? out.embeds : out.links).push({ link: decoded(url), original: m[0], displayText: m[2] ?? '', position: lines.pos(at, at + m[0].length) });
            masked = mask(masked, m.index ?? 0, (m.index ?? 0) + m[0].length);
        }
    }
    tree?.iterate({
        from,
        to,
        enter: node => {
            if (node.name !== 'Link' && node.name !== 'Image') return true;
            const urlNode = node.node.getChild('URL');
            if (!urlNode) return true;
            const url = text.slice(urlNode.from, urlNode.to).replace(/^<|>$/g, '');
            if (external(url)) return false;
            const original = text.slice(node.from, node.to);
            const label = /^!?\[([^\]]*)\]/.exec(original)?.[1] ?? '';
            (node.name === 'Image' ? out.embeds : out.links).push({ link: decoded(url), original, displayText: label, position: lines.pos(node.from, node.to) });
            masked = mask(masked, node.from - from, node.to - from);
            return false;
        },
    });
    for (const m of masked.matchAll(TAG)) {
        const name = m[1] ?? '';
        if (!isTagName(name)) continue;
        const at = from + (m.index ?? 0) + m[0].indexOf('#');
        out.tags.push({ tag: `#${name}`, position: lines.pos(at, at + name.length + 1) });
    }
    for (const m of masked.matchAll(FOOTNOTE_REF)) {
        const at = from + (m.index ?? 0);
        out.footnoteRefs.push({ id: m[1] ?? '', position: lines.pos(at, at + m[0].length) });
    }
}

const SECTION_TYPES: Record<string, string> = {
    Paragraph: 'paragraph',
    BulletList: 'list',
    OrderedList: 'list',
    Blockquote: 'blockquote',
    FencedCode: 'code',
    CodeBlock: 'code',
    Table: 'table',
    HorizontalRule: 'thematicBreak',
    HTMLBlock: 'html',
    CommentBlock: 'html',
    ProcessingInstructionBlock: 'html',
};

function sortByOffset<T extends { position: Pos }>(list: T[]): T[] {
    return list.toSorted((a, b) => a.position.start.offset - b.position.start.offset);
}

function frontmatterLinks(value: unknown, key: string, out: FrontmatterLinkCache[]): void {
    if (typeof value === 'string') {
        for (const m of value.matchAll(WIKI)) {
            if (m[1] === '!') continue;
            const inner = m[2] ?? '';
            const bar = inner.indexOf('|');
            const target = (bar === -1 ? inner : inner.slice(0, bar)).trim();
            out.push({ key, link: target, original: m[0], displayText: displayOf(target, bar === -1 ? undefined : inner.slice(bar + 1)) });
        }
    } else if (Array.isArray(value)) value.forEach((v, i) => frontmatterLinks(v, `${key}.${i}`, out));
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) frontmatterLinks(v, `${key}.${k}`, out);
}

/** Reads `text` as Obsidian's metadata cache does. */
export function parseMetadata(text: string): CachedMetadata {
    const lines = new Lines(text);
    const sections: SectionCache[] = [];
    const headings: HeadingCache[] = [];
    const listItems: ListItemCache[] = [];
    const blocks: Record<string, BlockCache> = {};
    const footnotes: FootnoteCache[] = [];
    const scan: Scan = { links: [], embeds: [], tags: [], footnoteRefs: [] };
    // `v`: the cache format version, beside the documented keys.
    const result: CachedMetadata & { v: number } = { v: 1 };
    let body = text;

    const fm = FRONT_MATTER.exec(text);
    if (fm) {
        const end = fm[0].replace(/\r?\n$/, '').length;
        const position = lines.pos(0, end);
        sections.push({ type: 'yaml', position });
        try {
            const data: unknown = parseYamlText(fm[1] ?? '');
            if (data && typeof data === 'object' && !Array.isArray(data)) {
                result.frontmatter = data;
                result.frontmatterPosition = position;
                const fl: FrontmatterLinkCache[] = [];
                for (const [k, v] of Object.entries(data)) frontmatterLinks(v, k, fl);
                result.frontmatterLinks = fl;
            }
        } catch {
            // Obsidian keeps the yaml section and drops the values of front matter it cannot read.
        }
        body = mask(body, 0, fm[0].length);
    }

    // Display maths blocks: from a line starting with `$$`, which CommonMark does not know, to one ending with it. `$$…$$` on
    // one line is maths in a paragraph.
    for (const m of body.matchAll(/^\$\$(?!.*\$\$)[^\n]*\n[\s\S]*?\$\$[ \t]*$/gm)) {
        const from = m.index ?? 0;
        sections.push({ type: 'math', position: lines.pos(from, from + m[0].trimEnd().length) });
        body = mask(body, from, from + m[0].length);
    }

    // Comment blocks: a line that starts with `%%` and does not close it on the same line opens a comment that runs to
    // the next `%%` (or to the end), even mid-line; what follows the close on its line starts a new block. Links and tags
    // inside still count. The region becomes blank lines for the Markdown parser, so offsets stay put.
    const comments: { from: number; to: number }[] = [];
    const fences = parser.parse(body);
    const inCode = (offset: number) => {
        let found = false;
        fences.iterate({
            from: offset,
            to: offset + 1,
            enter: n => {
                if (n.name === 'FencedCode' || n.name === 'CodeBlock') found = true;
            },
        });
        return found;
    };
    for (let at = 0; at < body.length;) {
        const lineEnd = body.indexOf('\n', at) === -1 ? body.length : body.indexOf('\n', at);
        if (body.startsWith('%%', at) && !body.slice(at + 2, lineEnd).includes('%%') && !inCode(at)) {
            const close = body.indexOf('%%', at + 2);
            const end = close === -1 ? text.length : close + 2;
            comments.push({ from: at, to: end });
            sections.push({ type: 'comment', position: lines.pos(at, end) });
            body = body.slice(0, at) + body.slice(at, end).replace(/[^\n]/g, '\n') + body.slice(end);
            at = end;
            continue;
        }
        at = lineEnd + 1;
    }

    // A maths block inside a comment is part of the comment.
    for (let i = sections.length - 1; i >= 0; i--) {
        const s = sections[i];
        if (s?.type === 'math' && comments.some(c => c.from <= s.position.start.offset && s.position.start.offset < c.to)) sections.splice(i, 1);
    }

    const tree = parser.parse(body);
    let code = body;
    tree.iterate({
        enter: node => {
            if (['FencedCode', 'CodeBlock', 'InlineCode', 'HTMLBlock', 'CommentBlock', 'HTMLTag', 'Autolink', 'ProcessingInstructionBlock'].includes(node.name)) {
                code = mask(code, node.from, node.to);
                return false;
            }
            return undefined;
        },
    });

    const listItem = (item: SyntaxNode, parent: number): void => {
        let ownEnd = item.from;
        let nested: SyntaxNode[] = [];
        let task: string | undefined;
        for (let c = item.firstChild; c; c = c.nextSibling) {
            if (c.name === 'BulletList' || c.name === 'OrderedList') nested.push(c);
            else ownEnd = Math.max(ownEnd, c.to);
            if (c.name === 'Task') {
                const marker = c.getChild('TaskMarker');
                if (marker) task = body.slice(marker.from + 1, marker.to - 1);
            }
        }
        ownEnd = trimEnd(body, item.from, ownEnd);
        // Any one character between the brackets marks a task, not only a space or `x`.
        task ??= /^(?:[-*+]|\d+[.)])[ \t]+\[([^\]\n])\](?:[ \t]|$)/.exec(body.slice(item.from, ownEnd))?.[1];
        const entry: ListItemCache = { parent, position: lines.pos(item.from, ownEnd) };
        if (task !== undefined) entry.task = task;
        const lastLine = body.slice(lines.lineStart(ownEnd), ownEnd);
        const id = BLOCK_ID.exec(lastLine)?.[1];
        if (id) {
            entry.id = id;
            blocks[id.toLowerCase()] = { id, position: entry.position };
        }
        listItems.push(entry);
        const line = lines.loc(item.from).line;
        for (const list of nested) for (let c = list.firstChild; c; c = c.nextSibling) if (c.name === 'ListItem') listItem(c, line);
        nested = [];
    };

    const topList = (list: SyntaxNode): void => {
        const line = lines.loc(list.from).line;
        for (let c = list.firstChild; c; c = c.nextSibling) if (c.name === 'ListItem') listItem(c, -line);
    };
    // Lists inside quotes and callouts are listed as top-level lists.
    const quoteLists = (quote: SyntaxNode): void => {
        for (let c = quote.firstChild; c; c = c.nextSibling) {
            if (c.name === 'BulletList' || c.name === 'OrderedList') topList(c);
            else if (c.name === 'Blockquote') quoteLists(c);
        }
    };

    for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
        const name = node.name;
        const from = node.from;
        const to = trimEnd(body, from, node.to);
        if (/^(ATX|Setext)Heading[1-6]$/.test(name)) {
            const level = Number(name.slice(-1));
            const start = lines.lineStart(from);
            const raw = body.slice(from, to);
            const heading = name.startsWith('ATX')
                ? raw
                      .replace(/^\s*#{1,6}(?:[ \t]+|$)/, '')
                      .replace(/(?:^|[ \t]+)#+[ \t]*$/, '')
                      .trim()
                : raw.split('\n').slice(0, -1).join('\n').trim();
            const position = lines.pos(start, to);
            headings.push({ heading, level, position });
            sections.push({ type: 'heading', position });
            scanInline(code, lines, from, to, scan, tree);
            continue;
        }
        if (name === 'LinkReference') {
            const raw = body.slice(from, to);
            const fn = /^\[\^([^\]]+)\]:/.exec(raw);
            const position = lines.pos(from, to);
            if (fn) {
                footnotes.push({ id: fn[1] ?? '', position });
                sections.push({ type: 'footnoteDefinition', position });
                scanInline(code, lines, from + fn[0].length, to, scan, tree);
            } else sections.push({ type: 'definition', position });
            continue;
        }
        let type = SECTION_TYPES[name];
        if (!type) continue;
        const footnote = type === 'paragraph' ? /^\[\^([^\]\s]+)\]:/.exec(body.slice(from, to)) : null;
        if (footnote) {
            const position = lines.pos(from, to);
            footnotes.push({ id: footnote[1] ?? '', position });
            sections.push({ type: 'footnoteDefinition', position });
            scanInline(code, lines, from + footnote[0].length, to, scan, tree);
            continue;
        }
        if (type === 'blockquote' && /^\s*>\s*\[![^\]]+\]/.test(body.slice(from, to))) type = 'callout';
        const section: SectionCache = { type, position: lines.pos(name === 'CodeBlock' ? lines.lineStart(from) : from, to) };
        // An id on a line of its own names the block above it.
        const own = type === 'paragraph' ? OWN_LINE_ID.exec(body.slice(from, to))?.[1] : undefined;
        const above = sections.at(-1);
        if (own && above && !above.id) {
            above.id = own;
            blocks[own.toLowerCase()] = { id: own, position: above.position };
        } else if (type === 'paragraph') {
            const id = BLOCK_ID.exec(body.slice(lines.lineStart(to), to))?.[1];
            if (id) {
                section.id = id;
                blocks[id.toLowerCase()] = { id, position: section.position };
            }
        }
        sections.push(section);
        if (type === 'list') topList(node);
        if (type === 'blockquote' || type === 'callout') quoteLists(node);
        if (type !== 'code' && type !== 'html') scanInline(code, lines, from, to, scan, tree, type === 'table' ? 'table' : 'block');
    }

    for (const c of comments) {
        const raw = text.slice(c.from, c.to).replace(/`[^`\n]*`/g, m => ' '.repeat(m.length));
        scanInline(text.slice(0, c.from) + raw + text.slice(c.to), lines, c.from, c.to, scan, undefined, 'comment');
    }

    // Footnote references count only when the footnote is defined; a note with both gets two empty sections at its end,
    // after the last block, where Obsidian renders the footnotes.
    const defined = new Set(footnotes.map(f => f.id));
    scan.footnoteRefs = scan.footnoteRefs.filter(r => defined.has(r.id));
    if (scan.footnoteRefs.length > 0) {
        const last = sortByOffset(sections).at(-1)?.position.end;
        if (last) {
            const at: Loc = { line: last.line + 1, col: 0, offset: last.offset };
            sections.push({ type: 'text', position: { start: at, end: at } }, { type: 'element', position: { start: { ...at }, end: { ...at } } });
        }
    }

    if (scan.links.length > 0) result.links = sortByOffset(scan.links);
    if (scan.embeds.length > 0) result.embeds = sortByOffset(scan.embeds);
    if (scan.tags.length > 0) result.tags = sortByOffset(scan.tags);
    if (headings.length > 0) result.headings = headings;
    if (footnotes.length > 0) result.footnotes = footnotes;
    if (scan.footnoteRefs.length > 0) result.footnoteRefs = sortByOffset(scan.footnoteRefs);
    if (sections.length > 0) result.sections = sortByOffset(sections);
    if (listItems.length > 0) result.listItems = sortByOffset(listItems);
    if (Object.keys(blocks).length > 0) result.blocks = blocks;
    return result;
}

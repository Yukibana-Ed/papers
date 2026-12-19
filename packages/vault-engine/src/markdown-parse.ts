// Reads a note into Obsidian's CachedMetadata: sections, headings, links, embeds, tags, list items, blocks, footnotes and
// front matter, with Obsidian's positions. Pure: runs without a DOM, so the vault index can run in a worker or in Node.

import type { SyntaxNode, Tree } from '@lezer/common';
import { GFM, parser as baseParser } from '@lezer/markdown';
import { parse as parseYamlText } from 'yaml';

/** A place in a note: zero-based line and column, and the character offset. */
export interface Loc {
    line: number;
    col: number;
    offset: number;
}

/** A range of a note. */
export interface Pos {
    start: Loc;
    end: Loc;
}

export interface LinkCache {
    link: string;
    original: string;
    displayText: string;
    position: Pos;
}

export interface FrontmatterLinkCache {
    key: string;
    link: string;
    original: string;
    displayText: string;
}

export interface TagCache {
    tag: string;
    position: Pos;
}

export interface HeadingCache {
    heading: string;
    level: number;
    position: Pos;
}

export interface SectionCache {
    type: string;
    id?: string;
    position: Pos;
}

export interface ListItemCache {
    parent: number;
    task?: string;
    id?: string;
    position: Pos;
}

export interface BlockCache {
    id: string;
    position: Pos;
}

export interface FootnoteCache {
    id: string;
    position: Pos;
}

/** Obsidian's CachedMetadata. Absent keys mean "none", as in Obsidian. */
export interface CachedMetadata {
    links?: LinkCache[];
    embeds?: LinkCache[];
    tags?: TagCache[];
    headings?: HeadingCache[];
    footnotes?: FootnoteCache[];
    footnoteRefs?: FootnoteCache[];
    sections?: SectionCache[];
    listItems?: ListItemCache[];
    blocks?: Record<string, BlockCache>;
    frontmatter?: Record<string, unknown>;
    frontmatterPosition?: Pos;
    frontmatterLinks?: FrontmatterLinkCache[];
    v: number;
}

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
    return target.replace('#', ' > ');
}

const TAG = /(?:^|(?<=[\s,;(]))#([^\s!"#$%&'()*+,.:;<=>?@^`{|}~[\]\\\u3000-\u303F]+)/gu;
const WIKI = /(!?)\[\[([^\]\n]*?)\]\]/g;
const BLOCK_ID = /\s\^([A-Za-z0-9-]+)\s*$/;
const FOOTNOTE_REF = /\[\^([^\]\s]+)\](?!:)/g;

function isTag(name: string): boolean {
    return !/^[0-9]+$/.test(name);
}

interface Scan {
    links: LinkCache[];
    embeds: LinkCache[];
    tags: TagCache[];
    footnoteRefs: FootnoteCache[];
}

/** Finds links, embeds, tags and footnote references in `text` between `from` and `to`; `text` has code masked out. */
function scanInline(text: string, lines: Lines, from: number, to: number, out: Scan, tree: Tree): void {
    const part = text.slice(from, to);
    let masked = part;
    for (const m of part.matchAll(WIKI)) {
        const at = from + (m.index ?? 0);
        const inner = m[2] ?? '';
        const bar = inner.indexOf('|');
        const target = (bar === -1 ? inner : inner.slice(0, bar)).trim();
        const alias = bar === -1 ? undefined : inner.slice(bar + 1);
        const entry: LinkCache = { link: target, original: m[0], displayText: displayOf(target, alias), position: lines.pos(at, at + m[0].length) };
        if (target === '' && alias === undefined) continue;
        (m[1] === '!' ? out.embeds : out.links).push(entry);
        masked = mask(masked, m.index ?? 0, (m.index ?? 0) + m[0].length);
    }
    tree.iterate({
        from,
        to,
        enter: node => {
            if (node.name !== 'Link' && node.name !== 'Image') return true;
            const urlNode = node.node.getChild('URL');
            if (!urlNode) return true;
            const url = text.slice(urlNode.from, urlNode.to).replace(/^<|>$/g, '');
            if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return false;
            const original = text.slice(node.from, node.to);
            const label = /^!?\[([^\]]*)\]/.exec(original)?.[1] ?? '';
            let link = url;
            try {
                link = decodeURI(url);
            } catch {
                link = url;
            }
            (node.name === 'Image' ? out.embeds : out.links).push({ link, original, displayText: label, position: lines.pos(node.from, node.to) });
            masked = mask(masked, node.from - from, node.to - from);
            return false;
        },
    });
    for (const m of masked.matchAll(TAG)) {
        const name = m[1] ?? '';
        if (!isTag(name)) continue;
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
    const result: CachedMetadata = { v: 1 };
    let body = text;

    const fm = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
    if (fm) {
        const end = fm[0].replace(/\r?\n$/, '').length;
        const position = lines.pos(0, end);
        sections.push({ type: 'yaml', position });
        try {
            const data: unknown = parseYamlText(fm[1] ?? '');
            if (data && typeof data === 'object' && !Array.isArray(data)) {
                result.frontmatter = data as Record<string, unknown>;
                result.frontmatterPosition = position;
                const fl: FrontmatterLinkCache[] = [];
                for (const [k, v] of Object.entries(data)) frontmatterLinks(v, k, fl);
                if (fl.length > 0) result.frontmatterLinks = fl;
            }
        } catch {
            // Obsidian keeps the yaml section and drops the values of front matter it cannot read.
        }
        body = mask(body, 0, fm[0].length);
    }

    // Display maths blocks: `$$` lines, which CommonMark does not know.
    for (const m of body.matchAll(/^\$\$[^\n]*\n[\s\S]*?\n?\$\$[ \t]*$/gm)) {
        const from = m.index ?? 0;
        sections.push({ type: 'math', position: lines.pos(from, from + m[0].trimEnd().length) });
        body = mask(body, from, from + m[0].length);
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
        const entry: ListItemCache = { parent, position: lines.pos(item.from, ownEnd) };
        if (task !== undefined) entry.task = task;
        const lastLine = body.slice(lines.lineStart(ownEnd), ownEnd);
        const id = BLOCK_ID.exec(lastLine)?.[1];
        if (id) {
            entry.id = id;
            blocks[id] = { id, position: entry.position };
        }
        listItems.push(entry);
        const line = lines.loc(item.from).line;
        for (const list of nested) for (let c = list.firstChild; c; c = c.nextSibling) if (c.name === 'ListItem') listItem(c, line);
        nested = [];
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
        if (type === 'paragraph') {
            const id = BLOCK_ID.exec(body.slice(lines.lineStart(to), to))?.[1];
            if (id) {
                section.id = id;
                blocks[id] = { id, position: section.position };
            }
        }
        sections.push(section);
        if (type === 'list') {
            const line = lines.loc(from).line;
            for (let c = node.firstChild; c; c = c.nextSibling) if (c.name === 'ListItem') listItem(c, -line);
        }
        if (type !== 'code' && type !== 'html') scanInline(code, lines, from, to, scan, tree);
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

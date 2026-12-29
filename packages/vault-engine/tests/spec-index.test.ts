// The metadata index against Obsidian's public Help (obsidianmd/obsidian-help): each case restates a rule a Help page
// gives, named in the test's title, in our own examples.
import { describe, expect, it } from 'vitest';

import { parseMetadata } from '../src/markdown-parse.ts';

const tags = (text: string) => parseMetadata(text).tags?.map(t => t.tag) ?? [];
const links = (text: string) => parseMetadata(text).links?.map(l => [l.link, l.displayText]) ?? [];
const embeds = (text: string) => parseMetadata(text).embeds?.map(l => l.link) ?? [];

describe('Tags (Help: Tags)', () => {
    it('reads letters, digits, underscores, hyphens, slashes and other Unicode', () => {
        expect(tags('#meeting #snake_case #kebab-case #inbox/to-read #y1984 #日本語 #ünï')).toEqual([
            '#meeting',
            '#snake_case',
            '#kebab-case',
            '#inbox/to-read',
            '#y1984',
            '#日本語',
            '#ünï',
        ]);
    });

    it('needs one character that is not a digit', () => {
        expect(tags('#1984 #2024/01')).toEqual(['#2024/01']);
    });

    it('ends at a blank space', () => {
        expect(tags('#two words')).toEqual(['#two']);
    });

    it('keeps the tags property in front matter, not in the body', () => {
        const m = parseMetadata('---\ntags:\n  - recipe\n  - cooking\n---\nBody\n');
        expect(m.frontmatter?.['tags']).toEqual(['recipe', 'cooking']);
        expect(m.tags).toBeUndefined();
    });

    it('is not a tag inside code', () => {
        expect(tags('`#code` and\n\n```\n#fenced\n```\n')).toEqual([]);
    });
});

describe('Internal links (Help: Internal links)', () => {
    it('reads wikilinks and Markdown links, with and without the extension', () => {
        expect(links('[[Three laws of motion]] [[Three laws of motion.md]] [Three laws of motion](Three%20laws%20of%20motion.md)')).toEqual([
            ['Three laws of motion', 'Three laws of motion'],
            ['Three laws of motion.md', 'Three laws of motion.md'],
            ['Three laws of motion.md', 'Three laws of motion'],
        ]);
    });

    it('reads folder paths with forward slashes', () => {
        expect(links('[[Projects/Three laws of motion]]')).toEqual([['Projects/Three laws of motion', 'Projects/Three laws of motion']]);
    });

    it('reads heading, subheading and block targets', () => {
        const got = parseMetadata('[[#Preview a linked file]] [[About#Links]] [[Help#Questions#Report bugs]] [[2023-01-01#^37066d]]').links?.map(l => l.link);
        expect(got).toEqual(['#Preview a linked file', 'About#Links', 'Help#Questions#Report bugs', '2023-01-01#^37066d']);
    });

    it('takes display text after a vertical bar, and the link text of a Markdown link', () => {
        expect(links('[[Example|Custom name]] [[Example#Details|Section name]] [Custom name](Example.md)')).toEqual([
            ['Example', 'Custom name'],
            ['Example#Details', 'Section name'],
            ['Example.md', 'Custom name'],
        ]);
    });

    it('is not an internal link when the destination is a URL', () => {
        expect(links('[Obsidian Help](https://help.obsidian.md) [Note](obsidian://open?vault=Main&file=Note.md)')).toEqual([]);
    });

    it('needs an escaped bar for display text inside a table (Help: Advanced formatting syntax)', () => {
        const text = 'First | Second\n-- | --\n[[Basic formatting syntax\\|Markdown syntax]] | [[Plain]]\n';
        expect(parseMetadata(text).links?.map(l => [l.original, l.link, l.displayText])).toEqual([
            ['[[Basic formatting syntax\\|Markdown syntax]]', 'Basic formatting syntax', 'Markdown syntax'],
            ['[[Plain]]', 'Plain', 'Plain'],
        ]);
    });

    it('records each link with the exact text and position it was read from', () => {
        const text = 'Intro\n\nSee [[Alpha|A]] and [b](Beta.md).\n';
        for (const l of parseMetadata(text).links ?? []) expect(text.slice(l.position.start.offset, l.position.end.offset)).toBe(l.original);
    });
});

describe('Embeds (Help: Embed files)', () => {
    it('reads embeds of notes, headings, blocks and sized images', () => {
        expect(embeds('![[Note]] ![[Note#Heading]] ![[Note#^block]] ![[Engelbart.jpg|100]]')).toEqual(['Note', 'Note#Heading', 'Note#^block', 'Engelbart.jpg']);
    });
});

describe('Block identifiers (Help: Internal links, Link to a block)', () => {
    it('reads an id at the end of a paragraph', () => {
        const m = parseMetadata('The quick purple gem dashes through. ^37066d\n');
        expect(Object.keys(m.blocks ?? {})).toEqual(['37066d']);
        expect(m.sections?.[0]).toMatchObject({ type: 'paragraph', id: '37066d' });
    });

    it('reads a human-readable id of letters, digits and dashes', () => {
        expect(Object.keys(parseMetadata('A quote by James Clear ^quote-of-the-day\n').blocks ?? {})).toEqual(['quote-of-the-day']);
    });

    it('reads an id on a list item', () => {
        const m = parseMetadata('- Gemmy ^37006f\n- Unhelpful assistant\n');
        expect(m.listItems?.[0]?.id).toBe('37006f');
        expect(Object.keys(m.blocks ?? {})).toEqual(['37006f']);
    });

    it('reads an id on a line of its own as that of the block above', () => {
        const quote = parseMetadata('> One\n> two\n\n^the-quote\n\nmore\n');
        expect(quote.sections?.[0]).toMatchObject({ type: 'blockquote', id: 'the-quote' });
        expect(quote.blocks?.['the-quote']).toEqual({ id: 'the-quote', position: quote.sections?.[0]?.position });
        const code = parseMetadata('```js\n1\n```\n^the-code\n');
        expect(code.blocks?.['the-code']?.position).toMatchObject({ start: { line: 0 }, end: { line: 2 } });
        expect(parseMetadata('^alone\n').blocks).toBeUndefined();
    });

    it('does not read an id with other characters', () => {
        expect(parseMetadata('Text ^not_valid\n').blocks).toBeUndefined();
    });
});

describe('Headings (Help: Basic formatting syntax)', () => {
    it('reads six levels', () => {
        const m = parseMetadata('# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six\n');
        expect(m.headings?.map(h => [h.level, h.heading])).toEqual([
            [1, 'One'],
            [2, 'Two'],
            [3, 'Three'],
            [4, 'Four'],
            [5, 'Five'],
            [6, 'Six'],
        ]);
    });

    it('does not read HTML headings as headings', () => {
        expect(parseMetadata('<h1>This is a heading 1</h1>\n').headings).toBeUndefined();
    });
});

describe('Lists and tasks (Help: Basic formatting syntax)', () => {
    it('reads -, * and + bullets, and . and ) numbers', () => {
        expect(parseMetadata('- a\n* b\n+ c\n').listItems?.length).toBe(3);
        expect(parseMetadata('1. a\n2. b\n\n1) c\n2) d\n').listItems?.length).toBe(4);
    });

    it('reads any one character between the brackets as a task', () => {
        expect(parseMetadata('- [x] Milk\n- [?] Eggs\n- [-] Bread\n- [ ] Tea\n').listItems?.map(i => i.task)).toEqual(['x', '?', '-', ' ']);
    });

    it('nests indented items under the item above', () => {
        const items = parseMetadata('1. First\n   1. Nested\n2. Second\n   - Unordered nested\n').listItems ?? [];
        expect(items.map(i => [i.position.start.line, i.parent])).toEqual([
            [0, -0],
            [1, 0],
            [2, -0],
            [3, 2],
        ]);
    });
});

describe('Footnotes and comments (Help: Basic formatting syntax)', () => {
    it('reads footnote definitions and references', () => {
        const m = parseMetadata('A sentence.[^1]\n\n[^1]: The note.\n');
        expect(m.footnotes?.map(f => f.id)).toEqual(['1']);
        expect(m.footnoteRefs?.map(f => f.id)).toEqual(['1']);
    });

    it('reads a block comment as a comment section', () => {
        const m = parseMetadata('Before\n\n%%\nHidden\n%%\n\nAfter\n');
        expect(m.sections?.map(s => s.type)).toEqual(['paragraph', 'comment', 'paragraph']);
    });
});

describe('Properties (Help: Properties)', () => {
    it('reads front matter between --- lines at the top', () => {
        const m = parseMetadata('---\nname: value\nnumber: 3\nchecked: true\nlist:\n  - a\n  - b\n---\nBody\n');
        expect(m.frontmatter).toEqual({ name: 'value', number: 3, checked: true, list: ['a', 'b'] });
        expect(m.sections?.[0]?.type).toBe('yaml');
    });

    it('reads links in front matter values', () => {
        const m = parseMetadata('---\nlink: "[[Other note]]"\nlinks:\n  - "[[A]]"\n  - "[[B|Bee]]"\n---\n');
        expect(m.frontmatterLinks?.map(l => [l.key, l.link, l.displayText])).toEqual([
            ['link', 'Other note', 'Other note'],
            ['links.0', 'A', 'A'],
            ['links.1', 'B', 'Bee'],
        ]);
    });

    it('is not front matter unless it starts on the first line', () => {
        expect(parseMetadata('\n---\na: 1\n---\n').frontmatter).toBeUndefined();
    });
});

describe('Callouts and maths (Help: Callouts, Advanced formatting syntax)', () => {
    it('reads a quote starting with [!type] as a callout section', () => {
        expect(parseMetadata('> [!info] Title\n> Body\n').sections?.[0]?.type).toBe('callout');
        expect(parseMetadata('> A quote\n').sections?.[0]?.type).toBe('blockquote');
    });

    it('reads $$ blocks as maths sections', () => {
        expect(parseMetadata('$$\na^2 + b^2\n$$\n').sections?.[0]?.type).toBe('math');
    });
});

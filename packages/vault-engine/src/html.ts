// HTML in and out of notes: the engine's sanitizer, with its own DOMPurify instance so that its hooks never reach
// another user of the shared `dompurify` module (apps/content imports it too), and HTML to Markdown.

import createDOMPurify, { type Config, type DOMPurify } from 'dompurify';

/**
 * How a note's HTML is sanitized: as DOMPurify does by default, without forms (a note can't pose as a sign-in), and
 * with ids and names prefixed `user-content-`, so a note's element can't stand in for a global plugins read.
 */
const NOTE_HTML: Config & { RETURN_DOM_FRAGMENT: true } = {
    RETURN_DOM_FRAGMENT: true,
    ADD_ATTR: ['target'],
    FORBID_TAGS: ['form', 'input', 'button', 'select', 'textarea'],
    SANITIZE_NAMED_PROPS: true,
};

/** As {@link NOTE_HTML}, keeping iframes, which the hook sandboxes. */
const PLUGIN_HTML: Config & { RETURN_DOM_FRAGMENT: true } = { ...NOTE_HTML, ADD_TAGS: ['iframe'], ADD_ATTR: ['target', 'sandbox'] };

let purify: DOMPurify | undefined;

/** The engine's DOMPurify, made on first use so that modules importing this one load without a DOM. Requires: a `window`. */
function instance(): DOMPurify {
    if (purify) return purify;
    purify = createDOMPurify(window);
    // Links open in a new tab without the opener, and frames run sandboxed, as in Obsidian's sanitiser.
    purify.addHook('afterSanitizeAttributes', node => {
        if (node.tagName === 'A') {
            node.setAttribute('target', '_blank');
            node.setAttribute('rel', 'noopener nofollow');
        } else if (node.tagName === 'IFRAME') {
            node.setAttribute('sandbox', 'allow-forms allow-presentation allow-scripts allow-modals');
        }
    });
    return purify;
}

/** Parses a note's rendered HTML into a fragment without scripts, handlers, forms, frames or other unsafe markup. */
export function sanitizeNote(html: string): DocumentFragment {
    return instance().sanitize(html, NOTE_HTML);
}

/** Parses HTML into a fragment as {@link sanitizeNote} does, but keeping iframes, sandboxed: Obsidian's `sanitizeHTMLToDom`. */
export function sanitizeHTMLToDom(html: string): DocumentFragment {
    return instance().sanitize(html, PLUGIN_HTML);
}

/** Converts HTML to Markdown: headings, paragraphs, emphasis, code, links, images, lists, quotes and rules. */
export function htmlToMarkdown(html: string | HTMLElement | Document | DocumentFragment): string {
    let root: Node;
    if (typeof html === 'string') root = sanitizeHTMLToDom(html);
    else if (html instanceof Document) root = html.body;
    else root = html;
    return blocksToMarkdown(root)
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function inlineToMarkdown(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').replace(/\s+/g, ' ');
    if (!(node instanceof HTMLElement)) return '';
    const inner = () => Array.from(node.childNodes, inlineToMarkdown).join('');
    switch (node.tagName) {
        case 'STRONG':
        case 'B':
            return `**${inner()}**`;
        case 'EM':
        case 'I':
            return `_${inner()}_`;
        case 'DEL':
        case 'S':
            return `~~${inner()}~~`;
        case 'MARK':
            return `==${inner()}==`;
        case 'CODE':
            return `\`${node.textContent ?? ''}\``;
        case 'BR':
            return '\n';
        case 'A':
            return `[${inner()}](${node.getAttribute('href') ?? ''})`;
        case 'IMG':
            return `![${node.getAttribute('alt') ?? ''}](${node.getAttribute('src') ?? ''})`;
        default:
            return inner();
    }
}

function blocksToMarkdown(node: Node, indent = ''): string {
    let out = '';
    let inline = '';
    const flush = () => {
        if (inline.trim()) out += `${indent}${inline.trim()}\n\n`;
        inline = '';
    };
    for (const child of Array.from(node.childNodes)) {
        if (!(child instanceof HTMLElement)) {
            inline += inlineToMarkdown(child);
            continue;
        }
        const tag = child.tagName;
        const heading = /^H([1-6])$/.exec(tag);
        if (heading) {
            flush();
            out += `${indent}${'#'.repeat(Number(heading[1]))} ${inlineToMarkdown(child).trim()}\n\n`;
        } else if (tag === 'P' || tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE') {
            flush();
            out += blocksToMarkdown(child, indent);
        } else if (tag === 'PRE') {
            flush();
            const lang = /language-(\S+)/.exec(child.querySelector('code')?.className ?? '')?.[1] ?? '';
            out += `${indent}\`\`\`${lang}\n${(child.textContent ?? '').replace(/\n$/, '')}\n\`\`\`\n\n`;
        } else if (tag === 'BLOCKQUOTE') {
            flush();
            const body = blocksToMarkdown(child).trim();
            out += `${body
                .split('\n')
                .map(l => `${indent}> ${l}`.trimEnd())
                .join('\n')}\n\n`;
        } else if (tag === 'UL' || tag === 'OL') {
            flush();
            let n = 1;
            for (const li of Array.from(child.children)) {
                const marker = tag === 'OL' ? `${n++}. ` : '- ';
                const body = blocksToMarkdown(li, '').trim().split('\n');
                out += `${indent}${marker}${body[0] ?? ''}\n`;
                for (const line of body.slice(1)) if (line.trim()) out += `${indent}${' '.repeat(tag === 'OL' ? marker.length : 4)}${line}\n`;
            }
            out += '\n';
        } else if (tag === 'TABLE') {
            flush();
            const rows = Array.from(child.querySelectorAll('tr'), tr => Array.from(tr.children, cell => ({ head: cell.tagName === 'TH', text: inlineToMarkdown(cell).trim() })));
            const width = Math.max(0, ...rows.map(r => r.length));
            const first = rows[0];
            const header = first?.every(c => c.head) ? (rows.shift() ?? []).map(c => c.text) : Array.from({ length: width }, () => '   ');
            const line = (cells: string[]) => `${indent}|${cells.join('|')}|`;
            out += `${[line(header), line(header.map(() => '---')), ...rows.map(r => line(r.map(c => c.text)))].join('\n')}\n\n`;
        } else if (tag === 'HR') {
            flush();
            out += `${indent}---\n\n`;
        } else {
            inline += inlineToMarkdown(child);
        }
    }
    flush();
    return out;
}

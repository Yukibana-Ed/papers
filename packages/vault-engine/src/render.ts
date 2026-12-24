// Reading view: Obsidian Flavored Markdown to DOM, section by section, with plugins' post-processors and code block
// processors run on each section as Obsidian runs them.

import { render as renderToElement } from 'katex';
import MarkdownIt, { type MarkdownIt as MarkdownItInstance, type StateInline } from 'markdown-it';
import type { App } from './app.ts';
import { Component } from './events.ts';
import { getIcon, setIcon, setTooltip } from './icons.ts';
import { IMAGE_EXTENSIONS, isRecord, parseLinktext } from './util.ts';
import { BLOCK_ID, FOOTNOTE_REF_AT, INLINE_MATH_AT, isTagName, OWN_LINE_ID, parseMetadata, TAG_AT, type SectionCache } from './markdown-parse.ts';
import { renderMermaid } from './libraries.ts';
import { resolveSubpath } from './metadata.ts';
import { sanitizeNote } from './html.ts';
import { Keymap } from './ui.ts';
import { TFile } from './vault.ts';

/** What a post-processor is told about the section it runs on. */
export interface MarkdownPostProcessorContext {
    docId: string;
    sourcePath: string;
    frontmatter: Record<string, unknown> | null | undefined;
    addChild(child: Component): void;
    getSectionInfo(el: HTMLElement): MarkdownSectionInformation | null;
}

/** The source of one rendered section. */
export interface MarkdownSectionInformation {
    text: string;
    lineStart: number;
    lineEnd: number;
}

/** A post-processor: runs on each rendered section element. */
export interface MarkdownPostProcessor {
    (el: HTMLElement, ctx: MarkdownPostProcessorContext): Promise<unknown> | void;
    sortOrder?: number;
}

/** The post-processors every reading view and MarkdownRenderer call runs (one list for the app). */
export class MarkdownPreviewRenderer {
    static postProcessors: MarkdownPostProcessor[] = [];
    static codeBlockProcessors = new Map<string, (source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) => Promise<unknown> | void>();

    static registerPostProcessor(postProcessor: MarkdownPostProcessor, sortOrder?: number): void {
        if (sortOrder !== undefined) postProcessor.sortOrder = sortOrder;
        MarkdownPreviewRenderer.postProcessors.push(postProcessor);
    }

    static unregisterPostProcessor(postProcessor: MarkdownPostProcessor): void {
        MarkdownPreviewRenderer.postProcessors.remove(postProcessor);
    }

    static createCodeBlockPostProcessor(
        language: string,
        handler: (source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) => Promise<unknown> | void,
    ): MarkdownPostProcessor {
        MarkdownPreviewRenderer.codeBlockProcessors.set(language, handler);
        const pp: MarkdownPostProcessor = () => {};
        return pp;
    }

    static registerDomEvents(): void {}
}

/** A child component bound to an element of rendered Markdown, unloaded with the view that owns it. */
export class MarkdownRenderChild extends Component {
    containerEl: HTMLElement;

    constructor(containerEl: HTMLElement) {
        super();
        this.containerEl = containerEl;
    }
}

function wikilink(state: StateInline, silent: boolean): boolean {
    const src = state.src;
    let start = state.pos;
    const embed = src.charCodeAt(start) === 0x21; /* ! */
    if (embed) start++;
    if (src.charCodeAt(start) !== 0x5b || src.charCodeAt(start + 1) !== 0x5b) return false;
    const end = src.indexOf(']]', start + 2);
    if (end === -1) return false;
    const inner = src.slice(start + 2, end);
    if (inner.includes('\n') || inner.trim() === '') return false;
    if (!silent) {
        const t = state.push(embed ? 'obsidian_embed' : 'obsidian_link', '', 0);
        t.content = inner;
    }
    state.pos = end + 2;
    return true;
}

/** `[^id]` for a footnote the note defines (env.footnotes maps ids to their numbers). */
function footnoteRef(state: StateInline, silent: boolean): boolean {
    const m = FOOTNOTE_REF_AT.exec(state.src.slice(state.pos));
    const env: unknown = state.env;
    const numbers = isRecord(env) ? env['footnotes'] : undefined;
    const n: unknown = m && numbers instanceof Map ? numbers.get(m[1] ?? '') : undefined;
    if (!m || typeof n !== 'number') return false;
    if (!silent) state.push('footnote_ref', '', 0).meta = { id: m[1], n };
    state.pos += m[0].length;
    return true;
}

function tag(state: StateInline, silent: boolean): boolean {
    if (state.src.charCodeAt(state.pos) !== 0x23) return false;
    const before = state.pos === 0 ? ' ' : state.src.charAt(state.pos - 1);
    if (!/[\s,;(]/.test(before)) return false;
    const m = TAG_AT.exec(state.src.slice(state.pos));
    if (!m || !isTagName(m[1] ?? '')) return false;
    if (!silent) {
        const t = state.push('obsidian_tag', '', 0);
        t.content = m[0];
    }
    state.pos += m[0].length;
    return true;
}

function delimited(name: string, marker: string): (state: StateInline, silent: boolean) => boolean {
    return (state, silent) => {
        if (!state.src.startsWith(marker, state.pos)) return false;
        const end = state.src.indexOf(marker, state.pos + marker.length);
        if (end === -1 || end === state.pos + marker.length) return false;
        if (!silent) {
            const t = state.push(name, '', 0);
            t.content = state.src.slice(state.pos + marker.length, end);
        }
        state.pos = end + marker.length;
        return true;
    };
}

function inlineMath(state: StateInline, silent: boolean): boolean {
    if (state.src.charCodeAt(state.pos) !== 0x24) return false;
    const text = INLINE_MATH_AT.exec(state.src.slice(state.pos))?.[0];
    if (text === undefined) return false;
    if (!silent) state.push('math_inline', '', 0).content = text;
    state.pos += text.length;
    return true;
}

/** The TeX in maths written with its dollars, and whether it is display maths (`$$`). */
export function texOf(markdown: string): { tex: string; display: boolean } {
    const display = markdown.startsWith('$$');
    return { tex: display ? markdown.slice(2, -2) : markdown.slice(1, -1), display };
}

/** Renders TeX to an element with KaTeX (Obsidian uses MathJax; the classes differ, the role is the same). */
export function renderMath(source: string, display: boolean): HTMLElement {
    const el = createEl(display ? 'div' : 'span', { cls: 'math' + (display ? ' math-block' : ' math-inline') });
    try {
        renderToElement(source, el, { displayMode: display, throwOnError: false });
    } catch {
        el.setText(source);
    }
    return el;
}

/** Obsidian waits for MathJax to typeset; KaTeX is synchronous. */
export function finishRenderMath(): Promise<void> {
    return Promise.resolve();
}

function escape(s: string): string {
    return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);
}

/** A Markdown link's destination as the path it stands for (`%20` as a space). */
function decodeLink(href: string): string {
    try {
        return decodeURI(href);
    } catch {
        return href;
    }
}

/** The tokens of blocks of text; each block's own text says which way it runs. */
const TEXT_BLOCKS = new Set(['paragraph_open', 'heading_open', 'list_item_open', 'blockquote_open']);

function createMarkdownIt(): MarkdownItInstance {
    const md = new MarkdownIt({ html: true, linkify: true, breaks: true });
    md.core.ruler.push('text_direction', ({ tokens }) => {
        for (const token of tokens) if (TEXT_BLOCKS.has(token.type)) token.attrSet('dir', 'auto');
    });
    md.inline.ruler.before('link', 'obsidian_wikilink', wikilink);
    md.inline.ruler.before('link', 'footnote_ref', footnoteRef);
    md.renderer.rules['footnote_ref'] = (tokens, i) => {
        const meta: unknown = tokens[i]?.meta;
        const n = isRecord(meta) && typeof meta['n'] === 'number' ? String(meta['n']) : '';
        return `<sup class="footnote-ref" data-footnote-id="fnref-${n}"><a href="#fn-${n}" class="footnote-link">${n}</a></sup>`;
    };
    md.inline.ruler.before('emphasis', 'obsidian_highlight', delimited('obsidian_highlight', '=='));
    md.inline.ruler.before('emphasis', 'obsidian_comment', delimited('obsidian_comment', '%%'));
    md.inline.ruler.after('backticks', 'math_inline', inlineMath);
    md.inline.ruler.push('obsidian_tag', tag);
    md.renderer.rules['obsidian_link'] = (tokens, i) => {
        const inner = tokens[i]?.content ?? '';
        const bar = inner.indexOf('|');
        const target = (bar === -1 ? inner : inner.slice(0, bar)).trim();
        const text = bar === -1 ? target.replace('#', ' > ') : inner.slice(bar + 1);
        return `<a data-href="${escape(target)}" href="${escape(target)}" class="internal-link" target="_blank" rel="noopener nofollow">${escape(text)}</a>`;
    };
    md.renderer.rules['obsidian_embed'] = (tokens, i) => {
        const inner = tokens[i]?.content ?? '';
        const bar = inner.indexOf('|');
        const target = (bar === -1 ? inner : inner.slice(0, bar)).trim();
        const alt = bar === -1 ? target : inner.slice(bar + 1);
        return `<span alt="${escape(alt)}" src="${escape(target)}" class="internal-embed"></span>`;
    };
    md.renderer.rules['obsidian_tag'] = (tokens, i) => {
        const t = tokens[i]?.content ?? '';
        return `<a href="${escape(t)}" class="tag" target="_blank" rel="noopener nofollow">${escape(t)}</a>`;
    };
    md.renderer.rules['obsidian_highlight'] = (tokens, i) => `<mark>${md.renderInline(tokens[i]?.content ?? '')}</mark>`;
    md.renderer.rules['obsidian_comment'] = () => '';
    md.renderer.rules['math_inline'] = (tokens, i) => `<span class="math math-inline" data-tex="${escape(tokens[i]?.content ?? '')}"></span>`;
    // `![alt|width]` or `![alt|widthxheight]` sizes an image.
    const defaultImage = md.renderer.rules['image'];
    md.renderer.rules['image'] = (tokens, i, options, env, self) => {
        const token = tokens[i];
        const src = String(token?.attrGet('src') ?? '');
        // An image of the vault is an embed; one from elsewhere has a scheme.
        if (token && src && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src))
            return `<span alt="${escape(token.content)}" src="${escape(decodeLink(src))}" class="internal-embed"></span>`;
        const size = token ? /^(.*?)\|(\d+)(?:x(\d+))?$/.exec(token.content) : null;
        if (token && size) {
            token.content = size[1] ?? '';
            const last = token.children?.at(-1);
            if (last?.type === 'text') last.content = last.content.replace(/\|\d+(?:x\d+)?$/, '');
            token.attrSet('width', size[2] ?? '');
            if (size[3]) token.attrSet('height', size[3]);
        }
        return defaultImage ? defaultImage(tokens, i, options, env, self) : self.renderToken(tokens, i, options);
    };
    const defaultLinkOpen = md.renderer.rules['link_open'];
    md.renderer.rules['link_open'] = (tokens, i, options, env, self) => {
        const token = tokens[i];
        if (token) {
            const href = String(token.attrGet('href') ?? '');
            if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
                token.attrJoin('class', 'external-link');
                token.attrSet('target', '_blank');
                token.attrSet('rel', 'noopener nofollow');
            } else {
                token.attrSet('data-href', decodeLink(href));
                token.attrJoin('class', 'internal-link');
                token.attrSet('target', '_blank');
                token.attrSet('rel', 'noopener nofollow');
            }
        }
        return defaultLinkOpen ? defaultLinkOpen(tokens, i, options, env, self) : self.renderToken(tokens, i, options);
    };
    return md;
}

let shared: MarkdownItInstance | undefined;
const markdownIt = (): MarkdownItInstance => (shared ??= createMarkdownIt());

/** Tidies one rendered section into Obsidian's markup: callouts, task items, block ids, maths, resolved links. */
function finishSection(app: App | null, el: HTMLElement, sourcePath: string): void {
    for (const bq of el.querySelectorAll('blockquote')) {
        const first = bq.firstElementChild;
        const m = first instanceof HTMLParagraphElement ? /^\[!([^\]]+)\]([+-]?)[ \t]*([^\n]*)/.exec(first.textContent ?? '') : null;
        if (!m || !first) continue;
        const type = (m[1] ?? 'note').toLowerCase();
        const fold = m[2] ?? '';
        const callout = createDiv({ cls: 'callout', attr: { 'data-callout': type, 'data-callout-metadata': '', 'data-callout-fold': fold } });
        const title = callout.createDiv('callout-title');
        const icon = title.createDiv('callout-icon');
        const svg = getIcon(CALLOUT_ICONS[type] ?? 'lucide-pencil');
        if (svg) icon.appendChild(svg);
        title.createDiv({ cls: 'callout-title-inner', text: m[3] || type.charAt(0).toUpperCase() + type.slice(1) });
        const content = callout.createDiv('callout-content');
        // `-` folds the callout, `+` keeps it open; either way the title toggles it.
        if (fold) {
            callout.addClass('is-collapsible');
            const chevron = title.createDiv('callout-fold');
            const chevronSvg = getIcon('lucide-chevron-down');
            if (chevronSvg) chevron.appendChild(chevronSvg);
            const setFolded = (folded: boolean) => {
                callout.toggleClass('is-collapsed', folded);
                chevron.toggleClass('is-collapsed', folded);
                content.style.display = folded ? 'none' : '';
            };
            setFolded(fold === '-');
            title.addEventListener('click', () => setFolded(!callout.hasClass('is-collapsed')));
        }
        // The lines after the title line stay a paragraph; the sanitized nodes move, so nothing is parsed twice.
        const br = first.querySelector(':scope > br');
        if (br) {
            const rest = createEl('p');
            while (br.nextSibling) rest.appendChild(br.nextSibling);
            if (rest.firstChild instanceof Text) rest.firstChild.data = rest.firstChild.data.replace(/^\n/, '');
            if (rest.textContent.trim() || rest.firstElementChild) content.appendChild(rest);
        }
        first.remove();
        while (bq.firstChild) content.appendChild(bq.firstChild);
        bq.replaceWith(callout);
    }
    for (const li of el.querySelectorAll('li')) {
        const first = li.firstChild;
        const target = first instanceof Text ? first : first instanceof HTMLParagraphElement && first.firstChild instanceof Text ? first.firstChild : null;
        const m = target ? /^\[(.)\][ \t]/.exec(target.data) : null;
        if (!m || !target) continue;
        target.data = target.data.slice(m[0].length);
        li.addClass('task-list-item');
        li.setAttr('data-task', m[1] ?? ' ');
        if (m[1] !== ' ') li.addClass('is-checked');
        const box = createEl('input', { cls: 'task-list-item-checkbox', type: 'checkbox', attr: { 'data-line': '0' } });
        box.checked = m[1] !== ' ';
        target.parentNode?.insertBefore(box, target);
        li.parentElement?.addClass('contains-task-list');
    }
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const texts: Text[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n instanceof Text) texts.push(n);
    for (const t of texts) {
        const m = BLOCK_ID.exec(t.data);
        if (m && !t.parentElement?.closest('code, pre')) t.data = t.data.slice(0, m.index);
    }
    for (const span of el.querySelectorAll<HTMLElement>('span.math[data-tex]')) {
        const { tex, display } = texOf(span.dataset['tex'] ?? '');
        span.replaceWith(renderMath(tex, display));
    }
    for (const a of el.querySelectorAll<HTMLAnchorElement>('a.internal-link')) {
        const href = a.getAttribute('data-href') ?? '';
        const path = parseLinktext(href).path;
        if (app && path && !app.metadataCache.getFirstLinkpathDest(path, sourcePath)) a.addClass('is-unresolved');
    }
}

const CALLOUT_ICONS: Record<string, string> = {
    note: 'lucide-pencil',
    abstract: 'lucide-clipboard-list',
    summary: 'lucide-clipboard-list',
    info: 'lucide-info',
    todo: 'lucide-check-circle-2',
    tip: 'lucide-flame',
    success: 'lucide-check',
    question: 'lucide-help-circle',
    warning: 'lucide-alert-triangle',
    failure: 'lucide-x',
    danger: 'lucide-zap',
    bug: 'lucide-bug',
    example: 'lucide-list',
    quote: 'lucide-quote',
};

/** Sizes an image embed by the link's text: `100` is its width, `100x80` its width and height. */
function sizeImage(img: HTMLImageElement, alias: string): void {
    const size = /(?:^|\|)(\d+)(?:x(\d+))?$/.exec(alias);
    if (!size) return;
    img.width = Number(size[1]);
    if (size[2]) img.height = Number(size[2]);
}

/** Fills an embed's element (`![[...]]`, its target in `src`): an image becomes an `img`, a note is rendered inside, two deep; the note is rendered again when its file changes. */
async function fillEmbed(app: App, span: HTMLElement, sourcePath: string, component: Component, depth: number): Promise<void> {
    const src = span.getAttribute('src') ?? '';
    const { path, subpath } = parseLinktext(src);
    const file = app.metadataCache.getFirstLinkpathDest(path, sourcePath);
    if (!file) {
        span.addClass('file-embed', 'mod-empty', 'is-loaded');
        span.createDiv({ cls: 'file-embed-title', text: `"${path}" could not be found.` });
        return;
    }
    if (IMAGE_EXTENSIONS.has(file.extension)) {
        span.addClass('media-embed', 'image-embed', 'is-loaded');
        const alt = span.getAttribute('alt') ?? '';
        sizeImage(span.createEl('img', { attr: { src: app.vault.getResourcePath(file), alt } }), alt);
    } else if (file.extension === 'md' && depth < 2) {
        span.addClass('markdown-embed', 'inline-embed', 'is-loaded');
        const content = span.createDiv('markdown-embed-content').createDiv('markdown-preview-view markdown-rendered');
        const open = span.createDiv('markdown-embed-link clickable-icon');
        setIcon(open, 'lucide-link');
        setTooltip(open, 'Open link');
        open.addEventListener('click', evt => void app.workspace.openLinkText(src, sourcePath, Keymap.isModEvent(evt)).catch((e: unknown) => console.error(e)));
        let shown: Component | null = null;
        const draw = async () => {
            if (shown) component.removeChild(shown);
            shown = component.addChild(new Component());
            let text = await app.vault.cachedRead(file);
            if (subpath) text = text.slice(...(subpathRange(text, subpath) ?? [0, 0]));
            content.empty();
            await renderMarkdownInto(app, text, content, file.path, shown, { depth: depth + 1 });
        };
        component.registerEvent(app.vault.on('modify', f => void (f === file && draw().catch((e: unknown) => console.error(e)))));
        await draw();
    } else if (file.extension !== 'md' && app.embedRegistry.isExtensionRegistered(file.extension)) {
        span.addClass('is-loaded');
        const creator = app.embedRegistry.getEmbedCreator(file);
        const embed = creator?.({ app, containerEl: span, linktext: src, sourcePath, depth }, file, subpath);
        if (embed) {
            component.addChild(embed);
            await embed.loadFile?.();
        }
    } else {
        span.addClass('file-embed', 'is-loaded');
        span.createDiv({ cls: 'file-embed-title', text: file.name });
    }
}

async function fillEmbeds(app: App, el: HTMLElement, sourcePath: string, component: Component, depth: number): Promise<void> {
    await Promise.all([...el.querySelectorAll<HTMLElement>('span.internal-embed')].map(span => fillEmbed(app, span, sourcePath, component, depth)));
}

/** Renders `markdown` without blocks (an embed, an image, a link) into `el`; resolves when its embeds are filled. */
export async function renderInlineInto(app: App, markdown: string, el: HTMLElement, sourcePath: string, component: Component): Promise<void> {
    el.replaceChildren(sanitizeNote(markdownIt().renderInline(markdown)));
    finishSection(app, el, sourcePath);
    await fillEmbeds(app, el, sourcePath, component, 0);
}

/** Where the part of a note a `#heading` or `#^block` subpath names starts and ends, without its last line break; null when the note has none. */
export function subpathRange(text: string, subpath: string): [from: number, to: number] | null {
    const found = resolveSubpath(parseMetadata(text), subpath);
    if (!found) return null;
    const end = found.end ? found.end.offset : text.length;
    return [found.start.offset, end > found.start.offset && text[end - 1] === '\n' ? end - 1 : end];
}

function sectionTag(section: SectionCache): string {
    return section.type;
}

export interface RenderOptions {
    /** How many embeds deep this is. */
    depth?: number;
    /** Puts the sections' contents directly in `el` once post-processors have run, as `MarkdownRenderer.render` does: plugins move a rendered `p`'s children next to it and need it to be `el`'s child. */
    flat?: boolean;
    /** For Markdown that is part of a note: the note's front matter, and its text and the line the part starts on now. */
    within?: { frontmatter: Record<string, unknown> | null; now(): { text: string; line: number } };
}

/** Renders `markdown` into `el` as Obsidian's reading view does, one `div` per section, running post-processors; resolves when they finish. */
export async function renderMarkdownInto(
    app: App | null,
    markdown: string,
    el: HTMLElement,
    sourcePath: string,
    component: Component,
    { depth = 0, flat = false, within }: RenderOptions = {},
): Promise<void> {
    const md = markdownIt();
    const cache = parseMetadata(markdown);
    const frontmatter = within ? within.frontmatter : (cache.frontmatter ?? null);
    const lines = markdown.split('\n');
    const sections = (cache.sections ?? []).filter(s => s.type !== 'yaml');
    const docId = Math.random().toString(36).slice(2);
    const sectionInfo = new WeakMap<HTMLElement, MarkdownSectionInformation>();
    const ctxFor = (): MarkdownPostProcessorContext => ({
        docId,
        sourcePath,
        frontmatter,
        addChild: (child: Component) => component.addChild(child),
        getSectionInfo: (target: HTMLElement) => {
            for (let e: HTMLElement | null = target; e; e = e.parentElement) {
                const info = sectionInfo.get(e);
                if (!info) continue;
                if (!within) return info;
                const { text, line } = within.now();
                return { text, lineStart: info.lineStart + line, lineEnd: info.lineEnd + line };
            }
            return null;
        },
    });
    // Footnotes are numbered by their first reference and listed after the last section, where the index puts the
    // two empty sections a note with footnotes ends with.
    const footnotes = new Map<string, number>();
    for (const ref of cache.footnoteRefs ?? []) if (!footnotes.has(ref.id)) footnotes.set(ref.id, footnotes.size + 1);
    const definitions = new Map<string, string>();
    for (const f of cache.footnotes ?? []) {
        definitions.set(f.id, markdown.slice(f.position.start.offset, f.position.end.offset).replace(/^\[\^[^\]]+\]:[ \t]*/, ''));
    }
    const env = { footnotes };
    const pending: Promise<unknown>[] = [];
    // A single section goes straight into the element: Buttons reads what it renders before this resolves.
    const direct = flat && sections.length === 1 && !el.hasChildNodes();
    for (const section of sections) {
        const from = section.position.start.line;
        const to = section.position.end.line;
        const text = lines.slice(from, to + 1).join('\n');
        if (section.type === 'footnoteDefinition' || section.type === 'text') continue;
        if (section.type === 'paragraph' && section !== sections[0] && OWN_LINE_ID.test(text)) continue;
        if (section.type === 'element') {
            if (!footnotes.size) continue;
            const list = el.createDiv('el-section').createEl('section', { cls: 'footnotes' });
            list.createEl('hr', { cls: 'footnotes-sep' });
            const ol = list.createEl('ol', { cls: 'footnotes-list' });
            for (const [id, n] of footnotes) {
                const li = ol.createEl('li', { cls: 'footnote-item', attr: { id: `fn-${n}`, 'data-footnote-id': `fn-${n}` } });
                li.replaceChildren(sanitizeNote(md.renderInline(definitions.get(id) ?? '', env)));
                li.createEl('a', { cls: 'footnote-backref footnote-link', href: `#fnref-${n}`, text: '↩︎' });
                finishSection(app, li, sourcePath);
            }
            continue;
        }
        const div = direct ? el : el.createDiv();
        const setClass = (cls: string) => {
            if (!direct) div.className = cls;
        };
        sectionInfo.set(div, { text: markdown, lineStart: from, lineEnd: to });
        const fence = section.type === 'code' ? /^(\s*)(`{3,}|~{3,})[ \t]*([^\s`]*)[^\n]*\n([\s\S]*?)(?:\n\s*\2[`~]*\s*)?$/.exec(text) : null;
        const lang = fence?.[3] ?? '';
        const registered = lang ? MarkdownPreviewRenderer.codeBlockProcessors.get(lang) : undefined;
        const processor = registered ?? (lang === 'mermaid' ? renderMermaid : undefined);
        if (fence && processor) {
            setClass('el-pre');
            const block = div.createDiv(`block-language-${lang}`);
            try {
                const r = processor(fence[4] ?? '', block, ctxFor());
                if (r instanceof Promise) pending.push(r.catch((e: unknown) => console.error(e)));
            } catch (e) {
                console.error(e);
            }
            continue;
        }
        if (section.type === 'math') {
            setClass('el-div');
            div.appendChild(renderMath(text.replace(/^\s*\$\$|\$\$\s*$/g, ''), true));
        } else {
            div.replaceChildren(sanitizeNote(md.render(text, env).trimEnd()));
            const first = div.firstElementChild;
            setClass(`el-${first ? first.tagName.toLowerCase() : sectionTag(section)}`);
            finishSection(app, div, sourcePath);
            if (div.querySelector('.callout')) setClass('el-div');
        }
        if (app) pending.push(fillEmbeds(app, div, sourcePath, component, depth));
        const processors = MarkdownPreviewRenderer.postProcessors.toSorted((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
        for (const pp of processors) {
            try {
                const r = pp(div, ctxFor());
                if (r instanceof Promise) pending.push(r.catch((e: unknown) => console.error(e)));
            } catch (e) {
                console.error(e);
            }
        }
    }
    await Promise.all(pending);
    if (flat) for (const div of el.querySelectorAll<HTMLElement>(':scope > div')) if (sectionInfo.has(div) || div.hasClass('el-section')) div.replaceWith(...div.childNodes);
}

/** Obsidian's MarkdownRenderer: renders Markdown into an element for plugins. */
export class MarkdownRenderer extends MarkdownRenderChild {
    app: App;

    constructor(app: App, containerEl: HTMLElement) {
        super(containerEl);
        this.app = app;
    }

    /** Renders `markdown` into `el`; links resolve from `sourcePath`; children attach to `component`. */
    static render(app: App, markdown: string, el: HTMLElement, sourcePath: string, component: Component): Promise<void> {
        return renderMarkdownInto(app, markdown, el, sourcePath, component, { flat: true });
    }

    /** The older form of render, without the app. */
    static renderMarkdown(markdown: string, el: HTMLElement, sourcePath: string, component: Component): Promise<void> {
        return renderMarkdownInto(MarkdownRenderer.defaultApp, markdown, el, sourcePath, component, { flat: true });
    }

    /** The app the engine runs, for renderMarkdown. */
    static defaultApp: App | null = null;
}

/** Whether a file is shown by the Markdown view. */
export function isMarkdownFile(file: unknown): file is TFile {
    return file instanceof TFile && file.extension === 'md';
}

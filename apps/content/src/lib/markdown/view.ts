import type { FileContents, SourcePoint } from '@yukibana/papers-frame-protocol';
import { isOpenableUrl } from '@yukibana/papers-frame-protocol';
import DOMPurify from 'dompurify';
import { highlightKnown, highlightLater } from './highlight.ts';
import { renderMarkdown } from './render.ts';
import { webImagePath } from '#lib/web-image.ts';

// A style attribute stays only where Markdown writes one: a table column's alignment.
DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
    if (data.attrName === 'style') data.keepAttr = (node.nodeName === 'TH' || node.nodeName === 'TD') && /^text-align:(left|right|center)$/.test(data.attrValue);
});

/** What the Markdown view tells the frame. */
export interface MarkdownEvents {
    /** A click on the rendered text: its source, to the character where it can be placed. */
    jump(at: SourcePoint, word: string | null): void;
    /** Ctrl+click on a web link. Only addresses `isOpenableUrl` accepts. */
    open(url: string): void;
}

/** How long after the last change the view renders again (ms). */
const DEBOUNCE_MS = 60;

/** Image types by extension, for the project's images shown from their bytes. */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
};

type Katex = typeof import('katex').default;
type Mermaid = typeof import('mermaid').default;

let katex: Promise<Katex> | null = null;
function loadKatex(): Promise<Katex> {
    katex ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([m]) => m.default);
    return katex;
}

let mermaid: Promise<Mermaid> | null = null;
function loadMermaid(): Promise<Mermaid> {
    mermaid ??= import('mermaid').then(m => m.default);
    return mermaid;
}

/** The path `src` names, relative to the folder of `from` (a project path), or null when it names no project file (a
 *  web address, a data URL, a path out of the project). A leading `/` is the project's root, as on GitHub. */
export function projectPath(from: string, src: string): string | null {
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) return null;
    let path = src.replace(/[?#].*$/, '');
    try {
        path = decodeURIComponent(path);
    } catch {
        return null;
    }
    if (path === '') return null;
    const parts = path.startsWith('/') ? [] : from.split('/').slice(0, -1);
    for (const part of path.split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') {
            if (parts.length === 0) return null;
            parts.pop();
        } else parts.push(part);
    }
    return parts.join('/');
}

/** The Markdown preview: one project file, rendered, sanitised and typeset (maths with KaTeX, diagrams with Mermaid,
 *  code with Shiki) in `element`, again shortly after each change. Blocks know their source lines, so the view follows
 *  the editor's cursor and a click goes to its source, as the PDF preview does. */
export class MarkdownView {
    readonly #element: HTMLElement;
    readonly #events: MarkdownEvents;
    #file: string | null = null;
    #files: ReadonlyMap<string, FileContents> = new Map();
    #dark = false;
    #timer = 0;
    /** Counts renders: work for an older one is dropped. */
    #generation = 0;
    #pendingReveal: { at: SourcePoint; mode: 'follow' | 'jump' | 'stay' } | null = null;
    /** Where each file was scrolled to, for coming back to it. */
    readonly #scrolled = new Map<string, number>();
    /** Object URLs of the project's images, by path, with the bytes they show. */
    readonly #images = new Map<string, { bytes: FileContents; url: string }>();
    /** Mermaid's pictures by theme and source; the last picture of each diagram (by its place) while a new one is made
     *  or its source does not parse. */
    readonly #diagrams = new Map<string, string>();
    #lastDiagrams: string[] = [];
    #diagramIds = 0;
    #mermaidTheme: boolean | null = null;
    /** Mermaid draws one diagram at a time. */
    #drawing: Promise<void> = Promise.resolve();

    /** Precondition: `element` is an empty element that scrolls vertically, hidden until a file is shown. */
    constructor(element: HTMLElement, events: MarkdownEvents) {
        this.#element = element;
        this.#events = events;
        element.addEventListener('click', this.#onClick);
    }

    /** The file shown, or null when the view is hidden. */
    get file(): string | null {
        return this.#file;
    }

    /** Shows `file` of `files` (null: hides the view). */
    show(file: string | null, files: ReadonlyMap<string, FileContents>): void {
        this.#files = files;
        if (file === this.#file) return;
        if (this.#file !== null) this.#scrolled.set(this.#file, this.#element.scrollTop);
        this.#file = file;
        this.#lastDiagrams = [];
        this.#element.hidden = file === null;
        if (file === null) {
            clearTimeout(this.#timer);
            this.#generation++;
            this.#element.replaceChildren();
            return;
        }
        void this.#render(this.#scrolled.get(file) ?? 0);
    }

    /** The project's files changed: renders again, soon, if the shown file or anything it shows did. */
    changed(files: ReadonlyMap<string, FileContents>, paths: readonly string[]): void {
        this.#files = files;
        const file = this.#file;
        if (file === null) return;
        const images = new Set(this.#images.keys());
        if (!paths.some(p => p === file || images.has(p))) return;
        clearTimeout(this.#timer);
        this.#timer = window.setTimeout(() => void this.#render(null), DEBOUNCE_MS);
    }

    setDark(dark: boolean): void {
        if (dark === this.#dark) return;
        this.#dark = dark;
        if (this.#file !== null && this.#element.querySelector('.md-mermaid') !== null) void this.#render(null);
    }

    async #render(scrollTop: number | null): Promise<void> {
        const file = this.#file;
        const text = file === null ? undefined : this.#files.get(file);
        if (file === null || text === undefined) return;
        const generation = ++this.#generation;
        const source = typeof text === 'string' ? text : new TextDecoder().decode(text);
        const body = document.createElement('article');
        body.className = 'md-body';
        body.append(
            DOMPurify.sanitize(renderMarkdown(source), {
                RETURN_DOM_FRAGMENT: true,
                // The document's HTML changes only itself: no styles (but a table column's alignment), forms or frames.
                FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'iframe', 'frame', 'object', 'embed'],
            }),
        );
        this.#images.forEach((image, path) => {
            if (this.#files.get(path) !== image.bytes) {
                URL.revokeObjectURL(image.url);
                this.#images.delete(path);
            }
        });
        // A <picture>'s other sources would load from the web directly: its <img> stands for it.
        for (const other of body.querySelectorAll('picture > source')) other.remove();
        for (const img of body.querySelectorAll('img')) this.#placeImage(file, img);
        const maths = [...body.querySelectorAll<HTMLElement>('.md-math')];
        if (maths.length > 0) {
            const k = await loadKatex();
            if (generation !== this.#generation) return;
            for (const el of maths) {
                k.render(el.textContent ?? '', el, {
                    displayMode: el.classList.contains('md-math-display'),
                    throwOnError: false,
                    strict: 'ignore',
                    trust: false,
                    output: 'htmlAndMathml',
                });
            }
        }
        const highlightMore = highlightKnown(body);
        const diagrams = this.#placeDiagrams(body);

        this.#element.replaceChildren(body);
        if (scrollTop !== null) this.#element.scrollTop = scrollTop;
        this.#revealPending();
        if (highlightMore) void highlightLater(body);
        if (diagrams.length > 0) void this.#drawDiagrams(generation, diagrams);
    }

    /** Points a project image at its bytes, and a web image at this origin's copy of it (`#lib/web-image.ts`). */
    #placeImage(file: string, img: HTMLImageElement): void {
        const src = img.getAttribute('src') ?? '';
        img.removeAttribute('srcset');
        img.referrerPolicy = 'no-referrer';
        const path = projectPath(file, src);
        if (path === null) {
            if (src.startsWith('data:image/')) return;
            const web = webImagePath(src);
            if (web === null) {
                img.removeAttribute('src');
                img.classList.add('md-missing');
            } else img.src = web;
            return;
        }
        const bytes = this.#files.get(path);
        const type = IMAGE_TYPES[path.split('.').pop()?.toLowerCase() ?? ''];
        if (bytes === undefined || type === undefined) {
            img.removeAttribute('src');
            img.classList.add('md-missing');
            return;
        }
        let image = this.#images.get(path);
        if (image === undefined) {
            const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
            image = { bytes, url: URL.createObjectURL(new Blob([data.slice()], { type })) };
            this.#images.set(path, image);
        }
        img.src = image.url;
    }

    /** The diagrams under `body`, each shown as its known picture, or the last one it had (until the new one is made),
     *  and the ones still to draw. */
    #placeDiagrams(body: HTMLElement): { el: HTMLElement; source: string; index: number }[] {
        const todo: { el: HTMLElement; source: string; index: number }[] = [];
        const theme = this.#dark ? 'dark' : 'light';
        body.querySelectorAll<HTMLElement>('.md-mermaid').forEach((el, index) => {
            const source = el.textContent ?? '';
            const known = this.#diagrams.get(`${theme}\n${source}`);
            if (known !== undefined) {
                el.innerHTML = known;
                this.#lastDiagrams[index] = known;
                return;
            }
            // Until it is drawn: its last picture, dimmed, or else its source.
            const last = this.#lastDiagrams[index];
            if (last !== undefined) el.innerHTML = last;
            el.classList.add(last === undefined ? 'is-source' : 'is-stale');
            todo.push({ el, source, index });
        });
        return todo;
    }

    /** Draws the diagrams Mermaid has not drawn yet, one by one, unless a newer render came. A diagram that does not
     *  parse keeps its last picture, dimmed, with Mermaid's message under it. */
    async #drawDiagrams(generation: number, todo: readonly { el: HTMLElement; source: string; index: number }[]): Promise<void> {
        const m = await loadMermaid();
        const run = async (): Promise<void> => {
            if (this.#mermaidTheme !== this.#dark) {
                this.#mermaidTheme = this.#dark;
                m.initialize({ startOnLoad: false, securityLevel: 'strict', theme: this.#dark ? 'dark' : 'default', fontFamily: 'var(--yk-font-family-body)' });
            }
            const theme = this.#dark ? 'dark' : 'light';
            for (const d of todo) {
                if (generation !== this.#generation) return;
                const id = `md-mermaid-${++this.#diagramIds}`;
                try {
                    const { svg } = await m.render(id, d.source);
                    if (this.#diagrams.size > 100) this.#diagrams.clear();
                    this.#diagrams.set(`${theme}\n${d.source}`, svg);
                    this.#lastDiagrams[d.index] = svg;
                    if (generation !== this.#generation) return;
                    d.el.classList.remove('is-stale', 'is-source');
                    d.el.innerHTML = svg;
                } catch (e) {
                    // Mermaid leaves its scratch element behind when a diagram fails.
                    document.getElementById(`d${id}`)?.remove();
                    if (generation !== this.#generation) return;
                    const error = document.createElement('pre');
                    error.className = 'md-mermaid-error';
                    error.textContent = e instanceof Error ? e.message : String(e);
                    d.el.append(error);
                }
            }
        };
        const next = this.#drawing.then(run);
        this.#drawing = next.catch(() => undefined);
        await next;
    }

    // --- following the source ------------------------------------------------------------------------------------

    /** The blocks with source lines, in document order. */
    #blocks(): HTMLElement[] {
        return [...this.#element.querySelectorAll<HTMLElement>('[data-line]')];
    }

    /** The innermost block whose lines hold `line`, or else the last block before it; with its first and last line. */
    #blockAt(line: number): { el: HTMLElement; start: number; end: number } | null {
        let best: { el: HTMLElement; start: number; end: number } | null = null;
        for (const el of this.#blocks()) {
            const start = Number(el.dataset['line']);
            const end = Number(el.dataset['end'] ?? start);
            if (start > line) break;
            if (end >= line || best === null || best.end < line) best = { el, start, end };
        }
        return best;
    }

    /** Shows the source position `at` (`follow`: only when it is out of view; `jump`: always, with a flash; `stay`:
     *  not at all). Positions in other files are not this view's. */
    reveal(at: SourcePoint, mode: 'follow' | 'jump' | 'stay'): void {
        if (at.file !== this.#file || mode === 'stay') return;
        this.#pendingReveal = { at, mode };
        if (this.#element.firstChild !== null) this.#revealPending();
    }

    #revealPending(): void {
        const pending = this.#pendingReveal;
        this.#pendingReveal = null;
        if (pending === null) return;
        const block = this.#blockAt(pending.at.line);
        if (block === null) return;
        const view = this.#element.getBoundingClientRect();
        const box = block.el.getBoundingClientRect();
        // Within a block of several lines, as far down as the line is.
        const share = block.end > block.start ? Math.min(1, Math.max(0, (pending.at.line - block.start) / (block.end - block.start + 1))) : 0;
        const y = box.top - view.top + share * box.height;
        const margin = Math.min(48, view.height / 6);
        if (pending.mode === 'follow' && y >= margin && y <= view.height - margin) return;
        this.#element.scrollTo({ top: this.#element.scrollTop + y - view.height / 3, behavior: pending.mode === 'jump' ? 'instant' : 'smooth' });
        if (pending.mode === 'jump') {
            block.el.classList.remove('md-flash');
            // Reading the layout restarts the animation; the read is the point, not its value.
            // oxlint-disable-next-line typescript/no-meaningless-void-operator
            void block.el.offsetWidth;
            block.el.classList.add('md-flash');
        }
    }

    /** The source line in the middle of the view, or null when nothing is shown. */
    centre(): SourcePoint | null {
        if (this.#file === null) return null;
        const view = this.#element.getBoundingClientRect();
        const middle = view.top + view.height / 2;
        let best: { el: HTMLElement; start: number; end: number } | null = null;
        for (const el of this.#blocks()) {
            const box = el.getBoundingClientRect();
            if (box.top > middle) break;
            if (box.bottom >= middle || best === null) best = { el, start: Number(el.dataset['line']), end: Number(el.dataset['end']) };
        }
        if (best === null) return null;
        const box = best.el.getBoundingClientRect();
        const share = box.height > 0 ? Math.min(1, Math.max(0, (middle - box.top) / box.height)) : 0;
        return { file: this.#file, line: Math.min(best.end, best.start + Math.floor(share * (best.end - best.start + 1))) };
    }

    // --- clicks ----------------------------------------------------------------------------------------------------

    /** A click goes to its source, as in the PDF; Ctrl (⌘) with a click follows a link. A click that ends a selection
     *  does neither. */
    #onClick = (e: MouseEvent): void => {
        const file = this.#file;
        if (file === null || e.button !== 0) return;
        const link = e.target instanceof Element ? e.target.closest('a[href]') : null;
        if (link !== null) e.preventDefault();
        if (link !== null && (e.ctrlKey || e.metaKey)) return this.#follow(file, link.getAttribute('href') ?? '');
        if (!(document.getSelection()?.isCollapsed ?? true)) return;
        const at = this.#sourceAt(e.clientX, e.clientY);
        if (at !== null) this.#events.jump(at.point, at.word);
    };

    /** Follows a link of the document: a web address opens in a new tab, `#name` scrolls to it here, and a project file
     *  opens in the editor. */
    #follow(file: string, href: string): void {
        if (href.startsWith('#')) {
            let id = href.slice(1);
            try {
                id = decodeURIComponent(id);
            } catch {
                // As written.
            }
            const target = [...this.#element.querySelectorAll<HTMLElement>('[id]')].find(el => el.id === id || el.id === `user-content-${id}`);
            target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
            return;
        }
        const path = projectPath(file, href);
        if (path !== null) {
            if (this.#files.has(path)) this.#events.jump({ file: path, line: 1 }, null);
            return;
        }
        if (isOpenableUrl(href)) this.#events.open(href);
    }

    /** The source position of the text at the point (`x`, `y`): the block's lines, narrowed to the clicked word's place
     *  in its source where that word can be found there. */
    #sourceAt(x: number, y: number): { point: SourcePoint; word: string | null } | null {
        const file = this.#file;
        const hit = document.elementFromPoint(x, y);
        const block = hit?.closest<HTMLElement>('[data-line]');
        if (file === null || !block || !this.#element.contains(block)) return null;
        const start = Number(block.dataset['line']);
        const end = Number(block.dataset['end'] ?? start);
        const point = { file, line: start };
        const caret = caretAt(x, y);
        if (caret === null || !block.contains(caret.node) || caret.node.nodeType !== Node.TEXT_NODE) return { point, word: null };
        const text = caret.node.textContent ?? '';
        const word = wordAround(text, caret.offset);
        if (word === null) return { point, word: null };
        // Which time the word appears in the block, up to the click, is the time it appears in the source.
        const before = document.createRange();
        before.setStart(block, 0);
        before.setEnd(caret.node, word.start);
        const nth = occurrences(before.toString(), word.text).length;
        const contents = this.#files.get(file);
        const source = typeof contents === 'string' ? contents : '';
        const lines = source.split('\n').slice(start - 1, end);
        const found: { line: number; column: number }[] = [];
        lines.forEach((l, i) => {
            for (const c of occurrences(l, word.text)) found.push({ line: start + i, column: c + 1 });
        });
        const place = found[nth] ?? found[0];
        return { point: place === undefined ? point : { file, line: place.line, column: place.column }, word: word.text };
    }

    dispose(): void {
        clearTimeout(this.#timer);
        this.#element.removeEventListener('click', this.#onClick);
        for (const image of this.#images.values()) URL.revokeObjectURL(image.url);
        this.#images.clear();
    }
}

/** The text node and offset under the point, where the browser can tell. */
function caretAt(x: number, y: number): { node: Node; offset: number } | null {
    const p = document.caretPositionFromPoint?.(x, y);
    if (p) return { node: p.offsetNode, offset: p.offset };
    return null;
}

const WORD = /[\p{L}\p{M}\p{N}_]/u;

/** The word (letters, digits) at `offset` in `text`, or null when there is none there. */
export function wordAround(text: string, offset: number): { text: string; start: number } | null {
    let a = offset;
    let b = offset;
    while (a > 0 && WORD.test(text.charAt(a - 1))) a--;
    while (b < text.length && WORD.test(text.charAt(b))) b++;
    return b > a ? { text: text.slice(a, b), start: a } : null;
}

/** Where `word` appears as a whole word in `text` (offsets, in order). */
export function occurrences(text: string, word: string): number[] {
    const out: number[] = [];
    for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) {
        if (!WORD.test(text.charAt(i - 1)) && !WORD.test(text.charAt(i + word.length))) out.push(i);
    }
    return out;
}

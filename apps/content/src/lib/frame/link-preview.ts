import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { SourcePoint } from '@yukibana/papers-frame-protocol';
import {
    captionOf,
    citationKey,
    destPoint,
    findEntry,
    floatRun,
    inkColumns,
    isCaption,
    inkRows,
    inkRun,
    inkSpan,
    textRows,
    keyAt,
    kindOfName,
    openable,
    type Entry,
    type PageLink,
    type Place,
    type TargetKind,
} from '#lib/links.ts';
import type { Rect } from '#lib/rects.ts';

/** What the link previews need of the viewer. */
export interface LinkHost {
    /** The shown build's document, or null. */
    doc(): PDFDocumentProxy | null;
    /** Page `n` (from 1) of the shown build. */
    page(n: number): PDFPageProxy | null;
    /** The sources (path → text). */
    sources(): ReadonlyMap<string, string>;
    /** The source of the point (`x`, `y`) of page `n`, in PDF points from its top-left: to the column where known. */
    sourceAt(n: number, x: number, y: number): { file: string; line: number; column: number | null } | null;
    /** The text the link shows. */
    linkText(n: number, box: Rect): string;
    /** Go to this source position (a click on a source preview). */
    jump(at: SourcePoint): void;
    /** Open a web address, through the app (the frame may not open windows). */
    open(url: string): void;
    /** Follow the link: show what it points to in the preview. */
    follow(link: PageLink, n: number): void;
    /** The preview's scale: CSS pixels per PDF point. */
    scale(): number;
}

/** How previews look: the variations the lab compares. */
export interface PreviewOptions {
    /** `bar`: the picture over a bar with the page and a Source button; `corner`: the picture alone, the button in its
     *  corner; `context`: the whole target page small beside the picture, the target marked on it. */
    readonly layout: 'bar' | 'corner' | 'context';
    /** How much of a section's beginning shows, in PDF points: about 4, 9 or 16 lines. */
    readonly length: 'short' | 'medium' | 'long';
    /** Whether "page n" shows (never for a citation). */
    readonly page: boolean;
    /** A cited work: authors, title and venue on lines of their own (`card`), as one reference line (`line`), or title
     *  and a short byline (`compact`). */
    readonly citation: 'card' | 'line' | 'compact';
    /** The picture fitted to the card (`fit`) or at the preview's own scale (`page`). */
    readonly size: 'fit' | 'page';
}

export const DEFAULT_OPTIONS: PreviewOptions = { layout: 'bar', length: 'medium', page: false, citation: 'card', size: 'fit' };

const LENGTH: Record<PreviewOptions['length'], number> = { short: 60, medium: 130, long: 230 };

/** What a link points to, worked out once per link. */
export interface Target {
    readonly place: Place;
    readonly kind: TargetKind;
    /** The cited entry, for a citation whose entry is in the sources. */
    readonly entry: Entry | null;
    /** The link's own text ("Figure 2", "2"), which names the float it points to. */
    readonly label: string;
}

/** Whether `v` is a reference to an object of the PDF, as PDF.js gives a destination's page. */
function isRef(v: unknown): v is { num: number; gen: number } {
    return typeof v === 'object' && v !== null && 'num' in v && 'gen' in v && typeof v.num === 'number' && typeof v.gen === 'number';
}

/** Device pixels per PDF point that pages are drawn at for previews. */
const RENDER = 2;
const PT = RENDER;
/** Milliseconds the pointer rests on a link before its preview shows, as for comments; and how long the preview
 *  stays after the pointer leaves the link and the preview. */
const SHOW_MS = 300;
const HIDE_MS = 220;
/** The widest and tallest a preview's picture is shown, in CSS pixels. */
const MAX_W = 400;
const MAX_H = 320;

interface Drawn {
    readonly canvas: HTMLCanvasElement;
    readonly data: ImageData;
    /** The boxes of the page's text lines, in its pixels. */
    readonly text: readonly Rect[];
    /** Those that start a float's caption, with their text. */
    readonly captions: readonly (Rect & { readonly text: string })[];
}

/** A region of a page, in PDF points from its top-left. */
interface Region extends Rect {
    readonly page: number;
}

/** The previews of the links of the shown build, in a card over the preview, and the regions links point to. One
 *  per viewer; `reset` with each new build. */
export class LinkPreviews {
    readonly #host: LinkHost;
    readonly #card: HTMLDivElement;
    #pages = new Map<number, Promise<Drawn | null>>();
    #targets = new Map<PageLink, Promise<Target | null>>();
    #showTimer = 0;
    #hideTimer = 0;
    /** The link whose preview shows, or is being made. */
    #current: PageLink | null = null;
    /** How previews look; the lab changes it. */
    options: PreviewOptions = DEFAULT_OPTIONS;
    /** Bumped by every show and hide: a preview drawn for an older one is dropped. */
    #turn = 0;

    constructor(host: LinkHost) {
        this.#host = host;
        this.#card = document.createElement('div');
        this.#card.className = 'pv-link-card';
        this.#card.hidden = true;
        this.#card.addEventListener('pointerenter', () => clearTimeout(this.#hideTimer));
        this.#card.addEventListener('pointerleave', () => this.leave());
        document.body.append(this.#card);
    }

    /** Forgets the pages and targets of the build before. */
    reset(): void {
        this.#pages = new Map();
        this.#targets = new Map();
        this.hideNow();
    }

    /** What `link` (on page `n`) points to; null for a web link or one that goes nowhere. */
    target(link: PageLink, n: number): Promise<Target | null> {
        let t = this.#targets.get(link);
        if (t === undefined) {
            t = this.#resolve(link, n).catch(() => null);
            this.#targets.set(link, t);
        }
        return t;
    }

    async #resolve(link: PageLink, n: number): Promise<Target | null> {
        const doc = this.#host.doc();
        if (doc === null || link.dest === null) return null;
        const name = typeof link.dest === 'string' ? link.dest : null;
        const dest = typeof link.dest === 'string' ? await doc.getDestination(link.dest) : link.dest;
        if (dest === null || dest.length < 2) return null;
        const ref = dest[0];
        const index = typeof ref === 'number' ? ref : isRef(ref) ? await doc.getPageIndex(ref) : -1;
        const proxy = this.#host.page(index + 1);
        if (proxy === null) return null;
        const p = destPoint(dest);
        const vp = proxy.getViewport({ scale: 1 });
        const [x, y] = vp.convertToViewportPoint(p.x ?? 0, p.y ?? vp.viewBox[3] ?? 0);
        const place: Place = { page: index + 1, x: p.x === null ? null : (x ?? null), y: p.y === null ? null : (y ?? null), name };
        let kind = kindOfName(name);
        // The citation's entry: from hyperref's name, else from the source the link was made from (Typst's `@key`).
        let key = citationKey(name);
        if (key === null && (kind === 'other' || kind === 'citation')) {
            const at = this.#host.sourceAt(n, link.box.x + link.box.width / 2, link.box.y + link.box.height / 2);
            const line = at === null ? undefined : this.#host.sources().get(at.file)?.split('\n')[at.line - 1];
            if (at !== null && line !== undefined) key = keyAt(line, at.column ?? 0);
        }
        const entry = key === null ? null : findEntry(this.#host.sources(), key);
        if (entry !== null) kind = 'citation';
        const text = this.#host.linkText(n, link.box).trim();
        if (kind === 'other') {
            if (/^(?:Figure|Fig\.|Table|Tab\.|Listing|Algorithm|Abbildung|Tabelle|Figura|Tableau)\b/i.test(text)) kind = 'figure';
            else if (/^(?:Section|Sect?\.|Chapter|Appendix|Part|§|Abschnitt|Kapitel)/i.test(text)) kind = 'section';
            else if (/^(?:Equation|Eq\.|\(\d)/i.test(text)) kind = 'equation';
        }
        return { place, kind, entry, label: text };
    }

    /** Page `n` drawn for previews, with its pixels. */
    #drawn(n: number): Promise<Drawn | null> {
        let d = this.#pages.get(n);
        if (d === undefined) {
            d = (async (): Promise<Drawn | null> => {
                const proxy = this.#host.page(n);
                if (proxy === null) return null;
                const vp = proxy.getViewport({ scale: RENDER });
                const canvas = document.createElement('canvas');
                canvas.width = Math.ceil(vp.width);
                canvas.height = Math.ceil(vp.height);
                await proxy.render({ canvas, viewport: vp }).promise;
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                if (ctx === null) return null;
                const text: Rect[] = [];
                const captions: (Rect & { text: string })[] = [];
                for (const item of (await proxy.getTextContent()).items) {
                    if (!('str' in item) || item.str.trim() === '') continue;
                    const [, , , , e, f]: unknown[] = item.transform;
                    if (typeof e !== 'number' || typeof f !== 'number') continue;
                    const [x, base]: number[] = vp.convertToViewportPoint(e, f);
                    if (x === undefined || base === undefined) continue;
                    // A line's glyphs reach about 0.75 of its size above the baseline and 0.25 below.
                    const size = item.height * RENDER;
                    const box = { x, y: base - size * 0.75, width: item.width * RENDER, height: size };
                    text.push(box);
                    if (isCaption(item.str)) captions.push({ ...box, text: item.str });
                }
                return { canvas, data: ctx.getImageData(0, 0, canvas.width, canvas.height), text, captions };
            })().catch(() => null);
            this.#pages.set(n, d);
        }
        return d;
    }

    /** The region `target` points to, shown as `as` (`page`: the beginning of what is there; `figure`: the whole float
     *  around the destination), found from the ink on the page: the text column the destination is in, and the rows
     *  of ink from it on that no wide gap breaks. Null when the page has no ink near it. */
    async region(target: Target, as: 'page' | 'figure', length = LENGTH[this.options.length]): Promise<Region | null> {
        const d = await this.#drawn(target.place.page);
        if (d === null) return null;
        const { width: w, height: h, data } = d.data;
        const y = (target.place.y ?? 0) * PT;
        const x = target.place.x === null ? w / 2 : target.place.x * PT;
        // The column: the ink near the destination, joined across word gaps but not across a column gap.
        // An equation's column: the paragraph around it is as wide as the column, the display alone is not.
        // A float's too: it may be narrower than the column (a centred table), its caption wider than its picture.
        const band = as === 'figure' || target.kind === 'equation' ? [y - 150 * PT, y + 150 * PT] : [y, y + 120 * PT];
        let span = inkSpan(inkColumns(data, w, h, band[0] ?? 0, band[1] ?? 0), x, 9 * PT);
        if (span === null) return null;
        const rows = inkRows(data, w, h, span.first, span.last + 1);
        const kind = target.kind;
        let run: { first: number; last: number } | null;
        // The first ink at or below the destination: hyperref's sit a line above what they mark.
        // The first ink of what the destination marks: at or below it (hyperref's sit a line above what they mark),
        // past the end of ink that began above it (the descenders of a heading over a bibliography's first entry).
        const start = (): number => {
            let first = Math.max(0, Math.round(y));
            if (rows[first] === true && rows[Math.max(0, first - 2 * PT)] === true) while (first < h && rows[first] === true) first++;
            const until = Math.min(h, first + 30 * PT);
            while (first < until && rows[first] !== true) first++;
            return first;
        };
        if (as === 'figure') {
            // The caption of the float the link names, when the page has it; else the nearest caption.
            const named = d.captions.filter(c => captionOf(target.label, c.text));
            const cols = [span.first, span.last] as const;
            run = floatRun(rows, textRows(d.text, h, ...cols), textRows(d.captions, h, ...cols), y, 4 * PT, 24 * PT, textRows(named, h, ...cols));
        }
        // An equation: the display around the destination (hyperref's is inside it), or the first below it (Typst's
        // is above it, after the paragraph that leads to it).
        else if (kind === 'equation') run = rows[Math.round(y)] === true ? inkRun(rows, y, 6 * PT, true, true, 90 * PT) : inkRun(rows, start(), 6 * PT, false, true, 90 * PT);
        else if (kind === 'citation' || kind === 'footnote') run = inkRun(rows, start(), 5 * PT, false, true, 50 * PT);
        else {
            // The beginning: the first ink at or below the destination (a heading's destination sits a little above
            // it), and up to 130 points of what follows, ending on a blank row so that no line is cut through.
            const until = target.place.y === null ? h : Math.min(h, y + 40 * PT);
            let first = target.place.y === null ? 0 : start();
            while (first < until && rows[first] !== true) first++;
            if (first >= until) run = null;
            else {
                let last = Math.min(h - 1, first + length * PT);
                while (last < h - 1 && rows[last] === true && last < first + (length + 20) * PT) last++;
                while (last > first && rows[last] !== true) last--;
                run = { first, last };
            }
        }
        if (run === null) return null;
        if (as === 'figure') {
            // Only as wide as the float's own ink, within the column.
            const own = inkColumns(data, w, h, run.first, run.last + 1);
            let a = span.first;
            let b = span.last;
            while (a < b && own[a] !== true) a++;
            while (b > a && own[b] !== true) b--;
            span = { first: a, last: b };
        }
        const pad = 2 * PT;
        const x0 = Math.max(0, span.first - pad);
        const y0 = Math.max(0, run.first - pad);
        return { page: target.place.page, x: x0 / PT, y: y0 / PT, width: (Math.min(w, span.last + pad) - x0) / PT, height: (Math.min(h, run.last + pad) - y0) / PT };
    }

    /** The pointer came onto `link` of page `n` (its box `rect` in the viewport, the pointer at `px`): the preview is
     *  made at once, all of it, and shows after a rest of `SHOW_MS`, or as soon as it is made after that; so it shows
     *  whole, at its final size, and never changes shape while it is seen. */
    enter(link: PageLink, n: number, rect: DOMRect, px: number): void {
        clearTimeout(this.#hideTimer);
        if (link === this.#current) return;
        const visible = this.visible;
        this.hideNow();
        this.#current = link;
        const turn = this.#turn;
        const made = this.#make(link, n).catch(() => null);
        const rested = new Promise<void>(resolve => (this.#showTimer = window.setTimeout(resolve, visible ? 0 : SHOW_MS)));
        void Promise.all([made, rested]).then(([content]) => {
            if (turn !== this.#turn || content === null) return;
            this.#present(content, rect, px);
        });
    }

    /** The pointer left the link or the preview: the preview goes after a moment, unless the pointer comes back. */
    leave(): void {
        clearTimeout(this.#hideTimer);
        this.#hideTimer = window.setTimeout(() => this.hideNow(), HIDE_MS);
    }

    hideNow(): void {
        clearTimeout(this.#showTimer);
        clearTimeout(this.#hideTimer);
        this.#turn++;
        this.#current = null;
        this.#card.hidden = true;
        this.#card.replaceChildren();
    }

    get visible(): boolean {
        return !this.#card.hidden;
    }

    /** Shows `content` in the card, placed with its final size (measured unseen first). */
    #present(content: HTMLElement, rect: DOMRect, px: number): void {
        const c = this.#card;
        c.replaceChildren(content);
        c.style.visibility = 'hidden';
        c.hidden = false;
        const w = c.offsetWidth;
        const h = c.offsetHeight;
        const left = Math.max(8, Math.min(px - 24, window.innerWidth - w - 8));
        const below = rect.bottom + 6;
        const top = below + h <= window.innerHeight - 8 ? below : Math.max(8, rect.top - 6 - h);
        c.style.left = `${left}px`;
        c.style.top = `${top}px`;
        c.style.visibility = '';
    }

    /** The whole preview of `link`, ready to show; null when there is nothing to show. */
    async #make(link: PageLink, n: number): Promise<HTMLElement | null> {
        if (link.url !== null) {
            if (!openable(link.url)) return null;
            const url = document.createElement('div');
            url.className = 'pv-link-url';
            url.textContent = link.url.replace(/^mailto:/, '');
            const open = link.url;
            url.addEventListener('click', e => {
                e.stopPropagation();
                this.#host.open(open);
                this.hideNow();
            });
            return url;
        }
        const target = await this.target(link, n);
        if (target === null) return null;
        if (target.kind === 'citation') return this.#citation(target);
        const o = this.options;
        const region = await this.region(target, target.kind === 'figure' ? 'figure' : 'page');
        const [picture, at] = await Promise.all([region === null ? null : this.#picture(region), this.#sourceOf(target, region)]);
        if (picture === null) return null;
        const box = document.createElement('div');
        box.className = `pv-link-preview is-${o.layout}`;
        box.title = 'Go to target · Ctrl+click on the link · scrolls the preview there';
        box.addEventListener('click', e => {
            e.stopPropagation();
            this.hideNow();
            this.#host.follow(link, n);
        });
        const source = at === null ? null : this.#sourceButton(at);
        const label = o.page ? this.#label(`page ${target.place.page}`) : null;
        if (o.layout === 'context') {
            const thumb = await this.#thumbnail(target.place.page, region);
            const side = document.createElement('div');
            side.className = 'pv-link-side';
            side.append(...[thumb, label, source].filter(e => e !== null));
            box.append(picture, side);
        } else if (o.layout === 'corner') {
            box.append(picture);
            if (source !== null) box.append(source);
            if (label !== null) box.append(label);
        } else {
            const bar = document.createElement('div');
            bar.className = 'pv-link-bar';
            bar.append(label ?? document.createElement('span'));
            if (source !== null) bar.append(source);
            box.append(picture, bar);
        }
        return box;
    }

    #label(text: string): HTMLElement {
        const l = document.createElement('span');
        l.className = 'pv-link-where';
        l.textContent = text;
        return l;
    }

    #sourceButton(at: SourcePoint): HTMLButtonElement {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pv-link-source';
        b.textContent = 'Source';
        b.title = `Go to source · ${at.file}:${at.line}`;
        b.addEventListener('click', e => {
            e.stopPropagation();
            this.hideNow();
            this.#host.jump(at);
        });
        return b;
    }

    /** The region drawn at the size it shows, crisp on this screen. */
    async #picture(r: Region): Promise<HTMLCanvasElement | null> {
        const d = await this.#drawn(r.page);
        if (d === null) return null;
        // Never taller than fits beside the link, above or below it.
        const tall = Math.min(this.options.size === 'page' ? 420 : MAX_H, window.innerHeight * 0.42);
        const max = this.options.size === 'page' ? Math.min(this.#host.scale(), 600 / r.width, tall / r.height) : Math.min(1.25, MAX_W / r.width, tall / r.height);
        const cssW = Math.round(r.width * max);
        const cssH = Math.round(r.height * max);
        const dpr = window.devicePixelRatio || 1;
        const canvas = document.createElement('canvas');
        canvas.className = 'pv-link-pic';
        canvas.width = Math.round(cssW * dpr);
        canvas.height = Math.round(cssH * dpr);
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
        const ctx = canvas.getContext('2d');
        if (ctx === null) return null;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(d.canvas, r.x * PT, r.y * PT, r.width * PT, r.height * PT, 0, 0, canvas.width, canvas.height);
        return canvas;
    }

    /** Page `n` small, with `region` marked on it. */
    async #thumbnail(n: number, region: Region | null): Promise<HTMLElement | null> {
        const d = await this.#drawn(n);
        if (d === null) return null;
        const cssW = 96;
        const k = cssW / d.canvas.width;
        const cssH = Math.round(d.canvas.height * k);
        const dpr = window.devicePixelRatio || 1;
        const canvas = document.createElement('canvas');
        canvas.className = 'pv-link-thumb';
        canvas.width = Math.round(cssW * dpr);
        canvas.height = Math.round(cssH * dpr);
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
        const ctx = canvas.getContext('2d');
        if (ctx === null) return null;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(d.canvas, 0, 0, canvas.width, canvas.height);
        if (region !== null) {
            const s = k * PT * dpr;
            ctx.fillStyle = 'rgba(37, 99, 235, 0.16)';
            ctx.strokeStyle = 'rgba(37, 99, 235, 0.9)';
            ctx.lineWidth = dpr;
            ctx.fillRect(region.x * s, region.y * s, region.width * s, region.height * s);
            ctx.strokeRect(region.x * s, region.y * s, region.width * s, region.height * s);
        }
        return canvas;
    }

    /** Where the target is in the source: the first text of its region, from the top, line by line (a heading's
     *  number or a picture has no source of its own; a float's caption has). */
    async #sourceOf(target: Target, region: Region | null): Promise<SourcePoint | null> {
        const y = region === null ? (target.place.y ?? 0) + 8 : region.y + 6;
        const x = region === null ? (target.place.x ?? 72) + 4 : region.x + 8;
        const height = region === null ? 20 : region.height;
        const width = region === null ? 100 : region.width;
        for (let dy = 0; dy < height; dy += 4)
            for (const dx of [0, 30, width / 2]) {
                const at = this.#host.sourceAt(target.place.page, x + dx, y + dy);
                if (at !== null) return { file: at.file, line: at.line };
            }
        return null;
    }

    /** A cited work as a reference, with buttons for its source and its DOI or address; no picture. Without its entry in
     *  the sources (a hand-written bibliography), the text the bibliography shows for it. */
    async #citation(target: Target): Promise<HTMLElement | null> {
        const e = target.entry;
        const box = document.createElement('div');
        box.className = `pv-link-entry is-${this.options.citation}`;
        const actions = document.createElement('div');
        actions.className = 'pv-entry-actions';
        const button = (label: string, tip: string, act: () => void): void => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'pv-entry-open';
            b.textContent = label;
            b.title = tip;
            b.addEventListener('click', ev => {
                ev.stopPropagation();
                this.hideNow();
                act();
            });
            actions.append(b);
        };
        if (e === null) {
            const region = await this.region(target, 'page');
            const text = region === null ? '' : this.#host.linkText(region.page, region).trim();
            if (text === '') return null;
            const line = document.createElement('div');
            line.className = 'pv-entry-line';
            line.textContent = text;
            box.append(line);
            const at = await this.#sourceOf(target, region);
            if (at !== null) button('Source', `Go to source · ${at.file}:${at.line}`, () => this.#host.jump(at));
            box.append(actions);
            return box;
        }
        const authors = e.authors.length > 3 ? `${e.authors.slice(0, 3).join(', ')} et al.` : e.authors.join(', ');
        const where = [e.venue, e.year].filter(v => v !== null).join(' · ');
        const add = (cls: string, text: string): void => {
            if (text === '') return;
            const d = document.createElement('div');
            d.className = cls;
            d.textContent = text;
            box.append(d);
        };
        switch (this.options.citation) {
            case 'card':
                add('pv-entry-authors', authors);
                add('pv-entry-title', e.title ?? e.key);
                add('pv-entry-venue', where);
                break;
            case 'compact': {
                add('pv-entry-title', e.title ?? e.key);
                const first = e.authors[0]?.split(' ').at(-1) ?? '';
                add('pv-entry-venue', [e.authors.length > 1 ? `${first} et al.` : first, e.year].filter(v => v !== '' && v !== null).join(', '));
                break;
            }
            case 'line': {
                const line = document.createElement('div');
                line.className = 'pv-entry-line';
                line.append(`${authors}${authors === '' ? '' : '. '}`);
                const t = document.createElement('i');
                t.textContent = e.title ?? e.key;
                line.append(t, `${where === '' ? '' : `. ${where}`}.`);
                box.append(line);
                break;
            }
        }
        button('Source', `Go to source · ${e.file}:${e.line}`, () => this.#host.jump({ file: e.file, line: e.line }));
        if (e.doi !== null) {
            const doi = e.doi;
            button(`DOI ${doi}`, 'Open DOI · opens doi.org in a new tab', () => this.#host.open(`https://doi.org/${doi}`));
        } else if (e.url !== null && openable(e.url)) {
            const url = e.url;
            button(new URL(url).hostname, 'Open link · opens in a new tab', () => this.#host.open(url));
        }
        box.append(actions);
        return box;
    }
}

import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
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
    /** Open a web address, through the app (the frame may not open windows). */
    open(url: string): void;
    /** Follow the link: show what it points to in the preview. */
    follow(link: PageLink, n: number): void;
    /** The preview's scale: CSS pixels per PDF point. */
    scale(): number;
}

/** How much of a section's beginning a preview shows, in PDF points: about nine lines. */
const LENGTH = 130;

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
/** The tallest a preview's picture is, in CSS pixels; never more than fits beside the link. */
const MAX_H = 420;
/** The widest, likewise. */
const MAX_W = 600;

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
    /** Bumped by every show and hide: a preview drawn for an older one is dropped. */
    #turn = 0;
    /** The line of the link the shown card belongs to, in the viewport; null while no card shows. */
    #anchor: DOMRect | null = null;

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
        const text = link.parts.map(part => this.#host.linkText(n, part).trim()).join(' ');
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
    async region(target: Target, as: 'page' | 'figure', length = LENGTH): Promise<Region | null> {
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

    /** Whether the point (`x`, `y`) of the viewport is on the way from the link to its shown card: in the smallest
     *  box around both. If so, the card stays (a pending hide is cancelled), so that the pointer can go onto it however
     *  slowly and from whichever side; the viewer treats such a point as still on the link. */
    hold(x: number, y: number): boolean {
        const a = this.#anchor;
        if (a === null || !this.visible) return false;
        const c = this.#card.getBoundingClientRect();
        const inside = x >= Math.min(a.left, c.left) && x <= Math.max(a.right, c.right) && y >= Math.min(a.top, c.top) && y <= Math.max(a.bottom, c.bottom);
        if (inside) clearTimeout(this.#hideTimer);
        return inside;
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
        this.#anchor = null;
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
        this.#anchor = rect;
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
        if (target.kind === 'citation') return this.#citation(target, link, n);
        const region = await this.region(target, target.kind === 'figure' ? 'figure' : 'page');
        const picture = region === null ? null : await this.#picture(region);
        if (picture === null) return null;
        const box = document.createElement('div');
        box.className = 'pv-link-preview';
        box.title = 'Go to target · Ctrl+click on the link · Alt+← comes back';
        box.addEventListener('click', e => {
            e.stopPropagation();
            this.hideNow();
            this.#host.follow(link, n);
        });
        box.append(picture);
        return box;
    }

    /** The region drawn at the size it shows, crisp on this screen. */
    async #picture(r: Region): Promise<HTMLCanvasElement | null> {
        const d = await this.#drawn(r.page);
        if (d === null) return null;
        // Never taller than fits beside the link, above or below it.
        // As large as on the page, unless that is too large for the card.
        const tall = Math.min(MAX_H, window.innerHeight * 0.42);
        const max = Math.min(this.#host.scale(), MAX_W / r.width, tall / r.height);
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

    /** A cited work as its entry: authors, title, venue and year, with a button for its DOI or web address; no
     *  picture. A click on it goes to the entry in the document. Without the entry in the sources (a hand-written
     *  bibliography), the text the bibliography shows for it. */
    async #citation(target: Target, link: PageLink, n: number): Promise<HTMLElement | null> {
        const e = target.entry;
        const box = document.createElement('div');
        box.className = 'pv-link-entry';
        box.title = 'Go to target · Ctrl+click on the link · Alt+← comes back';
        box.addEventListener('click', ev => {
            ev.stopPropagation();
            this.hideNow();
            this.#host.follow(link, n);
        });
        const add = (cls: string, text: string): void => {
            if (text === '') return;
            const d = document.createElement('div');
            d.className = cls;
            d.textContent = text;
            box.append(d);
        };
        if (e === null) {
            const region = await this.region(target, 'page');
            const text = region === null ? '' : this.#host.linkText(region.page, region).trim();
            if (text === '') return null;
            add('pv-entry-line', text);
            return box;
        }
        add('pv-entry-authors', e.authors.length > 3 ? `${e.authors.slice(0, 3).join(', ')} et al.` : e.authors.join(', '));
        add('pv-entry-title', e.title ?? e.key);
        add('pv-entry-venue', [e.venue, e.year].filter(v => v !== null).join(' · '));
        const open = (label: string, tip: string, url: string): void => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'pv-entry-open';
            b.textContent = label;
            b.title = tip;
            b.addEventListener('click', ev => {
                ev.stopPropagation();
                this.hideNow();
                this.#host.open(url);
            });
            const actions = document.createElement('div');
            actions.className = 'pv-entry-actions';
            actions.append(b);
            box.append(actions);
        };
        if (e.doi !== null) open(`DOI ${e.doi}`, 'Open DOI · opens doi.org in a new tab', `https://doi.org/${e.doi}`);
        else if (e.url !== null && openable(e.url)) open(new URL(e.url).hostname, 'Open link · opens in a new tab', e.url);
        return box;
    }
}

import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { SourcePoint } from '@yukibana/papers-frame-protocol';
import {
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
}

/** A way of showing what a link points to. */
export type PreviewKind = 'page' | 'figure' | 'source' | 'entry';

/** What a link points to, worked out once per link. */
export interface Target {
    readonly place: Place;
    readonly kind: TargetKind;
    /** The cited entry, for a citation whose entry is in the sources. */
    readonly entry: Entry | null;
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
const MAX_W = 380;
const MAX_H = 300;

const LABELS: Record<PreviewKind, string> = { page: 'Page', figure: 'Figure', source: 'Source', entry: 'Entry' };
const STORE = 'yk-papers.link-preview';

const isTargetKind = (k: string): k is TargetKind => ['section', 'figure', 'equation', 'citation', 'footnote', 'other'].includes(k);
const isPreviewKind = (k: unknown): k is PreviewKind => k === 'page' || k === 'figure' || k === 'source' || k === 'entry';

function remembered(): Partial<Record<TargetKind, PreviewKind>> {
    try {
        const v: unknown = JSON.parse(localStorage.getItem(STORE) ?? '{}');
        if (typeof v !== 'object' || v === null) return {};
        const out: Partial<Record<TargetKind, PreviewKind>> = {};
        for (const [k, p] of Object.entries(v)) if (isTargetKind(k) && isPreviewKind(p)) out[k] = p;
        return out;
    } catch {
        return {};
    }
}

function remember(kind: TargetKind, preview: PreviewKind): void {
    try {
        localStorage.setItem(STORE, JSON.stringify({ ...remembered(), [kind]: preview }));
    } catch {
        // A preference only.
    }
}

interface Drawn {
    readonly canvas: HTMLCanvasElement;
    readonly data: ImageData;
    /** The boxes of the page's text lines, in its pixels. */
    readonly text: readonly Rect[];
    /** Those that start a float's caption. */
    readonly captions: readonly Rect[];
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
    #shown: PageLink | null = null;
    #pending: PageLink | null = null;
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
        if (kind === 'other') {
            const text = this.#host.linkText(n, link.box).trim();
            if (/^(?:Figure|Fig\.|Table|Tab\.|Listing|Algorithm|Abbildung|Tabelle|Figura|Tableau)\b/i.test(text)) kind = 'figure';
            else if (/^(?:Section|Sect?\.|Chapter|Appendix|Part|§|Abschnitt|Kapitel)/i.test(text)) kind = 'section';
            else if (/^(?:Equation|Eq\.|\(\d)/i.test(text)) kind = 'equation';
        }
        return { place, kind, entry };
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
                const captions: Rect[] = [];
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
                    if (isCaption(item.str)) captions.push(box);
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
    async region(target: Target, as: 'page' | 'figure'): Promise<Region | null> {
        const d = await this.#drawn(target.place.page);
        if (d === null) return null;
        const { width: w, height: h, data } = d.data;
        const y = (target.place.y ?? 0) * PT;
        const x = target.place.x === null ? w / 2 : target.place.x * PT;
        // The column: the ink near the destination, joined across word gaps but not across a column gap.
        // An equation's column: the paragraph around it is as wide as the column, the display alone is not.
        const band = as === 'figure' ? [y - 30 * PT, y + 30 * PT] : target.kind === 'equation' ? [y - 150 * PT, y + 150 * PT] : [y, y + 120 * PT];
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
        if (as === 'figure') run = floatRun(rows, textRows(d.text, h, span.first, span.last), textRows(d.captions, h, span.first, span.last), y, 4 * PT, 24 * PT);
        else if (kind === 'equation') run = inkRun(rows, y, 6 * PT, true, true, 90 * PT);
        else if (kind === 'citation' || kind === 'footnote') run = inkRun(rows, start(), 5 * PT, false, true, 50 * PT);
        else {
            // The beginning: the first ink at or below the destination (a heading's destination sits a little above
            // it), and up to 130 points of what follows, ending on a blank row so that no line is cut through.
            const until = target.place.y === null ? h : Math.min(h, y + 40 * PT);
            let first = target.place.y === null ? 0 : start();
            while (first < until && rows[first] !== true) first++;
            if (first >= until) run = null;
            else {
                let last = Math.min(h - 1, first + 130 * PT);
                while (last < h - 1 && rows[last] === true && last < first + 150 * PT) last++;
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

    /** The pointer came onto `link` of page `n` (box `rect` in the viewport, pointer at `px`): its preview shows after a
     *  rest. The page it points to is drawn meanwhile. */
    enter(link: PageLink, n: number, rect: DOMRect, px: number): void {
        clearTimeout(this.#hideTimer);
        if (link === this.#shown || link === this.#pending) return;
        clearTimeout(this.#showTimer);
        this.#pending = link;
        void this.target(link, n).then(t => (t === null ? null : this.#drawn(t.place.page)));
        this.#showTimer = window.setTimeout(() => void this.#show(link, n, rect, px), this.#shown === null ? SHOW_MS : 80);
    }

    /** The pointer left the link or the preview: the preview goes after a moment, unless the pointer comes back. */
    leave(): void {
        clearTimeout(this.#showTimer);
        this.#pending = null;
        clearTimeout(this.#hideTimer);
        this.#hideTimer = window.setTimeout(() => this.hideNow(), HIDE_MS);
    }

    hideNow(): void {
        clearTimeout(this.#showTimer);
        clearTimeout(this.#hideTimer);
        this.#turn++;
        this.#shown = null;
        this.#pending = null;
        this.#card.hidden = true;
        this.#card.replaceChildren();
    }

    get visible(): boolean {
        return !this.#card.hidden;
    }

    async #show(link: PageLink, n: number, rect: DOMRect, px: number): Promise<void> {
        const turn = ++this.#turn;
        this.#pending = null;
        if (link.url !== null) {
            if (!openable(link.url)) return;
            const url = document.createElement('div');
            url.className = 'pv-link-url';
            url.textContent = link.url.replace(/^mailto:/, '');
            this.#present(link, [url], rect, px);
            return;
        }
        const target = await this.target(link, n);
        if (turn !== this.#turn || target === null) return;
        const kinds: PreviewKind[] = [];
        if (target.entry !== null) kinds.push('entry');
        // A float shows as itself; anything else as the page from where it begins.
        kinds.push(target.kind === 'figure' ? 'figure' : 'page', 'source');
        const preferred = remembered()[target.kind];
        let current: PreviewKind = preferred !== undefined && kinds.includes(preferred) ? preferred : (kinds[0] ?? 'page');

        const body = document.createElement('div');
        body.className = 'pv-link-body';
        const bar = document.createElement('div');
        bar.className = 'pv-link-bar';
        const where = document.createElement('span');
        where.className = 'pv-link-where';
        where.textContent = `p. ${target.place.page}`;
        const tabs = document.createElement('div');
        tabs.className = 'pv-link-tabs';
        tabs.setAttribute('role', 'tablist');
        const buttons = kinds.map(k => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'pv-link-tab';
            b.textContent = LABELS[k];
            b.setAttribute('role', 'tab');
            b.addEventListener('click', e => {
                e.stopPropagation();
                current = k;
                remember(target.kind, k);
                void draw();
            });
            return b;
        });
        tabs.append(...buttons);
        bar.append(where, tabs);
        const draw = async (): Promise<void> => {
            buttons.forEach((b, i) => b.setAttribute('aria-selected', String(kinds[i] === current)));
            const content = await this.#content(target, current);
            if (turn !== this.#turn) return;
            body.replaceChildren(content ?? this.#empty());
            this.#place(rect, px);
        };
        this.#present(link, [body, bar], rect, px);
        await draw();
    }

    #present(link: PageLink, children: HTMLElement[], rect: DOMRect, px: number): void {
        this.#shown = link;
        this.#card.replaceChildren(...children);
        this.#card.hidden = false;
        this.#place(rect, px);
    }

    /** Places the card below the link, or above it where there is no room below, at the pointer's x, in the window. */
    #place(rect: DOMRect, px: number): void {
        const c = this.#card;
        const w = c.offsetWidth;
        const h = c.offsetHeight;
        const left = Math.max(8, Math.min(px - 24, window.innerWidth - w - 8));
        const below = rect.bottom + 6;
        const top = below + h <= window.innerHeight - 8 ? below : Math.max(8, rect.top - 6 - h);
        c.style.left = `${left}px`;
        c.style.top = `${top}px`;
    }

    #empty(): HTMLElement {
        const e = document.createElement('div');
        e.className = 'pv-link-none';
        e.textContent = '—';
        return e;
    }

    async #content(target: Target, as: PreviewKind): Promise<HTMLElement | null> {
        switch (as) {
            case 'entry':
                return target.entry === null ? null : this.#entry(target.entry);
            case 'source':
                return this.#source(target);
            case 'page':
            case 'figure': {
                const region = await this.region(target, as);
                return region === null ? null : this.#picture(region);
            }
        }
    }

    /** The region drawn at the size it shows, crisp on this screen. */
    async #picture(r: Region): Promise<HTMLElement | null> {
        const d = await this.#drawn(r.page);
        if (d === null) return null;
        const fit = Math.min(1.25, MAX_W / r.width, MAX_H / r.height);
        const cssW = Math.round(r.width * fit);
        const cssH = Math.round(r.height * fit);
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

    /** The lines of source at the target: the line of its first text, with a few after it; a click goes there. */
    async #source(target: Target): Promise<HTMLElement | null> {
        let at: { file: string; line: number } | null = null;
        if (target.entry !== null) at = { file: target.entry.file, line: target.entry.line };
        else {
            const region = await this.region(target, target.kind === 'figure' ? 'figure' : 'page');
            const y = region === null ? (target.place.y ?? 0) + 8 : region.y + 6;
            const x = region === null ? (target.place.x ?? 72) + 4 : region.x + 8;
            const height = region === null ? 20 : region.height;
            const width = region === null ? 100 : region.width;
            // The first text of the region from its top, line by line: a heading's number, or a picture, has no
            // source of its own; a float's caption has.
            for (let dy = 0; dy < height && at === null; dy += 4)
                for (const dx of [0, 30, width / 2]) {
                    at = this.#host.sourceAt(target.place.page, x + dx, y + dy);
                    if (at !== null) break;
                }
        }
        if (at === null) return null;
        const text = this.#host.sources().get(at.file);
        if (text === undefined) return null;
        const lines = text.split('\n');
        const from = Math.max(0, at.line - 2);
        const to = Math.min(lines.length, at.line + 7);
        const box = document.createElement('div');
        box.className = 'pv-link-src';
        const file = document.createElement('div');
        file.className = 'pv-link-file';
        file.textContent = `${at.file}:${at.line}`;
        const pre = document.createElement('pre');
        for (let i = from; i < to; i++) {
            const l = document.createElement('span');
            l.className = i + 1 === at.line ? 'pv-src-line is-target' : 'pv-src-line';
            l.textContent = `${lines[i] ?? ''}\n`;
            pre.append(l);
        }
        const go = at;
        box.addEventListener('click', e => {
            e.stopPropagation();
            this.#host.jump({ file: go.file, line: go.line });
            this.hideNow();
        });
        box.append(file, pre);
        return box;
    }

    /** A cited entry as a reference reads: its authors, title, where it appeared and the year, with buttons that open
     *  its DOI and its address. */
    #entry(e: Entry): HTMLElement {
        const box = document.createElement('div');
        box.className = 'pv-link-entry';
        const who = document.createElement('div');
        who.className = 'pv-entry-authors';
        who.textContent = e.authors.length > 3 ? `${e.authors.slice(0, 3).join(', ')} et al.` : e.authors.join(', ');
        const title = document.createElement('div');
        title.className = 'pv-entry-title';
        title.textContent = e.title ?? e.key;
        const venue = document.createElement('div');
        venue.className = 'pv-entry-venue';
        venue.textContent = [e.venue, e.year].filter(v => v !== null).join(' · ');
        box.append(...[who, title, venue].filter(el => el.textContent !== ''));
        const actions = document.createElement('div');
        actions.className = 'pv-entry-actions';
        const button = (label: string, url: string, tip: string): void => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'pv-entry-open';
            b.textContent = label;
            b.title = tip;
            b.addEventListener('click', ev => {
                ev.stopPropagation();
                this.#host.open(url);
            });
            actions.append(b);
        };
        if (e.doi !== null) button(`DOI ${e.doi}`, `https://doi.org/${e.doi}`, 'Open DOI · opens doi.org in a new tab');
        if (e.url !== null && openable(e.url)) button(new URL(e.url).hostname, e.url, 'Open link · opens in a new tab');
        const src = document.createElement('button');
        src.type = 'button';
        src.className = 'pv-entry-open';
        src.textContent = `${e.file}:${e.line}`;
        src.title = 'Go to entry · shows it in the source';
        src.addEventListener('click', ev => {
            ev.stopPropagation();
            this.#host.jump({ file: e.file, line: e.line });
            this.hideNow();
        });
        actions.append(src);
        box.append(actions);
        return box;
    }
}

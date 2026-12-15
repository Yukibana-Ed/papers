import {
    getDocument,
    GlobalWorkerOptions,
    PDFWorker,
    TextLayer,
    type PDFDocumentLoadingTask,
    type PDFDocumentProxy,
    type PDFPageProxy,
    type RenderTask,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
// Vite's `?url` import: the worker's own URL, emitted as an asset. The import plugin cannot see Vite's default export.
// oxlint-disable-next-line import/default
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
// oxlint-disable-next-line import/default
import rendererUrl from 'pdfjs-dist/legacy/build/pdf.renderer.min.mjs?url';
import { MAX_SCALE, MIN_SCALE, type PreviewMark, type PreviewPresence, type SourceLines, type SourcePoint, type ViewportRect, type Zoom } from '@yukibana/papers-frame-protocol';
import { charBoxes, pageGlyphs } from '#lib/glyphs.ts';
import { extendByWord, wordBeside } from '#lib/word-motion.ts';
import { docWords, preciseMap, refineWords, type DocWord, type PreciseMap } from '#lib/precise.ts';

/** A character of the text layer: its page, its run (span index) and offset there, and its middle in page points. */
/** One end of a selection: in a text layer by its run and offset there, or at a node outside that layer. */
type KeptEnd = { run: number; offset: number } | { node: Node; offset: number };

interface KeptSelection {
    anchor: KeptEnd;
    focus: KeptEnd;
}

interface CharAt {
    readonly page: number;
    readonly run: number;
    readonly offset: number;
    readonly x: number;
    readonly y: number;
}
import { lineBeside, lineOf, mergeLineRects, nearestBox, type Rect } from '#lib/rects.ts';
import { joinLines, linkAt, openable, type PageLink } from '#lib/links.ts';
import { fitRuns, offsetInRun, PIECE, placeInRun, runStretches, type Stretch } from './fit.ts';
import { LinkPreviews } from './link-preview.ts';
import { webImagePath } from '#lib/web-image.ts';
import type { PageText, SourceMap } from '#lib/sourcemap.ts';
import type { PageBox } from '@yukibana/papers-tex';

// PDF.js's legacy build: the modern one calls JavaScript added in late 2025 (Map's getOrInsertComputed) unchecked, and
// a browser without it draws pages with no text. The lint config keeps the modern build out; e2e/smoke.spec.ts checks.
GlobalWorkerOptions.workerSrc = workerUrl;
// PDF.js draws pages in a worker of its own where the browser has OffscreenCanvas (else on the main thread), so that
// drawing does not hold up the frames of a zoom or a scroll.
GlobalWorkerOptions.rendererSrc = rendererUrl;

/** The PDF.js worker that reads every build's PDF, once made. */
let reader: PDFWorker | null = null;

/** The PDF.js worker that reads every build's PDF: one for the frame's life, as starting one (and loading its script)
 *  for each build adds some 80 ms to it. Made on first use, with the two drawing workers that are kept likewise (the
 *  shown build's and the next one's, while it replaces the shown one); a third document at once draws on a worker of
 *  its own. */
function readerWorker(): PDFWorker {
    if (reader !== null) return reader;
    reader = new PDFWorker();
    if (typeof OffscreenCanvas !== 'undefined') GlobalWorkerOptions.rendererPorts = [0, 1].map(() => new Worker(rendererUrl, { type: 'module' }));
    return reader;
}

/** The space between pages, and above the first, in CSS pixels (as in the frame's styles). */
const PAGE_GAP = 20;
/** A canvas has no more pixels than this: zoomed far in on a dense screen, a page is drawn less densely, and the part
 *  of it in view is drawn again at the screen's density over it. */
const MAX_PIXELS = 16e6;
/** One notch of a mouse's wheel, with Ctrl, zooms by this factor, gliding there in this many ms. */
const NOTCH = 1.1;
const GLIDE_MS = 110;
/** While a zoom goes on, the pages in view are drawn again at least this often, in ms. */
const ZOOM_REDRAW_MS = 200;
/** A zoom shows the pages scaled as they are laid out until it pauses this long, in ms; then they are laid out at the
 *  scale it reached. */
const ZOOM_PAUSE_MS = 150;
/** A zoom out lays the pages out at least this often, in ms: it brings pages into view that are not laid out near it. */
const ZOOM_OUT_LAYOUT_MS = 250;
/** While a zoom goes on, the part in view is drawn at the scale it shows this long after a step, in ms. */
const LIVE_DETAIL_MS = 60;
/** Zooming in, the part in view is drawn this many times denser than the screen. */
const ZOOM_IN_AHEAD = 1.2;
/** Once the view has rested this long, in ms, the part in view is drawn this many times denser than the screen, to be
 *  shown scaled while a zoom in goes on: up to this factor in, it stays sharp from the zoom's first frame. */
const RESERVE_MS = 400;
const RESERVE = 2;

/** A part of a page, in page points: where on the page a drawing of that part goes. */
interface Part {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

/** Whether `drawn` (in page points), at the scale `s`, covers `part` (in CSS pixels from the page's top-left corner
 *  at that scale), give or take a pixel. */
function covers(drawn: Part, s: number, part: Part): boolean {
    return (
        drawn.x * s <= part.x + 1 && drawn.y * s <= part.y + 1 && (drawn.x + drawn.width) * s >= part.x + part.width - 1 && (drawn.y + drawn.height) * s >= part.y + part.height - 1
    );
}

/** Places `canvas` over `part` (in page points) of the page `page` is, in fractions of its size: it stays in place
 *  as the page is zoomed. */
function placeIn(canvas: HTMLCanvasElement, part: Part, page: { readonly width: number; readonly height: number }): void {
    canvas.style.left = `${(part.x / page.width) * 100}%`;
    canvas.style.top = `${(part.y / page.height) * 100}%`;
    canvas.style.width = `${(part.width / page.width) * 100}%`;
    canvas.style.height = `${(part.height / page.height) * 100}%`;
}

/** A zoom under way (see `Viewer.#live`). */
interface LiveZoom {
    readonly base: number;
    readonly at: { x: number; y: number };
    readonly held: { page: PageView; fx: number; fy: number };
    readonly since: number;
    readonly left: number;
    readonly top: number;
    readonly column: { readonly top: number; readonly bottom: number; readonly gap: number };
    readonly seen: Set<PageView>;
}

/** `scale` within `MIN_SCALE` to `MAX_SCALE`. */
function clampScale(scale: number): number {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}
/** What the viewer tells the frame. */
export interface ViewerEvents {
    /** The pages are shown at `scale` now. */
    readonly scale: (scale: number) => void;
    /** The person zoomed here, to the scale `zoom`. */
    readonly zoomed: (zoom: number) => void;
    /** Page `page` (from 1) fills most of the view now. */
    readonly page: (page: number) => void;
    /** A click without a selection, at a source position; `word` is the word under the pointer. */
    readonly jump: (at: SourcePoint, word: string | null) => void;
    /** The selection changed (`lines` null: nothing is selected). */
    readonly selection: (lines: SourceLines | null, text: string) => void;
    /** Where the selection is now (viewport pixels): sent once the pointer lets go of it and as it scrolls; null when
     *  nothing is selected, while the pointer still drags, or when it is out of view. */
    readonly selectionBox: (rect: ViewportRect | null) => void;
    /** The pointer moved onto the marks `ids` (smallest first) in `rect` (viewport pixels), or off every mark (`ids`
     *  empty, `rect` null). */
    readonly marksHover: (ids: readonly string[], rect: ViewportRect | null, x: number) => void;
    /** The pointer moved onto the picture of the `index`th presence (`setPresence`), in `rect` (viewport pixels), or off
     *  every one (both null). */
    readonly presenceHover: (index: number | null, rect: ViewportRect | null) => void;
    /** Open this web address (http, https or mailto) in a new tab: the frame may not open windows itself. */
    readonly open: (url: string) => void;
}

interface PageView {
    readonly el: HTMLDivElement;
    readonly marks: HTMLDivElement;
    readonly sel: HTMLDivElement;
    readonly decor: HTMLDivElement;
    canvas: HTMLCanvasElement;
    text: HTMLDivElement;
    proxy: PDFPageProxy;
    /** Size at scale 1, in PDF points (CSS pixels at 100%). */
    width: number;
    height: number;
    /** The scale the canvas was last drawn at, or 0 when it shows an older build; the page it shows; and its pixels
     *  per CSS pixel. */
    drawn: number;
    drawnOf: PDFPageProxy | null;
    density: number;
    /** The page whose text the text layer holds. */
    textOf: PDFPageProxy | null;
    /** The part drawn at the screen's density over a canvas drawn less densely: the page and scale it was drawn at, and
     *  its box in page points. */
    detail: {
        readonly canvas: HTMLCanvasElement;
        readonly proxy: PDFPageProxy;
        readonly scale: number;
        /** Drawn denser than the screen by this much: more than 1 for a zoom in under way (see `ZOOM_IN_AHEAD`). */
        readonly ahead: number;
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
    } | null;
    /** The part that was in view drawn denser than the screen (see `RESERVE`), shown only while a zoom in goes on: the
     *  page and scale it was drawn at, its pixels per CSS pixel at that scale, and its box in page points. */
    reserve: (Part & { readonly canvas: HTMLCanvasElement; readonly proxy: PDFPageProxy; readonly scale: number; readonly density: number }) | null;
    /** The drawing under way, and whether the page is to be drawn once more after it. */
    rendering: Promise<void> | null;
    /** The page's links, once read from its annotations. */
    links: readonly PageLink[];
    again: boolean;
}

/** Draws a PDF's pages in a scroller, with PDF.js's text layer for selecting and copying, and the overlays that tie
 *  the pages to the source through SyncTeX: comment and selection highlights, the cursor's locator bar, a flash, and the
 *  others' presence dots.
 *
 *  Pages fit the scroller's width (minus a gutter) or the whole of it, or have a scale of their own. Only pages near the view
 *  are drawn; the rest keep their size and draw when they scroll in. A new build replaces the canvases of visible pages
 *  in place once drawn, so the view neither flickers nor jumps. */
export class Viewer {
    readonly #scroller: HTMLElement;
    readonly #column: HTMLDivElement;
    readonly #events: ViewerEvents;
    /** The shown build's loading task, which owns its document. */
    #task: PDFDocumentLoadingTask | null = null;
    #doc: PDFDocumentProxy | null = null;
    #sync: SourceMap | null = null;
    /** The sync to the word, over `#sync`, once the shown build's text is read; null until then or without sources. */
    #precise: PreciseMap | null = null;
    /** The shown build's own sync to the word, when its compiler gave one: `#precise` is then this. */
    #exact: PreciseMap | null = null;
    /** The shown build's words, whose boxes the drawn text layers refine. */
    #words: DocWord[] = [];
    /** The build `#words` were read from: a page of another build must not refine them. */
    #wordsTask: PDFDocumentLoadingTask | null = null;
    #syncs = 0;
    #sources: ReadonlyMap<string, string> = new Map();
    #format: 'latex' | 'typst' = 'latex';
    #pages: PageView[] = [];
    #zoom: Zoom = 'width';
    /** The scale the pages are laid out at. */
    #scale = 1;
    /** A zoom gliding to `#zoom`'s scale: the scale it began at, and when. */
    #glide: { from: number; start: number } | null = null;
    /** The viewport point a zoom under way holds in place. */
    #at: { x: number; y: number } | null = null;
    /** The animation frame that lays the pages out for a zoom, or 0. */
    #layoutFrame = 0;
    /** The page to show whole once a zoom to fit the page has glided there, or 0. */
    #snapTo = 0;
    /** The page last said to fill most of the view, or 0. */
    #current = 0;
    /** When the pages near the view are to be drawn at the latest (see `#scheduleRender`). */
    #renderBy = Infinity;
    /** When the scale last changed (`performance.now()`). */
    #zoomedAt = -Infinity;
    /** The point the last zoom held under `at`, as fractions of its page, and where the view was scrolled after it.
     *  The next step of the same zoom (the same `at`, not scrolled since) holds that point again rather than read it
     *  back from where the pages are: the browser scrolls by whole pixels, and read back each step, the point would
     *  drift by up to half a pixel more with each. */
    #held: { at: { x: number; y: number }; page: PageView; fx: number; fy: number; left: number; top: number } | null = null;
    #resize: ResizeObserver;
    #marks: readonly PreviewMark[] = [];
    /** Every painted box of a mark, with the mark's id, for telling the app which marks the pointer is over. */
    #markBoxes: { readonly id: string; readonly el: HTMLElement }[] = [];
    /** The marks the pointer was last said to be over, joined; '' for none. */
    #hovered = '';
    readonly #previews: LinkPreviews;
    /** The link under the pointer, with its page, and the box drawn over it. */
    #overLink: { link: PageLink; page: number; els: HTMLDivElement[] } | null = null;
    /** Where the view was before each link followed (scroll offsets), for going back. */
    #back: { top: number; left: number }[] = [];
    #mirror: SourceLines | null = null;
    #presence: readonly PreviewPresence[] = [];
    /** The pictures drawn for `#presence`, by its index, kept between draws so a loaded picture stays loaded. */
    #presenceDots = new Map<string, HTMLDivElement>();
    /** The drawn picture of each presence, with its index, for telling the app which one the pointer is over. */
    #presenceShown: { readonly index: number; readonly el: HTMLElement }[] = [];
    /** What the app was last told about the pointer and the pictures (`#hoverPresence`), as a key; undefined when the
     *  app must be told again (new presence, whose indices are new). */
    #presenceHovered: string | undefined = '';
    /** Where the pointer is over the pages (viewport pixels), or null when it is not, or is pressed or a touch. */
    #pointer: { readonly x: number; readonly y: number } | null = null;
    #cursor: SourcePoint | null = null;
    #renderTimer = 0;
    /** Whether the shown build is one no later pass of the same build replaces. */
    #settled = true;
    #selFrame = 0;
    #pointerDown: { x: number; y: number } | null = null;
    #printing = false;
    /** The shown build's PDF, as it was given to `show`. */
    #pdf: Uint8Array<ArrayBuffer> | null = null;

    constructor(scroller: HTMLElement, events: ViewerEvents) {
        this.#scroller = scroller;
        this.#events = events;
        this.#column = document.createElement('div');
        this.#column.className = 'pv-pages';
        scroller.append(this.#column);
        // Visibility by geometry on scroll, not an IntersectionObserver: an observer does not report while the frame's
        // page is hidden (a background tab), which left a new build undrawn until the next scroll.
        scroller.addEventListener(
            'scroll',
            () => {
                this.#scheduleRender(40);
                this.#trackPage();
            },
            { passive: true },
        );
        this.#resize = new ResizeObserver(() => this.#relayout());
        this.#resize.observe(scroller);
        // Not passive: the browser would zoom the whole frame instead.
        scroller.addEventListener('wheel', this.#onWheel, { passive: false });
        scroller.addEventListener('touchstart', this.#onTouch, { passive: true });
        scroller.addEventListener('touchmove', this.#onTouch, { passive: false });
        scroller.addEventListener('touchend', this.#onTouch, { passive: true });
        scroller.addEventListener('touchcancel', this.#onTouch, { passive: true });
        scroller.addEventListener('gesturestart', this.#onGesture);
        scroller.addEventListener('gesturechange', this.#onGesture);
        scroller.addEventListener('pointerdown', this.#onPointerDown);
        scroller.addEventListener('pointermove', this.#onPointerMove, { passive: true });
        scroller.addEventListener('pointerleave', () => {
            this.#hover([], null);
            this.#pointer = null;
            this.#hoverPresence(null, null);
            this.#offLink();
        });
        scroller.addEventListener(
            'scroll',
            () => {
                this.#hover([], null);
                this.#hoverPresence(null, null);
                this.#offLink();
                this.#previews.hideNow();
                if (this.#selected.length > 0) {
                    cancelAnimationFrame(this.#boxFrame);
                    this.#boxFrame = requestAnimationFrame(() => this.#emitSelectionBox());
                }
            },
            { passive: true },
        );
        scroller.addEventListener('auxclick', e => {
            if (e.button === 3) this.back();
        });
        scroller.addEventListener('click', this.#onClick);
        // The third press would select the page's whole text before the click selects the line.
        scroller.addEventListener('mousedown', e => {
            if (e.detail >= 3) e.preventDefault();
        });
        document.addEventListener('selectionchange', this.#onSelectionChange);
        document.addEventListener('keydown', this.#onKeydown);
        document.addEventListener('keydown', this.#onLinkKey);
        document.addEventListener('keyup', this.#onLinkKey);
        this.#previews = new LinkPreviews({
            doc: () => this.#doc,
            page: n => this.#pages[n - 1]?.proxy ?? null,
            sources: () => this.#sources,
            sourceAt: (n, x, y) => {
                const exact = this.#precise?.pointToSource(n, x, y) ?? null;
                if (exact !== null) return { file: exact.file, line: exact.line, column: exact.column };
                const hit = this.#sync?.backward(n, x, y) ?? null;
                return hit === null ? null : { file: hit.file, line: hit.line, column: null };
            },
            linkText: (n, b) => this.#textIn(n, b),
            follow: (link, n) => void this.#follow(link, n),
            scale: () => this.scale,
            open: url => {
                if (openable(url)) this.#events.open(url);
            },
        });
    }

    /** Replaces the source map of the shown build (a Typst build's, made from the text layer after `show`). */
    setSourceMap(map: SourceMap | null): void {
        this.#sync = map;
        this.#drawOverlays();
        void this.#makePrecise();
    }

    /** The sources of the builds to come (path → text) and their format, for the sync to the word. */
    setSources(sources: ReadonlyMap<string, string>, format: 'latex' | 'typst'): void {
        this.#sources = sources;
        this.#format = format;
    }

    /** Reads the shown build's text and aligns it with the sources, for `#precise`. A newer build or map replaces it. */
    async #makePrecise(): Promise<void> {
        // The previous build's map stays in use meanwhile: a click just after a rebuild (every edit makes one) still
        // goes to the character, which it would not if the map went blank while the new one is made.
        const sync = this.#sync;
        if (sync === null) return;
        const task = this.#task;
        const words = docWords(await this.pageTexts(true));
        if (this.#sync !== sync || this.#task !== task) return;
        this.#words = words;
        this.#wordsTask = task;
        for (const p of this.#pages) if (p.textOf === p.proxy) this.#refine(p);
        this.#precise = this.#exact ?? preciseMap(sync, words, this.#sources, this.#format);
        // For browser tests: the sync to the word of the shown build is ready, and its pages in view are drawn (a
        // selection made before the new text layer swaps in would be lost with the old one).
        await Promise.all(this.#pages.map(p => p.rendering ?? Promise.resolve()));
        if (this.#task !== task) return;
        if (this.#settled) this.#column.dataset['sync'] = String(++this.#syncs);
        this.#drawOverlays();
        // In development and under a browser test only: the maps, the pages and their glyphs with ink boxes, for the
        // sync-accuracy probe and the glyph test to measure.
        if (import.meta.env.DEV || navigator.webdriver) {
            const pages = this.#pages.map(p => p.proxy);
            Object.assign(window, {
                papersSync: { coarse: sync, precise: this.#precise, words, sources: this.#sources, pages, glyphs: (page: PDFPageProxy) => pageGlyphs(page, true) },
            });
        }
    }

    /** The text runs of every page of the shown build, in PDF points from each page's top-left, reading order. With
     *  `glyphs`, each run has the boxes of its characters' glyphs (`PageText.chars`), from the page's drawing
     *  instructions; a page whose instructions cannot be read has none. */
    async pageTexts(glyphs = false): Promise<PageText[]> {
        const out: PageText[] = [];
        for (const [i, p] of this.#pages.entries()) {
            const content = await p.proxy.getTextContent();
            const texts: PageText[] = [];
            // `run` counts the items with a string, empty or not, as PDF.js's text layer numbers its spans (`data-run`).
            let run = -1;
            for (const item of content.items) {
                if (!('str' in item)) continue;
                run++;
                if (!item.str) continue;
                const transform: unknown[] = item.transform;
                const e = Number(transform[4] ?? 0);
                const f = Number(transform[5] ?? 0);
                texts.push({ page: i + 1, run, str: item.str, x: e, y: p.height - f, width: item.width, height: item.height });
            }
            const boxes = glyphs
                ? await pageGlyphs(p.proxy)
                      .then(g => charBoxes(texts, g))
                      .catch(() => null)
                : null;
            for (const [k, t] of texts.entries()) out.push(boxes === null ? t : { ...t, chars: boxes[k] ?? [] });
        }
        return out;
    }

    get pageCount(): number {
        return this.#pages.length;
    }

    /** The page that fills most of the view (from 1), or 0 when there are none. */
    get currentPage(): number {
        return this.#current;
    }

    /** The scale the pages are shown at: a PDF point is this many CSS pixels. */
    get scale(): number {
        return this.#scale;
    }

    /** Shows a new build. Precondition: `pdf` is a complete PDF, and `exact`, when given, is the sync to the word of
     *  that very build (a Typst build's, from the compiler); without it the sync to the word is made by aligning the
     *  build's words with the sources. `settled` is false for a pass that the same build will replace with a later
     *  one (browser tests are told only of a settled build that it is ready). Resolves once the new pages are laid out
     *  and SyncTeX is in use; the pages in view draw after that. */
    async show(pdf: Uint8Array, sync: SourceMap | null, exact: PreciseMap | null = null, settled = true): Promise<void> {
        const task = getDocument({ data: pdf.slice(), worker: readerWorker() });
        const doc = await task.promise;
        const proxies = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
        const old = this.#task;
        this.#task = task;
        this.#doc = doc;
        this.#offLink();
        this.#previews.reset();
        this.#back = [];
        this.#pdf = pdf.slice();
        this.#sync = sync;
        this.#exact = exact;
        this.#settled = settled;
        if (exact !== null) this.#precise = exact;
        // Reuse the page elements that exist; add or remove the difference.
        while (this.#pages.length > proxies.length) {
            const gone = this.#pages.pop();
            if (gone === undefined) break;
            gone.el.remove();
        }
        proxies.forEach((proxy, i) => {
            const vp = proxy.getViewport({ scale: 1 });
            const existing = this.#pages[i];
            if (existing !== undefined) {
                existing.proxy = proxy;
                existing.width = vp.width;
                existing.height = vp.height;
                existing.drawn = 0;
                existing.links = [];
                this.#dropReserve(existing);
                void this.#readLinks(existing);
                return;
            }
            const view = this.#createPage(proxy, vp.width, vp.height, i + 1);
            this.#pages.push(view);
            this.#column.append(view.el);
            void this.#readLinks(view);
        });
        this.#relayout();
        this.#drawOverlays();
        void this.#makePrecise();
        // Not awaited: PDF.js draws in animation frames, which a hidden page does not get, and the build's result must
        // not wait for the page to be seen. The old document goes once the new pages are drawn.
        void this.#renderVisible().then(() => old?.destroy());
    }

    /** The shown build's PDF, byte for byte, or null when no build is shown. */
    get pdf(): Uint8Array | null {
        return this.#pdf;
    }

    /** Prints the shown build through the browser's print dialog: every page drawn afresh as an image at print
     *  resolution (300 dpi up to 25 pages, 200 up to 60, 150 beyond, to bound memory), each on a sheet of the first
     *  page's size with no margins. Does nothing when no build is shown or a print is already being prepared. When a
     *  newer build replaces the pages meanwhile, that build is printed instead. Resolves once the dialog has been asked
     *  for. */
    async print(): Promise<void> {
        const pages = this.#pages.map(p => ({ proxy: p.proxy, width: p.width, height: p.height }));
        const first = pages[0];
        if (first === undefined || this.#printing) return;
        this.#printing = true;
        const scale = (pages.length <= 25 ? 300 : pages.length <= 60 ? 200 : 150) / 72;
        const sheets = document.createElement('div');
        sheets.className = 'pv-print';
        const style = document.createElement('style');
        style.textContent = `@page { size: ${first.width}pt ${first.height}pt; margin: 0; }`;
        const urls: string[] = [];
        const done = (): void => {
            sheets.remove();
            style.remove();
            for (const u of urls) URL.revokeObjectURL(u);
            this.#printing = false;
        };
        try {
            for (const p of pages) {
                const vp = p.proxy.getViewport({ scale });
                const canvas = document.createElement('canvas');
                canvas.width = Math.floor(vp.width);
                canvas.height = Math.floor(vp.height);
                await p.proxy.render({ canvas, viewport: vp, intent: 'print' }).promise;
                const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
                // The canvas's memory goes now, not when the collector gets to it.
                canvas.width = 0;
                if (blob === null) throw new Error('page image');
                const img = new Image();
                const url = URL.createObjectURL(blob);
                urls.push(url);
                img.src = url;
                img.style.width = `${p.width}pt`;
                img.style.height = `${p.height}pt`;
                await img.decode();
                sheets.append(img);
            }
        } catch {
            done();
            // A newer build took the document away while its pages were being drawn: that build is the one shown now,
            // so it is the one to print. Anything else that failed prints nothing.
            if (this.#pages[0] !== undefined && this.#pages[0].proxy !== first.proxy) await this.print();
            return;
        }
        document.head.append(style);
        document.body.append(sheets);
        window.addEventListener('afterprint', done, { once: true });
        window.print();
    }

    #createPage(proxy: PDFPageProxy, width: number, height: number, n: number): PageView {
        const el = document.createElement('div');
        el.className = 'pv-page';
        el.dataset['page'] = String(n);
        const canvas = document.createElement('canvas');
        const marks = document.createElement('div');
        marks.className = 'pv-layer pv-marks';
        const sel = document.createElement('div');
        sel.className = 'pv-layer pv-sel';
        const text = document.createElement('div');
        text.className = 'textLayer';
        const decor = document.createElement('div');
        decor.className = 'pv-decor';
        el.append(canvas, marks, sel, text, decor);
        return {
            el,
            canvas,
            marks,
            sel,
            text,
            decor,
            proxy,
            width,
            height,
            drawn: 0,
            drawnOf: null,
            density: 1,
            textOf: null,
            detail: null,
            reserve: null,
            rendering: null,
            again: false,
            links: [],
        };
    }

    /** How large the pages are: a fit, or a scale of its own (see `Zoom`). A scale is kept within `MIN_SCALE` to
     *  `MAX_SCALE`. About the middle of the view; a change of more than a few percent glides there in a few frames,
     *  a small one (a step of 1%, which comes in a stream) is laid out in the next frame. `page` then shows the page
     *  that filled most of the view whole. */
    setZoom(zoom: Zoom): void {
        const r = this.#scroller.getBoundingClientRect();
        const to = typeof zoom === 'number' ? clampScale(zoom) : zoom;
        const ratio = this.#scaleFor(to) / this.#shown;
        this.#zoomTo(to, { x: r.left + r.width / 2, y: r.top + r.height / 2 }, ratio > 1.04 || ratio < 1 / 1.04);
        if (zoom === 'page') this.#snapTo = this.#current;
    }

    /** Scrolls page `n` (from 1; past the last, the last) to the top of the view. */
    goToPage(n: number): void {
        const page = this.#pages[Math.min(Math.max(1, Math.round(n)), this.#pages.length) - 1];
        if (page === undefined) return;
        this.#scroller.scrollTo({ top: page.el.offsetTop - PAGE_GAP / 2, behavior: 'instant' });
        this.#trackPage();
    }

    /** The scale `zoom` shows the pages at in the scroller as it is now: the first page's size decides a fit. */
    #scaleFor(zoom: Zoom): number {
        if (typeof zoom === 'number') return zoom;
        const first = this.#pages[0];
        if (first === undefined) return 1;
        // Edge to edge: the page as wide as the view (its scroll bar aside), or as tall as well for a fit of the page.
        const width = Math.max(100, this.#scroller.clientWidth) / first.width;
        if (zoom === 'width') return clampScale(width);
        return clampScale(Math.min(width, Math.max(100, this.#scroller.clientHeight) / first.height));
    }

    /** Zooms to `zoom` about the viewport point `at`: what is under it stays under it, as far as the pages can be
     *  scrolled. `glide`: in a few frames, from the scale shown now; else in the next frame. Changes of one frame are
     *  laid out together. */
    #zoomTo(zoom: Zoom, at: { x: number; y: number }, glide: boolean): void {
        this.#zoom = zoom;
        this.#at = at;
        this.#snapTo = 0;
        // From the scale shown, which during a zoom is not the one laid out: from that, it would step back first.
        this.#glide = glide ? { from: this.#shown, start: performance.now() } : null;
        if (this.#layoutFrame === 0) this.#layoutFrame = requestAnimationFrame(this.#onLayoutFrame);
    }

    /** Zooms to the scale `scale` (clamped) as the person's own doing, about the viewport point (`x`, `y`), and tells
     *  the app the scale. */
    #zoomAt(scale: number, x: number, y: number, glide = false): void {
        const to = clampScale(scale);
        if (to === this.#zoom) return;
        this.#zoomTo(to, { x, y }, glide);
        this.#events.zoomed(to);
    }

    /** The scale the pages show: during a zoom, the one it reached; else the one they are laid out at. */
    get #shown(): number {
        return this.#live === null ? this.#scale : this.#liveScale;
    }

    /** The scale the pages are headed to: the zoom's. */
    get #target(): number {
        return this.#scaleFor(this.#zoom);
    }

    readonly #onLayoutFrame = (now: number): void => {
        this.#layoutFrame = 0;
        const target = this.#target;
        let s = target;
        if (this.#glide !== null) {
            // The frame's time can be a little before the glide began (asked for after the frame started): not past
            // its start backwards, which would zoom the other way first.
            const t = Math.min(1, Math.max(0, (now - this.#glide.start) / GLIDE_MS));
            // Eased out, and evenly in ratio: each frame zooms by about the same factor, in or out.
            s = this.#glide.from * (target / this.#glide.from) ** (1 - (1 - t) ** 3);
            if (t < 1) this.#layoutFrame = requestAnimationFrame(this.#onLayoutFrame);
            else this.#glide = null;
        }
        this.#zoomFrame(this.#at, s);
        // A fit is laid out as soon as it is reached: it fills the view to its edges, and shown scaled meanwhile, the
        // pages would stand out past them (and the view could be scrolled across) until the zoom's pause.
        if (this.#glide === null && typeof this.#zoom !== 'number') this.#settle();
        if (this.#glide === null && this.#snapTo !== 0) {
            const page = this.#pages[this.#snapTo - 1];
            this.#snapTo = 0;
            if (page !== undefined) this.#scroller.scrollTo({ top: page.el.offsetTop - (this.#scroller.clientHeight - page.el.offsetHeight) / 2, behavior: 'instant' });
        }
    };

    /** Ctrl with the wheel zooms about the pointer: a pinch on a touchpad arrives so, in small steps, each its own
     *  zoom; a mouse's wheel in notches, each gliding a tenth further. Without Ctrl the wheel scrolls, both ways. */
    #onWheel = (e: WheelEvent): void => {
        // A scroll during a zoom scrolls the pages as laid out at the scale the zoom reached.
        if (!e.ctrlKey) return this.#settle();
        e.preventDefault();
        const pixels = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY : e.deltaY * 40;
        if (pixels === 0) return;
        const notch = Math.abs(pixels) >= 50;
        this.#zoomAt(this.#target * (notch ? NOTCH ** -Math.sign(pixels) : Math.exp(-pixels / 100)), e.clientX, e.clientY, notch);
    };

    /** The scale a pinch began at (Safari, which tells of a pinch by events of its own, with the factor since its
     *  start). */
    #pinchFrom = 1;
    #onGesture = (e: Event): void => {
        e.preventDefault();
        if (e.type === 'gesturestart') this.#pinchFrom = this.#target;
        const factor: unknown = Reflect.get(e, 'scale');
        const x: unknown = Reflect.get(e, 'clientX');
        const y: unknown = Reflect.get(e, 'clientY');
        if (typeof factor === 'number' && factor > 0 && typeof x === 'number' && typeof y === 'number') this.#zoomAt(this.#pinchFrom * factor, x, y);
    };

    /** Two fingers on a touch screen: the scale they began at, how far apart they were then, and where their middle
     *  was at the last move. */
    #touch: { scale: number; apart: number; x: number; y: number } | null = null;

    /** Two fingers on a touch screen zoom by how far they move apart and pan by how far their middle moves, at once:
     *  what was between the fingers stays between them. One finger scrolls, as the browser does it. */
    #onTouch = (e: TouchEvent): void => {
        const a = e.touches[0];
        const b = e.touches[1];
        if (e.touches.length !== 2 || a === undefined || b === undefined) {
            if (this.#touch !== null) this.#scheduleRender(120);
            this.#touch = null;
            return;
        }
        const apart = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        const x = (a.clientX + b.clientX) / 2;
        const y = (a.clientY + b.clientY) / 2;
        if (e.type !== 'touchmove' || this.#touch === null) {
            this.#touch = apart > 0 ? { scale: this.#target, apart, x, y } : null;
            return;
        }
        if (e.cancelable) e.preventDefault();
        this.#scroller.scrollBy({ left: this.#touch.x - x, top: this.#touch.y - y, behavior: 'instant' });
        this.#touch.x = x;
        this.#touch.y = y;
        this.#zoomAt((this.#touch.scale * apart) / this.#touch.apart, x, y);
    };

    /** A zoom under way, shown by moving and scaling each page laid out at the scale `base` (on the compositor: no
     *  layout, no drawing) to where it will be once laid out at the scale shown, about the viewport point `at`, with
     *  `held` the point of a page there: the gaps between pages stay as they are, and laying the pages out moves
     *  nothing. `left` and `top` are where the view was scrolled when it began; `column`, the column's padding at the
     *  top and bottom and its gap between pages; `seen`, the pages moved. Null when the pages show the scale they are
     *  laid out at. */
    #live: LiveZoom | null = null;
    /** The scale a zoom under way shows. */
    #liveScale = 1;
    /** Ends the zoom under way once it has paused this long (see `#settle`). */
    #liveTimer = 0;
    /** The next drawing of the part in view at the scale a zoom under way shows, or 0. */
    #liveDetailTimer = 0;
    #liveDetailBusy = false;
    /** The scale the part in view was last drawn at during a zoom. */
    #liveDetailScale = 1;
    /** The next drawing of the reserves (see `RESERVE`), or 0; and the reserves being drawn. */
    #reserveTimer = 0;
    #reserving: RenderTask[] = [];

    /** Shows the pages at `s` about the viewport point `at`, for one frame of a zoom: while the same zoom goes on (the
     *  same `at`, not scrolled since), by scaling the pages laid out as they are, and the part in view drawn anew at
     *  `s` every so often; laid out at `s` once it pauses (and, zooming out, every so often, to bring in the pages it
     *  shows). A fit of the page is laid out at once, as is a zoom without a point. */
    #zoomFrame(at: { x: number; y: number } | null, s: number): void {
        const live = this.#live;
        const scrolled = live !== null && (live.left !== this.#scroller.scrollLeft || live.top !== this.#scroller.scrollTop);
        if (at === null || this.#snapTo !== 0 || (live !== null && (live.at.x !== at.x || live.at.y !== at.y || scrolled))) this.#settle();
        if (at === null || this.#snapTo !== 0) {
            this.#relayout(at, s);
            return;
        }
        const now = performance.now();
        if (this.#live === null) {
            const held = this.#heldAt(at);
            if (held === null) {
                this.#relayout(at, s);
                return;
            }
            this.#liveDetailScale = this.#scale;
            const style = getComputedStyle(this.#column);
            this.#live = {
                base: this.#scale,
                at,
                held,
                since: now,
                left: this.#scroller.scrollLeft,
                top: this.#scroller.scrollTop,
                column: { top: parseFloat(style.paddingTop) || 0, bottom: parseFloat(style.paddingBottom) || 0, gap: parseFloat(style.rowGap) || 0 },
                seen: new Set(),
            };
        }
        const base = this.#live.base;
        this.#placeLive(this.#live, s);
        this.#liveScale = s;
        this.#zoomedAt = now;
        this.#events.scale(s);
        clearTimeout(this.#liveTimer);
        if (s < base && now - this.#live.since > ZOOM_OUT_LAYOUT_MS) this.#settle();
        else this.#liveTimer = window.setTimeout(() => this.#settle(), ZOOM_PAUSE_MS);
        this.#scheduleLiveDetail();
    }

    /** Where the pages are, in the scroller's content, laid out at the scale `s`: each page's left and top edges, and
     *  the content's width and height. As the frame's styles lay them out: a column at least as wide as the view, each
     *  page in its middle, `column` the padding above and below and the gap between pages. */
    #layoutAt(s: number, column: { readonly top: number; readonly bottom: number; readonly gap: number }): { x: number[]; y: number[]; width: number; height: number } {
        const width = Math.max(this.#scroller.clientWidth, ...this.#pages.map(p => p.width * s));
        const x: number[] = [];
        const y: number[] = [];
        let top = column.top;
        for (const p of this.#pages) {
            x.push((width - p.width * s) / 2);
            y.push(top);
            top += p.height * s + column.gap;
        }
        return { x, y, width, height: top - (this.#pages.length > 0 ? column.gap : 0) + column.bottom };
    }

    /** Moves and scales each page that is in view, laid out as it is or as it will be, to where laying the pages out at
     *  `s` puts it, scrolled so as to keep `live.held` under `live.at` as far as the view can be scrolled: what the
     *  layout at `s` will show, shown now. */
    #placeLive(live: LiveZoom, s: number): void {
        const from = this.#layoutAt(live.base, live.column);
        const to = this.#layoutAt(s, live.column);
        const i = this.#pages.indexOf(live.held.page);
        const port = this.#scroller.getBoundingClientRect();
        // The held point, from the view's top-left corner (inside its border).
        const ax = live.at.x - port.left - this.#scroller.clientLeft;
        const ay = live.at.y - port.top - this.#scroller.clientTop;
        const scrollTo = (want: number, content: number, view: number): number => Math.min(Math.max(0, content - view), Math.max(0, want));
        const left = scrollTo((to.x[i] ?? 0) + live.held.fx * live.held.page.width * s - ax, to.width, this.#scroller.clientWidth);
        const top = scrollTo((to.y[i] ?? 0) + live.held.fy * live.held.page.height * s - ay, to.height, this.#scroller.clientHeight);
        const k = s / live.base;
        // Zooming in, the pages show their reserves: scaled up, they stay sharp. Zooming out, the canvases (a reserve
        // scaled down by more than half would flicker).
        this.#column.classList.toggle('is-zooming-in', k > 1);
        const viewW = this.#scroller.clientWidth;
        const viewH = this.#scroller.clientHeight;
        this.#pages.forEach((p, n) => {
            const bx = (from.x[n] ?? 0) - live.left;
            const by = (from.y[n] ?? 0) - live.top;
            const tx = (to.x[n] ?? 0) - left;
            const ty = (to.y[n] ?? 0) - top;
            const inView = (x: number, y: number, w: number, h: number): boolean => x < viewW && x + w > 0 && y < viewH && y + h > 0;
            if (inView(bx, by, p.width * live.base, p.height * live.base) || inView(tx, ty, p.width * s, p.height * s)) {
                p.el.style.transformOrigin = '0 0';
                // Its own layer while the zoom goes on: moved and scaled by the compositor, not painted again.
                p.el.style.willChange = 'transform';
                p.el.style.transform = `translate(${tx - bx}px, ${ty - by}px) scale(${k})`;
                live.seen.add(p);
            } else if (live.seen.delete(p)) {
                p.el.style.transform = '';
                p.el.style.willChange = '';
            }
        });
    }

    /** The page level with the viewport point `at` (or the nearest), and where in it `at` is, as fractions of its size:
     *  the point the last zoom held, while it is the same point and the view has not been scrolled since. Null when no
     *  page has a size. */
    #heldAt(at: { x: number; y: number }): { page: PageView; fx: number; fy: number } | null {
        const last = this.#held;
        if (
            last !== null &&
            last.at.x === at.x &&
            last.at.y === at.y &&
            last.left === this.#scroller.scrollLeft &&
            last.top === this.#scroller.scrollTop &&
            this.#pages.includes(last.page)
        )
            return last;
        let held: { page: PageView; fx: number; fy: number } | null = null;
        let away = Infinity;
        for (const page of this.#pages) {
            const r = page.el.getBoundingClientRect();
            const d = at.y < r.top ? r.top - at.y : at.y > r.bottom ? at.y - r.bottom : 0;
            if (d < away && r.width > 0 && r.height > 0) {
                away = d;
                held = { page, fx: (at.x - r.left) / r.width, fy: (at.y - r.top) / r.height };
            }
        }
        return held;
    }

    /** Lays the pages out at the scale the zoom under way shows, if one is. */
    #settle(): void {
        const live = this.#live;
        if (live !== null) this.#relayout(live.at, this.#liveScale);
    }

    /** Draws, in a moment, the part in view of each page in view at the scale the zoom under way shows, when its
     *  canvas is less dense than the screen at that scale; again once drawn, while the zoom goes on to another scale. */
    #scheduleLiveDetail(): void {
        if (this.#liveDetailTimer !== 0 || this.#liveDetailBusy) return;
        this.#liveDetailTimer = window.setTimeout(() => {
            this.#liveDetailTimer = 0;
            if (this.#live === null) return;
            const s = this.#liveScale;
            const port = this.#scroller.getBoundingClientRect();
            const seen = this.#pages.filter(p => {
                const r = p.el.getBoundingClientRect();
                return r.bottom > port.top && r.top < port.bottom;
            });
            this.#liveDetailBusy = true;
            // Zooming in, drawn denser than the screen: it stays sharp for a while as the zoom goes on.
            const ahead = s > this.#liveDetailScale ? ZOOM_IN_AHEAD : 1;
            this.#liveDetailScale = s;
            void Promise.all(seen.map(p => this.#drawDetail(p, s, ahead).catch(() => undefined))).finally(() => {
                this.#liveDetailBusy = false;
                if (this.#live !== null && this.#liveScale !== s) this.#scheduleLiveDetail();
            });
        }, LIVE_DETAIL_MS);
    }

    /** Lays the pages out at `s` (by default the zoom's scale). What is under the viewport point `at` stays there
     *  across a change of scale; without `at`, what is in the middle of the view, vertically. */
    #relayout(at: { x: number; y: number } | null = null, s = this.#target): void {
        // Laid out for another reason (a new build, a resize) during a zoom: the zoom's point is held all the same.
        at ??= this.#live?.at ?? null;
        const before = this.#scale;
        // The page level with `at` (or the nearest), and where in it `at` is, as fractions of its size: during a zoom,
        // the point it holds.
        const held = at === null ? null : (this.#live?.held ?? this.#heldAt(at));
        // The point in the middle of the view, as a fraction of the content, kept in the middle across the change.
        const scrollable = this.#scroller.scrollHeight > this.#scroller.clientHeight + 1;
        const anchor = scrollable ? (this.#scroller.scrollTop + this.#scroller.clientHeight / 2) / this.#scroller.scrollHeight : null;
        // A zoom under way ends here: the pages are laid out at the scale they showed scaled (`held` was read so).
        for (const p of this.#live?.seen ?? []) {
            p.el.style.transform = '';
            p.el.style.willChange = '';
        }
        this.#live = null;
        this.#column.classList.remove('is-zooming-in');
        clearTimeout(this.#liveTimer);
        this.#scale = s;
        for (const p of this.#pages) {
            p.el.style.width = `${p.width * s}px`;
            p.el.style.height = `${p.height * s}px`;
            p.el.style.setProperty('--scale-factor', String(s));
            p.el.style.setProperty('--total-scale-factor', String(s));
        }
        if (Math.abs(before - s) > 1e-6) {
            if (held !== null && at !== null) {
                const now = held.page.el.getBoundingClientRect();
                this.#scroller.scrollBy({ left: now.left + held.fx * now.width - at.x, top: now.top + held.fy * now.height - at.y, behavior: 'instant' });
                this.#held = { at, page: held.page, fx: held.fx, fy: held.fy, left: this.#scroller.scrollLeft, top: this.#scroller.scrollTop };
            } else if (anchor !== null) this.#scroller.scrollTop = anchor * this.#scroller.scrollHeight - this.#scroller.clientHeight / 2;
            this.#zoomedAt = performance.now();
            this.#events.scale(s);
            this.#drawOverlays();
            // The text scales with the page at once, and what is selected in it stays selected (see `#render`): its
            // highlight is drawn again where the text is now.
            if (this.#hasSelection()) this.#redrawSelection();
            // While the zoom goes on, the pages in view are drawn again every so often, not only once it stops: a page
            // stretched far beyond the scale it was drawn at looks blurred.
            this.#scheduleRender(120, ZOOM_REDRAW_MS);
        } else this.#scheduleRender(120);
        this.#trackPage();
    }

    /** Tells the app the page that fills most of the view, when that changed. */
    #trackPage(): void {
        const top = this.#scroller.scrollTop;
        const bottom = top + this.#scroller.clientHeight;
        let best = 0;
        let most = 0;
        for (const [i, p] of this.#pages.entries()) {
            const shown = Math.min(bottom, p.el.offsetTop + p.el.offsetHeight) - Math.max(top, p.el.offsetTop);
            if (shown > most) {
                most = shown;
                best = i + 1;
            }
            if (p.el.offsetTop > bottom) break;
        }
        if (best === 0 || best === this.#current) return;
        this.#current = best;
        this.#events.page(best);
    }

    /** Draws the pages near the view in `delay` ms, unless asked again meanwhile; asked again and again, at the latest
     *  `most` ms after the first ask. */
    #scheduleRender(delay: number, most = Infinity): void {
        const now = performance.now();
        this.#renderBy = Math.min(this.#renderBy, now + most);
        clearTimeout(this.#renderTimer);
        this.#renderTimer = window.setTimeout(
            () => {
                this.#renderBy = Infinity;
                void this.#renderVisible();
            },
            Math.max(0, Math.min(delay, this.#renderBy - now)),
        );
    }

    async #renderVisible(): Promise<void> {
        // Drawn for what is in view once that is drawn and the view rests.
        this.#cancelReserves();
        const s = this.#scale;
        // The pages within one view's height above or below the view; while zooming, only those in it.
        const zooming = this.#layoutFrame !== 0 || this.#touch !== null || performance.now() - this.#zoomedAt < 100;
        const reach = zooming ? 0 : this.#scroller.clientHeight;
        const top = this.#scroller.scrollTop - reach;
        const bottom = this.#scroller.scrollTop + this.#scroller.clientHeight + reach;
        const todo = this.#pages.filter(
            p => p.el.offsetTop < bottom && p.el.offsetTop + p.el.offsetHeight > top && (p.drawn !== s || p.textOf !== p.proxy || this.#detailWanted(p) !== null),
        );
        await Promise.all(todo.map(p => this.#render(p)));
        if (s === this.#scale) this.#scheduleReserve();
    }

    /** Draws the reserves (see `#drawReserves`) once the view has rested `RESERVE_MS`, unless it is drawn again
     *  meanwhile. */
    #scheduleReserve(): void {
        clearTimeout(this.#reserveTimer);
        this.#reserveTimer = window.setTimeout(() => {
            this.#reserveTimer = 0;
            void this.#drawReserves();
        }, RESERVE_MS);
    }

    /** Stops the reserves being drawn, and the next drawing of them. */
    #cancelReserves(): void {
        clearTimeout(this.#reserveTimer);
        this.#reserveTimer = 0;
        for (const task of this.#reserving) task.cancel();
        this.#reserving = [];
    }

    /** Removes `view`'s reserve, if it has one. */
    #dropReserve(view: PageView): void {
        if (view.reserve === null) return;
        view.reserve.canvas.remove();
        view.reserve.canvas.width = 0;
        view.reserve = null;
    }

    /** Draws, for each page in view drawn at the scale laid out, the part in view `RESERVE` times denser than the
     *  screen (fewer, for a part too large for `MAX_PIXELS`), unless its reserve already covers that part at this
     *  scale or would be no denser than what the page shows. Not while a zoom goes on: it draws again once laid out. */
    async #drawReserves(): Promise<void> {
        if (this.#live !== null || this.#layoutFrame !== 0) return;
        const s = this.#scale;
        const dpr = window.devicePixelRatio || 1;
        const port = this.#scroller.getBoundingClientRect();
        const tasks: Promise<void>[] = [];
        const mine: RenderTask[] = [];
        for (const view of this.#pages) {
            const page = view.el.getBoundingClientRect();
            if (page.bottom <= port.top || page.top >= port.bottom || view.drawn !== s || view.drawnOf !== view.proxy) continue;
            const x = Math.floor(Math.max(0, port.left - page.left));
            const y = Math.floor(Math.max(0, port.top - page.top));
            const want = { x, y, width: Math.ceil(Math.min(page.width, port.right - page.left)) - x, height: Math.ceil(Math.min(page.height, port.bottom - page.top)) - y };
            if (want.width <= 0 || want.height <= 0) continue;
            const r = view.reserve;
            if (r !== null && r.proxy === view.proxy && r.scale === s && covers(r, s, want)) continue;
            const density = Math.min(dpr * RESERVE, Math.sqrt(MAX_PIXELS / (want.width * want.height)));
            const shown = Math.max(view.density, view.detail !== null && view.detail.proxy === view.proxy ? (dpr * view.detail.ahead * view.detail.scale) / s : 0);
            if (density <= shown * 1.05) continue;
            const proxy = view.proxy;
            const canvas = document.createElement('canvas');
            canvas.className = 'pv-reserve';
            canvas.width = Math.floor(want.width * density);
            canvas.height = Math.floor(want.height * density);
            const task = proxy.render({ canvas, viewport: proxy.getViewport({ scale: s }), transform: [density, 0, 0, density, -want.x * density, -want.y * density] });
            this.#reserving.push(task);
            mine.push(task);
            tasks.push(
                task.promise.then(
                    () => {
                        if (view.proxy !== proxy || view.drawnOf !== proxy || this.#scale !== s) {
                            canvas.width = 0;
                            return;
                        }
                        const part = { x: want.x / s, y: want.y / s, width: want.width / s, height: want.height / s };
                        placeIn(canvas, part, view);
                        this.#dropReserve(view);
                        // Over the detail drawn for the view at rest, which it is denser than.
                        (view.detail?.canvas ?? view.canvas).after(canvas);
                        view.reserve = { ...part, canvas, proxy, scale: s, density };
                    },
                    () => {
                        canvas.width = 0;
                    },
                ),
            );
        }
        await Promise.all(tasks);
        this.#reserving = this.#reserving.filter(t => !mine.includes(t));
    }

    /** Draws `view` at the scale shown when it gets to it. A page already being drawn is drawn once more after that,
     *  however often it is asked meanwhile. Resolves once it is drawn. */
    #render(view: PageView): Promise<void> {
        view.again = true;
        view.rendering ??= (async (): Promise<void> => {
            while (view.again) {
                view.again = false;
                await this.#draw(view).catch(() => undefined);
            }
            view.rendering = null;
        })();
        return view.rendering;
    }

    /** Draws `view` at the scale shown: its canvas, when it shows another scale or build; its text layer, when it
     *  holds another build's text (not under two fingers: a touch whose target leaves the page is no longer told of
     *  here); then the detail over the part in view, when the canvas is drawn less densely than the screen's pixels.
     *  The new canvas and text layer are swapped in together. */
    async #draw(view: PageView): Promise<void> {
        const proxy = view.proxy;
        const s = this.#scale;
        const vp = proxy.getViewport({ scale: s });
        let canvas: HTMLCanvasElement | null = null;
        let density = view.density;
        if (view.drawn !== s || view.drawnOf !== proxy) {
            density = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (vp.width * vp.height)));
            canvas = document.createElement('canvas');
            canvas.width = Math.floor(vp.width * density);
            canvas.height = Math.floor(vp.height * density);
            await proxy.render({ canvas, viewport: vp, transform: density === 1 ? undefined : [density, 0, 0, density, 0, 0] }).promise;
        }
        let text: HTMLDivElement | null = null;
        if (view.textOf !== proxy && this.#touch === null) {
            text = document.createElement('div');
            text.className = 'textLayer';
            const layer = new TextLayer({ textContentSource: await proxy.getTextContent(), container: text, viewport: vp });
            await layer.render();
            // Each span knows its item (spans for empty items are not in the page, so the order alone does not say).
            layer.textDivs.forEach((d, i) => (d.dataset['run'] = String(i)));
            const end = document.createElement('div');
            end.className = 'endOfContent';
            text.append(end);
        }
        // A newer build may have replaced the page meanwhile; it draws itself.
        if (view.proxy !== proxy) return;
        if (canvas !== null) {
            const old = view.canvas;
            old.replaceWith(canvas);
            // Its memory goes now, not when the collector gets to it.
            old.width = 0;
            view.canvas = canvas;
            view.drawn = s;
            view.drawnOf = proxy;
            view.density = density;
            // A detail of another build, or over a canvas as dense as the screen, is not needed.
            if (view.detail !== null && (view.detail.proxy !== proxy || density >= (window.devicePixelRatio || 1) * 0.99)) {
                view.detail.canvas.remove();
                view.detail.canvas.width = 0;
                view.detail = null;
            }
        }
        if (text !== null) {
            const selecting = view.text.classList.contains('selecting');
            const kept = this.#selectionIn(view.text);
            view.text.replaceWith(text);
            view.text = text;
            if (selecting) text.classList.add('selecting');
            if (kept !== null) this.#restoreSelection(kept, text);
            view.textOf = proxy;
            this.#refine(view);
        }
        if (s === this.#scale) await this.#drawDetail(view);
    }

    /** The part of `view` (CSS pixels from its top-left corner at the scale `s`, by default the one laid out; during a
     *  zoom, the one it shows) that a detail should cover: what is in view and a quarter of the view around it. Null
     *  when none is wanted: the page's canvas, shown at `s`, is as dense as the screen, the page is out of view, or the
     *  detail drawn covers what is in view at `s`. */
    #detailWanted(view: PageView, s = this.#scale): { x: number; y: number; width: number; height: number } | null {
        const dpr = window.devicePixelRatio || 1;
        if (view.drawn === 0 || (view.density * view.drawn) / s >= dpr * 0.99) return null;
        const page = view.el.getBoundingClientRect();
        const port = this.#scroller.getBoundingClientRect();
        const d = view.detail;
        const seen = {
            left: Math.max(port.left, page.left),
            top: Math.max(port.top, page.top),
            right: Math.min(port.right, page.right),
            bottom: Math.min(port.bottom, page.bottom),
        };
        if (seen.right <= seen.left || seen.bottom <= seen.top) return null;
        const inView = { x: seen.left - page.left, y: seen.top - page.top, width: seen.right - seen.left, height: seen.bottom - seen.top };
        // Drawn ahead for a zoom that has stopped: drawn again as dense as the screen.
        if (d !== null && d.proxy === view.proxy && d.scale === s && (d.ahead === 1 || this.#live !== null) && covers(d, s, inView)) return null;
        // Zooming in, the reserve shows what is in view densely enough.
        const r = view.reserve;
        if (this.#live !== null && s > this.#live.base && r !== null && r.proxy === view.proxy && (r.density * r.scale) / s >= dpr * 0.99 && covers(r, s, inView)) return null;
        const mx = port.width / 4;
        const my = port.height / 4;
        const x = Math.floor(Math.max(0, seen.left - mx - page.left));
        const y = Math.floor(Math.max(0, seen.top - my - page.top));
        return { x, y, width: Math.ceil(Math.min(page.width, seen.right + mx - page.left)) - x, height: Math.ceil(Math.min(page.height, seen.bottom + my - page.top)) - y };
    }

    /** Draws the part of `view` in view at the scale `s` (by default the one laid out; during a zoom, the one it shows)
     *  and the screen's density over its canvas, when its canvas shown at `s` is less dense (a page zoomed far in would
     *  need too many pixels whole; a zoom under way stretches it). The detail is placed in fractions of the page, so it
     *  stays in place while the page is zoomed further, until it is drawn again. */
    async #drawDetail(view: PageView, s = this.#scale, ahead = 1): Promise<void> {
        const want = this.#detailWanted(view, s);
        if (want === null) return;
        const proxy = view.proxy;
        const density = Math.min((window.devicePixelRatio || 1) * ahead, Math.sqrt(MAX_PIXELS / (want.width * want.height)));
        const canvas = document.createElement('canvas');
        canvas.className = 'pv-detail';
        canvas.width = Math.floor(want.width * density);
        canvas.height = Math.floor(want.height * density);
        await proxy.render({ canvas, viewport: proxy.getViewport({ scale: s }), transform: [density, 0, 0, density, -want.x * density, -want.y * density] }).promise;
        if (view.proxy !== proxy || view.drawnOf !== proxy) return;
        const at = { proxy, scale: s, ahead, x: want.x / s, y: want.y / s, width: want.width / s, height: want.height / s };
        placeIn(canvas, at, view);
        if (view.detail !== null) {
            view.detail.canvas.remove();
            view.detail.canvas.width = 0;
        }
        // During a zoom, over the reserve, which it is drawn because that is not dense enough; at rest, under it.
        (this.#live !== null ? (view.reserve?.canvas ?? view.canvas) : view.canvas).after(canvas);
        view.detail = { ...at, canvas };
    }

    /** The selection, if it has an end in `layer`: each end as its text run and offset there when it is in `layer`
     *  (run -1: in the layer but in no run; `offset` is then 0 for before its text and 1 for after), or as the node it is
     *  at when it is elsewhere. */
    #selectionIn(layer: HTMLElement): KeptSelection | null {
        const selection = window.getSelection();
        if (selection === null || selection.isCollapsed || selection.anchorNode === null || selection.focusNode === null) return null;
        if (!layer.contains(selection.anchorNode) && !layer.contains(selection.focusNode)) return null;
        const end = (node: Node, offset: number): KeptEnd => {
            if (!layer.contains(node)) return { node, offset };
            const span = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('span[data-run]') ?? null;
            if (span !== null) return { run: Number(span.dataset['run']), offset: offsetInRun(span, node, offset) };
            return { run: -1, offset: node === layer && offset === 0 ? 0 : 1 };
        };
        return { anchor: end(selection.anchorNode, selection.anchorOffset), focus: end(selection.focusNode, selection.focusOffset) };
    }

    /** Selects in `layer`, the text layer that replaced the one `kept` was read from, what was selected there, with
     *  its direction. Replacing the layer collapsed the selection; this runs before anything is told of that. */
    #restoreSelection(kept: KeptSelection, layer: HTMLElement): void {
        const at = (e: KeptEnd): [Node, number] => {
            if ('node' in e) return [e.node, e.offset];
            const span = e.run < 0 ? null : layer.querySelector(`span[data-run="${e.run}"]`);
            const place = span === null ? null : placeInRun(span, Math.min(e.offset, span.textContent.length));
            if (place !== null) return [place.node, place.offset];
            return [layer, e.offset === 0 ? 0 : layer.childNodes.length];
        };
        const [an, ao] = at(kept.anchor);
        const [fn, fo] = at(kept.focus);
        if (!an.isConnected || !fn.isConnected) return;
        window.getSelection()?.setBaseAndExtent(an, ao, fn, fo);
        this.#redrawSelection();
    }

    /** Which marks are under the pointer: each box is tested by its place on screen, since marks sit under the text. */
    readonly #onPointerMove = (e: PointerEvent): void => {
        if (e.pointerType === 'touch' || e.buttons !== 0) {
            this.#offLink();
            this.#pointer = null;
            this.#hoverPresence(null, null);
            return this.#hover([], null);
        }
        this.#linkHover(e);
        this.#pointer = { x: e.clientX, y: e.clientY };
        this.#presenceUnderPointer();
        const hits = new Map<string, DOMRect>();
        for (const b of this.#markBoxes) {
            const r = b.el.getBoundingClientRect();
            if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom && !hits.has(b.id)) hits.set(b.id, r);
        }
        const area = (id: string): number => this.#markBoxes.filter(b => b.id === id).reduce((n, b) => n + b.el.offsetWidth * b.el.offsetHeight, 0);
        const ids = [...hits.keys()].toSorted((a, b) => area(a) - area(b));
        const r = ids[0] === undefined ? undefined : hits.get(ids[0]);
        this.#hover(ids, r === undefined ? null : { left: r.left, top: r.top, right: r.right, bottom: r.bottom }, e.clientX);
    };

    /** Tells the app which picture is under the pointer, and where it is: after the pointer moves, and after every
     *  redraw of the pictures (they may have moved, as on zoom, or be someone else's). */
    #presenceUnderPointer(): void {
        const p = this.#pointer;
        const over =
            p === null
                ? undefined
                : this.#presenceShown.find(d => {
                      const r = d.el.getBoundingClientRect();
                      return p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
                  });
        const dot = over?.el.getBoundingClientRect();
        this.#hoverPresence(over?.index ?? null, dot === undefined ? null : { left: dot.left, top: dot.top, right: dot.right, bottom: dot.bottom });
    }

    /** Tells the app the pointer is over the `index`th presence's picture at `rect`, or over none (null), when that
     *  differs from what it was last told. */
    #hoverPresence(index: number | null, rect: ViewportRect | null): void {
        const key = index === null || rect === null ? '' : `${index} ${rect.left} ${rect.top} ${rect.right} ${rect.bottom}`;
        if (key === this.#presenceHovered) return;
        this.#presenceHovered = key;
        if (key === '') this.#events.presenceHover(null, null);
        else this.#events.presenceHover(index, rect);
    }

    #hover(ids: readonly string[], rect: ViewportRect | null, x = 0): void {
        const key = ids.join(' ');
        if (key === this.#hovered) return;
        this.#hovered = key;
        this.#events.marksHover(ids, rect, x);
    }

    // --- links ---------------------------------------------------------------------------------------------------------

    /** Reads `view`'s links from its page's annotations: the PDF's own, so the preview has exactly the links the
     *  exported PDF has (a LaTeX document without hyperref has none). */
    async #readLinks(view: PageView): Promise<void> {
        const proxy = view.proxy;
        const annotations: unknown[] = await proxy.getAnnotations({ intent: 'display' }).catch(() => []);
        if (view.proxy !== proxy) return;
        const vp = proxy.getViewport({ scale: 1 });
        const links: PageLink[] = [];
        for (const a of annotations) {
            if (typeof a !== 'object' || a === null || !('subtype' in a) || a.subtype !== 'Link' || !('rect' in a) || !Array.isArray(a.rect)) continue;
            const [ax, ay, bx, by] = a.rect.map(Number);
            if (ax === undefined || ay === undefined || bx === undefined || by === undefined) continue;
            const [x1, y1]: number[] = vp.convertToViewportPoint(ax, ay);
            const [x2, y2]: number[] = vp.convertToViewportPoint(bx, by);
            if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) continue;
            const url = 'url' in a && typeof a.url === 'string' ? a.url : null;
            const dest = 'dest' in a && (typeof a.dest === 'string' || Array.isArray(a.dest)) ? (a.dest as string | unknown[]) : null;
            if (url === null && dest === null) continue;
            const whole = { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
            // A link over several lines may be one annotation with a box (quadrilateral) per line.
            const parts: Rect[] = [];
            const q: unknown = 'quadPoints' in a ? a.quadPoints : null;
            const quads: number[] = Array.isArray(q) ? q.map(Number) : q instanceof Float32Array || q instanceof Float64Array ? Array.from(q) : [];
            for (let i = 0; i + 8 <= quads.length && quads.length > 8; i += 8) {
                const xs: number[] = [];
                const ys: number[] = [];
                for (let k = 0; k < 8; k += 2) {
                    const [px, py]: number[] = vp.convertToViewportPoint(quads[i + k] ?? 0, quads[i + k + 1] ?? 0);
                    xs.push(px ?? 0);
                    ys.push(py ?? 0);
                }
                parts.push({ x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) });
            }
            if (parts.length === 0) parts.push(whole);
            links.push({ box: parts[0] ?? whole, parts, url, dest });
        }
        view.links = joinLines(links);
        // For browser tests: how many links the page has.
        view.el.dataset['links'] = String(links.length);
    }

    /** The link under the viewport point (`x`, `y`), with its page number, or null. */
    #linkUnder(x: number, y: number): { link: PageLink; page: number; view: PageView } | null {
        const s = this.scale;
        for (const [i, view] of this.#pages.entries()) {
            if (view.links.length === 0) continue;
            const r = view.el.getBoundingClientRect();
            if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
            const link = linkAt(view.links, (x - r.left) / s, (y - r.top) / s);
            return link === null ? null : { link, page: i + 1, view };
        }
        return null;
    }

    /** Marks the link under the pointer and asks for its preview; Ctrl (⌘) shows that a click would follow it. */
    #linkHover(e: PointerEvent): void {
        this.#scroller.classList.toggle('pv-following', e.ctrlKey || e.metaKey);
        const at = this.#linkUnder(e.clientX, e.clientY);
        // On the way to the link's card, the link stays hovered: the card stays for the pointer to reach it.
        if (at === null && this.#previews.hold(e.clientX, e.clientY)) return;
        if (at === null) return this.#offLink();
        if (this.#overLink?.link !== at.link) {
            this.#offLink();
            // Every line of the link, not only the one under the pointer.
            const els = at.link.parts.map(p => box(p, this.scale, 'pv-link-hover', 1));
            at.view.decor.append(...els);
            this.#overLink = { link: at.link, page: at.page, els };
            this.#scroller.classList.add('pv-on-link');
        }
        // The card goes by the line under the pointer.
        const under =
            this.#overLink.els.map(el => el.getBoundingClientRect()).find(r => e.clientY >= r.top - 1 && e.clientY <= r.bottom + 1) ??
            this.#overLink.els[0]?.getBoundingClientRect();
        if (under !== undefined) this.#previews.enter(at.link, at.page, under, e.clientX);
    }

    #offLink(): void {
        if (this.#overLink === null) return;
        for (const el of this.#overLink.els) el.remove();
        this.#overLink = null;
        this.#scroller.classList.remove('pv-on-link');
        this.#previews.leave();
    }

    readonly #onLinkKey = (e: KeyboardEvent): void => {
        if (e.key === 'Control' || e.key === 'Meta') this.#scroller.classList.toggle('pv-following', e.type === 'keydown');
        if (e.type !== 'keydown') return;
        if (e.key === 'Escape' && this.#previews.visible) this.#previews.hideNow();
        else if (e.key === 'ArrowLeft' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && this.#back.length > 0) {
            e.preventDefault();
            this.back();
        }
    };

    /** The text of page `n` that lies in `b` (PDF points from the page's top-left), from its text layer. */
    #textIn(n: number, b: Rect): string {
        const view = this.#pages[n - 1];
        if (view === undefined) return '';
        const r = view.el.getBoundingClientRect();
        const s = this.scale;
        // The text of each run inside, its pieces (fit.ts) joined as one.
        const out: { run: HTMLElement; text: string }[] = [];
        const x0 = r.left + b.x * s - 2;
        const x1 = r.left + (b.x + b.width) * s + 2;
        const y0 = r.top + b.y * s - 2;
        const y1 = r.top + (b.y + b.height) * s + 2;
        const inside = (t: DOMRect): boolean => {
            const x = (t.left + t.right) / 2;
            const y = (t.top + t.bottom) / 2;
            return x >= x0 && x <= x1 && y >= y0 && y <= y1;
        };
        const range = document.createRange();
        for (const run of textRuns(view.el)) {
            const t = run.box;
            if (t.right < x0 || t.left > x1 || t.bottom < y0 || t.top > y1) continue;
            if (inside(t)) {
                out.push({ run: run.run, text: run.text.data });
                continue;
            }
            // A run longer than the link (a line of Typst's text): its characters inside the link.
            let part = '';
            for (let i = 0; i < run.text.length; i++) {
                range.setStart(run.text, i);
                range.setEnd(run.text, i + 1);
                if (inside(range.getBoundingClientRect())) part += run.text.data[i] ?? '';
            }
            if (part !== '') out.push({ run: run.run, text: part });
        }
        return out.map((o, i) => (i > 0 && out[i - 1]?.run !== o.run ? ' ' : '') + o.text).join('');
    }

    /** Follows `link` of page `n`: a web address opens in a new tab; a place in the document is scrolled to, a third
     *  of the way down the view, and what is there flashes. Alt+← (`back`) returns. */
    async #follow(link: PageLink, n: number): Promise<void> {
        this.#previews.hideNow();
        if (link.url !== null) {
            if (openable(link.url)) this.#events.open(link.url);
            return;
        }
        const target = await this.#previews.target(link, n);
        const view = target === null ? undefined : this.#pages[target.place.page - 1];
        if (target === null || view === undefined) return;
        const s = this.scale;
        this.#back.push({ top: this.#scroller.scrollTop, left: this.#scroller.scrollLeft });
        if (this.#back.length > 100) this.#back.shift();
        const y = target.place.y ?? 0;
        const behavior = document.visibilityState === 'visible' ? 'smooth' : 'instant';
        this.#scroller.scrollTo({ top: view.el.offsetTop + y * s - this.#scroller.clientHeight / 3, behavior });
        const region = await this.#previews.region(target, target.kind === 'figure' ? 'figure' : 'page');
        const flash = region === null ? { x: 0, y, width: view.width, height: 14 } : target.kind === 'figure' ? region : { ...region, height: Math.min(region.height, 28) };
        const f = box(flash, s, 'pv-flash', 3);
        view.marks.append(f);
        f.addEventListener('animationend', () => f.remove());
    }

    /** Back to where the view was before the last link followed; nothing when no link was followed. */
    back(): void {
        const at = this.#back.pop();
        if (at === undefined) return;
        this.#scroller.scrollTo({ top: at.top, left: at.left, behavior: document.visibilityState === 'visible' ? 'smooth' : 'instant' });
    }

    // --- overlays ------------------------------------------------------------------------------------------------------

    setMarks(marks: readonly PreviewMark[]): void {
        this.#marks = marks;
        this.#drawOverlays();
    }

    /** Shows the selection made in the source (`lines`; null: none). There is one selection: text selected here goes. */
    setMirror(lines: SourceLines | null): void {
        this.#mirror = lines;
        if (this.#hasSelection()) window.getSelection()?.removeAllRanges();
        this.#drawOverlays();
    }

    setPresence(presence: readonly PreviewPresence[]): void {
        this.#presence = presence;
        // The app forgets its tooltip for the old list: what the pointer is over is said again, after the redraw.
        this.#presenceHovered = undefined;
        this.#drawOverlays();
    }

    /** The boxes of a range of source lines, merged per typeset line, grouped by page number. */
    #linesBoxes(lines: SourceLines): Map<number, Rect[]> {
        const out = new Map<number, Rect[]>();
        if (this.#sync === null) return out;
        const first = Math.min(lines.startLine, lines.endLine);
        const last = Math.min(Math.max(lines.startLine, lines.endLine), first + 400);
        for (let l = first; l <= last; l++) {
            // In a range of lines, one without words shows nothing: the coarse map puts the paragraph it ends on it.
            if (first !== last && this.#precise?.hasWords(lines.file, l) === false) continue;
            for (const b of this.#sync.segments(lines.file, l, first === last)) {
                const list = out.get(b.page) ?? [];
                list.push(b);
                out.set(b.page, list);
            }
        }
        for (const [page, rects] of out) out.set(page, mergeLineRects(rects));
        return out;
    }

    #drawOverlays(): void {
        for (const p of this.#pages) {
            // A jump's flash outlives a redraw (its words' boxes may be refined meanwhile); it removes itself.
            p.marks.replaceChildren(...p.marks.querySelectorAll(':scope > .pv-flash'));
            p.decor.replaceChildren();
        }
        const s = this.scale;
        // To the word where the range has columns and the sync to the word places both ends; else its lines.
        const paint = (lines: SourceLines, cls: string, id: string | null): void => {
            for (const [n, rects] of this.#exactBoxes(lines) ?? this.#linesBoxes(lines)) {
                const page = this.#pages[n - 1];
                if (page === undefined) continue;
                for (const r of rects) {
                    const el = box(r, s, `pv-hl ${cls}`, 1.5);
                    page.marks.append(el);
                    if (id !== null) this.#markBoxes.push({ id, el });
                }
            }
        };
        this.#markBoxes = [];
        for (const m of this.#marks) paint(m, `pv-hl-${m.kind}`, m.id);
        if (this.#mirror !== null) paint(this.#mirror, 'pv-hl-mirror', null);
        if (this.#cursor !== null) {
            const at = this.#firstBox(this.#cursor);
            const page = at === null ? undefined : this.#pages[at.page - 1];
            if (at !== null && page !== undefined) {
                const bar = document.createElement('div');
                bar.className = 'pv-locator';
                bar.style.top = `${at.y * s}px`;
                bar.style.height = `${Math.max(6, at.height * s)}px`;
                page.decor.append(bar);
            }
        }
        const dots = new Map<string, HTMLDivElement>();
        this.#presenceShown = [];
        this.#presence.forEach((who, index) => {
            const at = this.#firstBox(who);
            const page = at === null ? undefined : this.#pages[at.page - 1];
            if (at === null || page === undefined) return;
            const key = `${index}\n${who.user}\n${who.initial}\n${who.hue}\n${who.picture ?? ''}`;
            const dot = this.#presenceDots.get(key) ?? presenceDot(who);
            dots.set(key, dot);
            dot.style.top = `${at.y * s + (at.height * s) / 2}px`;
            page.decor.append(dot);
            this.#presenceShown.push({ index, el: dot });
        });
        this.#presenceDots = dots;
        this.#presenceUnderPointer();
    }

    /** Where `at` shows: its word (its character) when it has a column the sync to the word can place, else the first
     *  box of its line. */
    #firstBox(at: SourcePoint): PageBox | null {
        if (this.#sync === null) return null;
        if (at.column !== undefined) {
            const word = this.#precise?.locate({ file: at.file, line: at.line, column: at.column - 1 }) ?? null;
            if (word !== null) return word;
        }
        return this.#sync.segments(at.file, at.line)[0] ?? null;
    }

    /** The boxes of a range with columns, word by word and merged per typeset line, by page; null when it has no
     *  columns or the sync to the word cannot place both ends. */
    #exactBoxes(lines: SourceLines): Map<number, Rect[]> | null {
        if (lines.startColumn === undefined || lines.endColumn === undefined || this.#precise === null) return null;
        const boxes = this.#precise.range(
            { file: lines.file, line: lines.startLine, column: lines.startColumn - 1 },
            { file: lines.file, line: lines.endLine, column: lines.endColumn - 1 },
        );
        if (boxes === null) return null;
        const out = new Map<number, Rect[]>();
        for (const b of boxes) out.set(b.page, [...(out.get(b.page) ?? []), b]);
        for (const [page, rects] of out) out.set(page, mergeLineRects(rects, 0, 0.15));
        return out;
    }

    // --- navigation ----------------------------------------------------------------------------------------------------

    /** Shows `at`. `follow` scrolls only when it is outside the view, and then to the nearest place that shows it;
     *  `jump` always brings it to a third of the view's height, and flashes it; `stay` scrolls nothing. In every mode the locator bar moves there. */
    reveal(at: SourcePoint, mode: 'follow' | 'jump' | 'stay'): void {
        this.#cursor = at;
        this.#drawOverlays();
        if (mode === 'stay') return;
        const s = this.scale;
        const view = this.#scroller;
        const span = (b: PageBox): { top: number; bottom: number } | null => {
            const page = this.#pages[b.page - 1];
            return page === undefined ? null : { top: page.el.offsetTop + b.y * s, bottom: page.el.offsetTop + (b.y + b.height) * s };
        };
        const seen = (v: { top: number; bottom: number }): boolean => v.top >= view.scrollTop + 24 && v.bottom <= view.scrollTop + view.clientHeight - 24;
        // Its word where the sync to the word places it. Else its line, which may show in several places: one of them
        // in view is enough to follow it, and none is a reason to go to the nearest, not the first.
        const exact = at.column === undefined ? null : (this.#precise?.locate({ file: at.file, line: at.line, column: at.column - 1 }) ?? null);
        const spans = (exact === null ? (this.#sync?.segments(at.file, at.line) ?? []) : [exact]).map(span).filter(v => v !== null);
        const middle = view.scrollTop + view.clientHeight / 2;
        const away = (v: { top: number; bottom: number }): number => Math.abs((v.top + v.bottom) / 2 - middle);
        const nearest = mode === 'jump' ? spans[0] : spans.toSorted((p, q) => away(p) - away(q))[0];
        if (nearest === undefined) return;
        const top = nearest.top;
        const inView = spans.some(seen);
        // A glide only when someone can see it: a hidden page gets no animation frames to glide in.
        const behavior = document.visibilityState === 'visible' ? 'smooth' : 'instant';
        if (mode === 'jump' || !inView) view.scrollTo({ top: top - view.clientHeight / 3, behavior });
        if (mode === 'jump' && this.#sync !== null) {
            const word = at.column === undefined ? null : (this.#precise?.locate({ file: at.file, line: at.line, column: at.column - 1 }) ?? null);
            for (const seg of word === null ? this.#sync.segments(at.file, at.line) : [word]) {
                const p = this.#pages[seg.page - 1];
                if (p === undefined) continue;
                // Among the highlights, which multiply with the page, so the flash too leaves the glyphs dark.
                const f = box(seg, s, 'pv-flash', 3);
                p.marks.append(f);
                f.addEventListener('animationend', () => f.remove());
            }
        }
    }

    /** The source position of what is in the middle of the view. */
    centre(): SourcePoint | null {
        if (this.#sync === null) return null;
        const y = this.#scroller.scrollTop + this.#scroller.clientHeight / 2;
        // The page under the middle, or the nearest one when the middle is in the gap between two.
        const distance = (p: PageView): number => Math.max(0, p.el.offsetTop - y, y - (p.el.offsetTop + p.el.offsetHeight));
        const page = this.#pages.reduce<PageView | undefined>((best, p) => (best === undefined || distance(p) < distance(best) ? p : best), undefined);
        if (page === undefined) return null;
        const s = this.scale;
        const hit = this.#sync.backward(this.#pages.indexOf(page) + 1, page.width / 2, (y - page.el.offsetTop) / s);
        return hit === null ? null : { file: hit.file, line: hit.line };
    }

    // --- pointer and selection -----------------------------------------------------------------------------------------

    #onPointerDown = (e: PointerEvent): void => {
        this.#pointerDown = { x: e.clientX, y: e.clientY };
        const text = e.target instanceof Element ? e.target.closest('.textLayer') : null;
        if (text instanceof HTMLElement) {
            text.classList.add('selecting');
            this.#dragging = true;
            this.#prevRange = null;
            this.#dragAt = null;
            const move = (at: PointerEvent): void => {
                const over = at.target instanceof Element ? at.target : null;
                this.#dragAt = { x: at.clientX, y: at.clientY, onText: over?.closest('.textLayer span[data-run]') != null };
            };
            window.addEventListener('pointermove', move);
            const up = (): void => {
                this.#dragging = false;
                this.#dragAt = null;
                window.removeEventListener('pointermove', move);
                for (const p of this.#pages) {
                    p.text.classList.remove('selecting');
                    const end = p.text.querySelector<HTMLElement>(':scope .endOfContent');
                    if (end !== null) {
                        p.text.append(end);
                        end.style.userSelect = '';
                    }
                }
                window.removeEventListener('pointerup', up);
                // The selection's box waits for the end of the drag.
                this.#onSelectionChange();
            };
            window.addEventListener('pointerup', up);
        }
    };

    #dragging = false;
    #prevRange: Range | null = null;
    /** Where the pointer was last seen during the drag, and whether over a text run. */
    #dragAt: { x: number; y: number; onText: boolean } | null = null;

    /** The place in the text a pointer at the viewport point (`x`, `y`), over no text run, means as the end of a
     *  selection: in the page there (or the nearest), in the line of the run beside or nearest to the point
     *  (`nearestBox`), the place nearest to `x`. Null where no page with text is. */
    #placeNear(x: number, y: number): { node: Text; offset: number } | null {
        let pageEl: HTMLElement | null = null;
        let away = Infinity;
        for (const p of this.#pages) {
            const r = p.el.getBoundingClientRect();
            const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
            if (d < away) {
                away = d;
                pageEl = p.el;
            }
        }
        if (pageEl === null) return null;
        const runs = textRuns(pageEl);
        const boxes = runs.map(r => r.box);
        const near = boxes[nearestBox(boxes, x, y, pageEl.getBoundingClientRect().width / 4)];
        if (near === undefined) return null;
        const line = lineOf(boxes, Math.min(Math.max(x, near.left), near.right), (near.top + near.bottom) / 2)
            .map(i => runs[i])
            .filter(r => r !== undefined);
        return line.length === 0 ? null : pointAt(line, x);
    }

    /** While dragging, keeps the text layer's end-of-content block right after the text the selection ends in, as
     *  PDF.js's own viewer does: the pointer over a gap between text runs then extends the selection to the nearest run
     *  instead of to the end of the page. That does not hold everywhere (between two runs of a line that change font,
     *  above a page's first line), so with the pointer over no run the selection's end is put where `#placeNear`
     *  says, whatever the browser made of it. */
    #followSelectionEnd = (): void => {
        if (!this.#dragging) return;
        const selection = document.getSelection();
        if (selection === null || selection.rangeCount === 0) return;
        if (this.#dragAt !== null && !this.#dragAt.onText && selection.anchorNode !== null && this.#column.contains(selection.anchorNode)) {
            const to = this.#placeNear(this.#dragAt.x, this.#dragAt.y);
            // Setting it tells of the change again: the second time round it is in place.
            if (to !== null && (selection.focusNode !== to.node || selection.focusOffset !== to.offset)) {
                selection.extend(to.node, to.offset);
                return;
            }
        }
        const range = selection.getRangeAt(0);
        const prev = this.#prevRange;
        const modifyStart = prev !== null && (range.compareBoundaryPoints(Range.END_TO_END, prev) === 0 || range.compareBoundaryPoints(Range.START_TO_END, prev) === 0);
        let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer;
        if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode;
        if (!modifyStart && range.endOffset === 0 && anchor !== null) {
            // The selection ends at the start of a run: anchor on the last run before it that has text.
            let n: Node | null = anchor;
            do {
                while (n !== null && n.previousSibling === null) n = n.parentNode;
                n = n?.previousSibling ?? null;
            } while (n !== null && n.childNodes.length === 0);
            anchor = n;
        }
        // A stretch of a run laid out on its glyphs is in the run: the run is what the end of the content goes beside.
        const span = anchor instanceof Element ? (anchor.closest('.textLayer span[data-run]') ?? anchor) : null;
        const layer = span?.parentElement?.closest('.textLayer') ?? null;
        const end = layer?.querySelector<HTMLElement>(':scope .endOfContent') ?? null;
        if (span !== null && end !== null && span.parentElement !== null && span !== end) {
            end.style.userSelect = 'text';
            span.parentElement.insertBefore(end, modifyStart ? span : span.nextSibling);
        }
        this.#prevRange = range.cloneRange();
    };

    #onClick = (e: MouseEvent): void => {
        if ((e.ctrlKey || e.metaKey) && e.detail === 1) {
            const at = this.#linkUnder(e.clientX, e.clientY);
            if (at !== null) {
                e.preventDefault();
                window.getSelection()?.removeAllRanges();
                void this.#follow(at.link, at.page);
                return;
            }
        }
        if (e.detail === 3) {
            this.#selectLineAt(e.clientX, e.clientY);
            return;
        }
        if (e.detail === 2) {
            this.#trimSelection();
            return;
        }
        const down = this.#pointerDown;
        this.#pointerDown = null;
        if (down !== null && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
        const selection = window.getSelection();
        if (selection !== null && !selection.isCollapsed) return;
        const target = e.target instanceof Element ? e.target : null;
        if (this.#sync === null || target === null) return;
        const pageEl = target.closest('.pv-page');
        if (!(pageEl instanceof HTMLElement)) return;
        const n = Number(pageEl.dataset['page']);
        const rect = pageEl.getBoundingClientRect();
        const s = this.scale;
        const x = (e.clientX - rect.left) / s;
        const y = (e.clientY - rect.top) / s;
        const word = wordAt(e.clientX, e.clientY);
        // The click takes the selection over: what the source had selected is no longer shown.
        if (this.#mirror !== null) this.setMirror(null);
        const exact = this.#precise?.pointToSource(n, x, y) ?? null;
        if (exact !== null) {
            this.#events.jump({ file: exact.file, line: exact.line, column: exact.column + 1 }, word);
            return;
        }
        const hit = this.#sync.backward(n, x, y);
        if (hit !== null) this.#events.jump({ file: hit.file, line: hit.line }, word);
    };

    /** A triple click selects the typeset line under the pointer, as in a PDF reader: the text runs level with the one
     *  clicked that follow one another closely, so not the other column's line nor the next cell's. The browser's own
     *  would select the whole page, which is one block of text runs: where no line is under the pointer, nothing is
     *  selected. */
    #selectLineAt(x: number, y: number): void {
        const selection = window.getSelection();
        const pageEl = document
            .elementsFromPoint(x, y)
            .map(el => el.closest('.pv-page'))
            .find(el => el !== null && el !== undefined);
        const runs = pageEl instanceof Element ? textRuns(pageEl) : [];
        const line = lineOf(
            runs.map(run => run.box),
            x,
            y,
        );
        selection?.removeAllRanges();
        if (line.length === 0) return;
        // In the text's own order, which is the order a selection runs in.
        const chosen = line.map(i => runs[i]?.el).filter(el => el !== undefined);
        const first = chosen.reduce((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_PRECEDING ? b : a));
        const last = chosen.reduce((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? b : a));
        const range = document.createRange();
        range.setStart(first, 0);
        range.setEnd(last, last.childNodes.length);
        selection?.addRange(range);
    }

    #onSelectionChange = (): void => {
        this.#followSelectionEnd();
        cancelAnimationFrame(this.#selFrame);
        this.#selFrame = requestAnimationFrame(() => this.#redrawSelection());
    };

    /** With text selected here, the keys an editor moves a selection's end with do so: Shift with Left or Right by a
     *  character, with Ctrl too (Option on a Mac) by a word, Shift with Home or End to the line's ends. The page's text
     *  is not editable, so a browser would not do it by itself. Ctrl with Left or Right alone selects the word before
     *  or after the selection instead. Repeated, a step by a word goes on word by word to the end of the text drawn.
     *  Shift with Up or Down moves the end a typeset line up or down (`#extendByLine`). */
    #onKeydown = (e: KeyboardEvent): void => {
        const selection = window.getSelection();
        if (selection === null || !this.#hasSelection()) return;
        const mac = /Mac|iPhone|iPad/.test(navigator.platform);
        const byWord = mac ? e.altKey : e.ctrlKey;
        if (e.metaKey && !mac) return;
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            if (!e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
            e.preventDefault();
            this.#extendByLine(selection, e.key === 'ArrowDown');
            return;
        }
        const forward = e.key === 'ArrowRight' || e.key === 'End';
        let step: 'character' | 'word' | 'lineboundary';
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') step = mac && e.metaKey ? 'lineboundary' : byWord ? 'word' : 'character';
        else if ((e.key === 'Home' || e.key === 'End') && !e.ctrlKey) step = 'lineboundary';
        else return;
        if (!e.shiftKey && step !== 'word') return;
        e.preventDefault();
        if (step !== 'word') {
            selection.modify('extend', forward ? 'forward' : 'backward', step);
            return;
        }
        // By a word by our own rules (word-motion.ts), not the browser's: its step differs by platform, and on Windows
        // stops after the space behind a word, from where cutting the selection back to its words undid the step.
        const flat = flatText(this.#column);
        const anchor = flat.position(selection.anchorNode, selection.anchorOffset);
        const focus = flat.position(selection.focusNode, selection.focusOffset);
        if (anchor === null || focus === null) return;
        if (e.shiftKey) {
            const moved = extendByWord(flat.text, anchor, focus, forward);
            // Each end on the run its side of the selection is in, where two runs meet.
            const to = flat.point(moved, moved > anchor);
            const from = flat.point(anchor, anchor > moved);
            if (to !== null && from !== null) selection.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
            return;
        }
        // Without Shift: the next or the previous word becomes the selection, so that the keys keep working (a caret
        // would not show here) and the source follows word by word. Plain arrows scroll.
        const word = wordBeside(flat.text, Math.min(anchor, focus), Math.max(anchor, focus), forward);
        const start = flat.point(word.start, false);
        const end = flat.point(word.end, true);
        if (start === null || end === null) return;
        if (forward) selection.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
        else selection.setBaseAndExtent(end.node, end.offset, start.node, start.offset);
    };

    /** Where in the text (as `flatText` counts) the selection's moving end was put by the last step by a line, and the
     *  horizontal place the steps started from, as a distance from the middle of the pages in page units (so that it
     *  holds across scrolling, zooming and a page drawn anew): while the end is still there, the next step by a line
     *  aims at the same place, so that a run of steps keeps its column over short lines. */
    #goal: { at: number; x: number } | null = null;

    /** Moves the selection's moving end to the typeset line below it (`down`) or above it, in the same column of the
     *  page, to the place in that line nearest to where the end was horizontally when the steps by a line began. Past
     *  the last line of a page it goes on in the next page drawn, and where no line is further that way, to the end
     *  (or the start) of its own line. It never lands on the selection's other end, which would leave nothing selected
     *  and no keys working: it goes a line further instead. The end is scrolled into view.
     *  Precondition: `selection` has text of the pages selected. */
    #extendByLine(selection: Selection, down: boolean): void {
        const flat = flatText(this.#column);
        const anchor = flat.position(selection.anchorNode, selection.anchorOffset);
        const focus = flat.position(selection.focusNode, selection.focusOffset);
        if (anchor === null || focus === null) return;
        const column = this.#column.getBoundingClientRect();
        const middle = column.left + column.width / 2;
        const kept = this.#goal !== null && this.#goal.at === focus ? this.#goal : null;
        let at = flat.point(focus, focus > anchor);
        let moved = focus;
        let x: number | null = kept === null ? null : middle + kept.x * this.scale;
        // A second step only where the first lands on the other end.
        for (let step = 0; step < 2 && at !== null; step++) {
            const run = at.node.parentElement;
            const pageEl = run?.closest('.pv-page') ?? null;
            if (run === null || pageEl === null) return;
            const beside = down ? pageEl.nextElementSibling : pageEl.previousElementSibling;
            const runs = [...textRuns(pageEl), ...(beside?.classList.contains('pv-page') === true ? textRuns(beside) : [])];
            const boxes = runs.map(r => r.box);
            const own = run.getBoundingClientRect();
            x ??= caretX(at.node, at.offset);
            const here = lineOf(boxes, Math.min(Math.max(x, own.left), own.right), (own.top + own.bottom) / 2)
                .map(i => runs[i])
                .filter(r => r !== undefined);
            if (here.length === 0) return;
            const from = {
                left: Math.min(...here.map(r => r.box.left)),
                right: Math.max(...here.map(r => r.box.right)),
                top: Math.min(...here.map(r => r.box.top)),
                bottom: Math.max(...here.map(r => r.box.bottom)),
            };
            const line = lineBeside(boxes, from, x, down)
                .map(i => runs[i])
                .filter(r => r !== undefined);
            // No line further: the end of this one, as an editor's last line does.
            const to = line.length > 0 ? pointAt(line, x) : pointAt(here, down ? Infinity : -Infinity);
            const next = flat.position(to.node, to.offset);
            if (next === null || next === moved) break;
            moved = next;
            if (moved !== anchor) break;
            at = to;
        }
        if (moved === anchor || moved === focus) return;
        const to = flat.point(moved, moved > anchor);
        const from = flat.point(anchor, anchor > moved);
        if (to === null || from === null || x === null) return;
        selection.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
        this.#goal = { at: moved, x: (x - middle) / this.scale };
        to.node.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    }

    #hasSelection(): boolean {
        const selection = window.getSelection();
        return selection !== null && !selection.isCollapsed && selection.rangeCount > 0 && this.#column.contains(selection.getRangeAt(0).commonAncestorContainer);
    }

    #redrawSelection(): void {
        for (const p of this.#pages) p.sel.replaceChildren();
        const selection = window.getSelection();
        const range = selection === null || selection.isCollapsed || selection.rangeCount === 0 ? null : selection.getRangeAt(0);
        if (range === null || !this.#column.contains(range.commonAncestorContainer)) {
            this.#selected = [];
            this.#events.selection(null, '');
            this.#emitSelectionBox();
            return;
        }
        // Text selected here takes the selection over from the source.
        if (this.#mirror !== null) {
            this.#mirror = null;
            this.#drawOverlays();
        }
        const byPage = new Map<PageView, Rect[]>();
        const boxes = this.#pages.map(p => ({ p, r: p.el.getBoundingClientRect() }));
        for (const r of range.getClientRects()) {
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = boxes.find(b => cx >= b.r.left && cx <= b.r.right && cy >= b.r.top && cy <= b.r.bottom);
            if (hit === undefined) continue;
            const list = byPage.get(hit.p) ?? [];
            list.push({ x: r.left - hit.r.left, y: r.top - hit.r.top, width: r.width, height: r.height });
            byPage.set(hit.p, list);
        }
        let first: { page: PageView; rect: Rect } | null = null;
        let last: { page: PageView; rect: Rect } | null = null;
        const selected: { page: PageView; rect: Rect }[] = [];
        for (const p of this.#pages) {
            const rects = byPage.get(p);
            if (rects === undefined) continue;
            // A fifth of the line's height above and below, as an editor's selection fills the line height, not just the
            // glyphs; close lines then meet halfway.
            for (const r of mergeLineRects(rects, 1, 0.2)) {
                p.sel.append(box(r, 1, 'pv-sel-rect', 0));
                first ??= { page: p, rect: r };
                last = { page: p, rect: r };
                selected.push(last);
            }
        }
        this.#selected = selected;
        if (first === null || last === null) {
            this.#events.selection(null, '');
            this.#emitSelectionBox();
            return;
        }
        const lines = this.#linesOf(first, last, range);
        this.#events.selection(lines, selection?.toString() ?? '');
        this.#emitSelectionBox();
    }

    /** The selection's line boxes as last drawn, each on its page. */
    #selected: { page: PageView; rect: Rect }[] = [];
    #boxFrame = 0;

    /** Tells where the selection is now: the box around its lines in the viewport, or null (none, still dragging, or
     *  scrolled out of the view). */
    #emitSelectionBox(): void {
        if (this.#dragging || this.#selected.length === 0) return this.#events.selectionBox(null);
        let left = Infinity;
        let top = Infinity;
        let right = -Infinity;
        let bottom = -Infinity;
        const pages = new Map<PageView, DOMRect>();
        for (const { page, rect } of this.#selected) {
            const at = pages.get(page) ?? page.el.getBoundingClientRect();
            pages.set(page, at);
            left = Math.min(left, at.left + rect.x);
            top = Math.min(top, at.top + rect.y);
            right = Math.max(right, at.left + rect.x + rect.width);
            bottom = Math.max(bottom, at.top + rect.y + rect.height);
        }
        const view = this.#scroller.getBoundingClientRect();
        const shown = bottom > view.top && top < view.bottom && right > view.left && left < view.right;
        this.#events.selectionBox(shown ? { left, top, right, bottom } : null);
    }

    /** Whether text is selected in the pages. */
    get hasSelection(): boolean {
        return this.#hasSelection();
    }

    /** The source lines between the first and the last line of a selection, by backward search at each one's middle. */
    #linesOf(first: { page: PageView; rect: Rect }, last: { page: PageView; rect: Rect }, range: Range | null): SourceLines | null {
        const sync = this.#sync;
        if (sync === null) return null;
        const s = this.scale;
        // To the character, when the sync to the word places the selection's words: from the first to the last of them
        // whose source is known and agrees with the others' (a double click takes the space after a word too, so the
        // ends are the first and last characters that are not blank).
        const precise = this.#precise;
        if (precise !== null && range !== null) {
            const ends = this.#ends(range, /\S/u);
            const r = ends === null || ends.first.run < 0 || ends.last.run < 0 ? null : precise.selection(ends.first, ends.last);
            if (r !== null) return { file: r.file, startLine: r.start.line, endLine: r.end.line, startColumn: r.start.column + 1, endColumn: r.end.column + 1 };
        }
        // Else its lines, where the map agrees with itself: a line it gives for a point must show at that point.
        const at = (e: { page: PageView; rect: Rect }, edge: 'start' | 'end'): { file: string; line: number } | null => {
            const page = this.#pages.indexOf(e.page) + 1;
            const y = (e.rect.y + e.rect.height * 0.7) / s;
            const hit = sync.backward(page, (edge === 'start' ? e.rect.x + 4 : e.rect.x + e.rect.width - 4) / s, y);
            // Text is never a line of markup alone: an argument read ahead (a beamer frame) is typeset at its end.
            if (hit === null || MARKUP_ONLY.test((this.#sources.get(hit.file) ?? '').split('\n')[hit.line - 1] ?? '')) return null;
            const height = e.rect.height / s;
            const near = (b: PageBox): boolean => b.page === page && y >= b.y - height && y <= b.y + b.height + height;
            if (!sync.segments(hit.file, hit.line, false).some(near)) return null;
            // Nor where the sync to the word shows the line's words elsewhere: the map is wrong about this point.
            const own = precise?.range({ file: hit.file, line: hit.line, column: 0 }, { file: hit.file, line: hit.line + 1, column: 0 }) ?? null;
            return own === null || own.length === 0 || own.some(near) ? hit : null;
        };
        const a = at(first, 'start') ?? at(last, 'end');
        const b = at(last, 'end') ?? a;
        if (a === null || b === null) return null;
        if (b.file !== a.file) return { file: a.file, startLine: a.line, endLine: a.line };
        return { file: a.file, startLine: Math.min(a.line, b.line), endLine: Math.max(a.line, b.line) };
    }

    /** Gives the shown build's words on `view`'s page the boxes its text layer draws them in. */
    #refine(view: PageView): void {
        const n = this.#pages.indexOf(view) + 1;
        if (n === 0 || this.#words.length === 0 || this.#wordsTask !== this.#task) return;
        const page = view.el.getBoundingClientRect();
        const s = this.scale;
        const spans = new Map<number, HTMLElement>();
        for (const el of view.text.querySelectorAll<HTMLElement>('span[data-run]')) spans.set(Number(el.dataset['run']), el);
        this.#fit(view, spans, page, s);
        refineWords(this.#words, n, (run, from, to) => {
            const span = spans.get(run);
            if (span === undefined || to > span.textContent.length) return null;
            const start = placeInRun(span, from);
            const end = placeInRun(span, to, true);
            if (start === null || end === null) return null;
            const r = document.createRange();
            r.setStart(start.node, start.offset);
            r.setEnd(end.node, end.offset);
            const b = r.getBoundingClientRect();
            if (b.width === 0) return null;
            return { page: n, x: (b.left - page.left) / s, y: (b.top - page.top) / s, width: b.width / s, height: b.height / s };
        });
        // Marks drawn from the shares before are redrawn on the glyphs.
        if (this.#precise !== null) this.#drawOverlays();
    }

    /** Lays out the runs of `view`'s text layer (its runs by number in `spans`; the page's box in the viewport `page`,
     *  `perPoint` CSS pixels to a PDF point) on the glyphs of the shown build's words' characters, so that a selection holds the
     *  characters it is drawn over (`fitRuns`). A run already laid out, a turned one and one without such a word stay
     *  as they are; so does the selection. */
    #fit(view: PageView, spans: ReadonlyMap<number, HTMLElement>, page: DOMRect, perPoint: number): void {
        const n = this.#pages.indexOf(view) + 1;
        const words = new Map<number, Stretch[]>();
        for (const w of this.#words) {
            if (w.at?.page !== n || w.last?.run !== w.at.run || w.parts.length !== 1 || w.chars === undefined) continue;
            const at = w.at.offset;
            // Each character on its own glyph: the font the text layer draws in has letters of other widths.
            const list = words.get(w.at.run) ?? [];
            list.push(...w.chars.map((c, i) => ({ from: at + i, to: at + i + 1, left: c.x, right: c.x + c.width })));
            words.set(w.at.run, list);
        }
        const runs: { span: HTMLElement; stretches: Stretch[] }[] = [];
        for (const [run, span] of spans) {
            const own = words.get(run);
            if (own === undefined || span.querySelector(`.${PIECE}`) !== null || span.style.getPropertyValue('--rotate') !== '') continue;
            const r = span.getBoundingClientRect();
            runs.push({ span, stretches: runStretches(span.textContent.length, own, (r.left - page.left) / perPoint, (r.right - page.left) / perPoint) });
        }
        if (runs.length === 0) return;
        const kept = this.#selectionIn(view.text);
        fitRuns(runs, page.left, perPoint);
        if (kept !== null) this.#restoreSelection(kept, view.text);
    }

    /** The first and the last character of `range` that are of `kind` (a pattern for one character): each with its page number, its text run (the
     *  index of its span among the page's text spans, -1 if not in one) and offset there, and the middle of its glyph box
     *  in page points; null when the range holds no such character in the pages. Precondition: `kind` is not global. */
    #ends(range: Range, kind: RegExp): { first: CharAt; last: CharAt } | null {
        const chars = textChars(this.#column, range);
        const first = chars.find(c => kind.test(c.node.data[c.offset] ?? ' '));
        const last = chars.findLast(c => kind.test(c.node.data[c.offset] ?? ' '));
        if (first === undefined || last === undefined) return null;
        const at = (c: { node: Text; offset: number }): CharAt | null => {
            const pageEl = c.node.parentElement?.closest('.pv-page');
            if (!(pageEl instanceof HTMLElement)) return null;
            const span = c.node.parentElement?.closest<HTMLElement>('span[data-run]') ?? null;
            const run = span === null ? -1 : Number(span.dataset['run']);
            const offset = span === null ? c.offset : offsetInRun(span, c.node, c.offset);
            const r = document.createRange();
            r.setStart(c.node, c.offset);
            r.setEnd(c.node, c.offset + 1);
            const b = r.getBoundingClientRect();
            const p = pageEl.getBoundingClientRect();
            const s = this.scale;
            return { page: Number(pageEl.dataset['page']), run, offset, x: (b.left + b.width / 2 - p.left) / s, y: (b.top + b.height / 2 - p.top) / s };
        };
        const a = at(first);
        const b = at(last);
        return a === null || b === null ? null : { first: a, last: b };
    }

    /** A double click selects a word, and the browser takes the space after it too (as a step by a word may): the
     *  selection is cut back to its words, so the preview highlights them and the editor mirrors exactly them. */
    #trimSelection(): void {
        const selection = window.getSelection();
        if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return;
        const chars = textChars(this.#column, selection.getRangeAt(0));
        const first = chars.find(c => !/\s/.test(c.node.data[c.offset] ?? ' '));
        const last = chars.findLast(c => !/\s/.test(c.node.data[c.offset] ?? ' '));
        if (first === undefined || last === undefined) return;
        // Its direction stays: the keys go on moving the same end.
        const r = selection.getRangeAt(0);
        const backward = selection.focusNode === r.startContainer && selection.focusOffset === r.startOffset;
        if (backward) selection.setBaseAndExtent(last.node, last.offset + 1, first.node, first.offset);
        else selection.setBaseAndExtent(first.node, first.offset, last.node, last.offset + 1);
    }

    dispose(): void {
        this.#resize.disconnect();
        document.removeEventListener('selectionchange', this.#onSelectionChange);
        document.removeEventListener('keydown', this.#onKeydown);
        document.removeEventListener('keydown', this.#onLinkKey);
        document.removeEventListener('keyup', this.#onLinkKey);
        this.#previews.hideNow();
        void this.#task?.destroy();
    }
}

/** A source line that is commands and environment names only (LaTeX), with nothing a page would show as text. */
const MARKUP_ONLY = /^\s*(?:\\(?:begin|end)\{[^}]*\}|\\[A-Za-z@]+\*?|[[\]{}\s])*(?:%.*)?$/;

/** Someone's avatar in the margin, as the app draws it: their initials in their hue, under their picture (fetched
 *  through this origin's `/image`) once it loads. Placed by its `top`. */
function presenceDot(who: PreviewPresence): HTMLDivElement {
    const dot = document.createElement('div');
    dot.className = 'pv-presence';
    dot.style.setProperty('--hue', String(who.hue));
    const initials = document.createElement('span');
    initials.textContent = who.initial;
    dot.append(initials);
    const src = who.picture === undefined ? null : webImagePath(who.picture);
    if (src !== null) {
        const img = document.createElement('img');
        img.alt = '';
        img.src = src;
        img.addEventListener('error', () => (img.hidden = true), { once: true });
        dot.append(img);
    }
    return dot;
}

/** An absolutely placed element over `r` (in page units times `scale`), grown by `pad` CSS pixels on every side. */
function box(r: Rect, scale: number, cls: string, pad: number): HTMLDivElement {
    const el = document.createElement('div');
    el.className = cls;
    el.style.left = `${r.x * scale - pad}px`;
    el.style.top = `${r.y * scale - pad}px`;
    el.style.width = `${r.width * scale + pad * 2}px`;
    el.style.height = `${r.height * scale + pad * 2}px`;
    return el;
}

/** A text run of a page's text layer that shows some text, with its box in the viewport. */
interface TextRun {
    /** The text run's span (`span[data-run]`), and the element of this part of its text. */
    readonly run: HTMLElement;
    readonly el: HTMLElement;
    readonly text: Text;
    readonly box: DOMRect;
}

/** The text runs of the page `pageEl` that show some text, in the text's order. */
function textRuns(pageEl: Element): TextRun[] {
    const runs: TextRun[] = [];
    for (const span of pageEl.querySelectorAll<HTMLElement>('.textLayer span[data-run]')) {
        // A run laid out on its glyphs is a run of its stretches here, each its own text and box.
        const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
        for (let text = walker.nextNode(); text !== null; text = walker.nextNode()) {
            const el = text.parentElement;
            if (!(text instanceof Text) || text.length === 0 || el === null) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) runs.push({ run: span, el, text, box: rect });
        }
    }
    return runs;
}

/** Where in the viewport, horizontally, the place before character `offset` of `node` is: the left edge of that
 *  character, or the right edge of the last one for the place after it.
 *  Precondition: `node` has text, and 0 ≤ offset ≤ node.length. */
function caretX(node: Text, offset: number): number {
    const range = document.createRange();
    const last = offset >= node.length;
    range.setStart(node, last ? node.length - 1 : offset);
    range.setEnd(node, last ? node.length : offset + 1);
    const rect = range.getBoundingClientRect();
    return last ? rect.right : rect.left;
}

/** The place between characters of the line made of `runs` that is nearest to `x` horizontally (the line's start or
 *  end for an `x` outside it).
 *  Precondition: `runs` is not empty. */
function pointAt(runs: readonly TextRun[], x: number): { node: Text; offset: number } {
    let best: { node: Text; offset: number } | null = null;
    let away = Infinity;
    for (const run of runs) {
        for (let offset = 0; offset <= run.text.length; offset++) {
            const d = Math.abs(caretX(run.text, offset) - x);
            if (d < away || best === null) {
                away = d;
                best = { node: run.text, offset };
            }
        }
    }
    if (best === null) throw new Error('a line has a run');
    return best;
}

/** The word (letters and digits) under a viewport point, from the text layer, or null. */
function wordAt(x: number, y: number): string | null {
    const caret = document.caretPositionFromPoint?.(x, y);
    const node = caret?.offsetNode;
    if (node === undefined || node === null || node.nodeType !== Node.TEXT_NODE) return null;
    // The run's text, whose characters may be pieces of their own (fit.ts).
    const span = node.parentElement?.closest('.textLayer span[data-run]') ?? null;
    const text = span === null ? (node.textContent ?? '') : span.textContent;
    let a = span === null ? (caret?.offset ?? 0) : offsetInRun(span, node, caret?.offset ?? 0);
    let b = a;
    while (a > 0 && /[\p{L}\p{N}]/u.test(text[a - 1] ?? '')) a--;
    while (b < text.length && /[\p{L}\p{N}]/u.test(text[b] ?? '')) b++;
    const w = text.slice(a, b);
    return w === '' ? null : w;
}

/** The text of the text layers in `root` in reading order, as word-motion.ts wants it: the text runs one after the
 *  other, with a line feed between two that do not touch on one line. `position` gives the place of a DOM point in
 *  that text (null when there is no text), and `point` the DOM point of a place: of two runs that meet there, the
 *  earlier one's end when `end`, else the later one's start. */
function flatText(root: Element): {
    text: string;
    position(node: Node | null, offset: number): number | null;
    point(at: number, end: boolean): { node: Text; offset: number } | null;
} {
    const nodes: Text[] = [];
    const starts: number[] = [];
    let text = '';
    let before: DOMRect | null = null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        if (!(n instanceof Text) || n.length === 0 || n.parentElement?.closest('.textLayer') == null) continue;
        const rect = n.parentElement.getBoundingClientRect();
        if (before !== null) {
            const overlap = Math.min(before.bottom, rect.bottom) - Math.max(before.top, rect.top);
            const gap = rect.left - before.right;
            const height = Math.min(before.height, rect.height);
            // A run that goes on where the last one stopped (a change of font inside a word) is the same text.
            if (!(overlap >= height / 2 && Math.abs(gap) <= height * 0.15)) text += '\n';
        }
        nodes.push(n);
        starts.push(text.length);
        text += n.data;
        before = rect;
    }
    return {
        text,
        position(node, offset) {
            if (node === null || nodes.length === 0) return null;
            const k = node instanceof Text ? nodes.indexOf(node) : -1;
            if (k >= 0) return (starts[k] ?? 0) + Math.min(offset, nodes[k]?.length ?? 0);
            // A point between elements: the start of the first run after it.
            const range = document.createRange();
            range.setStart(node, offset);
            const next = nodes.findIndex(n => range.comparePoint(n, 0) >= 0);
            return next < 0 ? text.length : (starts[next] ?? 0);
        },
        point(at, end) {
            let found: { node: Text; offset: number } | null = null;
            for (const [k, node] of nodes.entries()) {
                const offset = at - (starts[k] ?? 0);
                if (offset < 0 || offset > node.length) continue;
                found = { node, offset };
                if (end) break;
            }
            return found;
        },
    };
}

/** The characters of the text nodes in `root` that `range` covers, in document order, as (text node, offset) pairs. */
function textChars(root: Node, range: Range): { node: Text; offset: number }[] {
    const out: { node: Text; offset: number }[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        if (!(n instanceof Text) || !range.intersectsNode(n)) continue;
        const from = n === range.startContainer ? range.startOffset : 0;
        const to = n === range.endContainer ? range.endOffset : n.length;
        for (let i = from; i < to; i++) out.push({ node: n, offset: i });
    }
    return out;
}

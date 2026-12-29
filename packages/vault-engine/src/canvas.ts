// Canvases: `.canvas` files in the open JSON Canvas format (jsoncanvas.org, version 1.0). The view shows cards, groups
// and the lines between them, pans and zooms, and edits a card's text or its note in place; it does not add, move or
// connect cards. Plugins also take the canvas's file cards on their own, to put an editable note in a view of theirs
// (Excalidraw does), through `createFileNode` on the Canvas core plugin's view.

import type { AllCanvasNodeData, CanvasData, CanvasEdgeData, CanvasFileData, NodeSide } from 'obsidian/canvas.d.ts';
import { MarkdownEmbed } from './embed.ts';
import { IMAGE_EXTENSIONS, isRecord } from './util.ts';
import { TextFileView } from './views.ts';

const SVG = 'http://www.w3.org/2000/svg';
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4;

interface Point {
    x: number;
    y: number;
}

/** Whether `value` is a canvas node the view can place: an id, a type and a rectangle. */
function isNode(value: unknown): value is AllCanvasNodeData {
    return isRecord(value) && typeof value['id'] === 'string' && typeof value['type'] === 'string' && ['x', 'y', 'width', 'height'].every(k => typeof value[k] === 'number');
}

function isEdge(value: unknown): value is CanvasEdgeData {
    return isRecord(value) && typeof value['id'] === 'string' && typeof value['fromNode'] === 'string' && typeof value['toNode'] === 'string';
}

/**
 * The canvas a `.canvas` file holds; an empty file is an empty canvas. Nodes and edges the format does not describe are
 * kept as they are, so writing the canvas back loses nothing. Returns null when `text` is not a canvas.
 */
export function readCanvas(text: string): CanvasData | null {
    if (text.trim() === '') return { nodes: [], edges: [] };
    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch {
        return null;
    }
    if (!isRecord(data)) return null;
    const { nodes = [], edges = [] } = data;
    return Array.isArray(nodes) && Array.isArray(edges) ? { ...data, nodes, edges } : null;
}

/** Sets the CSS colour a node or an edge is drawn in: a preset `1` to `6`, or a hex colour; any other value draws as none. */
function setColor(el: HTMLElement | SVGElement, color: string | undefined): void {
    const value = /^[1-6]$/.test(color ?? '') ? `var(--canvas-color-${color})` : /^#[0-9a-f]{3,8}$/i.test(color ?? '') ? (color ?? '') : '';
    if (value) el.style.setProperty('--canvas-color', value);
    else el.style.removeProperty('--canvas-color');
}

/** A card or group on a canvas. */
export class CanvasNode {
    readonly canvas: Canvas;
    readonly id: string;
    readonly containerEl: HTMLElement;
    readonly contentEl: HTMLElement;
    /** The note or text shown in the card; null for a card that shows something else. */
    child: MarkdownEmbed | null = null;
    isEditing = false;
    private data: AllCanvasNodeData;

    constructor(canvas: Canvas, data: AllCanvasNodeData) {
        this.canvas = canvas;
        this.id = data.id;
        this.data = data;
        this.containerEl = createDiv(`canvas-node canvas-node-${data.type}`);
        this.contentEl = this.containerEl.createDiv('canvas-node-container').createDiv('canvas-node-content');
        // Over the content until it is edited, so a drag that starts on a card pans and a wheel over it zooms.
        this.containerEl.createDiv('canvas-node-content-blocker').addEventListener('dblclick', () => this.startEditing());
    }

    getData(): AllCanvasNodeData {
        return this.data;
    }

    /** Shows another file, or another part of it, in a file card. */
    setFilePath(path: string, subpath = ''): void {
        if (this.data.type !== 'file') return;
        const { subpath: _old, ...rest } = this.data;
        this.data = subpath ? { ...rest, file: path, subpath } : { ...rest, file: path };
    }

    /** Places the card and draws its content, in place of what it showed. */
    render(): void {
        const { x, y, width, height, color } = this.data;
        this.containerEl.setCssStyles({ transform: `translate(${x}px, ${y}px)`, width: `${width}px`, height: `${height}px` });
        setColor(this.containerEl, color);
        this.dropChild();
        this.contentEl.empty();
        if (this.data.type === 'text') this.renderText(this.data.text);
        else if (this.data.type === 'file') this.renderFile(this.data);
        else if (this.data.type === 'link') this.contentEl.createDiv({ cls: 'canvas-link' }).createEl('a', { cls: 'external-link', text: this.data.url, href: this.data.url });
        else if (this.data.label) this.contentEl.createDiv({ cls: 'canvas-group-label', text: this.data.label });
    }

    private renderText(text: string): void {
        const child = new MarkdownEmbed({ app: this.canvas.view.app, containerEl: this.contentEl.createDiv('markdown-embed') }, null);
        child.onEdit = edited => {
            if (this.data.type !== 'text') return;
            this.data.text = edited;
            this.canvas.requestSave();
        };
        this.showChild(child);
        child.set(text);
    }

    private renderFile({ file: path, subpath = '' }: CanvasFileData): void {
        const { app } = this.canvas.view;
        this.contentEl.createDiv({ cls: 'canvas-node-label', text: `${path.replace(/\.md$/, '')}${subpath}` });
        const file = app.vault.getFileByPath(path);
        if (!file) {
            this.contentEl.createDiv({ cls: 'file-embed mod-empty', text: `"${path}" could not be found.` });
        } else if (file.extension === 'md') {
            const child = new MarkdownEmbed({ app, containerEl: this.contentEl.createDiv('markdown-embed') }, file, subpath);
            this.showChild(child);
            void child.loadFile().catch((e: unknown) => console.error(e));
        } else if (IMAGE_EXTENSIONS.has(file.extension.toLowerCase())) {
            this.contentEl.createEl('img', { attr: { src: app.vault.getResourcePath(file), alt: file.name } });
        } else {
            this.contentEl.createDiv({ cls: 'file-embed', text: file.name });
        }
    }

    private showChild(child: MarkdownEmbed): void {
        child.editable = true;
        child.load();
        this.child = child;
    }

    private dropChild(): void {
        this.child?.unload();
        this.child = null;
        this.isEditing = false;
        this.containerEl.removeClass('is-editing');
    }

    isEditable(): boolean {
        return this.child !== null && !this.canvas.readonly;
    }

    /** Opens the card's text in an editor in place; does nothing for a card that has none. */
    startEditing(): void {
        if (!this.child || !this.isEditable()) return;
        this.canvas.stopEditing();
        this.isEditing = true;
        this.containerEl.addClass('is-editing');
        this.child.showEditor();
        this.child.editMode?.focus();
    }

    /** Shows the card's text rendered again; what was typed is kept. */
    stopEditing(): void {
        if (!this.isEditing) return;
        this.isEditing = false;
        this.containerEl.removeClass('is-editing');
        this.child?.showPreview();
    }

    /** Takes the card off the page and saves what was typed in it. */
    detach(): void {
        this.dropChild();
        this.containerEl.detach();
    }

    /** The middle of a side; without one, of the side that faces `towards`. */
    anchor(side: NodeSide | undefined, towards: CanvasNode): Point & { side: NodeSide } {
        const a = this.data;
        const b = towards.data;
        const dx = b.x + b.width / 2 - (a.x + a.width / 2);
        const dy = b.y + b.height / 2 - (a.y + a.height / 2);
        const facing = side ?? (Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'bottom' : 'top');
        const x = facing === 'left' ? a.x : facing === 'right' ? a.x + a.width : a.x + a.width / 2;
        const y = facing === 'top' ? a.y : facing === 'bottom' ? a.y + a.height : a.y + a.height / 2;
        return { x, y, side: facing };
    }
}

/** One step out of a side, for a line's direction there. */
const OUT: Record<NodeSide, Point> = { top: { x: 0, y: -1 }, right: { x: 1, y: 0 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 } };

/** The cards of one canvas and the lines between them, in a surface that pans and zooms. */
export class Canvas {
    readonly view: CanvasView;
    readonly wrapperEl: HTMLElement;
    readonly canvasEl: HTMLElement;
    readonly nodes = new Map<string, CanvasNode>();
    readonly edges = new Map<string, CanvasEdgeData>();
    readonly = false;
    x = 0;
    y = 0;
    zoom = 1;
    private data: CanvasData = { nodes: [], edges: [] };
    private readonly edgesEl: SVGElement;
    private readonly labelsEl: HTMLElement;

    constructor(view: CanvasView, parent: HTMLElement) {
        this.view = view;
        this.wrapperEl = parent.createDiv('canvas-wrapper');
        this.canvasEl = this.wrapperEl.createDiv('canvas');
        this.edgesEl = document.createElementNS(SVG, 'svg');
        this.edgesEl.classList.add('canvas-edges');
        this.labelsEl = createDiv('canvas-edge-labels');
        this.wrapperEl.addEventListener('pointerdown', evt => this.onPointerDown(evt));
        this.wrapperEl.addEventListener('wheel', evt => this.onWheel(evt), { passive: false });
        this.wrapperEl.addEventListener('keydown', evt => {
            if (evt.key === 'Escape') this.stopEditing();
        });
    }

    getData(): CanvasData {
        return this.data;
    }

    /** Shows `data` in place of what the canvas showed; nodes and edges the format does not describe are kept but not drawn. */
    setData(data: CanvasData): void {
        this.clear();
        this.data = data;
        this.canvasEl.append(this.edgesEl, this.labelsEl);
        for (const n of data.nodes) if (isNode(n)) this.place(new CanvasNode(this, n));
        for (const e of data.edges) if (isEdge(e)) this.edges.set(e.id, e);
        this.drawEdges();
    }

    clear(): void {
        for (const node of this.nodes.values()) node.detach();
        this.nodes.clear();
        this.edges.clear();
    }

    private place(node: CanvasNode): void {
        this.nodes.set(node.id, node);
        node.render();
        this.canvasEl.append(node.containerEl);
    }

    /** A new card for `file`, on the canvas; it is not saved with the canvas. */
    createFileNode(options: { pos: Point; size?: { width: number; height: number }; file: { path: string }; subpath?: string }): CanvasNode {
        const { pos, size = { width: 400, height: 400 }, file, subpath } = options;
        const id = Math.random().toString(16).slice(2).padEnd(16, '0').slice(0, 16);
        const node = new CanvasNode(this, { id, type: 'file', file: file.path, ...(subpath ? { subpath } : {}), ...pos, ...size });
        this.place(node);
        return node;
    }

    removeNode(node: CanvasNode): void {
        if (this.nodes.delete(node.id)) node.detach();
    }

    setReadonly(readonly: boolean): void {
        if (readonly) this.stopEditing();
        this.readonly = readonly;
    }

    requestSave(): void {
        void this.view.requestSave();
    }

    stopEditing(): void {
        for (const node of this.nodes.values()) node.stopEditing();
    }

    private drawEdges(): void {
        this.edgesEl.replaceChildren();
        this.labelsEl.empty();
        for (const edge of this.edges.values()) {
            const fromNode = this.nodes.get(edge.fromNode);
            const toNode = this.nodes.get(edge.toNode);
            if (!fromNode || !toNode) continue;
            const from = fromNode.anchor(edge.fromSide, toNode);
            const to = toNode.anchor(edge.toSide, fromNode);
            const bend = Math.max(40, Math.hypot(to.x - from.x, to.y - from.y) / 3);
            const out = (p: typeof from): Point => ({ x: p.x + OUT[p.side].x * bend, y: p.y + OUT[p.side].y * bend });
            const a = out(from);
            const b = out(to);
            const group = this.edgesEl.appendChild(document.createElementNS(SVG, 'g'));
            setColor(group, edge.color);
            const draw = (cls: string, d: string) => {
                const path = group.appendChild(document.createElementNS(SVG, 'path'));
                path.setAttribute('class', cls);
                path.setAttribute('d', d);
            };
            draw('canvas-display-path', `M${from.x},${from.y} C${a.x},${a.y} ${b.x},${b.y} ${to.x},${to.y}`);
            const arrow = (p: typeof from) => {
                const { x, y } = OUT[p.side];
                draw('canvas-path-end', `M${p.x},${p.y} l${x * 12 + y * 6},${y * 12 + x * 6} l${-y * 12},${-x * 12} z`);
            };
            if (edge.fromEnd === 'arrow') arrow(from);
            if ((edge.toEnd ?? 'arrow') === 'arrow') arrow(to);
            if (edge.label) {
                // The middle of the curve.
                const at = { x: (from.x + 3 * a.x + 3 * b.x + to.x) / 8, y: (from.y + 3 * a.y + 3 * b.y + to.y) / 8 };
                this.labelsEl.createDiv({ cls: 'canvas-path-label', text: edge.label }).setCssStyles({ left: `${at.x}px`, top: `${at.y}px` });
            }
        }
    }

    private applyViewport(): void {
        this.canvasEl.setCssStyles({ transform: `translate(${this.x}px, ${this.y}px) scale(${this.zoom})` });
    }

    panBy(dx: number, dy: number): void {
        this.x += dx;
        this.y += dy;
        this.applyViewport();
    }

    /** Zooms by `factor`, keeping what is at `at` (from the surface's corner) where it is. */
    zoomBy(factor: number, at: Point): void {
        const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.zoom * factor));
        const by = zoom / this.zoom;
        this.x = at.x - (at.x - this.x) * by;
        this.y = at.y - (at.y - this.y) * by;
        this.zoom = zoom;
        this.applyViewport();
    }

    /** Shows every card, as large as fits and at most at full size. */
    zoomToFit(): void {
        const boxes = [...this.nodes.values()].map(n => n.getData());
        const { clientWidth: width, clientHeight: height } = this.wrapperEl;
        if (boxes.length === 0 || width === 0 || height === 0) return;
        const left = Math.min(...boxes.map(b => b.x));
        const top = Math.min(...boxes.map(b => b.y));
        const w = Math.max(...boxes.map(b => b.x + b.width)) - left;
        const h = Math.max(...boxes.map(b => b.y + b.height)) - top;
        this.zoom = Math.max(MIN_ZOOM, Math.min(1, (width - 80) / w, (height - 80) / h));
        this.x = (width - w * this.zoom) / 2 - left * this.zoom;
        this.y = (height - h * this.zoom) / 2 - top * this.zoom;
        this.applyViewport();
    }

    /** A press outside the card being edited ends the edit; a drag from there, or from a card not being edited, pans. */
    private onPointerDown(evt: PointerEvent): void {
        if (evt.target instanceof Element && evt.target.closest('.canvas-node.is-editing, a')) return;
        this.stopEditing();
        if (evt.button > 1) return;
        const { pointerId } = evt;
        const move = (e: PointerEvent) => {
            if (!this.wrapperEl.hasPointerCapture(pointerId)) this.wrapperEl.setPointerCapture(pointerId);
            this.panBy(e.movementX, e.movementY);
        };
        const end = () => {
            this.wrapperEl.removeEventListener('pointermove', move);
            this.wrapperEl.removeEventListener('pointerup', end);
            this.wrapperEl.removeEventListener('pointercancel', end);
        };
        this.wrapperEl.addEventListener('pointermove', move);
        this.wrapperEl.addEventListener('pointerup', end);
        this.wrapperEl.addEventListener('pointercancel', end);
    }

    /** The wheel pans, and zooms with Ctrl or Cmd (a trackpad's pinch); over a card being edited it scrolls the card. */
    private onWheel(evt: WheelEvent): void {
        const zooms = evt.ctrlKey || evt.metaKey;
        if (!zooms && evt.target instanceof Element && evt.target.closest('.canvas-node.is-editing')) return;
        evt.preventDefault();
        if (!zooms) return this.panBy(evt.shiftKey ? -evt.deltaY : -evt.deltaX, evt.shiftKey ? 0 : -evt.deltaY);
        const box = this.wrapperEl.getBoundingClientRect();
        this.zoomBy(Math.exp(-evt.deltaY / 200), { x: evt.clientX - box.x, y: evt.clientY - box.y });
    }
}

/** The view of a `.canvas` file. A file that is not a canvas is shown as an error and never written to. */
export class CanvasView extends TextFileView {
    readonly canvas: Canvas;
    /** The file's text when it is not a canvas, or null. */
    private unreadable: string | null = null;
    /** The text the canvas was read from. */
    private source = '';
    private readonly errorEl: HTMLElement;

    constructor(...args: ConstructorParameters<typeof TextFileView>) {
        super(...args);
        this.contentEl.addClass('canvas-view');
        this.canvas = new Canvas(this, this.contentEl);
        this.errorEl = this.contentEl.createDiv({ cls: 'canvas-error', text: 'This file is not a canvas.' });
        this.errorEl.hide();
        this.addAction('lucide-maximize', 'Zoom to fit', () => this.canvas.zoomToFit());
    }

    getViewType(): string {
        return 'canvas';
    }

    override getIcon(): string {
        return 'lucide-layout-dashboard';
    }

    override canAcceptExtension(extension: string): boolean {
        return extension === 'canvas';
    }

    /** The file's text; as it was read while no card's text has changed. */
    getViewData(): string {
        if (this.unreadable !== null) return this.unreadable;
        const before = readCanvas(this.source);
        const now = JSON.stringify(this.canvas.getData(), null, '\t');
        return JSON.stringify(before, null, '\t') === now ? this.source : now;
    }

    setViewData(data: string, clear: boolean): void {
        const canvas = readCanvas(data);
        this.source = data;
        this.unreadable = canvas ? null : data;
        this.errorEl.toggle(!canvas);
        this.canvas.setData(canvas ?? { nodes: [], edges: [] });
        if (clear) this.canvas.zoomToFit();
    }

    clear(): void {
        this.canvas.clear();
    }

    /** Saves what was typed in cards' notes too, which are files of their own. */
    override async onUnloadFile(...args: Parameters<TextFileView['onUnloadFile']>): Promise<void> {
        this.canvas.stopEditing();
        await super.onUnloadFile(...args);
    }
}

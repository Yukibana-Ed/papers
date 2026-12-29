// What live preview draws Markdown with: a widget over the reading view of a piece of the note, which keeps its height while
// it is drawn, and what in it reacts to a click itself.

import { type EditorView, WidgetType } from '@codemirror/view';
import type { App } from './app.ts';
import { Component } from './events.ts';
import { parseLinktext } from './util.ts';

/** What a click in a drawn block does itself, instead of going to its Markdown. */
const INTERACTIVE = 'a, button, input, select, textarea, label, summary, video, audio, iframe, .clickable-icon, .callout.is-collapsible > .callout-title, [contenteditable="true"]';

/** Whether a press of the mouse on `el` is for its Markdown: the main button, and on nothing that reacts itself. */
export function editsOnPress(evt: MouseEvent, el: HTMLElement): boolean {
    const inner = evt.target instanceof Element ? evt.target.closest(INTERACTIVE) : null;
    return evt.button === 0 && !(inner && el.contains(inner));
}

/** Where the links of `source` lead now, for a widget to be drawn again when that changes. */
export function linksIn(app: App, source: string, path: string): string {
    const targets = [...source.matchAll(/\[\[([^\]|\\\n]+)|\]\(([^)\s]+)/g)].map(m => m[1] ?? m[2] ?? '');
    return targets.map(t => app.metadataCache.getFirstLinkpathDest(parseLinktext(t).path, path)?.path ?? '').join('\n');
}

/** Heights drawn blocks had, by what they draw: a block scrolled back into view keeps its room until it is drawn again. */
const heights = new Map<string, number>();

function rememberHeight(key: string, height: number): void {
    heights.delete(key);
    heights.set(key, height);
    const oldest = heights.size > 500 ? heights.keys().next().value : undefined;
    if (oldest !== undefined) heights.delete(oldest);
}

/** What widgets drew, by element: the component unloads when the element leaves the editor, `key` says what the element shows. */
const drawings = new WeakMap<HTMLElement, { component: Component; key: string }>();

/** A widget that draws Markdown of the note `path`; two are the same when they draw the same text the same way. */
export abstract class MarkdownWidget extends WidgetType {
    protected readonly app: App;
    protected readonly source: string;
    protected readonly path: string;
    /** What else decides how the text looks, such as where its links lead now. */
    private readonly key: string;

    constructor(app: App, source: string, path: string, kind: string, links = '') {
        super();
        this.app = app;
        this.source = source;
        this.path = path;
        this.key = `${kind}\n${path}\n${links}\n${source}`;
    }

    override eq(other: WidgetType): boolean {
        return other instanceof MarkdownWidget && other.key === this.key;
    }

    override get estimatedHeight(): number {
        return heights.get(this.key) ?? -1;
    }

    protected abstract element(): HTMLElement;
    /** Draws into the element; the drawing is done when what it returns resolves. */
    protected abstract draw(el: HTMLElement, component: Component, view: EditorView): Promise<void> | void;

    toDOM(view: EditorView): HTMLElement {
        const el = this.element();
        const component = new Component();
        component.load();
        const drawing = { component, key: this.key };
        drawings.set(el, drawing);
        const height = heights.get(this.key);
        if (height !== undefined) el.style.minHeight = `${height}px`;
        const drawn = () => {
            el.style.minHeight = '';
            view.requestMeasure();
        };
        Promise.resolve(this.draw(el, component, view)).then(drawn, (e: unknown) => {
            console.error(e);
            drawn();
        });
        // Pictures load and plugins render when they like: the editor measures the block again whenever its size changes.
        const observer = new ResizeObserver(() => {
            if (!el.isConnected || el.style.minHeight) return;
            rememberHeight(drawing.key, el.offsetHeight);
            view.requestMeasure();
        });
        observer.observe(el);
        component.register(() => observer.disconnect());
        return el;
    }

    override destroy(el: HTMLElement): void {
        drawings.get(el)?.component.unload();
    }

    /** Says that `el`, drawn by another widget, shows what this one draws now. */
    protected takeOver(el: HTMLElement): void {
        const drawing = drawings.get(el);
        if (drawing) drawing.key = this.key;
    }

    override ignoreEvent(): boolean {
        return true;
    }
}

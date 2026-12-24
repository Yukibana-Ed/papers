// Obsidian's additions to the DOM and to built-in prototypes, which plugins call as if they were part of the platform
// (`containerEl.createDiv({ cls: 'x' })`, `el.empty()`, `[1, 2].contains(1)`, `sleep(100)`).

/** The options of `createEl` and its siblings. */
export interface DomElementInfo {
    cls?: string | string[];
    text?: string | DocumentFragment;
    attr?: Record<string, string | number | boolean | null>;
    title?: string;
    parent?: Node;
    value?: string;
    type?: string;
    prepend?: boolean;
    placeholder?: string;
    href?: string;
}

type ElementCallback<T> = ((el: T) => void) | undefined;

const SVG_NS = 'http://www.w3.org/2000/svg';

function classesOf(cls: string | string[] | undefined): string[] {
    if (cls === undefined) return [];
    return (Array.isArray(cls) ? cls : [cls]).flatMap(c => c.split(/\s+/)).filter(c => c.length > 0);
}

function setAttribute(el: Element, name: string, value: string | number | boolean | null): void {
    if (value === null || value === false) el.removeAttribute(name);
    else el.setAttribute(name, value === true ? '' : String(value));
}

/** Applies `o` to `el` as Obsidian's createEl does, then appends `el` to `parent` (first if `o.prepend`). */
function decorate<T extends Element>(el: T, o: DomElementInfo | string | undefined, parent: Node | undefined): T {
    const info: DomElementInfo = typeof o === 'string' ? { cls: o } : (o ?? {});
    for (const c of classesOf(info.cls)) el.classList.add(c);
    if (info.text !== undefined) {
        if (typeof info.text === 'string') el.textContent = info.text;
        else el.appendChild(info.text);
    }
    if (info.attr) for (const [k, v] of Object.entries(info.attr)) setAttribute(el, k, v);
    if (info.title !== undefined) el.setAttribute('title', info.title);
    if (info.value !== undefined && 'value' in el) (el as unknown as { value: string }).value = info.value;
    if (info.type !== undefined) el.setAttribute('type', info.type);
    if (info.placeholder !== undefined) el.setAttribute('placeholder', info.placeholder);
    if (info.href !== undefined) el.setAttribute('href', info.href);
    const target = info.parent ?? parent;
    if (target) {
        if (info.prepend) target.insertBefore(el, target.firstChild);
        else target.appendChild(el);
    }
    return el;
}

/** Creates an HTML element in `doc` the way Obsidian's global `createEl` does. */
export function createElIn<K extends keyof HTMLElementTagNameMap>(
    doc: Document,
    tag: K,
    o?: DomElementInfo | string,
    callback?: ElementCallback<HTMLElementTagNameMap[K]>,
    parent?: Node,
): HTMLElementTagNameMap[K] {
    const el = decorate(doc.createElement(tag), o, parent);
    callback?.(el);
    return el;
}

function createSvgIn(doc: Document, tag: string, o?: DomElementInfo | string, callback?: ElementCallback<SVGElement>, parent?: Node): SVGElement {
    const el = decorate(doc.createElementNS(SVG_NS, tag), o, parent);
    callback?.(el);
    return el;
}

interface DelegatedListener {
    selector: string;
    listener: (this: HTMLElement, ev: Event, delegateTarget: HTMLElement) => unknown;
    options: boolean | AddEventListenerOptions | undefined;
    callback: (ev: Event) => void;
}

const delegated = new WeakMap<EventTarget, Map<string, DelegatedListener[]>>();

function define(target: object, name: string, value: unknown): void {
    Object.defineProperty(target, name, { value, configurable: true, writable: true, enumerable: false });
}

function defineGetter(target: object, name: string, get: (this: never) => unknown): void {
    Object.defineProperty(target, name, { get, configurable: true, enumerable: false });
}

/**
 * Installs Obsidian's DOM and built-in prototype extensions and its globals (`createEl`, `sleep`, `activeDocument`,
 * `fish` and the rest) into `win`.
 *
 * Idempotent: a second call on the same window changes nothing.
 */
export function installDomExtensions(win: Window & typeof globalThis): void {
    const marker = win as unknown as { __vaultEngineDom?: boolean };
    if (marker.__vaultEngineDom) return;
    marker.__vaultEngineDom = true;
    const doc = win.document;

    const objectCtor = win.Object as unknown as Record<string, unknown>;
    define(objectCtor, 'isEmpty', (o: object) => Object.keys(o).length === 0);
    define(objectCtor, 'each', (o: Record<string, unknown>, cb: (v: unknown, k: string) => boolean | void, ctx?: unknown) => {
        for (const [k, v] of Object.entries(o)) if (cb.call(ctx, v, k) === false) return false;
        return true;
    });
    define(win.Array, 'combine', (arrays: unknown[][]) => arrays.flat());
    const arrayProto = win.Array.prototype as unknown as Record<string, unknown>;
    define(arrayProto, 'first', function (this: unknown[]) {
        return this[0];
    });
    define(arrayProto, 'last', function (this: unknown[]) {
        return this[this.length - 1];
    });
    define(arrayProto, 'contains', function (this: unknown[], t: unknown) {
        return this.includes(t);
    });
    define(arrayProto, 'remove', function (this: unknown[], t: unknown) {
        for (let i = this.indexOf(t); i !== -1; i = this.indexOf(t)) this.splice(i, 1);
    });
    define(arrayProto, 'shuffle', function (this: unknown[]) {
        for (let i = this.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [this[i], this[j]] = [this[j], this[i]];
        }
        return this;
    });
    define(arrayProto, 'unique', function (this: unknown[]) {
        return [...new Set(this)];
    });
    define(win.Math, 'clamp', (v: number, min: number, max: number) => Math.min(max, Math.max(min, v)));
    define(win.Math, 'square', (v: number) => v * v);
    define(win.String, 'isString', (o: unknown) => typeof o === 'string');
    const stringProto = win.String.prototype as unknown as Record<string, unknown>;
    define(stringProto, 'contains', function (this: string, t: string) {
        return this.includes(t);
    });
    define(stringProto, 'format', function (this: string, ...args: string[]) {
        return this.replace(/\{(\d+)\}/g, (m, i: string) => args[Number(i)] ?? m);
    });
    define(win.Number, 'isNumber', (o: unknown) => typeof o === 'number');

    const nodeProto = win.Node.prototype as unknown as Record<string, unknown>;
    define(nodeProto, 'detach', function (this: Node) {
        this.parentNode?.removeChild(this);
    });
    define(nodeProto, 'empty', function (this: Node) {
        while (this.firstChild) this.removeChild(this.firstChild);
    });
    define(nodeProto, 'insertAfter', function (this: Node, node: Node, child: Node | null) {
        this.insertBefore(node, child ? child.nextSibling : this.firstChild);
        return node;
    });
    define(nodeProto, 'indexOf', function (this: Node, other: Node) {
        return Array.prototype.indexOf.call(this.childNodes, other);
    });
    define(nodeProto, 'setChildrenInPlace', function (this: Node, children: Node[]) {
        const keep = new Set(children);
        for (const c of Array.from(this.childNodes)) if (!keep.has(c)) this.removeChild(c);
        children.forEach((c, i) => {
            if (this.childNodes[i] !== c) this.insertBefore(c, this.childNodes[i] ?? null);
        });
    });
    define(nodeProto, 'appendText', function (this: Node, val: string) {
        this.appendChild(doc.createTextNode(val));
    });
    define(nodeProto, 'instanceOf', function (this: Node, type: new () => unknown) {
        return this instanceof type;
    });
    defineGetter(nodeProto, 'doc', function (this: Node) {
        return this.ownerDocument ?? doc;
    });
    defineGetter(nodeProto, 'win', function (this: Node) {
        return (this.ownerDocument ?? doc).defaultView ?? win;
    });
    defineGetter(nodeProto, 'constructorWin', function (this: Node) {
        return (this.ownerDocument ?? doc).defaultView ?? win;
    });
    define(nodeProto, 'createEl', function (this: Node, tag: keyof HTMLElementTagNameMap, o?: DomElementInfo | string, cb?: ElementCallback<HTMLElement>) {
        return createElIn(this.ownerDocument ?? doc, tag, o, cb, this);
    });
    define(nodeProto, 'createDiv', function (this: Node, o?: DomElementInfo | string, cb?: ElementCallback<HTMLDivElement>) {
        return createElIn(this.ownerDocument ?? doc, 'div', o, cb, this);
    });
    define(nodeProto, 'createSpan', function (this: Node, o?: DomElementInfo | string, cb?: ElementCallback<HTMLSpanElement>) {
        return createElIn(this.ownerDocument ?? doc, 'span', o, cb, this);
    });
    define(nodeProto, 'createSvg', function (this: Node, tag: string, o?: DomElementInfo | string, cb?: ElementCallback<SVGElement>) {
        return createSvgIn(this.ownerDocument ?? doc, tag, o, cb, this);
    });

    const elementProto = win.Element.prototype as unknown as Record<string, unknown>;
    define(elementProto, 'getText', function (this: Element) {
        return this.textContent ?? '';
    });
    define(elementProto, 'setText', function (this: Element, val: string | DocumentFragment) {
        if (typeof val === 'string') this.textContent = val;
        else {
            this.textContent = '';
            this.appendChild(val);
        }
    });
    define(elementProto, 'addClass', function (this: Element, ...classes: string[]) {
        this.classList.add(...classes.filter(c => c));
    });
    define(elementProto, 'addClasses', function (this: Element, classes: string[]) {
        this.classList.add(...classes.filter(c => c));
    });
    define(elementProto, 'removeClass', function (this: Element, ...classes: string[]) {
        this.classList.remove(...classes);
    });
    define(elementProto, 'removeClasses', function (this: Element, classes: string[]) {
        this.classList.remove(...classes);
    });
    define(elementProto, 'toggleClass', function (this: Element, classes: string | string[], value: boolean) {
        for (const c of Array.isArray(classes) ? classes : [classes]) this.classList.toggle(c, value);
    });
    define(elementProto, 'hasClass', function (this: Element, cls: string) {
        return this.classList.contains(cls);
    });
    define(elementProto, 'setAttr', function (this: Element, name: string, value: string | number | boolean | null) {
        setAttribute(this, name, value);
    });
    define(elementProto, 'setAttrs', function (this: Element, obj: Record<string, string | number | boolean | null>) {
        for (const [k, v] of Object.entries(obj)) setAttribute(this, k, v);
    });
    define(elementProto, 'getAttr', function (this: Element, name: string) {
        return this.getAttribute(name);
    });
    define(elementProto, 'matchParent', function (this: Element, selector: string, lastParent?: Element) {
        if (this === lastParent) return null;
        if (this.matches(selector)) return this;
        return this.parentElement?.matchParent(selector, lastParent) ?? null;
    });
    define(elementProto, 'getCssPropertyValue', function (this: Element, property: string, pseudo?: string) {
        return win.getComputedStyle(this, pseudo).getPropertyValue(property);
    });
    define(elementProto, 'isActiveElement', function (this: Element) {
        return (this.ownerDocument ?? doc).activeElement === this;
    });
    define(elementProto, 'find', function (this: Element, selector: string) {
        return this.querySelector(selector);
    });
    define(elementProto, 'findAll', function (this: Element, selector: string) {
        return [...this.querySelectorAll(selector)];
    });
    define(elementProto, 'findAllSelf', function (this: Element, selector: string) {
        const all = [...this.querySelectorAll(selector)];
        return this.matches(selector) ? [this, ...all] : all;
    });
    const fragmentProto = win.DocumentFragment.prototype as unknown as Record<string, unknown>;
    define(fragmentProto, 'find', function (this: DocumentFragment, selector: string) {
        return this.querySelector(selector);
    });
    define(fragmentProto, 'findAll', function (this: DocumentFragment, selector: string) {
        return [...this.querySelectorAll(selector)];
    });

    const styled = [win.HTMLElement.prototype, win.SVGElement.prototype] as unknown as Record<string, unknown>[];
    for (const proto of styled) {
        define(proto, 'setCssStyles', function (this: HTMLElement, styles: Partial<CSSStyleDeclaration>) {
            Object.assign(this.style, styles);
        });
        define(proto, 'setCssProps', function (this: HTMLElement, props: Record<string, string>) {
            for (const [k, v] of Object.entries(props)) this.style.setProperty(k, v);
        });
    }
    const htmlProto = win.HTMLElement.prototype as unknown as Record<string, unknown>;
    define(htmlProto, 'show', function (this: HTMLElement) {
        this.style.display = '';
    });
    define(htmlProto, 'hide', function (this: HTMLElement) {
        this.style.display = 'none';
    });
    define(htmlProto, 'toggle', function (this: HTMLElement, show: boolean) {
        this.style.display = show ? '' : 'none';
    });
    define(htmlProto, 'toggleVisibility', function (this: HTMLElement, visible: boolean) {
        this.style.visibility = visible ? '' : 'hidden';
    });
    define(htmlProto, 'isShown', function (this: HTMLElement) {
        return this.offsetParent !== null || this.style.display !== 'none';
    });
    defineGetter(htmlProto, 'innerWidth', function (this: HTMLElement) {
        const s = win.getComputedStyle(this);
        return this.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    });
    defineGetter(htmlProto, 'innerHeight', function (this: HTMLElement) {
        const s = win.getComputedStyle(this);
        return this.clientHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom);
    });
    const onDelegated = function (this: EventTarget, type: string, selector: string, listener: DelegatedListener['listener'], options?: boolean | AddEventListenerOptions) {
        const byType = delegated.get(this) ?? new Map<string, DelegatedListener[]>();
        delegated.set(this, byType);
        const callback = (ev: Event): void => {
            const target = ev.target;
            if (!(target instanceof win.Element)) return;
            const match = target.closest(selector);
            if (match instanceof win.HTMLElement && (this === match || (this as Node).contains(match))) listener.call(match, ev, match);
        };
        const list = byType.get(type) ?? [];
        list.push({ selector, listener, options, callback });
        byType.set(type, list);
        this.addEventListener(type, callback, options);
    };
    const offDelegated = function (this: EventTarget, type: string, selector: string, listener: DelegatedListener['listener'], options?: boolean | AddEventListenerOptions) {
        const list = delegated.get(this)?.get(type);
        if (!list) return;
        const i = list.findIndex(l => l.selector === selector && l.listener === listener);
        const found = list[i];
        if (!found) return;
        list.splice(i, 1);
        this.removeEventListener(type, found.callback, options);
    };
    define(htmlProto, 'on', onDelegated);
    define(htmlProto, 'off', offDelegated);
    define(win.Document.prototype, 'on', onDelegated);
    define(win.Document.prototype, 'off', offDelegated);
    define(htmlProto, 'onClickEvent', function (this: HTMLElement, listener: (ev: MouseEvent) => unknown, options?: boolean | AddEventListenerOptions) {
        this.addEventListener('click', listener, options);
        this.addEventListener('auxclick', listener, options);
    });
    define(htmlProto, 'onNodeInserted', function (this: HTMLElement, listener: () => unknown, once?: boolean) {
        let stopped = false;
        const check = (): void => {
            if (stopped) return;
            if (this.isConnected) {
                listener();
                if (once) {
                    stopped = true;
                    return;
                }
            }
            win.requestAnimationFrame(check);
        };
        win.requestAnimationFrame(check);
        return () => {
            stopped = true;
        };
    });
    define(htmlProto, 'onWindowMigrated', function () {
        return () => {};
    });
    define(htmlProto, 'trigger', function (this: HTMLElement, eventType: string) {
        this.dispatchEvent(new win.Event(eventType, { bubbles: true, cancelable: true }));
    });
    const uiEventProto = win.UIEvent.prototype as unknown as Record<string, unknown>;
    defineGetter(uiEventProto, 'targetNode', function (this: UIEvent) {
        return this.target instanceof win.Node ? this.target : null;
    });
    defineGetter(uiEventProto, 'win', function () {
        return win;
    });
    defineGetter(uiEventProto, 'doc', function () {
        return doc;
    });
    define(uiEventProto, 'instanceOf', function (this: UIEvent, type: new (...data: unknown[]) => unknown) {
        return this instanceof type;
    });
    defineGetter(win.Event.prototype, 'constructorWin', function () {
        return win;
    });

    const globals = win as unknown as Record<string, unknown>;
    globals['createEl'] = (tag: keyof HTMLElementTagNameMap, o?: DomElementInfo | string, cb?: ElementCallback<HTMLElement>) => createElIn(doc, tag, o, cb);
    globals['createDiv'] = (o?: DomElementInfo | string, cb?: ElementCallback<HTMLDivElement>) => createElIn(doc, 'div', o, cb);
    globals['createSpan'] = (o?: DomElementInfo | string, cb?: ElementCallback<HTMLSpanElement>) => createElIn(doc, 'span', o, cb);
    globals['createSvg'] = (tag: string, o?: DomElementInfo | string, cb?: ElementCallback<SVGElement>) => createSvgIn(doc, tag, o, cb);
    globals['createFragment'] = (cb?: (el: DocumentFragment) => void) => {
        const f = doc.createDocumentFragment();
        cb?.(f);
        return f;
    };
    globals['isBoolean'] = (o: unknown) => typeof o === 'boolean';
    globals['fish'] = (selector: string) => doc.querySelector(selector);
    globals['fishAll'] = (selector: string) => [...doc.querySelectorAll(selector)];
    globals['sleep'] = (ms: number) => new Promise<void>(resolve => win.setTimeout(resolve, ms));
    globals['nextFrame'] = () => new Promise<void>(resolve => win.requestAnimationFrame(() => resolve()));
    globals['ready'] = (fn: () => unknown) => {
        if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', () => fn());
        else fn();
    };
    globals['activeWindow'] = win;
    globals['activeDocument'] = doc;
    globals['ajax'] = (o: AjaxOptions) => void ajaxPromise(win, o).catch(() => {});
    globals['ajaxPromise'] = (o: AjaxOptions) => ajaxPromise(win, o);
}

interface AjaxOptions {
    method?: 'GET' | 'POST';
    url: string;
    success?: (response: unknown, req: XMLHttpRequest) => unknown;
    error?: (error: unknown, req: XMLHttpRequest) => unknown;
    data?: object | string | ArrayBuffer;
    headers?: Record<string, string>;
    withCredentials?: boolean;
    req?: XMLHttpRequest;
}

function ajaxPromise(win: Window & typeof globalThis, o: AjaxOptions): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const req = o.req ?? new win.XMLHttpRequest();
        req.open(o.method ?? 'GET', o.url);
        req.withCredentials = o.withCredentials ?? false;
        for (const [k, v] of Object.entries(o.headers ?? {})) req.setRequestHeader(k, v);
        req.addEventListener('load', () => {
            if (req.status >= 200 && req.status < 300) {
                o.success?.(req.response, req);
                resolve(req.response);
            } else {
                o.error?.(req.statusText, req);
                reject(new Error(req.statusText));
            }
        });
        req.addEventListener('error', () => {
            o.error?.('network error', req);
            reject(new Error('network error'));
        });
        const data = o.data;
        req.send(data === undefined ? null : typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data));
    });
}

// Obsidian's Events and Component: the event emitter and the lifecycle every plugin object hangs off.

/** A handle to one listener, returned by `Events.on` and accepted by `Events.offref` and `Component.registerEvent`. */
export interface EventRef {
    e: Events;
    name: string;
    fn: (...data: unknown[]) => unknown;
    ctx: unknown;
}

/** An event emitter keyed by event name, with listeners called in registration order. */
export class Events {
    _: Record<string, EventRef[]> = {};

    /** Adds `callback` for `name`; returns the ref that removes it. */
    on(name: string, callback: (...data: never[]) => unknown, ctx?: unknown): EventRef {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Events keeps callbacks of every signature and calls each with what trigger is given for its name.
        const ref: EventRef = { e: this, name, fn: callback as (...data: unknown[]) => unknown, ctx };
        (this._[name] ??= []).push(ref);
        return ref;
    }

    /** Removes every listener of `name` whose callback is `callback`. */
    off(name: string, callback: (...data: never[]) => unknown): void {
        const list = this._[name];
        if (!list) return;
        this._[name] = list.filter(r => r.fn !== callback);
    }

    /** Removes the listener `ref` names. */
    /** Removes the listener `ref` names; does nothing for a ref that is missing or already removed. */
    offref(ref: EventRef | null | undefined): void {
        if (!ref) return;
        const list = this._[ref.name];
        if (!list) return;
        this._[ref.name] = list.filter(r => r !== ref);
    }

    /** Calls every listener of `name` with `data`; a listener that throws is reported and does not stop the others. */
    trigger(name: string, ...data: unknown[]): void {
        for (const ref of (this._[name] ?? []).slice()) this.tryTrigger(ref, data);
    }

    /** Calls one listener with `data`, reporting what it throws. */
    tryTrigger(ref: EventRef, data: unknown[]): void {
        try {
            ref.fn.apply(ref.ctx, data);
        } catch (e) {
            console.error(e);
        }
    }
}

/**
 * Something with a lifecycle: `load` runs `onload` once and loads its children; `unload` unloads children, runs
 * `onunload` and then every cleanup registered with `register`, `registerEvent`, `registerDomEvent` and
 * `registerInterval`.
 */
export class Component {
    _loaded = false;
    _events: (() => unknown)[] = [];
    _children: Component[] = [];

    /** Loads this component and its children; a second call does nothing. */
    load(): void {
        if (this._loaded) return;
        this._loaded = true;
        this.onload();
        for (const c of this._children.slice()) c.load();
    }

    /** Override to set up. */
    onload(): void {}

    /** Unloads children, then this component, then runs the registered cleanups. */
    unload(): void {
        if (!this._loaded) return;
        this._loaded = false;
        while (this._children.length > 0) this._children.pop()?.unload();
        this.onunload();
        const events = this._events;
        this._events = [];
        for (const cleanup of events) {
            try {
                cleanup();
            } catch (e) {
                console.error(e);
            }
        }
    }

    /** Override to tear down. */
    onunload(): void {}

    /** Adopts `component`, loading it now if this one is loaded; returns it. */
    addChild<T extends Component>(component: T): T {
        this._children.push(component);
        if (this._loaded) component.load();
        return component;
    }

    /** Unloads and forgets `component`; returns it. */
    removeChild<T extends Component>(component: T): T {
        const i = this._children.indexOf(component);
        if (i !== -1) {
            this._children.splice(i, 1);
            component.unload();
        }
        return component;
    }

    /** Runs `cb` when this component unloads. */
    register(cb: () => unknown): void {
        this._events.push(cb);
    }

    /** Removes `ref`'s listener when this component unloads. */
    registerEvent(ref: EventRef): void {
        this.register(() => ref.e.offref(ref));
    }

    /** Adds a DOM listener now and removes it when this component unloads. */
    registerDomEvent(el: EventTarget, type: string, callback: (ev: Event) => unknown, options?: boolean | AddEventListenerOptions): void {
        el.addEventListener(type, callback, options);
        this.register(() => el.removeEventListener(type, callback, options));
    }

    /** Clears the interval `id` when this component unloads; returns `id`. */
    registerInterval(id: number): number {
        this.register(() => window.clearInterval(id));
        return id;
    }
}

/**
 * Makes `cls` also callable as a function, for plugins compiled to ES5, whose subclasses call `Base.call(this, ...)`.
 * The call returns an instance made with the subclass's prototype, which TypeScript's and Babel's output use as `this`
 * (`_super.call(this) || this`), so closures the base constructor made over `this` keep working. For hand-written ES5
 * that ignores the result, the instance's own properties are also copied onto `this`.
 */
export function es5Callable<T extends abstract new (...args: never[]) => unknown>(cls: T): T {
    return new Proxy(cls, {
        apply(target, thisArg: unknown, args: unknown[]) {
            if (typeof thisArg !== 'object' || thisArg === null) throw new TypeError(`Class constructor ${target.name} cannot be invoked without 'new'`);
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- ES5 subclasses call this with their own instance, whose constructor is the subclass.
            const ctor = (thisArg as { constructor: new (...a: unknown[]) => unknown }).constructor;
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- ES5 subclasses call this with their own instance, whose constructor is the subclass.
            const made = Reflect.construct(target as unknown as new (...a: unknown[]) => object, args, ctor);
            Object.defineProperties(thisArg, Object.getOwnPropertyDescriptors(made));
            return made;
        },
    });
}

// Globals that plugins built for Obsidian's mobile app expect besides the `obsidian` module: Node's `global` alias,
// which bundled code reads unguarded; CodeMirror 5's mode registry (`window.CodeMirror`), where plugins define syntax
// modes for code blocks (it stores modes and helpers; nothing draws with them here); `i18next`, whose instances plugins
// create for their translations; and `CodeMirrorAdapter`, the CodeMirror 5 face of the Vim mode, whose commands and
// `Vim` API plugins extend.

import { CodeMirror as VimCodeMirror, Vim } from '@replit/codemirror-vim';
import { createInstance } from 'i18next';
import { getLanguage } from './api.ts';

/** A CodeMirror 5 mode as plugins define it. */
interface LegacyMode {
    token?: (stream: unknown, state: unknown) => string | null;
    startState?: (...args: unknown[]) => unknown;
    [key: string]: unknown;
}

type ModeFactory = (config: unknown, modeConfig: unknown) => LegacyMode;

/** What CodeMirror 5 modes match against: a cursor over one line. */
export class StringStream {
    pos = 0;
    start = 0;
    lineStart = 0;

    readonly string: string;
    readonly tabSize: number;

    constructor(string: string, tabSize = 4) {
        this.string = string;
        this.tabSize = tabSize;
    }

    sol(): boolean {
        return this.pos === this.lineStart;
    }
    eol(): boolean {
        return this.pos >= this.string.length;
    }
    peek(): string | undefined {
        return this.string.charAt(this.pos) || undefined;
    }
    next(): string | undefined {
        if (this.pos < this.string.length) return this.string.charAt(this.pos++);
        return undefined;
    }
    /** Consumes the next character if it is `match` (a string, a regexp or a predicate) and returns it. */
    eat(match: string | RegExp | ((ch: string) => boolean)): string | undefined {
        const ch = this.string.charAt(this.pos);
        const ok = typeof match === 'string' ? ch === match : ch !== '' && (match instanceof RegExp ? match.test(ch) : match(ch));
        if (!ok) return undefined;
        this.pos++;
        return ch;
    }
    eatWhile(match: string | RegExp | ((ch: string) => boolean)): boolean {
        const start = this.pos;
        while (this.eat(match) !== undefined);
        return this.pos > start;
    }
    eatSpace(): boolean {
        return this.eatWhile(/[\s\u00a0]/);
    }
    skipToEnd(): void {
        this.pos = this.string.length;
    }
    skipTo(ch: string): boolean {
        const found = this.string.indexOf(ch, this.pos);
        if (found < 0) return false;
        this.pos = found;
        return true;
    }
    backUp(n: number): void {
        this.pos -= n;
    }
    column(): number {
        return this.start - this.lineStart;
    }
    indentation(): number {
        return (/^\s*/.exec(this.string)?.[0] ?? '').length;
    }
    /** Matches `pattern` at the cursor; consumes it unless `consume` is false. */
    match(pattern: string | RegExp, consume = true, caseInsensitive = false): boolean | RegExpMatchArray | null {
        if (typeof pattern === 'string') {
            const fold = (str: string) => (caseInsensitive ? str.toLowerCase() : str);
            const ok = fold(this.string.substr(this.pos, pattern.length)) === fold(pattern);
            if (ok && consume) this.pos += pattern.length;
            return ok;
        }
        const m = this.string.slice(this.pos).match(pattern);
        if (m && (m.index ?? 0) > 0) return null;
        if (m && consume) this.pos += m[0].length;
        return m;
    }
    current(): string {
        return this.string.slice(this.start, this.pos);
    }
    lookAhead(_n: number): string | undefined {
        return undefined;
    }
}

/** The part of CodeMirror 5's API that plugins call: defining and looking up modes and helpers. */
export interface LegacyCodeMirror {
    modes: Record<string, ModeFactory>;
    mimeModes: Record<string, unknown>;
    helpers: Record<string, Record<string, unknown>>;
    Pass: { toString(): string };
    StringStream: typeof StringStream;
    defineMode(name: string, factory: ModeFactory): void;
    defineMIME(mime: string, spec: unknown): void;
    getMode(config: unknown, spec: unknown): LegacyMode;
    startState(mode: LegacyMode, ...args: unknown[]): unknown;
    copyState(mode: LegacyMode, state: unknown): unknown;
    customOverlayMode(base: LegacyMode, overlay: LegacyMode): LegacyMode;
    overlayMode(base: LegacyMode, overlay: LegacyMode): LegacyMode;
    registerHelper(type: string, name: string, value: unknown): void;
    registerGlobalHelper(type: string, name: string, predicate: unknown, value: unknown): void;
    defineExtension(name: string, fn: unknown): void;
    defineDocExtension(name: string, fn: unknown): void;
    defineOption(name: string, fallback: unknown, handler?: unknown): void;
    defineInitHook(hook: unknown): void;
}

/** A mode that reads every line as plain text. */
const NULL_MODE: LegacyMode = {
    token: (stream: unknown) => {
        (stream as { skipToEnd?: () => void }).skipToEnd?.();
        return null;
    },
    startState: () => ({}),
};

function createLegacyCodeMirror(): LegacyCodeMirror {
    const cm: LegacyCodeMirror = {
        modes: {},
        mimeModes: {},
        helpers: {},
        Pass: { toString: () => 'CodeMirror.Pass' },
        StringStream,
        defineMode(name, factory) {
            cm.modes[name] = factory;
        },
        defineMIME(mime, spec) {
            cm.mimeModes[mime] = spec;
        },
        getMode(config, spec) {
            const name = typeof spec === 'string' ? spec : (spec as { name?: string } | null)?.name;
            const factory = name === undefined ? undefined : cm.modes[name];
            if (!factory) return NULL_MODE;
            try {
                return factory(config, spec);
            } catch {
                return NULL_MODE;
            }
        },
        startState(mode, ...args) {
            return mode.startState ? mode.startState(...args) : true;
        },
        copyState(_mode, state) {
            return typeof state === 'object' && state !== null ? { ...state } : state;
        },
        customOverlayMode(base) {
            return base;
        },
        overlayMode(base) {
            return base;
        },
        registerHelper(type, name, value) {
            (cm.helpers[type] ??= {})[name] = value;
        },
        registerGlobalHelper(type, name, _predicate, value) {
            (cm.helpers[type] ??= {})[name] = value;
        },
        // There is no CodeMirror 5 editor, so extensions, options and init hooks have nothing to attach to.
        defineExtension() {},
        defineDocExtension() {},
        defineOption() {},
        defineInitHook() {},
    };
    return cm;
}

/** The Vim mode's CodeMirror 5 adapter with its `Vim` API, as `window.CodeMirrorAdapter`. */
class CodeMirrorAdapter extends VimCodeMirror {
    static Vim = Vim;
}

/**
 * Installs `global`, `CodeMirror`, `CodeMirrorAdapter` and `i18next` (initialized in the app's language, English as the
 * fallback) on `win`, keeping any that is already there.
 */
export function installLegacyGlobals(win: Window): void {
    const w = win as unknown as { global?: unknown; CodeMirror?: unknown; CodeMirrorAdapter?: unknown; i18next?: unknown };
    w.global ??= win;
    w.CodeMirror ??= createLegacyCodeMirror();
    w.CodeMirrorAdapter ??= CodeMirrorAdapter;
    if (w.i18next === undefined) {
        const i18next = createInstance();
        void i18next.init({ lng: getLanguage(), fallbackLng: 'en', resources: {} });
        w.i18next = i18next;
    }
}

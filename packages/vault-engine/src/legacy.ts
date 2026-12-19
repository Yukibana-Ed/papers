// Globals that plugins built for Obsidian's mobile app expect besides the `obsidian` module: Node's `global` alias,
// which bundled code reads unguarded, and CodeMirror 5's mode registry (`window.CodeMirror`), where plugins define
// syntax modes for code blocks. The registry stores modes; nothing draws with them here.

/** A CodeMirror 5 mode as plugins define it. */
interface LegacyMode {
    token?: (stream: unknown, state: unknown) => string | null;
    startState?: (...args: unknown[]) => unknown;
    [key: string]: unknown;
}

type ModeFactory = (config: unknown, modeConfig: unknown) => LegacyMode;

/** The part of CodeMirror 5's API that plugins call: defining and looking up modes. */
export interface LegacyCodeMirror {
    modes: Record<string, ModeFactory>;
    mimeModes: Record<string, unknown>;
    defineMode(name: string, factory: ModeFactory): void;
    defineMIME(mime: string, spec: unknown): void;
    getMode(config: unknown, spec: unknown): LegacyMode;
    startState(mode: LegacyMode, ...args: unknown[]): unknown;
    customOverlayMode(base: LegacyMode, overlay: LegacyMode): LegacyMode;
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
        customOverlayMode(base) {
            return base;
        },
    };
    return cm;
}

/** Installs `global` and `CodeMirror` on `win`, keeping either if it is already there. */
export function installLegacyGlobals(win: Window): void {
    const w = win as unknown as { global?: unknown; CodeMirror?: unknown };
    w.global ??= win;
    w.CodeMirror ??= createLegacyCodeMirror();
}

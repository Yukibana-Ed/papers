// Command hotkeys in three layers: the defaults commands bring, the vault's own (.obsidian/hotkeys.json, as Obsidian
// keeps them) and this browser's overrides on top (local storage, for every vault in this browser). Keys a browser keeps
// for itself (new tab, close tab…) never reach a page, so a vault hotkey on one of them moves to a free key here.

import type { App } from './app.ts';

import type { Hotkey, KeymapInfo, Modifier } from 'obsidian';
export type { Hotkey, KeymapInfo, Modifier } from 'obsidian';

/** Hotkeys by command id, as hotkeys.json holds them; an empty list removes a command's default. */
export type HotkeyMap = Record<string, Hotkey[]>;

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

const MODIFIERS: ReadonlySet<unknown> = new Set(['Mod', 'Ctrl', 'Meta', 'Shift', 'Alt']);

function isModifier(m: unknown): m is Modifier {
    return MODIFIERS.has(m);
}

/**
 * `modifiers` as the engine compares them: `Mod` for the platform's command key (Cmd on macOS, Ctrl elsewhere), the
 * others by name, sorted and joined with commas (`'Mod,Shift'`).
 */
export function compileModifiers(modifiers: readonly Modifier[]): string {
    const out = new Set<string>();
    for (const m of modifiers) out.add((isMac && m === 'Meta') || (!isMac && m === 'Ctrl') ? 'Mod' : m);
    return [...out].toSorted().join(',');
}

/** The modifiers held during `evt`, compiled as compileModifiers does. */
export function modifiersOf(evt: KeyboardEvent | MouseEvent): string {
    const mods: Modifier[] = [];
    if (evt.ctrlKey) mods.push('Ctrl');
    if (evt.metaKey) mods.push('Meta');
    if (evt.shiftKey) mods.push('Shift');
    if (evt.altKey) mods.push('Alt');
    return compileModifiers(mods);
}

/** The key press `evt` as a hotkey: Mod for the platform's command key, the key by its US label. */
export function hotkeyOf(evt: KeyboardEvent): Hotkey {
    const modifiers: Modifier[] = [];
    if (evt.ctrlKey) modifiers.push(isMac ? 'Ctrl' : 'Mod');
    if (evt.metaKey) modifiers.push(isMac ? 'Mod' : 'Meta');
    if (evt.altKey) modifiers.push('Alt');
    if (evt.shiftKey) modifiers.push('Shift');
    return { modifiers, key: normalKey(vkeyOf(evt)) };
}

const CODE_KEYS: Record<string, string> = {
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backquote: '`',
    Space: ' ',
};

/**
 * The key pressed, as it is labelled on a US keyboard: hotkeys follow the physical key, so Ctrl+Z stays on the same key
 * with any layout, and Alt or Shift held does not change it (Alt+N is N, not "˜"). Keys outside the letter and symbol
 * rows (Enter, ArrowLeft, F5…) are `evt.key`.
 */
export function vkeyOf(evt: KeyboardEvent): string {
    const code = evt.code;
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    return CODE_KEYS[code] ?? evt.key;
}

/** `key` as hotkeys compare it: one character upper-cased, a named key as written. */
function normalKey(key: string): string {
    return key.length === 1 ? key.toUpperCase() : key;
}

/** The text two hotkeys share exactly when they are pressed the same way. */
export function hotkeyId(hk: Hotkey): string {
    return `${compileModifiers(hk.modifiers)}+${normalKey(hk.key)}`;
}

/** Whether `info` is the key press `evt` (by the key's US label or by the character it typed). */
export function isMatch(info: KeymapInfo, evt: KeyboardEvent): boolean {
    if (info.modifiers !== null && info.modifiers !== modifiersOf(evt)) return false;
    if (info.key === null) return true;
    const key = normalKey(info.key);
    return key === normalKey(vkeyOf(evt)) || key === normalKey(evt.key);
}

const KEY_LABELS: Record<string, string> = {
    ArrowLeft: '←',
    ArrowRight: '→',
    ArrowUp: '↑',
    ArrowDown: '↓',
    ' ': 'Space',
};
const MAC_SYMBOLS: Record<string, string> = { Mod: '⌘', Ctrl: '⌃', Meta: '⌘', Alt: '⌥', Shift: '⇧' };

/** `hk` as people read it: "Ctrl + Shift + P", or "⇧ ⌘ P" on macOS. */
export function printHotkey(hk: Hotkey): string {
    const mods = new Set(compileModifiers(hk.modifiers).split(','));
    const order = isMac ? ['Ctrl', 'Alt', 'Shift', 'Mod', 'Meta'] : ['Mod', 'Meta', 'Alt', 'Shift'];
    const names = order.filter(m => mods.has(m)).map(m => (isMac ? (MAC_SYMBOLS[m] ?? m) : m === 'Mod' ? 'Ctrl' : m === 'Meta' ? 'Win' : m));
    const key = KEY_LABELS[hk.key] ?? normalKey(hk.key);
    return [...names, key].join(isMac ? ' ' : ' + ');
}

const hk = (key: string, ...modifiers: Modifier[]): Hotkey => ({ modifiers, key });

/**
 * The key presses browsers keep for themselves: a page never sees them, or cannot stop the browser acting on them
 * (Chromium's reserved commands: new window, new incognito window, new tab, reopen tab, close tab and window, switch
 * tab, quit).
 */
const RESERVED: ReadonlySet<string> = new Set(
    [
        hk('N', 'Mod'),
        hk('N', 'Mod', 'Shift'),
        hk('T', 'Mod'),
        hk('T', 'Mod', 'Shift'),
        hk('W', 'Mod'),
        hk('W', 'Mod', 'Shift'),
        hk('Tab', 'Ctrl'),
        hk('Tab', 'Ctrl', 'Shift'),
        hk('PageUp', 'Ctrl'),
        hk('PageDown', 'Ctrl'),
        ...(isMac
            ? [hk('Q', 'Mod'), hk('Tab', 'Mod'), hk('ArrowLeft', 'Mod', 'Alt'), hk('ArrowRight', 'Mod', 'Alt'), hk('[', 'Mod', 'Shift'), hk(']', 'Mod', 'Shift')]
            : [hk('F4', 'Ctrl'), hk('F4', 'Alt'), hk('Q', 'Ctrl', 'Shift')]),
    ].map(hotkeyId),
);

/** The keys that, with a modifier, have the browser edit, copy, move or find in the page, whatever the layout. */
const IN_PAGE: ReadonlySet<string> = new Set('A C F V X Y Z Insert Delete Backspace Enter Tab Escape Home End PageUp PageDown ArrowLeft ArrowRight ArrowUp ArrowDown'.split(' '));

/** Whether the browser would take `evt` for a shortcut that leads away from the page (address bar, bookmarks, print…), rather than for typing or for its work in the page. */
export function leavesPage(evt: KeyboardEvent): boolean {
    // AltGr types characters; Windows reports it as Ctrl+Alt.
    if (evt.getModifierState('AltGraph') || [vkeyOf(evt), evt.key].some(key => IN_PAGE.has(normalKey(key)))) return false;
    return evt.ctrlKey || evt.metaKey || (evt.altKey && !isMac) || /^F\d+$/.test(evt.key);
}

/** Whether browsers keep `hotkey` for themselves, so a page never gets it. */
export function isBrowserReserved(hotkey: Hotkey): boolean {
    return RESERVED.has(hotkeyId(hotkey));
}

/**
 * The key that stands in for `reserved` in a browser: tab switching moves to Alt+PageUp/PageDown, anything else on the
 * command key moves to Alt (Ctrl on macOS, where Option types characters). Null when there is no such key.
 */
export function browserSubstitute(reserved: Hotkey): Hotkey | null {
    const mods = compileModifiers(reserved.modifiers).split(',').filter(Boolean);
    if (reserved.key === 'Tab' || reserved.key === 'PageUp' || reserved.key === 'PageDown') {
        const back = reserved.key === 'PageUp' || (reserved.key === 'Tab' && mods.includes('Shift'));
        return hk(back ? 'PageUp' : 'PageDown', 'Alt');
    }
    if (!mods.includes('Mod')) return null;
    const instead: Modifier = isMac ? 'Ctrl' : 'Alt';
    const next = new Set<Modifier>(mods.filter(isModifier).filter(m => m !== 'Mod'));
    next.add(instead);
    return { modifiers: [...next], key: reserved.key };
}

const BROWSER_STORAGE_KEY = 'vault-engine:browser-hotkeys';

/** A hotkey list from JSON, or null when `value` is not one. */
function readHotkeys(value: unknown): Hotkey[] | null {
    if (!Array.isArray(value)) return null;
    const out: Hotkey[] = [];
    for (const v of value) {
        if (typeof v !== 'object' || v === null || !('key' in v) || !('modifiers' in v)) continue;
        const { modifiers, key } = v;
        if (typeof key !== 'string' || !Array.isArray(modifiers)) continue;
        out.push({ modifiers: modifiers.filter(isModifier), key });
    }
    return out;
}

/** A hotkey map from JSON text; entries that are not hotkey lists are dropped, unreadable text is an empty map. */
export function parseHotkeyMap(text: string | null): HotkeyMap {
    if (!text) return {};
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch {
        return {};
    }
    const out: HotkeyMap = {};
    if (typeof json !== 'object' || json === null || Array.isArray(json)) return out;
    for (const [id, value] of Object.entries(json)) {
        const keys = readHotkeys(value);
        if (keys) out[id] = keys;
    }
    return out;
}

/** Which layer a hotkey edit goes to: the vault's hotkeys.json, or this browser's overrides. */
export type HotkeyLayer = 'vault' | 'browser';

/** Command hotkeys (`app.hotkeyManager`). */
export class HotkeyManager {
    app: App;
    /** The hotkeys commands bring (core commands and plugins' `hotkeys`). */
    defaultKeys: HotkeyMap = {};
    /** The vault's own hotkeys, from hotkeys.json. */
    customKeys: HotkeyMap = {};
    /** This browser's overrides, from local storage; they win over the vault's. */
    browserKeys: HotkeyMap = {};
    baked = false;
    /** The hotkey of every command, aligned with bakedIds; built by bake(). */
    bakedHotkeys: KeymapInfo[] = [];
    bakedIds: string[] = [];

    constructor(app: App) {
        this.app = app;
    }

    private get path(): string {
        return `${this.app.vault.configDir}/hotkeys.json`;
    }

    /** Reads hotkeys.json and this browser's overrides. Promises: unreadable files count as empty. */
    async load(): Promise<void> {
        const adapter = this.app.vault.adapter;
        this.customKeys = parseHotkeyMap((await adapter.exists(this.path)) ? await adapter.read(this.path) : null);
        this.browserKeys = parseHotkeyMap(window.localStorage.getItem(BROWSER_STORAGE_KEY));
        this.baked = false;
    }

    private async save(): Promise<void> {
        await this.app.vault.adapter.write(this.path, JSON.stringify(this.customKeys, null, 2));
    }

    private saveBrowser(): void {
        window.localStorage.setItem(BROWSER_STORAGE_KEY, JSON.stringify(this.browserKeys));
    }

    addDefaultHotkeys(id: string, hotkeys: Hotkey[]): void {
        this.defaultKeys[id] = hotkeys;
        this.baked = false;
    }

    removeDefaultHotkeys(id: string): void {
        delete this.defaultKeys[id];
        this.baked = false;
    }

    getDefaultHotkeys(id: string): Hotkey[] | undefined {
        return this.defaultKeys[id] ?? this.app.commands.findCommand(id)?.hotkeys;
    }

    /** The vault's own hotkeys for command `id`; undefined when it keeps the default. */
    getHotkeys(id: string): Hotkey[] | undefined {
        return this.customKeys[id];
    }

    /** Sets the vault's hotkeys for command `id` and saves hotkeys.json. */
    setHotkeys(id: string, hotkeys: Hotkey[]): void {
        this.customKeys[id] = hotkeys;
        this.baked = false;
        void this.save().catch((e: unknown) => console.error(e));
    }

    /** Goes back to the default hotkeys for command `id` in this vault and saves hotkeys.json. */
    removeHotkeys(id: string): void {
        delete this.customKeys[id];
        this.baked = false;
        void this.save().catch((e: unknown) => console.error(e));
    }

    /** This browser's hotkeys for command `id`; undefined when it uses the vault's. */
    getBrowserHotkeys(id: string): Hotkey[] | undefined {
        return this.browserKeys[id];
    }

    /** Sets this browser's hotkeys for command `id` (every vault in this browser). */
    setBrowserHotkeys(id: string, hotkeys: Hotkey[]): void {
        this.browserKeys[id] = hotkeys;
        this.baked = false;
        this.saveBrowser();
    }

    /** Drops this browser's hotkeys for command `id`, so the vault's apply. */
    removeBrowserHotkeys(id: string): void {
        delete this.browserKeys[id];
        this.baked = false;
        this.saveBrowser();
    }

    /** The vault's hotkeys for command `id`: its own, else the default. */
    getVaultHotkeysForCommand(id: string): Hotkey[] {
        return this.customKeys[id] ?? this.getDefaultHotkeys(id) ?? [];
    }

    /**
     * The hotkeys that run command `id` in this browser: this browser's own when it has them, else the vault's without
     * the keys the browser keeps. When the browser keeps all of them, each is replaced by its substitute where nothing
     * else uses that.
     */
    getHotkeysForCommand(id: string): Hotkey[] {
        const own = this.browserKeys[id];
        if (own) return own;
        const keys = this.getVaultHotkeysForCommand(id);
        const usable = keys.filter(k => !isBrowserReserved(k));
        if (usable.length || !keys.length) return usable;
        const used = this.vaultKeyUse();
        return keys.map(browserSubstitute).filter((sub): sub is Hotkey => sub !== null && !isBrowserReserved(sub) && !used.has(hotkeyId(sub)));
    }

    /** Which hotkey ids the vault's hotkeys and this browser's overrides use. */
    private vaultKeyUse(): Set<string> {
        const used = new Set<string>();
        for (const id of Object.keys(this.app.commands.commands)) for (const k of this.browserKeys[id] ?? this.getVaultHotkeysForCommand(id)) used.add(hotkeyId(k));
        return used;
    }

    /** Builds bakedHotkeys and bakedIds from every command's hotkeys in this browser. */
    bake(): void {
        if (this.baked) return;
        this.bakedHotkeys = [];
        this.bakedIds = [];
        for (const id of Object.keys(this.app.commands.commands)) {
            for (const k of this.getHotkeysForCommand(id)) {
                this.bakedHotkeys.push({ modifiers: compileModifiers(k.modifiers), key: normalKey(k.key) });
                this.bakedIds.push(id);
            }
        }
        this.baked = true;
    }

    /** The ids of the commands whose hotkey is `evt`, in registration order. */
    commandsForEvent(evt: KeyboardEvent): string[] {
        this.bake();
        const ids: string[] = [];
        this.bakedHotkeys.forEach((info, i) => {
            const id = this.bakedIds[i];
            if (id !== undefined && isMatch(info, evt) && !ids.includes(id)) ids.push(id);
        });
        return ids;
    }

    /** The first hotkey of command `id` in this browser as text, e.g. "Ctrl + P"; empty without one. */
    printHotkeyForCommand(id: string): string {
        const first = this.getHotkeysForCommand(id)[0];
        return first ? printHotkey(first) : '';
    }
}

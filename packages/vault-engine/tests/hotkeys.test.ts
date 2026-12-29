// @vitest-environment happy-dom
// Hotkey layers and the keys browsers keep: the vault's hotkeys.json over the commands' defaults, this browser's
// overrides over both, and a key no page receives (Ctrl+N, Ctrl+W, Ctrl+Tab…) moved to a free one (Help: Hotkeys).
import { afterEach, describe, expect, it } from 'vitest';

import { browserSubstitute, compileModifiers, isBrowserReserved, leavesPage, parseHotkeyMap, printHotkey } from '../src/hotkeys.ts';
import { createEngine, MemoryAdapter, stopEngine } from '../src/index.ts';

afterEach(stopEngine);

describe('hotkeys', () => {
    it('compiles Ctrl to Mod off macOS and prints keys as people read them', () => {
        expect(compileModifiers(['Shift', 'Ctrl'])).toBe('Mod,Shift');
        expect(compileModifiers(['Mod', 'Ctrl'])).toBe('Mod');
        expect(printHotkey({ modifiers: ['Mod', 'Shift'], key: 'p' })).toBe('Ctrl + Shift + P');
        expect(printHotkey({ modifiers: ['Mod', 'Alt'], key: 'ArrowLeft' })).toBe('Ctrl + Alt + ←');
    });

    it('moves keys the browser keeps to Alt, and tab switching to Alt+PageUp/PageDown', () => {
        expect(isBrowserReserved({ modifiers: ['Mod'], key: 'n' })).toBe(true);
        expect(isBrowserReserved({ modifiers: ['Mod'], key: 'p' })).toBe(false);
        expect(browserSubstitute({ modifiers: ['Mod', 'Shift'], key: 'T' })).toEqual({ modifiers: ['Shift', 'Alt'], key: 'T' });
        expect(browserSubstitute({ modifiers: ['Ctrl'], key: 'Tab' })).toEqual({ modifiers: ['Alt'], key: 'PageDown' });
        expect(browserSubstitute({ modifiers: ['Ctrl', 'Shift'], key: 'Tab' })).toEqual({ modifiers: ['Alt'], key: 'PageUp' });
    });

    it('tells the browser’s shortcuts from typing, and from what it does in the page', () => {
        const press = (key: string, code: string, init: KeyboardEventInit = {}) => leavesPage(new KeyboardEvent('keydown', { key, code, ...init }));
        expect(press('l', 'KeyL', { ctrlKey: true })).toBe(true);
        expect(press('F5', 'F5')).toBe(true);
        expect(press('l', 'KeyL')).toBe(false);
        expect(press('c', 'KeyC', { ctrlKey: true })).toBe(false);
        // On a French keyboard, A is where Q is on a US one.
        expect(press('a', 'KeyQ', { ctrlKey: true })).toBe(false);
        expect(press('ArrowLeft', 'ArrowLeft', { ctrlKey: true })).toBe(false);
        expect(press('@', 'Digit2', { ctrlKey: true, altKey: true, modifierAltGraph: true })).toBe(false);
    });

    it('reads hotkeys.json leniently: entries that are not hotkey lists are dropped', () => {
        expect(parseHotkeyMap('{"a":[{"modifiers":["Mod","Hyper"],"key":"K"}],"b":"x","c":[]}')).toEqual({ a: [{ modifiers: ['Mod'], key: 'K' }], c: [] });
        expect(parseHotkeyMap('{')).toEqual({});
    });

    it('layers: browser overrides over hotkeys.json over defaults; a substitute never takes a key in use', async () => {
        window.localStorage.clear();
        const adapter = new MemoryAdapter('hotkeys');
        adapter.seed({ 'Note.md': '', '.obsidian/hotkeys.json': JSON.stringify({ 'editor:toggle-bold': [{ modifiers: ['Alt'], key: 'N' }] }) });
        const app = await createEngine({ adapter, containerEl: document.body.appendChild(document.createElement('div')) });
        const hm = app.hotkeyManager;
        expect(hm.printHotkeyForCommand('editor:toggle-bold')).toBe('Alt + N');
        // Ctrl+N is kept by the browser and Alt+N is taken, so new note has no key here until this browser gives it one.
        expect(hm.getHotkeysForCommand('file-explorer:new-file')).toEqual([]);
        hm.setBrowserHotkeys('file-explorer:new-file', [{ modifiers: ['Alt', 'Shift'], key: 'N' }]);
        expect(hm.printHotkeyForCommand('file-explorer:new-file')).toBe('Alt + Shift + N');
        expect(JSON.parse(window.localStorage.getItem('vault-engine:browser-hotkeys') ?? '{}')).toHaveProperty('file-explorer:new-file');
        hm.removeHotkeys('editor:toggle-bold');
        await new Promise(r => setTimeout(r, 0));
        expect(JSON.parse(await adapter.read('.obsidian/hotkeys.json'))).toEqual({});
        expect(hm.printHotkeyForCommand('editor:toggle-bold')).toBe('Ctrl + B');
        hm.bake();
        expect(hm.bakedIds.length).toBe(hm.bakedHotkeys.length);
        expect(hm.bakedHotkeys[hm.bakedIds.indexOf('command-palette:open')]).toEqual({ modifiers: 'Mod', key: 'P' });
    });
});

// Keyboard shortcuts pressed for real in Chromium: Obsidian's Help says hotkeys run commands, can be set and removed in
// Settings → Hotkeys, and follow the key pressed on any layout (Help: Hotkeys); the core command ids and default keys
// are the ones plugins run and the Help names (Ctrl+P, Ctrl+O, Ctrl+N, Ctrl+E, Ctrl+B, Ctrl+I, Ctrl+F…).
import { expect, test, type Page } from '@playwright/test';

interface Globals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
    app: {
        workspace: {
            openLinkText(path: string, source: string): Promise<void>;
            activeLeaf: { view: { editor: { setSelection(a: { line: number; ch: number }, b: { line: number; ch: number }): void; focus(): void; getValue(): string } } };
        };
        vault: { getFiles(): { path: string }[]; adapter: { read(path: string): Promise<string>; exists(path: string): Promise<boolean> } };
        hotkeyManager: { printHotkeyForCommand(id: string): string };
    };
    ran: string[];
    seen: KeyboardEvent[];
}

const PLUGIN = `
const { Plugin } = require('obsidian');
module.exports = class Keys extends Plugin {
    onload() {
        window.ran = [];
        const add = (id, modifiers, key) => this.addCommand({ id, name: 'Keys ' + id, hotkeys: [{ modifiers, key }], callback: () => window.ran.push(id) });
        add('say', ['Mod', 'Shift'], 'y');
        add('a', ['Mod'], 'j');
        add('b', ['Mod', 'Shift'], 'j');
        add('ctrl', ['Ctrl'], 'g');
        add('new', ['Mod'], 'n');
        this.app.scope.register(['Ctrl'], 'u', () => { window.ran.push('scope'); return false; });
    }
};
`;

const FILES: Record<string, string> = {
    'Note.md': 'alpha beta\nsecond line\n',
    '.obsidian/community-plugins.json': '["keys"]',
    '.obsidian/plugins/keys/manifest.json': JSON.stringify({ id: 'keys', name: 'Keys', version: '1.0.0', minAppVersion: '1.0.0', author: '', description: '' }),
    '.obsidian/plugins/keys/main.js': PLUGIN,
};

async function start(page: Page, files: Record<string, string> = {}): Promise<void> {
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(
        async f => {
            const w = window as unknown as Globals;
            await w.harness.start(f);
            await w.app.workspace.openLinkText('Note', '');
            w.app.workspace.activeLeaf.view.editor.focus();
            w.seen = [];
            window.addEventListener('keydown', e => w.seen.push(e), true);
        },
        { ...FILES, ...files },
    );
}

const ran = (page: Page) => page.evaluate(() => (window as unknown as Globals).ran);
const text = (page: Page) => page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.editor.getValue());
const select = (page: Page, from: number, to: number) =>
    page.evaluate(([a, b]) => (window as unknown as Globals).app.workspace.activeLeaf.view.editor.setSelection({ line: 0, ch: a }, { line: 0, ch: b }), [from, to] as const);

test('Ctrl+P opens the command palette, with each command’s hotkey; pressing it again inside does not open a second', async ({ page }) => {
    await start(page);
    await page.keyboard.press('Control+p');
    await expect(page.locator('.prompt')).toHaveCount(1);
    await page.keyboard.type('toggle bold');
    await expect(page.locator('.suggestion-item.is-selected .suggestion-hotkey')).toHaveText('Ctrl + B');
    await page.keyboard.press('Control+p');
    await expect(page.locator('.prompt')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('.prompt')).toHaveCount(0);
});

test('the arrow keys keep the selected command in view, and the field says what to type', async ({ page }) => {
    await start(page);
    await page.keyboard.press('Control+p');
    await expect(page.locator('.prompt-input')).toHaveAttribute('placeholder', 'Select a command…');
    await page.keyboard.press('ArrowUp');
    const inView = () =>
        page.evaluate(() => {
            const item = document.querySelector('.suggestion-item.is-selected')?.getBoundingClientRect();
            const list = document.querySelector('.prompt-results')?.getBoundingClientRect();
            return !!item && !!list && item.top >= list.top - 1 && item.bottom <= list.bottom + 1;
        });
    expect(await inView()).toBe(true);
    await page.keyboard.press('ArrowDown');
    expect(await inView()).toBe(true);
});

test('formatting hotkeys wrap and unwrap the selection, and are not typed into the note', async ({ page }) => {
    await start(page);
    await select(page, 0, 5);
    await page.keyboard.press('Control+b');
    expect(await text(page)).toBe('**alpha** beta\nsecond line\n');
    await page.keyboard.press('Control+b');
    expect(await text(page)).toBe('alpha beta\nsecond line\n');
    await select(page, 6, 10);
    await page.keyboard.press('Control+i');
    expect(await text(page)).toBe('alpha *beta*\nsecond line\n');
    await page.keyboard.press('Control+l');
    expect(await text(page)).toBe('- [ ] alpha *beta*\nsecond line\n');
    await page.keyboard.press('Control+l');
    expect(await text(page)).toBe('- [x] alpha *beta*\nsecond line\n');
});

test('Ctrl+S saves instead of opening the browser’s save dialog; Ctrl+E switches to reading view and back', async ({ page }) => {
    await start(page);
    await page.keyboard.type('typed ');
    await page.keyboard.press('Control+s');
    expect(await page.evaluate(() => (window as unknown as Globals).seen.at(-1)?.defaultPrevented)).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as unknown as Globals).app.vault.adapter.read('Note.md'))).toBe('typed alpha beta\nsecond line\n');
    await page.keyboard.press('Control+e');
    await expect(page.locator('.markdown-reading-view')).toBeVisible();
    await page.keyboard.press('Control+e');
    await expect(page.locator('.markdown-reading-view')).toBeHidden();
});

test('a hotkey that can do nothing where the keyboard is does nothing, instead of what the browser does with it', async ({ page }) => {
    await start(page, { 'Note.md': '---\nname: A\n---\nalpha\n\n| a | b |\n| --- | --- |\n| c | d |\n' });
    const note = await text(page);
    const kept = async (key: string) => {
        await page.keyboard.press(key);
        return page.evaluate(() => (window as unknown as Globals).seen.at(-1)?.defaultPrevented);
    };
    const inTurn = {
        'a table cell': () => page.locator('.cm-table-widget td', { hasText: 'c' }).click(),
        'a property': () => page.locator('.metadata-property-value [contenteditable]').first().click(),
        'the palette': () => page.keyboard.press('Control+p'),
        'the settings': async () => {
            await page.keyboard.press('Escape');
            await page.keyboard.press('Control+,');
        },
        'the reading view': async () => {
            await page.keyboard.press('Escape');
            await page.keyboard.press('Control+e');
            await expect(page.locator('.markdown-reading-view')).toBeVisible();
        },
    };
    for (const [place, go] of Object.entries(inTurn)) {
        await go();
        expect([place, await kept('Control+l'), await kept('Control+h')]).toEqual([place, true, true]);
        // What the browser does in the page itself stays.
        expect([place, await kept('Control+f'), await kept('Control+c')]).toEqual([place, ['a table cell', 'a property'].includes(place), false]);
        if (place === 'a table cell') await page.keyboard.press('Escape');
    }
    expect(await text(page)).toBe(note);
});

test('a hotkey needs exactly its modifiers; Ctrl means Ctrl, in hotkeys and in scopes', async ({ page }) => {
    await start(page);
    await page.keyboard.press('Control+Shift+j');
    await page.keyboard.press('Control+j');
    await page.keyboard.press('Control+g');
    await page.keyboard.press('Control+u');
    expect(await ran(page)).toEqual(['b', 'a', 'ctrl', 'scope']);
});

test('hotkeys follow the physical key, whatever character the layout types', async ({ page }) => {
    await start(page);
    await select(page, 0, 5);
    await page.evaluate(() => {
        const target = document.querySelector('.cm-content');
        target?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ß', code: 'KeyB', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(await text(page)).toBe('**alpha** beta\nsecond line\n');
});

test('hotkeys.json replaces a default and removes one with an empty list', async ({ page }) => {
    await start(page, { '.obsidian/hotkeys.json': JSON.stringify({ 'keys:say': [{ modifiers: ['Alt'], key: 'Y' }], 'editor:toggle-bold': [] }) });
    await page.keyboard.press('Control+Shift+y');
    await page.keyboard.press('Alt+y');
    expect(await ran(page)).toEqual(['say']);
    await select(page, 0, 5);
    await page.keyboard.press('Control+b');
    expect(await text(page)).toBe('alpha beta\nsecond line\n');
});

test('a key the browser keeps moves to Alt here: Ctrl+N creates a note with Alt+N; a plugin’s Ctrl+N clash is shown', async ({ page }) => {
    await start(page);
    const keys = await page.evaluate(() => (window as unknown as Globals).app.hotkeyManager.printHotkeyForCommand('file-explorer:new-file'));
    expect(keys).toBe('Alt + N');
    await page.keyboard.press('Alt+n');
    await expect.poll(() => page.evaluate(() => (window as unknown as Globals).app.vault.getFiles().map(f => f.path))).toContain('Untitled.md');
    await page.keyboard.press('Control+,');
    await page.locator('.vertical-tab-nav-item', { hasText: 'Hotkeys' }).click();
    await page.locator('.setting-hotkey-search input').fill('new');
    await expect(page.locator('[data-command-id="keys:new"] .setting-hotkey')).toHaveClass(/has-conflict/);
});

test('Alt+E closes the current tab; it stands in for Ctrl+W, which the browser keeps, so no Alt+W is added', async ({ page }) => {
    await start(page);
    const keys = await page.evaluate(() => (window as unknown as Globals).app.hotkeyManager.printHotkeyForCommand('workspace:close'));
    expect(keys).toBe('Alt + E');
    await expect(page.locator('.workspace-tab-header')).toHaveCount(1);
    await page.keyboard.press('Alt+e');
    await expect(page.locator('.workspace-tab-header', { hasText: 'Note' })).toHaveCount(0);
});

test('Settings → Hotkeys records a hotkey for this vault (hotkeys.json) and one for this browser only (on top)', async ({ page }) => {
    await start(page);
    await page.keyboard.press('Control+,');
    await page.locator('.vertical-tab-nav-item', { hasText: 'Hotkeys' }).click();
    await page.locator('.setting-hotkey-search input').fill('Keys say');
    const row = page.locator('[data-command-id="keys:say"]');
    await row.locator('[aria-label="Add hotkey"]').click();
    await page.keyboard.press('Alt+m');
    await expect(row.locator('.setting-hotkey')).toHaveText(['Ctrl + Shift + Y', 'Alt + M']);
    await expect.poll(() => page.evaluate(() => (window as unknown as Globals).app.vault.adapter.read('.obsidian/hotkeys.json'))).toContain('"key": "M"');

    await page.locator('.setting-item', { hasText: 'Applies to' }).locator('select').selectOption('browser');
    await row.locator('[aria-label="Add hotkey"]').click();
    await page.keyboard.press('Alt+u');
    await expect(row.locator('.setting-hotkey')).toHaveText(['Ctrl + Shift + Y', 'Alt + M', 'Alt + U']);
    expect(await page.evaluate(() => localStorage.getItem('vault-engine:browser-hotkeys'))).toContain('"key":"U"');
    expect(await page.evaluate(() => (window as unknown as Globals).app.vault.adapter.read('.obsidian/hotkeys.json'))).not.toContain('"U"');

    await page.keyboard.press('Escape');
    await expect(page.locator('.modal.mod-settings')).toHaveCount(0);
    await page.keyboard.press('Alt+u');
    await page.keyboard.press('Alt+m');
    expect(await ran(page)).toEqual(['say', 'say']);
});

test('checklist commands: toggle ticks every selected line, cycle goes through text, list item and task', async ({ page }) => {
    await start(page, { 'Note.md': 'a\n- b\n  1. [ ] c\n' });
    const run = (id: string) =>
        page.evaluate(command => (window as unknown as { app: { commands: { executeCommandById(id: string): boolean } } }).app.commands.executeCommandById(command), id);
    const selectLines = (from: number, to: number) =>
        page.evaluate(([a, b]) => (window as unknown as Globals).app.workspace.activeLeaf.view.editor.setSelection({ line: a, ch: 0 }, { line: b, ch: 0 }), [from, to] as const);
    await selectLines(0, 2);
    await run('editor:toggle-checklist-status');
    expect(await text(page)).toBe('- [ ] a\n- [ ] b\n  1. [x] c\n');
    await selectLines(1, 1);
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
        await run('editor:cycle-list-checklist');
        seen.push((await text(page)).split('\n')[1] ?? '');
    }
    expect(seen).toEqual(['b', '- b', '- [ ] b']);
});

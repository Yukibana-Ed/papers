// Tab and Shift+Tab with real keys: where they go, how the editor shows it, and the settings of it (Help: Basic formatting
// syntax, Settings → Editor). What they do to the text is in tests/indenting.test.ts.
import { expect, test } from '@playwright/test';

import { cursorAt, type Globals, lines, open, text } from './note.ts';

test('Tab and Shift+Tab move a list item with what is under it, and one undo takes a move back', async ({ page }) => {
    const content = await open(page, '1. one\n2. two\n   - more\n3. three\n\nend\n');
    await cursorAt(page, 'two', 1);
    const left = async () => (await content.getByText('two').boundingBox())?.x ?? 0;
    const before = await left();
    await page.keyboard.press('Tab');
    expect(await text(page)).toBe('1. one\n\t1. two\n\t   - more\n2. three\n\nend\n');
    await expect.poll(left).toBeGreaterThan(before + 10);
    await page.keyboard.type('X');
    expect(await text(page)).toContain('tXwo');
    await page.keyboard.press('Shift+Tab');
    expect(await text(page)).toBe('1. one\n2. tXwo\n   - more\n3. three\n\nend\n');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Control+z');
    expect(await text(page)).toContain('\n2. tXwo\n');
    await page.keyboard.press('Control+z');
    expect(await text(page)).toContain('\n\t1. tXwo\n');
    await expect(content).toBeFocused();
});

test('a new item goes in and out as it is typed', async ({ page }) => {
    await open(page, '');
    await page.keyboard.type('- a');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.type('b');
    await page.keyboard.press('Enter');
    await page.keyboard.type('c');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.type('d');
    expect(await text(page)).toBe('- a\n\t- b\n\t- c\n- d');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.type('e');
    // Enter in an empty item goes out, a level at a time.
    for (const end of ['\t- ', '- ', '']) {
        await page.keyboard.press('Enter');
        expect(await text(page)).toBe(`- a\n\t- b\n\t- c\n- d\n\t- e\n${end}`);
    }
});

test('Enter indents with what the line has, tabs or spaces', async ({ page }) => {
    await open(page, '```\n    four\n\ttab\n```\n\n1. a\n    - b\n');
    for (const line of ['four', 'tab', '- b']) {
        await cursorAt(page, line, line.length);
        await page.keyboard.press('Enter');
        await page.keyboard.type('x');
    }
    expect(await text(page)).toBe('```\n    four\n    x\n\ttab\n\tx\n```\n\n1. a\n    - b\n    - x\n');
});

test('Tab stays in the editor, but for one after Escape', async ({ page }) => {
    const content = await open(page, 'text\n');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    expect(await text(page)).toBe('\ttext\n');
    await expect(content).toBeFocused();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Tab');
    expect(await text(page)).toBe('\ttext\n');
    await expect(content).not.toBeFocused();
});

test('a plugin that takes Tab has it', async ({ page }) => {
    const main = `
        const { Plugin } = require('obsidian');
        const { keymap } = require('@codemirror/view');
        module.exports = class extends Plugin {
            onload() {
                const run = view => {
                    if (!view.state.doc.lineAt(view.state.selection.main.head).text.startsWith('mine')) return false;
                    view.dispatch(view.state.replaceSelection('!'));
                    return true;
                };
                this.registerEditorExtension(keymap.of([{ key: 'Tab', run }]));
            }
        };`;
    await open(page, 'mine\nother\n', {
        '.obsidian/community-plugins.json': '["tab"]',
        '.obsidian/plugins/tab/manifest.json': JSON.stringify({ id: 'tab', name: 'Tab', version: '1.0.0', minAppVersion: '1.0.0', author: '', description: '' }),
        '.obsidian/plugins/tab/main.js': main,
    });
    await page.keyboard.press('Tab');
    await cursorAt(page, 'other');
    await page.keyboard.press('Tab');
    expect(await text(page)).toBe('!mine\n\tother\n');
});

test('Settings → Editor changes what Tab writes and how wide a tab shows, in open notes too', async ({ page }) => {
    const content = await open(page, 'text\n');
    await page.evaluate(() => (window as unknown as Globals).app.commands.executeCommandById('app:open-settings'));
    await page.locator('.vertical-tab-nav-item', { hasText: /^Editor$/ }).click();
    const width = page.locator('.setting-item', { hasText: 'Indent visual width' }).locator('input');
    await expect(width).toHaveValue('4');
    await width.fill('');
    await width.fill('40');
    await expect(content).toHaveCSS('tab-size', '4');
    await width.fill('8');
    await expect(content).toHaveCSS('tab-size', '8');
    await page.locator('.setting-item', { hasText: 'Indent using tabs' }).locator('.checkbox-container').click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal.mod-settings')).toHaveCount(0);
    await content.click();
    await cursorAt(page, 'text');
    await page.keyboard.press('Tab');
    expect(await text(page)).toBe('    text\n');
    expect(await lines(content)).toContain('    text');
    await expect.poll(() => page.evaluate(() => (window as unknown as Globals).app.vault.adapter.read('.obsidian/app.json'))).toContain('"useTab": false');
});

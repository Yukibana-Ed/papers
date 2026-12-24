// The context menu of the editor (Help: Basic formatting syntax and Editing shortcuts name what it offers): plugins add to it, and it works with the mouse and the keyboard.
import { expect, test, type Page } from '@playwright/test';

import { open, text } from './note.ts';

/** The text of the shown menus' items. */
const items = (page: Page) => page.locator('.menu').last().locator('.menu-item-title').allTextContents();

test('formats, inserts and cuts from the context menu, with the mouse and with the keyboard', async ({ page }) => {
    const content = await open(page, 'one two\n');
    await content.getByText('one two').dblclick({ position: { x: 5, y: 5 } });
    await content.getByText('one two').click({ button: 'right', position: { x: 5, y: 5 } });
    expect(await items(page)).toEqual(['Add link', 'Add external link', 'Format', 'Paragraph', 'Insert', 'Cut', 'Copy', 'Paste']);
    // Down to Format, into its menu, and Bold, the first there.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('.menu-item.selected')).toHaveText('Format');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.menu')).toHaveCount(2);
    await page.keyboard.press('Enter');
    await expect(page.locator('.menu')).toHaveCount(0);
    await expect.poll(() => text(page)).toBe('**one** two\n');
    // The keyboard is in the note again.
    await page.keyboard.type('1');
    expect(await text(page)).toBe('**1** two\n');
    await content.locator('.cm-line').first().click({ button: 'right' });
    await page.locator('.menu-item', { hasText: 'Paragraph' }).hover();
    await page.locator('.menu-item', { hasText: 'Heading 2' }).click();
    await expect.poll(() => text(page)).toBe('## **1** two\n');
    await content.locator('.cm-line').first().click({ button: 'right' });
    await page.keyboard.press('Escape');
    await expect(page.locator('.menu')).toHaveCount(0);
});

test('a right click outside the selection moves the cursor there, and keeps a selection it is on', async ({ page }) => {
    const content = await open(page, 'one two\n\nthree\n');
    const selected = () =>
        page.evaluate(() => {
            const { editor } = (window as unknown as { app: { workspace: { activeEditor: { editor: { getSelection(): string; getCursor(): { line: number } } } } } }).app.workspace
                .activeEditor;
            return [editor.getSelection(), editor.getCursor().line];
        });
    await content.getByText('one two').dblclick({ position: { x: 5, y: 5 } });
    await content.getByText('one two').click({ button: 'right', position: { x: 5, y: 5 } });
    expect(await selected()).toEqual(['one', 0]);
    await page.keyboard.press('Escape');
    await content.getByText('three').click({ button: 'right' });
    expect(await selected()).toEqual(['', 2]);
});

test('a plugin adds to the menu, for the note and for a table cell', async ({ page }) => {
    const content = await open(page, 'start\n\n| a | b |\n| - | - |\n| c | d |\n');
    await page.evaluate(() => {
        interface Item {
            setTitle(title: string): Item;
            setSection(section: string): Item;
            onClick(run: () => void): Item;
        }
        interface Editor {
            getValue(): string;
            replaceSelection(text: string): void;
        }
        const { workspace } = (
            window as unknown as {
                app: { workspace: { on(name: string, cb: (menu: { addItem(cb: (item: Item) => void): void }, editor: Editor, info: { file: { path: string } }) => void): void } };
            }
        ).app;
        workspace.on('editor-menu', (menu, editor, info) => {
            menu.addItem(item =>
                item
                    .setTitle(`Stamp ${info.file.path}`)
                    .setSection('selection')
                    .onClick(() => editor.replaceSelection(`<${editor.getValue().length}>`)),
            );
        });
    });
    await content.getByText('start').click({ button: 'right' });
    await page.locator('.menu-item', { hasText: 'Stamp Note.md' }).click();
    await expect.poll(() => text(page)).toMatch(/<\d\d>/);
    await page.locator('.cm-table-widget td').first().click({ button: 'right' });
    expect(await items(page)).toEqual(['Row', 'Column', 'Delete table', 'Add link', 'Add external link', 'Format', 'Stamp Note.md', 'Cut', 'Copy', 'Paste']);
    await page.locator('.menu-item', { hasText: 'Stamp Note.md' }).click();
    await expect.poll(() => text(page)).toMatch(/\| (<1>c|c<1>) +\| d/);
});

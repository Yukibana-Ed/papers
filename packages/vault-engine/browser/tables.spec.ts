// Tables edited in live preview (Help: Advanced formatting syntax, Tables): cells are typed in where they stand, and the
// context menu adds, deletes, moves, sorts and aligns. The note's text is the one truth throughout.
import { expect, test, type Page } from '@playwright/test';

import { cursor, cursorAt, open, run, text, type Globals } from './note.ts';

const TABLE = '| Name | Count |\n| ---- | ----: |\n| pear | 10    |\n| fig  | 9     |';
const NOTE = `above\n\n${TABLE}\n\nbelow\n`;

interface Cell {
    row: number;
    col: number;
    text: string;
    at: number;
    focused: boolean;
}

/** The cell being edited, or null. */
const cell = (page: Page) =>
    page.evaluate((): Cell | null => {
        const { view } = (window as unknown as Globals).app.workspace.activeLeaf;
        const { tableCell: edited } = (
            view as unknown as {
                editMode: { tableCell: null | { cell: { row: number; col: number }; cm: Globals['app']['workspace']['activeLeaf']['view']['cmView'] & { hasFocus: boolean } } };
            }
        ).editMode;
        return edited && { row: edited.cell.row, col: edited.cell.col, text: edited.cm.state.doc.toString(), at: edited.cm.state.selection.main.head, focused: edited.cm.hasFocus };
    });

/** Presses `keys`, separated by spaces, and gives the cell that is edited then as [row, col, cursor], or null outside the table. */
async function press(page: Page, keys: string): Promise<[number, number, number] | null> {
    for (const key of keys.split(' ')) await page.keyboard.press(key);
    const now = await cell(page);
    return now && [now.row, now.col, now.at];
}

const td = (page: Page, row: number, col: number) => page.locator('.cm-table-widget tr').nth(row).locator('th, td').nth(col);
/** Edits a cell, the cursor at the end of its text. */
async function edit(page: Page, row: number, col: number): Promise<void> {
    await td(page, row, col).click();
    await page.keyboard.press('End');
}

/** The text of the drawn table's rows, bars between cells. */
const rows = (page: Page) =>
    page.evaluate(() => [...document.querySelectorAll<HTMLTableRowElement>('.cm-table-widget tr')].map(tr => [...tr.cells].map(c => c.innerText.trim()).join('|')));
const table = async (page: Page) => (await text(page)).split('\n\n')[1];

/** Chooses `path`, through submenus, in the context menu of a cell. */
async function choose(page: Page, row: number, col: number, ...path: string[]): Promise<void> {
    await td(page, row, col).click({ button: 'right' });
    for (const [i, title] of path.entries()) {
        const item = page.locator('.menu-item', { has: page.getByText(title, { exact: true }) });
        if (i < path.length - 1) await item.hover();
        else await item.click();
    }
    await expect(page.locator('.menu')).toHaveCount(0);
}

test('a click edits a cell in place; what is typed changes that cell of the note and nothing else', async ({ page }) => {
    await open(page, NOTE);
    await edit(page, 1, 0);
    expect(await cell(page)).toEqual({ row: 1, col: 0, text: 'pear', at: 4, focused: true });
    await page.keyboard.type('s and plums');
    expect(await text(page)).toBe(NOTE.replace('| pear |', '| pears and plums |'));
    // The bars go back to where they were as the text gets short enough again.
    for (let i = 0; i < 13; i++) await page.keyboard.press('Backspace');
    expect(await text(page)).toBe(NOTE.replace('| pear |', '| pe   |'));
    await page.locator('.cm-line', { hasText: 'below' }).click();
    await expect.poll(() => cell(page)).toBeNull();
    await expect(td(page, 1, 0)).toHaveText('pe');
    await expect(page.locator('.cm-table-widget .cm-editor')).toHaveCount(0);
});

test('drags to select in a cell, and places the cursor where it is clicked', async ({ page }) => {
    await open(page, NOTE.replace('pear', 'some longer text'));
    const box = await td(page, 1, 0).locator('.table-cell-wrapper').boundingBox();
    if (!box) throw new Error('The cell is not shown');
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + 1, y);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, y, { steps: 5 });
    await page.mouse.move(box.x + box.width - 1, y, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.type('x');
    await expect.poll(() => table(page)).toContain('| x                | 10    |');
});

test('Tab, Enter and the arrow keys go from cell to cell', async ({ page }) => {
    await open(page, NOTE);
    await edit(page, 0, 0);
    expect(await press(page, 'Tab')).toEqual([0, 1, 5]);
    expect(await press(page, 'Tab')).toEqual([1, 0, 4]);
    expect(await press(page, 'Shift+Tab')).toEqual([0, 1, 5]);
    expect(await press(page, 'Enter')).toEqual([1, 1, 2]);
    expect(await press(page, 'ArrowDown')).toEqual([2, 1, 0]);
    expect(await press(page, 'ArrowLeft')).toEqual([2, 0, 3]);
    expect(await press(page, 'ArrowLeft')).toEqual([2, 0, 2]);
    expect(await press(page, 'ArrowRight ArrowRight')).toEqual([2, 1, 0]);
    expect(await press(page, 'ArrowUp ArrowUp')).toEqual([0, 1, 5]);
    // Out at the top, back in at the column under the cursor, and out at the bottom.
    expect(await press(page, 'ArrowUp')).toBeNull();
    expect(await cursor(page)).toBe('above\n'.length);
    expect(await press(page, 'ArrowDown')).toEqual([0, 0, 0]);
    expect(await press(page, 'ArrowDown ArrowDown ArrowDown')).toBeNull();
    expect(await cursor(page)).toBe(NOTE.indexOf('\nbelow'));
    expect(await press(page, 'ArrowUp')).toEqual([2, 0, 3]);
    expect(await text(page)).toBe(NOTE);
});

test('Tab and Enter in the last row add a row; a table at an end of the note lets the cursor out', async ({ page }) => {
    await open(page, TABLE);
    await edit(page, 2, 1);
    expect(await press(page, 'Tab')).toEqual([3, 0, 0]);
    await page.keyboard.type('kiwi');
    expect(await press(page, 'Enter')).toEqual([4, 0, 0]);
    await expect.poll(() => text(page)).toBe(`${TABLE}\n| kiwi |       |\n|      |       |`);
    expect(await press(page, 'ArrowDown')).toBeNull();
    // What is typed right under a table is not a row of it.
    await page.keyboard.type('after');
    expect((await text(page)).endsWith('|      |       |\n\nafter')).toBe(true);
    await edit(page, 0, 0);
    expect(await press(page, 'ArrowUp')).toBeNull();
    await page.keyboard.type('before');
    expect((await text(page)).startsWith('before\n| Name | Count |\n')).toBe(true);
});

test('a bar and a line break in a cell stay in it', async ({ page }) => {
    await open(page, NOTE);
    await edit(page, 1, 0);
    await page.keyboard.type('|x');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('y');
    expect(await table(page)).toContain('| pear\\|x<br>y | 10    |');
    expect((await cell(page))?.text).toBe('pear|x\ny');
    expect(await press(page, 'ArrowUp')).toEqual([1, 0, 1]);
    await page.keyboard.press('Tab');
    await expect(td(page, 1, 0).locator('br')).toHaveCount(1);
});

test('undo and redo are the note’s, wherever the change was made', async ({ page }) => {
    await open(page, NOTE);
    await page.keyboard.type('X');
    await edit(page, 1, 0);
    await page.keyboard.type('s');
    await page.keyboard.press('Tab');
    await page.keyboard.type('0');
    expect(await table(page)).toContain('| pears | 100   |');
    await page.keyboard.press('ControlOrMeta+z');
    expect(await cell(page)).toMatchObject({ row: 1, col: 1, text: '10' });
    await page.keyboard.press('ControlOrMeta+z');
    expect(await cell(page)).toMatchObject({ row: 1, col: 0, text: 'pear', focused: true });
    await page.keyboard.press('ControlOrMeta+z');
    expect(await text(page)).toBe(NOTE);
    // Undo stops at the note as it was opened.
    await page.keyboard.press('ControlOrMeta+z');
    expect(await text(page)).toBe(NOTE);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await page.keyboard.press('ControlOrMeta+y');
    expect(await cell(page)).toMatchObject({ row: 1, col: 0, text: 'pears', focused: true });
});

test('the context menu adds, deletes, moves, sorts and aligns', async ({ page }) => {
    await open(page, NOTE);
    await choose(page, 1, 0, 'Row', 'Add row above');
    expect(await cell(page)).toMatchObject({ row: 1, col: 0, text: '', focused: true });
    await choose(page, 1, 0, 'Row', 'Delete row');
    await expect.poll(() => table(page)).toBe(TABLE);
    await choose(page, 1, 0, 'Row', 'Move row down');
    await expect.poll(() => rows(page)).toEqual(['Name|Count', 'fig|9', 'pear|10']);
    await choose(page, 1, 1, 'Column', 'Sort by column (Z to A)');
    await expect.poll(() => rows(page)).toEqual(['Name|Count', 'pear|10', 'fig|9']);
    await choose(page, 1, 1, 'Column', 'Move column left');
    expect(await table(page)).toBe('| Count | Name |\n| ----: | ---- |\n| 10    | pear |\n| 9     | fig  |');
    await choose(page, 1, 1, 'Column', 'Align center');
    expect(await table(page)).toContain('| ----: | :--: |');
    await expect(td(page, 1, 1)).toHaveCSS('text-align', 'center');
    await choose(page, 1, 1, 'Column', 'Add column after');
    await page.keyboard.type('new');
    await expect.poll(async () => (await rows(page))[1]).toBe('10|pear|new');
    await choose(page, 1, 0, 'Column', 'Delete column');
    expect(await table(page)).toBe('| Name | |\n| :--: | --- |\n| pear | new |\n| fig  | |'.replaceAll('| |', '|     |'));
    await choose(page, 1, 0, 'Delete table');
    await expect.poll(() => text(page)).toBe('above\n\n\nbelow\n');
});

test('inserts an empty table of two columns, ready to type in, from the command and from the menu', async ({ page }) => {
    const empty = '|     |     |\n| --- | --- |\n|     |     |';
    const content = await open(page, 'text\n');
    await run(page, 'editor:insert-table');
    await expect.poll(() => cell(page)).toMatchObject({ row: 0, col: 0, focused: true });
    expect(await text(page)).toBe(`${empty}\n\ntext\n`);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => text(page)).toBe('text\n');
    await content.locator('.cm-line').nth(1).click({ button: 'right' });
    await page.locator('.menu-item', { hasText: 'Insert' }).hover();
    await page.locator('.menu-item', { hasText: 'Table' }).click();
    await expect.poll(() => cell(page)).toMatchObject({ row: 0, col: 0, focused: true });
    await page.keyboard.type('a');
    expect(await text(page)).toContain('| a   |     |');
});

test('a table typed as Markdown stays Markdown until the cursor leaves it', async ({ page }) => {
    const content = await open(page, 'x\n');
    await page.keyboard.press('ArrowDown');
    for (const line of ['', '| a | b |', '| - | - |', '| c | d |']) {
        await page.keyboard.press('Enter');
        await page.keyboard.type(line);
    }
    await expect(page.locator('.cm-table-widget')).toHaveCount(0);
    await expect(content.locator('.cm-line').last()).toHaveText('| c | d |');
    await cursorAt(page, 'x');
    await expect(page.locator('.cm-table-widget td')).toHaveText(['c', 'd']);
    await cursorAt(page, 'c |');
    await expect.poll(() => cell(page)).toMatchObject({ row: 1, col: 0, text: 'c', focused: true });
});

test('text beside a table stays out of it when what keeps them apart is deleted', async ({ page }) => {
    const note = `above\n${TABLE}\n\nbelow\n`;
    await open(page, note);
    await cursorAt(page, 'below');
    await page.keyboard.press('Backspace');
    expect(await text(page)).toBe(note);
    await cursorAt(page, '\nbelow');
    expect(await press(page, 'Backspace')).toEqual([2, 1, 1]);
    expect(await text(page)).toBe(note);
    await cursorAt(page, 'above', 5);
    expect(await press(page, 'Delete')).toBeNull();
    expect(await text(page)).toBe(note);
    // Without text to keep apart, empty lines go as anywhere else.
    await open(page, `${TABLE}\n\n`);
    await cursorAt(page, TABLE, TABLE.length + 2);
    await page.keyboard.press('Backspace');
    expect(await text(page)).toBe(`${TABLE}\n`);
});

test('commands and hotkeys act on the text of the cell, and those for whole lines are off in one', async ({ page }) => {
    await open(page, NOTE);
    await page.evaluate(() => {
        const { app } = window as unknown as { app: { commands: { addCommand(command: unknown): void } } };
        app.commands.addCommand({
            id: 'spec:wrap',
            name: 'Wrap',
            editorCallback: (editor: { getValue(): string; setValue(t: string): void }) => editor.setValue(`<${editor.getValue()}>`),
        });
    });
    await td(page, 1, 0).dblclick();
    await page.keyboard.press('ControlOrMeta+b');
    expect(await table(page)).toContain('| **pear** | 10    |');
    expect(await run(page, 'editor:toggle-bullet-list')).toBe(false);
    expect(await run(page, 'editor:insert-table')).toBe(false);
    expect(await run(page, 'spec:wrap')).toBe(true);
    expect(await table(page)).toContain('| <**pear**> | 10    |');
    expect(await run(page, 'editor:table-row-duplicate')).toBe(true);
    expect((await table(page))?.match(/<\*\*pear\*\*>/g)).toHaveLength(2);
    await cursorAt(page, 'above');
    await expect.poll(() => cell(page)).toBeNull();
    expect(await run(page, 'editor:table-row-duplicate')).toBe(false);
});

test('a change to the note from elsewhere shows in the table while a cell is edited', async ({ page }) => {
    await open(page, NOTE);
    await edit(page, 1, 0);
    await page.evaluate(() => {
        const { app } = window as unknown as {
            app: { workspace: { activeLeaf: { view: { editor: { getValue(): string; replaceRange(t: string, a: unknown, b: unknown): void } } } } };
        };
        const { editor } = app.workspace.activeLeaf.view;
        editor.replaceRange('99', { line: 4, ch: 9 }, { line: 4, ch: 11 });
        editor.replaceRange('apple', { line: 4, ch: 2 }, { line: 4, ch: 6 });
        editor.replaceRange('fresh ', { line: 0, ch: 0 }, { line: 0, ch: 0 });
    });
    await expect(td(page, 1, 1)).toHaveText('99');
    await expect.poll(() => cell(page)).toMatchObject({ row: 1, col: 0, text: 'apple', focused: true });
    await page.keyboard.press('End');
    await page.keyboard.type('s');
    expect(await text(page)).toBe(NOTE.replace('above', 'fresh above').replace('| pear | 10    |', '| apples | 99    |'));
});

test('links in a table open with a click, and a cell shows its Markdown while it is edited', async ({ page }) => {
    await open(page, NOTE.replace('pear', '[[Other\\|shown]] **b**'));
    await expect(td(page, 1, 0)).toHaveText('shown b');
    await td(page, 1, 0).locator('strong').click();
    expect(await cell(page)).toMatchObject({ text: '[[Other|shown]] **b**' });
    await expect(td(page, 1, 0).locator('.cm-line')).toHaveText('shown **b**');
    await page.keyboard.press('Tab');
    await td(page, 1, 0).locator('a').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as Globals).app.workspace.getActiveFile()?.path)).toBe('Other.md');
});

test('Find goes to a match in a cell, and Escape leaves the keyboard there', async ({ page }) => {
    await open(page, NOTE);
    await page.keyboard.press('ControlOrMeta+f');
    await page.keyboard.type('pear');
    await page.keyboard.press('Enter');
    await expect.poll(() => cell(page)).toMatchObject({ row: 1, col: 0, focused: false });
    await page.keyboard.press('Escape');
    await expect.poll(() => cell(page)).toMatchObject({ row: 1, col: 0, focused: true });
    await expect(page.locator('.cm-search')).toHaveCount(0);
    await page.keyboard.type('plum');
    expect(await text(page)).toBe(NOTE.replace('pear', 'plum'));
});

test('source mode shows the table’s Markdown', async ({ page }) => {
    const content = await open(page, NOTE);
    await edit(page, 1, 0);
    await run(page, 'editor:toggle-source');
    await expect(page.locator('.cm-table-widget')).toHaveCount(0);
    await expect(content.locator('.cm-line').nth(4)).toHaveText('| pear | 10    |');
    await page.keyboard.type('s');
    expect(await text(page)).toBe(NOTE.replace('pear', 'pears'));
});

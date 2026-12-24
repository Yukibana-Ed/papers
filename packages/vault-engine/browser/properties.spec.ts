// Properties edited at the top of a note (Help: Properties): rows for names and values, types, and the keyboard. The note's
// YAML is the one truth: a change is in it at once, and leaves the rest of it as written.
import { expect, test, type Page } from '@playwright/test';

import { cursor, cursorAt, type Globals, lines, open, run, text } from './note.ts';

const YAML = 'title: One # the first\nsee: "[[Other]]"\ntags:\n  - a\n  - b\ndone: false\nmade: 2020-01-02\nat: 2020-01-02T10:30:00\nyear: 1977';
const NOTE = `---\n${YAML}\n---\nBody text\n`;
const OTHER = { 'Other.md': '---\ntags: [zeta, beta]\nstatus: open\nauthor: Ann\n---\nx\n' };

const row = (page: Page, key: string) => page.locator(`.metadata-property[data-property-key="${key}"]`);
const value = (page: Page, key: string) => row(page, key).locator('.metadata-property-value');
const keys = (page: Page) => page.locator('.metadata-property').evaluateAll(rows => rows.map(el => el.getAttribute('data-property-key')));

/** What has the keyboard: a property's name and which part of it, `add` for the button, `note` for the text. */
const focused = (page: Page) =>
    page.evaluate(() => {
        const el = document.activeElement;
        const at = el?.closest('.metadata-property');
        if (!at) return el?.matches('.metadata-add-button') ? 'add' : el?.matches('.cm-content') ? 'note' : el?.className;
        return `${at.getAttribute('data-property-key')} ${at === el ? 'row' : el?.closest('.metadata-property-key') ? 'name' : 'value'}`;
    });

/** Presses `keys`, separated by spaces, and gives what has the keyboard then. */
async function press(page: Page, sequence: string): Promise<string | undefined> {
    for (const key of sequence.split(' ')) await page.keyboard.press(key);
    return focused(page);
}

test('shows each property in a field of its type', async ({ page }) => {
    const content = await open(page, `---\n${YAML}\nempty:\nmap: {x: 1}\nlast:\n---\nBody\n`, { '.obsidian/types.json': '{"types":{"last":"checkbox"}}' });
    expect(await page.locator('.metadata-property').evaluateAll(rows => rows.map(el => el.getAttribute('data-property-type')))).toEqual([
        'text',
        'text',
        'tags',
        'checkbox',
        'date',
        'datetime',
        'number',
        'text',
        'unknown',
        'checkbox',
    ]);
    await expect(value(page, 'title').locator('.metadata-input-longtext')).toHaveText('One');
    await expect(value(page, 'see').locator('a.internal-link')).toHaveText('Other');
    await expect(value(page, 'tags').locator('.multi-select-pill')).toHaveText(['a', 'b']);
    await expect(value(page, 'done').locator('input')).not.toBeChecked();
    await expect(value(page, 'made').locator('input')).toHaveValue('2020-01-02');
    await expect(value(page, 'at').locator('input')).toHaveValue('2020-01-02T10:30');
    await expect(value(page, 'year').locator('input')).toHaveValue('1977');
    await expect(value(page, 'map')).toHaveText('{"x":1}');
    await expect(value(page, 'last').locator('input')).toHaveAttribute('data-indeterminate', 'true');
    expect((await lines(content)).join('')).toBe('Body');
});

test('writes what is typed to the YAML at once, and changes nothing else in it', async ({ page }) => {
    await open(page, NOTE);
    await value(page, 'title').locator('.metadata-input-longtext').click();
    await page.keyboard.press('End');
    await page.keyboard.type(': two');
    expect(await text(page)).toBe(NOTE.replace('One', '"One: two"'));
    await value(page, 'done').locator('input').click();
    await value(page, 'made').locator('input').fill('2021-03-04');
    await value(page, 'at').locator('input').fill('2021-03-04T05:06');
    await value(page, 'year').locator('input').fill('19.5');
    expect(await text(page)).toBe(
        NOTE.replace('One', '"One: two"')
            .replace('done: false', 'done: true')
            .replace('made: 2020-01-02', 'made: 2021-03-04')
            .replace('2020-01-02T10:30:00', '2021-03-04T05:06:00')
            .replace('1977', '19.5'),
    );
    await value(page, 'year').locator('input').fill('');
    await value(page, 'title').locator('.metadata-input-longtext').fill('');
    expect(await text(page)).toMatch(/\ntitle: # the first\n[^]*\nyear:\n---\n/);
});

test('a list has a pill for each value: add by typing, take out with Backspace or the cross', async ({ page }) => {
    await open(page, NOTE, OTHER);
    const tags = async () => (await text(page)).match(/tags:.*(\n {2}- .*)*/)?.[0];
    await value(page, 'tags').locator('.multi-select-input').click();
    // Tags of other notes are suggested; what is typed counts until one is chosen.
    await expect(page.locator('.suggestion-item')).toHaveText(['zeta', 'beta']);
    await page.keyboard.type('zet');
    await expect(page.locator('.suggestion-item')).toHaveText(['zeta']);
    await page.keyboard.press('Enter');
    expect(await tags()).toBe('tags:\n  - a\n  - b\n  - zet');
    await page.keyboard.type('ze');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.keyboard.type('#new tag,b,');
    expect(await tags()).toBe('tags:\n  - a\n  - b\n  - zet\n  - zeta\n  - new-tag');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Delete');
    expect(await tags()).toBe('tags:\n  - a\n  - b\n  - zeta');
    await value(page, 'tags').locator('.multi-select-pill-remove-button').first().click();
    expect(await tags()).toBe('tags:\n  - b\n  - zeta');
    // A pill is typed again with a double click.
    await value(page, 'tags').locator('.multi-select-pill').first().dblclick();
    await page.keyboard.type('c');
    await page.keyboard.press('Tab');
    expect(await tags()).toBe('tags:\n  - zeta\n  - bc');
});

test('a link opens with a click, is typed after [[, and is quoted in the YAML', async ({ page }) => {
    await open(page, NOTE, OTHER);
    await value(page, 'title').locator('.metadata-input-longtext').fill('[[Oth');
    await expect(page.locator('.suggestion-item')).toHaveText(['Other']);
    await page.keyboard.press('Enter');
    expect(await text(page)).toContain('title: "[[Other]]" # the first\n');
    await expect(value(page, 'title').locator('.metadata-input-longtext')).toHaveText('[[Other]]');
    await page.keyboard.press('Enter');
    await expect(value(page, 'title').locator('a.internal-link')).toHaveText('Other');
    // Beside the link a click edits it.
    const box = await value(page, 'see').boundingBox();
    if (!box) throw new Error('The property is not shown');
    await page.mouse.click(box.x + box.width - 10, box.y + box.height / 2);
    await expect(value(page, 'see').locator('.metadata-input-longtext')).toHaveText('[[Other]]');
    await page.keyboard.press('Escape');
    await value(page, 'see').locator('a').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as Globals).app.workspace.getActiveFile()?.path)).toBe('Other.md');
});

test('adds properties by name, value and Enter, and names other notes use are suggested', async ({ page }) => {
    await open(page, 'Body\n', OTHER);
    await page.keyboard.press('ControlOrMeta+;');
    await expect(page.locator('.suggestion-item')).toHaveText(['tags', 'aliases', 'cssclasses', 'status', 'author']);
    await page.keyboard.type('sta');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    expect(await text(page)).toBe('---\nstatus:\n---\nBody\n');
    expect(await focused(page)).toBe('status value');
    await page.keyboard.type('closed');
    expect(await press(page, 'Enter')).toBe('add');
    await page.keyboard.press('Enter');
    await page.keyboard.type('my key');
    expect(await press(page, 'Tab')).toBe('my key value');
    await page.keyboard.type('5');
    expect(await text(page)).toBe('---\nstatus: closed\nmy key: "5"\n---\nBody\n');
    // A name the note has goes to that property; none at all adds nothing.
    await run(page, 'markdown:add-metadata-property');
    await page.keyboard.type('Status');
    expect(await press(page, 'Enter')).toBe('status value');
    await run(page, 'markdown:add-metadata-property');
    await page.keyboard.press('Escape');
    expect(await press(page, 'Alt+ArrowDown')).toBe('note');
    expect(await keys(page)).toEqual(['status', 'my key']);
    expect(await text(page)).toBe('---\nstatus: closed\nmy key: "5"\n---\nBody\n');
    await page.keyboard.type('> ');
    expect(await text(page)).toBe('---\nstatus: closed\nmy key: "5"\n---\n> Body\n');
});

test('adds a property to a long note from its end, and leaves none behind in the next note', async ({ page }) => {
    await open(page, `${'line\n\n'.repeat(400)}end`);
    await cursorAt(page, 'end');
    await page.evaluate(() => {
        const { cmView } = (window as unknown as { app: { workspace: { activeLeaf: { view: { cmView: { scrollDOM: HTMLElement } } } } } }).app.workspace.activeLeaf.view;
        cmView.scrollDOM.scrollTop = cmView.scrollDOM.scrollHeight;
    });
    await expect(page.locator('.cm-line', { hasText: 'end' })).toBeInViewport();
    await run(page, 'markdown:add-metadata-property');
    await expect.poll(() => focused(page)).toBe(' name');
    await expect(page.locator('.metadata-container')).toBeInViewport();
    await page.evaluate(async () => {
        const { app } = window as unknown as Globals;
        await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath('Other.md'));
    });
    await expect(page.locator('.cm-line', { hasText: 'The other note.' })).toBeVisible();
    await expect(page.locator('.metadata-container')).toHaveCount(0);
});

test('three dashes at the start of a note add a property', async ({ page }) => {
    await open(page, '');
    await page.keyboard.type('---');
    expect(await text(page)).toBe('');
    await page.keyboard.type('aliases');
    await page.keyboard.press('Enter');
    await page.keyboard.type('A, B');
    expect(await press(page, 'Enter Enter')).toBe('add');
    expect(await press(page, 'ArrowDown')).toBe('note');
    await page.keyboard.type('Text');
    expect(await text(page)).toBe('---\naliases:\n  - A\n  - B\n---\nText');
});

test('goes from property to property, and between them and the text, with the keyboard', async ({ page }) => {
    await open(page, NOTE);
    expect(await press(page, 'ArrowUp')).toBe('year row');
    expect(await press(page, 'ArrowUp ArrowUp')).toBe('made row');
    expect(await press(page, 'Shift+Tab')).toBe('done row');
    expect(await press(page, 'Tab')).toBe('made row');
    expect(await press(page, 'ArrowLeft')).toBe('made name');
    expect(await press(page, 'ArrowUp ArrowUp')).toBe('tags name');
    expect(await press(page, 'Escape')).toBe('tags row');
    expect(await press(page, 'ArrowUp ArrowRight')).toBe('see value');
    expect(await press(page, 'ArrowUp')).toBe('title value');
    expect(await press(page, 'Alt+ArrowDown')).toBe('note');
    expect(await cursor(page)).toBe(NOTE.indexOf('Body'));
    expect(await press(page, 'ArrowUp ArrowDown')).toBe('add');
    expect(await press(page, 'ArrowDown')).toBe('note');
    expect(await text(page)).toBe(NOTE);
});

test('selects properties with Shift, deletes them, and undoes that', async ({ page }) => {
    await open(page, NOTE);
    expect(await press(page, 'ArrowUp ArrowUp Shift+ArrowUp Shift+ArrowUp')).toBe('done row');
    await expect(page.locator('.metadata-property.is-selected')).toHaveCount(3);
    expect(await press(page, 'ControlOrMeta+Backspace')).toBe('year row');
    expect(await keys(page)).toEqual(['title', 'see', 'tags', 'year']);
    expect(await text(page)).toBe(NOTE.replace(/done[^]*(?=year)/, ''));
    expect(await press(page, 'ControlOrMeta+z')).toBe('year row');
    expect(await text(page)).toBe(NOTE);
    expect(await press(page, 'ControlOrMeta+Shift+z')).toBe('year row');
    expect(await press(page, 'ControlOrMeta+a ControlOrMeta+Backspace')).toBe('note');
    expect(await text(page)).toBe('Body text\n');
    await expect(page.locator('.metadata-container')).toBeHidden();
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.press('ControlOrMeta+z');
    expect(await text(page)).toBe(NOTE);
    await expect(page.locator('.metadata-property')).toHaveCount(7);
});

test('undo brings back what was typed over, in the field, in one history with the note’s text', async ({ page }) => {
    await open(page, NOTE);
    await page.keyboard.type('X');
    await value(page, 'title').locator('.metadata-input-longtext').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' more');
    expect(await press(page, 'ControlOrMeta+z')).toBe('title value');
    await expect(value(page, 'title').locator('.metadata-input-longtext')).toHaveText('One');
    expect(await text(page)).toBe(NOTE.replace('Body', 'XBody'));
    await page.keyboard.press('ControlOrMeta+z');
    expect(await text(page)).toBe(NOTE);
    await page.keyboard.press('ControlOrMeta+z');
    expect(await text(page)).toBe(NOTE);
});

test('changes a property’s type for the vault, and its value where nothing is lost', async ({ page }) => {
    await open(page, '---\ncount: "5"\nname: x\n---\nBody\n', { 'Other.md': '---\nCount: many\n---\nx\n' });
    const setType = async (key: string, type: string) => {
        await row(page, key).locator('.metadata-property-icon').click();
        await page.locator('.menu-item', { hasText: 'Property type' }).hover();
        await page.locator('.menu-item', { has: page.getByText(type, { exact: true }) }).click();
    };
    await setType('count', 'Number');
    await expect(row(page, 'count')).toHaveAttribute('data-property-type', 'number');
    expect(await text(page)).toContain('count: 5\n');
    const types = () => page.evaluate(async () => JSON.parse(await (window as unknown as Globals).app.vault.adapter.read('.obsidian/types.json')) as unknown);
    await expect.poll(types).toEqual({ types: { count: 'number' } });
    await setType('name', 'List');
    expect(await text(page)).toContain('name:\n  - x\n');
    // A value of another type keeps its field, with a warning.
    await setType('name', 'Date');
    await expect(row(page, 'name')).toHaveAttribute('data-property-type', 'multitext');
    await expect(row(page, 'name').locator('.metadata-property-warning')).toHaveAttribute('aria-label', 'Type mismatch · expects Date');
    // The type counts in every note.
    await page.evaluate(async () => {
        const { app } = window as unknown as Globals;
        await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath('Other.md'));
    });
    await expect(row(page, 'Count').locator('.metadata-property-warning')).toHaveAttribute('aria-label', 'Type mismatch · expects Number');
});

test('renames a property, and keeps its name when another has the new one', async ({ page }) => {
    await open(page, NOTE);
    await row(page, 'title').locator('.metadata-property-key-input').fill('heading');
    expect(await press(page, 'Enter')).toBe('heading value');
    expect(await text(page)).toBe(NOTE.replace('title:', 'heading:'));
    await row(page, 'heading').locator('.metadata-property-key-input').fill('YEAR');
    expect(await press(page, 'Enter')).toBe('year value');
    await expect(row(page, 'heading').locator('.metadata-property-key-input')).toHaveValue('heading');
    expect(await text(page)).toBe(NOTE.replace('title:', 'heading:'));
});

test('the text stays out of the properties: selecting all, deleting back and typing leave them alone', async ({ page }) => {
    await open(page, NOTE);
    await page.keyboard.press('Backspace');
    expect(await text(page)).toBe(NOTE);
    await page.keyboard.press('ControlOrMeta+Home');
    await page.keyboard.type('X');
    expect(await text(page)).toBe(NOTE.replace('Body', 'XBody'));
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('New');
    expect(await text(page)).toBe(NOTE.replace('Body text\n', 'New'));
    // A line does not move into them.
    await page.keyboard.press('Alt+ArrowUp');
    expect(await text(page)).toBe(NOTE.replace('Body text\n', 'New'));
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Delete');
    await page.keyboard.type('Again');
    expect(await text(page)).toBe(NOTE.replace('Body text\n', 'Again'));
});

test('formatting commands do not act on the text while a property has the keyboard', async ({ page }) => {
    await open(page, NOTE);
    await page.keyboard.press('Shift+End');
    await value(page, 'title').locator('.metadata-input-longtext').click();
    await page.keyboard.press('ControlOrMeta+b');
    expect(await text(page)).toBe(NOTE);
    await page.keyboard.press('Alt+ArrowDown');
    await page.keyboard.press('Shift+End');
    await page.keyboard.press('ControlOrMeta+b');
    expect(await text(page)).toBe(NOTE.replace('Body text', '**Body text**'));
});

test('YAML that is not a list of properties, or that is being typed, shows as text', async ({ page }) => {
    const content = await open(page, '---\na: [\n---\nBody\n');
    await expect(page.locator('.metadata-container')).toHaveCount(0);
    expect((await lines(content)).slice(0, 3)).toEqual(['---', 'a: [', '---']);
    await cursorAt(page, '[', 1);
    await page.keyboard.type('1');
    await expect(page.locator('.metadata-container')).toHaveCount(0);
    await page.keyboard.type(']');
    expect((await lines(content))[1]).toBe('a: [1]');
    await cursorAt(page, 'Body', 1);
    await expect(value(page, 'a').locator('.multi-select-pill')).toHaveText('1');
    await run(page, 'editor:toggle-source');
    await expect.poll(async () => (await lines(content))[1]).toBe('a: [1]');
    // Source mode adds a line to type in.
    await run(page, 'markdown:add-metadata-property');
    await page.keyboard.type('b: 2');
    expect(await text(page)).toBe('---\na: [1]\nb: 2\n---\nBody\n');
});

test('the reading view shows and edits the same properties', async ({ page }) => {
    await open(page, NOTE);
    await run(page, 'markdown:toggle-preview');
    const reading = page.locator('.markdown-reading-view');
    await expect(reading.locator('.metadata-property')).toHaveCount(7);
    await reading.locator('[data-property-key="done"] .metadata-input-checkbox').click();
    await reading.locator('[data-property-key="year"] .metadata-input').fill('1978');
    expect(await text(page)).toBe(NOTE.replace('false', 'true').replace('1977', '1978'));
    await page.keyboard.press('ControlOrMeta+z');
    expect(await text(page)).toBe(NOTE.replace('false', 'true'));
    await run(page, 'markdown:add-metadata-property');
    await page.keyboard.type('new');
    await page.keyboard.press('Enter');
    expect(await text(page)).toContain('\nnew:\n---\n');
    await run(page, 'markdown:toggle-preview');
    await expect(page.locator('.markdown-source-view .metadata-property')).toHaveCount(8);
    await expect(reading.locator('.metadata-property')).toHaveCount(0);
});

test('a plugin finds the properties, merges a template’s, and hears of a type it sets', async ({ page }) => {
    await open(page, NOTE);
    const found = await page.evaluate(async () => {
        interface Row {
            containerEl: HTMLElement;
            entry: { key: string; type: string; value: unknown };
            renderProperty(entry: unknown, force?: boolean): void;
        }
        interface Properties {
            propertyListEl: HTMLElement;
            owner: { file: { path: string } };
            properties: Row['entry'][];
            rendered: Row[];
            insertProperties(values: Record<string, unknown>): void;
            focusValue(key: string, at: string): void;
        }
        const { app } = window as unknown as {
            app: {
                workspace: { activeLeaf: { view: { metadataEditor: Properties } } };
                metadataTypeManager: { setType(name: string, type: string): Promise<void> };
                vault: Globals['app']['vault'];
            };
        };
        const { metadataEditor: editor } = app.workspace.activeLeaf.view;
        editor.insertProperties({ tags: ['b', 'c'], title: 'Template', fresh: 1, done: null });
        await app.metadataTypeManager.setType('fresh', 'text');
        const types = await app.vault.adapter.read('.obsidian/types.json');
        for (const r of editor.rendered) r.renderProperty(r.entry, true);
        editor.focusValue('title', 'both');
        const last = editor.rendered.at(-1);
        return {
            file: editor.owner.file.path,
            properties: Object.fromEntries(editor.properties.map(p => [p.key, p.value])),
            type: last?.entry.type,
            types,
            inList: last?.containerEl.parentElement === editor.propertyListEl,
        };
    });
    expect(found.file).toBe('Note.md');
    expect(found.properties).toMatchObject({ title: 'One', tags: ['a', 'b', 'c'], fresh: 1, done: false });
    expect(found.types).toContain('"fresh": "text"');
    expect(found.inList).toBe(true);
    await page.keyboard.type('Two');
    expect(await text(page)).toBe(NOTE.replace('One', 'Two').replace('  - b\n', '  - b\n  - c\n').replace('1977\n', '1977\nfresh: 1\n'));
});

test('undoing keeps the keyboard at the property, or next to one that is gone', async ({ page }) => {
    await open(page, NOTE);
    await value(page, 'year').locator('input').click();
    expect(await press(page, 'Escape ArrowLeft Control+a')).toBe('year name');
    await page.keyboard.type('built');
    expect(await press(page, 'Enter Escape')).toBe('built row');
    expect(await press(page, 'Control+z')).toBe('year row');
    expect(await row(page, 'year').locator('input').first().inputValue()).toBe('year');
    expect(await press(page, 'Control+;')).toBe(' name');
    await page.keyboard.type('fresh');
    expect(await press(page, 'Enter Escape')).toBe('fresh row');
    expect(await press(page, 'Control+z')).toBe('year row');
    expect(await text(page)).toBe(NOTE);
    expect(await press(page, 'Tab')).toBe('add');
    expect(await press(page, 'Shift+Tab')).toBe('year row');
    expect(await press(page, 'Tab Tab')).toBe('note');
});

test('undoing the only property gives the keyboard to the text', async ({ page }) => {
    await open(page, 'Body\n');
    await page.keyboard.press('Control+;');
    await page.keyboard.type('fresh');
    expect(await press(page, 'Enter Escape Tab')).toBe('add');
    expect(await press(page, 'Control+z')).toBe('note');
    expect(await text(page)).toBe('Body\n');
});

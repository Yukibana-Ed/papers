// Live preview against Obsidian's public Help (obsidianmd/obsidian-help, "Views and editing mode", "Tabs", "Properties"):
// formatted text shows without its Markdown, the Markdown shows where the cursor is, and source mode shows all of it.
import { expect, test, type Locator, type Page } from '@playwright/test';

import { generatedNotes } from '../compat/generate.ts';

interface Cm {
    state: { doc: { toString(): string; length: number; lineAt(pos: number): { text: string } }; selection: { main: { head: number } } };
    dispatch(spec: unknown): void;
    focus(): void;
    coordsAtPos(pos: number): { left: number; right: number; top: number; bottom: number } | null;
}

interface Globals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
    app: {
        vault: { getAbstractFileByPath(path: string): unknown; adapter: { write(path: string, text: string): Promise<void> }; modify(file: unknown, text: string): Promise<void> };
        workspace: {
            getLeaf(kind?: unknown): { openFile(file: unknown, state?: unknown): Promise<void> };
            getActiveFile(): { path: string } | null;
            iterateRootLeaves(cb: (leaf: { view: { file?: { path: string } } }) => void): void;
            activeLeaf: { view: { cmView: Cm; getState(): { source?: boolean; mode?: string } } };
        };
        commands: { executeCommandById(id: string): boolean };
    };
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP4z8CABzGMSjNgCRYAt8pjnQuW2v8AAAAASUVORK5CYII=';

/** Opens `text` as Note.md in the editor, focused, the cursor at the start of the text after the front matter. */
async function open(page: Page, text: string, files: Record<string, string> = {}): Promise<Locator> {
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(
        async all => {
            const w = window as unknown as Globals;
            await w.harness.start(all);
            await w.app.workspace.getLeaf(false).openFile(w.app.vault.getAbstractFileByPath('Note.md'), { state: { mode: 'source' }, active: true });
            w.app.workspace.activeLeaf.view.cmView.focus();
        },
        { 'Note.md': text, 'Other.md': '# Other\n\nThe other note.\n', ...files },
    );
    const content = page.locator('.mod-root .cm-content');
    await expect(content).toBeFocused();
    return content;
}

const text = (page: Page) => page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.cmView.state.doc.toString());
const cursor = (page: Page) => page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.cmView.state.selection.main.head);

/** Puts the cursor before the first `find` in the note, `plus` characters on. */
async function cursorAt(page: Page, find: string, plus = 0): Promise<void> {
    const pos = (await text(page)).indexOf(find) + plus;
    await page.evaluate(anchor => (window as unknown as Globals).app.workspace.activeLeaf.view.cmView.dispatch({ selection: { anchor } }), pos);
}

/** The lines the editor shows, as text. */
const lines = (content: Locator) => content.locator('.cm-line').allTextContents();

test('hides the Markdown of formatted text, and shows it where the cursor is', async ({ page }) => {
    const content = await open(page, 'start\n\n# Title\n\n**bold** *em* ~~gone~~ ==lit== `code` \\*star\\* <https://a.example>\n');
    await expect.poll(() => lines(content)).toEqual(['start', '', 'Title', '', 'bold em gone lit code *star* https://a.example', '']);
    for (const [cls, shown] of Object.entries({
        'cm-strong': 'bold',
        'cm-em': 'em',
        'cm-strikethrough': 'gone',
        'cm-highlight': 'lit',
        'cm-inline-code': 'code',
        'cm-header-1': 'Title',
    }))
        await expect(content.locator(`.${cls}`)).toHaveText(shown);
    await cursorAt(page, 'bold', 2);
    await expect.poll(async () => (await lines(content))[4]).toBe('**bold** em gone lit code *star* https://a.example');
    await cursorAt(page, 'Title');
    await expect.poll(async () => (await lines(content)).slice(2, 5)).toEqual(['# Title', '', 'bold em gone lit code *star* https://a.example']);
    // Without the focus there is no cursor to edit at.
    await content.evaluate((el: HTMLElement) => el.blur());
    await expect.poll(async () => (await lines(content))[2]).toBe('Title');
});

test('the cursor steps into hidden Markdown one character at a time', async ({ page }) => {
    await open(page, 'a **b** c\n');
    const steps: number[] = [];
    for (let i = 0; i < 9; i++) {
        await page.keyboard.press('ArrowRight');
        steps.push(await cursor(page));
    }
    expect(steps).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('shows links by their text; a click opens one, Mod+click in a new tab, and where its Markdown shows a click edits it', async ({ page }) => {
    const content = await open(page, 'start\n\n[[Other]] [[Other|shown]] [md](Other.md) [[Missing]]\n');
    await expect.poll(async () => (await lines(content))[2]).toBe('Other shown md Missing');
    await expect(content.locator('.is-unresolved')).toHaveText('Missing');
    await cursorAt(page, 'shown', 1);
    await expect.poll(async () => (await lines(content))[2]).toBe('Other [[Other|shown]] md Missing');
    await content.getByText('shown', { exact: true }).click();
    expect(await page.evaluate(() => (window as unknown as Globals).app.workspace.getActiveFile()?.path)).toBe('Note.md');
    await cursorAt(page, 'start');
    await content.getByText('md', { exact: true }).click({ modifiers: ['ControlOrMeta'] });
    const files = () =>
        page.evaluate(() => {
            const found: (string | undefined)[] = [];
            (window as unknown as Globals).app.workspace.iterateRootLeaves(leaf => found.push(leaf.view.file?.path));
            return found;
        });
    await expect.poll(files).toEqual(['Note.md', 'Other.md']);
    await page.locator('.mod-root .workspace-tab-header', { hasText: 'Note' }).click();
    await page.locator('.mod-root .cm-content:visible').getByText('shown', { exact: true }).click();
    await expect.poll(files).toEqual(['Other.md', 'Other.md']);
});

test('a click after the end of a line that ends in a link places the cursor', async ({ page }) => {
    const content = await open(page, 'start\n\n[[Other]]\n');
    const line = content.locator('.cm-line').nth(2);
    const box = await line.boundingBox();
    if (!box) throw new Error('The line is not shown');
    await page.mouse.click(box.x + box.width - 5, box.y + box.height / 2);
    expect(await page.evaluate(() => (window as unknown as Globals).app.workspace.getActiveFile()?.path)).toBe('Note.md');
    await expect(line).toHaveText('[[Other]]');
});

test('ticks a task with its checkbox, and shows its brackets at the cursor', async ({ page }) => {
    const content = await open(page, 'start\n\n- [ ] open\n- [x] done\n- [/] half\n');
    const boxes = content.locator('.task-list-item-checkbox');
    await expect(boxes).toHaveCount(3);
    await expect(boxes.nth(0)).not.toBeChecked();
    await expect(boxes.nth(1)).toBeChecked();
    await boxes.nth(0).click();
    await expect.poll(() => text(page)).toContain('- [x] open');
    await boxes.nth(1).click();
    await expect.poll(() => text(page)).toContain('- [ ] done');
    await expect(content.locator('.HyperMD-task-line[data-task="/"]')).toHaveText('half');
    await cursorAt(page, '[/]', 1);
    await expect(content.locator('.HyperMD-task-line[data-task="/"]')).toHaveText('- [/] half');
});

test('draws tables, callouts, maths, embeds, images, HTML and rules in place, and their Markdown at the cursor', async ({ page }) => {
    const table = '| a | b |\n|---|---|\n| one | two |';
    const note = `start\n\n${table}\n\n> [!tip] Look\n> at **this**\n\n$$\nx^2\n$$\n\n![[Other]]\n\n![alt|7](data:image/png;base64,${PNG})\n\n<div>in <b>html</b></div>\n\n---\n\nend $y$\n`;
    const content = await open(page, note);
    await expect(content.locator('.cm-table-widget td')).toHaveText(['one', 'two']);
    await expect(content.locator('.cm-callout .callout[data-callout="tip"] strong')).toHaveText('this');
    await expect(content.locator('.math-block .katex')).toHaveCount(1);
    await expect(content.locator('.math-inline .katex')).toHaveCount(1);
    await expect(content.locator('.internal-embed.markdown-embed')).toContainText('The other note.');
    await expect.poll(() => content.locator('.cm-embed img').evaluate((img: HTMLImageElement) => [img.naturalWidth, img.width])).toEqual([10, 7]);
    await expect(content.locator('.cm-html-embed b')).toHaveText('html');
    await expect(content.locator('hr')).toHaveCount(1);
    expect((await lines(content)).join('\n')).not.toMatch(/[|$!<]|---/);
    // A click in a cell puts the cursor at the end of that cell's text.
    await content.locator('.cm-table-widget td').nth(0).click();
    expect(await cursor(page)).toBe(note.indexOf('one') + 3);
    await expect(content.locator('.cm-table-widget')).toHaveCount(0);
    await expect.poll(async () => (await lines(content)).slice(2, 5)).toEqual(table.split('\n'));
    // The picture of maths stays while its TeX is edited.
    await content.locator('.cm-math-block').click();
    await expect.poll(() => lines(content)).toContain('x^2');
    await expect(content.locator('.math-block .katex')).toHaveCount(1);
    await page.keyboard.press('End');
    await page.keyboard.type(' + z');
    await expect(content.locator('.math-block .katex')).toContainText('z');
});

test('the arrow keys go into a drawn block, line by line, and out of it', async ({ page }) => {
    await open(page, 'above\n| a | b |\n|---|---|\n| 1 | 2 |\n\nbelow\n');
    const seen: string[] = [];
    const press = async (key: string) => {
        await page.keyboard.press(key);
        return page.evaluate(() => {
            const { state } = (window as unknown as Globals).app.workspace.activeLeaf.view.cmView;
            return state.doc.lineAt(state.selection.main.head).text;
        });
    };
    for (let i = 0; i < 5; i++) seen.push(await press('ArrowDown'));
    expect(seen).toEqual(['| a | b |', '|---|---|', '| 1 | 2 |', '', 'below']);
    seen.length = 0;
    for (let i = 0; i < 5; i++) seen.push(await press('ArrowUp'));
    expect(seen).toEqual(['', '| 1 | 2 |', '|---|---|', '| a | b |', 'above']);
});

test('lists the properties at the top of the note; a checkbox property ticks', async ({ page }) => {
    const content = await open(page, '---\ntitle: One\ntags: [a, b]\ndone: false\nsee: "[[Other]]"\n---\nText\n');
    const rows = content.locator('.metadata-container .metadata-property');
    await expect(rows).toHaveCount(4);
    await expect(content.locator('[data-property-key="tags"] .multi-select-pill')).toHaveText(['a', 'b']);
    await expect(content.locator('[data-property-key="see"] a.internal-link')).toHaveText('Other');
    await content.locator('[data-property-key="done"] input').click();
    await expect.poll(() => text(page)).toContain('\ndone: true\n');
    await expect(content.locator('[data-property-key="done"] input')).toBeChecked();
    // A click on a property goes to the text it is read from.
    await content.locator('[data-property-key="title"] .metadata-property-key').click();
    await expect.poll(async () => (await lines(content)).slice(0, 2)).toEqual(['---', 'title: One']);
});

test('source mode shows the Markdown as written, and is kept in the view state', async ({ page }) => {
    const note = '---\na: 1\n---\n# T\n\n**b** [[Other|x]]\n\n| a |\n|---|\n| 1 |\n\n- [ ] t\n';
    const content = await open(page, note);
    await expect(content.locator('.cm-table-widget')).toHaveCount(1);
    const run = (id: string) => page.evaluate(i => (window as unknown as Globals).app.commands.executeCommandById(i), id);
    const state = () => page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.getState());
    expect(await state()).toMatchObject({ mode: 'source', source: false });
    expect(await run('editor:toggle-source')).toBe(true);
    await expect.poll(async () => (await lines(content)).join('\n')).toBe(note);
    await expect(page.locator('.mod-root .markdown-source-view')).not.toHaveClass(/is-live-preview/);
    expect(await state()).toMatchObject({ mode: 'source', source: true });
    await run('editor:toggle-source');
    await expect(content.locator('.cm-table-widget')).toHaveCount(1);
});

test('the status bar shows how the note is shown, and changes it from a menu that stays in the window', async ({ page }) => {
    const content = await open(page, 'start\n\n**bold**\n');
    const item = page.locator('.status-bar .mod-clickable');
    await expect(item).toHaveAttribute('aria-label', 'Live Preview');
    const choose = async (name: string) => {
        await item.click();
        const menu = page.locator('.menu');
        await expect(menu.locator('.mod-checked')).toHaveText((await item.getAttribute('aria-label')) ?? '');
        await expect(menu).toBeInViewport({ ratio: 1 });
        await menu.getByText(name, { exact: true }).click();
        await expect(item).toHaveAttribute('aria-label', name);
    };
    await choose('Source mode');
    await expect.poll(async () => (await lines(content))[2]).toBe('**bold**');
    await choose('Reading view');
    await expect(page.locator('.mod-root .markdown-reading-view strong')).toHaveText('bold');
    await choose('Live Preview');
    await expect.poll(async () => (await lines(content))[2]).toBe('bold');
});

test('the Editor settings choose the view and mode of new tabs, and how properties show', async ({ page }) => {
    const content = await open(page, '---\na: 1\n---\ntext\n');
    await expect(content.locator('.metadata-container')).toHaveCount(1);
    await page.keyboard.press('ControlOrMeta+,');
    await page.locator('.vertical-tab-nav-item', { hasText: 'Editor' }).click();
    const setting = (name: string) => page.locator('.setting-item', { hasText: name }).locator('select');
    await setting('Properties in document').selectOption('Hidden');
    await setting('Default view for new tabs').selectOption('Reading view');
    await page.keyboard.press('Escape');
    await expect.poll(() => lines(content)).toEqual(['text', '']);
    await expect(content.locator('.metadata-container')).toHaveCount(0);
    await page.evaluate(() => {
        const { app } = window as unknown as Globals;
        return app.workspace.getLeaf('tab').openFile(app.vault.getAbstractFileByPath('Other.md'));
    });
    await expect(page.locator('.mod-root .markdown-reading-view:visible h1')).toHaveText('Other');
    await expect(page.locator('.status-bar .mod-clickable')).toHaveAttribute('aria-label', 'Reading view');
});

test('does not move the text under a press of the mouse until it ends', async ({ page }) => {
    const content = await open(page, 'start\n\nsome **bold** text here\n');
    const at = await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.cmView.coordsAtPos(16));
    if (!at) throw new Error('The text is not shown');
    await page.mouse.move(at.left + 2, (at.top + at.bottom) / 2);
    await page.mouse.down();
    await expect.poll(() => cursor(page)).toBeGreaterThan(13);
    expect((await lines(content))[2]).toBe('some bold text here');
    await page.mouse.up();
    await expect.poll(async () => (await lines(content))[2]).toBe('some **bold** text here');
});

test('an embed follows its note, and a link to a note made later is no longer unresolved', async ({ page }) => {
    const content = await open(page, 'start\n\n![[Other]]\n\n[[Later]]\n');
    await expect(content.locator('.markdown-embed')).toContainText('The other note.');
    await expect(content.locator('.is-unresolved')).toHaveCount(1);
    await page.evaluate(async () => {
        const { vault } = (window as unknown as Globals).app;
        await vault.modify(vault.getAbstractFileByPath('Other.md'), 'Changed.\n');
        await (vault as unknown as { create(path: string, text: string): Promise<unknown> }).create('Later.md', '');
    });
    await expect(content.locator('.markdown-embed')).toContainText('Changed.');
    await expect(content.locator('.is-unresolved')).toHaveCount(0);
});

test('Enter goes on with a list, a task and a quote', async ({ page }) => {
    await open(page, '- [x] one\n');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('two');
    expect(await text(page)).toBe('- [x] one\n- [ ] two\n');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    expect(await text(page)).toBe('- [x] one\n- [ ] two\n\n');
});

test('moving through and typing in generated notes changes nothing but what is typed', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await open(page, 'x\n');
    const problems = await page.evaluate(async notes => {
        const { cmView } = (window as unknown as Globals).app.workspace.activeLeaf.view;
        const found: string[] = [];
        for (const [name, note] of Object.entries(notes)) {
            cmView.dispatch({ changes: { from: 0, to: cmView.state.doc.length, insert: note }, selection: { anchor: 0 } });
            for (let i = 0; i <= note.length; i += 7) {
                cmView.dispatch({ selection: { anchor: Math.min(i, note.length) } });
                if (i % 35 === 0) await new Promise(r => requestAnimationFrame(r));
            }
            if (cmView.state.doc.toString() !== note) found.push(name);
        }
        return found;
    }, generatedNotes(25));
    expect(problems).toEqual([]);
    expect(errors).toEqual([]);
});

test('a plugin draws its code blocks in the editor, finds tokens by their names, and leaves with what it drew', async ({ page }) => {
    const main = `
        const { Plugin } = require('obsidian');
        const { syntaxTree, tokenClassNodeProp } = require('@codemirror/language');
        const { Decoration, ViewPlugin } = require('@codemirror/view');
        const strong = view => {
            const found = [];
            syntaxTree(view.state).iterate({ enter: n => {
                if ((n.type.prop(tokenClassNodeProp) ?? '').split(' ').includes('strong') && !n.name.includes('formatting')) found.push(Decoration.mark({ class: 'shout-strong' }).range(n.from, n.to));
            } });
            return Decoration.set(found);
        };
        module.exports = class extends Plugin {
            onload() {
                this.registerMarkdownCodeBlockProcessor('shout', (source, el) => el.createEl('p', { cls: 'shouted', text: source.toUpperCase() }));
                this.registerEditorExtension(ViewPlugin.fromClass(class { constructor(view) { this.marks = strong(view); } update(u) { this.marks = strong(u.view); } }, { decorations: p => p.marks }));
            }
        };`;
    const content = await open(page, 'start\n\n```shout\nhello\n```\n\n**loud**\n', {
        '.obsidian/community-plugins.json': '["shout"]',
        '.obsidian/plugins/shout/manifest.json': JSON.stringify({ id: 'shout', name: 'Shout', version: '1.0.0', minAppVersion: '1.0.0', author: '', description: '' }),
        '.obsidian/plugins/shout/main.js': main,
    });
    await expect(content.locator('.shouted')).toHaveText('HELLO');
    await expect(content.locator('.shout-strong')).toHaveText('loud');
    await page.evaluate(() => (window as unknown as { app: { plugins: { disablePlugin(id: string): Promise<void> } } }).app.plugins.disablePlugin('shout'));
    await expect(content.locator('.shouted, .shout-strong')).toHaveCount(0);
    await expect.poll(() => lines(content)).toContain('hello');
});

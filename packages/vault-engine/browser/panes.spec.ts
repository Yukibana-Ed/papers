// Tabs, groups and docks in Chromium, as Obsidian's Help describes them (Help: Tabs, Workspace layout, Sidebar, Pin a
// tab, Hotkeys): each group shows its selected tab, new tabs open beside the current one and splits beside the current
// group, tabs close from their button, a middle-click or the menu, the layout comes back after a reload, and history
// goes back and forward per tab.
import { expect, test, type Page } from '@playwright/test';

interface Leaf {
    view: { setMode(mode: string): Promise<void>; cmView: { coordsAtPos(pos: number): { left: number; top: number; bottom: number } | null } };
    history: { backHistory: unknown[] };
}

interface Globals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
    app: {
        commands: { executeCommandById(id: string): boolean };
        viewRegistry: { registerView(type: string, creator: (leaf: unknown) => unknown): void };
        workspace: {
            openLinkText(path: string, source: string, newLeaf?: boolean | string): Promise<void>;
            getActiveFile(): { path: string } | null;
            activeLeaf: Leaf;
            getLeaf(newLeaf?: boolean | string): { openFile(file: unknown): Promise<void> };
            getLeftLeaf(split: boolean): { setViewState(state: unknown): Promise<void> };
            changeLayout(layout: unknown): Promise<void>;
            getLeavesOfType(type: string): { view: { getViewType(): string } }[];
            layoutReady: boolean;
        };
        vault: { getFileByPath(path: string): unknown; getMarkdownFiles(): unknown[] };
    };
}

const FILES: Record<string, string> = {
    'A.md': 'See [[B]] and [c](C.md).\n',
    'B.md': '# B\n',
    'C.md': '# C\n',
};

/** Opens the harness with FILES and `open` as tabs of one group, the last active. */
async function start(page: Page, open: string[] = ['A']): Promise<void> {
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(
        async ([files, names]) => {
            const w = window as unknown as Globals;
            await w.harness.start(files);
            for (const [i, name] of names.entries()) await w.app.workspace.openLinkText(name, '', i > 0 && 'tab');
        },
        [FILES, open] as const,
    );
}

const run = (page: Page, id: string) => page.evaluate(i => (window as unknown as Globals).app.commands.executeCommandById(i), id);
const activeFile = (page: Page) => page.evaluate(() => (window as unknown as Globals).app.workspace.getActiveFile()?.path ?? null);

/** The root groups in order, each as its tab titles with the selected one in brackets. */
const groups = (page: Page) =>
    page.locator('.mod-root .workspace-tabs').evaluateAll(els =>
        els.map(el =>
            [...el.querySelectorAll('.workspace-tab-header')].map(h => {
                const title = h.querySelector('.workspace-tab-header-inner-title')?.textContent ?? '';
                return h.classList.contains('is-active') ? `[${title}]` : title;
            }),
        ),
    );

const header = (page: Page, title: string) => page.locator('.mod-root .workspace-tab-header', { hasText: title });

test('every group shows its selected tab; Split right and Split down open the note beside the current group', async ({ page }) => {
    await start(page, ['A', 'B']);
    await run(page, 'workspace:split-vertical');
    expect(await groups(page)).toEqual([['A', '[B]'], ['[B]']]);
    await expect(page.locator('.mod-root .workspace-tabs').first().locator('.cm-content:visible')).toHaveCount(1);
    await header(page, 'A').click();
    await run(page, 'workspace:split-vertical');
    expect(await groups(page)).toEqual([['[A]', 'B'], ['[A]'], ['[B]']]);
    await run(page, 'workspace:split-horizontal');
    const stacked = await page.locator('.mod-root > .workspace-split.mod-horizontal > .workspace-tabs').count();
    expect(stacked).toBe(2);
    // The group worked in is marked; a click in another group's note moves the mark.
    await expect(page.locator('.workspace-tabs.mod-active')).toHaveCount(1);
    await page.locator('.mod-root .workspace-tabs').last().locator('.cm-content').click();
    await expect(page.locator('.mod-root .workspace-tabs').last()).toHaveClass(/mod-active/);
});

test('new tabs open right after the current one (Alt+T for Ctrl+T); the + button adds one at the end', async ({ page }) => {
    await start(page, ['A', 'B', 'C']);
    await header(page, 'A').click();
    await page.keyboard.press('Alt+T');
    expect(await groups(page)).toEqual([['A', '[New tab]', 'B', 'C']]);
    await page.locator('.mod-root .workspace-tab-header-new-tab').click();
    expect(await groups(page)).toEqual([['A', 'New tab', 'B', 'C', '[New tab]']]);
    await expect(page.locator('.mod-root .empty-state-action:visible', { hasText: 'Go to file' })).toHaveCount(1);
});

test('a tab closes from its button, a middle-click and its menu; Close others keeps pinned tabs; the last tab leaves a New tab', async ({ page }) => {
    await start(page, ['A', 'B', 'C']);
    await header(page, 'C').locator('.workspace-tab-header-inner-close-button').click();
    expect(await groups(page)).toEqual([['A', '[B]']]);
    await header(page, 'A').click({ button: 'middle' });
    expect(await groups(page)).toEqual([['[B]']]);
    expect(page.context().pages()).toHaveLength(1);
    await page.evaluate(() => (window as unknown as Globals).app.workspace.openLinkText('C', '', 'tab'));
    await page.evaluate(() => (window as unknown as Globals).app.workspace.openLinkText('A', '', 'tab'));
    // Closing a tab before the selected one keeps that one selected.
    await header(page, 'C').click();
    await header(page, 'B').click({ button: 'middle' });
    expect(await groups(page)).toEqual([['[C]', 'A']]);
    await header(page, 'C').click({ button: 'right' });
    await page.locator('.menu-item', { hasText: 'Pin' }).click();
    await expect(header(page, 'C').locator('.workspace-tab-header-status-icon')).toBeVisible();
    await expect(header(page, 'C').locator('.workspace-tab-header-inner-close-button')).toBeHidden();
    await page.evaluate(() => (window as unknown as Globals).app.workspace.openLinkText('B', '', 'tab'));
    await header(page, 'A').click({ button: 'right' });
    await page.locator('.menu-item', { hasText: 'Close others' }).click();
    expect(await groups(page)).toEqual([['C', '[A]']]);
    await header(page, 'A').click({ button: 'right' });
    await page.locator('.menu-item', { hasText: 'Close' }).first().click();
    await header(page, 'C').click({ button: 'right' });
    await page.locator('.menu-item', { hasText: 'Unpin' }).click();
    await header(page, 'C').click({ button: 'middle' });
    expect(await groups(page)).toEqual([['[New tab]']]);
    await page.locator('.empty-state-action', { hasText: 'Create new note' }).click();
    await expect.poll(() => activeFile(page)).toBe('Untitled.md');
    expect(await groups(page)).toEqual([['[Untitled]']]);
});

test('a group whose last tab closes goes away, and its neighbour takes its space', async ({ page }) => {
    await start(page, ['A']);
    await run(page, 'workspace:split-vertical');
    await run(page, 'workspace:split-horizontal');
    expect(await groups(page)).toEqual([['[A]'], ['[A]'], ['[A]']]);
    await run(page, 'workspace:close');
    expect(await groups(page)).toEqual([['[A]'], ['[A]']]);
    // The stacked split held one group now, so it folded back into the row.
    await expect(page.locator('.mod-root .workspace-split')).toHaveCount(0);
    await run(page, 'workspace:close');
    expect(await groups(page)).toEqual([['[A]']]);
    await expect(page.locator('.mod-root .workspace-tabs')).toHaveCSS('flex-grow', '1');
});

test('Ctrl+1 and Ctrl+9 select tabs; Alt+Shift+T (for Ctrl+Shift+T) reopens closed tabs, last closed first', async ({ page }) => {
    await start(page, ['A', 'B', 'C']);
    await page.keyboard.press('Control+1');
    expect(await groups(page)).toEqual([['[A]', 'B', 'C']]);
    await page.keyboard.press('Control+9');
    expect(await groups(page)).toEqual([['A', 'B', '[C]']]);
    await page.keyboard.press('Alt+E');
    await page.keyboard.press('Alt+E');
    expect(await groups(page)).toEqual([['[A]']]);
    await page.keyboard.press('Alt+Shift+T');
    await expect.poll(() => groups(page)).toEqual([['A', '[B]']]);
    await page.keyboard.press('Alt+Shift+T');
    await expect.poll(() => groups(page)).toEqual([['A', 'B', '[C]']]);
});

test('each tab goes back and forward through what it showed: Ctrl+Alt+Left/Right, the mouse buttons, the header arrows', async ({ page }) => {
    await start(page, ['A']);
    const back = page.locator('.mod-root .view-header-nav-buttons > :first-child');
    const forward = page.locator('.mod-root .view-header-nav-buttons > :last-child');
    await expect(back).toHaveClass(/is-disabled/);
    await page.evaluate(() => (window as unknown as Globals).app.workspace.openLinkText('B', 'A.md'));
    await page.evaluate(() => (window as unknown as Globals).app.workspace.openLinkText('C', 'A.md'));
    expect(await groups(page)).toEqual([['[C]']]);
    await page.keyboard.press('Control+Alt+ArrowLeft');
    await expect.poll(() => activeFile(page)).toBe('B.md');
    await page.evaluate(() => document.dispatchEvent(new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true })));
    await expect.poll(() => activeFile(page)).toBe('A.md');
    await expect(back).toHaveClass(/is-disabled/);
    await page.keyboard.press('Control+Alt+ArrowRight');
    await expect.poll(() => activeFile(page)).toBe('B.md');
    await forward.click();
    await expect.poll(() => activeFile(page)).toBe('C.md');
    await expect(forward).toHaveClass(/is-disabled/);
    expect(page.url()).toContain('harness');
});

test('a middle-click on a link opens it in a new tab here, not in a browser tab; Ctrl+click follows a link in source mode', async ({ page }) => {
    await start(page, ['A']);
    await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.setMode('preview'));
    await page.locator('.markdown-reading-view a.internal-link', { hasText: 'B' }).click({ button: 'middle' });
    await expect.poll(() => groups(page)).toEqual([['A', '[B]']]);
    expect(page.context().pages()).toHaveLength(1);
    await header(page, 'A').click();
    await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.setMode('source'));
    await run(page, 'editor:toggle-source');
    /** Mod+clicks the editor at offset `at` of A.md's text. */
    const clickAt = async (at: number, modifiers: string[]) => {
        const box = await page.evaluate(n => (window as unknown as Globals).app.workspace.activeLeaf.view.cmView.coordsAtPos(n), at);
        if (!box) throw new Error('no coordinates');
        for (const m of modifiers) await page.keyboard.down(m);
        await page.mouse.click(box.left + 2, (box.top + box.bottom) / 2);
        for (const m of modifiers) await page.keyboard.up(m);
    };
    const text = FILES['A.md'] ?? '';
    await clickAt(text.indexOf('[c]') + 1, ['Control', 'Shift']);
    await expect.poll(() => groups(page)).toEqual([['A', '[C]', 'B']]);
    await header(page, 'A').click();
    await clickAt(text.indexOf('[[B]]') + 2, ['Control']);
    await expect.poll(() => groups(page)).toEqual([['[B]', 'C', 'B']]);
});

test('tabs drag to reorder, to another group, and to a group’s edge to split it; files dropped from a list open', async ({ page }) => {
    await start(page, ['A', 'B', 'C']);
    await header(page, 'C').dragTo(header(page, 'A'), { targetPosition: { x: 4, y: 10 } });
    expect(await groups(page)).toEqual([['[C]', 'A', 'B']]);
    const body = page.locator('.mod-root .workspace-tab-container').first();
    const box = await body.boundingBox();
    if (!box) throw new Error('no box');
    await header(page, 'A').dragTo(body, { targetPosition: { x: box.width - 10, y: box.height / 2 } });
    expect(await groups(page)).toEqual([['[C]', 'B'], ['[A]']]);
    await header(page, 'B').dragTo(page.locator('.mod-root .workspace-tab-container').last());
    expect(await groups(page)).toEqual([['[C]'], ['A', '[B]']]);
    // A file list sets the file's path under the engine's drag type.
    await page.evaluate(() => {
        const target = document.querySelectorAll('.mod-root .workspace-tab-container')[0];
        if (!target) return;
        const r = target.getBoundingClientRect();
        const data = new DataTransfer();
        data.setData('application/x-vault-file', 'A.md');
        const at = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true, dataTransfer: data };
        target.dispatchEvent(new DragEvent('dragover', at));
        target.dispatchEvent(new DragEvent('drop', at));
    });
    await expect
        .poll(() => groups(page))
        .toEqual([
            ['C', '[A]'],
            ['A', '[B]'],
        ]);
});

test('edges between groups and the docks’ inner edges resize them', async ({ page }) => {
    await start(page, ['A']);
    await run(page, 'workspace:split-vertical');
    const left = page.locator('.mod-root > .workspace-tabs').first();
    const before = (await left.boundingBox())?.width ?? 0;
    const handle = left.locator('> .workspace-leaf-resize-handle');
    const h = await handle.boundingBox();
    if (!h) throw new Error('no handle');
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    await page.mouse.move(h.x + h.width / 2 + 120, h.y + h.height / 2, { steps: 4 });
    await page.mouse.up();
    expect(Math.round(((await left.boundingBox())?.width ?? 0) - before)).toBeGreaterThan(110);
    await page.evaluate(() => (window as unknown as Globals).app.workspace.getLeftLeaf(false).setViewState({ type: 'markdown', state: { file: 'B.md' } }));
    const dock = page.locator('.mod-left-split');
    const d = await dock.locator('> .workspace-leaf-resize-handle').boundingBox();
    if (!d) throw new Error('no dock handle');
    await page.mouse.move(d.x + 2, d.y + 100);
    await page.mouse.down();
    await page.mouse.move(d.x + 62, d.y + 100, { steps: 4 });
    await page.mouse.up();
    expect(Math.round((await dock.boundingBox())?.width ?? 0)).toBe(320);
});

test('dock tabs are icons named by tooltip; the ribbon toggles the dock; the right ribbon shows only with something in its dock', async ({ page }) => {
    await start(page, ['A']);
    await expect(page.locator('.workspace-ribbon.mod-right')).toBeHidden();
    await page.evaluate(() => (window as unknown as Globals).app.workspace.getLeftLeaf(false).setViewState({ type: 'markdown', state: { file: 'B.md' } }));
    await expect(page.locator('.mod-left-split .workspace-tab-header-inner-icon')).toBeVisible();
    await expect(page.locator('.mod-left-split .workspace-tab-header-inner-title')).toBeHidden();
    await expect(page.locator('.mod-left-split .view-header')).toBeHidden();
    await page.locator('.workspace-ribbon.mod-left .sidebar-toggle-button').click();
    await expect(page.locator('.mod-left-split')).toBeHidden();
    await page.locator('.workspace-ribbon.mod-left .sidebar-toggle-button').click();
    await expect(page.locator('.mod-left-split')).toBeVisible();
});

test('a layout naming a view no plugin registered yet shows it once one does', async ({ page }) => {
    await start(page, ['A']);
    await page.evaluate(() =>
        (window as unknown as Globals).app.workspace.changeLayout({
            main: { type: 'split', children: [{ type: 'tabs', children: [{ type: 'leaf', id: 'x', state: { type: 'later', state: {} } }] }] },
        }),
    );
    expect(await page.evaluate(() => (window as unknown as Globals).app.workspace.getLeavesOfType('later').length)).toBe(1);
    await page.evaluate(() => {
        const w = window as unknown as Globals;
        const { ItemView } = (w.app as unknown as { plugins: { requireModule(id: string): { ItemView: new (leaf: unknown) => object } } }).plugins.requireModule('obsidian');
        class Later extends ItemView {
            getViewType() {
                return 'later';
            }
            getDisplayText() {
                return 'Later';
            }
        }
        w.app.viewRegistry.registerView('later', leaf => new Later(leaf));
    });
    expect(await groups(page)).toEqual([['[Later]']]);
});

test('the layout comes back after a reload, in the app itself', async ({ page }) => {
    // Until the engine starts, window.app is the page's #app element.
    await page.goto('/');
    await page.waitForFunction(() => (window as unknown as { app?: { workspace?: { layoutReady: boolean } } }).app?.workspace?.layoutReady === true);
    await run(page, 'workspace:split-vertical');
    await page.evaluate(() => (window as unknown as Globals).app.workspace.openLinkText('Ideas', '', false));
    const layout = await groups(page);
    expect(layout).toHaveLength(2);
    await page.reload();
    await page.waitForFunction(() => (window as unknown as { app?: { workspace?: { layoutReady: boolean } } }).app?.workspace?.layoutReady === true);
    expect(await groups(page)).toEqual(layout);
    expect(await activeFile(page)).toBe('Ideas.md');
    expect(await page.evaluate(() => (window as unknown as Globals).app.workspace.getLeavesOfType('file-explorer').length)).toBe(1);
});

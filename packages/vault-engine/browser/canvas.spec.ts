// Canvases in Chromium (JSON Canvas 1.0; Help: Canvas): cards, groups and lines are drawn where the file puts them, a
// card's text and its note are edited in place, and what the engine does not understand in the file survives a save.
import { expect, test, type Page } from '@playwright/test';

interface CanvasCard {
    child: { editor?: { replaceSelection(text: string): void } } | null;
}

interface Globals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
    app: {
        vault: { adapter: { read(path: string): Promise<string> } };
        workspace: {
            openLinkText(path: string, source: string): Promise<void>;
            activeLeaf: { view: { canvas: { nodes: Map<string, CanvasCard>; zoom: number } }; detach(): void };
        };
        internalPlugins: { plugins: { canvas: { views: { canvas(leaf: unknown): { canvas: { createFileNode(options: object): Record<string, unknown> } } } } } };
    };
}

const CANVAS = {
    nodes: [
        { id: 'g', type: 'group', x: -40, y: -60, width: 780, height: 360, label: 'Week 1', color: '4' },
        { id: 'a', type: 'text', x: 0, y: 0, width: 260, height: 120, text: 'Some **bold** text', shape: 'pill' },
        { id: 'b', type: 'file', x: 420, y: 0, width: 300, height: 220, file: 'Note.md', subpath: '#Second' },
        { id: 'u', type: 'hologram', x: 0 },
    ],
    edges: [{ id: 'e', fromNode: 'a', toNode: 'b', label: 'leads to' }],
    metadata: { version: '1.0' },
};

const FILES: Record<string, string> = {
    'Board.canvas': JSON.stringify(CANVAS),
    'Broken.canvas': '{ not a canvas',
    'Note.md': '# First\n\nOne.\n\n# Second\n\nTwo.\n\n# Third\n\nThree.\n',
};

async function open(page: Page, path: string): Promise<void> {
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(
        async ({ files, path: p }) => {
            const w = window as unknown as Globals;
            await w.harness.start(files);
            await w.app.workspace.openLinkText(p, '');
        },
        { files: FILES, path },
    );
}

const read = (page: Page, path: string) => page.evaluate(p => (window as unknown as Globals).app.vault.adapter.read(p), path);
const type = (page: Page, id: string, text: string) =>
    page.evaluate(({ id: node, text: t }) => (window as unknown as Globals).app.workspace.activeLeaf.view.canvas.nodes.get(node)?.child?.editor?.replaceSelection(t), { id, text });

test('draws cards, groups and lines, and fits them in the pane', async ({ page }) => {
    await open(page, 'Board.canvas');
    await expect(page.locator('.canvas-node')).toHaveCount(3);
    await expect(page.locator('.canvas-node-text strong')).toHaveText('bold');
    await expect(page.locator('.canvas-group-label')).toHaveText('Week 1');
    await expect(page.locator('.canvas-node-file')).toContainText('Two.');
    await expect(page.locator('.canvas-node-file')).not.toContainText('Three.');
    await expect(page.locator('.canvas-path-label')).toHaveText('leads to');
    await expect(page.locator('.canvas-display-path')).toHaveAttribute('d', /^M260,60 .* 420,110$/);
    const [pane, group] = await Promise.all([page.locator('.canvas-wrapper').boundingBox(), page.locator('.canvas-node-group').boundingBox()]);
    expect(group?.x ?? 0).toBeGreaterThanOrEqual(pane?.x ?? 0);
    expect((group?.x ?? 0) + (group?.width ?? 0)).toBeLessThanOrEqual((pane?.x ?? 0) + (pane?.width ?? 0));
});

test('a text card is edited in place and only its text changes in the file', async ({ page }) => {
    await open(page, 'Board.canvas');
    await page.locator('.canvas-node-text .canvas-node-content-blocker').dblclick();
    await expect(page.locator('.canvas-node-text .cm-editor')).toBeVisible();
    await type(page, 'a', 'New: ');
    await page.locator('.canvas-wrapper').click({ position: { x: 5, y: 5 } });
    await expect(page.locator('.canvas-node-text .cm-editor')).toHaveCount(0);
    await expect(page.locator('.canvas-node-text')).toContainText('New: Some bold text');
    await expect
        .poll(async () => JSON.parse(await read(page, 'Board.canvas')) as unknown, { timeout: 5000 })
        .toEqual(JSON.parse(JSON.stringify(CANVAS).replace('Some **bold** text', 'New: Some **bold** text')));
});

test('a note card edits its part of the note, and closing the canvas saves it at once', async ({ page }) => {
    await open(page, 'Board.canvas');
    await page.locator('.canvas-node-file .canvas-node-content-blocker').dblclick();
    await expect(page.locator('.canvas-node-file .cm-editor')).toBeVisible();
    await type(page, 'b', '# Second again\n\n');
    await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.detach());
    await expect.poll(() => read(page, 'Note.md'), { timeout: 1000 }).toBe('# First\n\nOne.\n\n# Second again\n\n# Second\n\nTwo.\n\n# Third\n\nThree.\n');
    expect(await read(page, 'Board.canvas')).toBe(FILES['Board.canvas']);
});

test('the wheel pans, and with Ctrl zooms', async ({ page }) => {
    await open(page, 'Board.canvas');
    const card = page.locator('.canvas-node-text');
    await card.hover();
    const before = await card.boundingBox();
    await page.mouse.wheel(0, 50);
    await expect.poll(async () => (await card.boundingBox())?.y).toBeCloseTo((before?.y ?? 0) - 50, 0);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, 100);
    await page.keyboard.up('Control');
    await expect.poll(async () => (await card.boundingBox())?.width).toBeLessThan(before?.width ?? 0);
});

test('a file that is not a canvas says so and is left as it is', async ({ page }) => {
    await open(page, 'Broken.canvas');
    await expect(page.locator('.canvas-error')).toBeVisible();
    await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.detach());
    expect(await read(page, 'Broken.canvas')).toBe('{ not a canvas');
});

test('a plugin puts a canvas file card in an element of its own', async ({ page }) => {
    await open(page, 'Note.md');
    const text = await page.evaluate(async () => {
        const { app } = window as unknown as Globals;
        const { canvas } = app.internalPlugins.plugins.canvas.views.canvas(app.workspace.activeLeaf);
        const node = canvas.createFileNode({ pos: { x: 0, y: 0 }, file: { path: 'Note.md' }, save: false }) as unknown as {
            containerEl: HTMLElement;
            child: { editor: { containerEl: HTMLElement } };
            isEditable(): boolean;
            startEditing(): void;
            detach(): void;
        };
        document.body.append(node.containerEl);
        await new Promise(r => setTimeout(r, 100));
        const shown = node.containerEl.textContent;
        node.startEditing();
        const editor = node.child.editor.containerEl.parentElement?.parentElement;
        const inside = !!editor && node.containerEl.contains(editor);
        node.detach();
        return { shown, inside, editable: node.isEditable() };
    });
    expect(text.shown).toContain('Three.');
    expect(text.inside).toBe(true);
});

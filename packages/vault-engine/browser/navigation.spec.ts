// Following links and the keyboard around dialogs, in Chromium (Help: Internal links; Help: Hotkeys): a click on an
// internal link opens its note in the vault, Ctrl+click in a new tab, and a dialog takes the keyboard while it is open.
import { expect, test, type Page } from '@playwright/test';

interface Globals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
    app: {
        workspace: {
            openLinkText(path: string, source: string): Promise<void>;
            getActiveFile(): { path: string } | null;
            activeLeaf: { view: { setMode(mode: string): Promise<void>; editor: { focus(): void; getValue(): string } } };
            iterateRootLeaves(cb: (leaf: unknown) => void): void;
        };
    };
}

const FILES: Record<string, string> = {
    'Note.md': 'See [[Other]], [[v1.2]] and #tag.\n',
    'Other.md': '# Other\n',
    'v1.2.md': '# Version\n',
};

async function start(page: Page): Promise<void> {
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(async f => {
        const w = window as unknown as Globals;
        await w.harness.start(f);
        await w.app.workspace.openLinkText('Note', '');
    }, FILES);
}

const activeFile = (page: Page) => page.evaluate(() => (window as unknown as Globals).app.workspace.getActiveFile()?.path);
const rootLeaves = (page: Page) =>
    page.evaluate(() => {
        let n = 0;
        (window as unknown as Globals).app.workspace.iterateRootLeaves(() => n++);
        return n;
    });

test('a click on an internal link in reading view opens the note, also one whose name has a dot; tags stay', async ({ page }) => {
    await start(page);
    await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.setMode('preview'));
    const pages = page.context().pages().length;
    await page.locator('.markdown-reading-view a.tag').click();
    await page.locator('.markdown-reading-view a.internal-link', { hasText: 'v1.2' }).click();
    await expect.poll(() => activeFile(page)).toBe('v1.2.md');
    expect(page.context().pages().length).toBe(pages);
    expect(page.url()).toContain('harness');
});

test('Ctrl+click opens the note in a new tab', async ({ page }) => {
    await start(page);
    await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.setMode('preview'));
    const before = await rootLeaves(page);
    await page.locator('.markdown-reading-view a.internal-link', { hasText: 'Other' }).click({ modifiers: ['Control'] });
    await expect.poll(() => rootLeaves(page)).toBe(before + 1);
});

test('a dialog takes the keyboard: typing after Ctrl+, does not reach the note, and focus comes back on close', async ({ page }) => {
    await start(page);
    await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.editor.focus());
    await page.keyboard.press('Control+,');
    await page.keyboard.type('zzz');
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.editor.getValue())).toBe(FILES['Note.md']);
    await page.keyboard.type('a');
    expect((await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.editor.getValue())).length).toBe((FILES['Note.md'] ?? '').length + 1);
    expect(await page.evaluate(() => document.activeElement?.closest('.cm-editor') !== null)).toBe(true);
});

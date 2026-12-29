// The quick switcher in Chromium (Help: Quick switcher): finds notes by name and alias, makes the note that is typed,
// and is the class plugins take from the core plugin to extend.
import { expect, test, type Page } from '@playwright/test';

interface Globals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
    app: {
        commands: { executeCommandById(id: string): boolean };
        workspace: { openLinkText(path: string, source: string): Promise<void>; getActiveFile(): { path: string } | null };
        internalPlugins: { plugins: { switcher: { instance: { QuickSwitcherModal: new (app: unknown, options: object) => { open(): void; isOpen: boolean } } } } };
    };
}

const FILES: Record<string, string> = {
    'Daily notes.md': 'Links to [[Not yet]].\n',
    'Person.md': '---\naliases: [Ada Lovelace]\n---\n',
    'photo.png': '',
};

async function open(page: Page): Promise<void> {
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(async f => {
        const w = window as unknown as Globals;
        await w.harness.start(f);
        w.app.commands.executeCommandById('switcher:open');
    }, FILES);
}

const activeFile = (page: Page) => page.evaluate(() => (window as unknown as Globals).app.workspace.getActiveFile()?.path);

test('finds a note by letters in order, and by its alias', async ({ page }) => {
    await open(page);
    await page.keyboard.type('dn');
    await expect(page.locator('.suggestion-item.is-selected')).toContainText('Daily notes');
    await page.locator('.prompt-input').fill('ada');
    await expect(page.locator('.suggestion-item')).toHaveText(['Ada LovelacePerson']);
    await page.keyboard.press('Enter');
    await expect.poll(() => activeFile(page)).toBe('Person.md');
});

test('offers a note that is linked to but not written, and makes it', async ({ page }) => {
    await open(page);
    await page.keyboard.type('not yet');
    await expect(page.locator('.suggestion-item')).toHaveCount(1);
    await page.keyboard.press('Enter');
    await expect.poll(() => activeFile(page)).toBe('Not yet.md');
});

test('Enter makes the note when nothing matches, Shift+Enter when something does', async ({ page }) => {
    await open(page);
    await page.keyboard.type('Zebra');
    await expect(page.locator('.suggestion-empty')).toBeVisible();
    await page.keyboard.press('Enter');
    await expect.poll(() => activeFile(page)).toBe('Zebra.md');
    await page.evaluate(() => (window as unknown as Globals).app.commands.executeCommandById('switcher:open'));
    await page.keyboard.type('Person two');
    await page.locator('.prompt-input').fill('Pers');
    await expect(page.locator('.suggestion-item').first()).toContainText('Person');
    await page.keyboard.press('Shift+Enter');
    await expect.poll(() => activeFile(page)).toBe('Pers.md');
});

test('a plugin extends the switcher', async ({ page }) => {
    await open(page);
    await page.keyboard.press('Escape');
    const isOpen = await page.evaluate(() => {
        const { app } = window as unknown as Globals;
        const { QuickSwitcherModal } = app.internalPlugins.plugins.switcher.instance;
        class Mine extends QuickSwitcherModal {
            getSuggestions(): object[] {
                return [{ type: 'file', file: { path: 'Mine.md', extension: 'md' }, match: null }];
            }
        }
        const modal = new Mine(app, { showExistingOnly: true });
        const before = modal.isOpen;
        modal.open();
        return [before, modal.isOpen];
    });
    expect(isOpen).toEqual([false, true]);
    await expect(page.locator('.suggestion-item')).toHaveText(['Mine']);
});

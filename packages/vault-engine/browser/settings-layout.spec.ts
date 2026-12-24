// The settings dialog's layout, in Chromium: a page fills the pane beside the tab list, one page shows at a time, even
// after the dialog is closed and opened on another tab, and fields, dropdowns and buttons share one height.
import { expect, test, type Page } from '@playwright/test';

interface Globals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
}

async function start(page: Page): Promise<void> {
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(async () => {
        await (window as unknown as Globals).harness.start({ 'Note.md': '# Note\n' });
    });
}

test('a settings page fills the pane and scrolls inside it', async ({ page }) => {
    await start(page);
    await page.keyboard.press('Control+,');
    await page.locator('.vertical-tab-nav-item', { hasText: 'Hotkeys' }).click();
    const sizes = await page.evaluate(() => {
        const box = (s: string) => document.querySelector(s)?.getBoundingClientRect();
        return { modal: box('.modal.mod-settings'), header: box('.vertical-tab-header'), content: box('.vertical-tab-content'), pane: box('.vertical-tab-content-container') };
    });
    if (!sizes.modal || !sizes.header || !sizes.content || !sizes.pane) throw new Error('settings dialog missing');
    expect(sizes.content.width).toBeCloseTo(sizes.modal.width - sizes.header.width, -1);
    expect(sizes.pane.height).toBeLessThanOrEqual(sizes.modal.height);
    expect(sizes.header.height).toBeCloseTo(sizes.modal.height, -1);
});

test('one settings page at a time, also after reopening on another tab', async ({ page }) => {
    await start(page);
    await page.keyboard.press('Control+,');
    await page.locator('.vertical-tab-nav-item', { hasText: 'Hotkeys' }).click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+,');
    await page.locator('.vertical-tab-nav-item', { hasText: 'Appearance' }).click();
    await expect(page.locator('.vertical-tab-content-container > *')).toHaveCount(1);
});

test('text fields, search fields, dropdowns and buttons share one height and border', async ({ page }) => {
    await start(page);
    await page.keyboard.press('Control+,');
    await page.locator('.vertical-tab-nav-item', { hasText: 'Appearance' }).click();
    const looks = await page.evaluate(() => {
        const look = (el: Element | null) => {
            if (!el) return null;
            const cs = getComputedStyle(el);
            return { height: el.getBoundingClientRect().height, radius: cs.borderTopLeftRadius, font: cs.fontSize };
        };
        return {
            text: look(document.querySelector('.vertical-tab-content input[type="text"]')),
            select: look(document.querySelector('.vertical-tab-content select')),
            button: look(document.querySelector('.vertical-tab-content button')),
        };
    });
    expect(looks.text).not.toBeNull();
    expect(looks.select).toEqual(looks.text);
    expect(looks.button).toEqual(looks.text);
    await page.locator('.vertical-tab-nav-item', { hasText: 'Hotkeys' }).click();
    const search = page.locator('.setting-hotkey-search input');
    const clear = page.locator('.setting-hotkey-search .search-input-clear-button');
    expect((await search.boundingBox())?.height).toBe(looks.text?.height);
    await expect(clear).toBeHidden();
    await search.fill('tab');
    await expect(clear).toBeVisible();
    await clear.click();
    await expect(search).toHaveValue('');
    await expect(clear).toBeHidden();
});

test('a switch is reached by Tab and flipped by Space, with a ring while it has focus', async ({ page }) => {
    await start(page);
    await page.keyboard.press('Control+,');
    await page.locator('.vertical-tab-nav-item', { hasText: 'Community plugins' }).click();
    const toggle = page.locator('.vertical-tab-content .checkbox-container').first();
    await expect(toggle).toHaveClass(/is-enabled/);
    await toggle.locator('input').focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    expect(await toggle.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid');
    await page.keyboard.press('Space');
    await expect(toggle).not.toHaveClass(/is-enabled/);
});

test('Adapt to system follows the system’s colour scheme as it changes', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await start(page);
    await page.keyboard.press('Control+,');
    await page.locator('.vertical-tab-nav-item', { hasText: 'Appearance' }).click();
    await page.locator('.vertical-tab-content select').first().selectOption('system');
    await expect(page.locator('body')).toHaveClass(/theme-light/);
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('body')).toHaveClass(/theme-dark/);
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('body')).toHaveClass(/theme-light/);
});

import { expect, test } from '@playwright/test';
import EDITOR from '@yukibana/design/editor.json' with { type: 'json' };
import { openDemo } from './helpers.ts';

/** The editor's right-click menu is an opaque box in the widgets' colour, the page's surface (as in Light's editor), in
 *  both themes: the text under it never shows through. */
for (const scheme of ['light', 'dark'] as const) {
    test(`the editor's menu covers what is under it in the ${scheme} theme`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await openDemo(page);
        await page.locator('.monaco-editor .view-lines').click({ button: 'right', position: { x: 200, y: 100 } });
        const menu = page.locator('.monaco-menu-container .monaco-menu');
        await expect(menu.getByText('Copy', { exact: true })).toBeVisible();
        const colours = await page.evaluate(() => {
            const painted = (from: Element | null): string => {
                for (let el = from; el !== null; el = el.parentElement) {
                    const bg = getComputedStyle(el).backgroundColor;
                    if (bg !== 'rgba(0, 0, 0, 0)') return bg;
                    if (el.classList.contains('monaco-menu-container')) break;
                }
                return 'none';
            };
            const item = document.querySelector('.monaco-menu-container .action-item');
            return painted(item);
        });
        const [r, g, b] = [1, 3, 5].map(i => parseInt(EDITOR[scheme].widget.background.slice(i, i + 2), 16));
        expect(colours).toBe(`rgb(${r}, ${g}, ${b})`);
        await page.keyboard.press('Escape');
        await expect(menu).toHaveCount(0);
    });
}

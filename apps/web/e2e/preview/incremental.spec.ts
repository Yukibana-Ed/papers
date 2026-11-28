import { expect, test, type FrameLocator, type Page } from '@playwright/test';
import { openDemo } from '../support.ts';

/** Which engine builds the demo (pdfLaTeX with BibTeX): our pdfTeX, which goes on from the last build, unless the
 *  user turned "Incremental" off in the builder menu; then the engine that starts again every time. */

const OURS = /\/engine\/pdftex\/pdftex\.wasm/;
const BUSYTEX = /\/engine\/busytex\.wasm/;

/** The addresses `page` and its frames and workers ask for from now on. */
function requests(page: Page): string[] {
    const urls: string[] = [];
    page.on('request', r => urls.push(r.url()));
    return urls;
}

/** The demo's preview frame, once its first build is finished and drawn. */
async function preview(page: Page): Promise<FrameLocator> {
    await openDemo(page);
    const frame = page.frameLocator('iframe.pv-frame');
    await expect(frame.locator('.pv-page .textLayer span').first()).toBeVisible({ timeout: 170_000 });
    await expect(frame.locator('.pv-pages[data-sync]')).toBeAttached({ timeout: 170_000 });
    return frame;
}

test.describe('incremental builds', () => {
    test.skip(!process.env['E2E_ENGINE'], 'needs the TeX engine (E2E_ENGINE=1)');

    test('a browser that never chose builds with our pdfTeX, and what is typed reaches the preview', async ({ page }) => {
        const urls = requests(page);
        const frame = await preview(page);
        expect(urls.some(u => OURS.test(u))).toBe(true);
        expect(urls.some(u => BUSYTEX.test(u))).toBe(false);

        // A word that is nowhere in the paper, typed at the start of the line the editor opens on.
        await page.locator('.monaco-editor .view-lines').click();
        await page.keyboard.press('Control+End');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Home');
        await page.keyboard.type('Quokkas agree. ');
        await expect(frame.locator('.pv-page .textLayer span', { hasText: 'Quokkas' }).first()).toBeAttached({ timeout: 120_000 });
        expect(urls.some(u => BUSYTEX.test(u))).toBe(false);
    });

    test('with Incremental turned off, the engine that starts again builds', async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem('yk-papers.incremental-build', 'off'));
        const urls = requests(page);
        await preview(page);
        expect(urls.some(u => BUSYTEX.test(u))).toBe(true);
        expect(urls.some(u => OURS.test(u))).toBe(false);
    });
});

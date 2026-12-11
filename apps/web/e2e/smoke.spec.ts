import { expect, test } from '@playwright/test';
import { CONTENT } from '../playwright.config.ts';
import { openDemo } from './support.ts';

/** The smoke test that also runs in Firefox (the `firefox` project in playwright.config.ts): the demo opens, its paper
 *  builds, and the preview's first page has text drawn on it, not just a blank sheet with marks over it.
 *
 *  Every script of the content origin runs without the JavaScript added in late 2025 (Map's and WeakMap's getOrInsert,
 *  getOrInsertComputed), as in Firefox before 144: with PDF.js's modern build, such a browser drew pages with no text. */

test.skip(!process.env['E2E_ENGINE'], 'needs the TeX engine');

/** Put in front of every script the content origin serves, its workers' included. Only the first script of each
 *  global (the frame, each worker) takes the methods away, so that a polyfill a later script puts in stays. */
const WITHOUT_UPSERT =
    "if (!Reflect.has(globalThis, 'ykWithoutUpsert')) { Reflect.set(globalThis, 'ykWithoutUpsert', true); for (const c of [Map, WeakMap]) { delete c.prototype.getOrInsert; delete c.prototype.getOrInsertComputed; } }\n";

test('the preview draws the paper text', async ({ page, context }) => {
    test.setTimeout(240_000);
    await context.route(`${CONTENT}/**/*.{js,mjs}`, async route => {
        const response = await route.fetch();
        // The body is given decoded, so the headers that describe its encoding on the wire go.
        const headers = Object.fromEntries(Object.entries(response.headers()).filter(([name]) => name !== 'content-encoding' && name !== 'transfer-encoding'));
        await route.fulfill({ response, headers, body: WITHOUT_UPSERT + (await response.text()) });
    });
    await openDemo(page);
    const frame = page.frameLocator('iframe.pv-frame');
    const sheet = frame.locator('.pv-page').first();
    await expect(sheet.locator('.textLayer span[data-run]').first()).toBeAttached({ timeout: 170_000 });
    // The text is drawn when the page's picture has dark pixels: a page drawn without its glyphs is white.
    await expect
        .poll(
            async () => {
                const png = await sheet.screenshot({ animations: 'disabled' });
                return page.evaluate(darkShare, png.toString('base64'));
            },
            { timeout: 30_000 },
        )
        .toBeGreaterThan(0.002);
});

/** The share of pixels in the PNG `base64` that are nearly black. Runs in the page. */
async function darkShare(base64: string): Promise<number> {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    if (ctx === null) throw new Error('no 2d context');
    ctx.drawImage(bitmap, 0, 0);
    const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) if ((data[i] ?? 255) + (data[i + 1] ?? 255) + (data[i + 2] ?? 255) < 200) dark += 1;
    return dark / (data.length / 4);
}

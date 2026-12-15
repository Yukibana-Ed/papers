import { expect, test } from '@playwright/test';
import { caretAt, languageServer, openDemo } from './helpers.ts';

/** Typst completion comes from tinymist in the frame: once it is ready, the suggest widget answers within a second. */
test('Typst completion answers once the language server is ready', async ({ page }) => {
    test.skip(!process.env['E2E_ENGINE'], 'needs the language server (E2E_ENGINE=1)');
    test.setTimeout(170_000);
    await openDemo(page);
    await caretAt(page, 'brief/brief.typ', 17, 1);
    await expect.poll(() => languageServer(page), { timeout: 150_000 }).toMatchObject({ status: 'ready' });
    const times: number[] = [];
    for (let n = 0; n < 3; n++) {
        await page.keyboard.press('Enter');
        const t0 = Date.now();
        await page.keyboard.type('#tex');
        await expect(page.locator('.suggest-widget.visible .monaco-list-row', { hasText: 'text' }).first()).toBeVisible({ timeout: 10_000 });
        times.push(Date.now() - t0);
        await page.keyboard.press('Escape');
    }
    console.log(`Typst completion: ${times.join(', ')} ms (first cold, then warm)`);
    expect(Math.min(...times)).toBeLessThan(1000);
});

/** A Typst Universe package reaches the language server as it reaches the compiler: from the content origin. */
test('Typst completion offers what an imported package defines', async ({ page }) => {
    test.skip(!process.env['E2E_ENGINE'], 'needs the language server (E2E_ENGINE=1)');
    test.setTimeout(170_000);
    await openDemo(page);
    await caretAt(page, 'brief/brief.typ', 17, 1);
    await expect.poll(() => languageServer(page), { timeout: 150_000 }).toMatchObject({ status: 'ready' });
    await page.keyboard.press('Enter');
    await page.keyboard.type('#import "@preview/scholarline-cv:0.1.0": *');
    // The server reads the package once it checks the paper with the import; completion has it from then on.
    await expect(async () => {
        await page.keyboard.press('Escape');
        await page.keyboard.press('Enter');
        await page.keyboard.type('#sectio');
        await page.keyboard.press('Control+Space');
        await expect(page.locator('.suggest-widget.visible .monaco-list-row', { hasText: /^section\b/ }).first()).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 30_000 });
});

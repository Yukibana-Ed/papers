import { expect, test } from '@playwright/test';
import { caretAt, openDemo, state } from './helpers.ts';

/** Paths in Typst strings come from the project's tree, relative to the file: in the demo, brief/brief.typ includes
 *  brief/findings.typ. */
test('Typst paths are offered relative to the file', async ({ page }) => {
    await openDemo(page);
    await caretAt(page, 'brief/brief.typ', 1, 1);
    await page.keyboard.type('#include "');
    const widget = page.locator('.suggest-widget.visible .monaco-list-row');
    await expect.poll(() => widget.evaluateAll(rows => rows.map(r => r.querySelector('.label-name')?.textContent ?? ''))).toEqual(['findings.typ']);
    await page.keyboard.press('Enter');
    expect((await state(page)).text.split('\n')[0]).toMatch(/^#include "findings\.typ"?/);
});

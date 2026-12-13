import { expect, test, type Page } from '@playwright/test';
import { caretAt, languageServer, openDemo, state } from './helpers.ts';

/** LaTeX completion from the LaTeX language server in the content frame (packages/latex-lsp): what the suggest widget
 *  offers where, and how soon. The demo: paper.tex loads amsmath and inputs sections/intro.tex, which cites refs.bib
 *  (becker2019, hattie2007, edwards2004). */

/** Opens the demo and waits for the LaTeX language server. */
async function ready(page: Page): Promise<void> {
    await openDemo(page);
    await expect.poll(() => languageServer(page, 'latex'), { timeout: 60_000 }).toMatchObject({ status: 'ready' });
}

/** Types `text` at the end of sections/intro.tex on a new line, and returns the suggest widget's labels and how long it
 *  took to show them after the last key. */
async function suggest(page: Page, text: string): Promise<{ labels: string[]; ms: number }> {
    await caretAt(page, 'sections/intro.tex', 18, 1);
    await page.keyboard.press('Enter');
    await page.keyboard.type(text.slice(0, -1));
    const t0 = Date.now();
    await page.keyboard.type(text.slice(-1));
    const widget = page.locator('.suggest-widget.visible .monaco-list-row');
    await expect(widget.first()).toBeVisible({ timeout: 5000 });
    const ms = Date.now() - t0;
    const labels = await widget.evaluateAll(rows => rows.map(r => r.querySelector('.label-name')?.textContent ?? ''));
    return { labels, ms };
}

test.describe('LaTeX completion', () => {
    test('commands of the packages the paper loads', async ({ page }) => {
        await ready(page);
        const r = await suggest(page, '\\eqre');
        expect(r.labels).toContain('\\eqref');
        expect(r.ms).toBeLessThan(1000);
    });

    test('the paper’s own commands, one just defined included', async ({ page }) => {
        await ready(page);
        await caretAt(page, 'paper.tex', 7, 1);
        await page.keyboard.type('\\newcommand{\\passtime}{t_{\\text{pass}}}\n');
        const r = await suggest(page, '\\passt');
        expect(r.labels).toContain('\\passtime');
    });

    test('environments after \\begin{, inserted with their \\end', async ({ page }) => {
        await ready(page);
        const r = await suggest(page, '\\begin{ite');
        expect(r.labels).toContain('itemize');
        await page.keyboard.press('Enter');
        await expect.poll(async () => (await state(page)).text).toContain('\\end{itemize}');
    });

    test('citations from the paper’s bibliography', async ({ page }) => {
        await ready(page);
        const r = await suggest(page, '\\cite{');
        expect(r.labels).toEqual(expect.arrayContaining(['becker2019', 'hattie2007', 'edwards2004']));
    });
});

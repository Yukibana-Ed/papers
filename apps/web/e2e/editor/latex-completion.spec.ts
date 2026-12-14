import { expect, test, type Page } from '@playwright/test';
import { caretAt, languageServer, openDemo, state, type EditorState } from './helpers.ts';

/** LaTeX completion from the LaTeX language server in the content frame (packages/latex-lsp): what the suggest widget
 *  offers where, and how soon. The demo: paper.tex loads amsmath and inputs sections/intro.tex, which cites refs.bib
 *  (becker2019, hattie2007, edwards2004). */

/** Opens the demo and waits for the LaTeX language server. */
async function ready(page: Page): Promise<void> {
    await openDemo(page);
    await expect.poll(() => languageServer(page, 'latex'), { timeout: 60_000 }).toMatchObject({ status: 'ready' });
}

/** Types `text` at the end of sections/intro.tex on a new line, `delay` ms between keys, and returns the suggest widget's
 *  labels and how long it took to show them after the last key. Keys sent at once may reach Monaco as one input of
 *  several characters, which it does not auto-close. */
async function suggest(page: Page, text: string, delay = 0): Promise<{ labels: string[]; ms: number }> {
    await caretAt(page, 'sections/intro.tex', 18, 1);
    await page.keyboard.press('Enter');
    await page.keyboard.type(text.slice(0, -1), { delay });
    const t0 = Date.now();
    await page.keyboard.type(text.slice(-1));
    const widget = page.locator('.suggest-widget.visible .monaco-list-row');
    await expect(widget.first()).toBeVisible({ timeout: 5000 });
    const ms = Date.now() - t0;
    const labels = await widget.evaluateAll(rows => rows.map(r => r.querySelector('.label-name')?.textContent ?? ''));
    return { labels, ms };
}

/** The file's text from line `from` (1-based) on. */
function after(s: EditorState, from: number): string {
    return s.text
        .split('\n')
        .slice(from - 1)
        .join('\n');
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

    test('a list by its name: \\itemize inserts the environment with an item, the caret after it', async ({ page }) => {
        await ready(page);
        const r = await suggest(page, '\\itemize');
        expect(r.labels[0]).toBe('\\begin{itemize}');
        await page.keyboard.press('Enter');
        // sections/intro.tex indents by two spaces.
        await expect.poll(async () => after(await state(page), 19)).toEqual('\\begin{itemize}\n  \\item \n\\end{itemize}');
        expect((await state(page)).caret).toEqual({ line: 20, column: 9 });
    });

    test('environments after \\begin{, inserted with their \\end, the brace Monaco closed not doubled', async ({ page }) => {
        await ready(page);
        const r = await suggest(page, '\\begin{ite', 50);
        expect(r.labels).toContain('itemize');
        expect(after(await state(page), 19)).toBe('\\begin{ite}');
        await page.keyboard.press('Enter');
        await expect.poll(async () => after(await state(page), 19)).toEqual('\\begin{itemize}\n  \\item \n\\end{itemize}');
        expect((await state(page)).caret).toEqual({ line: 20, column: 9 });
    });

    test('a command whose argument has a list opens it', async ({ page }) => {
        await ready(page);
        await suggest(page, '\\cit');
        await page.keyboard.press('Enter');
        await expect.poll(async () => after(await state(page), 19)).toEqual('\\cite{}');
        const keys = page.locator('.suggest-widget.visible .monaco-list-row .label-name');
        await expect(keys.first()).toHaveText('becker2019');
    });

    test('citations from the paper’s bibliography', async ({ page }) => {
        await ready(page);
        const r = await suggest(page, '\\cite{');
        expect(r.labels).toEqual(expect.arrayContaining(['becker2019', 'hattie2007', 'edwards2004']));
    });
});

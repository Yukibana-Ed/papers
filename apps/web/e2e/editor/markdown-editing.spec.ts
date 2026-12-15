import { expect, test } from '@playwright/test';
import { openPaper } from '../typst-paper.ts';
import { caretAt, sessionText } from './helpers.ts';

const README = ['# Notes', '', 'Intro.', '', '## Plan', '', '- draft', '', '```sh', 'make', '```', ''].join('\n');

/** In a Markdown file, Enter continues a list (and an empty item ends it), and sections and blocks fold. */
test('Enter continues a Markdown list, and its sections fold', async ({ page }) => {
    await openPaper(
        page,
        { 'main.tex': '\\documentclass{article}\n\\begin{document}\nx\n\\end{document}\n', 'README.md': README },
        { format: 'latex', engine: 'pdflatex', root: 'main.tex' },
    );
    await expect.poll(() => page.evaluate(() => Reflect.has(window, '__papersTest'))).toBe(true);
    await caretAt(page, 'README.md', 7, 8);
    await page.keyboard.press('Enter');
    await page.keyboard.type('proofs');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Done.');
    await expect.poll(() => sessionText(page, 'README.md')).toContain('- draft\n- proofs\nDone.\n');

    // A heading's section folds from its line: "## Plan" hides the list and the code block. The gutter offers folds.
    await expect(page.locator('.editor-host .codicon-folding-expanded').first()).toBeAttached();
    await expect(page.locator('.editor-host .view-line', { hasText: 'make' })).toBeVisible();
    await caretAt(page, 'README.md', 5, 1);
    await page.keyboard.press('Control+Shift+BracketLeft');
    await expect(page.locator('.editor-host .view-line', { hasText: 'make' })).toHaveCount(0);
    await expect(page.locator('.editor-host .view-line', { hasText: 'Plan' })).toBeVisible();
    await expect(page.locator('.editor-host .view-line', { hasText: 'Intro.' })).toBeVisible();
});

import { expect, test, type Page } from '@playwright/test';
import { openPaper } from '../typst-paper.ts';

/** A Markdown file in front shows in the preview, rendered as GitHub would (tables, task lists, alerts, footnotes),
 *  with maths, Mermaid diagrams, highlighted code and the project's images; it follows edits as they are typed, a click
 *  in it goes to its source, and the document comes back with a LaTeX file in front. */

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));

const README = [
    '# Notes',
    '',
    'Euler said $e^{i\\pi} + 1 = 0$.',
    '',
    '$$',
    '\\int_0^1 x^2 \\, dx = \\frac{1}{3}',
    '$$',
    '',
    '| Step | Done |',
    '|------|------|',
    '| draft | yes |',
    '',
    '- [x] outline',
    '- [ ] proofs',
    '',
    '> [!NOTE]',
    '> Read twice.',
    '',
    '```mermaid',
    'graph LR',
    '  A[Idea] --> B[Paper]',
    '```',
    '',
    '```python',
    'def f(x):',
    '    return x + 1',
    '```',
    '',
    '![dot](figures/dot.png)',
    '',
    'A claim[^1] about zebras.',
    '',
    '[^1]: A note.',
    '',
].join('\n');

const FILES: Record<string, string | Uint8Array> = {
    'main.tex': '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n',
    'README.md': README,
    'figures/dot.png': PNG,
};

async function openFile(page: Page, file: string): Promise<void> {
    await page.evaluate(f => (Reflect.get(window, '__papersTest') as { session: { openFile(f: string): void } }).session.openFile(f), file);
}

test('a Markdown file shows rendered beside its source, follows edits, and a click goes to its source', async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    // A web image: the app's logo, which the content origin fetches and passes on.
    const files = { ...FILES, 'README.md': `${README}\n![logo](${baseURL ?? ''}/logo.svg)\n` };
    await openPaper(page, files, { format: 'latex', engine: 'pdflatex', root: 'main.tex' });
    await expect.poll(() => page.evaluate(() => Reflect.has(window, '__papersTest'))).toBe(true);
    await openFile(page, 'README.md');

    const frame = page.frameLocator('iframe.pv-frame');
    const body = frame.locator('.md-scroll .md-body');
    await expect(body.locator('h1#notes')).toHaveText('Notes');
    await expect(body.locator('.md-math .katex').first()).toBeVisible();
    await expect(body.locator('.md-math-display .katex-display')).toBeVisible();
    await expect(body.locator('table td', { hasText: 'draft' })).toBeVisible();
    await expect(body.locator('input.md-task[checked]')).toHaveCount(1);
    await expect(body.locator('.md-alert-note .md-alert-title')).toHaveText('Note');
    await expect(body.locator('.md-mermaid svg')).toBeVisible({ timeout: 30_000 });
    await expect(body.locator('.md-mermaid svg')).toContainText('Paper');
    await expect(body.locator('pre code .hl-keyword', { hasText: 'def' })).toBeVisible({ timeout: 30_000 });
    await expect(body.locator('img[alt="dot"]')).toHaveAttribute('src', /^blob:/);
    const logo = body.locator('img[alt="logo"]');
    await expect(logo).toHaveAttribute('src', /^\/image\?url=http/);
    await expect.poll(() => logo.evaluate(img => (img as HTMLImageElement).naturalWidth), { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(body.locator('.footnotes')).toContainText('A note.');
    // The preview's bar names the file, and has no pages or zoom.
    await expect(page.locator('.pv-doc')).toHaveText('README.md');
    await expect(page.getByRole('button', { name: 'Zoom in' })).toHaveCount(0);

    // Typing shows at once.
    await page.evaluate(() => {
        const t = Reflect.get(window, '__papersTest') as { session: { files: Record<string, string>; edit(f: string, text: string): void } };
        t.session.edit('README.md', `${t.session.files['README.md'] ?? ''}\n## Added later\n`);
    });
    await expect(body.locator('h2#added-later')).toHaveText('Added later');

    // A click on a word goes to it in the source.
    const claim = body.locator('p', { hasText: 'zebras' });
    // The middle of "zebras", from the paragraph's corner.
    const at = await claim.evaluate(p => {
        const node = [...p.childNodes].find(n => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').includes('zebras'));
        if (node === undefined) throw new Error('no "zebras" text');
        const range = document.createRange();
        const i = (node.textContent ?? '').indexOf('zebras');
        range.setStart(node, i);
        range.setEnd(node, i + 6);
        const word = range.getBoundingClientRect();
        const box = p.getBoundingClientRect();
        return { x: word.left + word.width / 2 - box.left, y: word.top + word.height / 2 - box.top };
    });
    await claim.click({ position: at });
    await expect
        .poll(() => page.evaluate(() => (Reflect.get(window, '__papersTest') as { session: { cursor: { file: string; line: number; col: number } } }).session.cursor))
        .toMatchObject({ file: 'README.md', line: 31, col: 19 });
    await expect(page.locator('.editor-host .monaco-editor.focused')).toBeVisible();

    // A LaTeX file in front: the document again.
    await openFile(page, 'main.tex');
    await expect(frame.locator('.md-scroll')).toBeHidden();
    await expect(page.locator('.pv-doc')).toHaveText('main.tex');
});

test('the Markdown preview is sanitised: no scripts, handlers or styles from the document', async ({ page }) => {
    const errors: string[] = [];
    page.on('dialog', d => {
        errors.push(d.message());
        void d.dismiss();
    });
    await openPaper(
        page,
        {
            'main.tex': '\\documentclass{article}\n\\begin{document}\nx\n\\end{document}\n',
            'x.md': '# X\n\n<script>alert(1)</script>\n\n<img src="x" onerror="alert(2)">\n\n<a href="javascript:alert(3)">bad</a>\n\n<style>body{display:none}</style>\n\n<details><summary>More</summary>Hidden</details>\n\n<p style="color: red">Red</p>\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n',
        },
        { format: 'latex', engine: 'pdflatex', root: 'main.tex' },
    );
    await expect.poll(() => page.evaluate(() => Reflect.has(window, '__papersTest'))).toBe(true);
    await openFile(page, 'x.md');
    const body = page.frameLocator('iframe.pv-frame').locator('.md-body');
    await expect(body.locator('summary')).toHaveText('More');
    await expect(body.locator('script, style, [onerror]')).toHaveCount(0);
    await expect(body.locator('p', { hasText: 'Red' })).not.toHaveAttribute('style');
    // Markdown's own column alignment stays.
    await expect(body.locator('td', { hasText: '2' })).toHaveAttribute('style', 'text-align:right');
    await expect(body.locator('a', { hasText: 'bad' })).not.toHaveAttribute('href', /javascript/);
    expect(errors).toEqual([]);
});

import { expect, test, type Page } from '@playwright/test';
import { openPaper } from '../typst-paper.ts';
import { caretAt, languageServer, openDemo } from './helpers.ts';

/** The LaTeX language server's problems (packages/latex-lsp) for a paper our pdfTeX builds: reported only while the
 *  server's snapshot of the engine at `\begin{document}` is of the preamble as it is (the probe worker,
 *  latex-probe-worker.ts, reads it again after a preamble edit), and never for another engine. The demo: paper.tex
 *  loads amsmath and tikz and inputs sections/intro.tex. */

test.describe.configure({ mode: 'serial' });
test.skip(!process.env['E2E_ENGINE'], 'needs the TeX engine (E2E_ENGINE=1)');

interface Hook {
    session: { checking: string | null; languageProblems: Record<string, Record<string, readonly { line: number; severity: string; message: string }[]> | undefined> };
}

/** The LaTeX server's errors and warnings, as `file: message`. */
async function reported(page: Page): Promise<string[]> {
    return page.evaluate(() => {
        const files = (Reflect.get(window, '__papersTest') as Hook).session.languageProblems['latex'] ?? {};
        return Object.entries(files)
            .flatMap(([file, items]) => items.filter(d => d.severity !== 'info').map(d => `${file}: ${d.message}`))
            .toSorted();
    });
}

/** Why checking is paused, or null while the server reports. */
async function paused(page: Page): Promise<string | null> {
    return page.evaluate(() => (Reflect.get(window, '__papersTest') as Hook).session.checking);
}

/** Opens the demo, and waits until the server checks it: the engine has read its preamble. Returns how long that
 *  took from the page's opening, in milliseconds. */
async function checked(page: Page): Promise<number> {
    const t0 = Date.now();
    await openDemo(page);
    await expect.poll(() => languageServer(page, 'latex'), { timeout: 60_000 }).toMatchObject({ status: 'ready' });
    await expect.poll(() => paused(page), { timeout: 150_000 }).toBeNull();
    return Date.now() - t0;
}

/** Types `text` on a new line after line `line` of `file`. */
async function typeAt(page: Page, file: string, line: number, text: string): Promise<void> {
    await caretAt(page, file, line, 1);
    await page.keyboard.press('Home');
    await page.keyboard.type(`${text}\n`);
}

test.describe('LaTeX checking', () => {
    test('a pdfLaTeX paper gets a true report of an unknown command once the engine has read its preamble', async ({ page }) => {
        const ms = await checked(page);
        test.info().annotations.push({ type: 'open to checking', description: `${ms} ms` });
        await expect(page.locator('.pv-checking')).toHaveCount(0);
        await typeAt(page, 'sections/intro.tex', 18, 'Quokkas \\foobarbaz{} agree.');
        await expect.poll(() => reported(page), { timeout: 30_000 }).toEqual(['sections/intro.tex: \\foobarbaz is not defined here']);
    });

    test('a preamble edit hides the problems at once, and they come back after the preamble is read again, with nothing false', async ({ page }) => {
        await checked(page);
        await typeAt(page, 'sections/intro.tex', 18, 'Quokkas \\foobarbaz{} agree.');
        await expect.poll(() => reported(page), { timeout: 30_000 }).toEqual(['sections/intro.tex: \\foobarbaz is not defined here']);

        const t0 = Date.now();
        await typeAt(page, 'paper.tex', 7, '\\usepackage{xcolor}');
        await expect.poll(() => reported(page), { timeout: 1000, intervals: [50] }).toEqual([]);
        await expect(page.locator('.pv-checking[data-checking="preamble"]')).toBeVisible();
        await expect.poll(() => paused(page), { timeout: 60_000 }).toBeNull();
        test.info().annotations.push({ type: 'preamble edit to checking', description: `${Date.now() - t0} ms` });
        await expect.poll(() => reported(page), { timeout: 30_000 }).toEqual(['sections/intro.tex: \\foobarbaz is not defined here']);
        await expect(page.locator('.pv-checking')).toHaveCount(0);
    });

    test('a command the preamble defines is not reported in the body', async ({ page }) => {
        await checked(page);
        await typeAt(page, 'paper.tex', 7, '\\newcommand{\\quokka}{Quokka}');
        await typeAt(page, 'sections/intro.tex', 18, 'A \\quokka{} and \\foobarbaz{} agree.');
        await expect.poll(() => paused(page), { timeout: 60_000 }).toBeNull();
        await expect.poll(() => reported(page), { timeout: 30_000 }).toEqual(['sections/intro.tex: \\foobarbaz is not defined here']);
    });

    test('a probe that never ends is stopped, and checking goes on', async ({ page }) => {
        const probeWorkers: string[] = [];
        page.on('worker', w => {
            if (w.url().includes('latex-probe-worker')) probeWorkers.push(w.url());
        });
        await checked(page);
        // \spin runs for ever unless its argument is \relax: the probe of `\spin{...}` never ends.
        await typeAt(
            page,
            'paper.tex',
            7,
            '\\makeatletter\\newcommand{\\spin}[1]{\\ifx\\relax#1\\expandafter\\@gobble\\else\\expandafter\\@firstofone\\fi{\\spin{#1}}}\\makeatother',
        );
        await typeAt(page, 'sections/intro.tex', 18, 'Quokkas \\foobarbaz{} agree.');
        await typeAt(page, 'sections/results.tex', 1, '\\spin\\relax');
        await expect.poll(() => paused(page), { timeout: 60_000 }).toBeNull();
        // The worker stuck in the probe was ended, and another went on.
        await expect.poll(() => probeWorkers.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
        await expect.poll(() => reported(page), { timeout: 30_000 }).toEqual(['sections/intro.tex: \\foobarbaz is not defined here']);
        // And the preamble is read again after an edit.
        await typeAt(page, 'paper.tex', 7, '\\usepackage{xcolor}');
        await expect.poll(() => paused(page), { timeout: 5000 }).toBe('preamble');
        await expect.poll(() => paused(page), { timeout: 60_000 }).toBeNull();
        await expect.poll(() => reported(page), { timeout: 30_000 }).toEqual(['sections/intro.tex: \\foobarbaz is not defined here']);
    });

    test('a device with little memory runs no probe worker, and says checking is paused', async ({ page }) => {
        // Chromium's own figure, as a device with 2 GiB would give it, in the frame too.
        await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => 2 }));
        const probeWorkers: string[] = [];
        page.on('worker', w => {
            if (w.url().includes('latex-probe-worker')) probeWorkers.push(w.url());
        });
        await openDemo(page);
        await expect.poll(() => languageServer(page, 'latex'), { timeout: 60_000 }).toMatchObject({ status: 'ready' });
        await expect(page.locator('.pv-checking[data-checking="device"]')).toBeVisible({ timeout: 30_000 });
        await typeAt(page, 'sections/intro.tex', 18, 'Quokkas \\foobarbaz{} agree.');
        await page.waitForTimeout(5000);
        expect(await reported(page)).toEqual([]);
        expect(probeWorkers).toEqual([]);
    });

    test('a XeLaTeX paper gets no report, and says checking is paused', async ({ page }) => {
        await openPaper(
            page,
            { 'main.tex': '\\documentclass{article}\n\\usepackage{fontspec}\n\\begin{document}\nQuokkas \\foobarbaz{} agree.\n\\end{document}\n' },
            { format: 'latex', engine: 'xelatex', root: 'main.tex' },
        );
        await page.waitForFunction(() => Reflect.get(window, '__papersTest') !== undefined, null, { timeout: 30_000 });
        await expect.poll(() => languageServer(page, 'latex'), { timeout: 60_000 }).toMatchObject({ status: 'ready' });
        await expect(page.locator('.pv-checking[data-checking="engine"]')).toBeVisible({ timeout: 30_000 });
        await page.waitForTimeout(5000);
        expect(await reported(page)).toEqual([]);
    });
});

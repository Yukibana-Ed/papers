import { expect, test, type Page } from '@playwright/test';
import { caretAt, languageServer, openDemo, sessionText, state } from './helpers.ts';

/** Go to definition, links and find references from the LaTeX language server in the content frame, rename from the
 *  editor itself. The demo cites becker2019 and hattie2007 from sections/intro.tex; their entries are in refs.bib. */

/** Opens the demo and waits for the LaTeX language server. */
async function ready(page: Page): Promise<void> {
    await openDemo(page);
    await expect.poll(() => languageServer(page, 'latex'), { timeout: 60_000 }).toMatchObject({ status: 'ready' });
}

/** Puts the caret inside `word` in `file`. */
async function caretIn(page: Page, file: string, word: string): Promise<void> {
    const before = (await sessionText(page, file)).split(word)[0] ?? '';
    const lines = before.split('\n');
    await caretAt(page, file, lines.length, (lines.at(-1) ?? '').length + 3);
}

/** Types `text` in `file` at (`line`, `column`). */
async function typeAt(page: Page, file: string, line: number, column: number, text: string): Promise<void> {
    await caretAt(page, file, line, column);
    await page.keyboard.type(text);
}

/** The latex server's problems, by file: present once it has reported on a file, even with nothing. */
async function reported(page: Page): Promise<Record<string, readonly unknown[]> | null> {
    return page.evaluate(
        () =>
            (Reflect.get(window, '__papersTest') as { session: { languageProblems: Record<string, Record<string, readonly unknown[]>> } }).session.languageProblems['latex'] ??
            null,
    );
}

test.describe('LaTeX navigation', () => {
    test('go to definition opens the bibliography at the entry', async ({ page }) => {
        await ready(page);
        await caretIn(page, 'sections/intro.tex', 'becker2019');
        await page.keyboard.press('F12');
        await expect.poll(async () => (await state(page)).shown.startsWith('@inproceedings{becker2019,')).toBe(true);
        expect((await state(page)).caret?.line).toBe(1);
    });

    test('go to definition finds a \\label and a \\newcommand in other files', async ({ page }) => {
        await ready(page);
        await typeAt(page, 'paper.tex', 7, 1, '\\newcommand{\\passtime}{t_{\\text{pass}}}\n');
        await typeAt(page, 'sections/intro.tex', 1, 23, '\\label{sec:intro}');
        await typeAt(page, 'sections/results.tex', 1, 18, ' See \\ref{sec:intro} for \\passtime.');
        await caretIn(page, 'sections/results.tex', 'sec:intro');
        await page.keyboard.press('F12');
        await expect.poll(async () => (await state(page)).shown.startsWith('\\section{Introduction}\\label{sec:intro}')).toBe(true);
        expect((await state(page)).caret?.line).toBe(1);
        await caretIn(page, 'sections/results.tex', '\\passtime');
        await page.keyboard.press('F12');
        await expect.poll(async () => (await state(page)).shown.startsWith('\\documentclass')).toBe(true);
        expect((await state(page)).caret?.line).toBe(7);
    });

    test('Ctrl+click on an included file’s path opens it', async ({ page }) => {
        await ready(page);
        await caretAt(page, 'paper.tex', 23, 1);
        const line = page.locator('.view-line', { hasText: '\\input{sections/method}' });
        await expect(line).toBeVisible();
        // The link is the path: the middle of `\input{sections/method}` is in it.
        // The line is drawn again as the editor settles: its box is the one it has once it stays.
        const seen: { box: { x: number; y: number; width: number; height: number } | null } = { box: null };
        await expect.poll(async () => (seen.box = await line.locator(':scope > span').boundingBox()) !== null).toBe(true);
        const box = seen.box;
        if (!box) throw new Error('no line box');
        const x = box.x + (box.width * 14) / '\\input{sections/method}'.length;
        await page.mouse.move(x, box.y + box.height / 2);
        await page.keyboard.down('Control');
        await expect(page.locator('.detected-link-active')).toBeVisible();
        await page.mouse.click(x, box.y + box.height / 2);
        await page.keyboard.up('Control');
        await expect.poll(async () => (await state(page)).shown.startsWith('\\section{Method}')).toBe(true);
    });

    test('find references lists the citations in every file and the entry', async ({ page }) => {
        await ready(page);
        await typeAt(page, 'sections/results.tex', 1, 18, ' As \\cite{hattie2007} found.');
        await caretIn(page, 'sections/intro.tex', 'hattie2007');
        await page.keyboard.press('Shift+F12');
        const peek = page.locator('.peekview-widget');
        await expect(peek).toBeVisible();
        await expect(peek.locator('.head')).toContainText('References (3)');
        await expect(peek.locator('.ref-tree')).toContainText('refs.bib');
        await expect(peek.locator('.ref-tree')).toContainText('results.tex');
    });

    test('only a citation key in no database is reported, with the nearest key as its quick fix', async ({ page }) => {
        await ready(page);
        await typeAt(page, 'sections/intro.tex', 18, 1, '\n\\nosuchcommand \\frac{1} \\ref{nolabel} \\cite{nokey} \\cite{hatie2007}');
        await expect
            .poll(
                async () =>
                    Object.values((await reported(page)) ?? {})
                        .flat()
                        .map(d => (d as { message: string }).message),
                { timeout: 20_000 },
            )
            .toEqual(['nokey is not in refs.bib', 'hatie2007 is not in refs.bib']);
        await caretIn(page, 'sections/intro.tex', 'hatie2007');
        await page.keyboard.press('Control+Period');
        await expect(page.locator('.action-widget').first()).toContainText('Replace with hattie2007');
        await page.keyboard.press('Enter');
        await expect.poll(() => sessionText(page, 'sections/intro.tex')).toContain('\\cite{hattie2007}');
    });

    test('a build’s unknown command gets the nearest command as its quick fix', async ({ page }) => {
        await page.goto('/demo?test-frame');
        await page.waitForFunction(() => Reflect.get(window, '__papersTest') !== undefined, null, { timeout: 30_000 });
        await expect.poll(() => languageServer(page, 'latex'), { timeout: 60_000 }).toMatchObject({ status: 'ready' });
        await typeAt(page, 'sections/intro.tex', 18, 1, '\n\\secton{Aims}');
        const built = {
            type: 'built',
            ok: false,
            pages: 2,
            ms: 90,
            diagnostics: [{ file: 'sections/intro.tex', line: 19, severity: 'error', message: 'Undefined control sequence.', excerpt: 'l.19 \\secton' }],
            log: '! Undefined control sequence.\nl.19 \\secton',
        };
        await page.evaluate(m => (window as unknown as { papersTestFrame: (m: unknown) => void }).papersTestFrame(m), built);
        await caretAt(page, 'sections/intro.tex', 19, 3);
        await expect(async () => {
            await page.keyboard.press('Escape');
            await page.keyboard.press('Control+Period');
            await expect(page.locator('.action-widget').first()).toContainText('Replace with \\section', { timeout: 2000 });
        }).toPass({ timeout: 20_000 });
        await page.keyboard.press('Enter');
        await expect.poll(() => sessionText(page, 'sections/intro.tex')).toContain('\n\\section{Aims}');
    });

    test('rename changes the key where it is cited and in the bibliography', async ({ page }) => {
        await openDemo(page);
        await caretIn(page, 'sections/intro.tex', 'becker2019');
        await page.keyboard.press('F2');
        const input = page.locator('.rename-box input');
        await expect(input).toHaveValue('becker2019');
        await input.fill('becker19');
        await page.keyboard.press('Enter');
        await expect.poll(() => sessionText(page, 'sections/intro.tex')).toContain('\\cite{becker19}');
        await expect.poll(() => sessionText(page, 'refs.bib')).toContain('@inproceedings{becker19,');
        expect(await sessionText(page, 'refs.bib')).not.toContain('becker2019');
    });

    test('rename is refused on plain text', async ({ page }) => {
        await openDemo(page);
        await caretIn(page, 'sections/intro.tex', 'student');
        await page.keyboard.press('F2');
        await expect(page.locator('.rename-box input')).toBeHidden();
        await expect(page.locator('.monaco-editor-overlaymessage')).toContainText('Nothing to rename here');
    });
});

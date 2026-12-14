import { expect, test, type FrameLocator, type Page } from '@playwright/test';
import { state } from '../editor/helpers.ts';
import { openComments, openDemo } from '../support.ts';

/** Words picked in the preview reach the source exactly, and comments on words are marked on those words: with the
 *  real TeX engine, on the demo's introduction (sections/intro.tex). */

async function preview(page: Page): Promise<FrameLocator> {
    await openDemo(page);
    const frame = page.frameLocator('iframe.pv-frame');
    await expect(frame.locator('.pv-page .textLayer span[data-run]').first()).toBeVisible({ timeout: 170_000 });
    // The sync to the word reads the document's text once the pages are laid out.
    await expect(page.locator('.pv-spin')).toHaveCount(0, { timeout: 120_000 });
    await expect(frame.locator('.pv-pages[data-sync]')).toBeAttached({ timeout: 60_000 });
    return frame;
}

type Box = { x: number; y: number; width: number; height: number };

/** The viewport box of the `nth` occurrence of `text` in the text run (a typeset line) that contains `inRun`. */
async function textBox(page: Page, frame: FrameLocator, inRun: string, text: string, nth = 0): Promise<Box> {
    const iframe = await page.locator('iframe.pv-frame').boundingBox();
    if (iframe === null) throw new Error('no frame');
    const r = await frame
        .locator('.textLayer span[data-run]', { hasText: inRun })
        .first()
        .evaluate(
            (span, [t, n]) => {
                const data = span.textContent ?? '';
                let i = -1;
                for (let k = 0; k <= n; k++) i = data.indexOf(t, i + 1);
                if (i < 0) throw new Error(`"${t}" not in the run`);
                // A run's text may be in blocks of its own, laid out on its glyphs: the node and offset of a place in it.
                const placeAt = (k: number, end: boolean): [Node, number] => {
                    const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
                    let seen = 0;
                    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                        const length = node.textContent?.length ?? 0;
                        if (k < seen + length || (end && k === seen + length)) return [node, k - seen];
                        seen += length;
                    }
                    throw new Error('past the run');
                };
                const range = document.createRange();
                range.setStart(...placeAt(i, false));
                range.setEnd(...placeAt(i + t.length, true));
                const b = range.getBoundingClientRect();
                return { x: b.left, y: b.top, width: b.width, height: b.height };
            },
            [text, nth] as const,
        );
    return { ...r, x: r.x + iframe.x, y: r.y + iframe.y };
}

/** The text selected in the source editor: what a selection made in the preview becomes there. */
async function selectedInSource(page: Page): Promise<string> {
    return (await state(page)).selection;
}

test.describe('words picked in the preview', () => {
    test.skip(!process.env['E2E_ENGINE'], 'needs the TeX engine (E2E_ENGINE=1)');

    // [the run (typeset line) it is in, the word, which occurrence in the run]
    const cases: [string, string, string, number][] = [
        ['a short word', 'where most of them', 'of', 0],
        ['a word with a ligature (fi)', 'Learning to program', 'first', 0],
        ['a word before a full stop', 'where most of them', 'struggle', 0],
        ['the first word of a line', 'where most of them', 'where', 0],
        ['the last word of a line', 'Learning to program', 'are', 0],
    ];
    for (const [what, run, word, nth] of cases) {
        test(`a double click on ${what} selects exactly that word in the source`, async ({ page }) => {
            const frame = await preview(page);
            const b = await textBox(page, frame, run, word, nth);
            await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2);
            // The preview selects the word without the space after it, and the editor mirrors exactly the word.
            await expect.poll(() => frame.locator('body').evaluate(() => window.getSelection()?.toString() ?? '')).toBe(word);
            await expect.poll(() => selectedInSource(page)).toBe(word);
        });
    }

    test('with a word selected, the keys move the selection as in an editor, and the source follows', async ({ page }) => {
        const frame = await preview(page);
        // Exactly, spaces at the ends too: a step by a word leaves the selection tight on its words.
        const selected = (): Promise<string> => frame.locator('body').evaluate(() => window.getSelection()?.toString() ?? '');
        const b = await textBox(page, frame, 'where most of them', 'most');
        await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2);
        await expect.poll(selected).toBe('most');
        // By a word with Ctrl+Shift, again and again, by a character with Shift.
        await page.keyboard.press('Control+Shift+ArrowRight');
        await expect.poll(selected).toBe('most of');
        await expect.poll(() => selectedInSource(page)).toBe('most of');
        await page.keyboard.press('Control+Shift+ArrowRight');
        await expect.poll(selected).toBe('most of them');
        await page.keyboard.press('Control+Shift+ArrowRight');
        await page.keyboard.press('Control+Shift+ArrowRight');
        await expect.poll(async () => (await selected()).split(/\s+/).length).toBe(5);
        expect((await selected()).startsWith('most of them ')).toBe(true);
        expect(await selected()).toMatch(/\p{L}$/u);
        await page.keyboard.press('Control+Shift+ArrowLeft');
        await page.keyboard.press('Control+Shift+ArrowLeft');
        await expect.poll(selected).toBe('most of them');
        await page.keyboard.press('Control+Shift+ArrowLeft');
        await expect.poll(selected).toBe('most of');
        await page.keyboard.press('Shift+ArrowLeft');
        await expect.poll(selected).toBe('most o');
        await expect.poll(() => selectedInSource(page)).toBe('most o');
        // Ctrl alone: the next word, then the one before it.
        await page.keyboard.press('Control+ArrowRight');
        await expect.poll(selected).toBe('them');
        await expect.poll(() => selectedInSource(page)).toBe('them');
        await page.keyboard.press('Control+ArrowLeft');
        await expect.poll(selected).toBe('of');
        await expect.poll(() => selectedInSource(page)).toBe('of');
        // Back past where the selection started: it goes over to the words before, and on.
        await page.keyboard.press('Control+Shift+ArrowLeft');
        await page.keyboard.press('Control+Shift+ArrowLeft');
        await expect.poll(selected).toBe('where most of');
    });

    test('the full stop at the end of a selection is selected on the other side too', async ({ page }) => {
        const frame = await preview(page);
        // From the preview: the word, then the full stop after it.
        const b = await textBox(page, frame, 'where most of them', 'struggle');
        await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2);
        await expect.poll(() => selectedInSource(page)).toBe('struggle');
        await page.keyboard.press('Shift+ArrowRight');
        await expect.poll(() => selectedInSource(page)).toBe('struggle.');

        // From the source: the preview's mirror runs over the full stop.
        await page.locator('.monaco-editor .view-lines').getByText('where most of them struggle.').click();
        await page.keyboard.press('End');
        for (let i = 0; i < 'struggle.'.length; i++) await page.keyboard.press('Shift+ArrowLeft');
        await expect.poll(() => selectedInSource(page)).toBe('struggle.');
        const dot = await textBox(page, frame, 'where most of them', 'struggle.');
        const right = (): Promise<number> => frame.locator('.pv-hl-mirror').evaluateAll(els => Math.max(...els.map(e => e.getBoundingClientRect().right)));
        const frameX = (await page.locator('iframe.pv-frame').boundingBox())?.x ?? 0;
        await expect.poll(async () => (await right()) + frameX).toBeGreaterThan(dot.x + dot.width - 1);
    });

    test('a selection follows its words when the preview is zoomed, fitted or its pane resized', async ({ page }) => {
        const frame = await preview(page);
        const selected = (): Promise<string> => frame.locator('body').evaluate(() => (window.getSelection()?.toString() ?? '').trim());
        const b = await textBox(page, frame, 'where most of them', 'most');
        await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2);
        await expect.poll(selected).toBe('most');
        await expect.poll(() => selectedInSource(page)).toBe('most');
        /** How far the highlight is from the word, in pixels: the larger of the offsets of its left and right edges. */
        const off = async (): Promise<number> => {
            const word = await textBox(page, frame, 'where most of them', 'most');
            const rect = await frame.locator('.pv-sel-rect').first().boundingBox();
            if (rect === null) return Infinity;
            return Math.max(Math.abs(rect.x - word.x), Math.abs(rect.x + rect.width - word.x - word.width));
        };
        const scale = (): Promise<number> =>
            frame
                .locator('.pv-page')
                .first()
                .evaluate(el => Number(el.style.getPropertyValue('--scale-factor')));
        const steps: (() => Promise<void>)[] = [
            () => page.locator('.zoom-n + button').click(),
            // A scale of its own stays when the pane is resized; a fit follows the pane.
            async () => {
                await page.locator('button.zoom-n').click();
                await page.locator('.pop-zoom').getByRole('button', { name: 'Fit width' }).click();
            },
            () => page.setViewportSize({ width: 1000, height: 700 }),
        ];
        for (const step of steps) {
            const before = await scale();
            await step();
            await expect.poll(scale).not.toBe(before);
            // Right away on the scaled text, and still once the page is drawn again at the new scale.
            await expect.poll(off).toBeLessThan(1.5);
            await expect(frame.locator(`.pv-page canvas`).first()).toHaveJSProperty('isConnected', true);
            await page.waitForTimeout(600);
            expect(await off()).toBeLessThan(1.5);
            expect(await selected()).toBe('most');
            expect(await selectedInSource(page)).toBe('most');
            await expect(frame.locator('.pv-sel-rect')).toHaveCount(1);
        }
        // The keys still move it: the selection is in the text drawn now.
        await page.locator('iframe.pv-frame').focus();
        await page.keyboard.press('Control+Shift+ArrowRight');
        await expect.poll(selected).toBe('most of');
    });

    test('a double click on a word hyphenated across lines selects the whole word in the source', async ({ page }) => {
        const frame = await preview(page);
        // Long words at the end of the introduction, so that TeX breaks one across lines.
        const long = 'Internationalization characteristically overcompensates uncharacteristically incomprehensibilities';
        await page.locator('.monaco-editor .view-lines').getByText('problem in mind.').click();
        await page.keyboard.press('End');
        await page.keyboard.type(` ${long} ${long}.`);
        const broken = frame
            .locator('.textLayer span[data-run]')
            .filter({ hasText: /[a-z]-$/ })
            .filter({ hasNotText: 'reflection' })
            .first();
        await expect(broken).toBeAttached({ timeout: 60_000 });
        const text = (await broken.textContent()) ?? '';
        const part = /(\w+)-$/.exec(text)?.[1] ?? '';
        const word = long.split(' ').find(w => w.toLowerCase().startsWith(part.toLowerCase())) ?? '';
        expect(word).not.toBe('');
        const b = await textBox(page, frame, text, `${part}-`);
        await page.mouse.dblclick(b.x + 2, b.y + b.height / 2);
        await expect.poll(() => selectedInSource(page)).toBe(word);
    });

    test('a comment on two words is marked on those words, not their line', async ({ page }) => {
        const frame = await preview(page);
        await openComments(page);
        // The panel narrows the preview, which lays its pages out again at the new scale: measure once that is done.
        await expect(page.locator('.pv-spin')).toHaveCount(0, { timeout: 60_000 });
        let words = await textBox(page, frame, 'where most of them', 'most of');
        for (let i = 0; i < 20; i++) {
            await page.waitForTimeout(500);
            const again = await textBox(page, frame, 'where most of them', 'most of');
            const same = Math.abs(again.x - words.x) < 0.5 && Math.abs(again.width - words.width) < 0.5;
            words = again;
            if (same) break;
        }
        // "most of" from the preview: a drag over the two words, then a comment typed into the box under them.
        const line = await frame
            .locator('.textLayer span[data-run]', { hasText: 'where most of them' })
            .first()
            .evaluate(el => el.getBoundingClientRect().width);
        await page.mouse.move(words.x + 1, words.y + words.height / 2);
        await page.mouse.down();
        // To the middle of the space after "of": a selection's blank ends are left out of the comment's anchor.
        await page.mouse.move(words.x + words.width + 2, words.y + words.height / 2, { steps: 8 });
        await page.mouse.up();
        // Typing goes into the comment box under the selection.
        await expect(page.locator('.comment-box')).toBeVisible();
        await page.keyboard.type('Which ones?', { delay: 60 });
        await page.keyboard.press('Control+Enter');
        // Posted, it is the current thread in the open panel, scrolled to.
        await expect(page.locator('.cm-card.is-active', { hasText: 'Which ones?' })).toBeInViewport();
        // The new mark: the one over these words, where they are now (opening the thread scrolls the preview to it). It
        // spans them within a few pixels, and is far narrower than the line.
        await page.waitForTimeout(1000);
        words = await textBox(page, frame, 'where most of them', 'most of');
        const iframe = await page.locator('iframe.pv-frame').boundingBox();
        const x = words.x - (iframe?.x ?? 0);
        const y = words.y - (iframe?.y ?? 0);
        const mark = await frame.locator('.pv-hl-comment, .pv-hl-active').evaluateAll(
            (els, [left, top]) =>
                els
                    .map(e => e.getBoundingClientRect())
                    .find(r => Math.abs(r.top + r.height / 2 - top) < 10 && r.left < left + 20 && r.right > left)
                    ?.toJSON() as { left: number; right: number } | undefined,
            [x, y + words.height / 2] as const,
        );
        expect(mark).toBeDefined();
        if (mark === undefined) return;
        expect(Math.abs(mark.left - x)).toBeLessThan(5);
        expect(Math.abs(mark.right - (x + words.width))).toBeLessThan(5);
        expect(mark.right - mark.left).toBeLessThan(line / 4);
    });
});

import { expect, test, type FrameLocator, type Page } from '@playwright/test';
import { openTypstPaper } from '../typst-paper.ts';

/** The preview's page field and zoom readout: the field shows the page in view and goes to a page typed into it; the
 *  readout changes in steps of 1% with the wheel over it or dragged up and down, and a click on it offers the fits.
 *  Zoomed far in, the part of a page in view is drawn at the screen's density over the page. */

test.skip(!process.env['E2E_ENGINE'], 'needs the Typst compiler');

const PAGES = Array.from({ length: 4 }, (_, i) => `= Part ${i + 1}\n\nThe text of part ${i + 1}.`).join('\n#pagebreak()\n');

async function preview(page: Page): Promise<FrameLocator> {
    await openTypstPaper(page, { 'main.typ': PAGES });
    const frame = page.frameLocator('iframe.pv-frame');
    await expect(frame.locator('.pv-page')).toHaveCount(4, { timeout: 150_000 });
    await expect(frame.locator('.textLayer span', { hasText: 'Part 1' }).first()).toBeAttached({ timeout: 60_000 });
    return frame;
}

const scaleOf = (frame: FrameLocator): Promise<number> =>
    frame
        .locator('.pv-page')
        .first()
        .evaluate(el => Number(getComputedStyle(el).getPropertyValue('--scale-factor')));

test('the page field shows the page in view and goes to the page typed into it', async ({ page }) => {
    test.setTimeout(240_000);
    const frame = await preview(page);
    const field = page.getByRole('textbox', { name: 'Page' });
    await expect(field).toHaveValue('1');
    await expect(page.locator('.pv-pages-n')).toHaveText('/ 4');
    /** How far the top of page `n` is below the top of the view, in CSS pixels. */
    const topOf = (n: number): Promise<number> =>
        frame.locator(`.pv-page[data-page="${n}"]`).evaluate(el => el.getBoundingClientRect().top - (el.closest('.pv-scroll')?.getBoundingClientRect().top ?? 0));

    await field.fill('3');
    await field.press('Enter');
    await expect.poll(() => topOf(3)).toBeLessThan(20);
    expect(await topOf(3)).toBeGreaterThanOrEqual(0);
    await expect(field).toHaveValue('3');
    await field.press('ArrowDown');
    await expect(field).toHaveValue('4');

    // Scrolled back to the top, the field follows; a page past the last goes to the last.
    await frame.locator('.pv-scroll').evaluate(el => el.scrollTo({ top: 0, behavior: 'instant' }));
    await expect(field).toHaveValue('1');
    await field.fill('99');
    await field.press('Enter');
    await expect(field).toHaveValue('4');
    // Something that is no page changes nothing, and Escape gives the typing up.
    await field.fill('x');
    await field.press('Escape');
    await expect(field).toHaveValue('4');
});

test('the zoom readout steps by 1% with the wheel and a drag, and a click offers fit page, fit width and 100%', async ({ page }) => {
    test.setTimeout(240_000);
    const frame = await preview(page);
    const readout = page.locator('button.zoom-n');
    const percent = async (): Promise<number> => Number(((await readout.textContent()) ?? '').replace('%', ''));
    expect(await readout.evaluate(el => getComputedStyle(el).cursor)).toBe('ns-resize');

    // The wheel: a notch is 1%, from the shown percent rounded.
    const start = await percent();
    const box = await readout.boundingBox();
    if (box === null) throw new Error('no readout');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -100);
    await expect.poll(percent).toBe(start + 1);
    await page.mouse.wheel(0, -100);
    await page.mouse.wheel(0, -100);
    await expect.poll(percent).toBe(start + 3);
    await page.mouse.wheel(0, 100);
    await expect.poll(percent).toBe(start + 2);
    await expect.poll(() => scaleOf(frame)).toBeCloseTo((start + 2) / 100, 3);

    // A drag: up is larger, 1% for every 2 pixels, and it opens nothing.
    const from = await percent();
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 20, { steps: 5 });
    await page.mouse.up();
    await expect.poll(percent).toBe(from + 10);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 10, { steps: 5 });
    await page.mouse.up();
    await expect.poll(percent).toBe(from + 5);
    await expect(page.locator('.pop-zoom')).toHaveCount(0);

    // A click offers the fits.
    await readout.click();
    const menu = page.locator('.pop-zoom');
    await expect(menu.locator('button')).toHaveText(['Fit page', 'Fit width', '100%']);
    await menu.getByRole('button', { name: '100%' }).click();
    await expect(menu).toHaveCount(0);
    await expect.poll(percent).toBe(100);
    await expect.poll(() => scaleOf(frame)).toBeCloseTo(1, 3);

    await readout.click();
    await menu.getByRole('button', { name: 'Fit page' }).click();
    // The page in view is whole in the pane.
    await expect
        .poll(() =>
            frame.locator('.pv-scroll').evaluate(el => {
                const view = el.getBoundingClientRect();
                return [...el.querySelectorAll('.pv-page')].some(p => {
                    const r = p.getBoundingClientRect();
                    return r.top >= view.top - 1 && r.bottom <= view.bottom + 1 && r.height > view.height * 0.8;
                });
            }),
        )
        .toBe(true);

    await readout.click();
    await menu.getByRole('button', { name: 'Fit width' }).click();
    await expect.poll(() => frame.locator('.pv-scroll').evaluate(el => (el.querySelector('.pv-page')?.getBoundingClientRect().width ?? 0) / el.clientWidth)).toBeGreaterThan(0.85);
    // Fit width is marked as the zoom chosen.
    await readout.click();
    await expect(menu.locator('.is-current')).toHaveText('Fit width');
    await page.keyboard.press('Escape');
});

test('zoomed far in, the part of the page in view is drawn at the screen density over the page', async ({ page }) => {
    test.setTimeout(240_000);
    const frame = await preview(page);
    const readout = page.locator('button.zoom-n');
    // 800%: dragged far up from the readout.
    const box = await readout.boundingBox();
    if (box === null) throw new Error('no readout');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y - 1600, { steps: 10 });
    await page.mouse.up();
    await expect(readout).toHaveText('800%');
    const detail = frame.locator('.pv-page canvas.pv-detail').first();
    await expect(detail).toBeAttached({ timeout: 20_000 });
    // As many canvas pixels as screen pixels across, while the page's own canvas has fewer.
    const density = await detail.evaluate(el => {
        const c = el as HTMLCanvasElement;
        const base = c.parentElement?.querySelector('canvas:not(.pv-detail)') as HTMLCanvasElement | null;
        return { detail: c.width / c.getBoundingClientRect().width, base: base === null ? 0 : base.width / base.getBoundingClientRect().width, dpr: devicePixelRatio };
    });
    expect(density.detail).toBeCloseTo(density.dpr, 1);
    expect(density.base).toBeLessThan(density.dpr * 0.99);
});

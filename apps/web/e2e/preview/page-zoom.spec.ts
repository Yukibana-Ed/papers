import { expect, test, type FrameLocator, type Page } from '@playwright/test';
import { openTypstPaper } from '../typst-paper.ts';

/** The preview's page field and zoom readout: the field shows the page in view and goes to a page typed into it or
 *  the next with the wheel over it; the readout changes in steps of 1% with the wheel over it or dragged up and down,
 *  and a click on it offers the fits.
 *  Zoomed far in, the part of a page in view is drawn at the screen's density over the page. */

test.skip(!process.env['E2E_ENGINE'], 'needs the Typst compiler');

const PAGES = Array.from({ length: 4 }, (_, i) => `= Part ${i + 1}\n\nThe text of part ${i + 1}.`).join('\n#pagebreak()\n');

async function preview(page: Page): Promise<FrameLocator> {
    await openTypstPaper(page, { 'main.typ': PAGES });
    const frame = page.frameLocator('iframe.pv-frame');
    await expect(frame.locator('.pv-page')).toHaveCount(4, { timeout: 150_000 });
    await expect(frame.locator('.textLayer span[data-run]', { hasText: 'Part 1' }).first()).toBeAttached({ timeout: 60_000 });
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

    // The wheel over the field: a notch up is the page before, down the page after, and the preview does not scroll.
    const box = await field.boundingBox();
    if (box === null) throw new Error('no field');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -100);
    await expect(field).toHaveValue('3');
    await page.mouse.wheel(0, -100);
    await page.mouse.wheel(0, -100);
    await expect(field).toHaveValue('1');
    await expect.poll(() => topOf(1)).toBeLessThan(20);
    await page.mouse.wheel(0, 100);
    await expect(field).toHaveValue('2');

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
    // The page in view is whole in the pane, and fills it edge to edge one way: as tall as the view, or as wide.
    const fill = (): Promise<{ height: number; width: number; across: number }> =>
        frame.locator('.pv-scroll').evaluate(el => {
            const first = el.querySelector('.pv-page')?.getBoundingClientRect();
            return { height: (first?.height ?? 0) - el.clientHeight, width: (first?.width ?? 0) - el.clientWidth, across: el.scrollWidth - el.clientWidth };
        });
    await expect
        .poll(async () => {
            const f = await fill();
            return Math.min(Math.abs(f.height), Math.abs(f.width));
        })
        .toBeLessThan(1);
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
    // As wide as the view, with nothing to scroll across.
    await expect.poll(async () => Math.abs((await fill()).width)).toBeLessThan(1);
    await expect.poll(async () => (await fill()).across).toBe(0);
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
    // As many canvas pixels as screen pixels across once the zoom has stopped (while it went on, the detail was drawn a
    // little denser), while the page's own canvas has fewer.
    // Null while the detail canvas is between two drawings: the one found has just been taken off the page.
    const density = (): Promise<{ detail: number; base: number; dpr: number } | null> =>
        frame
            .locator('.pv-page canvas.pv-detail')
            .first()
            .evaluate(el => {
                const c = el as HTMLCanvasElement;
                const base = c.parentElement?.querySelector<HTMLCanvasElement>('canvas:not(.pv-detail)') ?? null;
                if (base === null) return null;
                return { detail: c.width / c.getBoundingClientRect().width, base: base.width / base.getBoundingClientRect().width, dpr: devicePixelRatio };
            });
    await expect
        .poll(
            async () => {
                const d = await density();
                return d === null ? Number.NaN : d.detail / d.dpr;
            },
            { timeout: 20_000 },
        )
        .toBeCloseTo(1, 1);
    await expect
        .poll(async () => {
            const d = await density();
            return d === null ? Number.NaN : d.base / d.dpr;
        })
        .toBeLessThan(0.99);
});

test('a steady stream of steps over the zoom readout, a drag of it and Ctrl with + only ever zoom one way', async ({ page }) => {
    test.setTimeout(240_000);
    const frame = await preview(page);
    const readout = page.locator('button.zoom-n');
    const percent = async (): Promise<number> => Number(((await readout.textContent()) ?? '').replace('%', ''));
    const inFrame = page.frames().find(f => f.url().endsWith('/frame'));
    if (inFrame === undefined) throw new Error('no preview frame');
    /** Records the scale the pages show at every animation frame, until `stop`: laid out, or scaled by a zoom under
     *  way. */
    const record = (): Promise<void> =>
        inFrame.evaluate(() => {
            const w = window as unknown as { scales: number[]; stop: boolean };
            w.scales = [];
            w.stop = false;
            const tick = (): void => {
                const el = document.querySelector<HTMLElement>('.pv-page');
                if (el !== null) w.scales.push((el.getBoundingClientRect().width / el.offsetWidth) * Number(el.style.getPropertyValue('--scale-factor')));
                if (!w.stop) requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
        });
    const recorded = (): Promise<number[]> =>
        inFrame.evaluate(() => {
            const w = window as unknown as { scales: number[]; stop: boolean };
            w.stop = true;
            return w.scales;
        });
    /** The largest step against `up` between two frames. */
    const backwards = (scales: number[], up: boolean): number => Math.max(0, ...scales.slice(1).map((s, i) => (up ? (scales[i] ?? s) - s : s - (scales[i] ?? s))));

    // As in a browser with a screen: a frame's time is when the frame began, before the input handled in it (headless
    // Chromium gives the time of the call).
    await inFrame.evaluate(() => {
        const raf = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = cb => raf(t => cb(t - 16));
    });
    const box = await readout.boundingBox();
    if (box === null) throw new Error('no readout');
    const mid = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(mid.x, mid.y);
    const start = await percent();
    await record();
    for (let i = 0; i < 30; i++) {
        await page.mouse.wheel(0, -100);
        await page.waitForTimeout(4);
    }
    await expect.poll(percent).toBe(start + 30);
    await page.waitForTimeout(300);
    let scales = await recorded();
    expect(backwards(scales, true)).toBeLessThan(0.002);
    expect(scales.at(-1)).toBeCloseTo((start + 30) / 100, 3);

    // A steady drag down, in moves of 5% (each glides): smaller all the way.
    const from = await percent();
    await record();
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) {
        await page.mouse.move(mid.x, mid.y + i * 10);
        await page.waitForTimeout(30);
    }
    await page.mouse.up();
    await expect.poll(percent).toBe(from - 40);
    await page.waitForTimeout(300);
    scales = await recorded();
    expect(backwards(scales, false)).toBeLessThan(0.002);
    await expect.poll(() => scaleOf(frame)).toBeCloseTo((from - 40) / 100, 3);

    // Ctrl with + three times, each before the last has glided all the way: larger all the way.
    const keys = await percent();
    await frame.locator('.pv-scroll').focus();
    await record();
    for (let i = 0; i < 3; i++) {
        await page.keyboard.press('Control+Equal');
        await page.waitForTimeout(40);
    }
    await expect.poll(percent).toBe((Math.floor(keys / 10) + 3) * 10);
    await page.waitForTimeout(300);
    scales = await recorded();
    expect(backwards(scales, true)).toBeLessThan(0.002);
});

test('once the view rests, a zoom in shows the part in view as sharp as the screen from its first frame', async ({ page }) => {
    test.setTimeout(240_000);
    await preview(page);
    const inFrame = page.frames().find(f => f.url().endsWith('/frame'));
    if (inFrame === undefined) throw new Error('no preview frame');
    // The view rests: the part in view is drawn ahead (twice the screen's density, waiting hidden).
    await expect.poll(() => inFrame.evaluate(() => document.querySelectorAll('.pv-page > canvas.pv-reserve').length)).toBeGreaterThan(0);
    // A pinch in by half again in one frame; in the next, the canvas shown under the middle of the view (the topmost
    // there, as the page is scaled) has a pixel for each of the screen's.
    const density = await inFrame.evaluate(
        () =>
            new Promise<number>(done => {
                const scroller = document.querySelector('.pv-scroll');
                if (scroller === null) throw new Error('no scroller');
                const at = scroller.getBoundingClientRect();
                const x = at.left + at.width / 2;
                const y = at.top + at.height / 3;
                scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 * Math.log(1.5), ctrlKey: true, clientX: x, clientY: y, bubbles: true, cancelable: true }));
                requestAnimationFrame(() =>
                    requestAnimationFrame(() => {
                        const shown = [...document.querySelectorAll<HTMLCanvasElement>('.pv-page > canvas')].filter(c => {
                            const r = c.getBoundingClientRect();
                            return getComputedStyle(c).visibility !== 'hidden' && r.left <= x && r.right >= x && r.top <= y && r.bottom >= y;
                        });
                        const top = shown.at(-1);
                        if (top === undefined) throw new Error('no canvas under the middle');
                        done(top.width / (top.getBoundingClientRect().width * devicePixelRatio));
                    }),
                );
            }),
    );
    expect(density).toBeGreaterThan(0.99);
});

test('through a fast pinch and after it, the gap between pages stays the same and nothing moves once it stops', async ({ page }) => {
    test.setTimeout(240_000);
    await preview(page);
    const inFrame = page.frames().find(f => f.url().endsWith('/frame'));
    if (inFrame === undefined) throw new Error('no preview frame');
    // Out to a third and back in to three times, one Ctrl+wheel a frame as a touchpad sends them, about a point left
    // of the middle (where the pages, narrower than the view zooming out, are kept in its middle); then a still
    // second. Each frame: the first two pages in view, their left edge, top, width and the gap between them.
    const frames = await inFrame.evaluate(
        () =>
            new Promise<number[][]>(done => {
                const scroller = document.querySelector('.pv-scroll');
                if (scroller === null) throw new Error('no scroller');
                const at = scroller.getBoundingClientRect();
                const x = at.left + at.width * 0.3;
                const y = at.top + at.height * 0.4;
                const out: number[][] = [];
                const steps = [...Array.from({ length: 20 }, () => 5.5), ...Array.from({ length: 30 }, () => -7.3)];
                let n = 0;
                const tick = (): void => {
                    const shown = [...document.querySelectorAll('.pv-page')].map(p => p.getBoundingClientRect()).filter(r => r.bottom > at.top && r.top < at.bottom);
                    const [a, b] = shown;
                    // The frame's number among those after the last step (else 0), the first page's edges, the gap.
                    if (a !== undefined) out.push([Math.max(0, n - steps.length), a.left, a.top, a.width, b === undefined ? Number.NaN : b.top - a.bottom]);
                    const step = steps[n++];
                    if (step !== undefined)
                        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: step, ctrlKey: true, clientX: x, clientY: y, bubbles: true, cancelable: true }));
                    if (n < steps.length + 60) requestAnimationFrame(tick);
                    else done(out);
                };
                requestAnimationFrame(tick);
            }),
    );
    expect(frames.length).toBeGreaterThan(60);
    const gaps = frames.map(f => f[4] ?? Number.NaN).filter(g => !Number.isNaN(g));
    // As the frame's styles have it, at every scale.
    expect(gaps.length).toBeGreaterThan(10);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(1);
    // Once the zoom stops, the pages stay where they are while it is laid out.
    const still = frames.filter(f => (f[0] ?? 0) > 1);
    expect(still.length).toBeGreaterThan(30);
    for (const [i, f] of still.entries()) {
        const before = still[i - 1];
        if (before === undefined) continue;
        expect(Math.abs((f[1] ?? 0) - (before[1] ?? 0))).toBeLessThan(1);
        expect(Math.abs((f[2] ?? 0) - (before[2] ?? 0))).toBeLessThan(1);
        expect(Math.abs((f[3] ?? 0) - (before[3] ?? 0))).toBeLessThan(1);
    }
});

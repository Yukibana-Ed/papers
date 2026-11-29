import { expect, test, type FrameLocator, type Page } from '@playwright/test';
import { state } from '../editor/helpers.ts';
import { CITATIONS } from '../fixtures/citations.ts';
import { openPaper } from '../typst-paper.ts';

/** Text selected in the preview selects its source in the editor, with the real TeX engine: across a citation, inside
 *  one, from one into a reference, and over words the source spells otherwise; dragged over the glyphs, from and to
 *  the middle of a word; and over the whole paper, a selection's source never holds a word outside the selection, and
 *  the text a selection holds is the text it is drawn over. */

async function preview(page: Page): Promise<FrameLocator> {
    await openPaper(page, CITATIONS, { format: 'latex', engine: 'pdflatex', root: 'main.tex' });
    const frame = page.frameLocator('iframe.pv-frame');
    // The finished build: the citations are names, not "(?)".
    await expect(frame.locator('.textLayer')).toContainText('Lowd and Meek', { timeout: 170_000 });
    await expect(frame.locator('.pv-pages[data-sync]')).toBeAttached({ timeout: 170_000 });
    return frame;
}

/** Selects the preview's text from the start of `from` to the end of `to` (each found in the text layer's text with
 *  any white space between its words, `to` after `from`). */
async function selectInPreview(frame: FrameLocator, from: string, to: string): Promise<void> {
    await frame.locator('body').evaluate(
        (_body, [a, b]) => {
            const chars: { node: Text; offset: number }[] = [];
            // A run's text may be in blocks of its own, laid out on its glyphs.
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                if (node instanceof Text && node.parentElement?.closest('.textLayer span[data-run]') != null) for (let i = 0; i < node.length; i++) chars.push({ node, offset: i });
            }
            const text = chars.map(c => c.node.data[c.offset] ?? '').join('');
            const pattern = (s: string): RegExp =>
                new RegExp(
                    s
                        .split(/\s+/)
                        .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                        .join('\\s*'),
                    'u',
                );
            const start = pattern(a ?? '').exec(text);
            if (start === null) throw new Error(`no "${a}" in ${text}`);
            const rest = text.slice(start.index);
            const end = pattern(b ?? '').exec(rest);
            if (end === null) throw new Error(`no "${b}" after "${a}"`);
            const first = chars[start.index];
            const last = chars[start.index + end.index + end[0].length - 1];
            if (first === undefined || last === undefined) throw new Error('no such characters');
            window.getSelection()?.setBaseAndExtent(first.node, first.offset, last.node, last.offset + 1);
        },
        [from, to],
    );
}

interface Glyph {
    page: number;
    x: number;
    y: number;
    width: number;
    height: number;
}

/** The viewport point a quarter of the width in from the `side` edge of the glyph of character `k` of the first word
 *  `text` of the page, scrolled into view. */
async function glyphPoint(page: Page, frame: FrameLocator, text: string, k: number, side: 'left' | 'right'): Promise<{ x: number; y: number }> {
    const iframe = await page.locator('iframe.pv-frame').boundingBox();
    if (iframe === null) throw new Error('no frame');
    const at = await frame.locator('body').evaluate(
        (_body, [t, i, edge]) => {
            const sync = Reflect.get(window, 'papersSync') as { words: { text: string; chars?: Glyph[] }[]; pages: { getViewport(o: { scale: number }): { width: number } }[] };
            const g = sync.words.find(w => w.text === t && w.chars !== undefined)?.chars?.[i];
            const pageEl = g === undefined ? null : document.querySelector(`.pv-page[data-page="${g.page}"]`);
            if (g === undefined || pageEl === null) throw new Error(`no glyph ${i} of "${t}"`);
            // The glyph itself in the middle of the view: a page may be taller than the view.
            const scroller = pageEl.closest('.pv-scroll');
            const placed = (): { r: DOMRect; scale: number } => {
                const r = pageEl.getBoundingClientRect();
                return { r, scale: r.width / (sync.pages[g.page - 1]?.getViewport({ scale: 1 }).width ?? r.width) };
            };
            const before = placed();
            const view = scroller?.getBoundingClientRect();
            if (scroller !== null && view !== undefined)
                scroller.scrollBy({ top: before.r.top + (g.y + g.height / 2) * before.scale - (view.top + view.height / 2), behavior: 'instant' });
            const { r, scale } = placed();
            return { x: r.left + (g.x + g.width * (edge === 'left' ? 0.25 : 0.75)) * scale, y: r.top + (g.y + g.height / 2) * scale };
        },
        [text, k, side] as const,
    );
    return { x: at.x + iframe.x, y: at.y + iframe.y };
}

test.describe('selecting in the preview selects the source', () => {
    test.skip(!process.env['E2E_ENGINE'], 'needs the TeX engine (E2E_ENGINE=1)');

    test('across a citation, inside one, into a reference, and over a word spelt otherwise', async ({ page }) => {
        const frame = await preview(page);
        const cases: [string, string, string][] = [
            // The report: from a word into the middle of a citation takes the citation, not another place.
            [
                'what a classifier',
                'Lowd and Me',
                'what a classifier\nor a similarity hash computes for a message: adding benign words against\nstatistical filters was described in 2005 as the good-word attack\n\\citep{lowd2005}',
            ],
            ['Lowd', 'Meek, 2005', '\\citep{lowd2005}'],
            ['Mirzaei', 'names', '\\citep{mirzaei2025,dalmiere2025}. Section~\\ref{sec:intro} names'],
            ['attack (Lowd', 'salt hidden', 'attack\n\\citep{lowd2005}, and salt hidden'],
            // Without T1 fonts the accent is a glyph and a text run of its own: "Erd˝" then "os".
            ['Erd', 'efficient', 'Erd\\H{o}s would find it efficient'],
        ];
        for (const [from, to, source] of cases) {
            await selectInPreview(frame, from, to);
            await expect.poll(async () => (await state(page)).selection, { message: `${from} … ${to}` }).toBe(source);
            await frame.locator('body').evaluate(() => window.getSelection()?.removeAllRanges());
        }
    });

    test('dragged over the glyphs, from and to the middle of a word', async ({ page }) => {
        const frame = await preview(page);
        const cases: [string, number, string, number, string][] = [
            // The report: "xel rat" selected "el rati", the text the page drew there being a character on.
            ['similarity', 2, 'computes', 3, 'milarity hash comp'],
            ['computes', 2, 'message', 4, 'mputes for a messa'],
            ['visible', 1, 'email', 2, 'isible in an HTML ema'],
            ['against', 2, 'against', 5, 'ains'],
        ];
        for (const [from, i, to, j, source] of cases) {
            const a = await glyphPoint(page, frame, from, i, 'left');
            const b = await glyphPoint(page, frame, to, j, 'right');
            await page.mouse.move(a.x, a.y);
            await page.mouse.down();
            await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
            await page.mouse.move(b.x, b.y, { steps: 4 });
            await page.mouse.up();
            await expect.poll(async () => (await state(page)).selection, { message: `${from}[${i}] … ${to}[${j}]` }).toBe(source);
            await frame.locator('body').evaluate(() => window.getSelection()?.removeAllRanges());
        }
    });

    test("every character of the text layer is drawn over its word's glyph", async ({ page }) => {
        const frame = await preview(page);
        const report = await frame.locator('body').evaluate(() => {
            interface Place {
                page: number;
                run: number;
                offset: number;
            }
            const sync = Reflect.get(window, 'papersSync') as {
                words: { text: string; parts: unknown[]; chars?: Glyph[]; at?: Place; last?: Place }[];
                pages: { getViewport(o: { scale: number }): { width: number } }[];
            };
            const off: string[] = [];
            let checked = 0;
            let worst = 0;
            for (const w of sync.words) {
                if (w.chars === undefined || w.at === undefined || w.last?.run !== w.at.run || w.parts.length !== 1) continue;
                const pageEl = document.querySelector(`.pv-page[data-page="${w.at.page}"]`);
                const span = pageEl?.querySelector(`.textLayer span[data-run="${w.at.run}"]`);
                if (pageEl === null || pageEl === undefined || span === null || span === undefined) continue;
                const r = pageEl.getBoundingClientRect();
                const scale = r.width / (sync.pages[w.at.page - 1]?.getViewport({ scale: 1 }).width ?? r.width);
                // The run's text, character by character, across the blocks it may be laid out in.
                const chars: { node: Text; offset: number }[] = [];
                const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
                for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) if (n instanceof Text) for (let i = 0; i < n.length; i++) chars.push({ node: n, offset: i });
                w.chars.forEach((g, i) => {
                    const c = chars[(w.at?.offset ?? 0) + i];
                    if (c === undefined) return;
                    const range = document.createRange();
                    range.setStart(c.node, c.offset);
                    range.setEnd(c.node, c.offset + 1);
                    const b = range.getBoundingClientRect();
                    const x = (b.left + b.width / 2 - r.left) / scale;
                    checked++;
                    worst = Math.max(worst, Math.abs(x - (g.x + g.width / 2)));
                    if (x < g.x || x > g.x + g.width) off.push(`${w.text}[${i}] at ${x.toFixed(2)}, its glyph ${g.x.toFixed(2)}–${(g.x + g.width).toFixed(2)}`);
                });
            }
            return { checked, off, worst };
        });
        expect(report.checked).toBeGreaterThan(400);
        // Before the runs were laid out on their glyphs, a tenth of the characters were outside them and some 6 pt off.
        expect(report.off.length, report.off.join('\n')).toBeLessThan(report.checked * 0.01);
        expect(report.worst).toBeLessThan(4);
    });

    test('over the whole paper, a selection holds the source of no word outside it', async ({ page }) => {
        const frame = await preview(page);
        const report = await frame.locator('body').evaluate(() => {
            interface Box {
                page: number;
                x: number;
                y: number;
                width: number;
                height: number;
            }
            interface Place {
                page: number;
                run: number;
                offset: number;
            }
            interface Range {
                file: string;
                start: { line: number; column: number };
                end: { line: number; column: number };
            }
            interface Maps {
                words: { text: string; parts: Box[]; chars?: Box[]; at?: Place; last?: Place }[];
                precise: {
                    selection(first: Place & { x: number; y: number }, last: Place & { x: number; y: number }): Range | null;
                    range(start: { file: string; line: number; column: number }, end: { file: string; line: number; column: number }): Box[] | null;
                };
            }
            const maps = Reflect.get(window, 'papersSync') as Maps;
            const words = maps.words.filter(w => w.at !== undefined && w.last !== undefined);
            const middle = (b: Box | undefined): { x: number; y: number } => (b === undefined ? { x: 0, y: 0 } : { x: b.x + b.width / 2, y: b.y + b.height / 2 });
            const inside = (b: Box, of: Box): boolean =>
                b.page === of.page && b.x >= of.x - 0.5 && b.x + b.width <= of.x + of.width + 0.5 && b.y + b.height / 2 >= of.y && b.y + b.height / 2 <= of.y + of.height;
            // A fixed walk over pairs of words, near and far apart.
            let seed = 7;
            const next = (n: number): number => {
                seed = (seed * 1103515245 + 12345) % 2147483648;
                return seed % n;
            };
            const bad: string[] = [];
            let mapped = 0;
            for (let k = 0; k < 600; k++) {
                const i = next(words.length);
                const j = Math.min(words.length - 1, i + (k % 3 === 0 ? next(words.length) : next(12)));
                const a = words[i];
                const b = words[j];
                if (a?.at === undefined || b?.last === undefined) continue;
                const r = maps.precise.selection({ ...a.at, ...middle(a.chars?.[0] ?? a.parts[0]) }, { ...b.last, ...middle(b.chars?.at(-1) ?? b.parts.at(-1)) });
                if (r === null) continue;
                mapped++;
                const boxes = maps.precise.range({ file: r.file, ...r.start }, { file: r.file, ...r.end }) ?? [];
                const own = words.slice(i, j + 1).flatMap(w => w.parts);
                for (const box of boxes) if (!own.some(o => inside(box, o))) bad.push(`${a.text}…${b.text} → ${JSON.stringify(r)} shows at ${JSON.stringify(box)}`);
            }
            return { mapped, bad };
        });
        expect(report.bad).toEqual([]);
        expect(report.mapped).toBeGreaterThan(400);
    });
});

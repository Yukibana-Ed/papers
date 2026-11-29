import { expect, test, type FrameLocator, type Page } from '@playwright/test';
import { state } from '../editor/helpers.ts';
import { CITATIONS } from '../fixtures/citations.ts';
import { openPaper } from '../typst-paper.ts';

/** Text selected in the preview selects its source in the editor, with the real TeX engine: across a citation, inside
 *  one, from one into a reference, and over words the source spells otherwise; and over the whole paper, a selection's
 *  source never holds a word outside the selection. */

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
            for (const span of document.querySelectorAll('.textLayer span[data-run]')) {
                const node = span.firstChild;
                if (node instanceof Text) for (let i = 0; i < node.length; i++) chars.push({ node, offset: i });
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

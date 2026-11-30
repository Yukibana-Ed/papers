import { expect, test, type FrameLocator, type Page } from '@playwright/test';
import { openPaper, openTypstPaper } from '../typst-paper.ts';

/** The document's own links in the preview, with the real engines: a hover shows what a link points to, a click on
 *  that preview or Ctrl+click on the link goes there and Alt+← comes back, a citation shows its entry with its DOI.
 *  A plain click on the link still goes to the source. */

const LATEX = {
    'main.tex': String.raw`\documentclass{article}
\usepackage{graphicx,amsmath}
\usepackage{hyperref}
\begin{document}
\tableofcontents
\section{Introduction}\label{sec:intro}
Read \hyperref[sec:method]{the method section}, see \autoref{fig:box}, Equation~\eqref{eq:e} and the classic book~\cite{knuth}.
\newpage
\section{Method}\label{sec:method}
The method starts with a sentence that is long enough to fill a line of the page, and then a second one.
\begin{equation}a^2+b^2=c^2\label{eq:e}\end{equation}
\begin{figure}[h]\centering\rule{4cm}{2.5cm}\caption{A black box}\label{fig:box}\end{figure}
\bibliographystyle{plain}\bibliography{refs}
\end{document}
`,
    'refs.bib': '@book{knuth, title={The {\\TeX}book}, author={Knuth, Donald E.}, year={1984}, publisher={Addison-Wesley}, doi={10.5555/1102013}}\n',
};

const TYPST = {
    'main.typ': `#set heading(numbering: "1.")
= Introduction <intro>
Read @method, see @box and the classic book @knuth.
#pagebreak()
= Method <method>
The method starts with a sentence that is long enough to fill a line of the page, and then a second one.
#figure(rect(width: 4cm, height: 2.5cm, fill: black), caption: [A black box]) <box>
#bibliography("refs.yml")
`,
    'refs.yml': 'knuth:\n  type: book\n  title: The TeXbook\n  author: Knuth, Donald E.\n  date: 1984\n  serial-number:\n    doi: 10.5555/1102013\n',
};

const SHOTS = process.env['LINK_SHOTS'];

async function ready(page: Page): Promise<FrameLocator> {
    const frame = page.frameLocator('iframe.pv-frame');
    await expect(frame.locator('.pv-page .textLayer span[data-run]').first()).toBeVisible({ timeout: 170_000 });
    await expect(frame.locator('.pv-pages[data-sync]')).toBeAttached({ timeout: 120_000 });
    return frame;
}

/** The middle, in the page's viewport, of `text` as the first text run with it shows it. */
async function at(page: Page, frame: FrameLocator, text: string): Promise<{ x: number; y: number }> {
    const iframe = await page.locator('iframe.pv-frame').boundingBox();
    if (iframe === null) throw new Error('no frame');
    const r = await frame
        .locator('.textLayer span[data-run]', { hasText: text })
        .first()
        .evaluate((span, t) => {
            const i = (span.textContent ?? '').indexOf(t);
            if (i < 0) throw new Error('text not in run');
            // A run's text may be in blocks of its own, laid out on its glyphs: the node and offset of a place in it.
            const placeAt = (k: number, end: boolean): [Node, number] => {
                const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
                let seen = 0;
                for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
                    const length = n.textContent?.length ?? 0;
                    if (k < seen + length || (end && k === seen + length)) return [n, k - seen];
                    seen += length;
                }
                throw new Error('past the run');
            };
            const range = document.createRange();
            range.setStart(...placeAt(i, false));
            range.setEnd(...placeAt(i + t.length, true));
            const b = range.getBoundingClientRect();
            return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
        }, text);
    return { x: r.x + iframe.x, y: r.y + iframe.y };
}

async function hover(page: Page, frame: FrameLocator, text: string): Promise<void> {
    await page.mouse.move(5, 5);
    await expect(frame.locator('.pv-link-card')).toBeHidden();
    // A later pass of the same build may still replace the pages (and their links): move again until it shows.
    await expect(async () => {
        const p = await at(page, frame, text);
        await page.mouse.move(p.x - 1, p.y);
        await page.mouse.move(p.x, p.y);
        await expect(frame.locator('.pv-link-card')).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 30_000 });
}

/** Moves the pointer from the link with `text` onto its shown card slowly, as a hand that takes its time does:
 *  over half a second on the way, longer than the card waits for a pointer that left the link. Passes when the card
 *  is still open once the pointer rests on it. */
async function glide(page: Page, frame: FrameLocator, text: string): Promise<void> {
    const from = await at(page, frame, text);
    const card = await frame.locator('.pv-link-card').boundingBox();
    if (card === null) throw new Error('no card');
    // Into the card near its top left corner: the far side of the card from the link when the card is pushed aside.
    const to = { x: card.x + Math.min(card.width / 2, 40), y: card.y + 8 };
    const steps = 30;
    for (let i = 1; i <= steps; i++) {
        await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
        await page.waitForTimeout(20);
    }
    await page.waitForTimeout(500);
    await expect(frame.locator('.pv-link-card')).toBeVisible();
}

async function shot(page: Page, frame: FrameLocator, name: string): Promise<void> {
    if (SHOTS === undefined) return;
    const card = await frame.locator('.pv-link-card').boundingBox();
    const iframe = await page.locator('iframe.pv-frame').boundingBox();
    if (card === null || iframe === null) return;
    // The card with the link above it.
    const top = Math.max(iframe.y, card.y - 60);
    await page.screenshot({ path: `${SHOTS}/${name}.png`, clip: { x: Math.max(0, card.x - 40), y: top, width: card.width + 80, height: card.y + card.height - top + 12 } });
}

async function check(page: Page, frame: FrameLocator, prefix: string, refs: { section: string; figure: string; citation: string; equation?: string }): Promise<void> {
    // A reference to a section: the beginning of the section, as large as on the page.
    await hover(page, frame, refs.section);
    await expect(frame.locator('.pv-link-preview .pv-link-pic')).toBeVisible();
    await glide(page, frame, refs.section);
    await expect(frame.locator('.pv-link-where')).toHaveCount(0);
    await shot(page, frame, `${prefix}-section`);

    // A figure: the float, picture and caption.
    await hover(page, frame, refs.figure);
    const pic = await frame.locator('.pv-link-pic').boundingBox();
    expect(pic?.height ?? 0).toBeGreaterThan(60);
    await shot(page, frame, `${prefix}-figure`);

    // An equation: the display.
    if (refs.equation !== undefined) {
        await hover(page, frame, refs.equation);
        await expect(frame.locator('.pv-link-pic')).toBeVisible();
        await shot(page, frame, `${prefix}-equation`);
    }

    // A citation: its entry only, with its DOI.
    await hover(page, frame, refs.citation);
    await expect(frame.locator('.pv-link-pic')).toHaveCount(0);
    await expect(frame.locator('.pv-entry-title')).toContainText('book');
    await expect(frame.locator('.pv-entry-open', { hasText: 'DOI 10.5555/1102013' })).toBeVisible();
    // The pointer can go onto the card, however slowly, and the card stays while it is there.
    await glide(page, frame, refs.citation);
    await expect(frame.locator('.pv-entry-open', { hasText: 'DOI 10.5555/1102013' })).toBeVisible();
    await shot(page, frame, `${prefix}-citation`);

    // A click on the preview goes there, and Alt+← comes back.
    const scroller = frame.locator('.pv-scroll');
    const before = await scroller.evaluate(el => el.scrollTop);
    await hover(page, frame, refs.section);
    await frame.locator('.pv-link-preview .pv-link-pic').click();
    await expect(frame.locator('.pv-flash')).toHaveCount(1);
    await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(before + 200);
    await page.keyboard.press('Alt+ArrowLeft');
    await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeLessThan(before + 20);

    // So does Ctrl+click on the link.
    const p = await at(page, frame, refs.section);
    await page.keyboard.down('Control');
    await page.mouse.click(p.x, p.y);
    await page.keyboard.up('Control');
    await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(before + 200);
    await page.keyboard.press('Alt+ArrowLeft');
    await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeLessThan(before + 20);
}

test.describe('links in the preview', () => {
    test.skip(!process.env['E2E_ENGINE'], 'needs the engines (E2E_ENGINE=1)');
    test.use({ deviceScaleFactor: SHOTS === undefined ? 1 : 2 });

    test('pdfLaTeX with hyperref', async ({ page }) => {
        await openPaper(page, LATEX, { format: 'latex', engine: 'pdflatex', root: 'main.tex' });
        const frame = await ready(page);
        // BibTeX and the passes after it have run once the citation reads [1].
        await expect(frame.locator('.textLayer span[data-run]', { hasText: '[1]' }).first()).toBeVisible({ timeout: 120_000 });
        await check(page, frame, 'latex', { section: 'method section', figure: 'Figure 1', citation: '[1]', equation: '(1)' });
    });

    test('Typst', async ({ page }) => {
        await openTypstPaper(page, TYPST);
        const frame = await ready(page);
        await check(page, frame, 'typst', { section: 'Section 2', figure: 'Figure 1', citation: '[1]' });
    });
});

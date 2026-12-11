import { expect, test, type Browser, type Page } from '@playwright/test';
import { makeRepo, signedInToFake } from './signed-in.ts';

const PAPER = [
    '\\documentclass[11pt]{article}',
    '\\usepackage[T1]{fontenc}',
    '\\usepackage{amsmath,amssymb,booktabs,graphicx,xcolor}',
    '\\usepackage{hyperref}',
    '\\begin{document}',
    '\\title{First build}\\author{Ada}\\maketitle',
    '\\section{Intro} Some \\textbf{bold}, \\emph{emphasis}, \\texttt{mono} and $\\sum_i x_i^2 = \\mathbb{R}$.',
    '\\begin{table}[h]\\centering\\begin{tabular}{ll}\\toprule a & b\\\\\\midrule c & d\\\\\\bottomrule\\end{tabular}\\end{table}',
    '\\end{document}',
    '',
].join('\n');

/** Opens `repo` in a browser profile of its own (nothing cached) and returns how long until the first page showed, and
 *  how many TeX Live files the engine fetched one at a time on the way. */
async function firstBuild(browser: Browser, repo: string): Promise<{ ms: number; oneByOne: number }> {
    const context = await browser.newContext();
    // `E2E_LATENCY` ms per TeX Live file, as a real network has (about 290 ms from a cloud machine, 2026-11-28).
    const latency = Number(process.env['E2E_LATENCY'] ?? 0);
    if (latency > 0)
        await context.route('**/tl-file/**', async route => {
            await new Promise(r => setTimeout(r, latency));
            await route.continue();
        });
    const page: Page = await context.newPage();
    let oneByOne = 0;
    page.on('request', r => {
        if (r.resourceType() === 'xhr' && r.url().includes('/tl-file/')) oneByOne++;
    });
    await signedInToFake(page, 'ada');
    const t0 = Date.now();
    await page.goto(`/p/${repo}`);
    await expect(page.frameLocator('.pv-frame').locator('.textLayer').first()).toContainText('First build', { timeout: 170_000 });
    const ms = Date.now() - t0;
    // The room keeps what the build fetched one at a time: alone in it, a page sends its changes every 12 s.
    await page.waitForTimeout(13_000);
    await context.close();
    return { ms, oneByOne };
}

/** A second browser's first build fetches together what the first browser's builds fetched one at a time. */
test("a first build fetches ahead what the project's earlier builds read", async ({ browser }) => {
    test.skip(!process.env['E2E_ENGINE'], 'needs the real TeX engine (E2E_ENGINE=1)');
    test.setTimeout(600_000);
    const id = Math.random().toString(36).slice(2, 10);
    // The local content Worker caches what it fetched from the deployed store: warmed by another project first, so the
    // two measured builds meet the same store.
    await makeRepo(`ada/warm-${id}`, { 'main.tex': PAPER });
    await firstBuild(browser, `ada/warm-${id}`);
    const repo = `ada/first-${id}`;
    await makeRepo(repo, { 'main.tex': PAPER });
    const before = await firstBuild(browser, repo);
    const after = await firstBuild(browser, repo);
    console.log(`first build: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    expect(after.oneByOne).toBeLessThan(before.oneByOne);
});

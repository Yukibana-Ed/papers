import { expect, test, type BrowserContext } from '@playwright/test';
import { makeRepo, signedInToFake } from './signed-in.ts';

const PAPER = [
    '\\documentclass[11pt]{article}',
    '\\usepackage[T1]{fontenc}',
    '\\usepackage{amsmath,amssymb,booktabs,graphicx,xcolor}',
    '\\usepackage{hyperref}',
    '\\begin{document}',
    '\\title{Reopened}\\author{Ada}\\maketitle',
    '\\section{Intro} Some \\textbf{bold} and $\\sum_i x_i^2$. \\input{sections/a}',
    '\\end{document}',
    '',
].join('\n');

/** Opens `repo` in a new page of `context` and returns when its text and its first page showed, from the start, and
 *  the requests made on the way, by kind. */
async function open(context: BrowserContext, repo: string): Promise<{ text: number; pdf: number; requests: Record<string, number> }> {
    const page = await context.newPage();
    const latency = Number(process.env['E2E_LATENCY'] ?? 0);
    const requests: Record<string, number> = {};
    page.on('request', r => {
        const u = new URL(r.url());
        const kind =
            u.hostname === 'api.github.com'
                ? `github ${u.pathname.split('/').slice(4, 6).join('/') || u.pathname}`
                : u.pathname.includes('/tl-file/')
                  ? `tl-file ${r.resourceType()}`
                  : null;
        if (kind !== null) requests[kind] = (requests[kind] ?? 0) + 1;
    });
    await signedInToFake(page, 'ada');
    if (latency > 0) {
        const slow = async (route: import('@playwright/test').Route): Promise<void> => {
            await new Promise(r => setTimeout(r, latency));
            await route.fallback();
        };
        await page.route('https://api.github.com/**', slow);
        await page.route('**/tl-file/**', slow);
    }
    const t0 = Date.now();
    await page.goto(`/p/${repo}`);
    await expect(page.locator('.monaco-editor .view-lines').first()).toContainText(/Reopened|Section.A/, { timeout: 120_000 });
    const text = Date.now() - t0;
    await expect(page.frameLocator('.pv-frame').locator('.textLayer').first()).toContainText('Reopened', { timeout: 170_000 });
    const pdf = Date.now() - t0;
    // Alone in the room, a page sends its changes every 12 s.
    await page.waitForTimeout(13_000);
    await page.close();
    return { text, pdf, requests };
}

/** A project opened again in the same browser: how long until its text and its pages show (`E2E_LATENCY` ms per
 *  request to GitHub and the TeX Live store, as a real network has). */
test('a project opens again in the same browser', async ({ browser }) => {
    test.skip(!process.env['E2E_ENGINE'], 'needs the real TeX engine (E2E_ENGINE=1)');
    test.setTimeout(600_000);
    const id = Math.random().toString(36).slice(2, 10);
    const repo = `ada/reopen-${id}`;
    await makeRepo(repo, { 'main.tex': PAPER, 'sections/a.tex': 'Section A.\n' });
    const context = await browser.newContext();
    const first = await open(context, repo);
    const again = await open(context, repo);
    console.log(`first open: ${JSON.stringify(first)}\nagain: ${JSON.stringify(again)}`);
    // Nothing is read again: the branch's head is all GitHub is asked, and the last pages show before the build.
    expect(Object.keys(again.requests).filter(k => k.startsWith('github'))).toEqual([`github /repos/${repo}`, 'github git/ref']);
    expect(again.pdf).toBeLessThan(first.pdf);
    await context.close();
});

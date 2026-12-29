// The libraries behind the documented loaders, in Chromium: each works once its promise resolves, and is the global
// that obsidian.d.ts promises; a `mermaid` block in a note is drawn.
import { expect, test, type Page } from '@playwright/test';

interface Globals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
    lib: {
        loadPrism(): Promise<{ highlight(text: string, grammar: unknown, language: string): string; languages: Record<string, unknown> }>;
        loadPdfJs(): Promise<{ getDocument(source: object): { promise: Promise<{ numPages: number }> } }>;
        loadMermaid(): Promise<{ render(id: string, source: string): Promise<{ svg: string }> }>;
    };
    app: { workspace: { openLinkText(path: string, source: string): Promise<void>; activeLeaf: { view: { setMode(mode: string): Promise<void> } } } };
}

const PLUGIN = `module.exports = class extends require('obsidian').Plugin { onload() { window.lib = require('obsidian'); } };`;

async function start(page: Page, note = ''): Promise<void> {
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(
        async files => {
            await (window as unknown as Globals).harness.start(files);
        },
        {
            'Note.md': note,
            '.obsidian/community-plugins.json': '["p"]',
            '.obsidian/plugins/p/manifest.json': JSON.stringify({ id: 'p', name: 'P', version: '1.0.0', minAppVersion: '1.0.0', author: '', description: '' }),
            '.obsidian/plugins/p/main.js': PLUGIN,
        },
    );
}

/** A one-page PDF. */
const PDF =
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 72 72]>>endobj\ntrailer<</Root 1 0 R>>\n';

test('Prism highlights a language outside its core', async ({ page }) => {
    await start(page);
    const [html, same] = await page.evaluate(async () => {
        const prism = await (window as unknown as Globals).lib.loadPrism();
        return [prism.highlight('def f(): pass', prism.languages['python'], 'python'), Reflect.get(window, 'Prism') === prism] as const;
    });
    expect(html).toContain('<span class="token keyword">def</span>');
    expect(same).toBe(true);
});

test('PDF.js reads a document in its worker', async ({ page }) => {
    await start(page);
    const [pages, same] = await page.evaluate(async pdf => {
        const pdfjs = await (window as unknown as Globals).lib.loadPdfJs();
        const doc = await pdfjs.getDocument({ data: new TextEncoder().encode(pdf) }).promise;
        return [doc.numPages, Reflect.get(window, 'pdfjsLib') === pdfjs] as const;
    }, PDF);
    expect(pages).toBe(1);
    expect(same).toBe(true);
});

test('a mermaid block is drawn, and one that does not parse says why', async ({ page }) => {
    await start(page, '```mermaid\ngraph LR\n  A --> B\n```\n\n```mermaid\ngraph LR\n  A --\n```\n');
    await page.evaluate(async () => {
        const { app } = window as unknown as Globals;
        await app.workspace.openLinkText('Note', '');
        await app.workspace.activeLeaf.view.setMode('preview');
    });
    await expect(page.locator('.markdown-reading-view .block-language-mermaid svg')).toHaveCount(1);
    await expect(page.locator('.markdown-reading-view .block-language-mermaid .mermaid-error')).toContainText('Parse error');
});

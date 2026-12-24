// Editing in Chromium: what each formatting command does to the text (Help: Basic formatting syntax, Editing shortcuts),
// folding (Help: Folding), and files pasted or dropped into a note (Help: Attachments).
import { expect, test, type Page } from '@playwright/test';

interface Position {
    line: number;
    ch: number;
}

interface FoldInfo {
    folds: { from: number; to: number }[];
    lines: number;
}

interface Globals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
    app: {
        vault: { getFiles(): { path: string }[]; getAbstractFileByPath(path: string): unknown; setConfig(key: string, value: unknown): void };
        workspace: {
            getLeaf(kind?: unknown): { openFile(file: unknown, state?: unknown): Promise<void> };
            on(name: string, cb: (evt: Event) => void): unknown;
            activeLeaf: {
                view: {
                    cmView: {
                        state: { doc: { toString(): string } };
                        focus(): void;
                        contentDOM: HTMLElement;
                        coordsAtPos(pos: number): { left: number; top: number; bottom: number } | null;
                    };
                    editor: {
                        setValue(text: string): void;
                        setSelection(a: Position, b: Position): void;
                        getCursor(side?: string): Position;
                        posToOffset(p: Position): number;
                        offsetToPos(n: number): Position;
                    };
                    currentMode: { getFoldInfo(): FoldInfo; applyFoldInfo(info: FoldInfo): void };
                };
            };
        };
        commands: { executeCommandById(id: string): boolean };
    };
}

async function open(page: Page, text: string): Promise<void> {
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(async note => {
        const w = window as unknown as Globals;
        await w.harness.start({ 'Note.md': note });
        await w.app.workspace.getLeaf(false).openFile(w.app.vault.getAbstractFileByPath('Note.md'), { state: { mode: 'source' }, active: true });
        w.app.workspace.activeLeaf.view.cmView.focus();
    }, text);
    await expect(page.locator('.mod-root .cm-content')).toBeFocused();
}

/** Runs command `id` on `marked`, whose selection is between `«` and `»` (or its cursor at `«»`), and gives the text back marked so. */
const runOn = (page: Page, id: string, marked: string) =>
    page.evaluate(
        ([command, text]) => {
            const { app } = window as unknown as Globals;
            const { editor, cmView } = app.workspace.activeLeaf.view;
            const from = text.indexOf('«');
            const to = text.indexOf('»') - 1;
            editor.setValue(text.replace('«', '').replace('»', ''));
            editor.setSelection(editor.offsetToPos(from), editor.offsetToPos(to));
            if (!app.commands.executeCommandById(command)) return 'not available';
            const after = cmView.state.doc.toString();
            const [a, b] = [editor.posToOffset(editor.getCursor('from')), editor.posToOffset(editor.getCursor('to'))];
            return `${after.slice(0, a)}«${after.slice(a, b)}»${after.slice(b)}`;
        },
        [id, marked] as const,
    );

const COMMANDS: [id: string, before: string, after: string][] = [
    ['editor:toggle-bold', 'a «word» b', 'a **«word»** b'],
    ['editor:toggle-bold', 'a **«word»** b', 'a «word» b'],
    ['editor:toggle-inline-math', '«x^2»', '$«x^2»$'],
    ['editor:clear-formatting', '«**a** *b* ==c== `d` ~~e~~ [[f]]»', '«a b c d e [[f]]»'],
    ['editor:clear-formatting', 'a **bo«»ld** b', 'a bo«»ld b'],
    ['editor:set-heading-2', 'ti«»tle', '## ti«»tle'],
    ['editor:set-heading-2', '# ti«»tle', '## ti«»tle'],
    ['editor:set-heading-0', '### ti«»tle', 'ti«»tle'],
    ['editor:toggle-bullet-list', '«»', '- «»'],
    ['editor:toggle-bullet-list', '«one\n\ntwo»', '- «one\n\n- two»'],
    ['editor:toggle-bullet-list', '- «one\n- two»', '«one\ntwo»'],
    ['editor:toggle-bullet-list', '1. [ ] o«»ne', '- [ ] o«»ne'],
    ['editor:toggle-numbered-list', '«one\n  in\n  in\ntwo\n  in»', '1. «one\n  1. in\n  2. in\n2. two\n  1. in»'],
    ['editor:toggle-numbered-list', '- «one\n- two»', '1. «one\n2. two»'],
    ['editor:toggle-blockquote', '«one\n\ntwo»', '> «one\n> \n> two»'],
    ['editor:toggle-blockquote', '> «one\n> > two»', '«one\n> two»'],
    ['editor:insert-wikilink', '«»', '[[«»]]'],
    ['editor:insert-link', '«text»', '[text](«»)'],
    ['editor:insert-codeblock', 'a\n«b»\nc', 'a\n\n```\nb«»\n```\n\nc'],
    ['editor:insert-mathblock', '«»', '$$\n«»\n$$'],
    ['editor:insert-callout', '«one\ntwo»', '> [!note]\n> one\n> two«»'],
    ['editor:insert-table', 'a«»', 'a\n\n| «»    |     |\n| --- | --- |\n|     |     |'],
    ['editor:insert-horizontal-rule', 'a\n\n«»\n\nb', 'a\n\n---«»\n\nb'],
    ['editor:insert-footnote', 'a«» b\n', 'a[^1] b\n\n[^1]: «»'],
    ['editor:insert-footnote', 'a[^1] b«»\n\n[^1]: one\n', 'a[^1] b[^2]\n\n[^1]: one\n[^2]: «»'],
    ['editor:insert-footnote', 'a b«»', 'a b[^1]\n\n[^1]: «»'],
    ['editor:swap-line-down', 'o«»ne\ntwo', 'two\no«»ne'],
];

test('the formatting commands change the text around the cursor or selection', async ({ page }) => {
    await open(page, '');
    for (const [id, before, after] of COMMANDS) expect.soft([id, before, await runOn(page, id, before)]).toEqual([id, before, after]);
});

test('headings fold down to the next of their level, list items to their own end; folds copy to another state', async ({ page }) => {
    await open(page, '# A\ntext\n## A1\nmore\n\n# B\n- one\n    - in\n- two\n');
    const folds = () => page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.currentMode.getFoldInfo());
    const run = (id: string) => page.evaluate(i => (window as unknown as Globals).app.commands.executeCommandById(i), id);
    const lines = page.locator('.mod-root .cm-line');
    await run('editor:toggle-fold');
    expect(await folds()).toEqual({ folds: [{ from: 0, to: 3 }], lines: 10 });
    await expect(lines).toHaveCount(7);
    await run('editor:unfold-all');
    await run('editor:fold-all');
    expect((await folds()).folds).toEqual([
        { from: 0, to: 3 },
        { from: 5, to: 8 },
    ]);
    await page.evaluate(() =>
        (window as unknown as Globals).app.workspace.activeLeaf.view.currentMode.applyFoldInfo({
            folds: [
                { from: 6, to: 7 },
                { from: 90, to: 99 },
            ],
            lines: 10,
        }),
    );
    expect((await folds()).folds).toEqual([{ from: 6, to: 7 }]);
});

/** Pastes or drops `files` and `text` on the editor, a drop before the character at `at`. */
const give = (page: Page, type: 'paste' | 'drop', data: { files: string[]; text?: string }, at = 0) =>
    page.evaluate(
        ([kind, { files, text }, pos]) => {
            const { cmView } = (window as unknown as Globals).app.workspace.activeLeaf.view;
            const transfer = new DataTransfer();
            for (const name of files) transfer.items.add(new File(['x'], name, { type: name.endsWith('.png') ? 'image/png' : 'text/csv' }));
            if (text !== undefined) transfer.setData('text/plain', text);
            const box = cmView.coordsAtPos(pos);
            const where = { clientX: box?.left ?? 0, clientY: box ? (box.top + box.bottom) / 2 : 0, bubbles: true, cancelable: true };
            cmView.contentDOM.dispatchEvent(
                kind === 'paste' ? new ClipboardEvent('paste', { clipboardData: transfer, ...where }) : new DragEvent('drop', { dataTransfer: transfer, ...where }),
            );
        },
        [type, data, at] as const,
    );
const text = (page: Page) => page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.cmView.state.doc.toString());
const paths = (page: Page) => page.evaluate(() => (window as unknown as Globals).app.vault.getFiles().map(f => f.path));

test('a pasted picture and dropped files become attachments, embedded where they land', async ({ page }) => {
    await open(page, 'one two\n');
    await page.evaluate(() => (window as unknown as Globals).app.vault.setConfig('attachmentFolderPath', 'files'));
    await give(page, 'paste', { files: ['image.png'] });
    await expect.poll(() => text(page)).toMatch(/^!\[\[Pasted image \d{14}\.png\]\]one two\n$/);
    expect((await paths(page)).filter(p => p.startsWith('files/Pasted image '))).toHaveLength(1);
    await give(page, 'drop', { files: ['photo.png', 'data.csv'] }, (await text(page)).indexOf(' two'));
    await expect.poll(() => text(page)).toMatch(/one!\[\[photo\.png\]\]\n\[\[data\.csv\]\] two\n$/);
    expect(await paths(page)).toEqual(expect.arrayContaining(['files/photo.png', 'files/data.csv']));
});

test('a paste with text pastes the text; a plugin that handles a paste or drop has the last word', async ({ page }) => {
    await open(page, 'end');
    await give(page, 'paste', { files: ['image.png'], text: 'cells ' });
    await expect.poll(() => text(page)).toBe('cells end');
    await page.evaluate(() => {
        const { workspace } = (window as unknown as Globals).app;
        for (const name of ['editor-paste', 'editor-drop']) workspace.on(name, evt => evt.preventDefault());
    });
    await give(page, 'paste', { files: ['image.png'] });
    await give(page, 'paste', { files: [], text: 'more' });
    await give(page, 'drop', { files: ['photo.png'] });
    await page.waitForTimeout(200);
    expect(await text(page)).toBe('cells end');
    expect(await paths(page)).toEqual(['Note.md']);
});

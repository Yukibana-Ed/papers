// A note open in the editor, for the browser specs.
import { expect, type Locator, type Page } from '@playwright/test';

interface Cm {
    state: { doc: { toString(): string; length: number; lineAt(pos: number): { text: string } }; selection: { main: { head: number } } };
    dispatch(spec: unknown): void;
    focus(): void;
    coordsAtPos(pos: number): { left: number; right: number; top: number; bottom: number } | null;
}

/** What the specs use of the page. */
export interface Globals {
    harness: { start(files: Record<string, string>): Promise<unknown> };
    app: {
        vault: {
            getAbstractFileByPath(path: string): unknown;
            adapter: { read(path: string): Promise<string>; write(path: string, text: string): Promise<void> };
            modify(file: unknown, text: string): Promise<void>;
            setConfig(key: string, value: unknown): void;
        };
        workspace: {
            getLeaf(kind?: unknown): { openFile(file: unknown, state?: unknown): Promise<void> };
            getActiveFile(): { path: string } | null;
            iterateRootLeaves(cb: (leaf: { view: { file?: { path: string } } }) => void): void;
            activeLeaf: { view: { cmView: Cm; getState(): { source?: boolean; mode?: string } } };
        };
        commands: { executeCommandById(id: string): boolean };
    };
}

/** Opens `text` as Note.md in the editor, focused, the cursor at the start of the text after the front matter. */
export async function open(page: Page, text: string, files: Record<string, string> = {}): Promise<Locator> {
    await page.goto('/?harness');
    await page.waitForFunction(() => 'harness' in window);
    await page.evaluate(
        async all => {
            const w = window as unknown as Globals;
            await w.harness.start(all);
            await w.app.workspace.getLeaf(false).openFile(w.app.vault.getAbstractFileByPath('Note.md'), { state: { mode: 'source' }, active: true });
            w.app.workspace.activeLeaf.view.cmView.focus();
        },
        { 'Note.md': text, 'Other.md': '# Other\n\nThe other note.\n', ...files },
    );
    const content = page.locator('.mod-root .markdown-source-view-container > .markdown-source-view > .cm-editor > .cm-scroller > .cm-content');
    // A note that starts with a table opens with the cursor in its first cell.
    await expect(content.or(content.locator('.cm-table-widget .cm-content')).and(page.locator(':focus'))).toHaveCount(1);
    return content;
}

export const text = (page: Page) => page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.cmView.state.doc.toString());
export const cursor = (page: Page) => page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.cmView.state.selection.main.head);
export const run = (page: Page, id: string) => page.evaluate(command => (window as unknown as Globals).app.commands.executeCommandById(command), id);

/** Puts the cursor before the first `find` in the note, `plus` characters on. */
export async function cursorAt(page: Page, find: string, plus = 0): Promise<void> {
    const pos = (await text(page)).indexOf(find) + plus;
    await page.evaluate(anchor => (window as unknown as Globals).app.workspace.activeLeaf.view.cmView.dispatch({ selection: { anchor } }), pos);
}

/** The lines the editor shows, as text. */
export const lines = (content: Locator) => content.locator('.cm-line').allTextContents();

import { expect, test, type Page } from '@playwright/test';
import { makeRepo, pushTo, repoState, signedInToFake } from './signed-in.ts';

/** The branch moving on GitHub while a session is open: the page notices (every 30 s, and when it is shown or
 *  focused), shows the update button, and merges nothing until the person decides each change in the merge window. */

const MAIN = ['\\documentclass{article}', '\\begin{document}', 'Hello from the repository.', '\\end{document}', ''].join('\n');

/** Two 160×120 PNGs, one colour each, as base64. */
const PNG_RED =
    'iVBORw0KGgoAAAANSUhEUgAAAKAAAAB4CAIAAAD6wG44AAAAzklEQVR42u3RAQ0AAAzCMIThX8XF3AdpMgVrrtVwsQCwAAuwAAuwAAswYAEWYAEWYAEWYMACLMACLMACLMACDFiABViABViABRiwAAuwAAuwAAswYAEWYAEWYAEWYAEGLMACLMACLMACDFiABViABViABRiwC4AFWIAFWIAFWIABC7AAC7AAC7AAAxZgARZgARZgARZgwAIswAIswAIswIAFWIAFWIAFWIABC7AAC7AAC7AACzBgARZgARZgARZgwAIswAIswAIswIBdWO4Bc9ChzoQTp3cAAAAASUVORK5CYII=';
const PNG_BLUE =
    'iVBORw0KGgoAAAANSUhEUgAAAKAAAAB4CAIAAAD6wG44AAAAzklEQVR42u3RAQ0AAAjDsAtDCdoRg4+nyRSsmT0VFwsAC7AAC7AAC7AAAxZgARZgARZgAQYswAIswAIswAIswIAFWIAFWIAFWIABC7AAC7AAC7AAAxZgARZgARZgARZgwAIswAIswAIswIAFWIAFWIAFWIABuwBYgAVYgAVYgAUYsAALsAALsAALMGABFmABFmABFmABBizAAizAAizAAgxYgAVYgAVYgAUYsAALsAALsAALsAADFmABFmABFmABBizAAizAAizAAgzYheYeGC9sVdQIReoAAAAASUVORK5CYII=';

async function repoFor(title: string): Promise<string> {
    const name = `ada/${title
        .replace(/[^a-z0-9]+/gi, '-')
        .toLowerCase()
        .slice(0, 40)}-${Math.random().toString(36).slice(2, 10)}`;
    await makeRepo(name, { 'main.tex': MAIN, 'refs.bib': '@book{knuth, title={The TeXbook}}\n' });
    return name;
}

async function open(page: Page, repo: string): Promise<void> {
    await signedInToFake(page, 'ada');
    await page.goto(`/p/${repo}`);
    await expect(page.locator('.editor-host .monaco-editor .view-lines')).toContainText('Hello from the repository.', { timeout: 30_000 });
}

async function typeAfter(page: Page, anchor: string, text: string): Promise<void> {
    await page.locator('.editor-host .monaco-editor .view-line', { hasText: anchor }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(text);
}

/** What the page does when its window gets focus: ask GitHub where the branch is. */
async function focusWindow(page: Page): Promise<void> {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}

const source = (page: Page): ReturnType<Page['locator']> => page.locator('.editor-host .monaco-editor .view-lines');
const merge = (page: Page): ReturnType<Page['getByRole']> => page.getByRole('dialog', { name: 'Merge' });
/** One pane of the merge editor: 0 incoming, 1 result, 2 mine. */
const pane = (page: Page, i: number): ReturnType<Page['locator']> => merge(page).locator('.pane').nth(i).locator('.view-lines');
/** The text a file taken whole shows (added, deleted, renamed). */
const whole = (page: Page): ReturnType<Page['locator']> => merge(page).locator('.whole-body .view-lines');
/** The Files panel's row of `path`. */
const fileRow = (page: Page, path: string): ReturnType<Page['locator']> => page.locator(`.filelist [data-path="${path}"]`);
/** Takes file `name` of the merge whole from `side`, from its row. */
async function takeRow(page: Page, name: string | RegExp, side: 'Accept incoming' | 'Accept mine'): Promise<void> {
    const row = merge(page).getByRole('option').filter({ hasText: name });
    await row.hover();
    await row.getByRole('button', { name: side, exact: true }).click();
}

test('a push from a clone shows the update button and merges nothing until the merge is applied', async ({ page }, info) => {
    const repo = await repoFor(info.title);
    await open(page, repo);
    await typeAfter(page, 'Hello from the repository.', ' Typed in the room.');
    await expect(page.locator('.pending')).toBeVisible();

    await pushTo(repo, { 'main.tex': MAIN.replace('\\documentclass{article}', '\\documentclass[a4paper]{article}'), 'notes.tex': 'A new file.\n' });
    await focusWindow(page);
    const update = page.getByRole('button', { name: 'Update' });
    await expect(update).toBeVisible();
    await expect(source(page)).not.toContainText('a4paper');

    // A commit meets the moved branch: it is refused, and still nothing is merged.
    await page.getByRole('button', { name: 'Commit' }).click();
    await page.getByRole('textbox', { name: 'Message' }).press('Enter');
    await expect(page.getByText('main has new commits: update first')).toBeVisible();
    await expect(source(page)).not.toContainText('a4paper');
    await page.keyboard.press('Escape');

    await update.click();
    await expect(merge(page)).toBeVisible();
    const rows = merge(page).getByRole('option');
    await expect(rows).toHaveText([/main\.tex/, /notes\.tex/]);
    await expect(pane(page, 0)).toContainText('a4paper');
    // The panes wrap long lines, and Monaco puts a wrapped line's rows in any order: look for words, not sentences.
    await expect(pane(page, 2)).toContainText('Typed in');
    await expect(pane(page, 1)).not.toContainText('a4paper');
    await expect(merge(page).getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();

    // Both sides' changes to main.tex are apart: one click takes them; notes.tex, new, is taken whole from the branch.
    await merge(page).getByRole('button', { name: 'Accept all non-conflicting changes' }).click();
    await expect(pane(page, 1)).toContainText('a4paper');
    await expect(pane(page, 1)).toContainText('Typed');
    await rows.nth(1).hover();
    await rows.nth(1).getByRole('button', { name: 'Accept incoming' }).click();
    await expect(pane(page, 1)).toContainText('A new file.');

    await page.screenshot({ path: info.outputPath('merge-window.png') });
    await merge(page).getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(merge(page)).toBeHidden();
    await expect(update).toBeHidden();
    await expect(source(page)).toContainText('a4paper');
    await expect(source(page)).toContainText('Typed in the room.');

    await page.getByRole('button', { name: 'Commit' }).click();
    await page.getByRole('textbox', { name: 'Message' }).press('Enter');
    await expect(page.locator('.pending')).toBeHidden();
    const state = await repoState(repo);
    expect(state.files['main.tex']).toBe(MAIN.replace('\\documentclass{article}', '\\documentclass[a4paper]{article}').replace('repository.', 'repository. Typed in the room.'));
    expect(state.files['notes.tex']).toBe('A new file.\n');
});

test('a conflict takes either side or both, and undo works from any of the three panes', async ({ page }, info) => {
    const repo = await repoFor(info.title);
    await open(page, repo);
    await typeAfter(page, 'Hello from the repository.', ' Mine.');
    await pushTo(repo, { 'main.tex': MAIN.replace('Hello from the repository.', 'Hello from a clone.') });
    await focusWindow(page);
    await page.getByRole('button', { name: 'Update' }).click();
    await expect(merge(page)).toBeVisible();
    await expect(merge(page).getByRole('button', { name: 'Accept all non-conflicting changes' })).toBeDisabled();

    await merge(page).locator('.acts-in').getByRole('button', { name: 'Accept' }).click();
    await expect(pane(page, 1)).toContainText('Hello from a clone.');
    // Undo from the incoming pane: the result's last step goes.
    await pane(page, 0).click();
    await page.keyboard.press('Control+z');
    await expect(pane(page, 1)).toContainText('Hello from the repository.');
    await expect(pane(page, 1)).not.toContainText('Hello from a clone.');
    await page.keyboard.press('Control+Shift+z');
    await expect(pane(page, 1)).toContainText('Hello from a clone.');

    // Mine after it: both are kept, incoming first.
    await merge(page).locator('.acts-mine').getByRole('button', { name: 'Accept' }).click();
    await expect(pane(page, 1)).toContainText('Hello from a clone.Hello from the repository. Mine.');
    await merge(page).getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(merge(page)).toBeHidden();
    await expect(source(page)).toContainText('Hello from a clone.');
    await expect(source(page)).toContainText('Hello from the repository. Mine.');
});

test("Enter in a Markdown conflict's result breaks the line there, and the source editor's Markdown keys stay its own", async ({ page }, info) => {
    const repo = await repoFor(info.title);
    await pushTo(repo, { 'README.md': '# Notes\n\n- one\n- two\n' });
    await open(page, repo);
    await page.evaluate(() => (Reflect.get(window, '__papersTest') as { session: { openFile(f: string): void } }).session.openFile('README.md'));
    await typeAfter(page, '- two', ' mine');
    await pushTo(repo, { 'README.md': '# Notes\n\n- one\n- two clone\n' });
    await focusWindow(page);
    await page.getByRole('button', { name: 'Update' }).click();
    await expect(merge(page)).toBeVisible();
    const files = (): Promise<Record<string, string>> =>
        page.evaluate(() => ({ ...(Reflect.get(window, '__papersTest') as { session: { files: Record<string, string> } }).session.files }));
    const before = await files();
    expect(before['README.md']).toContain('- two mine');

    await merge(page).locator('.pane').nth(1).locator('.view-line', { hasText: '- one' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('typed');
    // A plain line break in the result (the source editor's list keys are not the merge window's), and nothing in the source.
    await expect(merge(page).locator('.pane').nth(1).locator('.view-line')).toContainText(['- one', 'typed']);
    await expect(
        merge(page)
            .locator('.pane')
            .nth(1)
            .locator('.view-line', { hasText: /^typed$/ }),
    ).toHaveCount(1);
    expect(await files()).toEqual(before);
});

test('Resolve simple conflicts merges a conflict whose sides changed different words of the line', async ({ page }, info) => {
    const repo = await repoFor(info.title);
    await open(page, repo);
    await typeAfter(page, 'Hello from the repository.', ' Mine.');
    await pushTo(repo, { 'main.tex': MAIN.replace('Hello from the repository.', 'Hello from a clone.') });
    await focusWindow(page);
    await page.getByRole('button', { name: 'Update' }).click();
    await expect(merge(page)).toBeVisible();
    // The changed words are marked inside the lines.
    await expect(merge(page).locator('.pane').nth(0).locator('.mg-in')).toHaveText(['a clone']);
    await expect(merge(page).locator('.pane').nth(2).locator('.mg-in')).toHaveText([' Mine.']);
    await page.screenshot({ path: info.outputPath('merge-conflict.png') });

    // The wand on the conflict itself, then the file's has nothing left to do.
    await expect(merge(page).getByRole('button', { name: 'Resolve simple conflicts' })).toBeEnabled();
    await merge(page).getByRole('button', { name: 'Resolve simple conflict', exact: true }).click();
    await expect(pane(page, 1)).toContainText('Hello from a clone. Mine.');
    await expect(merge(page).getByRole('button', { name: 'Resolve simple conflict', exact: true })).toBeHidden();
    await expect(merge(page).getByRole('button', { name: 'Resolve simple conflicts' })).toBeDisabled();
    await merge(page).getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(merge(page)).toBeHidden();
    await expect(source(page)).toContainText('Hello from a clone. Mine.');
});

test('a force push that rewrote the branch is merged from the commit both histories share', async ({ page }, info) => {
    const repo = await repoFor(info.title);
    await open(page, repo);
    await typeAfter(page, 'Hello from the repository.', ' Committed here.');
    await page.getByRole('button', { name: 'Commit' }).click();
    await page.getByRole('textbox', { name: 'Message' }).press('Enter');
    await expect(page.locator('.pending')).toBeHidden();

    // The commit made here is dropped from the branch, and another one put in its place.
    await pushTo(repo, { 'main.tex': MAIN.replace('{article}', '{report}') }, 'Rewrite', { rewrite: 1 });
    await focusWindow(page);
    await page.getByRole('button', { name: 'Update' }).click();
    await expect(merge(page)).toBeVisible();
    await expect(merge(page).getByLabel('Rewritten')).toBeVisible();
    await expect(pane(page, 0)).toContainText('{report}');
    await expect(pane(page, 2)).toContainText('Committed here.');
    await merge(page).getByRole('button', { name: 'Accept all non-conflicting changes' }).click();
    await merge(page).getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(merge(page)).toBeHidden();

    // What the rewrite dropped is not lost: it is uncommitted now, on top of the new head.
    await expect(source(page)).toContainText('{report}');
    await expect(source(page)).toContainText('Committed here.');
    await expect(page.locator('.pending')).toBeVisible();
    await page.getByRole('button', { name: 'Commit' }).click();
    await page.getByRole('textbox', { name: 'Message' }).press('Enter');
    await expect(page.locator('.pending')).toBeHidden();
    const state = await repoState(repo);
    expect(state.commits.map(c => c.message)).toEqual([expect.any(String), 'Rewrite', 'Initial commit']);
    expect(state.files['main.tex']).toContain('{report}');
    expect(state.files['main.tex']).toContain('Committed here.');
});

test('a commit amended and force-pushed from outside: the session stays on its commit, files it never read too, until the merge', async ({ page }, info) => {
    const repo = await repoFor(info.title);
    await makeRepo(repo, { 'main.tex': MAIN, 'notes.md': 'Notes, first.\n' });
    await pushTo(repo, { 'main.tex': MAIN.replace('Hello from the repository.', 'Hello from the repository. First version.') }, 'Draft');
    await signedInToFake(page, 'ada');
    await page.goto(`/p/${repo}`);
    await expect(source(page)).toContainText('First version.', { timeout: 30_000 });

    // Amended outside: main.tex changed again, notes.md (never read here) changed, method.tex added.
    const amended = MAIN.replace('Hello from the repository.', 'Hello from the repository. Amended.').replace('\\end{document}', '\\input{method}\n\\end{document}');
    await pushTo(repo, { 'main.tex': amended, 'notes.md': 'Notes, amended.\n', 'method.tex': 'Method.\n' }, 'Draft (amended)', { rewrite: 1 });
    await page.reload();
    await expect(source(page)).toContainText('First version.', { timeout: 30_000 });

    // Everything is as the session's commit has it: no file of the new head, and notes.md as it was.
    await page.keyboard.press('Control+Shift+E');
    await expect(fileRow(page, 'notes.md')).toBeVisible();
    await expect(fileRow(page, 'method.tex')).toHaveCount(0);
    await fileRow(page, 'notes.md').click();
    await expect(source(page)).toContainText('Notes, first.');

    await page.getByRole('button', { name: 'Update' }).click();
    await expect(merge(page)).toBeVisible();
    await expect(merge(page).getByLabel('Rewritten')).toBeVisible();
    await expect(merge(page).getByRole('option')).toHaveText([/main\.tex/, /method\.tex/, /notes\.md/]);
    await page.screenshot({ path: info.outputPath('amended-merge.png') });
    await takeRow(page, 'main.tex', 'Accept incoming');
    await takeRow(page, 'method.tex', 'Accept incoming');
    await takeRow(page, 'notes.md', 'Accept incoming');
    await merge(page).getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(merge(page)).toBeHidden();

    await expect(fileRow(page, 'method.tex')).toBeVisible();
    await fileRow(page, 'main.tex').click();
    await expect(source(page)).toContainText('Amended.');
    await fileRow(page, 'notes.md').click();
    await expect(source(page)).toContainText('Notes, amended.');
    await expect(page.locator('.pending')).toBeHidden();
});

test('a rename without line changes is taken whole; files added, deleted, or renamed and changed are merged by lines', async ({ page }, info) => {
    const repo = await repoFor(info.title);
    await pushTo(repo, { 'old.tex': 'An old file.\nIts second line.\n' }, 'Old file');
    await open(page, repo);
    await typeAfter(page, 'Hello from the repository.', ' Typed here.');
    // main.tex and refs.bib renamed (no line changed), old.tex deleted, extra.tex added.
    await pushTo(repo, { 'paper/main.tex': MAIN, 'bib/refs.bib': '@book{knuth, title={The TeXbook}}\n', 'extra.tex': 'An extra file.\n' }, 'Move things', {
        deleted: ['main.tex', 'refs.bib', 'old.tex'],
    });
    await focusWindow(page);
    await page.getByRole('button', { name: 'Update' }).click();
    await expect(merge(page)).toBeVisible();
    const rows = merge(page).getByRole('option');
    const row = (name: string): ReturnType<Page['locator']> => rows.filter({ hasText: name });
    await expect(rows).toHaveCount(4);
    await expect(row('bib/refs.bib').locator('.st')).toHaveText('R');
    await expect(row('paper/main.tex').locator('.st')).toHaveText('R');
    await expect(row('old.tex').locator('.st')).toHaveText('D');
    await expect(row('extra.tex').locator('.st')).toHaveText('A');

    // A rename with no line changed on either side is taken whole: its text is shown, not the merge editor.
    await row('bib/refs.bib').locator('.st').click();
    await expect(whole(page)).toContainText('TeXbook');
    await expect(merge(page).locator('.panes')).toBeHidden();
    await page.screenshot({ path: info.outputPath('whole-file.png') });
    await merge(page).getByRole('group', { name: 'Take' }).getByRole('button', { name: 'Accept incoming' }).click();
    // A deleted file is merged by lines too: kept here whole.
    await row('old.tex').locator('.st').click();
    await expect(merge(page).locator('.panes')).toBeVisible();
    await expect(pane(page, 2)).toContainText('An old file.');
    await takeRow(page, 'old.tex', 'Accept mine');
    // An added file: its lines taken into the result, which is edited before the merge is applied.
    await row('extra.tex').locator('.st').click();
    await expect(pane(page, 0)).toContainText('An extra file.');
    await merge(page).getByRole('button', { name: 'Accept non-conflicting incoming' }).click();
    await expect(pane(page, 1)).toContainText('An extra file.');
    await merge(page).locator('.pane').nth(1).locator('.view-line', { hasText: 'An extra file.' }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Edited in the merge.');
    await page.screenshot({ path: info.outputPath('added-by-lines.png') });
    // main.tex was changed here: merged by lines, and renamed with what was typed.
    await row('paper/main.tex').locator('.st').click();
    await expect(merge(page).locator('.panes')).toBeVisible();
    await expect(pane(page, 2)).toContainText('Typed');
    await merge(page).getByRole('button', { name: 'Accept all non-conflicting changes' }).click();
    await merge(page).getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(merge(page)).toBeHidden();

    await page.keyboard.press('Control+Shift+E');
    await expect(fileRow(page, 'extra.tex')).toBeVisible();
    await expect(fileRow(page, 'old.tex')).toBeVisible();
    await expect(fileRow(page, 'paper/main.tex')).toHaveCount(1);
    await expect(fileRow(page, 'bib/refs.bib')).toHaveCount(1);
    await expect(fileRow(page, 'main.tex')).toHaveCount(0);
    await expect(fileRow(page, 'refs.bib')).toHaveCount(0);
    await page.getByRole('button', { name: 'Commit' }).click();
    await page.getByRole('textbox', { name: 'Message' }).press('Enter');
    await expect(page.locator('.pending')).toBeHidden();
    const state = await repoState(repo);
    expect(Object.keys(state.files).toSorted()).toEqual(['bib/refs.bib', 'extra.tex', 'old.tex', 'paper/main.tex']);
    expect(state.files['paper/main.tex']).toContain('Typed here.');
    expect(state.files['old.tex']).toBe('An old file.\nIts second line.\n');
    expect(state.files['extra.tex']).toBe('An extra file. Edited in the merge.\n');
});

test('an image changed on GitHub shows both sides, and the side taken is the one kept', async ({ page }, info) => {
    const repo = await repoFor(info.title);
    await pushTo(repo, { 'fig.png': `base64:${PNG_RED}` }, 'A figure');
    await open(page, repo);
    await pushTo(repo, { 'fig.png': `base64:${PNG_BLUE}` }, 'Another figure');
    await focusWindow(page);
    await page.getByRole('button', { name: 'Update' }).click();
    await expect(merge(page)).toBeVisible();
    await merge(page).getByRole('option').filter({ hasText: 'fig.png' }).locator('.st').click();
    for (const side of ['incoming', 'mine']) await expect(merge(page).locator(`.whole-side[data-side="${side}"] .bv-frame`)).toHaveClass(/is-shown/, { timeout: 15_000 });
    await expect(merge(page).frameLocator('.whole-side[data-side="incoming"] .bv-frame').locator('img')).toBeVisible();
    await page.screenshot({ path: info.outputPath('image-sides.png') });
    await merge(page).getByRole('group', { name: 'Take' }).getByRole('button', { name: 'Accept incoming' }).click();
    await expect(merge(page).locator('.whole-side[data-side="incoming"]')).toHaveClass(/taken/);
    await merge(page).getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(merge(page)).toBeHidden();
    // The branch's figure is the session's again: nothing to commit.
    await expect(page.locator('.pending')).toBeHidden();
});

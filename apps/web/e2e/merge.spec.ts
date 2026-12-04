import { expect, test, type Page } from '@playwright/test';
import { makeRepo, pushTo, repoState, signedInToFake } from './signed-in.ts';

/** The branch moving on GitHub while a session is open: the page notices (every 30 s, and when it is shown or
 *  focused), shows the update button, and merges nothing until the person decides each change in the merge window. */

const MAIN = ['\\documentclass{article}', '\\begin{document}', 'Hello from the repository.', '\\end{document}', ''].join('\n');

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

    // Both sides' changes to main.tex are apart: one click takes them; notes.tex is taken whole from the branch.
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

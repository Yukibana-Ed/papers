import { expect, test, type Page } from '@playwright/test';
import { openDemo } from './support.ts';

const row = (page: Page, path: string) => page.locator(`.filelist [data-path="${path}"]`);

test('the Files panel makes, renames, moves and deletes files and folders', async ({ page }) => {
    await openDemo(page);
    await page.keyboard.press('Control+Shift+E');
    await expect(page.locator('.filelist')).toBeVisible();

    // New folder from the head, at the top: typed in the list.
    await page.locator('.filelist .row-btn', { hasText: 'paper.tex' }).click();
    await page.getByRole('button', { name: 'New folder' }).click();
    await page.keyboard.type('appendix');
    await page.keyboard.press('Enter');
    await expect(page.locator('.filelist .folder', { hasText: 'appendix' })).toBeVisible();

    // New file in it from the right-click menu; a name already there is refused in place.
    await page.locator('.filelist .folder', { hasText: 'appendix' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'New file' }).click();
    await page.keyboard.type('proofs.tex');
    await page.keyboard.press('Enter');
    await expect(page.locator('.filelist .row-btn.is-current')).toContainText('proofs.tex');
    await page.locator('.filelist .folder', { hasText: 'appendix' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'New file' }).click();
    await page.keyboard.type('proofs.tex');
    await expect(page.locator('.name-problem')).toHaveText('proofs.tex exists');
    await page.keyboard.press('Escape');

    // Rename by F2: the tab follows.
    await row(page, 'appendix/proofs.tex').focus();
    await page.keyboard.press('F2');
    await page.keyboard.press('Control+A');
    await page.keyboard.type('lemmas.tex');
    await page.keyboard.press('Enter');
    await expect(row(page, 'appendix/lemmas.tex')).toBeVisible();
    await expect(page.locator('.file-tab-name', { hasText: 'lemmas.tex' })).toBeVisible();

    // Drag a file onto a file of another folder: it goes into that file's folder.
    await row(page, 'refs.bib').dragTo(row(page, 'sections/intro.tex'));
    await expect(page.locator('.filelist [data-path="sections/refs.bib"]')).toBeVisible();
    // Drag a folder onto a folder: it goes in, with what it holds.
    await page.locator('.filelist .folder', { hasText: 'appendix' }).dragTo(page.locator('.filelist .folder', { hasText: 'sections' }));
    await expect(page.locator('.filelist [data-path="sections/appendix/lemmas.tex"]')).toBeVisible();

    // Delete, then Undo.
    await page.locator('.filelist [data-path="sections/refs.bib"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await expect(page.locator('.filelist [data-path="sections/refs.bib"]')).toHaveCount(0);
    await page.locator('.yk-toast').getByRole('button', { name: 'Undo' }).click();
    await expect(page.locator('.filelist [data-path="sections/refs.bib"]')).toBeVisible();

    // Ctrl+click adds to the selection, Shift+Down extends it; the menu downloads the selection as one zip.
    await row(page, 'paper.tex').click();
    await row(page, 'sections/refs.bib').click({ modifiers: ['ControlOrMeta'] });
    await expect(page.locator('.filelist li.is-selected')).toHaveCount(2);
    const download = page.waitForEvent('download');
    await row(page, 'sections/refs.bib').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Download 2 items' }).click();
    expect((await download).suggestedFilename()).toMatch(/\.zip$/);
    await row(page, 'sections/intro.tex').focus();
    await page.keyboard.press('Shift+ArrowDown');
    await expect(page.locator('.filelist li.is-selected')).toHaveCount(2);

    // Upload into the selected file's folder, from the head.
    await row(page, 'sections/intro.tex').click();
    await page.locator('input.picker[multiple]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Notes.\n') });
    await expect(row(page, 'sections/notes.txt')).toBeVisible();

    // The commit sees the moves: the old paths deleted, the new ones added.
    await page
        .getByRole('button', { name: /^Commit/ })
        .first()
        .click();
    await expect(page.locator('.list .row', { hasText: 'refs.bib' }).first()).toBeVisible();
});

import { expect, test } from '@playwright/test';
import { sessionText } from './editor/helpers.ts';
import { openDemo } from './support.ts';

test('a commit takes only the changes ticked by person, and the rest stay uncommitted', async ({ page }) => {
    await openDemo(page);
    await page.locator('.monaco-editor').first().click();
    await page.keyboard.press('Control+S');
    const pop = page.locator('.commit-pop');
    await expect(pop).toBeVisible();
    await expect(pop.locator('.pchip')).toHaveCount(2);
    await pop.locator('.pchip', { hasText: 'Marco' }).locator('input').uncheck();
    await expect(pop.locator('.row', { hasText: 'method.tex' }).locator('input')).not.toBeChecked();
    await pop.locator('.row').first().click();
    await expect(page.locator('.commit-pop.big .dtable').first()).toBeVisible();
    await page.locator('.commit-pop.big .foot button', { hasText: 'Commit' }).click();
    await expect(pop).toHaveCount(0);
    await expect(page.locator('.pending')).toHaveText('+1');
});

test('a single changed line is reverted from its own button: an added line goes, a deleted one comes back', async ({ page }) => {
    await openDemo(page);
    await page.locator('.monaco-editor').first().click();
    await page.keyboard.press('Control+S');
    await page.locator('.commit-pop .row').first().click();
    const big = page.locator('.commit-pop.big');
    await big.getByRole('button', { name: 'Unified' }).click();
    // A file with lines both added and deleted.
    const file =
        (await big
            .locator('section', { has: page.locator('tr.add') })
            .filter({ has: page.locator('tr.del') })
            .first()
            .getAttribute('data-file')) ?? '';
    const section = big.locator(`section[data-file="${file}"]`);
    const lines = async (): Promise<string[]> => (await sessionText(page, file)).split('\n');
    const before = await lines();

    // The first added line: its button asks, then the line goes and nothing else.
    const added = section.locator('tr.add').first();
    const addedAt = Number(await added.locator('td.no').nth(1).innerText());
    await added.locator('td.tx').hover();
    await added.getByRole('button', { name: 'Revert line' }).click();
    await expect(page.locator('.confirm')).toContainText('Revert this line in');
    await page.locator('.confirm [data-confirm]').click();
    await expect.poll(lines).toEqual(before.toSpliced(addedAt - 1, 1));

    // A deleted line comes back where it was, the lines around it as they are.
    const removed = section.locator('tr.del').first();
    const text = await removed.locator('td.tx').innerText();
    const now = await lines();
    await removed.locator('td.tx').hover();
    await removed.getByRole('button', { name: 'Revert line' }).click();
    await page.locator('.confirm [data-confirm]').click();
    await expect.poll(async () => (await lines()).length).toBe(now.length + 1);
    expect((await lines()).filter(l => !now.includes(l))).toEqual([text.trimEnd()]);
});

test('a deleted file offers no revert of a single line, only of the file', async ({ page }) => {
    await openDemo(page);
    await page.keyboard.press('Control+Shift+E');
    await page.locator('.filelist [data-path="refs.bib"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await expect(page.locator('.filelist [data-path="refs.bib"]')).toHaveCount(0);
    await page.locator('.monaco-editor').first().click();
    await page.keyboard.press('Control+S');
    await page.locator('.commit-pop .row', { hasText: 'refs.bib' }).click();
    await page.locator('.commit-pop.big').getByRole('button', { name: 'Unified' }).click();
    const section = page.locator('.commit-pop.big section[data-file="refs.bib"]');
    await expect(section.locator('tr.del').first()).toBeVisible();
    await section.locator('tr.del td.tx').first().hover();
    await expect(section.getByRole('button', { name: 'Revert line' })).toHaveCount(0);
    await expect(section.locator('.lrev')).toHaveCount(0);
});

test('a line revert asked for is called off when someone moves the line before it is confirmed', async ({ page }) => {
    await openDemo(page);
    await page.locator('.monaco-editor').first().click();
    await page.keyboard.press('Control+S');
    await page.locator('.commit-pop .row').first().click();
    const big = page.locator('.commit-pop.big');
    await big.getByRole('button', { name: 'Unified' }).click();
    const file =
        (await big
            .locator('section', { has: page.locator('tr.add') })
            .first()
            .getAttribute('data-file')) ?? '';
    const added = big.locator(`section[data-file="${file}"] tr.add`).first();
    await added.locator('td.tx').hover();
    await added.getByRole('button', { name: 'Revert line' }).click();
    await expect(page.locator('.confirm')).toContainText('Revert this line in');
    // Someone else in the room adds a line at the top of the file meanwhile.
    const edited = await page.evaluate(f => {
        const s = (Reflect.get(window, '__papersTest') as { session: { files: Record<string, string>; source: { replace(f: string, t: string): void } | null } }).session;
        if (s.source === null) throw new Error('no room text');
        const text = `% added above\n${s.files[f] ?? ''}`;
        s.source.replace(f, text);
        return text;
    }, file);
    await expect(page.locator('.confirm')).toHaveCount(0);
    expect(await sessionText(page, file)).toBe(edited);
});

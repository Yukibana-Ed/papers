import { expect, test, type Page } from '@playwright/test';
import { openComments, openDemo } from './support.ts';

/** Rests the pointer on the first commented text in the source editor. */
async function hoverMark(page: Page): Promise<void> {
    const mark = page.locator('.monaco-editor .cm-anchor').first();
    await expect(mark).toBeVisible();
    const box = await mark.boundingBox();
    if (!box) throw new Error('mark not visible');
    await page.mouse.move(box.x + 3, box.y + box.height / 2);
    await page.mouse.move(box.x + 6, box.y + box.height / 2);
}

/** Writes a comment of mine on the first line of the source and returns its card. */
async function myComment(page: Page, text: string) {
    await page.locator('.monaco-editor .view-lines').click();
    await page.keyboard.press('Control+Home');
    await page.keyboard.press('Shift+End');
    await page.keyboard.press('Control+Alt+M');
    await page.keyboard.type(text);
    await page.keyboard.press('Control+Enter');
    // A new thread is the current one: its card stays this locator while its text is being edited.
    const card = page.locator('.cm-card.is-active');
    await expect(card.locator('.cm-body', { hasText: text })).toBeVisible();
    return card;
}

test.describe('comment view', () => {
    test('resting on commented text opens its thread, which closes when the pointer leaves', async ({ page }) => {
        await openDemo(page);
        await hoverMark(page);
        const card = page.locator('.hv-card');
        await expect(card).toBeVisible();
        await expect(card.locator('.cm-node').first()).toBeVisible();
        await expect(card.locator('button.cm-reply').first()).toBeVisible();
        await page.mouse.move(5, 890);
        await expect(card).toBeHidden();
    });

    test('Ctrl+Alt+M on commented text opens its comments, focused; Escape closes them', async ({ page }) => {
        await openDemo(page);
        await page.locator('.monaco-editor .cm-anchor').first().click();
        await page.keyboard.press('Control+Alt+M');
        const card = page.locator('.hv-card');
        await expect(card).toBeFocused();
        await expect(card.locator('.cm-node').first()).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(card).toBeHidden();
    });

    test('Reply in the hover card opens the box where the reply lands, and sends it there', async ({ page }) => {
        await openDemo(page);
        await hoverMark(page);
        const card = page.locator('.hv-card');
        await card.locator('button.cm-reply').first().click();
        await expect(card.locator('.cm-kids .composer .cm-rich')).toBeFocused();
        await page.keyboard.type('answered from the hover');
        await page.keyboard.press('Control+Enter');
        await expect(card.locator('.cm-kids .cm-body', { hasText: 'answered from the hover' })).toBeVisible();
        // Pinned by the click: it stays until Escape.
        await page.mouse.move(5, 890);
        await expect(card).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(card).toBeHidden();
    });

    test('the arrow at the left folds and unfolds replies', async ({ page }) => {
        await openDemo(page);
        await openComments(page);
        const card = page.locator('.cm-card:not(.is-resolved):not(.sg-card)', { has: page.locator('.cm-foot.has-fold') }).first();
        await card.locator('.cm-quote').click();
        const more = card.locator('.cm-node > .cm-foot > .cm-more').first();
        await expect(more).toHaveAttribute('aria-expanded', 'true');
        await expect(card.locator('.cm-kids').first()).toBeVisible();
        // The arrow is at the card's left edge, under the avatar.
        const arrow = await more.locator('.cm-chev').boundingBox();
        const avatar = await card.locator('.cm-head').first().boundingBox();
        expect(arrow && avatar && Math.abs(arrow.x - avatar.x)).toBeLessThan(4);
        await more.click();
        await expect(more).toHaveAttribute('aria-expanded', 'false');
        await expect(card.locator('.cm-kids')).toHaveCount(0);
    });

    test('my comment can be edited in place and deleted; with replies it stays as Deleted comment', async ({ page }) => {
        await openDemo(page);
        await openComments(page);
        const card = await myComment(page, 'first words');
        await card.locator('.cm-head').first().hover();
        await card.locator('[data-tip="Edit"]').first().click();
        await expect(card.locator('.composer .cm-rich')).toBeFocused();
        await page.keyboard.type(' and more');
        await card.locator('.composer button', { hasText: 'Save' }).click();
        await expect(card.locator('.cm-body', { hasText: 'first words and more' })).toBeVisible();
        await expect(card.locator('.cm-when', { hasText: 'edited' })).toBeVisible();

        await card.locator('button.cm-reply').first().click();
        await page.keyboard.type('an answer');
        await page.keyboard.press('Control+Enter');
        await expect(card.locator('.cm-kids .cm-body', { hasText: 'an answer' })).toBeVisible();

        await card.locator('.cm-head').first().hover();
        await card.locator('[data-tip="Delete"]').first().click();
        await expect(card.locator('.cm-tomb', { hasText: 'Deleted comment' })).toBeVisible();
        await expect(card.locator('.cm-kids .cm-body', { hasText: 'an answer' })).toBeVisible();
    });
});

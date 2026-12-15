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
    test('with the Comments panel closed, a comment on the source is written in a box under the selection, and the panel stays closed', async ({ page }) => {
        await openDemo(page);
        await page.locator('.monaco-editor .view-lines').click();
        await page.keyboard.press('Control+Home');
        await page.keyboard.press('Shift+End');
        await page.keyboard.press('Control+Alt+M');
        const box = page.locator('.comment-box');
        await expect(box.locator('.cm-rich')).toBeFocused();
        const line = await page.locator('.monaco-editor .view-line').first().boundingBox();
        const under = await box.boundingBox();
        expect(line && under && under.y).toBeGreaterThanOrEqual((line?.y ?? 0) + (line?.height ?? 0) - 1);
        await page.keyboard.type('noted inline');
        await page.keyboard.press('Control+Enter');
        await expect(box).toBeHidden();
        await expect(page.locator('.cm-list')).toHaveCount(0);
        // Back in the editor, where the text is now commented; the panel, opened, holds the comment as the current one.
        await expect(page.locator('.editor-host .monaco-editor.focused')).toBeAttached();
        await page.keyboard.press('Control+Shift+M');
        await expect(page.locator('.cm-card.is-active .cm-body', { hasText: 'noted inline' })).toBeVisible();

        // Escape gives an empty box up.
        await page.locator('.monaco-editor .view-lines').click();
        await page.keyboard.press('Control+Shift+M');
        await expect(page.locator('.cm-list')).toHaveCount(0);
        await page.keyboard.press('Control+End');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('End');
        await page.keyboard.press('Shift+Home');
        await page.keyboard.press('Control+Alt+M');
        await expect(box.locator('.cm-rich')).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(box).toBeHidden();
    });

    test('a comment written in the box under the selection is posted on its text, after someone inserted lines above it', async ({ page }) => {
        await openDemo(page);
        await page.locator('.monaco-editor .view-lines').click();
        await page.keyboard.press('Control+Home');
        await page.keyboard.press('Shift+End');
        await page.keyboard.press('Control+Alt+M');
        const box = page.locator('.comment-box');
        await expect(box.locator('.cm-rich')).toBeFocused();
        const first = await page.evaluate(() => {
            const s = (Reflect.get(window, '__papersTest') as { session: { activeFile: string; files: Record<string, string> } }).session;
            return (s.files[s.activeFile] ?? '').split('\n')[0] ?? '';
        });
        expect(first.length).toBeGreaterThan(0);
        await page.keyboard.type('still on its text');
        // Someone else in the room inserts two lines above the selection while the comment is written.
        await page.evaluate(() => {
            const s = (
                Reflect.get(window, '__papersTest') as { session: { activeFile: string; files: Record<string, string>; source: { replace(f: string, t: string): void } | null } }
            ).session;
            if (s.source === null) throw new Error('no room text');
            s.source.replace(s.activeFile, `% inserted above\n% and again\n${s.files[s.activeFile] ?? ''}`);
        });
        await expect(page.locator('.monaco-editor .view-line').first()).toContainText('% inserted above');
        await expect(box.locator('.cm-rich')).toBeFocused();
        await page.keyboard.press('Control+Enter');
        await expect(box).toBeHidden();
        const posted = await page.evaluate(() => {
            const s = (
                Reflect.get(window, '__papersTest') as {
                    session: {
                        activeThread: string | null;
                        threads: { id: string; draft?: boolean; range?: { startLineNumber: number; endLineNumber: number }; root: { body: string } }[];
                    };
                }
            ).session;
            return s.threads.find(t => t.id === s.activeThread) ?? null;
        });
        expect(posted).toMatchObject({ range: { startLineNumber: 3, endLineNumber: 3 }, root: { body: 'still on its text' } });
        expect(posted?.draft).toBeUndefined();
        // The mark is on the text that was selected, two lines down now (Monaco draws it in a span per token).
        await expect.poll(async () => (await page.locator('.monaco-editor .cm-anchor.cm-active').allTextContents()).join('').replaceAll('\u00a0', ' ')).toBe(first);
    });

    test('a comment box under the selection given up leaves no draft behind', async ({ page }) => {
        await openDemo(page);
        const drafts = (): Promise<number> =>
            page.evaluate(() => (Reflect.get(window, '__papersTest') as { session: { threads: { draft?: boolean }[] } }).session.threads.filter(t => t.draft === true).length);
        await page.locator('.monaco-editor .view-lines').click();
        await page.keyboard.press('Control+Home');
        await page.keyboard.press('Shift+End');
        await page.keyboard.press('Control+Alt+M');
        await expect(page.locator('.comment-box .cm-rich')).toBeFocused();
        await expect(page.locator('.monaco-editor .cm-anchor.cm-draft').first()).toBeVisible();
        expect(await drafts()).toBe(1);
        await page.keyboard.press('Escape');
        await expect(page.locator('.comment-box')).toBeHidden();
        await expect(page.locator('.monaco-editor .cm-anchor.cm-draft')).toHaveCount(0);
        expect(await drafts()).toBe(0);
    });

    test('the Comments panel opening takes the draft from the box under the selection, with what was typed in it', async ({ page }) => {
        await openDemo(page);
        const drafts = (): Promise<{ body: string; draft: boolean }[]> =>
            page.evaluate(() =>
                (Reflect.get(window, '__papersTest') as { session: { threads: { draft?: boolean; root: { body: string } }[] } }).session.threads.map(t => ({
                    body: t.root.body,
                    draft: t.draft === true,
                })),
            );
        const before = (await drafts()).length;
        await page.locator('.monaco-editor .view-lines').click();
        await page.keyboard.press('Control+Home');
        await page.keyboard.press('Shift+End');
        await page.keyboard.press('Control+Alt+M');
        const box = page.locator('.comment-box');
        await expect(box.locator('.cm-rich')).toBeFocused();
        await page.keyboard.type('half written');
        await openComments(page);
        // One composer for the draft: the box went, and the panel's card has the text.
        await expect(box).toHaveCount(0);
        const card = page.locator('.cm-card.is-active');
        await expect(card.locator('.cm-rich')).toBeFocused();
        await expect(card.locator('.cm-rich')).toHaveText('half written');
        await page.keyboard.press('End');
        await page.keyboard.type(', then finished');
        await page.keyboard.press('Control+Enter');
        await expect(page.locator('.cm-card.is-active .cm-body', { hasText: 'half written, then finished' })).toBeVisible();
        const after = await drafts();
        expect(after).toHaveLength(before + 1);
        expect(after.filter(t => t.draft)).toEqual([]);
        expect(after.filter(t => t.body === 'half written, then finished')).toHaveLength(1);
    });

    test('Comment on another selection while the box under the selection holds text keeps that box and its text', async ({ page }) => {
        await openDemo(page);
        await page.locator('.monaco-editor .view-lines').click();
        await page.keyboard.press('Control+Home');
        await page.keyboard.press('Shift+End');
        await page.keyboard.press('Control+Alt+M');
        const box = page.locator('.comment-box');
        await expect(box.locator('.cm-rich')).toBeFocused();
        await page.keyboard.type('keep me');
        await page.locator('.monaco-editor .view-lines').click();
        await page.keyboard.press('Control+End');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('End');
        await page.keyboard.press('Shift+Home');
        await page.keyboard.press('Control+Alt+M');
        await expect(box).toHaveCount(1);
        await expect(box.locator('.cm-rich')).toBeFocused();
        await expect(box.locator('.cm-rich')).toHaveText('keep me');
        const drafts = await page.evaluate(
            () => (Reflect.get(window, '__papersTest') as { session: { threads: { draft?: boolean }[] } }).session.threads.filter(t => t.draft === true).length,
        );
        expect(drafts).toBe(1);
    });

    test('the box under the selection follows its text as the editor scrolls', async ({ page }) => {
        await openDemo(page);
        // A file long enough to scroll: someone in the room adds lines at its end.
        await page.evaluate(() => {
            const s = (
                Reflect.get(window, '__papersTest') as { session: { activeFile: string; files: Record<string, string>; source: { replace(f: string, t: string): void } | null } }
            ).session;
            if (s.source === null) throw new Error('no room text');
            s.source.replace(s.activeFile, `${s.files[s.activeFile] ?? ''}${'%\n'.repeat(80)}`);
        });
        await page.locator('.monaco-editor .view-lines').click();
        await page.keyboard.press('Control+Home');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Shift+End');
        await page.keyboard.press('Control+Alt+M');
        const box = page.locator('.comment-box');
        await expect(box.locator('.cm-rich')).toBeFocused();
        await page.keyboard.type('scrolled');
        const y = async (): Promise<number> => (await box.boundingBox())?.y ?? Number.NaN;
        const before = await y();
        const editor = await page.locator('.editor-host .monaco-editor').boundingBox();
        if (!editor) throw new Error('no editor');
        await page.mouse.move(editor.x + editor.width / 2, editor.y + editor.height / 2);
        await page.mouse.wheel(0, 44);
        await expect.poll(y).toBeLessThan(before - 30);
        await expect(box.locator('.cm-rich')).toHaveText('scrolled');
    });

    test('with the Comments panel open, a comment on the source is written in the panel, scrolled to it', async ({ page }) => {
        await openDemo(page);
        await openComments(page);
        const list = page.locator('.cm-list');
        await list.evaluate(el => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
        await page.locator('.monaco-editor .view-lines').click();
        await page.keyboard.press('Control+Home');
        await page.keyboard.press('Shift+End');
        await page.keyboard.press('Control+Alt+M');
        await expect(page.locator('.comment-box')).toHaveCount(0);
        const card = page.locator('.cm-card.is-active');
        await expect(card.locator('.cm-rich')).toBeFocused();
        await expect(card).toBeInViewport();
    });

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
        // The arrow is at the card's left edge, under the avatar: measured once it has turned (its box is wider while
        // it turns).
        const chev = more.locator('.cm-chev');
        await chev.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
        const arrow = await chev.boundingBox();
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
        await card.locator('[data-tip="More"]').first().click();
        await page.getByRole('menuitem', { name: 'Edit' }).click();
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
        await card.locator('[data-tip="More"]').first().click();
        await page.getByRole('menuitem', { name: 'Delete comment' }).click();
        await expect(card.locator('.cm-tomb', { hasText: 'Deleted comment' })).toBeVisible();
        await expect(card.locator('.cm-kids .cm-body', { hasText: 'an answer' })).toBeVisible();
    });

    test('a comment takes reactions, and its thread an assignee, from its buttons', async ({ page }) => {
        await openDemo(page);
        await openComments(page);
        const card = await myComment(page, 'react to me');
        const head = card.locator('.cm-head').first();
        await head.hover();
        await head.locator('[data-tip="React"]').click();
        await expect(page.getByRole('menuitemcheckbox')).toHaveCount(10);
        await page.getByRole('menuitemcheckbox', { name: 'Fire' }).click();
        const chip = card.locator('.cm-react', { hasText: '🔥' });
        await expect(chip).toHaveAttribute('aria-pressed', 'true');
        await expect(chip).toContainText('1');

        await head.hover();
        await head.locator('[data-tip="More"]').click();
        await expect(page.getByRole('menuitem', { name: 'Assign to' })).toBeFocused();
        await page.keyboard.press('ArrowRight');
        await expect(page.getByRole('menuitemradio', { name: 'You' })).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(card.locator('.cm-assignee', { hasText: 'You' })).toBeVisible();

        await head.hover();
        await head.locator('[data-tip="More"]').click();
        await expect(page.getByRole('menuitem', { name: 'Assign to' })).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('menu')).toHaveCount(0);
        await expect(head.locator('[data-tip="More"]')).toBeFocused();

        await chip.click();
        await expect(card.locator('.cm-react')).toHaveCount(0);
    });
});

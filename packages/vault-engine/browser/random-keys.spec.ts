// Invariants of the editor under random keys, in a note with properties and a table: the keyboard is always somewhere, no
// property shows twice, nothing throws, and undoing everything gives back the note. The keys follow from the seed; these
// seeds each lost the keyboard once.
import { expect, test } from '@playwright/test';

import { type Globals, open, text } from './note.ts';

const NOTE = `---
title: One # c
see: "[[Other]]"
tags:
  - a
  - b
done: false
year: 1977
map: {x: 1}
empty:
---
Body

| a | b |
| - | - |
| one | 2 |
| x\\|y | |

end
`;

// Escape and then Tab leaves the editor, so neither Shift+Tab nor Tab is judged by where the browser goes from there.
const KEYS = `ArrowUp ArrowDown ArrowLeft ArrowRight ArrowUp ArrowDown Tab Enter Enter Escape Backspace Delete Space a b , | 1 : # [ -
    Control+Backspace Control+z Control+Shift+z Control+; Shift+ArrowUp Shift+ArrowDown Alt+ArrowDown Control+a Home End Shift+Enter
    Control+Home Control+End Shift+End`.split(/\s+/);

for (const seed of [15849, 39606, 79201, 205905, 269257, 324690])
    test(`holds under random keys, seed ${seed}`, async ({ page }) => {
        const errors: string[] = [];
        page.on('pageerror', e => errors.push(e.message));
        await open(page, NOTE);
        let state = seed;
        const pressed: string[] = [];
        for (let i = 0; i < 80; i++) {
            state = (state * 48271) % 2147483647;
            const key = KEYS[state % KEYS.length] ?? 'a';
            if (key === 'Tab' && pressed.at(-1) === 'Escape') continue;
            pressed.push(key);
            await page.keyboard.press(key);
            const now = await page.evaluate(() => {
                const names = [...document.querySelectorAll('.metadata-property')].map(el => el.getAttribute('data-property-key'));
                return { lost: document.activeElement === document.body, twice: new Set(names).size !== names.length };
            });
            expect({ ...now, errors }, pressed.join(' ')).toEqual({ lost: false, twice: false, errors: [] });
        }
        await page.evaluate(() => (window as unknown as Globals).app.workspace.activeLeaf.view.cmView.focus());
        for (let i = 0; i < 100; i++) await page.keyboard.press('Control+z');
        expect(await text(page), pressed.join(' ')).toBe(NOTE);
        expect(errors).toEqual([]);
    });

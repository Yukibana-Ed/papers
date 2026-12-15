import { describe, expect, it } from 'vitest';
import { listEnter, markdownFolds } from '#lib/editor/markdown.ts';

const doc = [
    '# Notes', // 1
    '', // 2
    'Intro.', // 3
    '', // 4
    '## Lists', // 5
    '', // 6
    '- one', // 7
    '  still one', // 8
    '- two', // 9
    '', // 10
    '```python', // 11
    'def f(x):', // 12
    '    return x', // 13
    '```', // 14
    '', // 15
    '## Table', // 16
    '', // 17
    '| a | b |', // 18
    '|---|---|', // 19
    '| 1 | 2 |', // 20
    '', // 21
    '> quoted', // 22
    '> twice', // 23
    '', // 24
    '<!-- #region more -->', // 25
    'Hidden.', // 26
    '<!-- #endregion -->', // 27
    '', // 28
].join('\n');

describe('Markdown folding', () => {
    const folds = markdownFolds(doc);
    const has = (start: number, end: number, kind?: string): void => {
        expect(folds).toContainEqual(kind ? { start, end, kind } : { start, end });
    };

    it('folds each heading up to the next of its level or above, leaving a blank line before it shown', () => {
        has(1, 27);
        has(5, 14);
        has(16, 27);
    });

    it('folds list items, fenced code, tables and quotes that span lines', () => {
        has(7, 8);
        has(11, 14);
        has(18, 20);
        has(22, 23);
    });

    it('folds a region between its markers', () => {
        has(25, 27, 'region');
    });

    it('leaves out a block of one line', () => {
        expect(folds.some(f => f.start === 9)).toBe(false);
        expect(folds.every(f => f.end > f.start)).toBe(true);
    });
});

describe('Enter on a Markdown list item', () => {
    it('continues the list with the same bullet, or the next number', () => {
        expect(listEnter(['- one'], 1, 6)).toEqual({ continue: '- ' });
        expect(listEnter(['  * nested'], 1, 11)).toEqual({ continue: '  * ' });
        expect(listEnter(['9. nine'], 1, 8)).toEqual({ continue: '10. ' });
        expect(listEnter(['3)  three'], 1, 10)).toEqual({ continue: '4)  ' });
        expect(listEnter(['01. one'], 1, 8)).toEqual({ continue: '02. ' });
        expect(listEnter(['09. nine'], 1, 9)).toEqual({ continue: '10. ' });
        expect(listEnter(['099. x'], 1, 7)).toEqual({ continue: '100. ' });
    });

    it('continues a task list with an open box', () => {
        expect(listEnter(['- [x] done'], 1, 11)).toEqual({ continue: '- [ ] ' });
    });

    it('moves what follows the caret to the next item, the caret being anywhere in the text', () => {
        expect(listEnter(['- one two'], 1, 6)).toEqual({ continue: '- ' });
    });

    it('ends the list on an empty item, keeping its indent', () => {
        expect(listEnter(['- '], 1, 3)).toEqual({ end: '' });
        expect(listEnter(['  1. '], 1, 6)).toEqual({ end: '  ' });
        expect(listEnter(['- [ ] '], 1, 7)).toEqual({ end: '' });
    });

    it('is plain elsewhere: off a list, or inside the marker', () => {
        expect(listEnter(['Text.'], 1, 6)).toBeNull();
        expect(listEnter(['-not a list'], 1, 3)).toBeNull();
        expect(listEnter(['- one'], 1, 1)).toBeNull();
        expect(listEnter(['12. twelve'], 1, 2)).toBeNull();
    });

    it('is plain on a thematic break', () => {
        for (const rule of ['* * *', '- - -', '***', '---', '  -  -  -', '*\t*\t*', '_ _ _']) expect(listEnter([rule], 1, rule.length + 1)).toBeNull();
        expect(listEnter(['- - x'], 1, 6)).toEqual({ continue: '- ' });
    });

    it('is plain in fenced code, and in front matter', () => {
        const code = ['Some code:', '', '```md', '- in code', '```', '- after'];
        expect(listEnter(code, 4, 10)).toBeNull();
        expect(listEnter(code, 6, 8)).toEqual({ continue: '- ' });
        const tilde = ['~~~~', '- in code', '~~~', '- still in code', '~~~~', '- after'];
        expect(listEnter(tilde, 2, 10)).toBeNull();
        expect(listEnter(tilde, 4, 16)).toBeNull();
        expect(listEnter(tilde, 6, 8)).toEqual({ continue: '- ' });
        const nested = ['- item', '  ```', '  - in code', '  ```', '- next'];
        expect(listEnter(nested, 3, 12)).toBeNull();
        expect(listEnter(nested, 5, 7)).toEqual({ continue: '- ' });
        const open = ['```', '- in code to the end'];
        expect(listEnter(open, 2, 5)).toBeNull();
        const front = ['---', 'tags:', '- one', '- two', '---', '', '- text'];
        expect(listEnter(front, 3, 6)).toBeNull();
        expect(listEnter(front, 4, 6)).toBeNull();
        expect(listEnter(front, 7, 7)).toEqual({ continue: '- ' });
        expect(listEnter(['---', 'title: x', '...', '- text'], 4, 7)).toEqual({ continue: '- ' });
        // Not closed, the first line is a rule, and no front matter.
        expect(listEnter(['---', '- text'], 2, 7)).toEqual({ continue: '- ' });
    });
});

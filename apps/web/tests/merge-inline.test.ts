import { describe, expect, it } from 'vitest';
import { inlineDiff, mergeTokens, tokens } from '#lib/merge/inline.ts';

describe('tokens', () => {
    it('cuts words, white space and other characters apart, and joins back to the text', () => {
        expect(tokens('a_b = f(x2);  ok')).toEqual(['a_b', ' ', '=', ' ', 'f', '(', 'x2', ')', ';', '  ', 'ok']);
        expect(tokens('éte\nx').join('')).toBe('éte\nx');
    });
});

describe('inlineDiff', () => {
    it('gives the words one text removed and the other added, neighbours joined', () => {
        const d = inlineDiff('the quick fox', 'the slow red fox');
        expect(d?.removed).toEqual([{ start: 4, end: 9 }]);
        expect(inlineDiff('a b c d', 'a X c Y')?.added).toEqual([
            { start: 2, end: 3 },
            { start: 6, end: 7 },
        ]);
        expect(inlineDiff('a b c', 'a X Y')?.added).toEqual([{ start: 2, end: 5 }]);
        expect(d?.added).toEqual([{ start: 4, end: 12 }]);
    });
});

describe('mergeTokens', () => {
    it('takes both sides when they changed different words of a line', () => {
        expect(mergeTokens('x = 1 + y;', 'x = 2 + y;', 'x = 1 + z;')).toBe('x = 2 + z;');
    });
    it('takes a change both made the same way once, and either side when the other kept the base', () => {
        expect(mergeTokens('a b', 'a c', 'a c')).toBe('a c');
        expect(mergeTokens('a b', 'a b', 'a c')).toBe('a c');
    });
    it('gives up where both changed the same words differently', () => {
        expect(mergeTokens('x = 1;', 'x = 2;', 'x = 3;')).toBeNull();
    });
});

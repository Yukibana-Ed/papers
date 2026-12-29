// Tab and Shift+Tab: what each does to a list, to other text and to its numbers, and that a list stays one as the reading
// view's parser sees it.

import { indentUnit } from '@codemirror/language';
import { EditorSelection, EditorState, type StateCommand } from '@codemirror/state';
import * as fc from 'fast-check';
import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';

import { noteLanguage } from '../src/editor-tree.ts';
import { breakIndentedLine, tab, unindentLines } from '../src/indenting.ts';

/** What `command` makes of `marked`, a text with its selection between « and »; tabs are written →. */
function run(command: StateCommand, marked: string, unit = '\t'): string {
    const text = marked.replaceAll('→', '\t');
    const from = text.indexOf('«');
    const to = text.indexOf('»') - 1;
    let state = EditorState.create({
        doc: text.replace('«', '').replace('»', ''),
        selection: EditorSelection.single(from, to),
        extensions: [noteLanguage.extension, indentUnit.of(unit)],
    });
    expect(command({ state, dispatch: tr => (state = tr.state) })).toBe(true);
    const { main } = state.selection;
    const doc = state.doc.toString();
    return `${doc.slice(0, main.from)}«${doc.slice(main.from, main.to)}»${doc.slice(main.to)}`.replaceAll('\t', '→');
}

const SPACES = '    ';

describe('Tab', () => {
    it.each([
        ['puts an item under the one above it', '- a\n- b«»', '- a\n→- b«»'],
        ['works on an empty item, as after Enter', '- a\n- «»', '- a\n→- «»'],
        ['keeps the cursor in the text', '- a\n- b«»c', '- a\n→- b«»c'],
        ['takes what is under the item along', '- a\n- «»b\n→- c\n→  more\n\n→  text\n- d', '- a\n→- «»b\n→→- c\n→→  more\n\n→→  text\n- d'],
        ['leaves an item that has none above it', '- a«»\n- b', '- a«»\n- b'],
        ['leaves an item that is as deep as it can be', '- a\n→- b«»', '- a\n→- b«»'],
        ['puts it beside what is under the item above', '- a\n  - b\n- c«»', '- a\n  - b\n  - c«»'],
        ['moves all selected items', '- a\n- «b\n- c»\n- d', '- a\n→- «b\n→- c»\n- d'],
        ['moves a selected item and what is under it once', '- a\n- «b\n→- c\n- d»', '- a\n→- «b\n→→- c\n→- d»'],
        ['does not take the line the selection only ends at', '- a\n- «b\n»- c', '- a\n→- «b\n»- c'],
        ['goes under an item of another kind of list', '1. a\n- b«»', '1. a\n→- b«»'],
        ['goes far enough for a wide number', '100. a\n101. b«»', '100. a\n→→1. b«»'],
        ['goes under an item with a tab after its mark', '-→a\n- b«»', '-→a\n→- b«»'],
        ['moves tasks', '- [ ] a\n- [x] b«»', '- [ ] a\n→- [x] b«»'],
        ['stays in a quote', '> - a\n> - b«»', '> - a\n>     - b«»'],
        ['stays in a callout in a callout', '> [!note]\n> > - a\n> > - b«»', '> [!note]\n> > - a\n> >     - b«»'],
        ['numbers the lists it changes', '1. a\n2. b«»\n3. c\n4. d', '1. a\n→1. b«»\n2. c\n3. d'],
        ['numbers on from what is under the item above', '1. a\n→1. b\n2. c«»\n3. d', '1. a\n→1. b\n→2. c«»\n2. d'],
        ['leaves a list with one number for all', '1. a\n1. b«»\n1. c', '1. a\n→1. b«»\n1. c'],
        ['writes a tab in text', 'one «»two', 'one →«»two'],
        ['writes a tab in code', '```\n«»x\n```', '```\n→«»x\n```'],
        ['moves selected text', 'a «b\n\nc» d', '→a «b\n\n→c» d'],
        ['moves selected lines of a list in code as text', '```\n«- a\n- b»\n```', '```\n→«- a\n→- b»\n```'],
        ['leaves the properties when all is selected', '«---\na: 1\n---\ntext»', '«---\na: 1\n---\n→text»'],
        ['moves selected properties by two spaces', '---\na:\n«- b\n- c»\n---\n', '---\na:\n  «- b\n  - c»\n---\n'],
        ['writes two spaces in properties', '---\na:\n«»- b\n---\n', '---\na:\n  «»- b\n---\n'],
    ])('%s', (_, before, after) => expect(run(tab, before)).toBe(after));

    it('uses spaces when tabs are off, to the next step', () => {
        expect(run(tab, '- a\n- b«»', SPACES)).toBe('- a\n    - b«»');
        expect(run(tab, 'ab«»c', SPACES)).toBe('ab  «»c');
        expect(run(tab, '«a\nb»', SPACES)).toBe('    «a\n    b»');
    });
});

describe('Shift+Tab', () => {
    it.each([
        ['puts an item beside the one it is under', '- a\n→- b«»', '- a\n- b«»'],
        ['whatever its indent is made of', '- a\n  - b\n    - c«»', '- a\n  - b\n  - c«»'],
        ['takes what is under the item along', '- a\n→- b«»\n→→- c\n→→  more', '- a\n- b«»\n→- c\n→  more'],
        ['leaves an item that is out already', '- a«»\n→- b', '- a«»\n→- b'],
        ['stays in a quote', '> - a\n>     - b«»', '> - a\n> - b«»'],
        ['numbers the lists it changes', '1. a\n→1. b\n→2. c«»\n2. d', '1. a\n→1. b\n2. c«»\n3. d'],
        ['numbers what stays from one', '1. a\n→1. b«»\n→2. c\n2. d', '1. a\n2. b«»\n→1. c\n3. d'],
        ['moves other lines a step', '→→a«»', '→a«»'],
        ['at most by what they have', '  a«»', 'a«»'],
        ['does nothing without an indent', 'a«»b', 'a«»b'],
        ['moves properties by two spaces', '---\na:\n    - b«»\n---\n', '---\na:\n  - b«»\n---\n'],
    ])('%s', (_, before, after) => expect(run(unindentLines, before)).toBe(after));
});

describe('Enter in an indented line', () => {
    it.each([
        ['→one«» two', '→one\n→«»two'],
        ['    one«»', '    one\n    «»'],
        ['  →a «b\nc» d', '  →a \n  →«»d'],
        ['→«»', '\n→«»'],
        ['  «»  a', '\n  «»  a'],
    ])('%s', (before, after) => expect(run(breakIndentedLine, before)).toBe(after));

    it('leaves other lines to the editor', () => {
        const state = EditorState.create({ doc: 'a\n\tb', selection: { anchor: 1 } });
        expect(breakIndentedLine({ state, dispatch: () => expect.unreachable() })).toBe(false);
    });
});

/** The items of the lists of `source`, in order, as the reading view's parser finds them: how deep each is, and its text. */
function outline(source: string): [depth: number, text: string][] {
    const items: [number, string][] = [];
    let depth = 0;
    for (const token of new MarkdownIt().parse(source, {})) {
        if (token.type === 'list_item_open') depth++;
        if (token.type === 'list_item_close') depth--;
        if (token.type === 'inline') items.push([depth, token.content]);
    }
    return items;
}

describe('any list', () => {
    // Each item is at most one deeper than the one before it.
    const lists = fc
        .array(fc.record({ deeper: fc.integer({ min: -3, max: 1 }), numbered: fc.boolean() }), { minLength: 1, maxLength: 8 })
        .chain(items =>
            fc.record({ items: fc.constant(items), at: fc.nat({ max: items.length - 1 }), unit: fc.constantFrom('\t', SPACES, '  ', '   '), gap: fc.constantFrom(' ', '\t') }),
        )
        .map(({ items, at, unit, gap }) => {
            const depths: number[] = [];
            for (const { deeper } of items) depths.push(depths.length ? Math.max(0, (depths.at(-1) ?? 0) + deeper) : 0);
            // A number takes three columns, and a tab after a mark goes to the fourth, so less does not go under them.
            const space = unit === '  ' || unit === '   ' ? ' ' : gap;
            const lines = items.map(({ numbered }, i) => `${unit.repeat(depths[i] ?? 0)}${numbered && unit !== '  ' ? '1.' : '-'}${space}i${i}${i === at ? '«»' : ''}`);
            return { depths, at, text: lines.join('\n') };
        });
    const unmarked = (text: string) => text.replaceAll('→', '\t').replace('«»', '');

    it('has the item and what is under it one deeper after Tab, and as before after Shift+Tab', () => {
        fc.assert(
            fc.property(lists, ({ depths, at, text }) => {
                const before = outline(unmarked(text));
                expect(before.map(([depth]) => depth - 1)).toEqual(depths);
                const own = depths[at] ?? 0;
                const end = depths.findIndex((depth, i) => i > at && depth <= own);
                const above = depths.slice(0, at).findLast(depth => depth <= own) === own;
                const inside = run(tab, text);
                expect(outline(unmarked(inside))).toEqual(before.map(([depth, name], i) => [above && i >= at && (end < 0 || i < end) ? depth + 1 : depth, name]));
                if (above) expect(outline(unmarked(run(unindentLines, inside)))).toEqual(before);
            }),
            { numRuns: 500 },
        );
    });
});

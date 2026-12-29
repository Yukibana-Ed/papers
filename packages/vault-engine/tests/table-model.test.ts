// Tables as text: where the cells are, against the parsers of the reading view and the editor, and what each change keeps.

import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import * as fc from 'fast-check';
import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';

import { noteLanguage, noteTree } from '../src/editor-tree.ts';
import * as model from '../src/table-model.ts';
import { changeBetween } from '../src/util.ts';

const SIMPLE = '| b | n |\n| :-- | --: |\n| x | 10 |\n| y | 9 |\n|   | 1 |';

/** Text as one may type it in a cell. */
const typed = fc.stringMatching(/^[a-c|\\ \n*]{0,8}$/);
const aligns = fc.constantFrom<model.Align>('', 'left', 'center', 'right');
const tables: fc.Arbitrary<model.Table> = fc.tuple(fc.integer({ min: 1, max: 4 }), fc.constantFrom('', '  ')).chain(([width, indent]) =>
    fc.record({
        indent: fc.constant(indent),
        align: fc.array(aligns, { minLength: width, maxLength: width }),
        rows: fc.array(
            fc.array(
                typed.map(model.toCell).map(s => s.trim()),
                { minLength: width, maxLength: width },
            ),
            { minLength: 1, maxLength: 4 },
        ),
    }),
);

/** The cells of each row, as the reading view's parser finds them. */
function rendered(source: string): string[][] {
    const rows: string[][] = [];
    for (const token of new MarkdownIt().parse(source, {})) {
        if (token.type === 'tr_open') rows.push([]);
        if (token.type === 'inline') rows.at(-1)?.push(token.content);
    }
    return rows;
}

/** The cells of each row, as the editor's parser finds them; empty ones have no node. */
function parsed(source: string): string[][] {
    const start = EditorState.create({ doc: source, extensions: noteLanguage.extension });
    ensureSyntaxTree(start, source.length, 10_000);
    const rows: string[][] = [];
    noteTree(start.update({}).state).iterate({
        enter: n => {
            if (n.name === 'TableHeader' || n.name === 'TableRow') rows.push([]);
            if (n.name === 'TableCell') rows.at(-1)?.push(source.slice(n.from, n.to).trim());
        },
    });
    return rows;
}

describe('the text of a cell', () => {
    it('writes bars with a backslash and line breaks as <br>', () => {
        expect(model.toCell('a|b\nc')).toBe('a\\|b<br>c');
        expect(model.fromCell('[[Note\\|name]]')).toBe('[[Note|name]]');
        // A bar typed with its backslash is written once.
        expect(model.toCell('a\\|b')).toBe('a\\|b');
    });

    it('reads back what it writes, and writes back what it reads', () => {
        fc.assert(
            fc.property(typed, text => {
                const raw = model.toCell(text);
                expect(model.toCell(model.fromCell(raw))).toBe(raw);
                expect(model.rowSlots(`| ${raw} | x |`)).toHaveLength(2);
            }),
        );
    });
});

describe('a table', () => {
    it('is read as the reading view and the editor read it', () => {
        for (const source of [SIMPLE, 'a | b\n-- | --\nc | d', '| a |\n| - |\n| b\\|c |', '|a|b|\n|-|-|\n|c|', '| a | b |\n| - | - |\n|  | x |']) {
            const { rows } = model.parseTable(source);
            // The reading view's parser takes the backslash off a bar.
            expect(rows.map(row => row.map(model.fromCell))).toEqual(rendered(source));
            expect(rows.map(row => row.filter(Boolean))).toEqual(parsed(source));
        }
    });

    it('is the same after it is written and read', () => {
        fc.assert(
            fc.property(tables, table => {
                const source = model.formatTable(table);
                expect(model.parseTable(source)).toEqual(table);
                expect(new Set(source.split('\n').map(line => line.length)).size).toBe(1);
                expect(parsed(source)).toEqual(table.rows.map(row => row.filter(Boolean)));
            }),
        );
    });

    it('changes one cell and nothing else', () => {
        const lines = fc.constantFrom('| a | b | c |', 'a | b | c', '|a|b|c|', '|   |   |', '| a |', '  | a \\| b |  | c |', '| a | b | c | extra |');
        fc.assert(
            fc.property(lines, fc.integer({ min: 0, max: 2 }), typed, (line, column, text) => {
                const cells = (l: string) => model.rowSlots(l).map(({ from, to }) => l.slice(from, to).trim());
                const raw = model.toCell(text);
                const next = model.withCell(line, column, raw);
                const before = cells(line);
                while (before.length <= column) before.push('');
                expect(cells(next.line)).toEqual(before.with(column, raw.trim()));
                expect(next.line.slice(next.at, next.at + raw.length)).toBe(raw);
            }),
        );
    });

    it('keeps its bars in line while a cell is no wider than it was', () => {
        expect(model.withCell('| long name | 1 |', 0, 'ab', 11).line).toBe('| ab        | 1 |');
        expect(model.withCell('| ab        | 1 |', 0, 'long name!', 11).line).toBe('| long name! | 1 |');
    });

    it('sorts numbers by value, texts by the alphabet, and empty cells last', () => {
        const by = (column: number, descending: boolean) => model.sortRows(model.parseTable(SIMPLE), column, descending).rows.map(row => row[column]);
        expect(by(1, false)).toEqual(['n', '1', '9', '10']);
        expect(by(0, true)).toEqual(['b', 'y', 'x', '']);
        const sorted = (cells: string[]) =>
            model
                .sortRows({ indent: '', align: [''], rows: [['h'], ...cells.map(c => [c])] }, 0, false)
                .rows.slice(1)
                .flat();
        expect(sorted(['1.5', '-3', 'b', '1.25', 'Item 10', 'item 9', 'a'])).toEqual(['-3', '1.25', '1.5', 'a', 'b', 'item 9', 'Item 10']);
    });

    it('keeps every cell when rows and columns are added, moved and taken away again', () => {
        fc.assert(
            fc.property(tables, fc.nat(), fc.nat(), aligns, (table, r, c, align) => {
                const col = c % table.align.length;
                const row = 1 + (r % table.rows.length);
                expect(model.deleteRow(model.insertRow(table, row), row)).toEqual(table);
                expect(model.deleteColumn(model.insertColumn(table, col), col)).toEqual(table);
                expect(model.deleteColumn(model.duplicateColumn(table, col), col)).toEqual(table);
                expect(model.moveColumn(model.moveColumn(table, 0, col), col, 0)).toEqual(table);
                expect(model.alignColumn(table, col, align).rows).toEqual(table.rows);
                if (row < table.rows.length) expect(model.moveRow(model.moveRow(table, 1, row), row, 1)).toEqual(table);
                const sorted = model.sortRows(table, col, false);
                expect(new Set(sorted.rows)).toEqual(new Set(table.rows));
                expect(model.sortRows(sorted, col, false)).toEqual(sorted);
            }),
        );
    });
});

describe('changeBetween', () => {
    it('is the smallest change that makes one text into the other', () => {
        expect(changeBetween('abc', 'abc')).toBeNull();
        expect(changeBetween('aXc', 'aYYc')).toEqual({ from: 1, to: 2, insert: 'YY' });
        expect(changeBetween('aa', 'aaa')).toEqual({ from: 2, to: 2, insert: 'a' });
        fc.assert(
            fc.property(fc.stringMatching(/^[ab]{0,6}$/), fc.stringMatching(/^[ab]{0,6}$/), (a, b) => {
                const c = changeBetween(a, b);
                expect(c ? a.slice(0, c.from) + c.insert + a.slice(c.to) : a).toBe(b);
            }),
        );
    });
});

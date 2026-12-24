// A Markdown table as text: where its cells are, what a cell's text is on its own, and the changes the table menu makes.
// Positions count from the start of a row's line. Rows are numbered from 0, the header; the delimiter row has no number.

export type Align = '' | 'left' | 'center' | 'right';

/** A table. `rows[0]` is the header; each row holds its cells' Markdown, trimmed, at least one for each column. */
export interface Table {
    readonly indent: string;
    readonly align: readonly Align[];
    readonly rows: readonly (readonly string[])[];
}

/** Text between two bars, spaces included. */
export interface Slot {
    readonly from: number;
    readonly to: number;
}

/** The cells of a row's line. A bar with an odd number of backslashes before it is text; blanks outside the outer bars are no cells. */
export function rowSlots(line: string): Slot[] {
    const slots: Slot[] = [];
    let from = 0;
    let escaped = false;
    for (let i = 0; i <= line.length; i++) {
        const end = i === line.length;
        if (end || (line[i] === '|' && !escaped)) {
            const outer = end || from === 0;
            if (!outer || line.slice(from, i).trim()) slots.push({ from, to: i });
            from = i + 1;
        }
        escaped = !escaped && line[i] === '\\';
    }
    return slots;
}

/** The line of the row `row` in the table's text, from 0. */
export const lineOfRow = (row: number): number => (row ? row + 1 : 0);

/** The row on line `line` of the table's text; the header for the delimiter row. */
export const rowOfLine = (line: number): number => Math.max(0, line - 1);

const alignOf = (cell: string): Align => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    return left ? 'left' : right ? 'right' : '';
};

/** Reads a table. Requires: `source` is the text of one, whole lines, with the delimiter row second. */
export function parseTable(source: string): Table {
    const [header = '', delimiters = '', ...body] = source.split('\n');
    const cellsOf = (line: string) => rowSlots(line).map(({ from, to }) => line.slice(from, to).trim());
    const align = cellsOf(delimiters).map(alignOf);
    const rows = [header, ...body].map(line => {
        const cells = cellsOf(line);
        while (cells.length < align.length) cells.push('');
        return cells;
    });
    return { indent: /^\s*/.exec(header)?.[0] ?? '', align, rows };
}

const DELIMITERS: Record<Align, (width: number) => string> = {
    '': width => '-'.repeat(width),
    left: width => `:${'-'.repeat(width - 1)}`,
    center: width => `:${'-'.repeat(width - 2)}:`,
    right: width => `${'-'.repeat(width - 1)}:`,
};

/** The table's text, its bars lined up. */
export function formatTable({ indent, align, rows }: Table): string {
    const widths = align.map((_, c) => Math.max(3, ...rows.map(row => row[c]?.length ?? 0)));
    const write = (cells: readonly string[]) => `${indent}| ${cells.map((cell, c) => cell.padEnd(widths[c] ?? 0)).join(' | ')} |`;
    const [header = [], ...body] = rows;
    return [write(header), write(align.map((a, c) => DELIMITERS[a](widths[c] ?? 3))), ...body.map(write)].join('\n');
}

/** The cell's text as one edits it: bars without their backslash, `<br>` as a line break. `toCell` undoes it. */
export function fromCell(raw: string): string {
    return raw.replace(/\\\|/g, '|').replaceAll('<br>', '\n');
}

/** A cell's text as its row writes it: bars get a backslash, unless they have one, and line breaks become `<br>`. */
export function toCell(text: string): string {
    return text.replace(/(\\*)\|/g, (all, slashes: string) => (slashes.length % 2 ? all : `${slashes}\\|`)).replaceAll('\n', '<br>');
}

/**
 * The row's line with `raw` in cell `column`, and where that cell's text starts in it. The slot is kept `width` characters
 * wide where the text allows, so an edit leaves the bars where they were. Bars are added at the ends of a row that needs
 * them for the cell to stay one. Requires: `raw` has no line break and no bar without a backslash.
 */
export function withCell(line: string, column: number, raw: string, width = 0): { line: string; at: number } {
    const slots = rowSlots(line);
    const slot = slots[column];
    if (slot && slot.from > 0 && slot.to < line.length) {
        const text = ` ${raw} `.padEnd(width);
        return { line: line.slice(0, slot.from) + text + line.slice(slot.to), at: slot.from + 1 };
    }
    const cells = slots.map(({ from, to }) => line.slice(from, to).trim());
    while (cells.length <= column) cells.push('');
    cells[column] = raw;
    const lead = `${/^\s*/.exec(line)?.[0] ?? ''}| `;
    return { line: `${lead}${cells.join(' | ')} |`, at: lead.length + cells.slice(0, column).join(' | ').length + (column ? 3 : 0) };
}

/** Moves the item at `from` to `to`. */
function moved<T>(items: readonly T[], from: number, to: number): T[] {
    const rest = items.toSpliced(from, 1);
    return rest.toSpliced(to, 0, ...items.slice(from, from + 1));
}

/** Adds an empty row as row `at`. Requires: at > 0. */
export const insertRow = (table: Table, at: number): Table => ({ ...table, rows: table.rows.toSpliced(at, 0, Array<string>(table.align.length).fill('')) });

/** Requires: `row` is not the header. */
export const deleteRow = (table: Table, row: number): Table => ({ ...table, rows: table.rows.toSpliced(row, 1) });

/** Adds a copy of row `row` after it. */
export const duplicateRow = (table: Table, row: number): Table => ({ ...table, rows: table.rows.toSpliced(row, 0, ...table.rows.slice(row, row + 1)) });

/** Requires: neither is the header. */
export const moveRow = (table: Table, row: number, to: number): Table => ({ ...table, rows: moved(table.rows, row, to) });

const columns = (table: Table, change: <T>(items: readonly T[], empty: T) => T[]): Table => ({
    ...table,
    align: change<Align>(table.align, ''),
    rows: table.rows.map(row => change(row, '')),
});

/** Adds an empty column as column `at`. */
export const insertColumn = (table: Table, at: number): Table => columns(table, (items, empty) => items.toSpliced(at, 0, empty));

/** Requires: the table has another column. */
export const deleteColumn = (table: Table, column: number): Table => columns(table, items => items.toSpliced(column, 1));

/** Adds a copy of column `column` after it. */
export const duplicateColumn = (table: Table, column: number): Table => columns(table, items => items.toSpliced(column, 0, ...items.slice(column, column + 1)));

export const moveColumn = (table: Table, column: number, to: number): Table => columns(table, items => moved(items, column, to));

export const alignColumn = (table: Table, column: number, align: Align): Table => ({ ...table, align: table.align.with(column, align) });

const { compare } = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Numbers by value, before texts; texts by the language's alphabet. */
function compareCells(a: string, b: string): number {
    const [x, y] = [Number(a), Number(b)];
    return Number.isNaN(x) || Number.isNaN(y) ? Number(Number.isNaN(x)) - Number(Number.isNaN(y)) || compare(a, b) : x - y;
}

/** Sorts the rows under the header by their text in `column`; rows that read the same keep their order, and empty cells come last. */
export function sortRows(table: Table, column: number, descending: boolean): Table {
    const [header = [], ...body] = table.rows;
    const order = body.toSorted((a, b) => {
        const [x = '', y = ''] = [a[column], b[column]];
        if (!x || !y) return Number(!x) - Number(!y);
        return descending ? compareCells(y, x) : compareCells(x, y);
    });
    return { ...table, rows: [header, ...order] };
}

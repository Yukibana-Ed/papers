// Tables in live preview, edited where they stand. The note's own selection says which cell is edited: while it lies in one
// cell of a drawn table, that cell holds a small editor of its own. What is typed there is written to the cell in the note at
// once, so undo, saving and plugins see one text; what changes in the note shows in the cell. A table being typed as Markdown
// keeps showing it until the cursor leaves.

import { redo, undo } from '@codemirror/commands';
import { EditorState, type Extension, Facet, Prec, StateEffect, StateField, type Text, Transaction } from '@codemirror/state';
import { type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import type { App } from './app.ts';
import type { Editor } from './editor.ts';
import { editorLivePreviewField, mirrored, revealedField } from './editor-state.ts';
import { Component } from './events.ts';
import { setIcon, setTooltip } from './icons.ts';
import { editsOnPress, linksIn, MarkdownWidget } from './preview-widget.ts';
import { renderMarkdownInto, type RenderOptions } from './render.ts';
import * as model from './table-model.ts';
import type { Menu } from './ui.ts';
import { changeBetween, isRecord } from './util.ts';

/** An editor in a cell. */
export interface CellEditor {
    readonly cm: EditorView;
    readonly editor: Editor;
    destroy(): void;
}

/** What table editing needs of the editor it is in. */
export interface TableSetup {
    /** The blocks live preview draws. */
    readonly blocks: StateField<DecorationSet>;
    /** Opens an editor on `text` in `parent`, for a cell of a table in `outer`. */
    openCell(outer: EditorView, parent: HTMLElement, text: string, local: Extension[]): CellEditor;
}

const setup = Facet.define<TableSetup, TableSetup | null>({ combine: ([first]) => first ?? null });

/** Shows the Markdown of the table around a position until the cursor leaves it. */
const showMarkdown = StateEffect.define<number>();

/** The lines with text around `pos`. */
function linesAround(doc: Text, pos: number): { from: number; to: number } {
    let first = doc.lineAt(pos);
    let last = first;
    while (first.number > 1 && doc.line(first.number - 1).text.trim()) first = doc.line(first.number - 1);
    while (last.number < doc.lines && doc.line(last.number + 1).text.trim()) last = doc.line(last.number + 1);
    return { from: first.from, to: last.to };
}

/** The table that shows as Markdown because it is being typed, or null. */
export const typedTableField = StateField.define<{ readonly from: number; readonly to: number } | null>({
    create: () => null,
    update(value, tr) {
        for (const e of tr.effects) if (e.is(showMarkdown)) return linesAround(tr.newDoc, e.value);
        const { main } = tr.newSelection;
        if (!tr.state.field(revealedField).focused) return null;
        if (value) {
            const mapped = tr.docChanged ? { from: tr.changes.mapPos(value.from, -1), to: tr.changes.mapPos(value.to, 1) } : value;
            return main.head >= mapped.from && main.head <= mapped.to ? mapped : null;
        }
        if (!tr.docChanged || !(tr.isUserEvent('input.type') || tr.isUserEvent('delete')) || !tr.newDoc.lineAt(main.head).text.includes('|')) return null;
        // Deleting what follows a drawn table can put the cursor at its end, which is not typing it.
        const before = tr.changes.invertedDesc.mapPos(main.head, -1);
        return drawnAt(tr.startState, tr.startState.selection.main.head) || drawnAt(tr.startState, before) ? null : linesAround(tr.newDoc, main.head);
    },
});

/** Whether a decoration draws a table. */
const drawsTable = (spec: unknown): boolean => isRecord(spec) && spec['widget'] instanceof TableWidget;

/** Where the drawn table that `pos` is in or at an end of starts and ends, or null. */
function drawnAt(state: EditorState, pos: number): { from: number; to: number } | null {
    const found: { from: number; to: number }[] = [];
    const blocks = state.facet(setup)?.blocks;
    if (blocks)
        state.field(blocks, false)?.between(pos, pos, (from, to, { spec }) => {
            if (drawsTable(spec)) found.push({ from, to });
        });
    return found[0] ?? null;
}

/** The table on the page that `pos` is in or at an end of, or null; null too while it is out of sight. */
function tableAt(view: EditorView, pos: number): DrawnTable | null {
    const at = drawnAt(view.state, pos);
    const el = at && [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-table-widget')].find(e => drawnTables.has(e) && view.posAtDOM(e) === at.from);
    return (el && drawnTables.get(el)) ?? null;
}

/** A cell by its row, the header being 0, and column, with its element. */
export interface CellPosition {
    readonly row: number;
    readonly col: number;
    readonly el: HTMLElement;
}

/** The cell being edited, as plugins find it (`tableCell`). */
export interface TableCell extends CellEditor {
    readonly cell: CellPosition;
    readonly containerEl: HTMLElement;
    readonly table: DrawnTable;
}

const drawnTables = new WeakMap<HTMLElement, DrawnTable>();

/** A table on the page: draws it, keeps it up to date with its Markdown, and knows where each cell is in the note. */
export class DrawnTable {
    readonly el: HTMLElement;
    readonly view: EditorView;
    source: string;
    table: model.Table;
    private links: string;
    private readonly app: App;
    private readonly path: string;
    private readonly component: Component;
    /** What each cell drawn on its own owns, by its element. */
    private readonly cells = new Map<HTMLElement, Component>();

    constructor(app: App, el: HTMLElement, view: EditorView, source: string, links: string, path: string, component: Component) {
        this.app = app;
        this.el = el;
        this.view = view;
        this.source = source;
        this.links = links;
        this.path = path;
        this.component = component;
        this.table = model.parseTable(source);
        drawnTables.set(el, this);
        el.addEventListener('mousedown', evt => this.press(evt));
        el.addEventListener('contextmenu', evt => {
            if (!(evt.target instanceof Element && evt.target.closest('.cm-editor') !== view.dom)) this.press(evt);
        });
    }

    /** Where the table starts in the note. */
    get from(): number {
        return this.view.posAtDOM(this.el);
    }

    /** Draws the whole table; done when what it returns resolves. */
    async draw(): Promise<void> {
        const { indent } = this.table;
        const source = indent ? this.source.replaceAll(`\n${indent}`, '\n').slice(indent.length) : this.source;
        this.el.empty();
        const drawn = renderMarkdownInto(this.app, source, this.el, this.path, this.component, { flat: true, within: this.within(0) });
        const table = this.el.querySelector('table');
        if (table) {
            table.addClass('table-editor');
            for (const row of table.rows)
                for (const cell of row.cells) {
                    const wrapper = createDiv('table-cell-wrapper');
                    wrapper.append(...cell.childNodes);
                    cell.append(wrapper);
                }
            const frame = createDiv('table-wrapper');
            table.replaceWith(frame);
            frame.append(table);
            this.addButton(frame, 'table-add-row', 'Add row', () => {
                const at = this.table.rows.length;
                this.change(model.insertRow(this.table, at), at, 0);
            });
            this.addButton(frame, 'table-add-column', 'Add column', () => {
                const at = this.table.align.length;
                this.change(model.insertColumn(this.table, at), 0, at);
            });
        }
        await drawn;
    }

    private addButton(parent: HTMLElement, cls: string, name: string, run: () => void): void {
        const button = parent.createDiv(`${cls} clickable-icon`);
        setIcon(button, 'lucide-plus');
        setTooltip(button, name);
        button.addEventListener('mousedown', evt => evt.preventDefault());
        button.addEventListener('click', run);
    }

    /** What a cell is drawn within: the note, and the line of row `row` in it. */
    private within(row: number): NonNullable<RenderOptions['within']> {
        const { view } = this;
        return {
            frontmatter: this.app.metadataCache.getCache(this.path)?.frontmatter ?? null,
            now: () => ({ text: view.state.doc.toString(), line: view.state.doc.lineAt(this.from).number - 1 + model.lineOfRow(row) }),
        };
    }

    /** Shows `source`: only the cells that changed are drawn again, unless rows, columns or their alignment did. */
    update(source: string, links: string): void {
        const { table: before, links: linksBefore } = this;
        this.source = source;
        this.links = links;
        this.table = model.parseTable(source);
        const { align, rows } = this.table;
        if (rows.length !== before.rows.length || align.join() !== before.align.join()) {
            for (const component of this.cells.values()) component.unload();
            this.cells.clear();
            void this.draw().catch((e: unknown) => console.error(e));
            return;
        }
        const open = editingOf(this.view)?.cell;
        rows.forEach((row, r) => {
            for (let c = 0; c < align.length; c++) {
                const same = row[c] === before.rows[r]?.[c] && (links === linksBefore || !/\]\]|\]\(/.test(row[c] ?? ''));
                if (!same && !(open?.table === this && open.cell.row === r && open.cell.col === c)) this.drawCell(r, c);
            }
        });
    }

    /** Draws one cell again. It is rendered as a table of its own, for its text to mean what it does in one. */
    drawCell(row: number, col: number): void {
        const el = this.cellAt(row, col)?.querySelector<HTMLElement>(':scope > .table-cell-wrapper');
        if (!el) return;
        const text = this.table.rows[row]?.[col] ?? '';
        const holder = createDiv();
        this.cells.get(el)?.unload();
        const component = this.component.addChild(new Component());
        this.cells.set(el, component);
        const drawn = renderMarkdownInto(this.app, row ? `| |\n| - |\n| ${text} |` : `| ${text} |\n| - |`, holder, this.path, component, { flat: true, within: this.within(row) });
        el.replaceChildren(...(holder.querySelector(row ? 'td' : 'th')?.childNodes ?? []));
        void drawn.catch((e: unknown) => console.error(e));
    }

    /** The element of a cell, or null when the table on the page has none. */
    cellAt(row: number, col: number): HTMLElement | null {
        return this.el.querySelector('table')?.rows[row]?.cells[col] ?? null;
    }

    /** The cell that `target`, an element on the page, is in. */
    private cellOf(target: EventTarget | null): CellPosition | null {
        const el = target instanceof Element ? target.closest<HTMLTableCellElement>('.table-editor > * > tr > :is(td, th)') : null;
        const row = el?.closest('tr');
        return el && row && this.el.contains(el) ? { row: row.rowIndex, col: el.cellIndex, el } : null;
    }

    /** The cell nearest to a point on the page. */
    closestCell(x: number, y: number): CellPosition | null {
        let found: CellPosition | null = null;
        let least = Infinity;
        for (const el of this.el.querySelectorAll<HTMLElement>('.table-editor > * > tr > :is(td, th)')) {
            const { left, right, top, bottom } = el.getBoundingClientRect();
            const distance = Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom));
            if (distance < least) [found, least] = [this.cellOf(el), distance];
        }
        return found;
    }

    /** The row's line in the note, and where in it the cell's text starts and ends. */
    locate(row: number, col: number): { line: { from: number; text: string }; from: number; to: number; width: number } {
        const { doc } = this.view.state;
        const line = doc.line(Math.min(doc.lines, doc.lineAt(this.from).number + model.lineOfRow(row)));
        const slot = model.rowSlots(line.text)[col];
        if (!slot) return { line, from: line.text.length, to: line.text.length, width: 0 };
        const text = line.text.slice(slot.from, slot.to);
        const from = slot.from + (text.trim() ? text.length - text.trimStart().length : Math.min(1, text.length));
        return { line, from, to: from + text.trim().length, width: text.length };
    }

    /** Puts the cursor in the pressed cell and hands the event to its editor, which places the cursor and selects, or shows its menu. */
    private press(evt: MouseEvent): void {
        const editing = editingOf(this.view);
        const cell = this.cellOf(evt.target);
        if (!editing || !cell || (evt.type === 'mousedown' && !editsOnPress(evt, this.el))) return;
        evt.preventDefault();
        editing.go(this, cell.row, cell.col, 'end');
        const { type, button, buttons, clientX, clientY, detail, shiftKey } = evt;
        editing.cell?.cm.contentDOM.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button, buttons, clientX, clientY, detail, shiftKey }));
    }

    /** Writes `next` in place of the table, the cursor in one of its cells. */
    change(next: model.Table, row: number, col: number): void {
        const { from, source, view } = this;
        const text = model.formatTable(next);
        const change = changeBetween(source, text);
        const lines = text.split('\n');
        const line = model.lineOfRow(row);
        const slot = model.rowSlots(lines[line] ?? '')[col];
        const start = lines.slice(0, line).join('\n').length + (line ? 1 : 0) + (slot ? slot.from + 1 : 0);
        view.dispatch({
            ...(change ? { changes: { from: from + change.from, to: from + change.to, insert: change.insert } } : {}),
            selection: { anchor: from + start },
            userEvent: 'input.table',
        });
        editingOf(view)?.resume();
    }

    /** Takes the table out of the note, with the line break after it. */
    remove(): void {
        const { from, source, view } = this;
        const to = Math.min(view.state.doc.length, from + source.length + 1);
        view.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: 'delete.table' });
        view.focus();
    }
}

/** A table drawn for editing. Plugins reach it from its element and call `getClosestCell` and `setCellFocus`. */
export class TableWidget extends MarkdownWidget {
    private readonly links: string;
    private drawn: DrawnTable | null = null;

    constructor(app: App, source: string, path: string, links: string) {
        super(app, source, path, 'table', links);
        this.links = links;
    }

    protected element(): HTMLElement {
        return createDiv('cm-embed-block markdown-rendered cm-table-widget');
    }

    protected draw(el: HTMLElement, component: Component, view: EditorView): Promise<void> {
        this.drawn = new DrawnTable(this.app, el, view, this.source, this.links, this.path, component);
        return this.drawn.draw();
    }

    override updateDOM(el: HTMLElement): boolean {
        const drawn = drawnTables.get(el);
        if (!drawn) return false;
        this.drawn = drawn;
        this.takeOver(el);
        drawn.update(this.source, this.links);
        return true;
    }

    /** What plugins look for the edited cell in. */
    get editor(): { tableCell: TableCell | null } {
        return { tableCell: this.drawn && openCell(this.drawn.view) };
    }

    getClosestCell(x: number, y: number): CellPosition | null {
        return this.drawn?.closestCell(x, y) ?? null;
    }

    /** Edits a cell, the cursor at the end of its text. */
    setCellFocus(row: number, col: number): void {
        if (this.drawn) editingOf(this.drawn.view)?.go(this.drawn, row, col, 'end');
    }
}

/** Draws the table `source`. */
export const tableWidget = (app: App, source: string, path: string): TableWidget => new TableWidget(app, source, path, linksIn(app, source, path));

/** The part of table editing that lives with an editor: opens a cell's editor where the note's selection is, and closes it. */
class TableEditing {
    cell: (TableCell & { readonly rendered: Node[]; readonly before: string; readonly width: number }) | null = null;
    private readonly view: EditorView;
    /** Whether the keyboard was in a cell last: a table drawn again takes it back. */
    private held = false;
    private pending = false;

    constructor(view: EditorView) {
        this.view = view;
    }

    update(update: ViewUpdate): void {
        const searched = update.transactions.some(tr => tr.isUserEvent('select.search'));
        if (searched) this.held = true;
        if (this.pending || !(update.docChanged || update.selectionSet || update.focusChanged || update.viewportChanged || update.transactions.length)) return;
        this.pending = true;
        // Once the table is drawn, and before the next key.
        queueMicrotask(() => {
            this.pending = false;
            if (this.view.dom.isConnected) this.sync();
        });
    }

    /** The cell of a drawn table the note's selection is in, or null. */
    private target(): { table: DrawnTable; row: number; col: number } | null {
        const { state } = this.view;
        const { main, ranges } = state.selection;
        if (ranges.length > 1 || !state.field(editorLivePreviewField)) return null;
        const table = tableAt(this.view, main.head);
        if (!table || main.from < table.from || main.to > table.from + table.source.length) return null;
        const { doc } = state;
        const first = doc.lineAt(table.from).number;
        const cellAt = (pos: number) => {
            const line = doc.lineAt(pos);
            const slots = model.rowSlots(line.text);
            const col = slots.findIndex(({ to }) => pos - line.from <= to);
            return { row: model.rowOfLine(line.number - first), col: Math.min(col < 0 ? slots.length - 1 : col, table.table.align.length - 1) };
        };
        const { row, col } = cellAt(main.head);
        const other = cellAt(main.anchor);
        return other.row === row && other.col === col ? { table, row, col } : null;
    }

    /** The open cell, unless the note's selection has just left it. */
    get current(): TableCell | null {
        const { cell, pending } = this;
        if (!cell || !pending) return cell;
        const target = this.target();
        return target?.table.cellAt(target.row, target.col) === cell.cell.el ? cell : null;
    }

    /** Brings the open cell in line with the note: opens the one the selection is in, closes any other. */
    private sync(): void {
        const { view } = this;
        const target = this.target();
        const cell = this.cell;
        if (!target) {
            this.close();
            if (this.held && document.activeElement === document.body) view.focus();
            this.held = false;
            return;
        }
        const { table, row, col } = target;
        const el = table.cellAt(row, col);
        if (cell && el === cell.cell.el) this.follow(cell);
        else {
            this.close();
            if (!this.held && !view.hasFocus) return;
            const wrapper = el?.querySelector<HTMLElement>(':scope > .table-cell-wrapper');
            // The page's table is not the one the editor reads: its Markdown can still be edited.
            if (el && wrapper) this.open(table, { row, col, el }, wrapper);
            else view.dispatch({ effects: showMarkdown.of(table.from) });
        }
        if (this.cell && (view.hasFocus || (this.held && document.activeElement === document.body))) this.cell.cm.focus();
    }

    private open(table: DrawnTable, cell: CellPosition, wrapper: HTMLElement): void {
        const { view } = this;
        const setupOf = view.state.facet(setup);
        if (!setupOf) return;
        const { width } = table.locate(cell.row, cell.col);
        const before = table.table.rows[cell.row]?.[cell.col] ?? '';
        const rendered = [...wrapper.childNodes];
        wrapper.empty();
        const local = [
            Prec.highest(this.keys()),
            // The note keeps the history.
            EditorState.transactionExtender.of(() => ({ annotations: Transaction.addToHistory.of(false) })),
            EditorView.clipboardInputFilter.of(text => text.replace(/\n+$/, '')),
            EditorView.updateListener.of(update => {
                if ((update.docChanged || update.selectionSet) && update.transactions.some(tr => !tr.annotation(mirrored))) this.write(update);
            }),
            EditorView.domEventHandlers({
                focus: () => {
                    this.held = true;
                },
                blur: (_evt, cm) => {
                    // The window losing the focus, or the table being drawn again, takes the keyboard away only for a while.
                    queueMicrotask(() => {
                        if (cm.dom.isConnected && document.activeElement !== cm.contentDOM && document.activeElement !== document.body) this.held = false;
                    });
                },
            }),
        ];
        const opened = setupOf.openCell(view, wrapper, model.fromCell(before), local);
        this.cell = { ...opened, cell, containerEl: wrapper, table, rendered, before, width };
        this.follow(this.cell);
        cell.el.addClass('is-editing');
    }

    private close(): void {
        const { cell } = this;
        if (!cell) return;
        this.cell = null;
        cell.destroy();
        const { row, col, el } = cell.cell;
        el.removeClass('is-editing');
        if (!el.isConnected) return;
        if (cell.table.table.rows[row]?.[col] === cell.before) cell.containerEl.replaceChildren(...cell.rendered);
        else cell.table.drawCell(row, col);
    }

    /** Writes the cell's text and selection to the note. */
    private write(update: ViewUpdate): void {
        const { cell, view } = this;
        if (!cell || cell.cm !== update.view) return;
        const { row, col } = cell.cell;
        const { line } = cell.table.locate(row, col);
        const text = update.state.doc.toString();
        const next = model.withCell(line.text, col, model.toCell(text), cell.width);
        const change = changeBetween(line.text, next.line);
        const posOf = (offset: number) => line.from + next.at + model.toCell(text.slice(0, offset)).length;
        const { anchor, head } = update.state.selection.main;
        const userEvent = update.transactions.map(tr => tr.annotation(Transaction.userEvent)).find(Boolean);
        view.dispatch({
            ...(change ? { changes: { from: line.from + change.from, to: line.from + change.to, insert: change.insert } } : {}),
            selection: { anchor: posOf(anchor), head: posOf(head) },
            annotations: mirrored.of(true),
            ...(userEvent ? { userEvent } : {}),
        });
    }

    /** Shows in the open cell what the note says it holds, and the note's selection. */
    private follow({ cm, cell: { row, col }, table }: TableCell): void {
        const mine = cm.state.doc.toString();
        const { line, from, to } = table.locate(row, col);
        const raw = line.text.slice(from, to);
        const change = model.toCell(mine).trim() === raw ? null : changeBetween(mine, model.fromCell(raw));
        const text = change ? model.fromCell(raw) : mine;
        // Spaces typed at the start of the cell are in the note too, before what counts as its text there.
        const start = line.from + from - (text.trim() ? text.length - text.trimStart().length : 0);
        const offsetOf = (pos: number) => Math.min(text.length, model.fromCell(line.text.slice(start - line.from, Math.max(start, pos) - line.from)).length);
        const { main } = this.view.state.selection;
        const selection = { anchor: offsetOf(main.anchor), head: offsetOf(main.head) };
        const { anchor, head } = cm.state.selection.main;
        if (!change && selection.anchor === anchor && selection.head === head) return;
        cm.dispatch({ ...(change ? { changes: change } : {}), selection, annotations: mirrored.of(true) });
    }

    /** Edits a cell, the cursor at the start or end of its text. */
    go(table: DrawnTable, row: number, col: number, side: 'start' | 'end'): void {
        const { line, from, to } = table.locate(row, col);
        this.view.dispatch({ selection: { anchor: line.from + (side === 'start' ? from : to) }, userEvent: 'select' });
        this.resume();
    }

    /** Puts the keyboard in the cell the note's selection is in. */
    resume(): void {
        this.held = true;
        this.sync();
        const { cell } = this;
        if (!cell) return;
        cell.cm.focus();
        cell.cell.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    /** Leaves the table for the line above or below it, which is added where the note has none. */
    leave(forward: boolean): void {
        const { cell, view } = this;
        if (!cell) return;
        const { from } = cell.table;
        const to = from + cell.table.source.length;
        const { doc } = view.state;
        const blocks = view.state.facet(setup)?.blocks;
        let blocked = forward ? to === doc.length : from === 0;
        // Properties above a table are no place for the cursor.
        if (!forward && blocks) view.state.field(blocks).between(0, from - 1, (start, end) => void (blocked ||= start === 0 && end >= from - 1));
        const anchor = forward ? to + 1 : blocked ? from : from - 1;
        view.dispatch({ ...(blocked ? { changes: { from: forward ? to : from, insert: '\n' } } : {}), selection: { anchor }, scrollIntoView: true, userEvent: 'select' });
        this.held = false;
        this.close();
        view.focus();
    }

    /** Goes `rows` down or up, and out of the table at its ends. */
    private step(rows: 1 | -1): void {
        const { cell } = this;
        if (!cell) return;
        const row = cell.cell.row + rows;
        if (row < 0 || row >= cell.table.table.rows.length) this.leave(rows > 0);
        else this.go(cell.table, row, cell.cell.col, rows > 0 ? 'start' : 'end');
    }

    /** Goes to the next or previous cell; `add` says whether the last one adds a row, rather than leaving the table. */
    private turn(forward: boolean, add: boolean): void {
        const { cell } = this;
        if (!cell) return;
        const { table } = cell;
        const { align, rows } = table.table;
        const at = cell.cell.row * align.length + cell.cell.col + (forward ? 1 : -1);
        const row = Math.floor(at / align.length);
        if (row >= rows.length && add) table.change(model.insertRow(table.table, row), row, 0);
        else if (at >= 0 && row < rows.length) this.go(table, row, at % align.length, forward && !add ? 'start' : 'end');
        else if (!add) this.leave(forward);
    }

    /** Tab and the arrow keys go from cell to cell, Enter down a row; the note's undo undoes. */
    private keys(): Extension {
        const vertical = (rows: 1 | -1) => (cm: EditorView) => {
            const { main } = cm.state.selection;
            const [here, edge] = [cm.coordsAtPos(main.head), cm.coordsAtPos(rows > 0 ? cm.state.doc.length : 0)];
            // Another line of the same cell comes first.
            if (here && edge && Math.abs(here.top - edge.top) > (here.bottom - here.top) / 2) return false;
            this.step(rows);
            return true;
        };
        const horizontal = (forward: boolean) => (cm: EditorView) => {
            const { main } = cm.state.selection;
            if (!main.empty || main.head !== (forward ? cm.state.doc.length : 0)) return false;
            this.turn(forward, false);
            return true;
        };
        const done = (run: () => unknown) => () => {
            run();
            return true;
        };
        const enter = () => {
            const { cell } = this;
            if (!cell) return;
            const { table } = cell;
            const row = cell.cell.row + 1;
            if (row === table.table.rows.length) table.change(model.insertRow(table.table, row), row, cell.cell.col);
            else this.go(table, row, cell.cell.col, 'end');
        };
        const breakLine = (cm: EditorView) => {
            cm.dispatch(cm.state.replaceSelection('\n'), { userEvent: 'input', scrollIntoView: true });
            return true;
        };
        return keymap.of([
            { key: 'Tab', run: done(() => this.turn(true, true)), shift: done(() => this.turn(false, true)) },
            { key: 'Enter', run: done(enter), shift: breakLine },
            { key: 'ArrowUp', run: vertical(-1) },
            { key: 'ArrowDown', run: vertical(1) },
            { key: 'ArrowLeft', run: horizontal(false) },
            { key: 'ArrowRight', run: horizontal(true) },
            { key: 'Mod-z', run: done(() => undo(this.view)), shift: done(() => redo(this.view)), preventDefault: true },
            { key: 'Mod-y', run: done(() => redo(this.view)), preventDefault: true },
        ]);
    }

    destroy(): void {
        this.cell?.destroy();
        this.cell = null;
    }
}

const editing = ViewPlugin.fromClass(TableEditing);
const editingOf = (view: EditorView): TableEditing | null => view.plugin(editing);

/** The cell of a table in `view` that is being edited, or null. */
export const openCell = (view: EditorView): TableCell | null => editingOf(view)?.current ?? null;

/** Goes from the text around a drawn table into it, at the column under `x`. Returns whether a table starts (or, going up, ends) at `pos`. */
export function enterTable(view: EditorView, pos: number, forward: boolean, x: number): boolean {
    const table = tableAt(view, pos);
    if (!table) return false;
    const row = forward ? 0 : table.table.rows.length - 1;
    const cells = table.table.align.map((_, col) => table.cellAt(row, col)?.getBoundingClientRect());
    const col = cells.findIndex(rect => rect && x < rect.right);
    editingOf(view)?.go(table, row, col < 0 ? cells.length - 1 : col, forward ? 'start' : 'end');
    return true;
}

/**
 * Keeps what is typed and deleted around a drawn table from becoming a part of it: text on the line right under a table
 * would be a row, and text joined to its first or last line a cell. Such text gets the line break it needs.
 */
const apart = EditorState.transactionFilter.of(tr => {
    const { doc } = tr.startState;
    const blocks = tr.startState.facet(setup)?.blocks;
    const typed = ['input', 'delete'].some(e => tr.isUserEvent(e)) && !['input.table', 'delete.table'].some(e => tr.isUserEvent(e));
    if (!blocks || !tr.docChanged || !typed || tr.annotation(mirrored)) return tr;
    const after = tr.newDoc;
    const breaks = new Set<number>();
    tr.changes.iterChangedRanges((fromA, toA) => {
        tr.startState.field(blocks).between(Math.max(0, doc.lineAt(fromA).from - 1), Math.min(doc.length, doc.lineAt(toA).to + 1), (from, to, { spec }) => {
            if (!drawsTable(spec)) return;
            const [start, end] = [tr.changes.mapPos(from, 1), tr.changes.mapPos(to, -1)];
            if (end - start !== to - from || after.sliceString(start, end) !== doc.sliceString(from, to)) return;
            const blankUnder = to === doc.length || !doc.lineAt(to + 1).text.trim();
            if (after.lineAt(start).from < start) breaks.add(start);
            if (after.lineAt(end).to > end || (blankUnder && end < after.length && after.lineAt(end + 1).text.trim())) breaks.add(end);
        });
    });
    return breaks.size ? [tr, { changes: [...breaks].map(from => ({ from, insert: '\n' })), sequential: true }] : tr;
});

/** Editing of the tables live preview draws. */
export function tableEditing(using: TableSetup): Extension {
    return [setup.of(using), typedTableField, editing, apart];
}

/** Something to do to the table being edited. */
export interface TableAction {
    readonly id: string;
    readonly name: string;
    readonly icon: string;
    readonly group: 'row' | 'column' | 'table';
    /** Whether it can be done from the cell in `row` and `col` of `table`. */
    can(table: model.Table, row: number, col: number): boolean;
    run(table: DrawnTable, row: number, col: number): void;
}

const always = (): boolean => true;
const inBody = (_table: model.Table, row: number): boolean => row > 0;

function rowAction(
    id: string,
    name: string,
    icon: string,
    can: TableAction['can'],
    change: (table: model.Table, row: number) => model.Table,
    to: (row: number) => number,
): TableAction {
    return { id: `editor:table-row-${id}`, name, icon, group: 'row', can, run: (drawn, row, col) => drawn.change(change(drawn.table, row), to(row), col) };
}

function columnAction(
    id: string,
    name: string,
    icon: string,
    can: TableAction['can'],
    change: (table: model.Table, col: number) => model.Table,
    to: (col: number) => number,
): TableAction {
    return { id: `editor:table-column-${id}`, name, icon, group: 'column', can, run: (drawn, row, col) => drawn.change(change(drawn.table, col), row, to(col)) };
}

const alignAction = (align: model.Align, name: string): TableAction =>
    columnAction(
        `align-${align || 'none'}`,
        name,
        `lucide-align-${align || 'left'}`,
        always,
        (t, c) => model.alignColumn(t, c, t.align[c] === align ? '' : align),
        c => c,
    );

const sortAction = (id: string, name: string, descending: boolean): TableAction => ({
    ...columnAction(
        id,
        name,
        descending ? 'lucide-arrow-down-z-a' : 'lucide-arrow-down-a-z',
        t => t.rows.length > 2,
        (t, c) => model.sortRows(t, c, descending),
        c => c,
    ),
    // The rows move: the cursor goes to the top of the column.
    run: (drawn, _row, col) => drawn.change(model.sortRows(drawn.table, col, descending), 0, col),
});

/** What the table menu and the table commands do. */
export const TABLE_ACTIONS: readonly TableAction[] = [
    rowAction('add-above', 'Add row above', 'lucide-arrow-up-to-line', inBody, model.insertRow, r => r),
    rowAction(
        'add-below',
        'Add row below',
        'lucide-arrow-down-to-line',
        always,
        (t, r) => model.insertRow(t, r + 1),
        r => r + 1,
    ),
    rowAction(
        'move-up',
        'Move row up',
        'lucide-arrow-up',
        (_t, r) => r > 1,
        (t, r) => model.moveRow(t, r, r - 1),
        r => r - 1,
    ),
    rowAction(
        'move-down',
        'Move row down',
        'lucide-arrow-down',
        (t, r) => r > 0 && r < t.rows.length - 1,
        (t, r) => model.moveRow(t, r, r + 1),
        r => r + 1,
    ),
    rowAction('duplicate', 'Duplicate row', 'lucide-copy', inBody, model.duplicateRow, r => r + 1),
    {
        ...rowAction('delete', 'Delete row', 'lucide-trash-2', inBody, model.deleteRow, r => r),
        run: (drawn, row, col) => drawn.change(model.deleteRow(drawn.table, row), Math.min(row, drawn.table.rows.length - 2), col),
    },
    columnAction('add-before', 'Add column before', 'lucide-arrow-left-to-line', always, model.insertColumn, c => c),
    columnAction(
        'add-after',
        'Add column after',
        'lucide-arrow-right-to-line',
        always,
        (t, c) => model.insertColumn(t, c + 1),
        c => c + 1,
    ),
    columnAction(
        'move-left',
        'Move column left',
        'lucide-arrow-left',
        (_t, _r, c) => c > 0,
        (t, c) => model.moveColumn(t, c, c - 1),
        c => c - 1,
    ),
    columnAction(
        'move-right',
        'Move column right',
        'lucide-arrow-right',
        (t, _r, c) => c < t.align.length - 1,
        (t, c) => model.moveColumn(t, c, c + 1),
        c => c + 1,
    ),
    alignAction('left', 'Align left'),
    alignAction('center', 'Align center'),
    alignAction('right', 'Align right'),
    sortAction('sort-ascending', 'Sort by column (A to Z)', false),
    sortAction('sort-descending', 'Sort by column (Z to A)', true),
    columnAction('duplicate', 'Duplicate column', 'lucide-copy', always, model.duplicateColumn, c => c + 1),
    {
        ...columnAction(
            'delete',
            'Delete column',
            'lucide-trash-2',
            t => t.align.length > 1,
            model.deleteColumn,
            c => c,
        ),
        run: (drawn, row, col) => drawn.change(model.deleteColumn(drawn.table, col), row, Math.min(col, drawn.table.align.length - 2)),
    },
    { id: 'editor:table-delete', name: 'Delete table', icon: 'lucide-trash-2', group: 'table', can: always, run: drawn => drawn.remove() },
];

/** Adds what can be done to the table `cell` is in to a menu: rows, columns, and the table. */
export function addTableItems(menu: Menu, { table, cell: { row, col } }: TableCell): void {
    const add = (to: Menu, group: TableAction['group']) => {
        for (const action of TABLE_ACTIONS) {
            if (action.group !== group) continue;
            to.addItem(item => {
                item.setTitle(action.name)
                    .setIcon(action.icon)
                    .setDisabled(!action.can(table.table, row, col));
                item.setSection(group === 'table' ? 'table' : (/align|sort|delete/.exec(action.id)?.[0] ?? '')).setWarning(action.id.endsWith('delete'));
                const align = /align-(\w+)$/.exec(action.id)?.[1];
                if (align) item.setChecked(table.table.align[col] === align);
                item.onClick(() => action.run(table, row, col));
            });
        }
    };
    menu.addItem(item => add(item.setTitle('Row').setIcon('lucide-rows-3').setSection('table').setSubmenu(), 'row'));
    menu.addItem(item => add(item.setTitle('Column').setIcon('lucide-columns-3').setSection('table').setSubmenu(), 'column'));
    add(menu, 'table');
}

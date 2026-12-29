// Tab and Shift+Tab (Help: Basic formatting syntax, Settings → Indent using tabs): a list item goes in or out with what is
// under it, other selected lines by a step, and a Tab in text writes one. Columns count as in Markdown, a tab going to the
// next multiple of four whatever its width on the page.

import { isolateHistory } from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';
import { type ChangeSpec, Compartment, EditorSelection, EditorState, type Extension, type Line, Prec, type StateCommand, type Text } from '@codemirror/state';
import { type EditorView, keymap } from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';
import type { App } from './app.ts';
import { noteTree } from './editor-tree.ts';
import { frontMatterOf } from './front-matter.ts';

const STEP = 4;
/** YAML takes no tabs. */
const YAML_STEP = 2;

/** How far after the selection the note is parsed, for what is under its last item, and for how long at most. */
const AHEAD = 20_000;
const PARSE_MS = 1000;

const isList = (node: SyntaxNode | null): boolean => node?.name === 'BulletList' || node?.name === 'OrderedList';

/** The column after `text`, which starts at column `from`. */
function columnAfter(text: string, from = 0): number {
    let n = from;
    for (const c of text) n += c === '\t' ? STEP - (n % STEP) : 1;
    return n;
}

/** Where a line's own text starts: after `quotes` quote marks and white space, whose width is `width` columns. */
interface Lead {
    /** The quote marks, with the space after them. */
    prefix: string;
    space: string;
    width: number;
}

const quotesOf = (text: string): number => /^(?:[ \t]*>)*/.exec(text)?.[0].replaceAll(/[ \t]/g, '').length ?? 0;

/** The lead of `text` within `quotes` quotes, or null when it has fewer. */
function leadOf(text: string, quotes: number): Lead | null {
    const prefix = new RegExp(`^(?:[ \\t]*> ?){${quotes}}`).exec(text)?.[0];
    if (prefix === undefined) return null;
    const space = /^[ \t]*/.exec(text.slice(prefix.length))?.[0] ?? '';
    const base = columnAfter(prefix);
    return { prefix, space, width: columnAfter(space, base) - base };
}

/** A list item by its first line: how deep it is, and where its text starts, both in columns after the quote marks. */
interface Item {
    node: SyntaxNode;
    line: Line;
    quotes: number;
    /** Where its mark is in the note. */
    at: number;
    column: number;
    content: number;
    /** Whether white space before it is made of tabs. */
    tabs: boolean;
}

function itemOf(state: EditorState, node: SyntaxNode): Item | null {
    const mark = node.getChild('ListMark');
    if (!mark) return null;
    const line = state.doc.lineAt(mark.from);
    const quotes = quotesOf(line.text);
    const lead = leadOf(line.text, quotes);
    // Of several marks on a line, only the first is indented by what is before it.
    if (!lead || line.from + lead.prefix.length + lead.space.length !== mark.from) return null;
    const after = state.sliceDoc(mark.to, line.to);
    const markEnd = columnAfter(state.sliceDoc(line.from, mark.to));
    const gap = after.trim() ? columnAfter(/^[ \t]*/.exec(after)?.[0] ?? '', markEnd) - markEnd : 1;
    const tabs = lead.space ? lead.space.includes('\t') : quotes === 0 && state.facet(indentUnit) === '\t';
    return { node, line, quotes, at: mark.from, column: lead.width, content: lead.width + mark.to - mark.from + (gap > STEP ? 1 : gap), tabs };
}

/** The list item whose mark `line` starts with, or null. */
function itemAt(state: EditorState, tree: Tree, line: Line): Item | null {
    const lead = leadOf(line.text, quotesOf(line.text));
    if (!lead) return null;
    const at = line.from + lead.prefix.length + lead.space.length;
    const node = tree.resolveInner(at, 1);
    return node.name === 'ListMark' && node.parent ? itemOf(state, node.parent) : null;
}

/** The node before `node` in its parent, passing quote marks, if `is` accepts it. */
function previous(node: SyntaxNode, is: (node: SyntaxNode) => boolean): SyntaxNode | null {
    let found = node.prevSibling;
    while (found?.name === 'QuoteMark') found = found.prevSibling;
    return found && is(found) ? found : null;
}

const isItem = (node: SyntaxNode): boolean => node.name === 'ListItem';

/** The item above `node` at its depth: of its list, or the last one of the list right before. */
function itemAbove(node: SyntaxNode): SyntaxNode | null {
    const list = node.parent;
    return previous(node, isItem) ?? (list && !previous(node, () => true) ? (previous(list, isList)?.lastChild ?? null) : null);
}

/** How a list item moves: by how many columns, and whether its new white space is made of tabs. */
interface Move {
    by: number;
    tabs: boolean;
}

/**
 * How `item` goes in: to under the item above it, beside what that has under it already. It stays where it is when there is
 * no item above: deeper, Markdown reads it as code or as text. `moved` has the items that move already, by their marks.
 */
function deeper(state: EditorState, item: Item, moved: ReadonlyMap<number, Move>): Move {
    const node = itemAbove(item.node);
    const above = node && itemOf(state, node);
    if (!node || !above) return { by: 0, tabs: item.tabs };
    const same = moved.get(above.at);
    if (same) return same;
    const under = node.lastChild && isList(node.lastChild) ? node.lastChild.getChild('ListItem') : null;
    const beside = under && itemOf(state, under);
    if (beside) return { by: beside.column - item.column, tabs: beside.tabs };
    let by = STEP;
    while (item.column + by < above.content) by += STEP;
    return { by, tabs: item.tabs };
}

/** How `item` goes out: to beside the item it is under, or to the start of the line. */
function shallower(state: EditorState, item: Item): Move {
    const node = item.node.parent?.parent;
    const parent = node && isItem(node) ? itemOf(state, node) : null;
    return { by: (parent?.column ?? 0) - item.column, tabs: parent?.column ? parent.tabs : item.tabs };
}

/** Has the first `from` columns of `line`'s white space, after `quotes` quote marks, be `to` columns; null when the line has fewer. */
function shift(line: Line, quotes: number, from: number, to: number, tabs: boolean): ChangeSpec | null {
    const lead = leadOf(line.text, quotes);
    if (!lead || lead.width < from) return null;
    const base = columnAfter(lead.prefix);
    let length = 0;
    let column = base;
    while (column < base + from) column = columnAfter(lead.space[length++] ?? ' ', column);
    const old = lead.space.slice(0, length);
    const next = (tabs ? '\t'.repeat(Math.floor(to / STEP)) + ' '.repeat(to % STEP) : ' '.repeat(to)) + ' '.repeat(column - base - from);
    let same = 0;
    while (same < old.length && old[same] === next[same]) same++;
    const start = line.from + lead.prefix.length;
    return { from: start + same, to: start + length, insert: next.slice(same) };
}

/** The lines the selection is in; not the one it only ends at the start of. */
function selectedLines({ doc, selection }: EditorState): Line[] {
    const numbers = new Set<number>();
    for (const { from, to, empty } of selection.ranges) for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) if (empty || to > doc.line(n).from) numbers.add(n);
    const lines = [...numbers].map(n => doc.line(n));
    return lines.length > 1 ? lines.filter(line => line.text.trim()) : lines;
}

/** A numbered list: where its marks are, and whether its items all have the same number, as some write them. */
interface NumberedList {
    marks: number[];
    repeats: boolean;
}

const numberAt = (doc: Text, pos: number): string => /^\d+/.exec(doc.sliceString(pos, pos + 10))?.[0] ?? '';

/** The numbered lists of the note between `from` and `to`. */
function numberedLists(state: EditorState, tree: Tree, from: number, to: number): NumberedList[] {
    const lists: NumberedList[] = [];
    tree.iterate({
        from,
        to,
        enter: ({ name, node }) => {
            if (name !== 'OrderedList') return;
            const marks = node.getChildren('ListItem').map(item => item.getChild('ListMark')?.from ?? item.from);
            lists.push({ marks, repeats: marks.length > 1 && new Set(marks.map(pos => numberAt(state.doc, pos))).size === 1 });
        },
    });
    return lists;
}

/** The changes that number the lists of `state` between `from` and `to` anew, except those with the same items as in `lists`, which it had before. */
function renumber(state: EditorState, from: number, to: number, lists: readonly NumberedList[]): ChangeSpec[] {
    const known = new Set(lists.map(list => list.marks.join()));
    return numberedLists(state, noteTree(state, to, PARSE_MS), from, to).flatMap(({ marks }) => {
        const [first] = marks;
        if (first === undefined || known.has(marks.join())) return [];
        const old = lists.find(list => list.marks[0] === first);
        const start = old ? Number(numberAt(state.doc, first)) : 1;
        return marks.flatMap((pos, i) => {
            const is = numberAt(state.doc, pos);
            const number = String(old?.repeats ? start : start + i);
            return is === number ? [] : [{ from: pos, to: pos + is.length, insert: number }];
        });
    });
}

/** The whole lists that the lines from `from` to `to` are in. */
function listsAround(tree: Tree, from: number, to: number): { from: number; to: number } {
    const around = { from, to };
    for (const pos of [from, to])
        for (let node: SyntaxNode | null = tree.resolveInner(pos, pos === from ? 1 : -1); node; node = node.parent)
            if (isList(node)) {
                around.from = Math.min(around.from, node.from);
                around.to = Math.max(around.to, node.to);
            }
    return around;
}

/**
 * Moves the selected lines a step in or out: a list item to under the item above it, or to beside the one it is under, with
 * what is under it; other lines by four columns, within their quote. Numbered lists that change are numbered anew. The front
 * matter moves only when nothing else is selected, and never its fences.
 */
function moveLines({ state, dispatch }: Parameters<StateCommand>[0], inwards: boolean): boolean {
    if (state.readOnly) return false;
    const { doc } = state;
    const lines = selectedLines(state);
    const [first, last] = [lines[0], lines.at(-1)];
    if (!first || !last) return true;
    const tree = noteTree(state, Math.min(doc.length, last.to + AHEAD), PARSE_MS);
    const yamlEnd = frontMatterOf(doc).length;
    const changes: ChangeSpec[] = [];
    const moved = new Map<number, Move>();
    const done = new Set<number>();
    const add = (change: ChangeSpec | null) => {
        if (change) changes.push(change);
    };
    for (const line of lines) {
        const yaml = line.from < yamlEnd;
        if (done.has(line.number) || (yaml && (last.from >= yamlEnd || line.text.startsWith('---')))) continue;
        const item = yaml ? null : itemAt(state, tree, line);
        if (!item) {
            const quotes = yaml ? 0 : quotesOf(line.text);
            const width = leadOf(line.text, quotes)?.width ?? 0;
            const step = yaml ? YAML_STEP : STEP;
            const tabs = !yaml && !quotes && state.facet(indentUnit) === '\t';
            add(inwards ? shift(line, quotes, 0, step, tabs) : shift(line, quotes, Math.min(width, step), 0, tabs));
            continue;
        }
        const move = inwards ? deeper(state, item, moved) : shallower(state, item);
        moved.set(item.at, move);
        // Of an item that is out already, what is under it can still go out.
        if (!move.by && !inwards) continue;
        const end = doc.lineAt(item.node.to).number;
        for (let n = line.number; n <= end; n++) {
            done.add(n);
            const own = doc.line(n);
            if (move.by && own.text.trim()) add(shift(own, item.quotes, item.column, item.column + move.by, move.tabs));
        }
    }
    if (!changes.length) return true;
    let set = state.changes(changes);
    if (moved.size) {
        const around = listsAround(tree, first.from, last.to);
        const after = state.update({ changes: set }).state;
        const to = set.mapPos(around.to, 1);
        const lists = numberedLists(state, tree, around.from, around.to).map(({ marks, repeats }) => ({ marks: marks.map(pos => set.mapPos(pos, 1)), repeats }));
        set = set.compose(after.changes(renumber(after, around.from, to, lists)));
    }
    // One undo takes back this move alone.
    const annotations = isolateHistory.of('full');
    dispatch(state.update({ changes: set, selection: state.selection.map(set, 1), scrollIntoView: true, userEvent: inwards ? 'input.indent' : 'delete.dedent', annotations }));
    return true;
}

/** Moves the selected lines a step in; see moveLines. Returns whether the editor takes changes. */
export const indentLines: StateCommand = target => moveLines(target, true);

/** Moves the selected lines a step out; see moveLines. Returns whether the editor takes changes. */
export const unindentLines: StateCommand = target => moveLines(target, false);

/** What Tab does: moves the selected lines or the cursor's list item in, and writes a tab, or spaces, in other text. */
export const tab: StateCommand = ({ state, dispatch }) => {
    if (state.readOnly) return false;
    const { doc, selection } = state;
    const tree = noteTree(state, doc.lineAt(selection.ranges.at(-1)?.to ?? 0).to);
    if (selection.ranges.some(({ empty, head }) => !empty || itemAt(state, tree, doc.lineAt(head)))) return indentLines({ state, dispatch });
    const changes = state.changeByRange(({ head }) => {
        const line = doc.lineAt(head);
        const yaml = head < frontMatterOf(doc).length;
        const step = yaml ? YAML_STEP : STEP;
        const insert = !yaml && state.facet(indentUnit) === '\t' ? '\t' : ' '.repeat(step - (columnAfter(line.text.slice(0, head - line.from)) % step));
        return { changes: { from: head, insert }, range: EditorSelection.cursor(head + insert.length) };
    });
    dispatch(state.update(changes, { scrollIntoView: true, userEvent: 'input.type' }));
    return true;
};

/** What Enter does in an indented line: the new line starts with the same white space. False when no cursor is in such a line. */
export const breakIndentedLine: StateCommand = ({ state, dispatch }) => {
    const { doc, selection } = state;
    const parts = (from: number, to: number) => {
        const start = doc.lineAt(from).from;
        const before = doc.sliceString(start, from);
        return { start, before, indent: /^[ \t]*/.exec(before)?.[0] ?? '', after: doc.sliceString(to, doc.lineAt(to).to) };
    };
    if (state.readOnly || !selection.ranges.some(({ from, to }) => parts(from, to).indent)) return false;
    const changes = state.changeByRange(({ from, to }) => {
        const { start, before, indent, after } = parts(from, to);
        // No white space is left at the end of the line, nor taken to the next one.
        const change = indent === before ? { from: start, to } : { from, to: to + after.length - after.trimStart().length };
        const insert = state.lineBreak + indent;
        return { changes: { ...change, insert }, range: EditorSelection.cursor(change.from + insert.length) };
    });
    dispatch(state.update(changes, { scrollIntoView: true, userEvent: 'input' }));
    return true;
};

/** Tab and Shift+Tab. Plugins' keys go before them. */
export const indentKeys: Extension = Prec.low(keymap.of([{ key: 'Tab', run: tab, shift: unindentLines }]));

const settings = new Compartment();

function indentation({ vault }: App): Extension {
    const width = Number(vault.getConfig('tabSize'));
    return [indentUnit.of(vault.getConfig('useTab') === false ? ' '.repeat(STEP) : '\t'), EditorState.tabSize.of(width >= 1 ? width : STEP)];
}

/** What the vault's settings say of indenting: tabs or spaces, and how wide a tab shows. */
export const indentationOf = (app: App): Extension => settings.of(indentation(app));

/** Has `view`, whose extensions include indentationOf's, follow the vault's settings again. */
export function refreshIndentation(view: EditorView, app: App): void {
    view.dispatch({ effects: settings.reconfigure(indentation(app)) });
}

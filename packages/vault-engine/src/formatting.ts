// What the formatting commands do to the text of an editor: marks around a selection, marks at the start of lines, and
// the blocks they insert. Each function is one undoable change.

import { syntaxTreeAvailable } from '@codemirror/language';
import { EditorSelection, type SelectionRange } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { noteTree } from './editor-tree.ts';

/** The marks of each way to format a text, by the names plugins give `Editor.toggleMarkdownFormatting`. */
export const MARKS = { bold: '**', italic: '*', strikethrough: '~~', highlight: '==', code: '`', math: '$', comment: '%%' } as const;

/** Wraps each selection in `mark` (the word at an empty cursor), or unwraps it when it is already wrapped. */
export function toggleMark(cm: EditorView, mark: string): void {
    const n = mark.length;
    cm.dispatch(
        cm.state.changeByRange(range => {
            const r: SelectionRange = range.empty ? (cm.state.wordAt(range.head) ?? range) : range;
            const doc = cm.state.doc;
            const inner = doc.sliceString(r.from, r.to);
            if (inner.length >= 2 * n && inner.startsWith(mark) && inner.endsWith(mark)) {
                return {
                    changes: [
                        { from: r.from, to: r.from + n },
                        { from: r.to - n, to: r.to },
                    ],
                    range: EditorSelection.range(r.from, r.to - 2 * n),
                };
            }
            if (doc.sliceString(r.from - n, r.from) === mark && doc.sliceString(r.to, r.to + n) === mark) {
                return {
                    changes: [
                        { from: r.from - n, to: r.from },
                        { from: r.to, to: r.to + n },
                    ],
                    range: EditorSelection.range(r.from - n, r.to - n),
                };
            }
            return {
                changes: [
                    { from: r.from, insert: mark },
                    { from: r.to, insert: mark },
                ],
                range: r.empty ? EditorSelection.cursor(r.from + n) : EditorSelection.range(r.from + n, r.to + n),
            };
        }),
    );
}

/** The nodes whose marks `clearFormatting` removes. */
const FORMATTED = new Set(['Emphasis', 'StrongEmphasis', 'Strikethrough', 'Highlight', 'InlineCode', 'InlineComment', 'InlineMath']);

/** Removes the marks of bold, italic, code and the like around and inside each selection. */
export function clearFormatting(cm: EditorView): void {
    const { state } = cm;
    if (!syntaxTreeAvailable(state, state.selection.main.to)) return;
    const changes = new Map<number, number>();
    for (const { from, to } of state.selection.ranges)
        noteTree(state).iterate({
            from,
            to,
            enter: node => {
                if (!FORMATTED.has(node.name)) return;
                const { firstChild, lastChild } = node.node;
                for (const mark of [firstChild, lastChild]) if (mark?.name.endsWith('Mark')) changes.set(mark.from, mark.to);
            },
        });
    cm.dispatch({ changes: [...changes].map(([from, to]) => ({ from, to })) });
}

/** Turns each selection into `before`, its text and `after`; the cursor goes to `cursor` characters after its start, or after the text. */
function surround(cm: EditorView, before: string, after: string, cursor?: (text: string) => number): void {
    cm.dispatch(
        cm.state.changeByRange(r => {
            const text = cm.state.doc.sliceString(r.from, r.to);
            return { changes: { from: r.from, to: r.to, insert: before + text + after }, range: EditorSelection.cursor(r.from + (cursor?.(text) ?? before.length + text.length)) };
        }),
        { scrollIntoView: true, userEvent: 'input' },
    );
}

/** Turns each selection into a Markdown link `[text]()` with the cursor where the missing part goes. */
export const insertLink = (cm: EditorView): void => surround(cm, '[', ']()', text => (text ? text.length + 3 : 1));

/** Turns each selection into a wikilink, `[[text]]`. */
export const insertWikilink = (cm: EditorView): void => surround(cm, '[[', ']]');

/** Turns each selection into an embed, `![[text]]`. */
export const insertEmbed = (cm: EditorView): void => surround(cm, '![[', ']]');

/** Writes a `#` before each selection. */
export const insertTag = (cm: EditorView): void => surround(cm, '#', '');

/** Puts `block` in place of the main selection, on lines of its own with an empty line around it; `cursor` counts from the block's start. */
function insertBlock(cm: EditorView, block: string, cursor: number): void {
    const { doc, selection } = cm.state;
    const { from, to } = selection.main;
    const first = doc.lineAt(from);
    const last = doc.lineAt(to);
    const breaks = (blankHere: boolean, blankBeyond: boolean): string => (blankHere ? (blankBeyond ? '' : '\n') : '\n\n');
    const before = breaks(!first.text.slice(0, from - first.from).trim(), first.number === 1 || !doc.line(first.number - 1).text.trim());
    const after = breaks(!last.text.slice(to - last.from).trim(), last.number === doc.lines || !doc.line(last.number + 1).text.trim());
    cm.dispatch({ changes: { from, to, insert: before + block + after }, selection: { anchor: from + before.length + cursor }, scrollIntoView: true, userEvent: 'input' });
}

const selected = ({ state }: EditorView): string => state.sliceDoc(state.selection.main.from, state.selection.main.to);

/** Puts the selection in a code block, the cursor after it. */
export function insertCodeBlock(cm: EditorView): void {
    const text = selected(cm);
    insertBlock(cm, `\`\`\`\n${text}\n\`\`\``, 4 + text.length);
}

/** Puts the selection in a maths block, the cursor after it. */
export function insertMathBlock(cm: EditorView): void {
    const text = selected(cm);
    insertBlock(cm, `$$\n${text}\n$$`, 3 + text.length);
}

/** Puts the selection in a note callout, the cursor after it. */
export function insertCallout(cm: EditorView): void {
    const block = `> [!note]\n${selected(cm)
        .split('\n')
        .map(line => `> ${line}`)
        .join('\n')}`;
    insertBlock(cm, block, block.length);
}

/** Inserts a table of two columns, the cursor in its first cell. */
export const insertTable = (cm: EditorView): void => insertBlock(cm, '|     |     |\n| --- | --- |\n|     |     |', 2);

export const insertRule = (cm: EditorView): void => insertBlock(cm, '---', 3);

/** Inserts a reference to a new footnote after the selection and its definition at the end of the note, the cursor in the definition. */
export function insertFootnote(cm: EditorView): void {
    const { doc, selection } = cm.state;
    const text = doc.toString();
    let n = 1;
    while (text.includes(`[^${n}]`)) n++;
    const at = selection.main.to;
    const tail = text.trimEnd();
    const inList = /(?:^|\n)\[\^[^\]]+\]:[^\n]*$/.test(tail);
    const definition = `${inList ? '\n' : '\n\n'}[^${n}]: `;
    const end = Math.max(at, tail.length);
    const length = `[^${n}]`.length + definition.length;
    cm.dispatch({
        changes: [
            { from: at, insert: `[^${n}]` },
            { from: end, to: doc.length, insert: definition },
        ],
        selection: { anchor: end + length },
        scrollIntoView: true,
        userEvent: 'input',
    });
}

/** A line's list mark: its indent, its bullet or number, and its checkbox. */
const LIST_MARK = /^(\s*)(?:([-*+])|\d+[.)])\s+(\[.\]\s+)?/;
const TASK = /^(\s*(?:[-*+]|\d+[.)])\s+)\[(.)\]\s/;
const ITEM = /^(\s*(?:[-*+]|\d+[.)])\s+)/;

const indentOf = (text: string): number => /^\s*/.exec(text)?.[0].length ?? 0;

/** What replaces a part of a line, by column; `to` is `from` when it is left out. */
interface LineChange {
    from: number;
    to?: number;
    insert: string;
}

/** Changes the selected lines: `change` gets their texts and gives one change, or null, for each. */
function changeLines(cm: EditorView, change: (lines: string[]) => (LineChange | null)[]): void {
    const { doc, selection } = cm.state;
    const numbers = new Set<number>();
    for (const r of selection.ranges) for (let l = doc.lineAt(r.from).number; l <= doc.lineAt(r.to).number; l++) numbers.add(l);
    const lines = [...numbers].map(n => doc.line(n));
    const changes = change(lines.map(l => l.text)).flatMap((c, i) => {
        const line = lines[i];
        return c && line ? [{ from: line.from + c.from, to: line.from + (c.to ?? c.from), insert: c.insert }] : [];
    });
    const set = cm.state.changes(changes);
    // The cursor stays after what a line now starts with.
    cm.dispatch({ changes: set, selection: selection.map(set, 1), userEvent: 'input' });
}

/** Turns the selected lines: text → open task → done task → open task (a list item gains a checkbox). */
export function toggleChecklist(cm: EditorView): void {
    changeLines(cm, lines =>
        lines.map(text => {
            const task = TASK.exec(text);
            if (task?.[1] !== undefined) return { from: task[1].length + 1, to: task[1].length + 2, insert: task[2] === ' ' ? 'x' : ' ' };
            const item = ITEM.exec(text);
            if (item?.[1] !== undefined) return { from: item[1].length, insert: '[ ] ' };
            return { from: indentOf(text), insert: '- [ ] ' };
        }),
    );
}

/** Turns the selected lines: text → list item → open task → text. */
export function cycleChecklist(cm: EditorView): void {
    changeLines(cm, lines =>
        lines.map(text => {
            const task = TASK.exec(text);
            if (task) return { from: indentOf(text), to: task[0].length, insert: '' };
            const item = ITEM.exec(text);
            return item?.[1] === undefined ? { from: indentOf(text), insert: '- ' } : { from: item[1].length, insert: '[ ] ' };
        }),
    );
}

/** The lines a toggle of several lines is about: all of them when there is one, and otherwise those that are not blank. */
const isMeant = (text: string, lines: string[]): boolean => lines.length === 1 || text.trim() !== '';

/** Makes the selected lines list items marked by `mark` (which gets the item's place among those of its indent), keeping their checkboxes; or text, when they all are. */
function toggleList(cm: EditorView, isMarked: (bullet: string | undefined) => boolean, mark: (n: number) => string): void {
    changeLines(cm, lines => {
        const matches = lines.map(text => LIST_MARK.exec(text));
        const all = lines.every((text, i) => !isMeant(text, lines) || (matches[i] && isMarked(matches[i][2])));
        const counts = new Map<number, number>();
        return lines.map((text, i) => {
            if (!isMeant(text, lines)) return null;
            const from = indentOf(text);
            const match = matches[i];
            if (all) return { from, to: match?.[0].length ?? from, insert: '' };
            for (const indent of counts.keys()) if (indent > from) counts.delete(indent);
            const n = (counts.get(from) ?? 0) + 1;
            counts.set(from, n);
            return { from, to: match ? match[0].length - (match[3]?.length ?? 0) : from, insert: `${mark(n)} ` };
        });
    });
}

/** Makes the selected lines items of a bullet list, or text when they all are. */
export const toggleBulletList = (cm: EditorView): void =>
    toggleList(
        cm,
        bullet => bullet !== undefined,
        () => '-',
    );

/** Makes the selected lines items of a numbered list, or text when they all are. */
export const toggleNumberList = (cm: EditorView): void =>
    toggleList(
        cm,
        bullet => bullet === undefined,
        n => `${n}.`,
    );

/** Quotes the selected lines, or takes one level of quoting off when they all are quoted. */
export function toggleBlockquote(cm: EditorView): void {
    changeLines(cm, lines => {
        const all = lines.every(text => text.startsWith('>'));
        return lines.map(text => (all ? { from: 0, to: /^> ?/.exec(text)?.[0].length ?? 0, insert: '' } : { from: 0, insert: '> ' }));
    });
}

/** Makes the selected lines headings of `level`, 1 to 6, or text for 0. */
export function setHeading(cm: EditorView, level: number): void {
    changeLines(cm, lines =>
        lines.map(text => (isMeant(text, lines) ? { from: 0, to: /^#{1,6}(?:[ \t]+|$)/.exec(text)?.[0].length ?? 0, insert: level ? `${'#'.repeat(level)} ` : '' } : null)),
    );
}

// Folding: what of a note folds, and the folds of an editor in the form plugins copy between notes.

import { codeFolding, foldEffect, foldService, foldedRanges, unfoldEffect } from '@codemirror/language';
import type { EditorState, Extension } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { noteTree } from './editor-tree.ts';

/** The folds of a note: the lines, from 0, that each starts at and ends on, and how many lines the note has. */
export interface FoldInfo {
    folds: { from: number; to: number }[];
    lines: number;
}

const headingLevel = (name: string): number => Number(/^(?:ATX|Setext)Heading(\d)$/.exec(name)?.[1] ?? 0);

/** What folds from the end of the line `lineFrom`–`lineTo`: a heading's text up to the next heading of its level or above, or what a list item has below its first line. */
function foldAt(state: EditorState, lineFrom: number, lineTo: number): { from: number; to: number } | null {
    const start = lineFrom + (/^\s*/.exec(state.doc.sliceString(lineFrom, lineTo))?.[0].length ?? 0);
    if (start === lineTo) return null;
    for (let node: SyntaxNode | null = noteTree(state).resolveInner(start, 1); node; node = node.parent) {
        if (node.from < lineFrom) return null;
        const level = headingLevel(node.name);
        if (level) {
            let next = node.nextSibling;
            for (; next; next = next.nextSibling) {
                const other = headingLevel(next.name);
                if (other && other <= level) break;
            }
            // The blank lines before the next heading stay.
            const to = state.doc.sliceString(0, next?.from ?? state.doc.length).trimEnd().length;
            const from = Math.max(lineTo, state.doc.lineAt(node.to).to);
            return to > from ? { from, to } : null;
        }
        if (node.name === 'ListItem') {
            const to = Math.min(node.to, state.doc.length);
            return to > lineTo ? { from: lineTo, to } : null;
        }
    }
    return null;
}

/** Folding of headings and list items, by command and by `Editor.exec`. */
export const noteFolding: Extension = [codeFolding(), foldService.of(foldAt)];

/** The folds of `view`. */
export function getFoldInfo({ state }: EditorView): FoldInfo {
    const folds: FoldInfo['folds'] = [];
    foldedRanges(state).between(0, state.doc.length, (from, to) => {
        folds.push({ from: state.doc.lineAt(from).number - 1, to: state.doc.lineAt(to).number - 1 });
    });
    return { folds, lines: state.doc.lines };
}

/** Gives `view` the folds of `info`, and no others; those outside the note are left out. */
export function applyFoldInfo(view: EditorView, { folds }: FoldInfo): void {
    const { doc } = view.state;
    const effects = [];
    for (const iter = foldedRanges(view.state).iter(); iter.value; iter.next()) effects.push(unfoldEffect.of({ from: iter.from, to: iter.to }));
    for (const { from, to } of folds) {
        if (from >= 0 && from < to && to < doc.lines) effects.push(foldEffect.of({ from: doc.line(from + 1).to, to: doc.line(to + 1).to }));
    }
    view.dispatch({ effects });
}

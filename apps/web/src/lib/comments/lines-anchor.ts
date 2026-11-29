import type { TextRange } from '#lib/model/types.ts';

/** Lines of a source file as the preview names a selection: 1-based lines, and 1-based columns with the end after the
 *  last character, when the preview knows them to the character. */
export interface LinesSpan {
    readonly startLine: number;
    readonly endLine: number;
    readonly startColumn?: number;
    readonly endColumn?: number;
}

/** The range and the text a thread on `span` of `text` anchors to. Without columns the span is its lines' text from
 *  the first line's first non-blank character to the last line's end. Lines past the end of `text` are clamped to it.
 *  Returns null when nothing but blanks is in the span. */
export function anchorOf(text: string, span: LinesSpan): { range: TextRange; quote: string } | null {
    const lines = text.split('\n');
    const last = Math.max(1, lines.length);
    const startLine = Math.min(Math.max(1, span.startLine), last);
    const endLine = Math.min(Math.max(startLine, span.endLine), last);
    const lineText = (n: number): string => lines[n - 1] ?? '';
    const exact = span.startColumn !== undefined && span.endColumn !== undefined;
    const startColumn = exact ? Math.min(span.startColumn ?? 1, lineText(startLine).length + 1) : lineText(startLine).search(/\S|$/u) + 1;
    const endColumn = exact ? Math.min(span.endColumn ?? 1, lineText(endLine).length + 1) : lineText(endLine).length + 1;
    const parts = lines.slice(startLine - 1, endLine);
    const quote =
        startLine === endLine
            ? lineText(startLine).slice(startColumn - 1, endColumn - 1)
            : [lineText(startLine).slice(startColumn - 1), ...parts.slice(1, -1), lineText(endLine).slice(0, endColumn - 1)].join('\n');
    if (!/\S/u.test(quote)) return null;
    return { range: { startLineNumber: startLine, startColumn, endLineNumber: endLine, endColumn }, quote };
}

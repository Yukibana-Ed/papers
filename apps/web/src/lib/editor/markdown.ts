import MarkdownIt from 'markdown-it';

/** A foldable range of a Markdown file, by 1-based line (Monaco's lines): `start` stays shown, the lines after it up to
 *  `end` fold away. */
export interface MarkdownFold {
    readonly start: number;
    readonly end: number;
    readonly kind?: 'region' | 'comment';
}

const parser = new MarkdownIt({ html: true });
const REGION_START = /^\s*<!--\s*#?region\b.*-->/;
const REGION_END = /^\s*<!--\s*#?endregion\b.*-->/;

/** What folds in `text`, as VS Code folds Markdown (vscode-markdown-languageservice's folding provider): each heading's
 *  section, up to the next heading of its level or above; `<!-- #region -->` … `<!-- #endregion -->`; and each block
 *  that spans lines: list items, fenced code, tables, block quotes and HTML blocks. A range ending on a blank line ends
 *  before it. Ranges of one line are left out. */
export function markdownFolds(text: string): MarkdownFold[] {
    const tokens = parser.parse(text, {});
    const lines = text.split('\n');
    const blank = (line: number): boolean => (lines[line] ?? '').trim() === '';
    // From markdown-it's 0-based [start, end) to a fold that leaves a trailing blank line shown.
    const fold = (start: number, endExclusive: number, kind?: MarkdownFold['kind']): MarkdownFold | null => {
        let end = endExclusive - 1;
        if (blank(end) && end >= start + 1) end -= 1;
        if (end <= start) return null;
        return kind === undefined ? { start: start + 1, end: end + 1 } : { start: start + 1, end: end + 1, kind };
    };
    const out: MarkdownFold[] = [];
    const headings: { line: number; level: number }[] = [];
    const regions: number[] = [];
    for (const t of tokens) {
        if (t.map === null) continue;
        const [start, end] = t.map;
        if (t.type === 'heading_open') headings.push({ line: start, level: Number(t.tag.slice(1)) });
        else if (t.type === 'html_block' && REGION_START.test(t.content)) regions.push(start);
        else if (t.type === 'html_block' && REGION_END.test(t.content)) {
            const open = regions.pop();
            if (open !== undefined) out.push({ start: open + 1, end: start + 1, kind: 'region' });
        } else if (t.type === 'html_block' && end > start + 1) {
            const f = fold(start, end, t.content.startsWith('<!--') ? 'comment' : undefined);
            if (f) out.push(f);
        } else if (['fence', 'list_item_open', 'table_open', 'blockquote_open'].includes(t.type)) {
            const f = fold(start, end);
            if (f) out.push(f);
        }
    }
    for (const [i, h] of headings.entries()) {
        const next = headings.slice(i + 1).find(o => o.level <= h.level);
        // A file's last line is empty when it ends with a newline: the section ends before it, as on a blank line.
        const f = fold(h.line, next?.line ?? lines.length);
        if (f) out.push(f);
    }
    return out;
}

const THEMATIC_BREAK = /^\s*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;

/** Whether line `line` (0-based) of `lines` is Markdown's text, not inside YAML front matter (from a first line of
 *  `---` to the next `---` or `...`) or a fenced code block (``` or ~~~, closed by a fence of the same character at
 *  least as long, with nothing after it). Fences are found at any indent, as inside list items. Front matter that is not
 *  closed is none. */
function inText(lines: readonly string[], line: number): boolean {
    let i = 0;
    if (lines[0]?.trimEnd() === '---') {
        let end = 1;
        while (end < lines.length && !/^(?:---|\.\.\.)\s*$/.test(lines[end] ?? '')) end++;
        // Unclosed, the first line is a thematic break.
        if (end < lines.length) {
            if (line <= end) return false;
            i = end + 1;
        }
    }
    let fence: string | null = null;
    for (; i < line; i++) {
        const m = FENCE.exec(lines[i] ?? '');
        if (m === null) continue;
        const [, mark = '', rest = ''] = m;
        if (fence === null) {
            // A backtick fence's info string has no backtick.
            if (!(mark.startsWith('`') && rest.includes('`'))) fence = mark;
        } else if (mark[0] === fence[0] && mark.length >= fence.length && rest.trim() === '') fence = null;
    }
    return fence === null;
}

/** What Enter does on a Markdown list item, with the caret at `column` (1-based) of line `line` (1-based) of `lines`:
 *  `continue` with the marker that starts the next item (the same bullet, or the next number, as wide as this one when
 *  it has leading zeros; an open task box for a task), or `end` the list on an item with nothing in it, by clearing its
 *  marker and leaving the line its indent, `end`. Null where Enter is plain: not on an item (a thematic break such as
 *  `* * *` is none), inside the item's marker, or in fenced code or front matter. */
export function listEnter(lines: readonly string[], line: number, column: number): { readonly continue: string } | { readonly end: string } | null {
    const text = lines[line - 1] ?? '';
    const m = /^(\s*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/.exec(text);
    if (m === null || THEMATIC_BREAK.test(text) || !inText(lines, line - 1)) return null;
    const [marker, indent = '', bullet, number, delimiter = '.', space = ' ', task] = m;
    if (column - 1 < marker.length) return null;
    if (text.slice(marker.length).trim() === '') return { end: indent };
    const next = bullet ?? `${String(Number(number) + 1).padStart(number?.length ?? 0, '0')}${delimiter}`;
    return { continue: `${indent}${next}${space}${task === undefined ? '' : '[ ] '}` };
}

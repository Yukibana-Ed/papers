import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';
import type StateBlock from 'markdown-it/lib/rules_block/state_block.mjs';
import type StateCore from 'markdown-it/lib/rules_core/state_core.mjs';
import type StateInline from 'markdown-it/lib/rules_inline/state_inline.mjs';

/** GitHub's alert kinds (`> [!NOTE]`), with their titles. */
const ALERTS: Readonly<Record<string, string>> = { note: 'Note', tip: 'Tip', important: 'Important', warning: 'Warning', caution: 'Caution' };

/** Front matter: a YAML block between `---` lines at the very top. */
const FRONT_MATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/** Inline maths: `$…$` as GitHub reads it (no space just inside the dollars, no digit right after the closing one), or
 *  `` $`…`$ ``. */
function mathInline(state: StateInline, silent: boolean): boolean {
    const src = state.src;
    const start = state.pos;
    if (src.charCodeAt(start) !== 0x24 /* $ */) return false;
    // $`…`$
    if (src.charCodeAt(start + 1) === 0x60 /* ` */) {
        const end = src.indexOf('`$', start + 2);
        if (end < 0) return false;
        if (!silent) push(state, src.slice(start + 2, end));
        state.pos = end + 2;
        return true;
    }
    // $$ inline is display maths in a paragraph; a lone $ before a space or at the end is a dollar.
    if (src.charCodeAt(start + 1) === 0x24) return false;
    const first = src.charAt(start + 1);
    if (first === '' || /\s/.test(first)) return false;
    let end = start + 1;
    for (;;) {
        end = src.indexOf('$', end);
        if (end < 0) return false;
        if (src.charCodeAt(end - 1) === 0x5c /* \ */) {
            end++;
            continue;
        }
        if (/\s/.test(src.charAt(end - 1)) || /\d/.test(src.charAt(end + 1))) {
            end++;
            continue;
        }
        break;
    }
    if (!silent) push(state, src.slice(start + 1, end));
    state.pos = end + 1;
    return true;
}

function push(state: StateInline, tex: string): void {
    const t = state.push('math_inline', 'span', 0);
    t.content = tex;
    t.markup = '$';
}

/** Display maths: a block that starts with `$$` at the start of a line and ends with `$$` (on the same line or a later
 *  one). */
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
    let pos = (state.bMarks[startLine] ?? 0) + (state.tShift[startLine] ?? 0);
    let max = state.eMarks[startLine] ?? 0;
    if (state.sCount[startLine]! - state.blkIndent >= 4) return false;
    if (state.src.slice(pos, pos + 2) !== '$$') return false;
    if (silent) return true;
    pos += 2;
    let first = state.src.slice(pos, max);
    let last = '';
    let line = startLine;
    let found = false;
    if (first.trim().endsWith('$$')) {
        first = first.trim().slice(0, -2);
        found = true;
    }
    while (!found) {
        line++;
        if (line >= endLine) break;
        pos = (state.bMarks[line] ?? 0) + (state.tShift[line] ?? 0);
        max = state.eMarks[line] ?? 0;
        if (pos < max && state.sCount[line]! < state.blkIndent) break;
        const text = state.src.slice(pos, max).trim();
        if (text.endsWith('$$')) {
            last = text.slice(0, -2);
            found = true;
        }
    }
    state.line = line + 1;
    const t = state.push('math_block', 'div', 0);
    t.block = true;
    const middle = line > startLine + 1 ? state.getLines(startLine + 1, line, state.tShift[startLine] ?? 0, true) : '';
    t.content = [first, middle, last]
        .filter(x => x.trim() !== '')
        .join('\n')
        .replace(/\s+$/, '');
    t.map = [startLine, state.line];
    t.markup = '$$';
    return true;
}

/** Source lines on every block: `data-line` is the first (from 1), `data-end` the last, so the preview can show where
 *  the cursor is and a click can find its source. */
function sourceLines(state: StateCore): void {
    for (const t of state.tokens) {
        if (t.map === null || t.hidden || (t.nesting !== 1 && !(t.nesting === 0 && t.block))) continue;
        t.attrSet('data-line', String(t.map[0] + 1));
        t.attrSet('data-end', String(Math.max(t.map[0] + 1, t.map[1])));
    }
}

/** Task lists: a list item that starts with `[ ]` or `[x]` gets a checkbox (read-only: the source is the editor's). */
function taskLists(state: StateCore): void {
    const tokens = state.tokens;
    for (let i = 2; i < tokens.length; i++) {
        const inline = tokens[i]!;
        if (inline.type !== 'inline' || tokens[i - 1]!.type !== 'paragraph_open' || tokens[i - 2]!.type !== 'list_item_open') continue;
        const m = /^\[([ xX])\][ \t]/.exec(inline.content);
        const head = inline.children?.[0];
        if (m === null || head === undefined || head.type !== 'text' || !head.content.startsWith(m[0])) continue;
        head.content = head.content.slice(m[0].length);
        const box = new state.Token('html_inline', '', 0);
        box.content = m[1] === ' ' ? '<input type="checkbox" class="md-task" disabled> ' : '<input type="checkbox" class="md-task" checked disabled> ';
        inline.children?.unshift(box);
        const item = tokens[i - 2]!;
        item.attrJoin('class', 'md-task-item');
        for (let j = i - 3; j >= 0; j--) {
            const list = tokens[j]!;
            if ((list.type === 'bullet_list_open' || list.type === 'ordered_list_open') && list.level === item.level - 1) {
                if (!(list.attrGet('class') ?? '').includes('md-task-list')) list.attrJoin('class', 'md-task-list');
                break;
            }
        }
    }
}

/** GitHub's alerts: a quote whose first line is `[!NOTE]` (or TIP, IMPORTANT, WARNING, CAUTION) gets that kind and a
 *  title. */
function alerts(state: StateCore): void {
    const tokens = state.tokens;
    for (let i = tokens.length - 3; i >= 0; i--) {
        const quote = tokens[i]!;
        const inline = tokens[i + 2]!;
        if (quote.type !== 'blockquote_open' || tokens[i + 1]!.type !== 'paragraph_open' || inline.type !== 'inline') continue;
        const m = /^\[!([a-z]+)\][ \t]*(?:\n|$)/i.exec(inline.content);
        const kind = m?.[1]?.toLowerCase();
        const title = kind === undefined ? undefined : ALERTS[kind];
        if (m === null || kind === undefined || title === undefined) continue;
        quote.attrJoin('class', `md-alert md-alert-${kind}`);
        const rest = inline.content.slice(m[0].length);
        inline.content = rest;
        inline.children = [];
        state.md.inline.parse(rest, state.md, state.env, inline.children);
        const head = new state.Token('html_block', '', 0);
        head.content = `<p class="md-alert-title">${title}</p>\n`;
        tokens.splice(i + 1, 0, head);
        // An alert with nothing under its title.
        if (rest.trim() === '') tokens.splice(i + 2, 3);
    }
}

/** GitHub's heading anchors: the text, lower case, without punctuation, spaces as `-`, numbered from the second of a
 *  name (`-1`, `-2`). */
function headingIds(state: StateCore): void {
    const seen = new Map<string, number>();
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length - 1; i++) {
        const t = tokens[i]!;
        if (t.type !== 'heading_open') continue;
        const text = (tokens[i + 1]!.children ?? []).map(c => (c.type === 'text' || c.type === 'code_inline' ? c.content : '')).join('');
        const slug = slugOf(text);
        const n = seen.get(slug) ?? 0;
        seen.set(slug, n + 1);
        t.attrSet('id', n === 0 ? slug : `${slug}-${n}`);
    }
}

/** The anchor GitHub gives a heading with text `text`. */
export function slugOf(text: string): string {
    return text
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
        .replace(/ /g, '-');
}

function makeRenderer(): MarkdownIt {
    const md = new MarkdownIt({ html: true, linkify: true, typographer: false });
    md.use(footnote);
    md.inline.ruler.after('escape', 'math_inline', mathInline);
    md.block.ruler.after('blockquote', 'math_block', mathBlock, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
    md.core.ruler.push('md_alerts', alerts);
    md.core.ruler.push('md_tasks', taskLists);
    md.core.ruler.push('md_heading_ids', headingIds);
    md.core.ruler.push('md_source_lines', sourceLines);

    const escape = md.utils.escapeHtml;
    // Maths and diagrams leave their source as text in a marked element; the preview typesets them in place.
    md.renderer.rules['math_inline'] = (tokens, i) => `<span class="md-math">${escape(tokens[i]!.content)}</span>`;
    md.renderer.rules['math_block'] = (tokens, i, _o, _e, self) => `<div class="md-math md-math-display"${self.renderAttrs(tokens[i]!)}>${escape(tokens[i]!.content)}</div>\n`;
    const fence = md.renderer.rules.fence;
    md.renderer.rules.fence = (tokens, i, options, env, self) => {
        const t = tokens[i]!;
        const lang = t.info.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
        if (lang === 'mermaid') return `<div class="md-mermaid"${self.renderAttrs(t)}>${escape(t.content)}</div>\n`;
        if (lang === 'math') return `<div class="md-math md-math-display"${self.renderAttrs(t)}>${escape(t.content.replace(/\s+$/, ''))}</div>\n`;
        return fence === undefined ? self.renderToken(tokens, i, options) : fence(tokens, i, options, env, self);
    };
    return md;
}

let renderer: MarkdownIt | null = null;

/** The HTML of the Markdown `text`, in GitHub's dialect: tables, strikethrough, autolinks, task lists, footnotes,
 *  alerts, front matter (as a code block), maths (`$…$`, `$$…$$`, ```` ```math ````) and Mermaid diagrams
 *  (```` ```mermaid ````).
 *
 *  Every block carries its source lines (`data-line`, `data-end`, from 1). Maths is left as its TeX in
 *  `.md-math` (`.md-math-display` for display maths) and a diagram as its source in `.md-mermaid`, as text, for the
 *  preview to typeset. Raw HTML in `text` is passed through: the caller sanitises the result before showing it. */
export function renderMarkdown(text: string): string {
    renderer ??= makeRenderer();
    const front = FRONT_MATTER.exec(text);
    if (front === null) return renderer.render(text);
    // Blank lines in place of the front matter keep every later line's number.
    const lines = front[0].split('\n').length - (front[0].endsWith('\n') ? 1 : 0);
    const rest = '\n'.repeat(lines) + text.slice(front[0].length);
    const yaml = front[1] ?? '';
    const head = `<pre class="md-front" data-line="1" data-end="${lines}"><code class="language-yaml">${renderer.utils.escapeHtml(yaml)}</code></pre>\n`;
    return head + renderer.render(rest);
}

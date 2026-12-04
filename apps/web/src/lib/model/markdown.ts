import type { Heading } from './tex.ts';

/** The outline of the Markdown file `file` with text `text`: its level-1 headings as sections and level-2 headings as
 *  subsections, ATX (`# Title`) or setext (a line underlined with `===` or `---`), unnumbered. Headings in fenced code
 *  and in front matter are not headings. */
export function markdownOutline(file: string, text: string): Heading[] {
    const out: Heading[] = [];
    const lines = text.split('\n').map(l => l.replace(/\r$/, ''));
    let i = 0;
    if (/^---\s*$/.test(lines[0] ?? '')) {
        const end = lines.findIndex((l, j) => j > 0 && /^(---|\.\.\.)\s*$/.test(l));
        if (end > 0) i = end + 1;
    }
    let fence: string | null = null;
    for (; i < lines.length; i++) {
        const line = lines[i] ?? '';
        const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        if (fence !== null) {
            if (f && f[1]?.[0] === fence[0] && (f[1]?.length ?? 0) >= fence.length && line.trim() === f[1]) fence = null;
            continue;
        }
        if (f) {
            fence = f[1] ?? null;
            continue;
        }
        const atx = /^ {0,3}(#{1,2})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
        const next = lines[i + 1] ?? '';
        const setext = line.trim() !== '' && !/^ {0,3}([-*_>#]|\d+[.)])/.test(line) ? /^ {0,3}(=+|-+)[ \t]*$/.exec(next) : null;
        let level = 0;
        let title = '';
        if (atx) {
            level = atx[1]?.length ?? 1;
            title = atx[2] ?? '';
        } else if (setext) {
            level = setext[1]?.startsWith('=') ? 1 : 2;
            title = line;
        }
        if (level === 0) continue;
        out.push({ kind: level === 1 ? 'section' : 'subsection', num: '', title: title.replace(/[*_`$]/g, '').trim(), file, line: i + 1 });
        if (setext) i++;
    }
    return out;
}

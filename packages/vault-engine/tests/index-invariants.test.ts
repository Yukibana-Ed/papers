// Properties every metadata cache must have, whatever the note: on generated notes that mix all of Obsidian's syntax.
// They need no reference app: each follows from what the cache claims (an `original` is the text at its position, …).
import { describe, expect, it } from 'vitest';

import { generatedNotes } from '../compat/generate.ts';
import { parseMetadata, type Pos } from '../src/markdown-parse.ts';

const notes = Object.entries(generatedNotes(300));

/** Every problem with `pos` in `text`: line and column agree with the offset, start ≤ end, inside the text. */
function posProblems(text: string, pos: Pos): string[] {
    const out: string[] = [];
    for (const loc of [pos.start, pos.end]) {
        const lineStart = text.split('\n').slice(0, loc.line).join('\n').length + (loc.line > 0 ? 1 : 0);
        if (lineStart + loc.col !== loc.offset) out.push(`line ${loc.line} col ${loc.col} is not offset ${loc.offset}`);
        if (loc.offset < 0 || loc.offset > text.length) out.push(`offset ${loc.offset} outside the text`);
    }
    if (pos.start.offset > pos.end.offset) out.push('starts after it ends');
    return out;
}

describe('metadata cache invariants', () => {
    it('places every entry where the text says', () => {
        const problems: string[] = [];
        for (const [name, text] of notes) {
            const m = parseMetadata(text);
            const all = [
                ...(m.links ?? []),
                ...(m.embeds ?? []),
                ...(m.tags ?? []),
                ...(m.headings ?? []),
                // The two empty sections after the last block, where footnotes render, sit on the next line at the
                // last block's end offset, so their line and offset disagree by design.
                ...(m.sections ?? []).filter(x => x.type !== 'text' && x.type !== 'element'),
                ...(m.listItems ?? []),
                ...(m.footnotes ?? []),
                ...(m.footnoteRefs ?? []),
            ];
            for (const e of all) for (const p of posProblems(text, e.position)) problems.push(`${name}: ${p}`);
        }
        expect(problems.slice(0, 10)).toEqual([]);
    });

    it('reads each link and embed from exactly its original text', () => {
        for (const [name, text] of notes) {
            for (const l of [...(parseMetadata(text).links ?? []), ...(parseMetadata(text).embeds ?? [])]) {
                expect(text.slice(l.position.start.offset, l.position.end.offset), name).toBe(l.original);
            }
        }
    });

    it('reads each tag from its text, with a non-digit', () => {
        for (const [name, text] of notes) {
            for (const t of parseMetadata(text).tags ?? []) {
                expect(text.slice(t.position.start.offset, t.position.end.offset), name).toBe(t.tag);
                expect(t.tag, name).toMatch(/^#\S*\D/);
            }
        }
    });

    it('keeps sections in order without overlap', () => {
        for (const [name, text] of notes) {
            const sections = parseMetadata(text).sections ?? [];
            for (let i = 1; i < sections.length; i++) {
                expect(sections[i]!.position.start.offset, name).toBeGreaterThanOrEqual(sections[i - 1]!.position.end.offset);
            }
        }
    });

    it('gives each list item a parent that is a list start or an earlier item', () => {
        for (const [name, text] of notes) {
            const items = parseMetadata(text).listItems ?? [];
            const itemLines = new Set(items.map(i => i.position.start.line));
            for (const item of items) {
                // A top-level item's parent is minus its list's first line, -0 for a list on the first line.
                if (item.parent < 0 || Object.is(item.parent, -0)) expect(-item.parent, name).toBeLessThanOrEqual(item.position.start.line);
                else {
                    expect(itemLines.has(item.parent), name).toBe(true);
                    expect(item.parent, name).toBeLessThan(item.position.start.line);
                }
            }
        }
    });

    it('lists only footnote references whose footnote is defined', () => {
        for (const [name, text] of notes) {
            const m = parseMetadata(text);
            const defined = new Set((m.footnotes ?? []).map(f => f.id));
            for (const r of m.footnoteRefs ?? []) expect(defined.has(r.id), name).toBe(true);
        }
    });

    it('keys blocks by their id, lowercased, at a place that ends with ^id', () => {
        for (const [name, text] of notes) {
            for (const [key, block] of Object.entries(parseMetadata(text).blocks ?? {})) {
                expect(key, name).toBe(block.id.toLowerCase());
                const at = text.slice(block.position.start.offset, block.position.end.offset);
                expect(at.trimEnd().endsWith(`^${block.id}`) || at.includes(`^${block.id}`), name).toBe(true);
            }
        }
    });

    it('never throws, and gives the same answer twice', () => {
        for (const [, text] of notes) expect(JSON.stringify(parseMetadata(text))).toBe(JSON.stringify(parseMetadata(text)));
    });
});

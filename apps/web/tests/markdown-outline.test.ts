import { describe, expect, it } from 'vitest';
import { markdownOutline } from '#lib/model/markdown.ts';

describe('Markdown outline', () => {
    it('lists level-1 and level-2 headings, ATX and setext', () => {
        const text = '# Title\n\nText\n\n## Part *one*\n### Deep\nSecond\n======\nThird\n---\n';
        expect(markdownOutline('a.md', text).map(h => [h.kind, h.title, h.line])).toEqual([
            ['section', 'Title', 1],
            ['subsection', 'Part one', 5],
            ['section', 'Second', 7],
            ['subsection', 'Third', 9],
        ]);
    });

    it('skips code fences, front matter and rules', () => {
        const text = '---\ntitle: x\n---\n```sh\n# not a heading\n```\n\n---\n\n# Real\n';
        expect(markdownOutline('a.md', text).map(h => h.title)).toEqual(['Real']);
    });
});

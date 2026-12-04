// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { isMarkdownPath } from '@yukibana/papers-frame-protocol';
import { projectPath, occurrences, wordAround } from '#lib/markdown/view.ts';
import { renderMarkdown, slugOf } from '#lib/markdown/render.ts';

describe('Markdown rendering', () => {
    it('knows Markdown files by name', () => {
        expect(isMarkdownPath('README.md')).toBe(true);
        expect(isMarkdownPath('docs/Notes.MARKDOWN')).toBe(true);
        expect(isMarkdownPath('main.tex')).toBe(false);
        expect(isMarkdownPath('md')).toBe(false);
    });

    it('marks every block with its source lines', () => {
        const html = renderMarkdown('# Title\n\nOne\ntwo\n\n- a\n- b\n');
        expect(html).toContain('<h1 id="title" data-line="1" data-end="1">');
        expect(html).toContain('<p data-line="3" data-end="4">');
        expect(html).toContain('<li data-line="6" data-end="6">');
    });

    it('renders GitHub tables, strikethrough and autolinks', () => {
        const html = renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n\n~~gone~~ https://example.org');
        expect(html).toContain('<table');
        expect(html).toContain('<s>gone</s>');
        expect(html).toContain('<a href="https://example.org">');
    });

    it('renders task lists as read-only checkboxes', () => {
        const html = renderMarkdown('- [ ] todo\n- [x] done\n- plain [ ] not\n');
        expect(html).toContain('class="md-task-list"');
        expect(html).toContain('<input type="checkbox" class="md-task" disabled> todo');
        expect(html).toContain('<input type="checkbox" class="md-task" checked disabled> done');
        expect(html).toContain('plain [ ] not');
    });

    it('leaves maths as TeX for the preview to typeset', () => {
        const html = renderMarkdown('Euler: $e^{i\\pi} + 1 = 0$, costs $5 and $6.\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n```math\na^2\n```\n');
        expect(html).toContain('<span class="md-math">e^{i\\pi} + 1 = 0</span>');
        expect(html).toContain('costs $5 and $6.');
        expect(html).toContain('<div class="md-math md-math-display" data-line="3" data-end="5">\\int_0^1 x\\,dx</div>');
        expect(html).toContain('<div class="md-math md-math-display" data-line="7" data-end="9">a^2</div>');
    });

    it('takes one-line display maths and $`…`$', () => {
        const html = renderMarkdown('$$x^2$$\n\nInline $`a < b`$ here.');
        expect(html).toContain('<div class="md-math md-math-display" data-line="1" data-end="1">x^2</div>');
        expect(html).toContain('<span class="md-math">a &lt; b</span>');
    });

    it('leaves Mermaid diagrams as their source', () => {
        const html = renderMarkdown('```mermaid\ngraph TD\n  A --> B\n```\n');
        expect(html).toBe('<div class="md-mermaid" data-line="1" data-end="4">graph TD\n  A --&gt; B\n</div>\n');
    });

    it('renders GitHub alerts with their title', () => {
        const html = renderMarkdown('> [!WARNING]\n> Mind the *gap*.\n');
        expect(html).toContain('<blockquote class="md-alert md-alert-warning" data-line="1" data-end="2">');
        expect(html).toContain('<p class="md-alert-title">Warning</p>');
        expect(html).toContain('Mind the <em>gap</em>.');
        expect(renderMarkdown('> [!NOPE]\n> text')).not.toContain('md-alert');
    });

    it('renders footnotes', () => {
        const html = renderMarkdown('Text[^1].\n\n[^1]: The note.\n');
        expect(html).toContain('class="footnote-ref"');
        expect(html).toContain('The note.');
    });

    it('shows front matter as YAML and keeps the lines after it', () => {
        const html = renderMarkdown('---\ntitle: A\n---\n# Head\n');
        expect(html).toContain('<pre class="md-front" data-line="1" data-end="3"><code class="language-yaml">title: A</code></pre>');
        expect(html).toContain('<h1 id="head" data-line="4" data-end="4">');
    });

    it('gives headings GitHub anchors, numbered when repeated', () => {
        expect(slugOf('Hello, World! `code`')).toBe('hello-world-code');
        const html = renderMarkdown('# Intro\n\n# Intro\n');
        expect(html).toContain('id="intro"');
        expect(html).toContain('id="intro-1"');
    });

    it('resolves links and images against the file', () => {
        expect(projectPath('docs/guide.md', 'img/a.png')).toBe('docs/img/a.png');
        expect(projectPath('docs/guide.md', '../README.md#top')).toBe('README.md');
        expect(projectPath('docs/guide.md', '/fig%20one.svg')).toBe('fig one.svg');
        expect(projectPath('README.md', '../outside.png')).toBe(null);
        expect(projectPath('README.md', 'https://example.org/a.png')).toBe(null);
        expect(projectPath('README.md', '//cdn.example.org/a.png')).toBe(null);
        expect(projectPath('README.md', 'data:image/png;base64,AA')).toBe(null);
    });

    it('finds the clicked word and its whole-word places', () => {
        expect(wordAround('the cat sat', 5)).toEqual({ text: 'cat', start: 4 });
        expect(wordAround('a  b', 2)).toBe(null);
        expect(occurrences('cat concat cat_x cat.', 'cat')).toEqual([0, 17]);
    });
});

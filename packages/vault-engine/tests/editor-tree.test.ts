// The editor's syntax tree: the node names plugins look for, and that editing gives the same tree as parsing afresh.

import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import type { Tree } from '@lezer/common';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { generatedNotes } from '../compat/generate.ts';
import { lineClassNodeProp, noteLanguage, noteTree, tokenClassNodeProp } from '../src/editor-tree.ts';

/** `state` parsed to its end; CodeMirror stops a parse after 20 ms, which a busy machine reaches. */
function parsed(state: EditorState): EditorState {
    if (!ensureSyntaxTree(state, state.doc.length, 10_000)) throw new Error('The note is not parsed');
    return state.update({}).state;
}

const stateOf = (doc: string) => parsed(EditorState.create({ doc, extensions: noteLanguage.extension }));

/** The token nodes of `doc`: their classes, in order of name, and text. */
function tokens(doc: string): [classes: string, text: string][] {
    const found: [string, string][] = [];
    syntaxTree(stateOf(doc)).iterate({
        enter: n => {
            const classes = n.type.prop(tokenClassNodeProp);
            if (classes !== undefined) found.push([classes, doc.slice(n.from, n.to)]);
        },
    });
    return found;
}

/** The classes of each line of `doc` that has any. */
function lines(doc: string): string[] {
    const found: string[] = [];
    syntaxTree(stateOf(doc)).iterate({
        enter: n => {
            const classes = n.type.prop(lineClassNodeProp);
            if (classes !== undefined) found.push(`${doc.slice(n.from, n.to)}: ${classes}`);
        },
    });
    return found;
}

/** Every node of a tree: name, place and depth. */
function dump(tree: Tree): string[] {
    const found: string[] = [];
    let depth = 0;
    tree.iterate({
        enter: n => void found.push(`${depth++} ${n.name} ${n.from}-${n.to}`),
        leave: () => {
            depth--;
        },
    });
    return found;
}

/** The text of the tokens with the class `cls`. */
const withClass = (doc: string, cls: string) =>
    tokens(doc)
        .filter(([classes]) => classes.split(' ').includes(cls))
        .map(([, text]) => text);

describe('the tree plugins read', () => {
    it('names a node by its classes, so plugins can match the whole name (LaTeX Suite, Excalidraw)', () => {
        const names = (doc: string) => dump(syntaxTree(stateOf(doc))).map(line => line.split(' ')[1]);
        const maths = names('$$\nx\n$$');
        expect(maths[1]).toBe('formatting_formatting-math_formatting-math-begin_keyword_math_math-block');
        expect(maths.at(-1)).toBe('formatting_formatting-math_formatting-math-end_keyword_math_math-');
        const code = names('```js\nlet a;\n```');
        expect(code).toContain('HyperMD-codeblock_HyperMD-codeblock-begin_HyperMD-codeblock-begin-bg_HyperMD-codeblock-bg');
        expect(code).toContain('HyperMD-codeblock_HyperMD-codeblock-bg_HyperMD-codeblock-end_HyperMD-codeblock-end-bg');
    });

    it('keeps the text of inline code apart from its marks (Dataview, Meta Bind, Buttons)', () => {
        const code = tokens('a `= 1 + 1` b').filter(([classes]) => classes.includes('inline-code'));
        expect(code.map(([classes, text]) => [classes.includes('formatting'), text])).toEqual([
            [true, '`'],
            [false, '= 1 + 1'],
            [true, '`'],
        ]);
    });

    it('splits a tag into its # and its name (Pretty Properties)', () => {
        expect(withClass('a #one/two', 'hashtag-begin')).toEqual(['#']);
        expect(withClass('a #one/two', 'hashtag-end')).toEqual(['one/two']);
        expect(withClass('C#sharp #123', 'hashtag')).toEqual([]);
    });

    it('marks wikilinks, their alias and embeds (Iconize)', () => {
        expect(withClass('[[Note#Part|shown]]', 'hmd-internal-link')).toEqual(['Note#Part', '|', 'shown']);
        expect(withClass('[[Note#Part|shown]]', 'link-alias')).toEqual(['shown']);
        expect(withClass('![[pic.png]]', 'formatting-embed')).toEqual(['![[', ']]']);
        expect(withClass('| [[a\\|b]] |\n|--|\n', 'hmd-internal-link')).toEqual(['a', '\\|', 'b']);
    });

    it('joins the classes of nested styles, and gives headings, quotes and lists their level', () => {
        expect(tokens('## a **b *c***').at(-3)).toEqual(['em header header-2 strong', 'c']);
        expect(withClass('> a\n> > b', 'quote-2')).toEqual(['> ', 'b']);
        expect(withClass('- a\n  - b\n    - c\n      - d', 'list-1')).toEqual(['- ', 'a', '- ', 'd']);
        expect(lines('- a\n  - [ ] b\n    more')).toEqual([
            '- a: HyperMD-list-line HyperMD-list-line-1',
            '  - [ ] b: HyperMD-list-line HyperMD-list-line-2 HyperMD-task-line',
            '    more: HyperMD-list-line HyperMD-list-line-2 HyperMD-list-line-nobullet',
        ]);
    });

    it('names comments so word counters can leave them out (Better Word Count)', () => {
        expect(withClass('a %%b%% c\n\n%%\nd\n%%\ne', 'comment')).toEqual(['%%', 'b', '%%', '%%', 'd', '%%']);
    });

    it('reads front matter only when it is closed', () => {
        expect(withClass('---\na: 1\n---\n# T', 'hmd-frontmatter')).toEqual(['---', 'a: 1', '---']);
        expect(withClass('---\na: 1\n', 'hmd-frontmatter')).toEqual([]);
    });
});

describe('Obsidian syntax in the structured tree', () => {
    const names = (doc: string) => dump(noteTree(stateOf(doc))).map(line => line.split(' ')[1]);

    it('takes any mark as a task, and a footnote label before a link reference', () => {
        expect(names('- [/] half')).toContain('Task');
        expect(names('- [link](a)')).not.toContain('Task');
        expect(names('[^1]: word\nmore')).toContain('FootnoteDefinition');
        expect(names('[a]: word')).toContain('LinkReference');
    });

    it('finds maths by its dollars: no space inside, `$$` on one line, escaped dollars left alone', () => {
        const maths = (doc: string) => names(doc).filter(n => n === 'InlineMath').length;
        expect(maths('costs $5 and $6')).toBe(0);
        expect(maths('$x$ and $$y$$')).toBe(2);
        expect(maths('$a\\$b$')).toBe(1);
    });
});

describe('editing', () => {
    const notes = Object.values(generatedNotes(60));

    it('tokens follow each other inside the text, on one line each', () => {
        for (const doc of notes) {
            let at = 0;
            syntaxTree(stateOf(doc)).iterate({
                enter: n => {
                    if (n.type.prop(tokenClassNodeProp) === undefined) return;
                    expect(n.from).toBeGreaterThanOrEqual(at);
                    expect(n.to).toBeGreaterThan(n.from);
                    expect(doc.slice(n.from, n.to)).not.toContain('\n');
                    at = n.to;
                },
            });
            expect(at).toBeLessThanOrEqual(doc.length);
        }
    });

    it('an edited note has the tree of a note parsed afresh', () => {
        const piece = fc.constantFrom(
            'a',
            ' ',
            '\n',
            '\n\n',
            '`',
            '```\n',
            '$$\n',
            '%%',
            '%%\n',
            '---\n',
            '> ',
            '- ',
            '- [x] ',
            '# ',
            '[[',
            ']]',
            '==',
            '**',
            '$',
            '| a |\n|--|\n',
            '',
        );
        const edit = fc.record({ at: fc.double({ min: 0, max: 1, noNaN: true }), cut: fc.integer({ min: 0, max: 12 }), insert: piece });
        fc.assert(
            fc.property(fc.constantFrom(...notes), fc.array(edit, { minLength: 1, maxLength: 8 }), (doc, edits) => {
                let state = stateOf(doc);
                for (const { at, cut, insert } of edits) {
                    const from = Math.floor(at * state.doc.length);
                    state = state.update({ changes: { from, to: Math.min(state.doc.length, from + cut), insert } }).state;
                }
                state = parsed(state);
                const fresh = stateOf(state.doc.toString());
                expect(dump(noteTree(state))).toEqual(dump(noteTree(fresh)));
                expect(dump(syntaxTree(state))).toEqual(dump(syntaxTree(fresh)));
            }),
            { numRuns: 500, seed: 20261224 },
        );
    });
});

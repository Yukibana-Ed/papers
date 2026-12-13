import { describe, expect, it } from 'vitest';
import { PDFTEX_LAYOUTS, type Observed } from '@yukibana/papers-tex-engine';
import { PDFTEX_BUILD } from '#lib/pdftex-assets.ts';
import { snapshotKey } from '#lib/lsp/latex-probe.ts';

const encoder = new TextEncoder();
const project = new Map([
    ['main.tex', encoder.encode('\\documentclass{article}\n\\input{setup}\n\\begin{document}\nHi\n\\end{document}\n')],
    ['setup.tex', encoder.encode('\\newcommand{\\x}{x}\n')],
    ['data.tex', encoder.encode('12345')],
    ['fig.png', new Uint8Array([1, 2, 3])],
]);

describe('the key of a snapshot', () => {
    it('is what the run read of each file, whole or from its start, and the paths it found missing or there', () => {
        const observed: Observed = {
            files: new Map([
                ['main.tex', { bytes: encoder.encode('\\documentclass{article}\n\\input{setup}\n\\begin{document}\n'), whole: false }],
                ['setup.tex', { bytes: project.get('setup.tex') ?? new Uint8Array(0), whole: true }],
            ]),
            paths: [
                ['kind', '', 2],
                ['kind', 'main.tex', 1],
                ['kind', 'setup.sty', 0],
                ['absent', 'main.aux'],
                ['stat', 'data.tex', 1, 5],
                ['stat', 'fig.png', 1, 3],
                ['kind', 'figures', 2],
            ],
        };
        const key = snapshotKey(observed, project, 'main.tex', PDFTEX_BUILD);
        expect(key).toEqual({
            id: expect.stringMatching(new RegExp(`^${PDFTEX_BUILD.replaceAll('.', '\\.')}:[0-9a-f]{16}$`)),
            main: 'main.tex',
            files: [
                // Its length alone was asked for: the whole file counts.
                ['data.tex', '12345', true],
                ['main.tex', '\\documentclass{article}\n\\input{setup}\n\\begin{document}\n', false],
                ['setup.tex', '\\newcommand{\\x}{x}\n', true],
            ],
            absent: ['main.aux', 'setup.sty'],
            present: ['fig.png', 'figures'],
        });
        // The same observations, the same key; another root, another.
        expect(snapshotKey(observed, project, 'main.tex', PDFTEX_BUILD)?.id).toBe(key?.id);
        expect(snapshotKey(observed, project, 'other.tex', PDFTEX_BUILD)?.id).not.toBe(key?.id);
    });

    it('is none when the run read a directory’s entries, which the server cannot check', () => {
        expect(snapshotKey({ files: new Map(), paths: [['list', 'figures', 'a.png\t1']] }, project, 'main.tex', PDFTEX_BUILD)).toBeNull();
    });
});

describe('our pdfTeX’s names', () => {
    it('are read at a layout pinned for the build the origin serves', () => {
        expect(PDFTEX_LAYOUTS[PDFTEX_BUILD]).toBeDefined();
    });
});

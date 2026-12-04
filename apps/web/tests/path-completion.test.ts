import { describe, expect, it } from 'vitest';
import { LatexIndex, complete } from '#lib/latex/complete.ts';
import { joinPath, pathArgumentAt, placeOf } from '#lib/latex/paths.ts';
import { typstPathAt, typstPathOffers } from '#lib/typst/paths.ts';

/** A project: texts by path, and the other files (not read) by path only. */
function project(texts: Record<string, string>, others: readonly string[] = []): LatexIndex {
    const i = new LatexIndex();
    for (const [path, text] of Object.entries(texts)) i.update(path, text);
    i.setPaths([...Object.keys(texts), ...others]);
    return i;
}

const offered = (before: string, i: LatexIndex, file: string): string[] => complete(before, '}', i, file)?.offers.map(o => o.label) ?? [];

describe('joinPath', () => {
    it('resolves . and .. and refuses paths that leave the project', () => {
        expect(joinPath('paper/', 'figs/')).toBe('paper/figs/');
        expect(joinPath('paper/', '../shared/')).toBe('shared/');
        expect(joinPath('paper/', './a.tex')).toBe('paper/a.tex');
        expect(joinPath('', '../x/')).toBeNull();
        expect(joinPath('', '/etc/')).toBeNull();
    });
});

describe('pathArgumentAt', () => {
    it('finds the path argument and what is typed of it', () => {
        expect(pathArgumentAt(String.raw`\input{chap`)?.typed).toBe('chap');
        expect(pathArgumentAt(String.raw`\bibliography{a, b`)?.typed).toBe('b');
        expect(pathArgumentAt(String.raw`\import{parts/}{in`)?.earlier).toEqual(['parts/']);
        expect(pathArgumentAt(String.raw`\inputminted{python}{co`)?.typed).toBe('co');
        expect(pathArgumentAt(String.raw`\inputminted{py`)).toBeNull();
        expect(pathArgumentAt(String.raw`\graphicspath{{figs/}{im`)?.typed).toBe('im');
        expect(pathArgumentAt(String.raw`\section{Int`)).toBeNull();
    });
});

describe('path completion', () => {
    const paper = project(
        {
            'paper/main.tex': String.raw`\documentclass{article}
\graphicspath{{figures/}{../shared/}}
\input{sections/intro}
\import{parts/}{body}`,
            'paper/sections/intro.tex': 'Intro',
            'paper/parts/body.tex': 'Body',
            'paper/parts/more.tex': '',
            'paper/refs.bib': '',
            'paper/local.sty': '',
        },
        ['paper/figures/plot.pdf', 'paper/figures/old/raw.png', 'paper/figures/notes.txt', 'shared/logo.png', 'paper/data/table.csv', 'paper/.hidden/x.tex', 'README.md'],
    );

    it('offers paths relative to the root’s folder, not the edited file’s', () => {
        expect(offered(String.raw`\input{`, paper, 'paper/sections/intro.tex')).toEqual(['figures/', 'parts/']);
        expect(offered(String.raw`\input{sections/`, paper, 'paper/main.tex')).toEqual(['intro']);
    });

    it('writes \\include and \\input names without .tex, and keeps other extensions', () => {
        expect(offered(String.raw`\include{parts/`, paper, 'paper/main.tex')).toEqual(['body', 'more']);
        expect(offered(String.raw`\includeonly{sections/intro,parts/`, paper, 'paper/main.tex')).toEqual(['body', 'more']);
        expect(offered(String.raw`\lstinputlisting{data/`, paper, 'paper/main.tex')).toEqual(['table.csv']);
    });

    it('offers only folders that hold files the command reads', () => {
        expect(offered(String.raw`\include{`, paper, 'paper/main.tex')).toEqual(['parts/', 'sections/']);
        expect(offered(String.raw`\includegraphics{`, paper, 'paper/main.tex')).toContain('figures/');
        expect(offered(String.raw`\includegraphics{`, paper, 'paper/main.tex')).not.toContain('data/');
    });

    it('finds graphics in the \\graphicspath folders too, with their extensions', () => {
        expect(offered(String.raw`\includegraphics[width=\linewidth]{`, paper, 'paper/sections/intro.tex')).toEqual(['figures/', 'old/', 'logo.png', 'plot.pdf']);
        expect(offered(String.raw`\includegraphics{figures/old/`, paper, 'paper/main.tex')).toEqual(['raw.png']);
    });

    it('goes up with .. but not out of the project', () => {
        expect(offered(String.raw`\includegraphics{../shared/`, paper, 'paper/main.tex')).toEqual(['logo.png']);
        expect(offered(String.raw`\input{../../`, paper, 'paper/main.tex')).toEqual([]);
    });

    it('offers bibliographies without .bib for \\bibliography and with it for \\addbibresource', () => {
        expect(offered(String.raw`\bibliography{`, paper, 'paper/main.tex')).toContain('refs');
        expect(offered(String.raw`\addbibresource{`, paper, 'paper/main.tex')).toContain('refs.bib');
    });

    it('offers the project’s own packages before TeX Live’s', () => {
        const got = offered(String.raw`\usepackage{amsmath,`, paper, 'paper/main.tex');
        expect(got[0]).toBe('local');
        expect(got).toContain('graphicx');
    });

    it('resolves \\import’s file in its folder, and a \\subimport from the imported file’s folder', () => {
        expect(offered(String.raw`\import{parts/}{`, paper, 'paper/main.tex')).toEqual(['body', 'more']);
        expect(offered(String.raw`\import{`, paper, 'paper/main.tex')).toEqual(['data/', 'figures/', 'parts/', 'sections/']);
        expect(offered(String.raw`\subimport{./}{`, paper, 'paper/parts/body.tex')).toEqual(['more']);
        expect(offered(String.raw`\input{`, paper, 'paper/parts/body.tex')).toEqual(['figures/', 'parts/', 'sections/', 'more']);
    });

    it('offers \\graphicspath folders only', () => {
        expect(offered(String.raw`\graphicspath{{figures/}{`, paper, 'paper/main.tex')).toEqual(['data/', 'figures/', 'parts/', 'sections/']);
    });

    it('resolves \\subfile from the file that names it', () => {
        const p = project({
            'main.tex': String.raw`\documentclass{article}\usepackage{subfiles}\begin{document}\subfile{ch/one}\end{document}`,
            'ch/one.tex': String.raw`\documentclass[../main.tex]{subfiles}`,
            'ch/two.tex': '',
        });
        expect(placeOf('ch/one.tex', p.texts(), p.paths)).toEqual({ document: 'main.tex', root: '', imported: 'ch/', graphics: [] });
    });

    it('takes a file no root reaches to belong to the first root, or to itself without one', () => {
        const p = project({ 'doc/main.tex': '\\documentclass{article}', 'notes/loose.tex': '' });
        expect(placeOf('notes/loose.tex', p.texts(), p.paths).root).toBe('doc/');
        expect(placeOf('a/b.tex', new Map([['a/b.tex', '']]), ['a/b.tex']).root).toBe('a/');
    });

    it('escapes snippet characters and marks folders to go on into', () => {
        const p = project({ 'main.tex': '\\documentclass{article}' }, ['img/cost$1.png']);
        expect(complete(String.raw`\includegraphics{img/`, '}', p, 'main.tex')?.offers[0]?.insert).toBe('cost\\$1.png');
        expect(complete(String.raw`\includegraphics{`, '}', p, 'main.tex')?.offers[0]?.again).toBe(true);
    });

    it('replaces only what follows the last slash', () => {
        expect(complete(String.raw`\input{sections/in`, '}', paper, 'paper/main.tex')?.start).toBe(String.raw`\input{sections/`.length);
    });
});

describe('Typst path completion', () => {
    const paths = ['main.typ', 'chapters/intro.typ', 'chapters/fig/plot.png', 'img/logo.svg', 'refs.bib', 'data/t.csv', 'data/x.json'];
    const typstOffered = (before: string, file = 'main.typ'): string[] => {
        const at = typstPathAt(before);
        return at === null ? [] : typstPathOffers(at, file, paths).map(o => o.label);
    };

    it('offers what each function reads, relative to the file or to the top with a leading slash', () => {
        expect(typstOffered('#include "')).toEqual(['chapters/']);
        expect(typstOffered('#include "chapters/')).toEqual(['intro.typ']);
        expect(typstOffered('#image("')).toEqual(['chapters/', 'img/']);
        expect(typstOffered('#image("fig/', 'chapters/intro.typ')).toEqual(['plot.png']);
        expect(typstOffered('#image("/img/', 'chapters/intro.typ')).toEqual(['logo.svg']);
        expect(typstOffered('#image("../img/', 'chapters/intro.typ')).toEqual(['logo.svg']);
        expect(typstOffered('#bibliography(("a.bib", "')).toEqual(['refs.bib']);
        expect(typstOffered('#let rows = csv("data/')).toEqual(['t.csv']);
        expect(typstOffered('  image("data/')).toEqual([]);
    });

    it('stays out of packages, other strings and method calls', () => {
        expect(typstPathAt('#import "@preview/cetz:0.4.2"')).toBeNull();
        expect(typstPathAt('#import "@pre')).toBeNull();
        expect(typstPathAt('#text("')).toBeNull();
        expect(typstPathAt('#image.decode("')).toBeNull();
        expect(typstPathAt('#import "a.typ": x')).toBeNull();
    });
});

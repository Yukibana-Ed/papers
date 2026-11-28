import { describe, expect, it } from 'vitest';
import { aheadFor, documentTexts, namedFiles, pathsFor, type Follows } from '../src/lib/frame/tl-ahead.ts';

describe('namedFiles', () => {
    it('finds the class, the packages and the bibliography style, with options and lists', () => {
        const names = namedFiles([
            '\\documentclass[11pt,a4paper]{article}\n\\usepackage{amsmath, tikz}\n\\usepackage[T1]{fontenc}\n\\RequirePackage {geometry}',
            'text\n\\bibliographystyle{plain}\n\\bibliography{refs}',
        ]);
        expect([...names].toSorted()).toEqual(['amsmath.sty', 'article.cls', 'fontenc.sty', 'geometry.sty', 'plain.bst', 'tikz.sty']);
    });

    it('leaves out what a comment names, but not what follows an escaped percent sign', () => {
        const names = namedFiles(['% \\usepackage{listings}\n50\\% \\usepackage{booktabs} % \\usepackage{minted}']);
        expect([...names]).toEqual(['booktabs.sty']);
    });

    it('leaves out a name that is not written out', () => {
        expect([...namedFiles(['\\usepackage{\\mypackage}\\documentclass{#1}'])]).toEqual([]);
    });
});

describe('pathsFor', () => {
    const follows: Follows = { paths: ['a/x.sty', 'a/y.tex', 'b/z.tfm'], follows: { 'x.sty': [0, 1], 'z.cls': [1, 2, 9] } };

    it('gives each path once, for the names the record has', () => {
        expect([...pathsFor(['x.sty', 'z.cls', 'unknown.sty'], follows)]).toEqual(['a/x.sty', 'a/y.tex', 'b/z.tfm']);
    });

    it('takes no name from the record object itself', () => {
        expect([...pathsFor(['constructor', 'toString'], follows)]).toEqual([]);
    });
});

describe('documentTexts', () => {
    const texts = new Map([
        ['paper.tex', '\\documentclass{article}\\usepackage{ours}\\input{sections/intro}\n% \\input{sections/old}\n\\include{sections/method.tex}'],
        ['ours.sty', '\\RequirePackage{tikz}'],
        ['sections/intro.tex', 'intro \\input{sections/deep}'],
        ['sections/deep.tex', 'deep'],
        ['sections/method.tex', 'method'],
        ['sections/old.tex', '\\usepackage{listings}'],
        ['slides.tex', '\\documentclass{beamer}'],
    ]);

    it('has the main file and what it names to be read, through any depth, and no other document', () => {
        expect(new Set(documentTexts('paper.tex', texts))).toEqual(new Set([texts.get('paper.tex'), texts.get('ours.sty'), 'intro \\input{sections/deep}', 'deep', 'method']));
        expect([...namedFiles(documentTexts('paper.tex', texts))].toSorted()).toEqual(['article.cls', 'ours.sty', 'tikz.sty']);
    });

    it('looks for names from the folder of the main file', () => {
        const nested = new Map([
            ['talk/main.tex', '\\input{part}'],
            ['talk/part.tex', 'part'],
            ['part.tex', 'not this one'],
        ]);
        expect(documentTexts('talk/main.tex', nested)).toEqual(['\\input{part}', 'part']);
    });

    it('is empty for a main file the project does not have', () => {
        expect(documentTexts('none.tex', texts)).toEqual([]);
    });
});

describe('aheadFor', () => {
    const follows: Follows = { paths: ['tl/llncs.cls', 'tl/tikz.sty', 'tl/beamer.cls'], follows: { 'llncs.cls': [0], 'tikz.sty': [1], 'beamer.cls': [2] } };

    it('has what the document names, not what another document of the project names', () => {
        const texts = new Map([
            ['main.tex', '\\documentclass{llncs}\\usepackage{tikz}'],
            ['slides.tex', '\\documentclass{beamer}'],
        ]);
        expect([...aheadFor('main.tex', texts, follows)]).toEqual(['tl/llncs.cls', 'tl/tikz.sty']);
    });

    it('leaves out a class the project has itself', () => {
        const texts = new Map([
            ['main.tex', '\\documentclass{llncs}\\usepackage{tikz}'],
            ['llncs.cls', '\\ProvidesClass{llncs}'],
        ]);
        expect([...aheadFor('main.tex', texts, follows)]).toEqual(['tl/tikz.sty']);
    });
});

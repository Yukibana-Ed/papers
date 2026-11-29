import { describe, expect, it } from 'vitest';
import { engineOf } from '#lib/preview/engine.ts';

describe('engineOf', () => {
    it('builds Typst files with Typst', () => {
        expect(engineOf('paper.typ', '% !TEX program = lualatex')).toBe('typst');
    });

    it('takes the engine a first comment line declares', () => {
        expect(engineOf('main.tex', '% !TEX program = lualatex\n\\documentclass{article}')).toBe('lualatex');
        expect(engineOf('main.tex', '\n%!TEX TS-program = XeLaTeX\n\\documentclass{article}')).toBe('xelatex');
        expect(engineOf('main.tex', '% a paper\n% !TEX program = pdflatex\n\\usepackage{fontspec}')).toBe('pdflatex');
    });

    it('does not take a declaration after the first text, or of another program', () => {
        expect(engineOf('main.tex', '\\documentclass{article}\n% !TEX program = lualatex')).toBe('pdflatex');
        expect(engineOf('main.tex', '% !TEX program = context\n\\documentclass{article}')).toBe('pdflatex');
    });

    it('builds documents with Lua code or LuaTeX packages with LuaLaTeX', () => {
        expect(engineOf('main.tex', '\\usepackage{luacode}')).toBe('lualatex');
        expect(engineOf('main.tex', '\\usepackage[soul]{lua-ul}')).toBe('lualatex');
        expect(engineOf('main.tex', '\\usepackage{fontspec,luacolor}')).toBe('lualatex');
        expect(engineOf('main.tex', '\\usepackage{fontspec}\n\\directlua{tex.print("x")}')).toBe('lualatex');
        expect(engineOf('main.tex', '\\usepackage{myluacodes}')).toBe('pdflatex');
    });

    it('builds documents that need a Unicode engine with XeLaTeX, and others with pdfLaTeX', () => {
        expect(engineOf('main.tex', '\\usepackage{fontspec}')).toBe('xelatex');
        expect(engineOf('main.tex', '\\usepackage[math-style=ISO]{unicode-math}')).toBe('xelatex');
        expect(engineOf('main.tex', '\\usepackage{amsmath}')).toBe('pdflatex');
    });
});

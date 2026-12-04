import { describe, expect, it } from 'vitest';
import { FileIndex, asText, isText, names, neededFiles, referenced } from '#lib/model/needed.ts';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('isText', () => {
    it('takes UTF-8 without NUL bytes as text, whatever the file is called', () => {
        expect(isText(enc('fn main() { println!("ünïcode"); }\n'))).toBe(true);
        expect(isText(new Uint8Array())).toBe(true);
    });
    it('takes a NUL byte or bytes that are not UTF-8 as not text', () => {
        expect(isText(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe(false);
        expect(isText(new Uint8Array([0x61, 0xff, 0x62]))).toBe(false);
        expect(isText(enc('%PDF-1.7\n\0'))).toBe(false);
        expect(isText(enc('%PDF-1.4\n1 0 obj << >> endobj\n'))).toBe(false);
    });
    it('holds text over 2 MB as bytes', () => {
        expect(asText(enc('a'.repeat(2 * 1024 * 1024 + 1)))).toBeNull();
        expect(asText(enc('abc'))).toBe('abc');
    });
});

describe('referenced', () => {
    const index = new FileIndex([
        'paper/main.tex',
        'paper/intro.tex',
        'paper/figures/plot.pdf',
        'paper/figures/plot.py',
        'figures/logo.png',
        'refs.bib',
        'mystyle.sty',
        'data/a.csv',
        'README.md',
    ]);
    it('names files relative to the file, the top, or a folder the source names, with any extension', () => {
        const src = ['\\documentclass{article}', '\\usepackage{mystyle}', '\\graphicspath{{figures/}}', '\\input intro', '\\includegraphics{plot}', '\\bibliography{../refs}'].join(
            '\n',
        );
        expect(referenced('paper/main.tex', src, index).toSorted()).toEqual(
            ['mystyle.sty', 'paper/figures/plot.pdf', 'paper/figures/plot.py', 'paper/intro.tex', 'refs.bib'].toSorted(),
        );
    });
    it('reads Typst strings, absolute from the top', () => {
        expect(referenced('paper/main.typ', '#image("/figures/logo.png")\n#let d = csv("../data/a.csv")', index).toSorted()).toEqual(['data/a.csv', 'figures/logo.png']);
    });
    it('never names a file above the top', () => {
        expect(referenced('main.tex', '\\input{../README.md}', index)).toEqual([]);
    });
    it('splits braces at commas', () => {
        expect(names('\\addbibresource{a.bib, b.bib}')).toEqual(['a.bib', 'b.bib']);
    });
});

describe('neededFiles', () => {
    it('is the sources and what they reach, wherever they are in the repository', () => {
        const files: Record<string, string> = {
            'main.tex': '\\input{chapters/one}',
            'chapters/one.tex': '\\includegraphics{img/a}',
            'deep/notes/other.typ': '#include "part.typ"',
            'deep/notes/part.typ': 'x',
        };
        const paths = [...Object.keys(files), 'img/a.png', 'img/b.png', 'tools/build.py', 'README.md'];
        const needed = neededFiles(paths, p => files[p]);
        expect([...needed].toSorted()).toEqual(['chapters/one.tex', 'deep/notes/other.typ', 'deep/notes/part.typ', 'img/a.png', 'main.tex']);
    });
    it('follows a file only once it is held as text', () => {
        const needed = neededFiles(['main.tex', 'body.tex', 'fig.png'], p => (p === 'main.tex' ? '\\input{body}' : undefined));
        expect([...needed].toSorted()).toEqual(['body.tex', 'main.tex']);
    });
});

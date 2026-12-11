import { describe, expect, it } from 'vitest';
import { parseLatexCatalog, searchLatex, type LatexTemplate } from '../src/index.ts';

const t = (name: string, kinds: LatexTemplate['kinds'], description = ''): LatexTemplate => ({
    name,
    class: name,
    description,
    licence: 'lppl1.3c',
    version: '1.0',
    kinds,
    engine: 'pdflatex',
    root: 'template.tex',
    title: '',
    archive: `latex/${name}-000000000000.tar.gz`,
    files: 1,
});

describe('LaTeX catalog', () => {
    const catalog = parseLatexCatalog({
        version: 1,
        texlive: '2026',
        generated: 1,
        templates: [t('elsarticle', ['paper'], 'Elsevier journals'), t('moderncv', ['cv', 'letter']), { name: 'x' }],
    });

    it('keeps only whole entries', () => {
        expect(catalog.templates.map(x => x.name)).toEqual(['elsarticle', 'moderncv']);
        expect(() => parseLatexCatalog({ version: 2 })).toThrow();
    });

    it('filters by kind and words', () => {
        expect(searchLatex(catalog, 'letter', '').map(x => x.name)).toEqual(['moderncv']);
        expect(searchLatex(catalog, null, 'ELSEVIER').map(x => x.name)).toEqual(['elsarticle']);
    });
});

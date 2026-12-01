import { describe, expect, it } from 'vitest';
import { kindsOf, parseUniverseCatalog, searchUniverse, universeCatalog, universeThumbnail, type UniverseTemplate } from '../src/index.ts';

const pkg = (name: string, version: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    name,
    version,
    description: `${name} ${version}`,
    authors: ['Ada Lovelace <https://example.org>', 'Bo'],
    license: 'MIT',
    categories: ['thesis'],
    template: { path: 'template', entrypoint: 'main.typ' },
    updatedAt: 100,
    ...extra,
});

describe('universeCatalog', () => {
    const index = [
        pkg('alpha', '0.1.0'),
        pkg('alpha', '0.10.0', { updatedAt: 300 }),
        pkg('alpha', '0.2.0'),
        pkg('beta', '1.0.0', { compiler: '0.14.0', updatedAt: 200 }),
        pkg('beta', '2.0.0', { compiler: '0.15.0' }),
        pkg('gamma', '1.0.0', { compiler: '0.15.0' }),
        { name: 'lib', version: '1.0.0' },
        pkg('bad', 'one'),
        'junk',
    ];
    const c = universeCatalog(index, '0.14.2', 5);

    it('keeps the newest version of each template our Typst compiles, newest first', () => {
        expect(c.templates.map(t => `${t.name}:${t.version}`)).toEqual(['alpha:0.10.0', 'beta:1.0.0']);
        expect(c).toMatchObject({ version: 1, typst: '0.14.2', generated: 5 });
    });

    it('lists authors by name', () => {
        expect(c.templates[0]?.authors).toEqual(['Ada Lovelace', 'Bo']);
    });

    it('reads back what it wrote', () => {
        expect(parseUniverseCatalog(JSON.parse(JSON.stringify(c)))).toEqual(c);
        expect(() => parseUniverseCatalog({ version: 2 })).toThrow();
    });
});

describe('kinds and search', () => {
    const t = (name: string, categories: string[], extra: Partial<UniverseTemplate> = {}): UniverseTemplate => ({
        name,
        version: '1.0.0',
        description: '',
        authors: [],
        license: 'MIT',
        categories,
        disciplines: [],
        keywords: [],
        updated: 0,
        ...extra,
    });
    const catalog = parseUniverseCatalog({
        version: 1,
        typst: '0.14.2',
        generated: 0,
        templates: [t('ieee', ['paper']), t('uni-thesis', ['thesis', 'book'], { disciplines: ['physics'] }), t('grid', ['layout'])],
    });

    it('puts a template under each of its kinds, else under other', () => {
        expect(kindsOf(catalog.templates[1] as UniverseTemplate)).toEqual(['thesis', 'book']);
        expect(kindsOf(catalog.templates[2] as UniverseTemplate)).toEqual(['other']);
    });

    it('filters by kind and every word', () => {
        expect(searchUniverse(catalog, 'book', '').map(x => x.name)).toEqual(['uni-thesis']);
        expect(searchUniverse(catalog, null, 'PHYS thesis').map(x => x.name)).toEqual(['uni-thesis']);
        expect(searchUniverse(catalog, 'other', '').map(x => x.name)).toEqual(['grid']);
    });

    it('names the small thumbnail', () => {
        expect(universeThumbnail({ name: 'ieee', version: '1.0.0' })).toBe('https://packages.typst.org/preview/thumbnails/ieee-1.0.0-small.webp');
    });
});

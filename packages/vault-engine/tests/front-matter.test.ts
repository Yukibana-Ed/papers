import { Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';

import * as fm from '../src/front-matter.ts';

const NOTE = '---\n# About\ntitle: One # the first\ntags:\n  - a\n  - b\n\n# Dates\nmade: 2020-01-02\nempty:\n"odd: name": "x"\nmap: {a: 1}\n---';
const of = (yaml: string) => `---\n${yaml}\n---`;

describe('frontMatterOf', () => {
    it('is the text up to the closing fence', () => {
        const read = (text: string) => fm.frontMatterOf(Text.of(text.split('\n')));
        expect(read(`${NOTE}\nbody\n---\n`)).toBe(NOTE);
        expect(read(NOTE)).toBe(NOTE);
        expect(read('---\n---\n')).toBe('---\n---');
        for (const none of ['', 'text', '---', '---\na: 1\n', '----\na: 1\n---', ' ---\na: 1\n---', 'a\n---\nb\n---']) expect(read(none)).toBe('');
    });
});

describe('propertiesOf', () => {
    it('reads names and values in order', () => {
        expect(fm.propertiesOf(NOTE)).toEqual([
            { key: 'title', value: 'One' },
            { key: 'tags', value: ['a', 'b'] },
            { key: 'made', value: '2020-01-02' },
            { key: 'empty', value: null },
            { key: 'odd: name', value: 'x' },
            { key: 'map', value: { a: 1 } },
        ]);
        expect(fm.propertiesOf(of('2: b\n1: a'))?.map(p => p.key)).toEqual(['2', '1']);
        expect(fm.propertiesOf('---\n---')).toEqual([]);
        expect(fm.propertiesOf(of('# only this'))).toEqual([]);
        expect(fm.propertiesOf(of('{"a": [1]}'))).toEqual([{ key: 'a', value: [1] }]);
    });

    it('is null for what is not a list of names, each once, and values', () => {
        for (const bad of ['a: [', 'a: 1\na: 2', '- a', 'text', 'a: b: c']) expect(fm.propertiesOf(of(bad))).toBeNull();
    });
});

describe('a change', () => {
    it('keeps the words, order and comments of the rest', () => {
        expect(fm.withProperty(NOTE, 'title', 'Two')).toBe(NOTE.replace('One', 'Two'));
        expect(fm.withProperty(NOTE, 'title', null)).toBe(NOTE.replace('title: One', 'title:'));
        expect(fm.withProperty(NOTE, 'tags', ['a', 'c'])).toBe(NOTE.replace('- b', '- c'));
        expect(fm.withProperty(NOTE, 'tags', [])).toBe(NOTE.replace('tags:\n  - a\n  - b', 'tags: []'));
        expect(fm.withProperty(NOTE, 'empty', ['[[Note]]', 2])).toBe(NOTE.replace('empty:', 'empty:\n  - "[[Note]]"\n  - 2'));
        expect(fm.withProperty(NOTE, 'odd: name', true)).toBe(NOTE.replace('"x"', 'true'));
        expect(fm.withProperty(NOTE, 'new', 'x: y')).toBe(NOTE.replace(/---$/, 'new: "x: y"\n---'));
        expect(fm.withoutProperties(NOTE, ['tags', 'map'])).toBe(NOTE.replace('tags:\n  - a\n  - b\n', '').replace('map: {a: 1}\n', ''));
        expect(fm.withRenamedProperty(NOTE, 'title', 'a: b')).toBe(NOTE.replace('title:', '"a: b":'));
        expect(fm.withRenamedProperty(NOTE, 'odd: name', 'plain')).toBe(NOTE.replace('"odd: name"', 'plain'));
    });

    it('makes a front matter for the first property, and leaves none after the last', () => {
        expect(fm.withProperty('', 'a', null)).toBe('---\na:\n---');
        expect(fm.withProperty('---\n---', 'a', 1)).toBe('---\na: 1\n---');
        expect(fm.withoutProperties(of('a: 1\nb: 2'), ['b', 'a'])).toBe('');
    });

    it('writes JSON, and YAML that refers to itself, as plain YAML', () => {
        expect(fm.withProperty(of('{\n  "tags": ["journal"],\n  "publish": false\n}'), 'publish', true)).toBe(of('tags:\n  - journal\npublish: true'));
        expect(fm.withProperty(of('a: &x [1]\nb: *x'), 'a', 2)).toBe(of('a: 2\nb:\n  - 1'));
    });

    it('holds what it was given, whatever that is', () => {
        const values = [
            null,
            '',
            ' ',
            'text',
            'two words',
            '[[Link]]',
            '[[Link|alias]]',
            '#tag',
            'a: b',
            '- x',
            'true',
            '12',
            '2020-01-01',
            '2020-01-01T10:30:00',
            'line\nbreak\n',
            "it's",
            '"q"',
            '{',
            '%',
            '@x',
            '`c`',
            true,
            0,
            -1.5,
            1e21,
            [],
            ['a', null, 3, '#x', '- y'],
            { a: [1, { b: null }] },
        ];
        const keys = ['a', 'two words', '1', 'true', 'null', 'a: b', '#k', '- k', '"', "'", '[k]', 'é', '?', 'x'.repeat(200)];
        let text = '';
        const expected = new Map<string, unknown>();
        let seed = 7;
        const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
        for (let i = 0; i < 1500; i++) {
            const key = keys[next(keys.length)] ?? '';
            const other = keys[next(keys.length)] ?? '';
            const roll = next(10);
            if (roll < 7) {
                const value = values[next(values.length)];
                text = fm.withProperty(text, key, value);
                expected.set(key, value);
            } else if (roll < 9) {
                text = fm.withoutProperties(text, [key]);
                expected.delete(key);
            } else if (expected.has(key) && !expected.has(other)) {
                text = fm.withRenamedProperty(text, key, other);
                const entries = [...expected].map(([k, v]) => [k === key ? other : k, v] as const);
                expected.clear();
                for (const [k, v] of entries) expected.set(k, v);
            }
            expect(text ? fm.propertiesOf(text) : []).toEqual([...expected].map(([k, value]) => ({ key: k, value })));
        }
    });
});

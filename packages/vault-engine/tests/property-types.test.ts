// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';

import { createEngine, MemoryAdapter, stopEngine } from '../src/index.ts';
import { convertValue } from '../src/property-fields.ts';

afterEach(() => stopEngine());

async function start(files: Record<string, string>) {
    const adapter = new MemoryAdapter('types');
    for (const [path, text] of Object.entries(files)) await adapter.write(path, text);
    return createEngine({ adapter, containerEl: document.body.appendChild(document.createElement('div')), restoreLayout: false });
}

describe('the type of a property', () => {
    it('is the one set for the vault, else follows from values', async () => {
        const app = await start({
            '.obsidian/types.json': JSON.stringify({ types: { Rating: 'number', cssclasses: 'text' } }),
            'a.md': '---\nrating: high\ncount: 3\nday: 2020-01-01\nwhen: 2020-01-01T10:00:00\nitems: [1]\nok: true\nmap: {a: 1}\n---\n',
        });
        const { metadataTypeManager: types } = app;
        const type = (key: string, value: unknown) => {
            const { inferred, expected } = types.getTypeInfo({ key, value });
            return [inferred.type, expected.type];
        };
        expect(type('RATING', 'high')).toEqual(['text', 'number']);
        expect(type('count', null)).toEqual(['text', 'number']);
        expect(type('new', null)).toEqual(['text', 'text']);
        expect(type('cssclasses', null)).toEqual(['multitext', 'multitext']);
        expect(Object.values(types.getAllProperties()).map(p => [p.name, p.type])).toEqual([
            ['rating', 'number'],
            ['count', 'number'],
            ['day', 'date'],
            ['when', 'datetime'],
            ['items', 'multitext'],
            ['ok', 'checkbox'],
            ['map', 'unknown'],
        ]);
    });

    it('is in types.json once it is set', async () => {
        const app = await start({ 'a.md': 'x' });
        const heard: unknown[] = [];
        app.metadataTypeManager.on('changed', (name: unknown) => heard.push(name));
        const saved = Promise.all([app.metadataTypeManager.setType('Due', 'text'), app.metadataTypeManager.setType('Rating', 'number')]);
        await app.metadataTypeManager.setType('Due', 'date');
        expect(JSON.parse(await app.vault.adapter.read('.obsidian/types.json'))).toEqual({ types: { Due: 'date', Rating: 'number' } });
        await saved;
        expect(heard).toEqual(['Due', 'Rating', 'Due']);
        expect(app.metadataTypeManager.getAssignedWidget('due')).toBe('date');
    });
});

it('a value changes type when it reads the same, and stays as it is otherwise', () => {
    const cases: [unknown, string, unknown][] = [
        ['5', 'number', 5],
        ['five', 'number', 'five'],
        [5, 'text', '5'],
        ['True', 'checkbox', true],
        ['yes', 'checkbox', 'yes'],
        ['x', 'multitext', ['x']],
        [['x'], 'text', 'x'],
        [['x', 'y'], 'text', ['x', 'y']],
        ['2020-01-02T10:30:00', 'date', '2020-01-02'],
        ['2020-01-02', 'datetime', '2020-01-02T00:00:00'],
        ['soon', 'date', 'soon'],
        ['', 'number', null],
        [null, 'multitext', null],
        [{ a: 1 }, 'text', { a: 1 }],
    ];
    for (const [value, type, expected] of cases) expect(convertValue(value, type)).toEqual(expected);
});

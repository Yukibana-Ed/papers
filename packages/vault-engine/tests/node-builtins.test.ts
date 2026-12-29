import { describe, expect, it } from 'vitest';
import { nodeBuiltin, type PathModule } from '../src/node-builtins.ts';

const path = nodeBuiltin('path') as PathModule;

describe('Node built-ins for plugins', () => {
    it('joins and normalizes with POSIX rules', () => {
        expect(path.join('a', 'b/../c', './d')).toBe('a/c/d');
        expect(path.join('/a/', '/b')).toBe('/a/b');
        expect(path.join('')).toBe('.');
        expect(path.normalize('../x//y/')).toBe('../x/y/');
        expect(path.normalize('/../x')).toBe('/x');
    });

    it('splits paths', () => {
        expect(path.dirname('notes/day/2026.md')).toBe('notes/day');
        expect(path.dirname('note.md')).toBe('.');
        expect(path.dirname('/note.md')).toBe('/');
        expect(path.basename('notes/a.md')).toBe('a.md');
        expect(path.basename('notes/a.md', '.md')).toBe('a');
        expect(path.extname('a.tar.gz')).toBe('.gz');
        expect(path.extname('.hidden')).toBe('');
        expect(path.parse('/x/y.md')).toEqual({ root: '/', dir: '/x', base: 'y.md', ext: '.md', name: 'y' });
        expect(path.format({ dir: 'x', name: 'y', ext: '.md' })).toBe('x/y.md');
    });

    it('resolves against the vault root', () => {
        expect(path.resolve('a', 'b')).toBe('/a/b');
        expect(path.resolve('a', '/b', 'c')).toBe('/b/c');
        expect(path.relative('/a/b/c', '/a/d')).toBe('../../d');
        expect(path.posix).toBe(path);
        expect(nodeBuiltin('node:path')).toBe(path);
    });

    it('gives empty modules for other built-ins and nothing for unknown names', () => {
        expect(nodeBuiltin('fs')).toEqual({});
        expect(Object.isFrozen(nodeBuiltin('child_process'))).toBe(true);
        expect(nodeBuiltin('left-pad')).toBeUndefined();
    });
});

describe('util for plugins', () => {
    it('promisifies callbacks and links prototypes', async () => {
        const util = nodeBuiltin('util') as { promisify: (f: (...a: unknown[]) => void) => (...a: unknown[]) => Promise<unknown>; inherits: (a: unknown, b: unknown) => void };
        const ok = util.promisify((x: unknown, cb: unknown) => (cb as (e: unknown, v: unknown) => void)(null, x));
        await expect(ok(3)).resolves.toBe(3);
        const bad = util.promisify((cb: unknown) => (cb as (e: unknown) => void)(new Error('no')));
        await expect(bad()).rejects.toThrow('no');
        function Base(): void {}
        function Derived(): void {}
        util.inherits(Derived, Base);
        expect(Object.getPrototypeOf(Derived.prototype)).toBe(Base.prototype);
    });
});

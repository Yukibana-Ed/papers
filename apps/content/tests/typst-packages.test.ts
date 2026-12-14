import { describe, expect, it } from 'vitest';
import { LspPackages, MAX_ARCHIVE, MAX_UNPACKED, gzipSize, packageUrl, type Untar } from '#lib/lsp/typst-packages.ts';
import { ASSETS } from '#lib/asset-path.ts';

const spec = { namespace: 'preview', name: 'scholarline-cv', version: '0.1.0' };
const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const fakeUntar =
    (files: Record<string, string>): Untar =>
    (_archive, entry) => {
        for (const [path, s] of Object.entries(files)) entry(path, text(s));
    };
const uri = (path: string): string => `file://${path}`;
/** A gzip archive's shape: its magic bytes, an empty body, and a trailer saying it unpacks to `size` bytes. */
const gz = (size = 1024): Uint8Array => {
    const a = new Uint8Array(18);
    a.set([0x1f, 0x8b, 8]);
    new DataView(a.buffer).setUint32(14, size, true);
    return a;
};

describe('Typst packages for the language server', () => {
    it('are read from the content origin, where the compiler reads them', () => {
        expect(packageUrl(spec)).toBe(`${ASSETS}/typst-packages/preview/scholarline-cv-0.1.0.tar.gz`);
    });

    it('resolve to a directory outside the project, reading each archive once', () => {
        const asked: string[] = [];
        const packages = new LspPackages(url => (asked.push(url), gz()));
        const untar = fakeUntar({ 'typst.toml': '[package]', 'lib.typ': '#let section(x) = x' });
        const dir = packages.resolve(spec, untar);
        expect(dir).toBe('/typst-packages/preview/scholarline-cv/0.1.0');
        expect(packages.resolve(spec, untar)).toBe(dir);
        expect(asked).toEqual([packageUrl(spec)]);
    });

    it('are not found when the origin has no archive, or it does not unpack', () => {
        expect(new LspPackages(() => undefined).resolve(spec, fakeUntar({}))).toBeUndefined();
        const broken: Untar = () => {
            throw new Error('malformed archive');
        };
        expect(new LspPackages(() => gz()).resolve(spec, broken)).toBeUndefined();
    });

    it('answer the package files of a watch request, and leave the project files for the app', () => {
        const packages = new LspPackages(() => gz());
        const dir = packages.resolve(spec, fakeUntar({ 'lib.typ': '#let section(x) = x', './src/a.typ': 'a' })) ?? '';
        const project = 'file:///project/main.typ';
        const { local, rest } = packages.watch({ inserts: [project, uri(`${dir}/lib.typ`), uri(`${dir}/src/a.typ`), uri(`${dir}/missing.typ`)], removes: [uri(`${dir}/lib.typ`)] });
        expect(rest).toEqual({ inserts: [project], removes: [] });
        expect(local).toEqual([
            { uri: uri(`${dir}/lib.typ`), content: { type: 'ok', content: btoa('#let section(x) = x') } },
            { uri: uri(`${dir}/src/a.typ`), content: { type: 'ok', content: btoa('a') } },
            { uri: uri(`${dir}/missing.typ`), content: { type: 'err', error: 'not in the package' } },
        ]);
    });

    it('keep no file named out of the package', () => {
        const packages = new LspPackages(() => gz());
        packages.resolve(spec, fakeUntar({ '../../../../project/main.typ': 'x', 'lib.typ': 'y' }));
        expect(packages.fresh().map(f => f.uri)).toEqual(['file:///typst-packages/preview/scholarline-cv/0.1.0/lib.typ']);
        expect(packages.fresh()).toEqual([]);
    });

    it('keep no file whose name, once normalised as a URL, is out of the package', () => {
        const packages = new LspPackages(() => gz());
        const dir = packages.resolve(
            spec,
            fakeUntar({
                '%2e%2e/%2e%2e/%2e%2e/%2e%2e/project/main.typ': 'a',
                '%2E%2E/%2E%2E/%2E%2E/%2E%2E/project/main.typ': 'b',
                './../../../../project/main.typ': 'c',
                'src/../../../../../project/main.typ': 'd',
                '..\\..\\..\\..\\project\\main.typ': 'e',
                '/lib.typ': 'f',
            }),
        );
        const fresh = packages.fresh();
        for (const { uri: u } of fresh) expect(new URL(u).pathname.startsWith(`${dir}/`)).toBe(true);
        expect(fresh.map(f => decodeURIComponent(new URL(f.uri).pathname))).toEqual([
            `${dir}/%2e%2e/%2e%2e/%2e%2e/%2e%2e/project/main.typ`,
            `${dir}/%2E%2E/%2E%2E/%2E%2E/%2E%2E/project/main.typ`,
            `${dir}/..\\..\\..\\..\\project\\main.typ`,
            `${dir}/lib.typ`,
        ]);
        const { local, rest } = packages.watch({
            inserts: ['file:///project/main.typ', 'file:///typst-packages/preview/scholarline-cv/0.1.0/%2e%2e/%2e%2e/%2e%2e/%2e%2e/project/main.typ'],
        });
        expect(local).toEqual([]);
        expect(rest).toEqual({
            inserts: ['file:///project/main.typ', 'file:///typst-packages/preview/scholarline-cv/0.1.0/%2e%2e/%2e%2e/%2e%2e/%2e%2e/project/main.typ'],
            removes: [],
        });
    });

    it('keep names with # or ? whole', () => {
        const packages = new LspPackages(() => gz());
        const dir = packages.resolve(spec, fakeUntar({ 'a#b.typ': 'hash', 'c?d.typ': 'query', '100%.typ': 'percent' })) ?? '';
        const fresh = packages.fresh();
        expect(fresh.map(f => f.uri)).toEqual([uri(`${dir}/a%23b.typ`), uri(`${dir}/c%3Fd.typ`), uri(`${dir}/100%25.typ`)]);
        expect(packages.watch({ inserts: fresh.map(f => f.uri) }).local.map(f => f.content)).toEqual([
            { type: 'ok', content: btoa('hash') },
            { type: 'ok', content: btoa('query') },
            { type: 'ok', content: btoa('percent') },
        ]);
    });

    it('are not found when the archive is too large, or unpacks to too much', () => {
        expect(new LspPackages(() => new Uint8Array(MAX_ARCHIVE + 1)).resolve(spec, fakeUntar({ 'lib.typ': 'x' }))).toBeUndefined();
        const half = new Uint8Array(MAX_UNPACKED / 2 + 1);
        let entries = 0;
        const bomb: Untar = (_archive, entry) => {
            for (let i = 0; i < 4; i++) entry(`part-${i}.bin`, (entries++, half));
        };
        expect(new LspPackages(() => gz()).resolve(spec, bomb)).toBeUndefined();
        expect(entries).toBe(2);
    });

    it('are not found when the archive is not gzip, or its trailer says it unpacks to too much, without unpacking it', () => {
        let unpacked = 0;
        const untar: Untar = (_archive, entry) => {
            unpacked++;
            entry('lib.typ', text('x'));
        };
        expect(new LspPackages(() => new Uint8Array(64)).resolve(spec, untar)).toBeUndefined();
        expect(new LspPackages(() => gz().subarray(0, 17)).resolve(spec, untar)).toBeUndefined();
        expect(new LspPackages(() => gz(MAX_UNPACKED + 1)).resolve(spec, untar)).toBeUndefined();
        expect(unpacked).toBe(0);
        expect(new LspPackages(() => gz(MAX_UNPACKED)).resolve(spec, untar)).toBeDefined();
        expect(unpacked).toBe(1);
    });

    it('read the size a gzip trailer gives, modulo 2^32', () => {
        expect(gzipSize(gz(0))).toBe(0);
        expect(gzipSize(gz(0xffff_ffff))).toBe(0xffff_ffff);
        const inside = new Uint8Array(40);
        inside.set(gz(12_345), 22);
        expect(gzipSize(inside.subarray(22))).toBe(12_345);
        expect(gzipSize(new Uint8Array([0x1f, 0x8b]))).toBeUndefined();
    });

    it('remember a miss: the origin is asked once for a package it does not have', () => {
        const asked: string[] = [];
        const packages = new LspPackages(url => (asked.push(url), undefined));
        expect(packages.resolve(spec, fakeUntar({}))).toBeUndefined();
        expect(packages.resolve(spec, fakeUntar({}))).toBeUndefined();
        expect(asked).toEqual([packageUrl(spec)]);
    });

    it('are not found when the spec names no plain directory', () => {
        const asked: string[] = [];
        const packages = new LspPackages(url => (asked.push(url), gz()));
        for (const name of ['..', '.', '', 'a/b', 'a\\b']) expect(packages.resolve({ ...spec, name }, fakeUntar({ 'lib.typ': 'x' }))).toBeUndefined();
        expect(asked).toEqual([]);
    });

    it('leave nothing for the app when a watch request asks only for package files', () => {
        const packages = new LspPackages(() => undefined);
        expect(packages.watch({ inserts: ['file:///typst-packages/preview/x/1.0.0/lib.typ'] }).rest).toBeNull();
        expect(packages.watch({ inserts: ['file:///project/typst-packages/preview/x/1.0.0/lib.typ'] }).rest).toEqual({
            inserts: ['file:///project/typst-packages/preview/x/1.0.0/lib.typ'],
            removes: [],
        });
    });
});

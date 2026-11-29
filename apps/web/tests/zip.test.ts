import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sourceFiles, sourcesName } from '#lib/project/sources.ts';
import { crc32, zip } from '#lib/project/zip.ts';

/** Reads `bytes` back with Python's zipfile (independent of the system's unzip and its locale), checking every
 *  entry's CRC: path → contents. */
function unzip(bytes: Uint8Array): Record<string, Buffer> {
    const dir = mkdtempSync(join(tmpdir(), 'zip-test-'));
    try {
        writeFileSync(join(dir, 'a.zip'), bytes);
        const script = [
            'import base64, json, sys, zipfile',
            'z = zipfile.ZipFile(sys.argv[1])',
            'assert z.testzip() is None',
            'print(json.dumps({i.filename: base64.b64encode(z.read(i)).decode() for i in z.infolist()}))',
        ].join('\n');
        const out = JSON.parse(execFileSync('python3', ['-I', '-c', script, join(dir, 'a.zip')], { encoding: 'utf8' })) as Record<string, string>;
        return Object.fromEntries(Object.entries(out).map(([p, b]) => [p, Buffer.from(b, 'base64')]));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe('zip', () => {
    it('computes the standard CRC-32', () => {
        expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    });

    it('makes an archive unzip reads back, deflated and stored, with UTF-8 names', async () => {
        const text = 'Hello, paper.\n'.repeat(1000);
        const image = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7919) % 251);
        const seen: number[] = [];
        const archive = await zip(
            [
                { path: 'p/main.tex', bytes: () => new TextEncoder().encode(text) },
                { path: 'p/figs/plot.png', bytes: async () => image },
                { path: 'p/empty.txt', bytes: () => new Uint8Array() },
                { path: 'p/résumé.tex', bytes: () => new TextEncoder().encode('é') },
            ],
            done => seen.push(done),
            new Date(2026, 10, 29, 12, 30, 10),
        );
        const bytes = new Uint8Array(await archive.arrayBuffer());
        // Text deflates to far less than it is.
        expect(bytes.length).toBeLessThan(text.length / 4 + image.length + 400);
        expect(archive.type).toBe('application/zip');
        const out = unzip(bytes);
        expect(Object.keys(out)).toEqual(['p/main.tex', 'p/figs/plot.png', 'p/empty.txt', 'p/résumé.tex']);
        expect(out['p/main.tex']?.toString()).toBe(text);
        expect(new Uint8Array(out['p/figs/plot.png'] ?? [])).toEqual(image);
        expect(out['p/empty.txt']?.length).toBe(0);
        expect(out['p/résumé.tex']?.toString()).toBe('é');
        expect(seen.toSorted((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
    });

    it('rejects when a file cannot be read', async () => {
        await expect(zip([{ path: 'a', bytes: () => Promise.reject(new Error('gone')) }])).rejects.toThrow('gone');
    });
});

describe('sourceFiles', () => {
    const s = {
        repo: { name: 'paper' },
        branch: 'feature/x',
        files: { 'main.tex': 'edited' },
        assets: { 'fig.png': new Uint8Array([1, 2]) },
        order: ['main.tex', 'gone.tex'],
        unread: { 'big.pdf': 'larger than 10 MB' },
        otherFiles: ['fig.png', 'README.rst'],
    };

    it('names the archive after the repository and branch', () => {
        expect(sourcesName(s)).toBe('paper-feature-x');
    });

    it('takes held files from the session, reads the rest, and leaves out deleted text files', async () => {
        const asked: string[] = [];
        const files = sourceFiles(s, 'f', async p => {
            asked.push(p);
            return new Uint8Array([9]);
        });
        expect(files.map(f => f.path)).toEqual(['f/big.pdf', 'f/fig.png', 'f/main.tex', 'f/README.rst']);
        const bytes = await Promise.all(files.map(async f => f.bytes()));
        expect(new TextDecoder().decode(bytes[2])).toBe('edited');
        expect(asked.toSorted()).toEqual(['README.rst', 'big.pdf']);
    });

    it('without a repository, holds only what the session has', () => {
        expect(sourceFiles(s, 'f', null).map(f => f.path)).toEqual(['f/fig.png', 'f/main.tex']);
    });
});

import { describe, expect, it } from 'vitest';
import { FORMAT_FILE, PDFTEX_BUILD, pdftexAssetKey, pdftexUrl, requestedBuild } from '#lib/pdftex-assets.ts';

describe("our pdfTeX's assets", () => {
    it('are the modules of one build, and a format of that build and one snapshot', () => {
        expect(pdftexAssetKey('pdftex.wasm', '2026-11-28')).toBe(`pdftex/${PDFTEX_BUILD}/pdftex.wasm`);
        expect(pdftexAssetKey('bibtex8.wasm', '2026-11-28')).toBe(`pdftex/${PDFTEX_BUILD}/bibtex8.wasm`);
        expect(pdftexAssetKey(FORMAT_FILE, '2026-11-28')).toBe(`pdftex/${PDFTEX_BUILD}/2026-11-28/pdflatex.fmt`);
        expect(pdftexAssetKey('../secret', '2026-11-28')).toBeNull();
    });

    it('are asked for by build, and a page from before that gets the first build', () => {
        expect(pdftexAssetKey('pdftex.wasm', '2026-11-28', '1.40.29-yb.7')).toBe('pdftex/1.40.29-yb.7/pdftex.wasm');
        expect(requestedBuild(new URL(pdftexUrl('pdftex.wasm'), 'https://x.test').searchParams)).toBe(PDFTEX_BUILD);
        expect(requestedBuild(new URLSearchParams())).toBe('1.40.29-yb.1');
        expect(requestedBuild(new URLSearchParams({ build: '../x' }))).toBeNull();
    });

    it('name a build that packages/pdftex-wasm makes for a TeX Live year: the one it makes now, or one before it while the next is released', async () => {
        const { default: upstream } = await import('../../../packages/pdftex-wasm/upstream.json', { with: { type: 'json' } });
        const [version, build] = PDFTEX_BUILD.split('-yb.');
        const year = Object.values(upstream.years).find(entry => entry.version === version);
        expect(year).toBeDefined();
        expect(Number(build)).toBeGreaterThanOrEqual(1);
        expect(Number(build)).toBeLessThanOrEqual(year?.build ?? 0);
    });
});

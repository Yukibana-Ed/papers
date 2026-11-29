import { describe, expect, it } from 'vitest';
import { FONT_INDEX_FILE, XE_FORMAT_FILE, XETEX_BUILD, xetexAssetKey, xetexUrl, requestedXetexBuild } from '#lib/xetex-assets.ts';

describe("our XeTeX's assets", () => {
    it('are the modules of one build, and the format and index of fonts of that build and one snapshot', () => {
        expect(xetexAssetKey('xetex.wasm', '2026-11-28')).toBe(`xetex/${XETEX_BUILD}/xetex.wasm`);
        expect(xetexAssetKey('xdvipdfmx.wasm', '2026-11-28')).toBe(`xetex/${XETEX_BUILD}/xdvipdfmx.wasm`);
        expect(xetexAssetKey(XE_FORMAT_FILE, '2026-11-28')).toBe(`xetex/${XETEX_BUILD}/2026-11-28/xelatex.fmt`);
        expect(xetexAssetKey(FONT_INDEX_FILE, '2026-11-28')).toBe(`xetex/${XETEX_BUILD}/2026-11-28/fonts.tsv`);
        expect(xetexAssetKey('../secret', '2026-11-28')).toBeNull();
    });

    it('are asked for by build, which every address names', () => {
        expect(requestedXetexBuild(new URL(xetexUrl('xetex.wasm'), 'https://x.test').searchParams)).toBe(XETEX_BUILD);
        expect(requestedXetexBuild(new URLSearchParams())).toBeNull();
        expect(requestedXetexBuild(new URLSearchParams({ build: '../x' }))).toBeNull();
    });

    it('name a build that packages/xetex-wasm makes for a TeX Live year: the one it makes now, or one before it while the next is released', async () => {
        const { default: upstream } = await import('../../../packages/xetex-wasm/upstream.json', { with: { type: 'json' } });
        const [version, build] = XETEX_BUILD.split('-yb.');
        const year = Object.values(upstream.years).find(entry => entry.version === version);
        expect(year).toBeDefined();
        expect(Number(build)).toBeGreaterThanOrEqual(1);
        expect(Number(build)).toBeLessThanOrEqual(year?.build ?? 0);
    });
});

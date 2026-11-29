import { describe, expect, it } from 'vitest';
import { FONT_NAMES_FILE, LUA_FORMAT_FILE, LUATEX_BUILD, luatexAssetKey, luatexUrl, requestedLuatexBuild } from '#lib/luatex-assets.ts';

describe("our LuaTeX's assets", () => {
    it('are the module of one build, and the format and font names of that build and one snapshot', () => {
        expect(luatexAssetKey('luahbtex.wasm', '2026-11-28')).toBe(`luatex/${LUATEX_BUILD}/luahbtex.wasm`);
        expect(luatexAssetKey(LUA_FORMAT_FILE, '2026-11-28')).toBe(`luatex/${LUATEX_BUILD}/2026-11-28/lualatex.fmt`);
        expect(luatexAssetKey(FONT_NAMES_FILE, '2026-11-28')).toBe(`luatex/${LUATEX_BUILD}/2026-11-28/luaotfload-names.luc.gz`);
        expect(luatexAssetKey('../secret', '2026-11-28')).toBeNull();
    });

    it('are asked for by build, which every address names', () => {
        expect(requestedLuatexBuild(new URL(luatexUrl('luahbtex.wasm'), 'https://x.test').searchParams)).toBe(LUATEX_BUILD);
        expect(requestedLuatexBuild(new URLSearchParams())).toBeNull();
        expect(requestedLuatexBuild(new URLSearchParams({ build: '../x' }))).toBeNull();
    });

    it('name a build that packages/luatex-wasm makes for a TeX Live year: the one it makes now, or one before it while the next is released', async () => {
        const { default: upstream } = await import('../../../packages/luatex-wasm/upstream.json', { with: { type: 'json' } });
        const [version, build] = LUATEX_BUILD.split('-yb.');
        const year = Object.values(upstream.years).find(entry => entry.version === version);
        expect(year).toBeDefined();
        expect(Number(build)).toBeGreaterThanOrEqual(1);
        expect(Number(build)).toBeLessThanOrEqual(year?.build ?? 0);
    });
});

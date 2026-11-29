import { ASSETS } from './asset-path.ts';
/** Our LuaTeX (packages/luatex-wasm), which keeps a LuaLaTeX document built while it is typed, and what it runs with.
 *
 *  The module is served from the bucket under its build's name. What the build makes from a TeX Live snapshot is
 *  served under both names (.github/workflows/assets.yml): the LuaLaTeX format, which is only good for the engine that
 *  made it, and luaotfload's database of the snapshot's fonts, without which a first pass reads every font of the
 *  installation (some 3,300 downloads) to make it. */

/** The build of the engine the origin serves: a release archive `luatex-wasm-<this>`. A new build is first made the
 *  `@yukibana/luatex-wasm` dependency and uploaded beside this one (assets.yml), and then named here. */
export const LUATEX_BUILD = '1.24.0-yb.1';

/** The module, at `/engine/luatex/<file>`. */
export const LUATEX_MODULES: readonly string[] = ['luahbtex.wasm'];
/** The LuaLaTeX format, at `/engine/luatex/<this>`. */
export const LUA_FORMAT_FILE = 'lualatex.fmt';
/** luaotfload's database of font names, at `/engine/luatex/<this>`: the file luaotfload keeps in its cache. */
export const FONT_NAMES_FILE = 'luaotfload-names.luc.gz';
/** Where luaotfload keeps that file in its cache. */
export const FONT_NAMES_PATH = `luatex-cache/generic/names/${FONT_NAMES_FILE}`;
/** Where an installation has LuaLaTeX's format, from TeX Live's root. */
export const LUA_FORMAT_PATH = 'texmf-var/web2c/luahbtex/lualatex.fmt';
/** luaotfload's configuration for an installation whose fonts are fetched: its database is the whole snapshot's, so a
 *  name that is not in it is in no font, and luaotfload is not to read every font again to look (which it does on its
 *  own when a name is missing, and which here would fetch them all). */
export const LUAOTFLOAD_CONF = '[db]\n  update-live = false\n';
/** Where luaotfload reads that configuration, in the cache (`XDG_CONFIG_HOME` is the cache's `config`). */
export const LUAOTFLOAD_CONF_PATH = 'config/luaotfload/luaotfload.conf';

const LUATEX_PATH = `${ASSETS}/engine/luatex/`;
/** The address of the engine's file `file`, which names the build (as `pdftexUrl`). */
export function luatexUrl(file: string): string {
    return `${LUATEX_PATH}${file}?build=${LUATEX_BUILD}`;
}
/** The build that the request with the query `search` asks for; null when it names none that could exist. */
export function requestedLuatexBuild(search: URLSearchParams): string | null {
    const named = search.get('build');
    return named !== null && /^\d+\.\d+\.\d+-yb\.\d+$/.test(named) ? named : null;
}

/** The bucket key of `/engine/luatex/<file>` of the engine build `build` with the TeX Live snapshot `snapshot`, or null
 *  for a file that is not one of the engine's. */
export function luatexAssetKey(file: string, snapshot: string, build: string = LUATEX_BUILD): string | null {
    if (LUATEX_MODULES.includes(file)) return `luatex/${build}/${file}`;
    return file === LUA_FORMAT_FILE || file === FONT_NAMES_FILE ? `luatex/${build}/${snapshot}/${file}` : null;
}

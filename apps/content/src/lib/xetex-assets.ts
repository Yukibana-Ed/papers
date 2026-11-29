import { ASSETS } from './asset-path.ts';
/** Our XeTeX (packages/xetex-wasm), which keeps a XeLaTeX document built while it is typed, and what it runs with.
 *
 *  The modules (XeTeX, and xdvipdfmx, which makes the PDF of XeTeX's XDV) are served from the bucket under their
 *  build's name. What the build makes from a TeX Live snapshot is served under both names (.github/workflows/assets.yml):
 *  the XeLaTeX format, which is only good for the engine that made it, and the index of the snapshot's fonts that
 *  XeTeX finds fonts by name in, with what XeTeX reads of each font, so that a lookup opens only the font it loads. */

/** The build of the engine the origin serves: a release archive `xetex-wasm-<this>`. A new build is first made the
 *  `@yukibana/xetex-wasm` dependency and uploaded beside this one (assets.yml), and then named here. */
export const XETEX_BUILD = '0.999998-yb.1';

/** The modules, at `/engine/xetex/<file>`. */
export const XETEX_MODULES: readonly string[] = ['xetex.wasm', 'xdvipdfmx.wasm'];
/** The XeLaTeX format, at `/engine/xetex/<this>`. */
export const XE_FORMAT_FILE = 'xelatex.fmt';
/** The index of fonts, at `/engine/xetex/<this>`. */
export const FONT_INDEX_FILE = 'fonts.tsv';
/** Where an installation has XeLaTeX's format, from TeX Live's root. */
export const XE_FORMAT_PATH = 'texmf-var/web2c/xetex/xelatex.fmt';
/** Where the engine is given the index of fonts, from TeX Live's root: a place no file of TeX Live has. */
export const FONT_INDEX_PATH = 'texmf-var/fonts/xetex/fonts.tsv';

const XETEX_PATH = `${ASSETS}/engine/xetex/`;
/** The address of the engine's file `file`, which names the build (as `pdftexUrl`). */
export function xetexUrl(file: string): string {
    return `${XETEX_PATH}${file}?build=${XETEX_BUILD}`;
}
/** The build that the request with the query `search` asks for; null when it names none that could exist. */
export function requestedXetexBuild(search: URLSearchParams): string | null {
    const named = search.get('build');
    return named !== null && /^\d+\.\d+-yb\.\d+$/.test(named) ? named : null;
}

/** The bucket key of `/engine/xetex/<file>` of the engine build `build` with the TeX Live snapshot `snapshot`, or null
 *  for a file that is not one of the engine's. */
export function xetexAssetKey(file: string, snapshot: string, build: string = XETEX_BUILD): string | null {
    if (XETEX_MODULES.includes(file)) return `xetex/${build}/${file}`;
    return file === XE_FORMAT_FILE || file === FONT_INDEX_FILE ? `xetex/${build}/${snapshot}/${file}` : null;
}

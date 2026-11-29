import { ASSETS } from './asset-path.ts';
/** Our pdfTeX (packages/pdftex-wasm), which keeps a LaTeX document built while it is typed, and what it runs with.
 *
 *  The modules are served from the bucket under their build's name. The LaTeX format is dumped by that build from a
 *  TeX Live snapshot (.github/workflows/assets.yml), so it is served under both names: a format is only good for the
 *  engine that made it and the files it was made from. */

/** The build of the engine the origin serves: a release archive `pdftex-wasm-<this>`. A new build is first made the
 *  `@yukibana/pdftex-wasm` dependency and uploaded beside this one (assets.yml), and then named here. */
export const PDFTEX_BUILD = '1.40.29-yb.2';

/** The modules, at `/engine/pdftex/<file>`. */
export const PDFTEX_MODULES: readonly string[] = ['pdftex.wasm', 'bibtex8.wasm'];
/** The LaTeX format, at `/engine/pdftex/<this>`. */
export const FORMAT_FILE = 'pdflatex.fmt';
/** Where the engine's assets are served. */
const PDFTEX_PATH = `${ASSETS}/engine/pdftex/`;
/** The address of the engine's file `file`: it names the build, so that each page gets the build it was made for, and
 *  a browser, which keeps what it fetched for good, never has one build's file under another's address. */
export function pdftexUrl(file: string): string {
    return `${PDFTEX_PATH}${file}?build=${PDFTEX_BUILD}`;
}
/** The build that the request for an engine file with the query `search` asks for; null when it names none that could
 *  exist. Pages made before addresses named the build ran 1.40.29-yb.1. */
export function requestedBuild(search: URLSearchParams): string | null {
    const named = search.get('build');
    if (named === null) return '1.40.29-yb.1';
    return /^\d+\.\d+\.\d+-yb\.\d+$/.test(named) ? named : null;
}
/** Where TeX Live's files are served by their path from its root. */
export const TL_FILE_PATH = `${ASSETS}/tl-file/`;
/** When an engine is told the files served there were last written, in seconds since 1970: the store keeps no times,
 *  so all have one, which never changes (2026-03-01, the date of TeX Live 2026's sources). luaotfload keeps with each
 *  font it read the font's time, and reads the font again when the time is another. */
export const TL_FILE_TIME = 1_772_323_200;

/** Where an installation has pdfLaTeX's format, from TeX Live's root. */
export const FORMAT_PATH = 'texmf-var/web2c/pdftex/pdflatex.fmt';

/** The bucket key of `/engine/pdftex/<file>` of the engine build `build` with the TeX Live snapshot `snapshot`, or null
 *  for a file that is not one of the engine's. */
export function pdftexAssetKey(file: string, snapshot: string, build: string = PDFTEX_BUILD): string | null {
    if (PDFTEX_MODULES.includes(file)) return `pdftex/${build}/${file}`;
    return file === FORMAT_FILE ? `pdftex/${build}/${snapshot}/${file}` : null;
}

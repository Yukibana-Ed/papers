import { ASSETS } from './asset-path.ts';
/** The LaTeX language server (packages/latex-lsp): its WebAssembly module and the package data it starts with, served
 *  from the bucket under the build that the content origin was built with. The build is named by the crate's sources
 *  (`latexLspBuild` in scripts/latex-lsp-build.ts), so a page always gets the server it was made with, and the deploy
 *  uploads a new build before the Worker that names it (.github/workflows/deploy.yml). */

/** The server's files, at `/engine/latex-lsp/<file>`. */
export const LATEX_LSP_FILES: readonly string[] = ['lsp.wasm', 'package-data.json'];

/** The address of the server's file `file` of the build this origin was made with (16 hex digits, read only here so
 *  that Node can load this module without Vite's `define`). */
export function latexLspUrl(file: string): string {
    return `${ASSETS}/engine/latex-lsp/${file}?build=${__LATEX_LSP_BUILD__}`;
}

/** The bucket key of `/engine/latex-lsp/<file>` asked for with the query `search`: the build it names, whichever that
 *  is (a page made before a deploy asks for its own); null for a file that is not the server's or a build that could not
 *  exist. */
export function latexLspAssetKey(file: string, search: URLSearchParams): string | null {
    const build = search.get('build') ?? '';
    return LATEX_LSP_FILES.includes(file) && /^[0-9a-f]{16}$/.test(build) ? `latex-lsp/${build}/${file}` : null;
}

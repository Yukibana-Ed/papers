import { engineType } from '#lib/engine-files.ts';
import { latexLspAssetKey } from '#lib/latex-lsp-assets.ts';
import { notFound, objectResponse } from '#lib/r2.ts';
import { luatexAssetKey, requestedLuatexBuild } from '#lib/luatex-assets.ts';
import { pdftexAssetKey, requestedBuild } from '#lib/pdftex-assets.ts';
import { typstAssetKey } from '#lib/typst-assets.ts';
import { requestedXetexBuild, xetexAssetKey } from '#lib/xetex-assets.ts';
import { workerPlatform } from '#lib/platform.ts';

/** `/engine/typst/<file>`, `/engine/tinymist/<file>`, `/engine/typst-fonts/<file>`: the Typst compiler, language
 *  server and default fonts, from their pinned folders in the bucket; `/engine/pdftex/<file>`: our pdfTeX's modules and
 *  the LaTeX format it dumped from the snapshot `PDFTEX_SNAPSHOT`, of the build the address names (`?build=`);
 *  `/engine/luatex/<file>`: our LuaTeX's module, and the LuaLaTeX format and font names it made from that snapshot, by
 *  build as well; `/engine/xetex/<file>`: our XeTeX's modules, and the XeLaTeX format and index of fonts it made from
 *  that snapshot, by build; `/engine/latex-lsp/<file>`: the LaTeX language server and its package data, of the build
 *  the address names. Only the files `TYPST_ASSETS`, `pdftexAssetKey`, `luatexAssetKey`, `xetexAssetKey` and
 *  `latexLspAssetKey` name exist. */
export async function GET({ params, url }: { params: { kind: string; file: string }; url: URL }): Promise<Response> {
    const platform: App.Platform | undefined = workerPlatform();
    if (platform === undefined) return notFound();
    const key = engineKey(params.kind, params.file, url.searchParams, platform.env.PDFTEX_SNAPSHOT);
    if (key === null) return notFound();
    const object = await platform.env.ASSETS_R2.get(key);
    return object === null ? notFound() : objectResponse(object, engineType(params.file));
}

/** The bucket key of the engine file `file` of `kind`, asked for with the query `search`; null when there is none. */
function engineKey(kind: string, file: string, search: URLSearchParams, snapshot: string): string | null {
    if (kind === 'pdftex') {
        const build = requestedBuild(search);
        return build === null ? null : pdftexAssetKey(file, snapshot, build);
    }
    if (kind === 'luatex') {
        const build = requestedLuatexBuild(search);
        return build === null ? null : luatexAssetKey(file, snapshot, build);
    }
    if (kind === 'latex-lsp') return latexLspAssetKey(file, search);
    if (kind === 'xetex') {
        const build = requestedXetexBuild(search);
        return build === null ? null : xetexAssetKey(file, snapshot, build);
    }
    return typstAssetKey(kind, file);
}

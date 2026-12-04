import { folderEntries, joinPath, type PathOffer } from '#lib/latex/paths.ts';

/** File path completion in Typst strings that name project files, as Typst resolves them: relative to the file's
 *  folder, or to the project's top for a path starting with `/`. One folder level at a time, like LaTeX's. */

/** The files each function reads, by extension; `#include` and `#import` read Typst files. */
const READS: Readonly<Record<string, (name: string) => boolean>> = {
    include: n => n.endsWith('.typ'),
    import: n => n.endsWith('.typ'),
    image: n => /\.(png|jpe?g|gif|svg|webp|pdf)$/i.test(n),
    bibliography: n => /\.(bib|ya?ml)$/i.test(n),
    read: () => true,
    json: n => n.endsWith('.json'),
    csv: n => /\.(csv|tsv)$/i.test(n),
    yaml: n => /\.ya?ml$/i.test(n),
    toml: n => n.endsWith('.toml'),
    xml: n => /\.(xml|svg)$/i.test(n),
    cbor: n => n.endsWith('.cbor'),
    plugin: n => n.endsWith('.wasm'),
};

/** The path string the cursor is in, from `before` (the line up to the cursor): the function or keyword that reads it
 *  and the path typed so far. Null elsewhere, and for a package (`"@preview/…"`). A bibliography's array of paths
 *  counts: `bibliography(("a.bib", "b`. */
export function typstPathAt(before: string): { reader: string; typed: string } | null {
    const m =
        /(?:^|[^\w.-])(include|import)\s+"([^"]*)$/.exec(before) ??
        /(?:^|[^\w.-])(image|bibliography|read|json|csv|yaml|toml|xml|cbor|plugin)\(\s*(?:\(\s*(?:"[^"]*"\s*,\s*)*)?"([^"]*)$/.exec(before);
    if (m === null || (m[2] ?? '').startsWith('@')) return null;
    return { reader: m[1] ?? '', typed: m[2] ?? '' };
}

/** What to offer in a Typst path string of `file`: the folders and files of the folder typed so far that the reader
 *  reads (`file` left out), names written in full. Nothing for a path that leaves the project. The offers replace what
 *  follows the typed path's last slash. `paths` is every path of the project. */
export function typstPathOffers(at: { readonly reader: string; readonly typed: string }, file: string, paths: readonly string[]): PathOffer[] {
    const accepts = READS[at.reader];
    if (accepts === undefined) return [];
    const typedDir = at.typed.slice(0, at.typed.lastIndexOf('/') + 1);
    const here = file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : '';
    const dir = typedDir.startsWith('/') ? joinPath('', typedDir.slice(1)) : joinPath(here, typedDir);
    return folderEntries([dir], { file: accepts, ok: n => !/["\\]/.test(n), leave: new Set([file]) }, paths);
}

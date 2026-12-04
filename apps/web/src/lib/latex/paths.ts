import { stripComments } from '#lib/model/tex.ts';

/** File path completion in LaTeX arguments, as TeX resolves those paths: a document's paths are relative to its root's
 *  folder (where the engine runs), and a file reached through `\import`, `\subimport` or `\subfile` also finds paths
 *  relative to the folder it was imported from. One folder level at a time: the files of the folder typed so far that
 *  the command reads, and the folders that hold such files. */

/** What a path argument names, as the files it accepts and how they are written there. */
interface Accepts {
    /** Whether a file of this name fits the argument. */
    readonly file: (name: string) => boolean;
    /** The extension left out when writing the file's name (TeX adds it back), if any. */
    readonly implied?: RegExp;
}

/** `\input`'s files: TeX sources, written without `.tex`, and other files TeX code is commonly kept in. */
const INPUT: Accepts = { file: n => /\.(tex|tikz|pgf|pdf_tex|eps_tex|txt)$/i.test(n), implied: /\.tex$/ };
/** `\include`'s: `.tex` files only, always without the extension (`\include` adds it, and refuses a name with one). */
const INCLUDE: Accepts = { file: n => n.endsWith('.tex'), implied: /\.tex$/ };
/** `graphicx`'s: the formats pdfTeX, LuaTeX and XeTeX place (EPS through epstopdf), named with their extension, which
 *  is never ambiguous (a `plot.pdf` beside a `plot.png` stays the one named). */
const GRAPHICS: Accepts = { file: n => /\.(pdf|png|jpe?g|eps|mps|jbig2|jb2)$/i.test(n) };
const BIB: Accepts = { file: n => n.endsWith('.bib'), implied: /\.bib$/ };
const BIB_RESOURCE: Accepts = { file: n => n.endsWith('.bib') };
const BST: Accepts = { file: n => n.endsWith('.bst'), implied: /\.bst$/ };
const STY: Accepts = { file: n => n.endsWith('.sty'), implied: /\.sty$/ };
const CLS: Accepts = { file: n => n.endsWith('.cls'), implied: /\.cls$/ };
const SVG: Accepts = { file: n => n.endsWith('.svg'), implied: /\.svg$/ };
const PDF: Accepts = { file: n => /\.pdf$/i.test(n) };
const ANY: Accepts = { file: () => true };
/** Only folders: the first argument of `\import`, the folders of `\graphicspath`. */
const FOLDER: Accepts = { file: () => false };

/** Where an argument's path is looked for: from the document's folders, or after the folder an earlier argument names
 *  (`\import{folder/}{file}`), from the document's or from the importing file's. */
type Base = 'document' | 'graphics' | 'import' | 'subimport';

interface PathArgument {
    readonly accepts: Accepts;
    readonly base: Base;
    /** Whether the argument is a comma-separated list (`\bibliography{a,b}`). */
    readonly list?: boolean;
}

/** Each command's path arguments, by position among its brace arguments. */
const COMMANDS: Readonly<Record<string, readonly (PathArgument | null)[]>> = {
    input: [{ accepts: INPUT, base: 'document' }],
    include: [{ accepts: INCLUDE, base: 'document' }],
    includeonly: [{ accepts: INCLUDE, base: 'document', list: true }],
    subfile: [{ accepts: INCLUDE, base: 'subimport' }],
    includegraphics: [{ accepts: GRAPHICS, base: 'graphics' }],
    includesvg: [{ accepts: SVG, base: 'graphics' }],
    includepdf: [{ accepts: PDF, base: 'document' }],
    bibliography: [{ accepts: BIB, base: 'document', list: true }],
    addbibresource: [{ accepts: BIB_RESOURCE, base: 'document' }],
    addglobalbib: [{ accepts: BIB_RESOURCE, base: 'document' }],
    addsectionbib: [{ accepts: BIB_RESOURCE, base: 'document' }],
    bibliographystyle: [{ accepts: BST, base: 'document' }],
    usepackage: [{ accepts: STY, base: 'document', list: true }],
    RequirePackage: [{ accepts: STY, base: 'document', list: true }],
    documentclass: [{ accepts: CLS, base: 'document' }],
    lstinputlisting: [{ accepts: ANY, base: 'document' }],
    verbatiminput: [{ accepts: ANY, base: 'document' }],
    VerbatimInput: [{ accepts: ANY, base: 'document' }],
    BVerbatimInput: [{ accepts: ANY, base: 'document' }],
    LVerbatimInput: [{ accepts: ANY, base: 'document' }],
    inputminted: [null, { accepts: ANY, base: 'document' }],
    import: [
        { accepts: FOLDER, base: 'document' },
        { accepts: INPUT, base: 'import' },
    ],
    inputfrom: [
        { accepts: FOLDER, base: 'document' },
        { accepts: INPUT, base: 'import' },
    ],
    includefrom: [
        { accepts: FOLDER, base: 'document' },
        { accepts: INCLUDE, base: 'import' },
    ],
    subimport: [
        { accepts: FOLDER, base: 'subimport' },
        { accepts: INPUT, base: 'subimport' },
    ],
    subinputfrom: [
        { accepts: FOLDER, base: 'subimport' },
        { accepts: INPUT, base: 'subimport' },
    ],
    subincludefrom: [
        { accepts: FOLDER, base: 'subimport' },
        { accepts: INCLUDE, base: 'subimport' },
    ],
};

/** The commands whose arguments name files, for callers that offer other things in the same argument. */
export function namesFiles(command: string): boolean {
    return Object.hasOwn(COMMANDS, command);
}

/** A file or folder to offer. `insert` is plain text (no snippet syntax). */
export interface PathOffer {
    readonly label: string;
    readonly insert: string;
    readonly kind: 'file' | 'folder';
}

/** Where the document a file belongs to runs, and where that file was imported from. Folders are project paths with a
 *  trailing slash, `''` for the project's top. */
export interface DocumentPlace {
    /** The root file, which no argument names (it is what reads them); null for a project without one. */
    readonly document: string | null;
    /** The root's folder: where the engine runs, and what plain paths are relative to. */
    readonly root: string;
    /** The folder `\import`, `\subimport` or `\subfile` read the file from, when it was reached that way. */
    readonly imported: string | null;
    /** The folders `\graphicspath` names in the document, resolved. */
    readonly graphics: readonly string[];
}

/** `path`'s folder, with a trailing slash; `''` at the top. */
function folderOf(path: string): string {
    return path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
}

/** `rel` from `folder`, normalized (`.` and `..` resolved), as a project path; a trailing slash is kept. Null when it
 *  leaves the project or is absolute (TeX would read outside the repository). */
export function joinPath(folder: string, rel: string): string | null {
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.startsWith('~')) return null;
    const parts: string[] = [];
    for (const p of `${folder}${rel}`.split('/').slice(0, -1)) {
        if (p === '..') {
            if (parts.length === 0) return null;
            parts.pop();
        } else if (p !== '.' && p !== '') parts.push(p);
    }
    const last = `${folder}${rel}`.split('/').at(-1) ?? '';
    const dir = parts.length > 0 ? `${parts.join('/')}/` : '';
    if (last === '..' || last === '.') return null;
    return dir + last;
}

/** The brace arguments of every `\command{…}` in `source` (comments left out), in order. */
function* commandsIn(source: string): Iterable<{ command: string; args: string[] }> {
    for (const m of stripComments(source).matchAll(/\\([A-Za-z]+)\*?((?:\s*\[[^\]]*\])*(?:\s*\{[^{}]*\})+)/g)) {
        const args = [...(m[2] ?? '').matchAll(/\{([^{}]*)\}/g)].map(a => (a[1] ?? '').trim());
        yield { command: m[1] ?? '', args };
    }
}

/** The project file that `name` names from the folders in `from`, trying `name` and `name` + `ext`, or null. */
function find(paths: ReadonlySet<string>, from: readonly string[], name: string, ext: string): string | null {
    for (const folder of from) {
        const p = joinPath(folder, name);
        if (p === null) continue;
        if (paths.has(p)) return p;
        if (paths.has(p + ext)) return p + ext;
    }
    return null;
}

/** Where `file` is read, given the project's TeX `texts` and all its `paths`: the first root (a `.tex` file with
 *  `\documentclass`) that reaches it through `\input`, `\include`, `\subfile`, `\import` and their kin, and the folder
 *  an import read it from. A root is its own document; a file no root reaches is taken to belong to the first root, or
 *  to be compiled by itself when the project has none. */
export function placeOf(file: string, texts: ReadonlyMap<string, string>, paths: readonly string[]): DocumentPlace {
    const all = new Set([...paths, ...texts.keys()]);
    const roots = [...texts].filter(([f, t]) => f.endsWith('.tex') && /^\s*\\documentclass\b/m.test(stripComments(t))).map(([f]) => f);
    const graphicsOf = (root: string, reached: Iterable<string>): string[] => {
        const out: string[] = [];
        for (const f of reached)
            for (const m of stripComments(texts.get(f) ?? '').matchAll(/\\graphicspath\s*\{((?:\s*\{[^{}]*\})*)\s*\}/g))
                for (const g of (m[1] ?? '').matchAll(/\{([^{}]*)\}/g)) {
                    const folder = joinPath(folderOf(root), (g[1] ?? '').trim().replace(/\/?$/, '/'));
                    if (folder !== null && !out.includes(folder)) out.push(folder);
                }
        return out;
    };
    const walk = (root: string): Map<string, string | null> => {
        const top = folderOf(root);
        const reached = new Map<string, string | null>([[root, null]]);
        const queue = [root];
        for (let f = queue.shift(); f !== undefined; f = queue.shift()) {
            const imported = reached.get(f) ?? null;
            const from = imported === null ? [top] : [imported, top];
            for (const { command, args } of commandsIn(texts.get(f) ?? '')) {
                const found: [string | null, string | null][] = [];
                if (command === 'input' || command === 'include') found.push([find(all, from, args[0] ?? '', '.tex'), imported]);
                else if (
                    command === 'import' ||
                    command === 'inputfrom' ||
                    command === 'includefrom' ||
                    command === 'subimport' ||
                    command === 'subinputfrom' ||
                    command === 'subincludefrom' ||
                    command === 'subfile'
                ) {
                    const [dirArg, nameArg] =
                        command === 'subfile' ? [folderOf(args[0] ?? ''), (args[0] ?? '').slice(folderOf(args[0] ?? '').length)] : [args[0] ?? '', args[1] ?? ''];
                    const base = command.startsWith('sub') ? (imported ?? top) : top;
                    const dir = joinPath(base, dirArg === '' || dirArg.endsWith('/') ? dirArg : `${dirArg}/`);
                    if (dir !== null) found.push([find(all, [dir], nameArg, '.tex'), dir]);
                }
                for (const [target, from2] of found)
                    if (target !== null && target.endsWith('.tex') && !reached.has(target)) {
                        reached.set(target, from2);
                        queue.push(target);
                    }
            }
        }
        return reached;
    };
    for (const root of roots) {
        const reached = walk(root);
        if (reached.has(file)) return { document: root, root: folderOf(root), imported: reached.get(file) ?? null, graphics: graphicsOf(root, reached.keys()) };
    }
    const root = roots[0];
    if (root === undefined) return { document: null, root: folderOf(file), imported: null, graphics: graphicsOf(file, [file]) };
    return { document: root, root: folderOf(root), imported: null, graphics: graphicsOf(root, walk(root).keys()) };
}

/** The path argument the cursor is in, from `before` (the line up to the cursor): the command, which of its path
 *  arguments, the earlier arguments, and the path typed so far (in a list, the item after the last comma). Null when
 *  the cursor is not in a path argument. `\graphicspath{{a/}{b` is in a folder argument. */
export function pathArgumentAt(before: string): { command: string; argument: PathArgument; earlier: readonly string[]; typed: string } | null {
    const gp = /\\graphicspath\s*\{(?:\s*\{[^{}]*\})*\s*\{([^{}]*)$/.exec(before);
    if (gp !== null) return { command: 'graphicspath', argument: { accepts: FOLDER, base: 'document' }, earlier: [], typed: gp[1] ?? '' };
    const m = /\\([A-Za-z]+)\*?((?:\s*\[[^\]]*\])*)((?:\s*\{[^{}]*\})*)\s*\{([^{}]*)$/.exec(before);
    if (m === null) return null;
    const command = m[1] ?? '';
    const earlier = [...(m[3] ?? '').matchAll(/\{([^{}]*)\}/g)].map(a => (a[1] ?? '').trim());
    const argument = COMMANDS[command]?.[earlier.length];
    if (argument === undefined || argument === null) return null;
    const inside = m[4] ?? '';
    const typed = argument.list ? inside.slice(inside.lastIndexOf(',') + 1).replace(/^\s+/, '') : inside;
    return { command, argument, earlier, typed };
}

/** A name TeX can read in an argument: no braces, `%`, `#` or backslash; no comma in a list. */
function writable(name: string, list: boolean): boolean {
    return !/[{}%#\\]/.test(name) && !(list && name.includes(','));
}

/** The entries of each folder of `folders` (project paths with a trailing slash; null ones skipped) among `paths`: the
 *  files `file` accepts, written as `shown` writes them, after the folders that hold such files (with `folderOnly`, every
 *  folder and no file). Hidden entries (a leading dot), names `ok` refuses and the paths in `leave` are left out; a name
 *  is offered once, from the first folder that has it. Each group by name. */
export function folderEntries(
    folders: readonly (string | null)[],
    o: {
        readonly file: (name: string) => boolean;
        readonly shown?: (name: string) => string;
        readonly folderOnly?: boolean;
        readonly ok?: (name: string) => boolean;
        readonly leave?: ReadonlySet<string>;
    },
    paths: readonly string[],
): PathOffer[] {
    const files: PathOffer[] = [];
    const dirs: PathOffer[] = [];
    const seen = new Set<string>();
    const ok = o.ok ?? ((): boolean => true);
    for (const dir of folders) {
        if (dir === null) continue;
        for (const p of paths) {
            if (!p.startsWith(dir) || o.leave?.has(p)) continue;
            const rest = p.slice(dir.length);
            const slash = rest.indexOf('/');
            const name = slash < 0 ? rest : rest.slice(0, slash);
            if (name.startsWith('.') || name === '') continue;
            if (slash < 0) {
                if (o.folderOnly || !o.file(rest)) continue;
                const shown = o.shown?.(rest) ?? rest;
                if (!ok(shown) || seen.has(`f${shown}`)) continue;
                seen.add(`f${shown}`);
                files.push({ label: shown, insert: shown, kind: 'file' });
            } else {
                if (seen.has(`d${name}`) || !ok(name)) continue;
                if (!o.folderOnly && !o.file(rest.slice(rest.lastIndexOf('/') + 1))) continue;
                seen.add(`d${name}`);
                dirs.push({ label: `${name}/`, insert: `${name}/`, kind: 'folder' });
            }
        }
    }
    const byName = (a: PathOffer, b: PathOffer): number => a.label.localeCompare(b.label);
    return [...dirs.toSorted(byName), ...files.toSorted(byName)];
}

/** What to offer for a path argument: `typed` is the path typed so far, and the offers replace what follows its last
 *  slash. The folders and files of the folder typed so far (`folderEntries`) that the argument accepts, written as the
 *  command expects them, the current `file` and the document's root left out, searched from each folder the argument is
 *  relative to; nothing for a path that leaves the project. `paths` is every path of the project. */
export function pathOffers(
    at: { readonly argument: PathArgument; readonly earlier: readonly string[]; readonly typed: string },
    place: DocumentPlace,
    file: string,
    paths: readonly string[],
): PathOffer[] {
    const { accepts, base, list = false } = at.argument;
    const typedDir = at.typed.slice(0, at.typed.lastIndexOf('/') + 1);
    const plain = place.imported === null ? [place.root] : [place.imported, place.root];
    const withSlash = (d: string): string => (d === '' || d.endsWith('/') ? d : `${d}/`);
    const bases: (string | null)[] =
        base === 'document'
            ? plain
            : base === 'graphics'
              ? [...plain, ...place.graphics]
              : base === 'import'
                ? [joinPath(place.root, withSlash(at.earlier[0] ?? ''))]
                : base === 'subimport' && at.earlier.length > 0
                  ? [joinPath(place.imported ?? place.root, withSlash(at.earlier[0] ?? ''))]
                  : [place.imported ?? place.root];
    const implied = accepts.implied;
    return folderEntries(
        bases.map(b => (b === null ? null : joinPath(b, typedDir))),
        {
            file: accepts.file,
            ...(implied === undefined ? {} : { shown: (n: string) => n.replace(implied, '') }),
            folderOnly: accepts === FOLDER,
            ok: n => writable(n, list),
            leave: new Set([file, ...(place.document === null ? [] : [place.document])]),
        },
        paths,
    );
}

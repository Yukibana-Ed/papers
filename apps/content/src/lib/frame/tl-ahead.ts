/** Which TeX Live files to fetch ahead of a build.
 *
 *  Our pdfTeX asks for each file of TeX Live when it reaches it and waits for the answer, so a first build in a new
 *  browser is one round trip after another: 135 of them for the demo paper, most of its 44 seconds. The files a class
 *  or a package makes the engine read are known from builds recorded on the snapshot (`tl-follows.json`, made by
 *  scripts/tl-follows.ts), so those of the classes and packages a project names are fetched together before the engine
 *  starts. The record only says what to fetch early: a file it does not list is fetched when the engine asks, and one
 *  it lists that no run reads is a request for nothing, so it never changes what a build makes. */

/** What was recorded: `paths` from TeX Live's root, and for the file name of a class, package or bibliography style,
 *  the indexes in `paths` of the files a document that names it read. */
export interface Follows {
    readonly paths: readonly string[];
    readonly follows: Readonly<Record<string, readonly number[]>>;
}

const NAMING: readonly (readonly [RegExp, string])[] = [
    [/\\(?:documentclass|LoadClass(?:WithOptions)?)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g, '.cls'],
    [/\\(?:usepackage|RequirePackage(?:WithOptions)?)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g, '.sty'],
    [/\\bibliographystyle\s*\{([^}]*)\}/g, '.bst'],
];

/** `source` without its comments: a comment runs from a % that is not escaped to the end of its line. */
function uncommented(source: string): string {
    return source.replaceAll(/(^|[^\\])%.*$/gm, '$1');
}

/** The file names of the classes, packages and bibliography styles that `sources` (the texts of a document's files)
 *  name outside comments, e.g. `article.cls`, `tikz.sty`, `plain.bst`. A name is taken as written: one that is made
 *  by a macro is not found. */
export function namedFiles(sources: Iterable<string>): Set<string> {
    const names = new Set<string>();
    for (const source of sources) {
        const text = uncommented(source);
        for (const [pattern, extension] of NAMING) {
            for (const m of text.matchAll(pattern)) {
                for (const name of (m[1] ?? '').split(',')) {
                    const trimmed = name.trim();
                    if (/^[\w.+-]+$/.test(trimmed)) names.add(trimmed + extension);
                }
            }
        }
    }
    return names;
}

const INCLUDING = /\\(?:input|include|subfile|documentclass|usepackage|RequirePackage|LoadClass)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g;

/** The texts of the document whose main file is `root`: of `root` and of the project's files it names to be read
 *  (`\input`, `\include`, `\subfile`, a class or package of the project's own), and of those they name. `texts` has
 *  the project's text files by path; a name is looked for from the folder of `root`, where the engine runs, as written
 *  and with `.tex`, `.sty` and `.cls` added. Another document of the same project is not part of it. */
export function documentTexts(root: string, texts: ReadonlyMap<string, string>): string[] {
    const folder = root.includes('/') ? root.slice(0, root.lastIndexOf('/') + 1) : '';
    const found = new Map<string, string>();
    const todo = [root];
    for (let path = todo.pop(); path !== undefined; path = todo.pop()) {
        const text = texts.get(path);
        if (text === undefined || found.has(path)) continue;
        found.set(path, text);
        for (const m of uncommented(text).matchAll(INCLUDING)) {
            for (const name of (m[1] ?? '').split(',')) {
                const at = folder + name.trim().replace(/^\.\//, '');
                todo.push(at, `${at}.tex`, `${at}.sty`, `${at}.cls`);
            }
        }
    }
    return [...found.values()];
}

/** The paths, from TeX Live's root, that `follows` has for the file names `names`, each once. */
export function pathsFor(names: Iterable<string>, follows: Follows): Set<string> {
    const paths = new Set<string>();
    for (const name of names) {
        if (!Object.hasOwn(follows.follows, name)) continue;
        for (const i of follows.follows[name] ?? []) {
            const path = follows.paths[i];
            if (path !== undefined) paths.add(path);
        }
    }
    return paths;
}

/** The paths, from TeX Live's root, to fetch ahead of a build of the document whose main file is `root`: what
 *  `follows` has for the classes, packages and styles the document names, apart from those the project has itself
 *  beside `root` (the engine reads its own before TeX Live's). `texts` has the project's text files by path. */
export function aheadFor(root: string, texts: ReadonlyMap<string, string>, follows: Follows): Set<string> {
    const folder = root.includes('/') ? root.slice(0, root.lastIndexOf('/') + 1) : '';
    const names = [...namedFiles(documentTexts(root, texts))].filter(name => !texts.has(folder + name));
    return pathsFor(names, follows);
}

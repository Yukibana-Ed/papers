/** Which files of a repository a project needs read, and whether a file's bytes are text: rules that hold for every
 *  repository alike, whatever its size or layout, and that know no file type beyond the two the project builds. */

/** Whether `path` is a document source: a LaTeX or a Typst file, the two languages the project builds. */
export function isSource(path: string): boolean {
    return /\.(tex|typ)$/i.test(path);
}

/** How far into a file `isText` looks for a NUL byte, as git does. */
const SNIFF = 8000;

/** Whether `bytes` are text: no NUL byte in the first 8,000 (git's test for a binary file), valid UTF-8 throughout,
 *  and not a PDF (which is binary by its format even when its bytes happen to be ASCII). An empty file is text. */
export function isText(bytes: Uint8Array): boolean {
    if (bytes.subarray(0, SNIFF).includes(0)) return false;
    if (new TextDecoder('latin1').decode(bytes.subarray(0, 5)) === '%PDF-') return false;
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return true;
    } catch {
        return false;
    }
}

/** `parts` as one path: `.` dropped, `..` taking the part before away; null when it climbs above the top. */
function normalize(parts: readonly string[]): string | null {
    const out: string[] = [];
    for (const p of parts) {
        if (p === '..') {
            if (out.length === 0) return null;
            out.pop();
        } else if (p !== '.' && p !== '') out.push(p);
    }
    return out.join('/');
}

/** The words of `source` that may name a file: each argument in braces (split at commas), each string in double
 *  quotes, and the word after a brace-less `\input`; not an environment's name (`\begin{figure}`). Comments are not
 *  dropped: a name in one is read too, which costs a file at most. */
export function names(source: string): string[] {
    const out = new Set<string>();
    const add = (w: string): void => {
        const t = w.trim();
        if (t !== '' && t.length <= 255 && !/[\\{}$%#\n]/.test(t)) out.add(t);
    };
    const text = source.replace(/\\(?:begin|end)\s*\{[^{}]*\}/g, '');
    for (const m of text.matchAll(/\{([^{}]*)\}/g)) for (const w of (m[1] ?? '').split(',')) add(w);
    for (const m of text.matchAll(/"([^"\n]*)"/g)) add(m[1] ?? '');
    for (const m of text.matchAll(/\\input\s+([^\s{}\\%]+)/g)) add(m[1] ?? '');
    return [...out];
}

/** An index of a repository's files for `referenced`: by path, and by path without its last extension. */
export class FileIndex {
    readonly #paths: ReadonlySet<string>;
    readonly #folders: ReadonlySet<string>;
    readonly #byStem = new Map<string, string[]>();

    /** `paths`: every file of the repository. */
    constructor(paths: Iterable<string>) {
        const all = new Set(paths);
        const folders = new Set<string>();
        for (const p of all) {
            const parts = p.split('/');
            for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
            const name = parts.at(-1) ?? '';
            const dot = name.lastIndexOf('.');
            if (dot <= 0) continue;
            const stem = p.slice(0, p.length - name.length + dot);
            const list = this.#byStem.get(stem);
            if (list) list.push(p);
            else this.#byStem.set(stem, [p]);
        }
        this.#paths = all;
        this.#folders = folders;
    }

    /** The files `path` names: itself, or the files that are `path` with an extension added. */
    files(path: string): readonly string[] {
        if (this.#paths.has(path)) return [path];
        return this.#byStem.get(path) ?? [];
    }

    isFolder(path: string): boolean {
        return this.#folders.has(path);
    }
}

/** The folders of `file`, `path` split at `/` without its last part. */
export function folderOf(file: string): string[] {
    return file.split('/').slice(0, -1);
}

/** The files of `index` that `source`, the text of the file at `file`, names: a word of it (`names`) taken as a path
 *  relative to each folder of `bases` (an absolute one, from the top), matched as it is or with any extension added
 *  (`\includegraphics{plot}` reads `plot.pdf`). Never `file` itself. */
export function referenced(file: string, source: string, index: FileIndex, bases: readonly (readonly string[])[] = [folderOf(file), []]): string[] {
    const out = new Set<string>();
    for (const w of names(source)) for (const f of lookUp(w, bases, index)) if (f !== file) out.add(f);
    return [...out];
}

/** The files of `index` that `name` names: taken as a path relative to each folder of `bases` (an absolute one, from
 *  the top), as it is or with any extension added. */
export function lookUp(name: string, bases: readonly (readonly string[])[], index: FileIndex): string[] {
    const parts = name.split('/');
    const out: string[] = [];
    for (const c of name.startsWith('/') ? [normalize(parts)] : bases.map(b => normalize([...b, ...parts]))) if (c !== null && c !== '') out.push(...index.files(c));
    return out;
}

/** The file a build's message says it could not find (TeX's "File `x' not found", Typst's "file not found (searched
 *  at /x)"), as the build named it; null for any other message. */
export function missingName(message: string): string | null {
    return /File `([^']+)' not found/.exec(message)?.[1] ?? /file not found \(searched at ([^)]+)\)/.exec(message)?.[1] ?? null;
}

/** The folders of `index` that `source`, the text of the file at `file`, names (as `\graphicspath` does), relative to
 *  its folder or the top. */
function namedFolders(file: string, source: string, index: FileIndex): string[] {
    const out: string[] = [];
    for (const w of names(source))
        for (const base of [folderOf(file), []]) {
            const folder = normalize([...base, ...w.split('/')]);
            if (folder !== null && folder !== '' && index.isFolder(folder)) out.push(folder);
        }
    return out;
}

/** The files a project needs read: every document source (`isSource`) of `paths` with its bibliography as last built
 *  (the `.bbl` of the same name), and every file a text among them names (`referenced`), followed through the texts it
 *  reaches. A name is looked up from the top, from the folder of every source (TeX reads from the main file's folder,
 *  whichever file names it), and from every folder a followed text names (`\graphicspath`). `text(path)` is the text
 *  to scan of a held file (for a source held as bytes, its bytes as Latin-1), null for other files held as bytes,
 *  undefined for a file not held yet; a file not held is in the result but not followed. Promises: the same answer for
 *  the same files, whatever the repository's size or folders. */
export function neededFiles(paths: readonly string[], text: (path: string) => string | null | undefined, index: FileIndex = new FileIndex(paths)): Set<string> {
    const sources = paths.filter(isSource);
    const folders = new Set(['', ...sources.map(p => folderOf(p).join('/'))]);
    for (;;) {
        const bases = [...folders].map(f => (f === '' ? [] : f.split('/')));
        const needed = new Set<string>();
        const queue: string[] = [];
        const visit = (p: string): void => {
            if (needed.has(p)) return;
            needed.add(p);
            queue.push(p);
        };
        for (const p of sources) {
            visit(p);
            for (const bbl of index.files(p.replace(/\.(tex|typ)$/i, '.bbl'))) if (bbl.endsWith('.bbl')) visit(bbl);
        }
        const before = folders.size;
        while (queue.length > 0) {
            const p = queue.pop() ?? '';
            const t = text(p);
            if (typeof t !== 'string') continue;
            for (const f of namedFolders(p, t, index)) folders.add(f);
            for (const r of referenced(p, t, index, bases)) visit(r);
        }
        if (folders.size === before) return needed;
    }
}

/** The text to scan for names (`neededFiles`) of `bytes`, the file at `path` held as bytes: a source's bytes as
 *  Latin-1 (older papers are written in it), null for any other file. */
export function scanText(path: string, bytes: Uint8Array): string | null {
    return isSource(path) ? new TextDecoder('latin1').decode(bytes) : null;
}

/** The largest text file held as text (a shared text in the room); a larger one is held as bytes. */
export const MAX_TEXT = 2 * 1024 * 1024;

/** The largest file read because a document seems to name it (up front, or as it is typed): a larger one is read when
 *  it is opened, or a build looks for it. */
export const MAX_GUESS = 16 * 1024 * 1024;

/** `bytes` as the session holds a file: its text when it is text (`isText`) of at most `MAX_TEXT` bytes, else null. */
export function asText(bytes: Uint8Array): string | null {
    return bytes.length <= MAX_TEXT && isText(bytes) ? new TextDecoder().decode(bytes) : null;
}

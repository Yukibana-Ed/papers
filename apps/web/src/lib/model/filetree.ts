/** One row of the file list: a folder, which can be closed, or a file in it. `depth` is how many folders it is in. */
export type TreeRow =
    | { readonly kind: 'folder'; readonly path: string; readonly name: string; readonly depth: number; readonly open: boolean }
    | { readonly kind: 'file'; readonly path: string; readonly name: string; readonly depth: number };

/** The folders `path` is in, outermost first: `a/b/c.tex` is in `a` and `a/b`. */
export function foldersOf(path: string): string[] {
    const parts = path.split('/');
    return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** Every folder that holds one of `paths`. */
export function allFolders(paths: readonly string[]): Set<string> {
    return new Set(paths.flatMap(foldersOf));
}

/** The rows of the file list for `paths`: each folder as a row before what it holds, and nothing of a folder in
 *  `closed` but its own row. A path ending in `/` names a folder that holds nothing (yet): it has its folder rows only.
 *  Precondition: the files of a folder are together in `paths` (as `sortPaths` orders them).
 *  Promises: every file whose folders are all open has a row, in the order of `paths`, after the rows of its folders. */
export function treeRows(paths: readonly string[], closed: ReadonlySet<string>): TreeRow[] {
    const rows: TreeRow[] = [];
    let shown: string[] = [];
    for (const path of paths) {
        const folders = foldersOf(path);
        // The folders this file shares with the one before are already shown.
        let common = 0;
        while (common < folders.length && shown[common] === folders[common]) common++;
        const hidden = folders.slice(0, common).some(f => closed.has(f));
        let visible = !hidden;
        for (let i = common; i < folders.length && visible; i++) {
            const folder = folders[i] ?? '';
            const open = !closed.has(folder);
            rows.push({ kind: 'folder', path: folder, name: folder.split('/').at(-1) ?? folder, depth: i, open });
            visible = open;
        }
        shown = folders;
        const name = path.split('/').at(-1) ?? path;
        if (visible && name !== '') rows.push({ kind: 'file', path, name, depth: folders.length });
    }
    return rows;
}

/** Orders paths as the file list shows them: in each folder its folders first, then its files, each by name. */
export function sortPaths(a: string, b: string): number {
    const pa = a.split('/');
    const pb = b.split('/');
    for (let i = 0; ; i++) {
        const x = pa[i];
        const y = pb[i];
        if (x === undefined || y === undefined) return pa.length - pb.length;
        if (x !== y) {
            const xFile = i === pa.length - 1;
            const yFile = i === pb.length - 1;
            if (xFile !== yFile) return xFile ? 1 : -1;
            return x.localeCompare(y);
        }
    }
}

/** The folder `path` is in: `''` for the project's top. */
export function parentOf(path: string): string {
    const i = path.lastIndexOf('/');
    return i < 0 ? '' : path.slice(0, i);
}

/** `name` in `folder` (`''`: the top). */
export function childPath(folder: string, name: string): string {
    return folder === '' ? name : `${folder}/${name}`;
}

/** Whether `path` is `folder` or inside it. */
export function within(path: string, folder: string): boolean {
    return path === folder || path.startsWith(`${folder}/`);
}

/** What is at a path of the file list: a file, a folder, or nothing. */
export type Taken = (path: string) => 'file' | 'folder' | null;

/** What is at each path of `entries` (the list's files, and its empty folders ending in `/`). */
export function takenIn(entries: readonly string[]): Taken {
    const files = new Set(entries.filter(e => !e.endsWith('/')));
    const folders = new Set(entries.flatMap(e => foldersOf(e.endsWith('/') ? `${e}x` : e)));
    return path => (files.has(path) ? 'file' : folders.has(path) ? 'folder' : null);
}

/** Why `part` cannot be one name of a path, as a short clause, or null when it can. */
function partProblem(part: string): string | null {
    if (part === '' || part.trim() !== part) return 'No empty name or edge spaces';
    if (part === '.' || part === '..' || part === '.git') return `Not ${part}`;
    // Control characters and backslashes make paths that some systems do not take.
    if (Array.from({ length: part.length }, (_, i) => part.charCodeAt(i)).some(c => c === 0x5c || c < 0x20 || c === 0x7f)) return 'No \\ or control characters';
    return null;
}

/** Where each of `names` (files from the user's computer, as `/`-separated paths relative to what was chosen) goes
 *  when uploaded into `folder`: its path in the list, or null when it cannot go there (a bad name, a file where a
 *  folder would be, or a folder where the file would be). A file already at the path is replaced, so it does not
 *  count against it. */
export function uploadPaths(names: readonly string[], folder: string, taken: Taken): (string | null)[] {
    return names.map(name => {
        const parts = name.split('/');
        if (parts.some(part => partProblem(part) !== null)) return null;
        for (let i = 1; i < parts.length; i++) if (taken(childPath(folder, parts.slice(0, i).join('/'))) === 'file') return null;
        const path = childPath(folder, name);
        return taken(path) === 'folder' ? null : path;
    });
}

/** The folder that holds all of `paths`, the deepest one (`''`: the top). Precondition: `paths` is not empty. */
export function commonFolder(paths: readonly string[]): string {
    let folder = parentOf(paths[0] ?? '');
    while (folder !== '' && !paths.every(p => p.startsWith(`${folder}/`))) folder = parentOf(folder);
    return folder;
}

/** Those of `paths` not inside another of them. */
export function outermost(paths: readonly string[]): string[] {
    return paths.filter(p => !paths.some(q => q !== p && p.startsWith(`${q}/`)));
}

/** Why `name` cannot name a new file or folder in `folder`, as a short clause, or null when it can. With `nested`, it
 *  may name folders on the way (`figures/plot.tex`), new or already there. */
export function nameProblem(name: string, folder: string, nested: boolean, taken: Taken): string | null {
    const parts = name.split('/');
    if (name.trim() === '') return 'Name it';
    if (!nested && parts.length > 1) return 'No / in a name';
    for (const part of parts) {
        const bad = partProblem(part);
        if (bad !== null) return bad;
    }
    for (let i = 1; i <= parts.length; i++) {
        const at = childPath(folder, parts.slice(0, i).join('/'));
        const there = taken(at);
        if (there === 'file' || (there === 'folder' && i === parts.length)) return `${parts[i - 1]} exists`;
    }
    return null;
}

/** Where moving `paths` (files and folders of the list) into `folder` puts each of `entries` (the list's files, and
 *  its empty folders ending in `/`), as `[from, to]` pairs: only those that move, a folder with everything in it. Null
 *  when the move cannot be made: a folder into itself or one of its own, or onto a name `folder` already has.
 *  Promises: every `to` is a path no entry that stays has, and no two are the same. */
export function moveInto(paths: readonly string[], folder: string, entries: readonly string[]): [string, string][] | null {
    const moving = paths.filter(p => parentOf(p) !== folder);
    const names = new Set<string>();
    for (const p of moving) {
        if (folder !== '' && within(folder, p)) return null;
        const name = p.split('/').at(-1) ?? p;
        if (names.has(name)) return null;
        names.add(name);
    }
    const moves = new Map<string, string>();
    for (const p of moving) {
        const to = childPath(folder, p.split('/').at(-1) ?? p);
        for (const e of entries) if (within(e.replace(/\/$/, ''), p)) moves.set(e, to + e.slice(p.length));
    }
    const taken = takenIn(entries.filter(e => !moves.has(e)));
    for (const p of moving) if (taken(childPath(folder, p.split('/').at(-1) ?? p)) !== null) return null;
    return [...moves];
}

/** Every entry of `entries` (files, and empty folders ending in `/`) that is `path` or inside it: what deleting or
 *  moving `path` takes along. */
export function entriesIn(path: string, entries: readonly string[]): string[] {
    return entries.filter(e => within(e.replace(/\/$/, ''), path));
}

/** Where renaming `path` (a file or folder of `entries`) to `name` puts each entry it takes along, as `[from, to]`
 *  pairs. Precondition: `name` is a valid name that `path`'s folder does not have yet (`nameProblem`). */
export function renameTo(path: string, name: string, entries: readonly string[]): [string, string][] {
    const to = childPath(parentOf(path), name);
    return entriesIn(path, entries).map(e => [e, to + e.slice(path.length)]);
}

/** The folders of `entries` (the list's files, and its empty folders ending in `/`) that `moves` (`[from, to]` pairs
 *  of entries, as `moveInto` and `renameTo` give them) leave empty, though they were not moved themselves: the folders
 *  files were moved out of, which stay in the list. Only the deepest of them: one holds the others. A folder counts
 *  as moved when all it holds goes, as it was, under one folder that did not exist before (a rename or a move of
 *  the folder itself). */
export function emptiedBy(moves: readonly (readonly [string, string])[], entries: readonly string[]): string[] {
    const to = new Map(moves);
    const taken = takenIn(entries);
    const after = [...entries.filter(e => !to.has(e)), ...to.values()].map(e => e.replace(/\/$/, ''));
    const candidates = new Set(moves.flatMap(([from]) => foldersOf(from.replace(/\/$/, ''))));
    const emptied = [...candidates].filter(folder => {
        if (after.some(e => within(e, folder) && e !== folder)) return false;
        const inside = entriesIn(folder, entries);
        const heads = new Set(
            inside.map(e => {
                const dest = to.get(e);
                const rest = e.slice(folder.length);
                return dest !== undefined && dest.endsWith(rest) ? dest.slice(0, dest.length - rest.length) : null;
            }),
        );
        const [head] = heads;
        const moved = heads.size === 1 && head != null && head !== '' && taken(head) === null;
        return !moved;
    });
    return emptied.filter(f => !emptied.some(g => g !== f && within(g, f)));
}

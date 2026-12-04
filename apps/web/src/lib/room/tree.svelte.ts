import * as Y from 'yjs';

/** The text document's map of files taken off a committed path: path → the blob SHA of the file that was there, `''`
 *  for a text file. A committed file whose path is here with its SHA is not in the session's tree (unless a text file
 *  of the `files` map is there now), and a text file here is not opened again from GitHub (`ProjectPage`). An entry
 *  whose SHA is no longer the committed file's says nothing: entries need no clearing after a commit. */
export const GONE = 'gone';
/** The text document's map of files that are not text put at a path by a move: path → blob SHA. An entry whose SHA is
 *  the committed file's at that path says nothing. */
export const PLACED = 'placed';

/** The text document's map of text files shown at another path than their key in `files`: key → path. A rename
 *  changes only this, so the file's text stays the same shared text: edits made meanwhile (offline, say) land in the
 *  renamed file. */
export const PATHS = 'paths';

/** Where each text file of `files` (key → text) is in the tree, given `paths` (key → path, `PATHS`): key → path.
 *  Promises: no two keys get the same path; a key whose path is taken by another file keeps its own path, or is left
 *  out when that is taken too. */
export function displayPaths(files: Y.Map<Y.Text>, paths: Y.Map<string>): Map<string, string> {
    const out = new Map<string, string>();
    const used = new Set<string>();
    const keys = [...files.keys()].toSorted();
    // Files shown at their key first: a rename onto one of them (two at once, from two people) gives way.
    for (const key of keys) {
        if (typeof paths.get(key) === 'string') continue;
        out.set(key, key);
        used.add(key);
    }
    for (const key of keys) {
        const to = paths.get(key);
        if (typeof to !== 'string') continue;
        const path = !used.has(to) ? to : !used.has(key) ? key : null;
        if (path === null) continue;
        out.set(key, path);
        used.add(path);
    }
    return out;
}

/** The session's tree as the room's text document holds it: where each text file is (`PATHS`), which committed files
 *  are gone from their path, and where files that are not text were moved. `textPaths`, `gone` and `placed` follow the
 *  document (reactively); the methods change it, and are meant to run inside `transact`, so that one change of the tree
 *  is one update for everyone. Paths are the tree's; keys of `files` are the methods' own business. */
export class RoomTree {
    readonly files: Y.Map<Y.Text>;
    /** Each text file: key → path. */
    textPaths = $state.raw<ReadonlyMap<string, string>>(new Map());
    gone = $state.raw<ReadonlyMap<string, string>>(new Map());
    placed = $state.raw<ReadonlyMap<string, string>>(new Map());
    readonly #gone: Y.Map<string>;
    readonly #placed: Y.Map<string>;
    readonly #paths: Y.Map<string>;
    /** Path → key, of `textPaths`. */
    #keys = new Map<string, string>();
    readonly #stop: () => void;

    constructor(readonly doc: Y.Doc) {
        this.files = doc.getMap<Y.Text>('files');
        this.#gone = doc.getMap<string>(GONE);
        this.#placed = doc.getMap<string>(PLACED);
        this.#paths = doc.getMap<string>(PATHS);
        const read = (): void => {
            this.gone = shaMap(this.#gone);
            this.placed = shaMap(this.#placed);
        };
        const readPaths = (): void => {
            const now = displayPaths(this.files, this.#paths);
            this.#keys = new Map([...now].map(([k, p]) => [p, k]));
            const before = this.textPaths;
            if (now.size !== before.size || [...now].some(([k, p]) => before.get(k) !== p)) this.textPaths = now;
        };
        this.#gone.observe(read);
        this.#placed.observe(read);
        this.files.observe(readPaths);
        this.#paths.observe(readPaths);
        read();
        readPaths();
        this.#stop = () => {
            this.#gone.unobserve(read);
            this.#placed.unobserve(read);
            this.files.unobserve(readPaths);
            this.#paths.unobserve(readPaths);
        };
    }

    /** Runs `f` as one transaction of the document. */
    transact(f: () => void): void {
        this.doc.transact(f);
    }

    /** The text file at `path`, if any. */
    text(path: string): Y.Text | undefined {
        const key = this.keyOf(path);
        return key === undefined ? undefined : this.files.get(key);
    }

    /** The key of the text file at `path` (read through to the document, so right inside a transaction too). */
    keyOf(path: string): string | undefined {
        const known = this.#keys.get(path);
        if (known !== undefined && this.files.has(known) && (this.#paths.get(known) ?? known) === path) return known;
        for (const [key, to] of this.#paths) if (to === path && this.files.has(key)) return key;
        return this.files.has(path) && this.#paths.get(path) === undefined ? path : undefined;
    }

    /** Puts a new text file at `path` reading `text`. Precondition: no text file is at `path`. */
    setText(path: string, text: string): void {
        let key = path;
        for (let n = 2; this.files.has(key); n++) key = `${path}#${n}`;
        this.files.set(key, new Y.Text(text));
        if (key !== path) this.#paths.set(key, path);
        this.#gone.delete(path);
    }

    /** Moves the text file at `from` to `to`, keeping its text (and so everyone's edits to it, sent or not yet);
     *  `committed` says whether the branch has a file at `from`. Precondition: a text file is at `from`, none at `to`. */
    moveText(from: string, to: string, committed: boolean): void {
        const key = this.keyOf(from);
        if (key === undefined) return;
        if (key === to) this.#paths.delete(key);
        else this.#paths.set(key, to);
        if (committed) this.#gone.set(from, '');
        this.#gone.delete(to);
    }

    /** Takes the text file at `path` away; `committed` says whether the branch has a file there. */
    dropText(path: string, committed: boolean): void {
        const key = this.keyOf(path);
        if (key !== undefined) {
            this.files.delete(key);
            this.#paths.delete(key);
        }
        if (committed) this.#gone.set(path, '');
    }

    /** Takes the file that is not text at `path` away: `committedSha` is the branch's file there, if any. */
    take(path: string, committedSha: string | undefined): void {
        this.#placed.delete(path);
        if (committedSha !== undefined) this.#gone.set(path, committedSha);
    }

    /** Puts the file that is not text with blob `sha` at `path`: `committedSha` is the branch's file there, if any. */
    put(path: string, sha: string, committedSha: string | undefined): void {
        if (sha === committedSha) {
            this.#placed.delete(path);
            this.#gone.delete(path);
        } else this.#placed.set(path, sha);
    }

    dispose(): void {
        this.#stop();
    }
}

/** The entries of `map` that are SHAs (others' words: anything else is left out). */
function shaMap(map: Y.Map<string>): Map<string, string> {
    const out = new Map<string, string>();
    for (const [path, sha] of map) if (typeof sha === 'string' && /^(|[0-9a-f]{40,64})$/.test(sha)) out.set(path, sha);
    return out;
}

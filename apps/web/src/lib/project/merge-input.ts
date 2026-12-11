import { asText } from '#lib/model/needed.ts';
import type { FileToMerge, TreeFile } from './pull.ts';

/** A tree of files as a merge compares them: path → blob SHA. */
export type Tree = ReadonlyMap<string, string>;

/** What a merge is made of: the files the new head changed (`files`), and the files only the session changed (`kept`:
 *  what the session has there, null for nothing), which stay the session's. */
export interface MergeInput {
    readonly files: FileToMerge[];
    readonly kept: { readonly path: string; readonly file: TreeFile | null }[];
}

/** A version of a file a merge needs could not be read: the merge is not made, rather than made without it. */
export class MergeUnread extends Error {
    readonly path: string;
    constructor(path: string, why: string, options?: ErrorOptions) {
        super(`Could not read ${path}: ${why}`, options);
        this.path = path;
    }
}

/** The merge of `incoming` (the branch's new head) into `mine` (the session's tree, with `texts` the texts it holds:
 *  path → text, whose SHAs `mine` gives), both from `base` (the tree both started from). Files are compared by their
 *  SHAs only, so a file reads the same to the merge whether the session holds it as text, lists it, or never opened it.
 *
 *  A file the three trees have the same is no part of the merge. One only the session changed is kept, as the session
 *  has it (a text it holds as its text, anything else as its blob, unread). Every other changed file is read on each side
 *  that has it (`read`, by SHA; `texts` where the session holds it) and given as `FileToMerge`, in `order`: `binary`
 *  when it is not text (`asText`) on some side. Throws `MergeUnread` when any of those reads fails: a merge is made from
 *  every file it needs, or not at all. */
export async function mergeInput(
    base: Tree,
    incoming: Tree,
    mine: Tree,
    texts: ReadonlyMap<string, string>,
    read: (sha: string) => Promise<Uint8Array>,
    order: (a: string, b: string) => number,
): Promise<MergeInput> {
    const kept: { path: string; file: TreeFile | null }[] = [];
    const changed: string[] = [];
    for (const path of new Set([...base.keys(), ...incoming.keys(), ...mine.keys()])) {
        const [b, i, m] = [base.get(path), incoming.get(path), mine.get(path)];
        if (i === m) continue;
        if (b === i) {
            if (m !== undefined) kept.push({ path, file: { sha: m, text: texts.get(path) ?? null } });
            else kept.push({ path, file: null });
            continue;
        }
        changed.push(path);
    }
    // Each side's contents: what the session holds as text is its own, the rest is read.
    const contents = new Map<string, Promise<string | Uint8Array>>();
    const versionOf = (path: string, sha: string | undefined, own: boolean): Promise<TreeFile | null> => {
        if (sha === undefined) return Promise.resolve(null);
        const held = own ? texts.get(path) : undefined;
        if (held !== undefined) return Promise.resolve({ sha, text: held });
        let c = contents.get(sha);
        if (c === undefined) {
            c = read(sha);
            contents.set(sha, c);
        }
        return c.then(
            got => ({ sha, text: typeof got === 'string' ? got : asText(got) }),
            (e: unknown) => {
                throw new MergeUnread(path, e instanceof Error && e.message !== '' ? e.message : 'GitHub did not give it', { cause: e });
            },
        );
    };
    const files = await Promise.all(
        changed.map(async (path): Promise<FileToMerge> => {
            const [b, i, m] = await Promise.all([versionOf(path, base.get(path), false), versionOf(path, incoming.get(path), false), versionOf(path, mine.get(path), true)]);
            const binary = [b, i, m].some(f => f !== null && f.text === null);
            const value = (f: TreeFile | null): string | null => (f === null ? null : binary ? f.sha : f.text);
            return { path, from: null, binary, base: value(b), incoming: value(i), mine: value(m) };
        }),
    );
    return { files: files.toSorted((a, b) => order(a.path, b.path)), kept };
}

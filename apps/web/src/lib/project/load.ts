import { GitHubError, TEXTS_PER_CALL, blob, blobTexts, branchNames, headOf, repoInfo, treeAt, type TreeEntry } from '#lib/github/api.ts';
import { keepBlobs, keepTree, keptBlobs, keptTree } from '#lib/github/cache.ts';
import { SignInNeeded, dropToken, githubToken } from '#lib/github/token.ts';
import { sortPaths } from '#lib/model/filetree.ts';
import { FileIndex, MAX_TEXT, asText, neededFiles, scanText } from '#lib/model/needed.ts';
import { findRoots, includedFiles } from '#lib/model/tex.ts';

export { sortPaths };

/** A repository's branch, read for editing: every file listed, and the files the documents need read. */
export interface LoadedProject {
    readonly owner: string;
    readonly repo: string;
    readonly branch: string;
    readonly defaultBranch: string;
    readonly access: 'write' | 'comment';
    /** The head commit the files were read at. */
    readonly commit: string;
    /** Text files: path → text and blob SHA. */
    readonly texts: ReadonlyMap<string, { readonly text: string; readonly blob: string }>;
    /** The files read that are not text (images, fonts, PDFs): path → bytes. */
    readonly assets: ReadonlyMap<string, Uint8Array>;
    /** Every file of the tree, for the file list. */
    readonly order: readonly string[];
    /** Every file of the tree: path → blob SHA. */
    readonly blobs: ReadonlyMap<string, string>;
    /** The files of the tree that could not be read, each with why, as a clause to show. */
    readonly unread: ReadonlyMap<string, string>;
}

/** The largest file read up front because a document seems to name it. */
const MAX_GUESS = 16 * 1024 * 1024;

/** Why a project did not open: `signin` (the user must sign in again), `missing` (no such repository or branch, or
 *  no access to it), or `failed` (anything else); the message is fit to show. */
export class LoadError extends Error {
    readonly kind: 'signin' | 'missing' | 'failed';
    constructor(kind: 'signin' | 'missing' | 'failed', message: string) {
        super(message);
        this.kind = kind;
    }
}

/** Runs `f` over `items`, `n` at a time. */
async function pool<T, R>(items: readonly T[], n: number, f: (t: T) => Promise<R>): Promise<R[]> {
    const out: R[] = [];
    let next = 0;
    await Promise.all(
        Array.from({ length: Math.min(n, items.length) }, async () => {
            while (next < items.length) {
                const i = next++;
                const item = items[i];
                if (item !== undefined) out[i] = await f(item);
            }
        }),
    );
    return out;
}

/** A GitHub call with the page's token, its failures as `LoadError`s. */
export async function gh<T>(f: (token: string) => Promise<T>): Promise<T> {
    try {
        return await f(await githubToken());
    } catch (e) {
        if (e instanceof SignInNeeded) throw new LoadError('signin', 'Sign in');
        if (e instanceof GitHubError && e.status === 401) {
            dropToken();
            throw new LoadError('signin', 'Sign in');
        }
        if (e instanceof GitHubError && e.status === 404) throw new LoadError('missing', 'Not found');
        throw new LoadError('failed', e instanceof Error ? e.message : 'GitHub did not answer');
    }
}

/** Reads `branch` (or the default branch) of `owner/repo` from GitHub, from this page: one tree listing, then the
 *  files the project needs (`neededFiles`: the document sources and what they name), 24 at a time, and the files of
 *  `also`. Every other file is listed but not read until it is used: the same rule for every repository, whatever its
 *  size or layout. A file is text when its bytes are (`asText`), whatever its name. A file GitHub did not give is in
 *  `unread`, with why. Throws a `LoadError` when GitHub cut the tree listing short. */
export async function loadProject(
    owner: string,
    repo: string,
    branch: string | null,
    onProgress: (done: number, total: number) => void,
    also: readonly string[] = [],
): Promise<LoadedProject> {
    // The branch's head is asked for beside the repository when the branch is known: one round trip.
    const [info, known] = await Promise.all([gh(token => repoInfo(token, owner, repo)), branch === null ? null : gh(token => headOf(token, owner, repo, branch))]);
    const b = branch ?? info.defaultBranch;
    const commit = known ?? (await gh(token => headOf(token, owner, repo, b)));
    // The files of a commit this browser listed before are kept (`cache.ts`).
    const key = `${owner}/${repo}#${b}`.toLowerCase();
    const kept = await keptTree(key, commit);
    const t = kept === null ? await gh(token => treeAt(token, owner, repo, commit)) : { commit, files: kept, truncated: false };
    // GitHub lists at most 100,000 entries in one tree: a project that opened without the rest would look complete.
    if (t.truncated) throw new LoadError('failed', 'Too many files to open');
    if (kept === null) void keepTree(key, commit, t.files);
    const read = await readNeeded(owner, repo, t.files, also, onProgress);
    const order = t.files.map(f => f.path).toSorted(sortPaths);
    const blobs = new Map(t.files.map(f => [f.path, f.sha]));
    return { owner, repo, branch: b, defaultBranch: info.defaultBranch, access: info.access, commit: t.commit, ...read, order, blobs };
}

/** Reads the files of `files` (a tree's) that the project needs, and those of `also`, in rounds: each round reads what
 *  the texts read so far name. */
async function readNeeded(
    owner: string,
    repo: string,
    files: readonly TreeEntry[],
    also: readonly string[],
    onProgress: (done: number, total: number) => void,
): Promise<Pick<LoadedProject, 'texts' | 'assets' | 'unread'>> {
    const byPath = new Map(files.map(f => [f.path, f]));
    const index = new FileIndex(byPath.keys());
    const paths = [...byPath.keys()];
    const texts = new Map<string, { text: string; blob: string }>();
    const assets = new Map<string, Uint8Array>();
    const unread = new Map<string, string>();
    const held = (p: string): string | null | undefined => {
        const bytes = assets.get(p);
        return texts.get(p)?.text ?? (bytes === undefined ? undefined : scanText(p, bytes));
    };
    const tried = new Set<string>();
    let done = 0;
    let total = 0;
    onProgress(0, 0);
    for (;;) {
        const wanted = new Set([...neededFiles(paths, held, index), ...also.filter(p => byPath.has(p))]);
        // A guess is not worth a large download: a file over `MAX_GUESS` is read when it is opened or a build asks for it.
        const round = [...wanted]
            .filter(p => !tried.has(p))
            .flatMap(p => byPath.get(p) ?? [])
            .filter(f => f.size <= MAX_GUESS || also.includes(f.path));
        if (round.length === 0) break;
        for (const f of round) tried.add(f.path);
        total += round.length;
        onProgress(done, total);
        await readFiles(owner, repo, round, (f, got) => {
            if (got === null) unread.set(f.path, 'GitHub did not give it');
            else if (typeof got === 'string') texts.set(f.path, { text: got, blob: f.sha });
            else assets.set(f.path, got);
            onProgress(++done, total);
        });
    }
    return { texts, assets, unread };
}

/** How many GraphQL calls for texts are in flight at most. */
const TEXT_CALLS_AT_ONCE = 4;

/** Reads `all` of `owner/repo`, giving each to `got`: its text when it is text (`asText`), else its bytes, or null
 *  when GitHub did not give it. A blob this browser kept is taken from there (`cache.ts`), and every blob read is
 *  kept. Texts come a hundred to a GraphQL call (measured 2026-12-04: 300 files in 0.6 to 1.5 s,
 *  against 3.6 to 4 s for REST 24 at a time); a file that call does not give as text (binary, cut short, another
 *  encoding, larger than `MAX_TEXT`, or the call failed) comes through REST, 24 at a time. Rethrows a sign-in
 *  `LoadError`. */
async function readFiles(owner: string, repo: string, all: readonly TreeEntry[], got: (f: TreeEntry, contents: string | Uint8Array | null) => void): Promise<void> {
    // What this browser kept from before costs nothing.
    const kept = await keptBlobs([...new Set(all.map(f => f.sha))]);
    const files: TreeEntry[] = [];
    for (const f of all) {
        const bytes = kept.get(f.sha);
        if (bytes === undefined) files.push(f);
        else got(f, asText(bytes) ?? bytes);
    }
    const fetched = new Map<string, Uint8Array>();
    const give = (f: TreeEntry, contents: string | Uint8Array | null, bytes: Uint8Array | null): void => {
        if (bytes !== null) fetched.set(f.sha, bytes);
        got(f, contents);
    };
    const rest = new Map(files.map(f => [f.sha, f]));
    const small = files.filter(f => f.size <= MAX_TEXT);
    const calls: TreeEntry[][] = [];
    for (let i = 0; i < small.length; i += TEXTS_PER_CALL) calls.push(small.slice(i, i + TEXTS_PER_CALL));
    await pool(calls, TEXT_CALLS_AT_ONCE, async call => {
        let texts: Map<string, string>;
        try {
            texts = await gh(token => blobTexts(token, owner, repo, [...new Set(call.map(f => f.sha))]));
        } catch (e) {
            if (e instanceof LoadError && e.kind === 'signin') throw e;
            return;
        }
        for (const f of call) {
            const text = texts.get(f.sha);
            if (text === undefined) continue;
            // GitHub's test for text is not ours: a text with a NUL early on, say, is held as bytes.
            const bytes = new TextEncoder().encode(text);
            rest.delete(f.sha);
            give(f, asText(bytes) ?? bytes, bytes);
        }
    });
    const left = files.filter(f => rest.has(f.sha));
    await pool(left, 24, async f => {
        try {
            const r = await gh(token => blob(token, owner, repo, f.sha));
            const bytes = new Uint8Array(await r.arrayBuffer());
            give(f, asText(bytes) ?? bytes, bytes);
        } catch (e) {
            if (e instanceof LoadError && e.kind === 'signin') throw e;
            give(f, null, null);
        }
    });
    void keepBlobs(fetched);
}

/** The texts of the files `paths` at commit `commit` of `owner/repo`: the files that are there and are text. */
export async function readTexts(owner: string, repo: string, commit: string, paths: readonly string[]): Promise<Map<string, { text: string; blob: string }>> {
    const t = await gh(token => treeAt(token, owner, repo, commit));
    const want = new Set(paths);
    const out = new Map<string, { text: string; blob: string }>();
    await readFiles(
        owner,
        repo,
        t.files.filter(f => want.has(f.path)),
        (f, got) => {
            if (typeof got === 'string') out.set(f.path, { text: got, blob: f.sha });
        },
    );
    return out;
}

/** The documents of a loaded project, and the files the first one reads, for the tabs to open with. */
export function firstDocument(texts: ReadonlyMap<string, { text: string }>, order: readonly string[]): { roots: string[]; files: string[] } {
    const files = Object.fromEntries([...texts].map(([p, v]) => [p, v.text]));
    const roots = findRoots(files, order);
    const first = roots[0];
    return { roots, files: first ? includedFiles(first, files) : [] };
}

/** `rest` (what follows `/p/<owner>/<repo>/` in an address: a branch, then maybe a file in it) split by `branches`:
 *  the longest branch that `rest` is, or starts with followed by `/`; the rest is the file, or null. With no such branch,
 *  the first segment is taken for the branch (and the load then says it is missing). */
export function splitRef(rest: string, branches: readonly string[]): { branch: string; path: string | null } {
    const clean = rest.replace(/^\/+|\/+$/g, '');
    let best: string | null = null;
    for (const b of branches) if ((clean === b || clean.startsWith(`${b}/`)) && (best === null || b.length > best.length)) best = b;
    const branch = best ?? clean.split('/')[0] ?? '';
    const path = clean.length > branch.length ? clean.slice(branch.length + 1) : null;
    return { branch, path: path === '' ? null : path };
}

/** `rest` split against `owner/repo`'s branches, read from GitHub (only when it has a slash: a lone segment is a branch). */
export async function resolveRef(owner: string, repo: string, rest: string): Promise<{ branch: string; path: string | null }> {
    if (!rest.includes('/')) return { branch: rest, path: null };
    const names = await gh(token => branchNames(token, owner, repo));
    return splitRef(rest, names);
}

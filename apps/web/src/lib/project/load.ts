import { GitHubError, blob, blobTexts, branchHead, branchNames, repoInfo, treeAt, type TreeEntry } from '#lib/github/api.ts';
import { BlobStore, BlobUnread } from '#lib/github/blobs.ts';
import { keepTree, keptTree } from '#lib/github/cache.ts';
import { SignInNeeded, dropToken, githubToken } from '#lib/github/token.ts';
import { sortPaths } from '#lib/model/filetree.ts';
import { FileIndex, MAX_GUESS, asText, neededFiles, scanText } from '#lib/model/needed.ts';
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
    /** The size in bytes of every blob of the tree, by SHA. */
    readonly sizes: ReadonlyMap<string, number>;
    /** The files of the tree that could not be read, each with why, as a clause to show. */
    readonly unread: ReadonlyMap<string, string>;
}

/** Why a project did not open: `signin` (the user must sign in again), `missing` (no such repository or branch, or
 *  no access to it), or `failed` (anything else); the message is fit to show. */
export class LoadError extends Error {
    readonly kind: 'signin' | 'missing' | 'failed';
    constructor(kind: 'signin' | 'missing' | 'failed', message: string) {
        super(message);
        this.kind = kind;
    }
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

/** The blobs of `owner/repo`, read with the page's token (`BlobStore`): a sign-in failure is a `LoadError`, and any
 *  other a `BlobUnread`. */
export function repoBlobs(owner: string, repo: string): BlobStore {
    return new BlobStore({
        async texts(shas) {
            try {
                return await gh(token => blobTexts(token, owner, repo, shas));
            } catch (e) {
                if (e instanceof LoadError && e.kind === 'signin') throw e;
                // GraphQL refused or failed: the store reads these one by one.
                return new Map();
            }
        },
        async bytes(sha) {
            try {
                return new Uint8Array(await (await gh(token => blob(token, owner, repo, sha))).arrayBuffer());
            } catch (e) {
                if (e instanceof LoadError && e.kind === 'signin') throw e;
                throw new BlobUnread('GitHub did not give it', { cause: e });
            }
        },
    });
}

/** The files of commit `commit` of `owner/repo` (blobs only): as this browser kept them, else from GitHub (and kept).
 *  Throws a `LoadError` when GitHub cut the listing short: a project that opened without the rest would look complete. */
export async function filesAt(owner: string, repo: string, commit: string): Promise<TreeEntry[]> {
    const key = `${owner}/${repo}`.toLowerCase();
    const kept = await keptTree(key, commit);
    if (kept !== null) return kept;
    const t = await gh(token => treeAt(token, owner, repo, commit));
    // GitHub lists at most 100,000 entries in one tree.
    if (t.truncated) throw new LoadError('failed', 'Too many files to open');
    void keepTree(key, commit, t.files);
    return t.files;
}

/** Reads `branch` (or the default branch) of `owner/repo` from GitHub, from this page: its file list (`filesAt`), then
 *  through `blobs` the files the project needs (`neededFiles`: the document sources and what they name), and the files
 *  of `also`. Every other file is listed but not read until it is used: the same rule for every repository, whatever its
 *  size or layout. A file is text when its bytes are (`asText`), whatever its name. A file that could not be read is in
 *  `unread`, with why. With `at`, a commit of the branch's history, the files are read at that commit instead of the
 *  branch's head. Throws a `LoadError`. */
export async function loadProject(
    owner: string,
    repo: string,
    branch: string | null,
    onProgress: (done: number, total: number) => void,
    blobs: BlobStore,
    also: readonly string[] = [],
    at: string | null = null,
): Promise<LoadedProject> {
    // The branch's head is asked for beside the repository when the branch is known: one round trip.
    const [info, known] = await Promise.all([
        gh(token => repoInfo(token, owner, repo)),
        branch === null || at !== null ? null : gh(token => branchHead(token, owner, repo, branch)),
    ]);
    const b = branch ?? info.defaultBranch;
    const commit = at ?? known ?? (await gh(token => branchHead(token, owner, repo, b)));
    const files = await filesAt(owner, repo, commit);
    const read = await readNeeded(files, also, blobs, onProgress);
    const order = files.map(f => f.path).toSorted(sortPaths);
    return {
        owner,
        repo,
        branch: b,
        defaultBranch: info.defaultBranch,
        access: info.access,
        commit,
        ...read,
        order,
        blobs: new Map(files.map(f => [f.path, f.sha])),
        sizes: new Map(files.map(f => [f.sha, f.size])),
    };
}

/** Reads, through `blobs`, the files of `files` (a tree's) that the project needs, and those of `also`, in rounds: each
 *  round reads what the texts read so far name. */
async function readNeeded(
    files: readonly TreeEntry[],
    also: readonly string[],
    blobs: BlobStore,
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
        await Promise.all(
            round.map(async f => {
                try {
                    const bytes = await blobs.read(f.sha, f.size);
                    const text = asText(bytes);
                    if (text === null) assets.set(f.path, bytes);
                    else texts.set(f.path, { text, blob: f.sha });
                } catch (e) {
                    if (e instanceof LoadError && e.kind === 'signin') throw e;
                    unread.set(f.path, e instanceof BlobUnread ? e.message : 'GitHub did not give it');
                }
                onProgress(++done, total);
            }),
        );
    }
    return { texts, assets, unread };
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

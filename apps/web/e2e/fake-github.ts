import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/** A stand-in for the parts of GitHub's API the app uses to open a repository, join its room and commit, for the
 *  browser tests: repositories in memory, with real git blob hashes. The app's Worker asks it directly (`GITHUB_API`);
 *  the page's calls to api.github.com are sent here by `signedIn`.
 *
 *  Who asks is in the token: `e2e:<login>`. A repository's `readers` may read but not push.
 *
 *  Test control: `PUT /__repos/<owner>/<repo>` with `{ files, readers?, refuse? }` makes (or replaces) a repository with
 *  one commit on `main` (commits to it are refused with the message `refuse`, when given); `POST` there with
 *  `{ files, deleted?, message?, author?, rewrite? }` adds a commit that sets those files and deletes `deleted`, as a push
 *  from a clone would, on top of the head, or with `rewrite: n` on top of the commit `n` before it (a force push that
 *  drops the last `n` commits from the branch); `GET /__repos/<owner>/<repo>` gives the branch's commits (newest first)
 *  and current files.
 *
 *  Run: `node e2e/fake-github.ts [port]` (default 4175). */

interface Commit {
    readonly oid: string;
    readonly parent: string | null;
    readonly message: string;
    readonly author: string;
    readonly files: ReadonlyMap<string, Buffer>;
}

interface Repo {
    readonly readers: readonly string[];
    /** Why commits are refused, as a branch rule would say it; undefined when they are taken. */
    readonly refuse: string | undefined;
    /** Every commit ever made, the ones a force push dropped from the branch too (GitHub keeps them). */
    readonly commits: Commit[];
    /** The head of `main`. */
    head: string;
}

/** The branch's history from `oid` back, newest first. */
function history(repo: Repo, oid: string | null): Commit[] {
    const out: Commit[] = [];
    for (let at = oid; at !== null;) {
        const c = repo.commits.find(x => x.oid === at);
        if (c === undefined) break;
        out.push(c);
        at = c.parent;
    }
    return out;
}

const headOf = (repo: Repo): Commit | undefined => repo.commits.find(c => c.oid === repo.head);

const repos = new Map<string, Repo>();

const sha1 = (data: Buffer | string): string => createHash('sha1').update(data).digest('hex');
const blobSha = (bytes: Buffer): string => sha1(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]));
const treeSha = (files: ReadonlyMap<string, Buffer>): string => sha1([...files].map(([p, b]) => `${p}\0${blobSha(b)}`).join('\n'));

async function body(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c as Uint8Array));
    return chunks.length === 0 ? null : (JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
}

function send(res: ServerResponse, status: number, json: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(json));
}

const field = (o: unknown, k: string): unknown => (typeof o === 'object' && o !== null ? Reflect.get(o, k) : undefined);

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fake');
    const path = url.pathname;
    if (path === '/') return send(res, 200, { fake: 'GitHub' });
    const control = /^\/__repos\/([^/]+\/[^/]+)$/.exec(path);
    if (control !== null) {
        const name = control[1] ?? '';
        if (req.method === 'PUT') {
            const b = await body(req);
            // A file given as `base64:<data>` is those bytes: a test's image or PDF.
            const files = new Map(
                Object.entries((field(b, 'files') ?? {}) as Record<string, string>).map(([p, text]) => [
                    p,
                    text.startsWith('base64:') ? Buffer.from(text.slice(7), 'base64') : Buffer.from(text),
                ]),
            );
            const readers = (field(b, 'readers') ?? []) as string[];
            const refuse = field(b, 'refuse');
            const oid = sha1(`${name}\0${Math.random()}`);
            repos.set(name, {
                readers,
                refuse: typeof refuse === 'string' ? refuse : undefined,
                commits: [{ oid, parent: null, message: 'Initial commit', author: name.split('/')[0] ?? '', files }],
                head: oid,
            });
            return send(res, 200, {});
        }
        const repo = repos.get(name);
        if (repo === undefined) return send(res, 404, { message: 'Not Found' });
        if (req.method === 'POST') {
            const b = await body(req);
            const rewrite = field(b, 'rewrite');
            const head = history(repo, repo.head)[typeof rewrite === 'number' ? rewrite : 0];
            const files = new Map(head?.files);
            for (const [p, text] of Object.entries((field(b, 'files') ?? {}) as Record<string, string>))
                files.set(p, text.startsWith('base64:') ? Buffer.from(text.slice(7), 'base64') : Buffer.from(text));
            for (const p of (field(b, 'deleted') ?? []) as string[]) files.delete(p);
            const text = (k: string, otherwise: string): string => {
                const v = field(b, k);
                return typeof v === 'string' ? v : otherwise;
            };
            const message = text('message', 'Push');
            const oid = sha1(`${head?.oid}\0${treeSha(files)}\0${message}\0${Math.random()}`);
            repo.commits.push({ oid, parent: head?.oid ?? null, message, author: text('author', 'clone'), files });
            repo.head = oid;
            return send(res, 200, {});
        }
        return send(res, 200, {
            commits: history(repo, repo.head).map(c => ({ oid: c.oid, message: c.message, author: c.author })),
            files: Object.fromEntries([...(headOf(repo)?.files ?? [])].map(([p, b]) => [p, b.toString('utf8')])),
        });
    }

    const login = /^Bearer e2e:([A-Za-z0-9-]+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (login === undefined) return send(res, 401, { message: 'Bad credentials' });
    // One person has a name: with letters a header cannot hold as they are.
    if (path === '/user') return send(res, 200, { login, name: login === 'odon' ? 'Ödön Őry' : null, avatar_url: '' });

    if (path === '/graphql' && req.method === 'POST') {
        const asked = await body(req);
        const query = String(field(asked, 'query'));
        if (query.includes('object(oid:')) {
            // Blob texts by oid (`blobTexts`), as GitHub gives them: binary when a NUL is in the first 8000 bytes.
            const vars = field(asked, 'variables');
            const repo = repos.get(`${String(field(vars, 'owner'))}/${String(field(vars, 'name'))}`);
            if (repo === undefined) return send(res, 200, { data: { repository: null } });
            const all = new Map(repo.commits.flatMap(c => [...c.files.values()].map(b => [blobSha(b), b] as const)));
            const found: Record<string, unknown> = {};
            for (const m of query.matchAll(/(b\d+): object\(oid: "([0-9a-f]{40})"\)/g)) {
                const bytes = all.get(m[2] ?? '');
                const binary = bytes !== undefined && bytes.subarray(0, 8000).includes(0);
                found[m[1] ?? ''] = bytes === undefined ? null : { isBinary: binary, isTruncated: false, text: binary ? null : bytes.toString('utf8') };
            }
            return send(res, 200, { data: { repository: found } });
        }
        const input = field(field(asked, 'variables'), 'input');
        const branch = field(input, 'branch');
        const repo = repos.get(String(field(branch, 'repositoryNameWithOwner')));
        const head = repo === undefined ? undefined : headOf(repo);
        if (repo === undefined || head === undefined || field(branch, 'branchName') !== 'main')
            return send(res, 200, { errors: [{ message: 'Could not resolve to a Repository' }] });
        if (repo.readers.includes(login)) return send(res, 200, { errors: [{ message: 'Resource not accessible by integration' }] });
        if (repo.refuse !== undefined) return send(res, 200, { errors: [{ message: repo.refuse }] });
        if (field(input, 'expectedHeadOid') !== head.oid)
            return send(res, 200, { errors: [{ message: `Expected branch to point to "${String(field(input, 'expectedHeadOid'))}" but it did not` }] });
        const files = new Map(head.files);
        const changes = field(input, 'fileChanges');
        for (const a of (field(changes, 'additions') ?? []) as { path: string; contents: string }[]) files.set(a.path, Buffer.from(a.contents, 'base64'));
        for (const d of (field(changes, 'deletions') ?? []) as { path: string }[]) files.delete(d.path);
        const message = [field(field(input, 'message'), 'headline'), field(field(input, 'message'), 'body')].filter(Boolean).join('\n\n');
        const oid = sha1(`${head.oid}\0${treeSha(files)}\0${message}`);
        repo.commits.push({ oid, parent: head.oid, message, author: login, files });
        repo.head = oid;
        return send(res, 200, { data: { createCommitOnBranch: { commit: { oid } } } });
    }

    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    const name = m?.[1] ?? '';
    const rest = m?.[2] ?? '';
    const repo = repos.get(name);
    const head = repo === undefined ? undefined : headOf(repo);
    if (repo === undefined || head === undefined) return send(res, 404, { message: 'Not Found' });
    if (rest === '') return send(res, 200, { full_name: name, default_branch: 'main', private: false, permissions: { pull: true, push: !repo.readers.includes(login) } });
    if (rest === '/branches') return send(res, 200, [{ name: 'main' }]);
    if (rest === '/git/ref/heads/main') {
        // As GitHub does: the answer is tagged, and asking with the tag of the answer it would give gets 304.
        const etag = `"${head.oid}"`;
        if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, { ETag: etag });
            res.end();
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: etag });
        res.end(JSON.stringify({ ref: 'refs/heads/main', object: { sha: head.oid } }));
        return;
    }
    const commit = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest)?.[1];
    if (commit !== undefined) {
        const c = repo.commits.find(x => x.oid === commit);
        return c === undefined ? send(res, 404, { message: 'Not Found' }) : send(res, 200, { sha: c.oid, tree: { sha: treeSha(c.files) } });
    }
    const compared = /^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(rest);
    if (compared !== null) {
        const base = history(repo, compared[1] ?? null);
        const to = history(repo, compared[2] ?? null);
        if (base.length === 0 || to.length === 0) return send(res, 404, { message: 'Not Found' });
        const inBase = new Set(base.map(c => c.oid));
        const inTo = new Set(to.map(c => c.oid));
        const mergeBase = to.find(c => inBase.has(c.oid));
        const status = base[0]?.oid === to[0]?.oid ? 'identical' : inTo.has(base[0]?.oid ?? '') ? 'ahead' : inBase.has(to[0]?.oid ?? '') ? 'behind' : 'diverged';
        return send(res, 200, { status, merge_base_commit: { sha: mergeBase?.oid ?? '' } });
    }
    const tree = /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest)?.[1];
    if (tree !== undefined) {
        // A tree, or a commit for its tree, as GitHub takes either.
        const c = repo.commits.find(x => treeSha(x.files) === tree || x.oid === tree);
        if (c === undefined) return send(res, 404, { message: 'Not Found' });
        return send(res, 200, { truncated: false, tree: [...c.files].map(([p, b]) => ({ path: p, type: 'blob', sha: blobSha(b), size: b.length })) });
    }
    const blob = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(rest)?.[1];
    if (blob !== undefined) {
        for (const c of repo.commits) {
            for (const b of c.files.values()) {
                if (blobSha(b) !== blob) continue;
                res.writeHead(200, { 'Content-Type': 'application/vnd.github.raw' });
                res.end(b);
                return;
            }
        }
    }
    return send(res, 404, { message: 'Not Found' });
}

const port = Number(process.argv[2] ?? 4175);
createServer((req, res) => {
    handle(req, res).catch((e: unknown) => send(res, 500, { message: String(e) }));
}).listen(port, '127.0.0.1', () => console.log(`fake GitHub on http://127.0.0.1:${port}`));

<script lang="ts">
    import { githubUser } from '#lib/model/user.ts';
    import { onDestroy, onMount } from 'svelte';
    import * as Y from 'yjs';
    import type { Authors, BaseFile } from '@yukibana/papers-room-protocol';
    import { GitHubError, blob, branchHead, coAuthorTrailer, commit, compare, comparison, headIfChanged, treeAt, unpinBlobs, uploadBlob, wipBackup } from '#lib/github/api.ts';
    import { MergePlan } from '#lib/merge/model.svelte.ts';
    import { GONE, PATHS, displayPaths } from '#lib/room/tree.svelte.ts';
    import { ReviewSource } from '#lib/review/source.svelte.ts';
    import { committedAt, filesToMerge, joinMoves, mergedUpdate, otherFilesToMerge, sessionTexts, type TreeFile } from './pull.ts';
    import { watchBranch } from './upstream.ts';
    import { githubToken, session as githubSession, type Viewer } from '#lib/github/token.ts';
    import type { User } from '#lib/model/types.ts';
    import { RoomClient, TicketRefused } from '#lib/room/client.ts';
    import { keepLocal, localKey, readLocal } from '#lib/room/local.ts';
    import { keepBlobs, keptBlobs } from '#lib/github/cache.ts';
    import { rejoin } from '#lib/room/rejoin.ts';
    import { syncReview } from '#lib/room/sync.svelte.ts';
    import { Session } from '#lib/session.svelte.ts';
    import Workbench from '#lib/shell/Workbench.svelte';
    import { LoadError, gh, loadProject, pool, resolveRef, sortPaths, type LoadedProject } from './load.ts';
    import { asText } from '#lib/model/needed.ts';
    import type { TreeEntry } from '#lib/github/api.ts';

    /** The room's map (in its review document) of what the project's builds read that nothing fetched ahead, and how
     *  many paths of each kind it keeps. */
    const BUILD_READS = 'build-reads';
    const KEPT_READS = 2000;

    /** A repository's branch in the editor: read it from GitHub, join its room, then show the workbench.
     *
     *  The room is not needed to work: when it cannot be reached, the project opens on documents of this page's own,
     *  from the copy this browser kept of the branch or else from GitHub, and what is done there is brought into the
     *  room when it answers again (`rejoin`). The copy is kept up to date while a session runs, whichever it runs on. */
    let {
        owner,
        repo,
        rest = '',
        branch,
        contentOrigin,
        root = null,
    }: { owner: string; repo: string; rest?: string; branch: string | null; contentOrigin: string; root?: string | null } = $props();

    let progress = $state<{ done: number; total: number } | null>(null);
    let failure = $state<string | null>(null);
    let session = $state<Session | null>(null);
    /** The client the session runs on: the room's, or one of no room while the room cannot be reached. */
    let room: RoomClient | null = null;
    /** The room's client: it keeps trying to connect for as long as the page is open. */
    let live: RoomClient | null = null;
    let stopSync: (() => void) | null = null;
    let stopKeep: (() => void) | null = null;
    let saveCopy: (() => void) | null = null;
    /** Whether the room has everything the session's documents hold: connected, and synced since. */
    let inSync = false;

    /** After this long without the room's welcome, the project opens without it. */
    const WAIT_FOR_ROOM_MS = 5000;

    /** Where a session stands in the repository: a commit and the text files there. */
    interface Stand {
        readonly commit: string;
        readonly texts: ReadonlyMap<string, { readonly text: string; readonly blob: string }>;
    }

    /** Why GitHub refused, short enough for one line: the first line of its message, or the status alone. */
    function refusal(e: GitHubError): string {
        const first = e.message.split('\n')[0]?.trim() ?? '';
        return first === '' ? String(e.status) : first.length > 140 ? `${first.slice(0, 139)}…` : first;
    }

    /** Why the room refuses connections, in its own words: `url` gives the room's WebSocket address with a ticket, and
     *  the same address by POST answers with what is wrong (see `hooks.server.ts`). */
    async function whyRefused(url: () => Promise<string>): Promise<string> {
        try {
            const res = await fetch((await url()).replace(/^ws/, 'http'), { method: 'POST' });
            const text = (await res.text()).trim();
            return res.ok ? 'The room refuses the connection' : `The room is unavailable (${res.status}${text === '' ? '' : `: ${text.slice(0, 200)}`})`;
        } catch {
            return 'The room cannot be reached';
        }
    }

    /** Ends the running session, keeping its documents: the copy is saved and nothing listens to them any more. */
    function stop(): void {
        stopKeep?.();
        stopKeep = null;
        saveCopy = null;
        reviewSource?.dispose();
        reviewSource = null;
        stopSync?.();
        stopSync = null;
        session = null;
    }

    /** Starts the session on `r`'s documents: `p` is the project as read from GitHub, `at` where the session stands
     *  (its files' committed texts), and `base`, `baseFiles` and `authors` what the room said (for a client of no room:
     *  what the room would say of documents just made from `at`). */
    function start(p: LoadedProject, at: Stand, me: Viewer, r: RoomClient, base: string | null, baseFiles: readonly BaseFile[], authors: Authors): void {
        const files: Record<string, string> = {};
        for (const [key, path] of displayPaths(r.files, r.text.getMap<string>(PATHS))) files[path] = r.files.get(key)?.toJSON() ?? '';
        // With read access the room's files cannot be made from here: until someone who can write opens the branch,
        // the committed files are shown as they are.
        if (p.access !== 'write') for (const [path, v] of at.texts) files[path] ??= v.text;
        const committed: Record<string, string> = Object.fromEntries([...at.texts].map(([path, v]) => [path, v.text]));
        // The room keeps a file deleted by a commit as committed empty (`committedBase`).
        for (const f of baseFiles) {
            if (f.text === '' && !(f.path in files)) delete committed[f.path];
            else committed[f.path] = f.text;
        }
        const users: Record<string, User> = { [me.login]: githubUser(me.login, me.name) };
        const s = new Session({
            repo: { owner: p.owner, name: p.repo },
            me: me.login,
            users,
            files,
            order: p.order.filter((path) => path in files),
            base: committed,
            branches: { [p.branch]: { name: p.branch, users: [me.login], pr: null } },
            branch: p.branch,
            commits: [{ hash: (base ?? at.commit).slice(0, 7), author: me.login, when: '', msg: '' }],
            threads: [],
            presence: [],
            assets: Object.fromEntries(p.assets),
            access: p.access,
            unread: Object.fromEntries(p.unread),
            otherFiles: p.order.filter((path) => !(path in files) && !p.unread.has(path) && !p.assets.has(path) && !at.texts.has(path)),
            blobs: Object.fromEntries([...p.blobs].filter(([path]) => !(path in files) && !at.texts.has(path))),
        });
        // What the project's builds read that nothing fetched ahead, as the room keeps it (`SessionBackend.remember`).
        const reads = r.review.getMap<string>(BUILD_READS);
        const keptList = (key: string): string[] => {
            try {
                const v: unknown = JSON.parse(reads.get(key) ?? '[]');
                return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
            } catch {
                return [];
            }
        };
        s.ahead = keptList('tex-live');
        const source = new ReviewSource(r.text, r.review, me.login);
        source.setBase(baseFiles);
        source.addAuthors(authors);
        for (const a of pendingAuthors) source.addAuthors(a);
        source.setBase(pendingOpened);
        reviewSource = source;
        s.source = source;
        s.backend = {
            async commit(message, commitFiles, coAuthors) {
                let oid: string;
                try {
                    const token = await githubToken();
                    const trailers = await Promise.all(coAuthors.map((login) => coAuthorTrailer(token, login, s.users[login]?.name ?? login)));
                    const full = trailers.length ? `${message}\n\n${trailers.join('\n')}` : message;
                    oid = await commit(token, p.owner, p.repo, p.branch, head, full, commitFiles.map((f) => ({ path: f.path, text: f.gone ? null : f.text, ...(f.bytes ? { bytes: f.bytes } : {}) })));
                } catch (e) {
                    if (e instanceof GitHubError && e.status === 409) {
                        // Someone pushed from outside the room. Nothing is merged without the person: the update
                        // button offers the merge.
                        await watcher?.now();
                        await checkUpstream();
                        throw new Error(`${p.branch} has new commits: update first`, { cause: e });
                    }
                    // GitHub's own words say why (a protected branch, the App not installed on the repository, ...).
                    throw new Error(e instanceof GitHubError ? `GitHub refused the commit: ${refusal(e)}` : 'Commit failed', { cause: e });
                }
                mine.add(oid);
                madeHere.add(oid);
                setHead(oid);
                // The room keeps texts: a file that is not text is not its business, and a deleted one is committed empty.
                r.committed(oid, commitFiles.filter((f) => !f.bytes).map((f) => ({ path: f.path, blob: '', text: f.text, items: f.items })));
                return oid;
            },
            async prepareMerge() {
                const from = head;
                // The texts the session holds are read too, wherever the loading rule stands on them: a file opened later is
                // merged, not taken for deleted.
                const fresh = await loadProject(p.owner, p.repo, p.branch, () => {}, Object.keys(s.base));
                const { status, mergeBase } = await gh(token => comparison(token, p.owner, p.repo, from, fresh.commit));
                remote = fresh.commit;
                if (status === 'identical') {
                    s.setUpstream(null, head);
                    throw new Error(`${p.branch} has nothing new`);
                }
                const mine = sessionTexts(r.text);
                const held = new Set([...Object.keys(s.base), ...mine.keys()]);
                const theirs = new Map([...fresh.texts].filter(([path]) => held.has(path)).map(([path, v]) => [path, v.text]));
                // What both sides started from: the session's commit when the branch only got commits on top of it,
                // else the newest commit both histories have.
                const baseTree = status === 'ahead' ? null : await gh((token) => treeAt(token, p.owner, p.repo, mergeBase));
                if (baseTree?.truncated) throw new Error('Too many files to merge');
                const started = baseTree === null ? new Map(Object.entries(s.base)) : await textsAt(baseTree.files, [...held], fresh);
                const texts = filesToMerge(started, theirs, (path) => !fresh.blobs.has(path), mine, sortPaths);
                // The files the session does not hold as text are merged the same, by their blobs: whether one was
                // opened here changes nothing.
                const other = (entries: Iterable<readonly [string, string]>): Map<string, string> => new Map([...entries].filter(([path]) => !held.has(path)));
                const shas = {
                    base: other(baseTree === null ? Object.entries(s.committedBlobs) : baseTree.files.map((f) => [f.path, f.sha] as const)),
                    incoming: other(fresh.blobs),
                    mine: other(s.otherTree),
                };
                const changed = [...new Set([...shas.base.keys(), ...shas.incoming.keys(), ...shas.mine.keys()])].filter(
                    (path) => !(shas.base.get(path) === shas.incoming.get(path) && shas.incoming.get(path) === shas.mine.get(path)),
                );
                const read = new Map<string, TreeFile>();
                await pool([...new Set(changed.flatMap((path) => [shas.base.get(path), shas.incoming.get(path), shas.mine.get(path)]))].flatMap((sha) => sha ?? []), 8, async (sha) => {
                    read.set(sha, { sha, text: asText(await blobBytes(sha)) });
                });
                const filesOf = (side: Map<string, string>): Map<string, TreeFile> =>
                    new Map(changed.flatMap((path) => {
                        const sha = side.get(path);
                        return sha === undefined ? [] : [[path, read.get(sha) ?? { sha, text: null }] as const];
                    }));
                const others = otherFilesToMerge(filesOf(shas.base), filesOf(shas.incoming), filesOf(shas.mine));
                incoming = fresh;
                const toMerge = joinMoves([...texts, ...others.files].toSorted((a, b) => sortPaths(a.path, b.path)));
                return new MergePlan(from, fresh.commit, status, toMerge, Y.encodeStateAsUpdate(r.text), others.kept);
            },
            async applyMerge(plan) {
                const fresh = incoming;
                if (plan.left > 0) throw new Error('Decide every change first');
                if (!fresh || fresh.commit !== plan.to) throw new Error(`Read ${p.branch} again`);
                if (head !== plan.from) throw new Error('Someone else merged the branch');
                const heldNow = new Set([...Object.keys(s.base), ...sessionTexts(r.text).keys()]);
                const after = (path: string): TreeFile | undefined => {
                    const sha = fresh.blobs.get(path);
                    return sha === undefined ? undefined : { sha, text: fresh.texts.get(path)?.text ?? plan.incomingText(path) ?? null };
                };
                const decided = plan.resolved();
                const { update, held } = mergedUpdate(plan.state, decided.texts, decided.blobs, (path) => heldNow.has(path), after);
                // The committed texts of the files the session holds after the merge: the others it lists by their blobs.
                const committedTexts = new Map(
                    [...new Set([...held, ...Object.keys(s.base)])].flatMap((path) => {
                        const f = after(path);
                        return f?.text == null ? [] : [[path, { text: f.text, blob: f.sha }] as const];
                    }),
                );
                const newBase = committedAt(committedTexts, (path) => !fresh.blobs.has(path), s.base);
                if (r === live) {
                    // The room drops a merge that no longer starts from its base, without a word: checked when its
                    // next base arrives (`base`).
                    sentMerge = { to: plan.to, update };
                    r.pulled(plan.from, plan.to, update, newBase);
                } else {
                    Y.applyUpdate(r.text, update);
                    s.committedElsewhere(plan.to, newBase);
                    setHead(plan.to);
                    s.setCommittedBlobs(Object.fromEntries([...fresh.blobs].filter(([path]) => !(path in s.base))));
                }
            },
            async upload(bytes) {
                try {
                    return await uploadBlob(await githubToken(), p.owner, p.repo, p.branch, bytes);
                } catch (e) {
                    throw new Error(e instanceof GitHubError ? refusal(e) : 'GitHub did not answer', { cause: e });
                }
            },
            settled(shas) {
                void githubToken().then((token) => unpinBlobs(token, p.owner, p.repo, p.branch, shas));
            },
            blob: blobBytes,
            remember(texLive, project) {
                r.review.transact(() => {
                    for (const [key, add] of [['tex-live', texLive], ['project', project]] as const) {
                        if (add.length === 0) continue;
                        const now = keptList(key);
                        const more = add.filter((x) => !now.includes(x));
                        if (more.length > 0) reads.set(key, JSON.stringify([...now, ...more].slice(-KEPT_READS)));
                    }
                });
            },
            openText(path, sha, text) {
                if (p.access !== 'write') return s.addText(path, text);
                // The room puts the file in for everyone at the commit it stands on, and says so (`opened`), which makes
                // it committed here; until then the session holds nothing of it. Without the room it is put in here,
                // and reaches the room with the rest of the work done away from it.
                if (r === live) return r.open(path, sha, text, head);
                s.opened(path, text);
                r.text.transact(() => r.files.set(path, new Y.Text(text)));
            },
        };
        stopSync = syncReview(s, r);
        // The project files earlier builds looked for: read now, before the build asks.
        for (const path of keptList('project')) void s.read(path);
        // A new paper opens on its root file (the preview builds it at once).
        if (root !== null && root in files) s.openFile(root);
        room = r;
        roomState = r;
        session = s;
        s.sync = r === live ? mode : 'offline';
        // Alone, a change may be held back by this tab, or by another tab of this browser.
        const kept = keepLocal(localKey(p.owner, p.repo, p.branch), r.text, r.review, () => ({ base: head, committed: { ...s.base }, unsent: r !== live || !inSync || r.holding || r.solo }));
        stopKeep = kept.stop;
        saveCopy = kept.save;
        // The copy names the head it stands on: set before the first save.
        head = base ?? at.commit;
        kept.save();
        void checkUpstream();
    }

    /** After someone else's commit `sha`: reads which files that are not text the branch has now (the room keeps only
     *  texts). Until GitHub answers, the session goes on with what it had. */
    function refreshBlobs(s: Session, sha: string): void {
        void githubToken()
            .then((token) => treeAt(token, owner, repo, sha))
            .then((t) => {
                if (session !== s || head !== sha) return;
                s.setCommittedBlobs(Object.fromEntries(t.files.filter((f) => !(f.path in s.base)).map((f) => [f.path, f.sha])));
            })
            .catch(() => {
                // The next commit reads it again.
            });
    }

    /** Makes `sha` the head the page knows, and tells the session whether the branch on GitHub is still there. */
    function setHead(sha: string): void {
        head = sha;
        void checkUpstream();
    }

    /** Tells the session whether the branch on GitHub (`remote`, as last read) is where its head is, and if not, how it
     *  moved. Nothing is merged here: the session offers the merge, and the person decides it. */
    async function checkUpstream(): Promise<void> {
        const s = session;
        const at = head;
        const to = remote;
        if (!s || s.readOnly || to === null || at === '') return;
        if (to === at) return s.setUpstream(null, at);
        try {
            const token = await githubToken();
            const { status } = await comparison(token, owner, repo, at, to);
            if (status !== 'ahead' && status !== 'identical') {
                // A read made before a commit from here can arrive after it, and an old head looks like a rewritten
                // branch: read the head again before saying so.
                const now = await branchHead(token, owner, repo, branchName);
                if (now !== to) {
                    remote = now;
                    return checkUpstream();
                }
            }
            if (session !== s || head !== at || remote !== to) return;
            s.setUpstream(status === 'identical' ? null : { commit: to, status }, at);
            if (status === 'ahead' && madeHere.has(to)) void catchUp(s, to);
        } catch {
            // The next read of the branch asks again.
        }
    }

    /** Moves the session to `to`, a commit made from this page while the room was away, when the session already holds
     *  exactly what it changed: then nothing is merged, the lines only become committed. Anything else waits for the
     *  person, as every merge does. Tried once per commit. */
    async function catchUp(s: Session, to: string): Promise<void> {
        if (caughtUp.has(to) || !s.backend || s.merge) return;
        caughtUp.add(to);
        try {
            const plan = await s.backend.prepareMerge();
            if (session !== s || plan.to !== to || s.merge || !plan.files.every((f) => f.incoming === f.mine)) return;
            for (const f of plan.files) f.takeWhole('incoming');
            await s.backend.applyMerge(plan);
        } catch {
            // The update button stays: the person merges it.
        }
    }

    /** The texts of `paths` in `tree` (a commit's files; those it has, and can be read as text), reading only what
     *  `fresh` (a later read of the branch) does not have the same. */
    async function textsAt(tree: readonly TreeEntry[], paths: readonly string[], fresh: LoadedProject): Promise<Map<string, string>> {
        const shas = new Map(tree.map((f) => [f.path, f.sha]));
        const out = new Map<string, string>();
        const dec = new TextDecoder('utf-8', { fatal: true });
        const wanted: [string, string][] = [];
        for (const path of paths) {
            const sha = shas.get(path);
            if (sha === undefined) continue;
            const same = fresh.texts.get(path);
            if (same?.blob === sha) out.set(path, same.text);
            else wanted.push([path, sha]);
        }
        await pool(wanted, 24, async ([path, sha]) => {
            try {
                out.set(path, dec.decode(await blobBytes(sha)));
            } catch {
                // Not text: nothing to merge by lines.
            }
        });
        return out;
    }

    /** The bytes of blob `sha` of this repository: kept by this browser, or read from GitHub (and kept). */
    async function blobBytes(sha: string): Promise<Uint8Array> {
        const kept = (await keptBlobs([sha])).get(sha);
        if (kept !== undefined) return kept;
        const res = await gh((token) => blob(token, owner, repo, sha));
        const bytes = new Uint8Array(await res.arrayBuffer());
        void keepBlobs([[sha, bytes]]);
        return bytes;
    }

    onMount(() => {
        let cancelled = false;
        void (async () => {
            try {
                // `/p/<owner>/<repo>/<branch>/<file>`: which part is the branch, which the file.
                const ref = rest === '' ? { branch: null, path: null } : await resolveRef(owner, repo, rest);
                if (ref.path !== null) root = ref.path;
                const p = await loadProject(owner, repo, branch ?? ref.branch, (done, total) => (progress = { done, total }));
                const me = (await githubSession()).viewer;
                if (cancelled) return;
                branchName = p.branch;
                remote = p.commit;
                // Where the branch is on GitHub, asked every 30 s and when the page comes back: what moved it is
                // offered as a merge, never merged by itself.
                if (p.access === 'write')
                    watcher = watchBranch(
                        (etag) => githubToken().then((token) => headIfChanged(token, p.owner, p.repo, p.branch, etag)),
                        (sha) => {
                            remote = sha;
                            void checkUpstream();
                        },
                    );
                const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
                const roomPath = `/room/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/${encodeURIComponent(p.branch)}`;
                // A ticket per connection: the page shows its GitHub token to the app's Worker once, and the room gets
                // only the ticket.
                const url = async (): Promise<string> => {
                    const res = await fetch('/room/ticket', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await githubToken()}` },
                        body: JSON.stringify({ owner: p.owner, repo: p.repo, branch: p.branch }),
                    });
                    if (res.status === 401 || res.status === 403) throw new TicketRefused(res.status);
                    if (!res.ok) throw new Error(`No ticket (${res.status})`);
                    const { ticket } = (await res.json()) as { ticket: string };
                    return `${proto}//${location.host}${roomPath}?ticket=${encodeURIComponent(ticket)}`;
                };
                const saved = await readLocal(localKey(p.owner, p.repo, p.branch));
                if (cancelled) return;
                const here: Stand = { commit: p.commit, texts: p.texts };
                /** The stand of documents this browser kept: their commit, and the files as committed there. */
                const standOf = (sha: string, committed: Readonly<Record<string, string>>): Stand => ({
                    commit: sha,
                    texts: new Map(Object.entries(committed).map(([path, text]) => [path, { text, blob: p.texts.get(path)?.text === text ? (p.texts.get(path)?.blob ?? '') : '' }])),
                });
                /** Work the room may lack, from before this page: the copy this browser kept, when it says so. */
                let earlier: { text: Y.Doc; review: Y.Doc; stand: Stand } | null = null;
                if (saved?.unsent) {
                    earlier = { text: new Y.Doc(), review: new Y.Doc(), stand: standOf(saved.base, saved.committed) };
                    Y.applyUpdate(earlier.text, saved.text);
                    Y.applyUpdate(earlier.review, saved.review);
                }

                /** Opens the project without the room: on the copy this browser kept, or else on the files from GitHub. */
                /** The project as it is at `sha`, the commit a session stands on: its files that the session does not hold
                 *  are listed, and read when opened, as they are there, not as the branch has them now. Falls back on
                 *  the branch's head when GitHub does not give that commit. */
                const projectAt = async (sha: string, also: readonly string[]): Promise<LoadedProject> => {
                    if (sha === p.commit) return p;
                    return loadProject(p.owner, p.repo, p.branch, () => {}, also, sha).catch(() => p);
                };
                const openAway = async (): Promise<void> => {
                    if (session || joining || cancelled) return;
                    const pAt = saved ? await projectAt(saved.base, Object.keys(saved.committed)) : p;
                    if (session || joining || cancelled) return;
                    const l = new RoomClient(null, {
                        welcome() {},
                        base() {},
                        opened() {},
                        authors() {},
                        sync() {},
                        synced() {},
                        backupDue() {},
                        connection() {},
                        refused() {},
                        signedOut() {},
                    });
                    away = l;
                    let at = here;
                    if (saved) {
                        Y.applyUpdate(l.text, saved.text);
                        Y.applyUpdate(l.review, saved.review);
                        at = standOf(saved.base, saved.committed);
                    } else l.text.transact(() => {
                        for (const [path, v] of p.texts) l.files.set(path, new Y.Text(v.text));
                    });
                    start(pAt, at, me, l, at.commit, [...at.texts].map(([path, v]) => ({ path, blob: v.blob, text: v.text, items: '' })), { writers: [], deleted: [] });
                };

                /** Moves to the room once it has synced: starts the session on its documents (again, when one runs
                 *  without the room), with the work done away from it brought in. */
                const join = async (r: RoomClient, w: { base: string | null; files: readonly BaseFile[]; authors: Authors }): Promise<void> => {
                    const running = session;
                    // Where the files the room lacks come from: where the running session stands, else GitHub now.
                    const at = running ? standOf(head, running.base) : here;
                    const work = away ? { text: away.text, review: away.review, stand: at } : earlier;
                    // The room's session started at another commit: the session stands where the room does, and the
                    // update button offers the merge of the branch.
                    const roomStand: Stand | null = w.base !== null && w.base !== at.commit ? { commit: w.base, texts: new Map(w.files.map((f) => [f.path, { text: f.text, blob: f.blob }])) } : null;
                    // The files beyond the texts, as they are at the commit the session stands on.
                    const stand = roomStand ?? at;
                    const pStand = await projectAt(stand.commit, [...stand.texts.keys()]);
                    if (cancelled) return;
                    // Text files deleted or moved in the room's session are not opened again.
                    const gone = r.text.getMap<string>(GONE);
                    if (roomStand === null && p.access === 'write') {
                        for (const [path, v] of at.texts) if (!r.files.has(path) && !gone.has(path)) r.open(path, v.blob, v.text, at.commit);
                    }
                    // What both the work and the room's text started from, per file: the work's committed texts, or
                    // the room's where the work stands on later commits than the room does.
                    let common: Record<string, string> = work ? Object.fromEntries([...work.stand.texts].map(([path, v]) => [path, v.text])) : {};
                    if (work && w.base !== null && w.base !== work.stand.commit) {
                        const status = await githubToken()
                            .then(token => compare(token, p.owner, p.repo, w.base ?? '', work.stand.commit))
                            .catch(() => 'diverged' as const);
                        if (status === 'ahead') common = { ...common, ...Object.fromEntries(w.files.map(f => [f.path, f.text])) };
                    }
                    if (cancelled) return;
                    // The files appear once the room has created them.
                    const ready = (): boolean => [...at.texts.keys()].every(path => r.files.has(path) || gone.has(path)) || p.access !== 'write' || (w.base !== null && w.base !== at.commit);
                    const go = (): void => {
                        if (room === r || !ready()) return;
                        r.files.unobserve(go);
                        const view = session ? { tabs: [...session.tabs], active: session.activeFile, cursor: { ...session.cursor } } : null;
                        stop();
                        away?.close();
                        away = null;
                        earlier = null;
                        inSync = true;
                        // Commits made without the room are news to the session that starts now, when the room takes them.
                        mine.clear();
                        start(pStand, roomStand ?? at, me, r, w.base, w.files, w.authors);
                        const s = session;
                        if (work && s) {
                            const conflicts = p.access === 'write' ? rejoin(work, r, common) : [];
                            if (conflicts.length > 0) s.flash(`Merge conflict in ${conflicts.join(', ')}`);
                        }
                        if (view && s) {
                            for (const f of view.tabs) if (f in s.files) s.openFile(f);
                            if (view.active in s.files) {
                                s.activeFile = view.active;
                                s.cursor = view.cursor;
                            }
                        }
                    };
                    r.files.observe(go);
                    go();
                };

                const r = new RoomClient(url, {
                    welcome: (_you, base, files, authors) => {
                        refusals = 0;
                        welcome = { base, files, authors };
                        if (room !== r) return;
                        reviewSource?.setBase(files);
                        // Files opened in the room while this page was away from it: committed here too.
                        for (const f of files) if (f.text !== '' && session && !(f.path in session.base)) session.opened(f.path, f.text);
                        reviewSource?.addAuthors(authors);
                        // After a reconnection: what was committed while this page was away is the head now.
                        if (session && base !== null && base !== head && !mine.has(base)) {
                            session.committedElsewhere(base, files);
                            setHead(base);
                            refreshBlobs(session, base);
                        }
                    },
                    opened: (file) => {
                        if (room === r) session?.opened(file.path, file.text);
                        if (room === r && reviewSource) reviewSource.setBase([file]);
                        else pendingOpened.push(file);
                    },
                    authors: (a) => {
                        if (room === r && reviewSource) reviewSource.addAuthors(a);
                        else pendingAuthors.push(a);
                    },
                    base: (base, files) => {
                        if (room !== r) return;
                        const sent = sentMerge;
                        sentMerge = null;
                        if (sent && (base !== sent.to || !holds(r.text, sent.update))) session?.flash('Someone else merged the branch first: your merge was not applied');
                        // The room tells the one who committed too, and that can arrive after a later commit from here:
                        // taken as news it would put the head and the committed files back.
                        if (mine.has(base)) return;
                        // Someone committed, or merged the branch: later commits from here go on top of it.
                        session?.committedElsewhere(base, files);
                        setHead(base);
                        if (session) refreshBlobs(session, base);
                    },
                    sync: m => {
                        mode = m.mode;
                        if (!session || room !== r) return;
                        // Said once, when it starts: the room refuses every message while paused.
                        if (m.mode === 'paused' && session.sync !== 'paused') session.flash('Live sync paused for today');
                        session.sync = m.mode;
                    },
                    synced: () => {
                        if (!welcome) return;
                        if (room === r) {
                            // A reconnection of the running session: the room has what was done meanwhile.
                            inSync = true;
                            saveCopy?.();
                            return;
                        }
                        if (joining) return;
                        joining = true;
                        void join(r, welcome).finally(() => (joining = false));
                    },
                    backupDue: () => {
                        const s = session;
                        if (!s || room !== r) return;
                        const changes = s.changes.map((c) => ({ path: c.file, text: s.files[c.file] ?? null }));
                        void githubToken()
                            .then((token) => wipBackup(token, p.owner, p.repo, p.branch, head, changes))
                            .then(
                                (backup) => r.backedUp(backup),
                                () => {
                                    // The next alarm asks again.
                                },
                            );
                    },
                    connection: (state) => {
                        if (state === 'closed') inSync = false;
                        if (session && room === r && state !== 'connecting') session.sync = state === 'open' ? mode : 'offline';
                        if (state === 'closed' && room !== r && ++refusals === 2) {
                            // The room keeps refusing: the project opens without it, and says why the room is away.
                            void openAway();
                            void whyRefused(url).then((why) => {
                                if (!cancelled && room !== r) session?.flash(why);
                            });
                        }
                    },
                    refused: (reason) => {
                        if (room === r && reason !== 'paused') session?.flash(`Refused: ${reason}`);
                    },
                    signedOut: () => {
                        location.href = `/auth/login?to=${encodeURIComponent(location.pathname + location.search)}`;
                    },
                }, typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`yk-papers.tabs:${p.owner}/${p.repo}#${p.branch}`));
                live = r;
                waiting = setTimeout(() => {
                    if (!welcome) void openAway();
                }, WAIT_FOR_ROOM_MS);
            } catch (e) {
                failure = e instanceof LoadError ? e.message : 'Could not open the repository';
                if (e instanceof LoadError && e.kind === 'signin') location.href = `/auth/login?to=${encodeURIComponent(location.pathname + location.search)}`;
            }
        })();
        return () => {
            cancelled = true;
            clearTimeout(waiting);
        };
    });

    /** The branch's head as this page knows it: what the next commit must go on top of. */
    let head = '';
    /** The branch's name, once the project is read. */
    let branchName = '';
    /** The branch's head on GitHub, as last read. */
    let remote: string | null = null;
    /** What asks GitHub where the branch is. */
    let watcher: { stop: () => void; now: () => Promise<void> } | null = null;
    /** The branch as read for the merge under way. */
    let incoming: LoadedProject | null = null;
    /** The commits made from this page. */
    const mine = new Set<string>();
    /** Every commit made from this page, those made without the room too. */
    const madeHere = new Set<string>();
    /** The merge this page last sent to the room, until the room's next base says whether it took it. */
    let sentMerge: { to: string; update: Uint8Array } | null = null;

    /** Whether `doc` holds every edit of `update`. */
    function holds(doc: Y.Doc, update: Uint8Array): boolean {
        const has = Y.decodeStateVector(Y.encodeStateVector(doc));
        for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update))) if ((has.get(client) ?? 0) < clock) return false;
        return true;
    }
    /** The heads whose catching up was tried (`catchUp`). */
    const caughtUp = new Set<string>();
    /** Connections to the room that closed, in a row, since the last one the room welcomed. */
    let refusals = 0;
    /** The client of no room the session runs on while the room cannot be reached. */
    let away: RoomClient | null = null;
    /** Whether the move to the room is under way. */
    let joining = false;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    /** The room's sync mode as it last said. */
    let mode: 'live' | 'batched' | 'paused' = 'live';
    let welcome: { base: string | null; files: readonly BaseFile[]; authors: Authors } | null = null;
    /** Where the commit review reads ids and authors, once the session is up; what the room said before that waits. */
    let reviewSource: ReviewSource | null = null;
    const pendingAuthors: Authors[] = [];
    const pendingOpened: BaseFile[] = [];
    let roomState = $state<RoomClient | null>(null);

    onDestroy(() => {
        watcher?.stop();
        stop();
        away?.close();
        live?.close();
    });

</script>

{#if session}
    <!-- A session that moves to the room is another session: the workbench starts again on it. -->
    {#key session}
        <Workbench {session} {contentOrigin} room={roomState} />
    {/key}
{:else}
    <main class="loading">
        <img src="/logo.svg" alt="" width="32" height="32" />
        <span class="mono">{owner}/{repo}</span>
        {#if failure}
            <span class="yk-chip yk-chip--pink">{failure}</span>
        {:else}
            <span class="yk-spinner" role="status" aria-label="Opening"></span>
            {#if progress && progress.total > 0}<span class="muted">{progress.done} / {progress.total}</span>{/if}
        {/if}
    </main>
{/if}

<style>
    .loading {
        display: grid;
        place-content: center;
        justify-items: center;
        gap: 12px;
        height: 100%;
        background: var(--yk-bg);
    }
</style>

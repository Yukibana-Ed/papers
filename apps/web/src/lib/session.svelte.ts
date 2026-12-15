import { findRoots, includedFiles, outline, type Heading } from '#lib/model/tex.ts';
import { addReply, findComment, isShown, setResolved, withDeleted, withEdited, withReaction } from '#lib/model/threads.ts';
import type { Anchor, Branch, Commit, Cursor, Lines, PlacedSuggestion, Presence, Thread, User } from '#lib/model/types.ts';
import { committedText, revertedLines, revertedText, reviewFile, textRuns, type FileReview } from '#lib/review/model.ts';
import type { ReviewSource } from '#lib/review/source.svelte.ts';
import type { MergePlan, Upstream } from '#lib/merge/model.svelte.ts';
import { countProblems, mergeProblems, type Problem, type ProblemSource, type Reported } from '#lib/problems/model.ts';
import { MAX_SCALE, MIN_SCALE, isMarkdownPath, type LanguageServer, type Zoom } from '@yukibana/papers-frame-protocol';
import { markdownOutline } from '#lib/model/markdown.ts';
import { emptiedBy, parentOf, sortPaths, within } from '#lib/model/filetree.ts';
import type { RoomTree } from '#lib/room/tree.svelte.ts';
import { SvelteMap } from 'svelte/reactivity';
import { FileIndex, MAX_GUESS, asText, folderOf, lookUp, missingName } from '#lib/model/needed.ts';
import { gitBlobSha } from '#lib/model/blob-sha.ts';

/** The data a session starts from: a repository at a branch, and its room. */
export interface SessionSeed {
    readonly repo: { readonly owner: string; readonly name: string };
    readonly me: string;
    readonly users: Readonly<Record<string, User>>;
    readonly files: Readonly<Record<string, string>>;
    readonly order: readonly string[];
    /** The files as last committed. */
    readonly base: Readonly<Record<string, string>>;
    readonly branches: Readonly<Record<string, Branch>>;
    readonly branch: string;
    readonly commits: readonly Commit[];
    readonly threads: readonly Thread[];
    readonly presence: readonly Presence[];
    /** Build inputs that are not text (images, fonts), for the compiler only. */
    readonly assets?: Readonly<Record<string, Uint8Array>>;
    /** What the user may do in the repository (write when absent): with `comment`, the source cannot be edited. */
    readonly access?: 'write' | 'comment';
    /** Files of the repository that could not be read: path → why, as a clause. */
    readonly unread?: Readonly<Record<string, string>>;
    /** The repository's other files, listed but not read yet: each is read when it is opened or a document names it
     *  (`Session.read`). */
    readonly otherFiles?: readonly string[];
    /** The branch's files at the commit the session stands on, texts included: path → blob SHA. A file of `assets`,
     *  `unread` or `otherFiles` not given gets a made-up SHA of its own. */
    readonly blobs?: Readonly<Record<string, string>>;
    /** The size in bytes of blobs of `blobs`, by SHA, where known: a file larger than `MAX_GUESS` is read only when it is
     *  opened or a build looks for it. */
    readonly sizes?: Readonly<Record<string, number>>;
}

/** A file as one commit leaves it: its text, and the ids of its characters in the room (an encoded `IdSet`, empty
 *  when not known). */
export interface CommittedFile {
    readonly path: string;
    readonly text: string;
    readonly items: string;
    /** The commit deletes the file (`text` is then empty). */
    readonly gone?: boolean;
    /** A file that is not text: its contents (`text` is then empty, and the room is not told). */
    readonly bytes?: Uint8Array;
}

/** A change to the tree that has no lines to review: a file that is not text added (moved or renamed there) or
 *  deleted, or an empty text file added. It goes into the next commit whole. */
export interface TreeChange {
    readonly path: string;
    readonly kind: 'added' | 'deleted';
    /** The file's blob, or null for an empty text file. */
    readonly sha: string | null;
}

/** What a repository's session does that the demo does not. */
export interface SessionBackend {
    /** Commits `files` as the user with `message` and returns the new commit's SHA; throws with a message to show
     *  when GitHub refuses. `coAuthors` (logins, never the user) get a `Co-authored-by` trailer each. */
    commit(message: string, files: readonly CommittedFile[], coAuthors: readonly string[]): Promise<string>;
    /** The bytes of blob `sha` (of `size` bytes, when known), a file of the repository the session does not hold
     *  (`otherFiles`, `unread`); throws when it cannot be read, with why. */
    blob(sha: string, size?: number): Promise<Uint8Array>;
    /** Stores `bytes` (a file that is not text, uploaded here) in the repository, kept alive until a commit holds it,
     *  and returns its blob SHA; throws with a message to show when GitHub refuses. */
    upload(bytes: Uint8Array): Promise<string>;
    /** Blobs `shas`, uploaded here, are in a commit now: they need keeping alive no longer. */
    settled(shas: readonly string[]): void;
    /** Puts `text`, the committed text of the tree's file `path` (blob `sha`), read after the session began, in the
     *  session as a text file: for everyone, through the room, where the user may write; else here only
     *  (`Session.addText`). Resolves once it is in (`opened`), or once it is clear it will not come now: the room
     *  refused, or did not answer. Never rejects. */
    openText(path: string, sha: string, text: string): Promise<void>;
    /** Keeps, with the project, files its builds read that nothing fetched ahead: TeX Live files the engine fetched one
     *  at a time (`texLive`, from TeX Live's root) and project files read when a build looked for them (`project`). A
     *  first build elsewhere fetches them all at once (`Session.ahead`, `Session.remembered`). */
    remember(texLive: readonly string[], project: readonly string[]): void;
    /** Reads the branch's new head (`Session.upstream`) and makes the merge of it into the session, for the person to
     *  decide in the merge window; throws with a message to show when it cannot. */
    prepareMerge(): Promise<MergePlan>;
    /** Applies `plan`, every file of it decided, to the session for everyone, and makes its new head the session's
     *  head; throws with a message to show when it cannot. */
    applyMerge(plan: MergePlan): Promise<void>;
}

export interface FileChange {
    readonly file: string;
    readonly add: number;
    readonly del: number;
    /** A file new since the commit, one gone since, or one changed. */
    readonly kind: 'added' | 'deleted' | 'modified';
}

export type Panel = 'outline' | 'files' | 'comments' | 'problems';
export type Popover = 'commit' | 'log' | 'branch' | 'doc' | 'builder' | 'zoom' | null;
export type ThemeChoice = 'light' | 'dark' | 'system';

export interface BuildState {
    readonly status: 'loading' | 'compiling' | 'idle';
    readonly ok: boolean;
    /** Pages on screen: the last good build's when this one failed. */
    readonly pages: number;
    readonly ms: number;
    /** What the build reported. */
    readonly diagnostics: readonly Reported[];
    /** The engine's log, for "Show log". */
    readonly log: string;
}

/** A part of the build service that could not start (the frame's `service` message): not a problem with the paper. */
export interface ServiceState {
    readonly what: 'tex-engine' | 'typst-compiler' | 'texlive';
    readonly detail: string;
}

/** How long after the last keystroke a failed build may show its errors: never while someone is mid-word. */
export const SETTLE_MS = 900;

/** How long to wait before showing a build's errors, given the last edit at `lastEdit` and the time `now`. */
export function settleDelay(lastEdit: number, now: number, settle = SETTLE_MS): number {
    return Math.max(0, lastEdit + settle - now);
}

const short = (f: string): string => f.split('/').pop() ?? f;

/** The largest upload taken at all. */
const MAX_FILE_UPLOAD = 10 * 1024 * 1024;

/** The folders `path` is in. */
const parentsOf = (path: string): string[] => {
    const out: string[] = [];
    for (let p = parentOf(path); p !== ''; p = parentOf(p)) out.push(p);
    return out;
};

/** `base` (path → committed text) after a commit of `files`: a file the commit deleted is no longer committed. The room
 *  says a deleted file is committed empty: an empty file the session does not have is taken as deleted. */
export function committedBase(
    base: Readonly<Record<string, string>>,
    files: readonly Pick<CommittedFile, 'path' | 'text' | 'gone'>[],
    now: Readonly<Record<string, string>>,
): Record<string, string> {
    const out = { ...base };
    for (const f of files) {
        if (f.gone || (f.text === '' && !(f.path in now))) delete out[f.path];
        else out[f.path] = f.text;
    }
    return out;
}
const hex7 = (): string => Math.random().toString(16).slice(2, 9).padEnd(7, '0');

/** One user's session of a project: the files as the room has them, what is committed, the comments, and the state
 *  of the editor's chrome. Everything here is reactive; the components read it and call its methods. */
export class Session {
    get repo(): SessionSeed['repo'] {
        return this.seed.repo;
    }
    get me(): string {
        return this.seed.me;
    }
    files = $state<Record<string, string>>({});
    /** The project's text files in the order the file list shows them. */
    order = $derived(Object.keys(this.files).toSorted(sortPaths));
    /** The branch's files at commit `committedAt`, texts included: path → blob SHA. A file the session holds as text has
     *  its committed text in `base` too; every other one is listed here only, and read when it is used. */
    committed = $state<Record<string, string>>({});
    /** The commit `committed` lists (its first 7 digits): the session's head, except for the moment after someone else's
     *  commit until its files are read (`setCommitted`). */
    #committedAt: string;
    /** Blobs' sizes in bytes, by SHA, where known. */
    readonly #sizes = new Map<string, number>();
    /** Folders made here that hold nothing yet (git keeps no empty folder): each goes once a file is in it. */
    folders = $state<string[]>([]);
    /** The bytes of the build inputs that are not text, by blob SHA. */
    readonly #bytes = new SvelteMap<string, Uint8Array>();
    /** Why a file was not loaded, by blob SHA. */
    readonly #unreadWhy = new SvelteMap<string, string>();
    /** The blobs being read (`read`), by SHA. */
    readonly #reading = new SvelteMap<string, Promise<void>>();
    /** The room's tree beyond the texts (`RoomTree`); null while the session has no room's documents. */
    get tree(): RoomTree | null {
        return this.source?.tree ?? null;
    }
    /** The files of the session's tree that are not text it holds: path → blob SHA. A committed file is one of them
     *  until the session holds it as text (it has a committed text in `base` from then on), unless it went from its
     *  path; so a read that fails, or is dropped on the way, changes nothing. */
    otherTree = $derived.by((): ReadonlyMap<string, string> => {
        const out = new Map<string, string>();
        const gone = this.tree?.gone;
        for (const [path, sha] of Object.entries(this.committed)) if (gone?.get(path) !== sha && !(path in this.files) && !(path in this.base)) out.set(path, sha);
        for (const [path, sha] of this.tree?.placed ?? []) if (!(path in this.files)) out.set(path, sha);
        return out;
    });
    /** The tree's files that were not loaded: path → why. */
    unread = $derived(
        Object.fromEntries(
            [...this.otherTree].flatMap(([path, sha]) => {
                const why = this.#unreadWhy.get(sha);
                return why === undefined ? [] : [[path, why] as const];
            }),
        ) as Readonly<Record<string, string>>,
    );
    /** The tree's files that are listed but not opened here (`SessionSeed.otherFiles`). */
    otherFiles = $derived([...this.otherTree.keys()].filter(path => !(path in this.unread) && !this.#bytes.has(this.otherTree.get(path) ?? '')));
    /** Build inputs that are not text, where the tree has them. */
    assets = $derived(
        Object.fromEntries(
            [...this.otherTree].flatMap(([path, sha]) => {
                const bytes = this.#bytes.get(sha);
                return bytes === undefined ? [] : [[path, bytes] as const];
            }),
        ) as Readonly<Record<string, Uint8Array>>,
    );
    base = $state<Record<string, string>>({});
    branches = $state<Record<string, Branch>>({});
    branch = $state('main');
    commits = $state<Commit[]>([]);
    threads = $state<Thread[]>([]);
    presence = $state<Presence[]>([]);
    /** Everyone the session has met, by id: the seed's users, and whoever joined since (`meet`). */
    users = $state<Record<string, User>>({});
    /** Who is here now, once each, in the order they came: the others, and the user too while they have this branch
     *  open in another window. */
    present = $derived([...new Set(this.presence.map(p => p.user))]);

    tabs = $state<string[]>([]);
    activeFile = $state('');
    cursor = $state<Cursor>({ file: '', line: 1, col: 1 });
    /** The one selection, as the source editor holds it: made there, or taken from the preview (`selectionFrom`). */
    selection = $state<Lines | null>(null);
    /** Where `selection` was made. The preview is sent only a selection made in the source: it shows its own. */
    selectionFrom: 'source' | 'preview' = 'source';
    /** Where the cursor was last put from: in the source, or by a click or a selection in the preview. */
    cursorFrom: 'source' | 'preview' = 'source';
    /** The source lines of the text selected in the preview, which the source editor takes as its selection; null
     *  when nothing is selected there. */
    mirror = $state<Lines | null>(null);
    anchors = $state<Record<string, Anchor>>({});
    suggestions = $state<PlacedSuggestion[]>([]);
    activeThread = $state<string | null>(null);
    /** What is typed for each draft thread, by its id: a draft keeps its text from one composer to the next (the box
     *  under the editor's selection hands it to the Comments panel when the panel opens). */
    draftTexts = $state<Record<string, string>>({});
    suggestMode = $state(false);
    panel = $state<Panel | null>(null);
    popover = $state<Popover>(null);
    palette = $state(false);
    theme = $state<ThemeChoice>('system');
    pinnedRoot = $state<string | null>(null);
    /** How large the preview's pages are: a fit, or a scale of their own. */
    zoom = $state<Zoom>('width');
    /** The scale the preview shows its pages at, as the frame said (a fit's too): 1 is 100%. */
    scale = $state(1);
    /** The page that fills most of the preview (from 1), as the frame said; 0 before it said. */
    page = $state(0);
    /** The latest build, as the frame reported it. */
    build = $state<BuildState>({ status: 'loading', ok: true, pages: 0, ms: 0, diagnostics: [], log: '' });
    /** The build whose problems are shown: the latest one once it has settled (see `acceptBuild`). */
    shownBuild = $state<BuildState>({ status: 'idle', ok: true, pages: 0, ms: 0, diagnostics: [], log: '' });
    /** A part of the build service that could not start, or null. */
    service = $state<ServiceState | null>(null);
    /** What the language servers report, by server, then file. */
    languageProblems = $state<Partial<Record<ProblemSource, Record<string, readonly Reported[]>>>>({});
    /** Whether the Problems panel lists notes (over- and underfull boxes). */
    showNotes = $state(false);
    /** Whether the Problems panel shows the build's log. */
    showLog = $state(false);
    #lastEdit = 0;
    #settleTimer = 0;
    commitMessage = $state('');
    justCommitted = $state(false);
    /** Who builds the preview: this tab (BusyTeX in the content frame) or this computer (`papers serve`, paired
     *  explicitly; never detected). */
    builder = $state<'browser' | 'computer'>('browser');
    /** Each language server's state, for the editor's status; none until it is started. */
    languageServers = $state<Partial<Record<LanguageServer, { status: 'starting' | 'ready' | 'failed'; detail: string }>>>({});
    /** What `papers serve` builds with, once paired. */
    computer = $state<{ sandbox: string; toolchain: string } | null>(null);
    /** How the session reaches the room: `live`, `batched` (the room asked for fewer messages), `paused` (the room's
     *  daily budget is spent; edits stay here until it is live again), `offline` (no connection; edits wait). Always
     *  `live` in the demo. */
    sync = $state<'live' | 'batched' | 'paused' | 'offline'>('live');
    narrowPane = $state<'source' | 'preview'>('source');
    commentFilter = $state<'all' | 'team' | 'github'>('all');
    showResolved = $state(false);
    toast = $state<{ text: string; key: number } | null>(null);
    /** The file whose root was last compiled, kept when the active file belongs to no document. */
    private lastRoot = $state('');

    /** Whether the user may only read and comment: no edits, suggestions or commits. */
    readonly readOnly: boolean;

    constructor(private readonly seed: SessionSeed) {
        this.readOnly = seed.access === 'comment';
        this.files = { ...seed.files };
        this.base = { ...seed.base };
        this.branches = { ...seed.branches };
        this.branch = seed.branch;
        this.commits = [...seed.commits];
        this.threads = [...seed.threads];
        this.presence = [...seed.presence];
        this.users = { ...seed.users };
        this.committed = { ...seed.blobs };
        this.#committedAt = this.head.hash;
        for (const [sha, size] of Object.entries(seed.sizes ?? {})) this.#sizes.set(sha, size);
        const held = [...Object.keys(seed.assets ?? {}), ...Object.keys(seed.unread ?? {}), ...(seed.otherFiles ?? [])];
        held.forEach((path, i) => {
            const sha = seed.blobs?.[path] ?? i.toString(16).padStart(40, 'f');
            this.committed[path] = sha;
            const bytes = seed.assets?.[path];
            if (bytes !== undefined) this.#bytes.set(sha, bytes);
            const why = seed.unread?.[path];
            if (why !== undefined) this.#unreadWhy.set(sha, why);
        });
        const roots = findRoots(seed.files, seed.order);
        const first = roots[0] ?? seed.order[0] ?? '';
        const second = includedFiles(first, seed.files)[1] ?? first;
        this.tabs = second === first ? [first] : [first, second];
        this.activeFile = second;
        this.cursor = { file: second, line: 1, col: 1 };
        this.lastRoot = first;
    }

    // --- derived ---------------------------------------------------------------------------------------------------------

    roots = $derived(findRoots(this.files, this.order));
    includes = $derived(Object.fromEntries(this.roots.map(r => [r, includedFiles(r, this.files)])) as Record<string, string[]>);

    /** The document the preview shows: the pinned one, else the one the active file belongs to, else the last one. */
    root = $derived.by(() => {
        if (this.pinnedRoot !== null) return this.pinnedRoot;
        if (this.roots.includes(this.activeFile)) return this.activeFile;
        return this.roots.find(r => this.includes[r]?.includes(this.activeFile)) ?? (this.lastRoot || (this.roots[0] ?? ''));
    });

    /** The Markdown file the preview shows in place of the document: the active file, when it is one and no document is
     *  pinned; else null. */
    markdown = $derived(this.pinnedRoot === null && isMarkdownPath(this.activeFile) && Object.hasOwn(this.files, this.activeFile) ? this.activeFile : null);

    /** The headings of what the preview shows: the Markdown file, or the document. */
    headings = $derived<Heading[]>(this.markdown !== null ? markdownOutline(this.markdown, this.files[this.markdown] ?? '') : this.root ? outline(this.root, this.files) : []);

    currentHeading = $derived.by(() => {
        const order = this.markdown !== null ? [this.markdown] : (this.includes[this.root] ?? []);
        const rank = (f: string, l: number): number => order.indexOf(f) * 1e6 + l;
        if (!order.includes(this.cursor.file)) return null;
        const at = rank(this.cursor.file, this.cursor.line);
        let best: Heading | null = null;
        for (const h of this.headings) if (rank(h.file, h.line) <= at) best = h;
        return best;
    });

    /** Where the commit review reads characters' ids and authors from: the room's documents (or the demo's). Null
     *  without one: texts are compared by lines, and every change counts as the user's. */
    source = $state.raw<ReviewSource | null>(null);
    #reviewCache = new Map<string, { base: string; now: string; version: number; review: FileReview }>();

    /** The text files to compare with their commits: the session's, and the committed ones it no longer has. */
    reviewed = $derived([...this.order, ...Object.keys(this.base).filter(f => !(f in this.files))].toSorted(sortPaths));

    /** What changed in each file since its commit, in the file list's order; only files with something to show. */
    reviews = $derived.by((): ReadonlyMap<string, FileReview> => {
        const out = new Map<string, FileReview>();
        const source = this.source;
        const version = source?.version ?? 0;
        for (const f of this.reviewed) {
            const a = this.base[f] ?? '';
            const b = this.files[f] ?? '';
            const cached = this.#reviewCache.get(f);
            let review: FileReview;
            if (cached && cached.base === a && cached.now === b && cached.version === version) review = cached.review;
            else {
                // Equal texts have nothing to show, whatever happened to the characters on the way.
                review = a === b ? reviewFile([], this.me) : reviewFile(source?.runs(f, a) ?? textRuns(a, b, () => this.me), this.me);
                this.#reviewCache.set(f, { base: a, now: b, version, review });
            }
            if (review.changes.length) out.set(f, review);
        }
        return out;
    });

    changes = $derived.by((): FileChange[] =>
        [...this.reviews].map(([file, r]) => ({
            file,
            add: r.add,
            del: r.del,
            kind: (!(file in this.base) && !(file in this.committed)) || this.base[file] === '' ? 'added' : this.files[file] === undefined ? 'deleted' : 'modified',
        })),
    );

    /** The tree's changes that have no lines (`TreeChange`), in the file list's order. */
    treeChanges = $derived.by((): TreeChange[] => {
        const out: TreeChange[] = [];
        for (const [path, sha] of this.otherTree) if (this.committed[path] !== sha) out.push({ path, kind: 'added', sha });
        // A text file that went is a change of lines (`reviews`).
        for (const [path, sha] of Object.entries(this.committed))
            if (!this.otherTree.has(path) && !(path in this.files) && !(path in this.base)) out.push({ path, kind: 'deleted', sha });
        // An empty file committed empty is no change, whoever opened it.
        for (const path of this.order) if (this.files[path] === '' && !(path in this.base) && !(path in this.committed)) out.push({ path, kind: 'added', sha: null });
        return out.toSorted((a, b) => sortPaths(a.path, b.path));
    });

    // --- the commit selection --------------------------------------------------------------------------------------------

    /** Ids (`Change.keys`) of changes left out of the next commit. A change is left out when any of its keys is: its
     *  keys grow as people keep typing in it, and a change that grew into one left out is left out too. */
    #excluded = new Set<string>();
    /** Keys seen in the last look at the changes: a change with none of them is new. */
    #known = new Set<string>();
    /** Whether everything was ticked at the last look: new changes join the selection only then. */
    #allIncluded = true;
    #selectionTick = $state(0);

    /** Per file with changes, per change: whether the next commit takes it. Everything is in at first; leaving changes
     *  out lasts until they are ticked again or committed, across opening and closing the review; a change that appears
     *  while everything is ticked is ticked, otherwise it is not. */
    included = $derived.by((): ReadonlyMap<string, readonly boolean[]> => {
        // Reads for Svelte to track: the read is the point, not its value.
        // oxlint-disable-next-line typescript/no-meaningless-void-operator
        void this.#selectionTick;
        const out = new Map<string, boolean[]>();
        const seen = new Set<string>();
        let all = true;
        for (const [f, r] of this.reviews) {
            out.set(
                f,
                r.changes.map(c => {
                    const isNew = !c.keys.some(k => this.#known.has(k));
                    const left = c.keys.some(k => this.#excluded.has(k)) || (isNew && !this.#allIncluded);
                    for (const k of c.keys) {
                        seen.add(k);
                        if (left) this.#excluded.add(k);
                    }
                    if (left) all = false;
                    return !left;
                }),
            );
        }
        this.#known = seen;
        for (const k of this.#excluded) if (!seen.has(k)) this.#excluded.delete(k);
        this.#allIncluded = all;
        return out;
    });

    /** Ticks (`on`) or unticks changes `which` of `file`. */
    setIncluded(file: string, which: readonly number[], on: boolean): void {
        const r = this.reviews.get(file);
        if (!r) return;
        for (const i of which) {
            for (const k of r.changes[i]?.keys ?? []) {
                if (on) this.#excluded.delete(k);
                else this.#excluded.add(k);
            }
        }
        // "Everything is ticked" is about the changes as they are now, for the next change to arrive.
        this.#allIncluded = [...this.reviews.values()].every(x => x.changes.every(c => !c.keys.some(k => this.#excluded.has(k))));
        this.#selectionTick++;
    }

    /** Ticks or unticks every change, or (with `person`) every change that person took part in. */
    setAllIncluded(on: boolean, person: string | null = null): void {
        for (const [f, r] of this.reviews)
            this.setIncluded(
                f,
                r.changes.filter(c => person === null || c.authors.includes(person)).map(c => c.index),
                on,
            );
    }

    /** How many changed lines the next commit takes. */
    selectedLines = $derived([...this.reviews].reduce((n, [f, r]) => n + r.changes.reduce((m, c, i) => m + (this.included.get(f)?.[i] ? c.add + c.del : 0), 0), 0));

    /** Puts changes `which` of `file` back as committed (all of the file's with null), for everyone in the room, and
     *  offers Undo, which puts the text back as it was if nobody changed it since. */
    revert(file: string, which: readonly number[] | null): void {
        const r = this.reviews.get(file);
        if (!r || this.readOnly) return;
        const before = this.files[file] ?? '';
        const after = revertedText(r, c => which === null || which.includes(c));
        this.#setText(file, after);
        this.lastRemoved = null;
        this.lastRevert = { file, before, after, key: Date.now() };
    }

    /** Puts the changed lines `rows` of `file` (indices into its review's rows) back as committed, line by line
     *  (`revertedLines`), for everyone in the room, and offers Undo as `revert` does. */
    revertLines(file: string, rows: readonly number[]): void {
        const r = this.reviews.get(file);
        if (!r || this.readOnly || rows.length === 0) return;
        const before = this.files[file] ?? '';
        const after = revertedLines(r, this.base[file] ?? '', before, new Set(rows));
        this.#setText(file, after);
        this.lastRemoved = null;
        this.lastRevert = { file, before, after, key: Date.now() };
    }

    /** The last revert, for its Undo; null once undone. */
    lastRevert = $state<{ file: string; before: string; after: string; key: number } | null>(null);

    undoRevert(): void {
        const u = this.lastRevert;
        this.lastRevert = null;
        if (!u || (this.files[u.file] ?? '') !== u.after) return;
        this.#setText(u.file, u.before);
    }

    #setText(file: string, text: string): void {
        const tree = this.tree;
        if (tree?.text(file)) this.source?.replace(file, text);
        // A deleted file comes back for everyone.
        else if (tree && !this.readOnly) tree.transact(() => tree.setText(file, text));
        else this.edit(file, text);
    }

    /** Every problem: the shown build's and the language servers', merged (notes included; the panel filters them). */
    problems = $derived.by((): Problem[] => {
        const reports: { source: ProblemSource; items: readonly Reported[] }[] = [{ source: 'build', items: this.shownBuild.diagnostics }];
        for (const [source, files] of Object.entries(this.languageProblems) as [ProblemSource, Record<string, readonly Reported[]>][])
            reports.push({ source, items: Object.values(files).flat() });
        return mergeProblems(reports, this.order, this.unread);
    });
    problemCounts = $derived(countProblems(this.problems));
    /** The shown build's errors: what the preview lists at its top. */
    buildErrors = $derived(this.problems.filter(p => p.severity === 'error' && p.sources.includes('build')));

    uncommitted = $derived(this.changes.reduce((n, c) => n + Math.max(c.add, c.del), 0) + this.treeChanges.length);
    defaultCommitMessage = $derived.by(() => {
        const files = [...this.changes.filter(c => this.included.get(c.file)?.some(Boolean)).map(c => c.file), ...this.treeChanges.map(c => c.path)];
        return files.length ? `Update ${[...new Set(files.map(short))].join(', ')}` : '';
    });
    currentBranch = $derived(this.branches[this.branch] ?? { name: this.branch, users: [], pr: null });
    pr = $derived(this.currentBranch.pr);
    head = $derived(this.commits[0] ?? { hash: '0000000', author: '', when: '', msg: '' });
    others = $derived(this.currentBranch.users.filter(u => u !== this.me));

    /** Threads of this branch: the room's, and the pull request's review threads when there is one. */
    visibleThreads = $derived(this.threads.filter(t => isShown(t.root) && (t.source !== 'github' || (t.branch === this.branch && this.pr !== null))));
    openCount = $derived(this.visibleThreads.filter(t => !t.root.resolved && !t.draft).length + this.suggestions.length);
    resolvedCount = $derived(this.visibleThreads.filter(t => t.root.resolved).length);

    /** The comments panel's items, in document order. */
    items = $derived.by(() => {
        // File (in the explorer's order), then line, then column.
        const pos = (file: string, line = 0, col = 0): readonly [number, number, number] => [this.order.indexOf(file), line, col];
        const threads = this.visibleThreads
            .filter(t => this.commentFilter === 'all' || (this.commentFilter === 'github' ? t.source === 'github' : t.source === 'team'))
            .filter(t => this.showResolved || !t.root.resolved || t.id === this.activeThread)
            .map(t => ({ kind: 'thread' as const, id: t.id, file: t.file, thread: t, pos: pos(t.file, this.anchors[t.id]?.startLine, this.anchors[t.id]?.startColumn) }));
        const suggs =
            this.commentFilter === 'github'
                ? []
                : this.suggestions.map(s => ({ kind: 'suggestion' as const, id: s.id, file: s.file, suggestion: s, pos: pos(s.file, s.line, s.col) }));
        return [...threads, ...suggs].toSorted((a, b) => a.pos[0] - b.pos[0] || a.pos[1] - b.pos[1] || a.pos[2] - b.pos[2]);
    });

    branchNames = $derived(Object.keys(this.branches));
    /** Whether the system asks for dark; the workbench keeps it current. */
    systemDark = $state(false);
    dark = $derived(this.theme === 'dark' || (this.theme === 'system' && this.systemDark));

    // --- actions -------------------------------------------------------------------------------------------------------

    flash(text: string): void {
        this.toast = { text, key: Date.now() };
        const key = this.toast.key;
        setTimeout(() => {
            if (this.toast?.key === key) this.toast = null;
        }, 3000);
    }

    edit(file: string, text: string): void {
        this.files[file] = text;
        this.#lastEdit = Date.now();
        // A failed build waiting to be shown waits for this pause in typing too.
        if (this.#settleTimer) this.#scheduleShow();
    }

    /** Takes a finished build. A build without errors shows at once (the errors go away as soon as they are fixed);
     *  one with errors shows only once typing has paused (`SETTLE_MS`), so the preview never flickers into its error
     *  state mid-word. Until then the previous build stays shown. */
    acceptBuild(b: BuildState): void {
        this.build = b;
        if (!b.diagnostics.some(d => d.severity === 'error') && b.ok) {
            clearTimeout(this.#settleTimer);
            this.#settleTimer = 0;
            this.shownBuild = b;
            return;
        }
        this.#scheduleShow();
    }

    #scheduleShow(): void {
        clearTimeout(this.#settleTimer);
        this.#settleTimer = window.setTimeout(
            () => {
                this.#settleTimer = 0;
                // A newer build is running: it will be accepted when it is done.
                if (this.build.status !== 'idle') return;
                this.shownBuild = this.build;
            },
            settleDelay(this.#lastEdit, Date.now()),
        );
    }

    /** Replaces what `source` reports for `file` (a language server's publishDiagnostics). */
    setLanguageProblems(source: ProblemSource, file: string, items: readonly Reported[]): void {
        this.languageProblems = { ...this.languageProblems, [source]: { ...this.languageProblems[source], [file]: items } };
    }

    /** Opens `file` in a tab and brings it to the front; a file of the tree not held yet is read (`read`). */
    openFile(file: string): void {
        if (!(file in this.files)) {
            // Opened by the user: a read that failed is tried again.
            this.#unreadWhy.delete(this.otherTree.get(file) ?? '');
            void this.read(file);
        }
        if (!this.tabs.includes(file)) this.tabs.push(file);
        this.activeFile = file;
    }

    closeTab(file: string): void {
        if (this.tabs.length === 1) return;
        const i = this.tabs.indexOf(file);
        if (i < 0) return;
        this.tabs.splice(i, 1);
        if (this.activeFile === file) this.activeFile = this.tabs[Math.min(i, this.tabs.length - 1)] ?? this.tabs[0] ?? file;
    }

    setCursor(c: Cursor, from: 'source' | 'preview' = 'source'): void {
        this.cursorFrom = from;
        this.cursor = c;
        if (this.root) this.lastRoot = this.root;
    }

    togglePanel(p: Panel): void {
        this.panel = this.panel === p ? null : p;
    }

    togglePopover(p: Exclude<Popover, null>): void {
        this.popover = this.popover === p ? null : p;
    }

    /** Commits every uncommitted change with the message typed, or the default one: through `backend` when the
     *  session is a repository's, else locally (the demo). A refused commit leaves everything uncommitted. */
    async commit(): Promise<void> {
        if ((!this.selectedLines && !this.treeChanges.length) || this.committing || this.readOnly) return;
        const msg = this.commitMessage.trim() || this.defaultCommitMessage;
        const files: CommittedFile[] = [];
        const ids = new Map<string, ReturnType<typeof committedText>['items']>();
        const people = new Set<string>();
        for (const [f, r] of this.reviews) {
            const inc = this.included.get(f) ?? [];
            if (!inc.some(Boolean)) continue;
            const c = committedText(r, i => inc[i] ?? false);
            // A deleted file with all of it in the commit is deleted, not left empty.
            if (this.files[f] === undefined && inc.every(Boolean)) files.push({ path: f, text: '', items: '', gone: true });
            else {
                files.push({ path: f, text: c.text, items: c.items?.encode() ?? '' });
                ids.set(f, c.items);
            }
            r.changes.forEach((ch, i) => inc[i] && ch.authors.forEach(a => people.add(a)));
        }
        people.delete(this.me);
        this.committing = true;
        try {
            const tree = this.treeChanges;
            for (const t of tree) {
                if (t.kind === 'deleted') files.push({ path: t.path, text: '', items: '', gone: true });
                else if (t.sha === null) files.push({ path: t.path, text: '', items: '' });
                else files.push({ path: t.path, text: '', items: '', bytes: await this.#blob(t.sha) });
            }
            const shas = new Map(await Promise.all(files.filter(c => !c.gone && !c.bytes).map(async c => [c.path, await gitBlobSha(new TextEncoder().encode(c.text))] as const)));
            // What is committed follows the commit only from the head's own list: a list still on its way (someone
            // else's commit) is read for the new head instead.
            const listed = this.#committedAt === this.head.hash;
            const hash = this.backend ? await this.backend.commit(msg, files, [...people]) : hex7();
            this.commits.unshift({ hash: hash.slice(0, 7), author: this.me, when: 'just now', msg });
            const base = { ...this.base };
            for (const c of files) {
                if (c.bytes) continue;
                if (c.gone) delete base[c.path];
                else base[c.path] = c.text;
            }
            this.base = base;
            if (listed) {
                const blobs = { ...this.committed };
                for (const c of files) if (c.gone) delete blobs[c.path];
                for (const [path, sha] of shas) blobs[path] = sha;
                for (const t of tree) if (t.kind === 'added' && t.sha !== null) blobs[t.path] = t.sha;
                this.committed = blobs;
                this.#committedAt = this.head.hash;
            }
            const added = tree.flatMap(t => (t.kind === 'added' && t.sha !== null ? [t.sha] : []));
            if (added.length) this.backend?.settled(added);
            for (const [f, items] of ids) this.source?.setBaseIds(f, items);
            this.commitMessage = '';
            this.popover = null;
            this.justCommitted = true;
            clearTimeout(this.justCommittedTimer);
            this.justCommittedTimer = setTimeout(() => (this.justCommitted = false), 2000);
        } catch (e) {
            this.flash(e instanceof Error ? e.message : 'Commit failed');
        } finally {
            this.committing = false;
        }
    }

    /** Someone else in the room committed: `hash` is the branch's head now and `files` are committed, each with the
     *  ids of its characters. Does nothing when `hash` is already the head (the room tells the one who committed too). */
    committedElsewhere(hash: string, files: readonly CommittedFile[]): void {
        if (this.commits[0]?.hash === hash.slice(0, 7)) return;
        this.commits.unshift({ hash: hash.slice(0, 7), author: '', when: 'just now', msg: '' });
        this.base = committedBase(this.base, files, this.files);
        this.source?.setBase(files);
    }

    /** The bytes of blob `sha` of the repository (a version of a file a merge shows, say): held, or read. Throws when it
     *  cannot be read, with why. */
    blobBytes(sha: string): Promise<Uint8Array> {
        return this.#blob(sha);
    }

    /** The bytes of blob `sha`: held, or read from the repository. */
    async #blob(sha: string): Promise<Uint8Array> {
        const held = this.#bytes.get(sha);
        if (held) return held;
        if (!this.backend) throw new Error('Not in this project');
        return this.backend.blob(sha, this.#sizes.get(sha));
    }

    /** Reads the tree's file `path`, which the session does not hold yet, from the repository: a text (`asText`) joins
     *  the session's texts (`SessionBackend.openText`), anything else its bytes. A file that cannot be read is in
     *  `unread` after. Does nothing for a file held or being read, or one not in the tree; nor, with `guess` (a document
     *  seems to name it), for one larger than `MAX_GUESS`. Never rejects. */
    read(path: string, { guess = false }: { readonly guess?: boolean } = {}): Promise<void> {
        const sha = this.otherTree.get(path);
        if (sha === undefined || path in this.files || this.#bytes.has(sha) || this.#unreadWhy.has(sha)) return Promise.resolve();
        if (guess && (this.#sizes.get(sha) ?? 0) > MAX_GUESS) return Promise.resolve();
        const backend = this.backend;
        if (backend === null) return Promise.resolve();
        const going = this.#reading.get(sha);
        if (going) return going;
        const run = (async (): Promise<void> => {
            try {
                const bytes = await backend.blob(sha, this.#sizes.get(sha));
                const text = asText(bytes);
                const tree = this.tree;
                if (text === null) this.#bytes.set(sha, bytes);
                // Only if the file is still there and still this blob: it may have gone or changed while it was read.
                else if (this.otherTree.get(path) !== sha) return;
                // Committed at this path: the room puts it in as committed, at the head (not while `committed` still
                // lists an older commit: read again once it lists the head). Moved or uploaded here: a new text file.
                else if (this.committed[path] === sha) {
                    if (this.#committedAt === this.head.hash) await backend.openText(path, sha, text);
                } else if (tree && !this.readOnly)
                    tree.transact(() => {
                        tree.take(path, undefined);
                        tree.setText(path, text);
                    });
                else this.#bytes.set(sha, bytes);
            } catch (e) {
                this.#unreadWhy.set(sha, e instanceof Error && e.message !== '' ? e.message : 'GitHub did not give it');
            } finally {
                this.#reading.delete(sha);
            }
        })();
        this.#reading.set(sha, run);
        return run;
    }

    /** TeX Live files the project's builds read that nothing fetched ahead (`SessionBackend.remember`): the preview
     *  fetches them together before its first build. */
    ahead: readonly string[] = $state.raw([]);

    /** Keeps `fetched`, the TeX Live files a build fetched one at a time, with the project, where it may. */
    rememberFetched(fetched: readonly string[]): void {
        const added = fetched.filter(p => !this.ahead.includes(p));
        if (added.length === 0 || this.readOnly) return;
        this.ahead = [...this.ahead, ...added];
        this.backend?.remember(added, []);
    }

    /** Reads the tree's files that `diagnostics`, a build's, say it could not find (`missingName`), looked up from the
     *  document's folder and the top. Returns null when there are none to read; else whether any of them came, once
     *  the reads are done (the build runs again when they come, going on from just before it looked for them).
     *  Never rejects. */
    readMissing(diagnostics: readonly Pick<Reported, 'message'>[]): Promise<boolean> | null {
        const index = new FileIndex(this.otherTree.keys());
        const bases = [folderOf(this.root), []];
        const reads: string[] = [];
        for (const d of diagnostics) {
            const name = missingName(d.message);
            if (name === null) continue;
            for (const path of lookUp(name, bases, index)) {
                const sha = this.otherTree.get(path) ?? '';
                if (!this.#bytes.has(sha) && !(path in this.unread)) reads.push(path);
            }
        }
        if (reads.length === 0) return null;
        if (!this.readOnly) this.backend?.remember([], reads);
        // A text that came is in the room's document at once, and in `files` once the editor took it.
        const came = (path: string): boolean => path in this.files || this.tree?.text(path) !== undefined || this.#bytes.has(this.otherTree.get(path) ?? '');
        return Promise.all(reads.map(path => this.read(path))).then(() => reads.some(came));
    }

    /** Takes `text` as the committed text of `path`, which the session has just come to hold as text (opened by
     *  `read`, here or by someone else). */
    opened(path: string, text: string): void {
        if (!(path in this.base)) this.base = { ...this.base, [path]: text };
    }

    /** Holds `text`, the committed text of `path`, as a text file here only: for a session that may not write to the
     *  room. */
    addText(path: string, text: string): void {
        this.files[path] = text;
        this.opened(path, text);
    }

    /** The contents of the tree's file at `path`, as they are now: a text file's text (uncommitted changes included),
     *  else its blob. Throws when it cannot be read. Precondition: `path` is a file of the tree. */
    async fileBytes(path: string): Promise<Uint8Array> {
        const text = this.files[path];
        if (text !== undefined) return new TextEncoder().encode(text);
        const sha = this.otherTree.get(path);
        if (sha === undefined) throw new Error(`${path} is not in the project`);
        return this.#blob(sha);
    }

    /** Puts `files` (from the user's computer) into the tree, for everyone: UTF-8 text without NUL bytes, up to 2 MB,
     *  becomes a text file; anything else up to 10 MB a file that is not text, stored in the repository first. A file
     *  already at a path is replaced. Files too large are left out and named in a toast. */
    async upload(files: readonly { readonly path: string; readonly bytes: Uint8Array }[]): Promise<void> {
        const tree = this.tree;
        if (!tree || this.readOnly) return;
        const tooLarge: string[] = [];
        const placed: [string, string][] = [];
        const texts: [string, string][] = [];
        try {
            for (const f of files) {
                const text = asText(f.bytes);
                if (text !== null) {
                    texts.push([f.path, text]);
                    continue;
                }
                if (f.bytes.length > MAX_FILE_UPLOAD) {
                    tooLarge.push(short(f.path));
                    continue;
                }
                const sha = this.backend ? await this.backend.upload(f.bytes) : await gitBlobSha(f.bytes);
                this.#bytes.set(sha, f.bytes);
                this.#sizes.set(sha, f.bytes.length);
                placed.push([f.path, sha]);
            }
        } catch (e) {
            this.flash(e instanceof Error ? `Upload failed: ${e.message}` : 'Upload failed');
        }
        tree.transact(() => {
            for (const [path, text] of texts) {
                const there = tree.text(path);
                if (there) this.source?.replace(path, text);
                else {
                    if (this.otherTree.has(path)) tree.take(path, this.committed[path]);
                    tree.setText(path, text);
                }
            }
            for (const [path, sha] of placed) {
                if (tree.text(path)) tree.dropText(path, path in this.base);
                tree.put(path, sha, this.committed[path]);
            }
        });
        this.#pruneFolders();
        if (tooLarge.length) this.flash(`Over 10 MB: ${tooLarge.join(', ')}`);
    }

    /** The commit `committed` lists, its first 7 digits: the head's (`head.hash`) unless a newer list is on its way. */
    get committedAt(): string {
        return this.#committedAt;
    }

    /** Takes `files`, the branch's files at `commit` as GitHub lists them (after someone else's commit, or a merge), as
     *  committed. */
    setCommitted(commit: string, files: readonly { readonly path: string; readonly sha: string; readonly size: number }[]): void {
        for (const f of files) this.#sizes.set(f.sha, f.size);
        this.committed = Object.fromEntries(files.map(f => [f.path, f.sha]));
        this.#committedAt = commit.slice(0, 7);
    }

    // --- the file tree ---------------------------------------------------------------------------------------------------

    /** Every file and empty folder of the tree, the latter ending in `/`, in the file list's order. */
    entries = $derived.by(() => {
        const paths = [...this.order, ...this.otherTree.keys()];
        const held = new Set(paths.flatMap(p => [p, ...parentsOf(p)]));
        const empty = this.folders.filter(f => !held.has(f)).map(f => `${f}/`);
        return [...new Set([...paths, ...empty])].toSorted(sortPaths);
    });

    /** Whether the tree can be changed here: by someone who may write, in a session with the room's documents. */
    get canChangeTree(): boolean {
        return !this.readOnly && this.tree !== null;
    }

    /** Makes an empty text file at `path` for everyone, and opens it. Precondition: nothing is at `path` and no file is
     *  at a folder on its way (`nameProblem`). */
    createFile(path: string): void {
        const tree = this.tree;
        if (!tree || this.readOnly) return;
        tree.transact(() => tree.setText(path, ''));
        this.folders = this.folders.filter(f => !within(path, f));
        this.openFile(path);
    }

    /** Makes an empty folder at `path`, here only until a file is put in it. Precondition: as `createFile`'s. */
    createFolder(path: string): void {
        if (!this.canChangeTree) return;
        this.folders = [...this.folders.filter(f => !within(path, f)), path];
    }

    /** Moves each `[from, to]` of `moves` (files of the tree, and empty folders ending in `/`) for everyone: open tabs,
     *  comments and the pinned document go along. A text file keeps its shared text: edits others make to it meanwhile,
     *  online or not, land at its new path; a folder left empty stays (`emptiedBy`). Precondition: no `to` is a path
     *  of the tree that stays (`moveInto`). */
    move(moves: readonly (readonly [string, string])[]): void {
        const tree = this.tree;
        if (!tree || this.readOnly || moves.length === 0) return;
        this.#pruneFolders();
        // A folder whose last file moves out stays, empty.
        const emptied = emptiedBy(moves, this.entries);
        const to = new Map(moves);
        const other = this.otherTree;
        tree.transact(() => {
            for (const [from, dest] of moves) {
                if (tree.text(from)) {
                    tree.moveText(from, dest, from in this.base);
                    continue;
                }
                const sha = other.get(from);
                if (sha === undefined) continue;
                tree.take(from, this.committed[from]);
                tree.put(dest, sha, this.committed[dest]);
            }
        });
        const folders = new Map(moves.filter(([f]) => f.endsWith('/')).map(([f, d]) => [f.slice(0, -1), d.slice(0, -1)]));
        this.folders = [...this.folders.map(f => folders.get(f) ?? f), ...emptied];
        this.#follow(f => to.get(f));
    }

    /** Deletes `paths` (files of the tree, and empty folders ending in `/`) for everyone, and offers Undo, which puts
     *  them back. */
    remove(paths: readonly string[]): void {
        const tree = this.tree;
        if (!tree || this.readOnly || paths.length === 0) return;
        this.#pruneFolders();
        const other = this.otherTree;
        const texts: [string, string][] = [];
        const blobs: [string, string][] = [];
        tree.transact(() => {
            for (const path of paths) {
                const text = tree.text(path);
                if (text) {
                    texts.push([path, text.toJSON()]);
                    tree.dropText(path, path in this.base);
                    continue;
                }
                const sha = other.get(path);
                if (sha === undefined) continue;
                blobs.push([path, sha]);
                tree.take(path, this.committed[path]);
            }
        });
        const emptied = new Set(paths.filter(p => p.endsWith('/')).map(p => p.slice(0, -1)));
        const folders = this.folders.filter(f => emptied.has(f));
        this.folders = this.folders.filter(f => !emptied.has(f));
        const gone = new Set(paths);
        this.#follow(f => (gone.has(f) ? null : undefined));
        this.lastRevert = null;
        this.lastRemoved = { texts, blobs, folders, key: Date.now() };
    }

    /** Puts a change of `treeChanges` back as committed, for everyone. */
    revertTree(c: TreeChange): void {
        const tree = this.tree;
        if (!tree || this.readOnly) return;
        const committed = this.committed[c.path];
        tree.transact(() => {
            if (c.sha === null) tree.dropText(c.path, false);
            else if (c.kind === 'deleted' || committed !== undefined) tree.put(c.path, committed ?? c.sha, committed);
            else tree.take(c.path, undefined);
        });
    }

    /** The last deletion of files, for its Undo; null once undone. */
    lastRemoved = $state<{ texts: readonly [string, string][]; blobs: readonly [string, string][]; folders: readonly string[]; key: number } | null>(null);

    /** Puts back what the last deletion took, where nothing has taken its place since. */
    undoRemove(): void {
        const u = this.lastRemoved;
        const tree = this.tree;
        this.lastRemoved = null;
        if (!u || !tree) return;
        const taken = new Set(this.entries);
        tree.transact(() => {
            for (const [path, text] of u.texts) if (!taken.has(path)) tree.setText(path, text);
            for (const [path, sha] of u.blobs) if (!taken.has(path)) tree.put(path, sha, this.committed[path]);
        });
        this.folders = [...this.folders, ...u.folders];
        const first = u.texts[0]?.[0];
        if (first !== undefined && first in this.files) this.openFile(first);
    }

    /** Forgets the folders made here that hold something now. */
    #pruneFolders(): void {
        const empty = new Set(this.entries);
        this.folders = this.folders.filter(f => empty.has(`${f}/`));
    }

    /** A file of the session went (`move`, `remove`, or someone else did either): it is no longer held, nor open. */
    dropped(file: string): void {
        delete this.files[file];
        this.#follow(f => (f === file ? null : undefined));
    }

    /** Points what names files at the files' new paths: `where` gives a file's new path, null when it went, undefined
     *  when it stays. */
    #follow(where: (file: string) => string | null | undefined): void {
        const tabs = this.tabs.flatMap(t => {
            const w = where(t);
            return w === null ? [] : [w ?? t];
        });
        const active = where(this.activeFile);
        if (active === null) {
            const i = this.tabs.indexOf(this.activeFile);
            this.activeFile = tabs[Math.min(Math.max(i, 0), tabs.length - 1)] ?? this.order.find(f => where(f) !== null) ?? '';
        } else if (active !== undefined) this.activeFile = active;
        if (tabs.length === 0 && this.activeFile !== '') tabs.push(this.activeFile);
        if (tabs.join('\n') !== this.tabs.join('\n')) this.tabs = tabs;
        const cursor = where(this.cursor.file);
        if (cursor) this.cursor = { ...this.cursor, file: cursor };
        else if (cursor === null) this.cursor = { file: this.activeFile, line: 1, col: 1 };
        if (this.pinnedRoot !== null) {
            const pin = where(this.pinnedRoot);
            if (pin !== undefined) this.pinnedRoot = pin;
        }
        if (this.threads.some(t => typeof where(t.file) === 'string'))
            this.threads = this.threads.map(t => {
                const w = where(t.file);
                return typeof w === 'string' ? { ...t, file: w } : t;
            });
    }

    // --- the branch moving on GitHub -----------------------------------------------------------------------------------

    /** Where the branch went on GitHub, when it is not the session's head any more; null while it is. */
    upstream = $state<Upstream | null>(null);
    /** The merge of `upstream` into the session, from the moment it is asked for until it is applied; kept while its
     *  window is closed, so that what was decided stays. */
    merge = $state.raw<MergePlan | null>(null);
    /** Whether the merge window is open. */
    mergeOpen = $state(false);
    /** Whether the merge is being read from GitHub, or applied. */
    updating = $state(false);

    /** Opens the merge window: on the merge under way, or on a new one of `upstream`, read from GitHub first. */
    async openMerge(): Promise<void> {
        if (this.merge) {
            this.mergeOpen = true;
            return;
        }
        if (!this.upstream || !this.backend || this.updating || this.readOnly) return;
        this.updating = true;
        try {
            this.merge = await this.backend.prepareMerge();
            this.mergeOpen = true;
        } catch (e) {
            this.flash(e instanceof Error ? e.message : 'Could not read the branch');
        } finally {
            this.updating = false;
        }
    }

    /** Applies the merge, once every file of it is decided, and closes its window. */
    async applyMerge(): Promise<void> {
        const plan = this.merge;
        if (!plan || plan.left > 0 || !this.backend || this.updating) return;
        this.updating = true;
        try {
            await this.backend.applyMerge(plan);
            this.merge = null;
            this.mergeOpen = false;
        } catch (e) {
            this.flash(e instanceof Error ? e.message : 'Could not apply the merge');
        } finally {
            this.updating = false;
        }
    }

    /** Drops the merge under way, and what was decided in it. */
    discardMerge(): void {
        this.merge = null;
        this.mergeOpen = false;
    }

    /** The branch is at `upstream` on GitHub now (null: at the session's head). A newer push keeps the merge under way
     *  (applied, it leaves the newer commits to merge next); the session's head moving away from where the merge
     *  started (someone else in the room applied one) drops it, and says so. */
    setUpstream(upstream: Upstream | null, head: string): void {
        this.upstream = upstream;
        if (this.merge && this.merge.from !== head && !this.updating) {
            this.merge = null;
            this.mergeOpen = false;
            this.flash('Someone else merged the branch');
        }
    }

    /** Makes `user` known to the session, unless someone with their id already is. */
    meet(user: User): void {
        if (!(user.id in this.users)) this.users[user.id] = user;
    }

    private justCommittedTimer: ReturnType<typeof setTimeout> | undefined;

    /** Where commits go for a repository's session; null in the demo. */
    backend: SessionBackend | null = null;
    committing = $state(false);

    switchBranch(name: string): void {
        this.branch = name;
        this.popover = null;
        this.flash(`On ${name}`);
    }

    newBranch(name: string): void {
        if (!name || this.branches[name]) return;
        this.branches[name] = { name, users: [this.me], pr: null };
        this.switchBranch(name);
    }

    /** Starts a draft thread on `quote` in `file`, makes it current, and opens the Comments panel on it when `panel`
     *  (else it is written elsewhere, as in the box under the editor's selection). Returns its id. The editor tracks the
     *  draft's text through edits, so `post` puts the thread where that text is then. */
    startThread(file: string, quote: string, range: Thread['range'], { panel }: { readonly panel: boolean }): string {
        const id = `n${crypto.randomUUID()}`;
        const q = quote.length > 80 ? `${quote.slice(0, 80)}…` : quote;
        this.threads.push({
            id,
            source: 'team',
            file,
            quote: q,
            ...(range ? { range } : {}),
            draft: true,
            root: { id: `${id}r`, author: this.me, when: 'now', resolved: false, body: '', replies: [] },
        });
        this.activeThread = id;
        if (panel) this.panel = 'comments';
        return id;
    }

    /** Adds a posted team thread on `quote` in `file` with `body` as its first comment, and makes it current. */
    comment(file: string, quote: string, range: Thread['range'], body: string): void {
        const id = `n${crypto.randomUUID()}`;
        const q = quote.length > 80 ? `${quote.slice(0, 80)}…` : quote;
        this.threads.push({
            id,
            source: 'team',
            branch: this.branch,
            file,
            quote: q,
            ...(range ? { range } : {}),
            root: { id: `${id}r`, author: this.me, when: 'now', resolved: false, body, replies: [] },
        });
        this.activeThread = id;
    }

    private updateThread(id: string, fn: (t: Thread) => Thread): void {
        const i = this.threads.findIndex(t => t.id === id);
        const t = this.threads[i];
        if (t) this.threads[i] = fn(t);
    }

    resolve(threadId: string, commentId: string, resolved: boolean): void {
        this.updateThread(threadId, t => ({ ...t, root: setResolved(t.root, commentId, resolved) }));
    }

    reply(threadId: string, commentId: string, body: string): void {
        this.updateThread(threadId, t => ({
            ...t,
            root: addReply(t.root, commentId, { id: crypto.randomUUID(), author: this.me, when: 'now', resolved: false, body, replies: [] }),
        }));
    }

    /** Replaces the text of my comment `commentId` with `body` (Markdown). Requires: the comment is mine. */
    editComment(threadId: string, commentId: string, body: string): void {
        this.updateThread(threadId, t => ({ ...t, root: withEdited(t.root, commentId, body, 'now') }));
    }

    /** Deletes my comment `commentId`. With replies it stays as "Deleted comment" above them; a thread with nothing
     *  left to show goes, with its mark. Requires: the comment is mine. */
    deleteComment(threadId: string, commentId: string): void {
        this.updateThread(threadId, t => ({ ...t, root: withDeleted(t.root, commentId) }));
        const t = this.threads.find(x => x.id === threadId);
        if (t && !isShown(t.root)) {
            this.threads = this.threads.filter(x => x.id !== threadId);
            if (this.activeThread === threadId) this.activeThread = null;
        }
    }

    /** Toggles my `emoji` reaction on comment `commentId`: adds it, or takes it back when I had reacted with it.
     *  Requires: `emoji` is one the thread offers (`reactionsFor`). */
    react(threadId: string, commentId: string, emoji: string): void {
        this.updateThread(threadId, t => ({ ...t, root: withReaction(t.root, commentId, emoji, this.me) }));
    }

    /** Assigns thread `threadId` to `user`, or to no one (null). */
    assign(threadId: string, user: string | null): void {
        this.updateThread(threadId, ({ assignee: _, ...t }) => (user === null ? t : { ...t, assignee: user }));
    }

    /** Posts draft `threadId` with `body` as its first comment, as a team note or (`target` 'github') to the pull
     *  request's review. The thread is on its text where the editor has it now (`anchors`), which edits since the
     *  draft was started may have moved; with no anchor known, where the draft was started. Changes nothing unless the
     *  thread is still a draft (posted or cancelled already, from another composer). */
    post(threadId: string, body: string, target: 'team' | 'github'): void {
        const a = this.anchors[threadId];
        delete this.draftTexts[threadId];
        this.updateThread(threadId, t => {
            if (t.draft !== true) return t;
            const { draft: _, ...rest } = t;
            const range = a ? { startLineNumber: a.startLine, startColumn: a.startColumn, endLineNumber: a.endLine, endColumn: a.endColumn } : t.range;
            return { ...rest, ...(range ? { range } : {}), source: target, branch: this.branch, root: { ...t.root, body } };
        });
    }

    /** Drops draft `threadId` and what was typed for it; a thread already posted stays. */
    cancelDraft(threadId: string): void {
        delete this.draftTexts[threadId];
        if (!this.threads.some(t => t.id === threadId && t.draft === true)) return;
        this.threads = this.threads.filter(t => t.id !== threadId);
        if (this.activeThread === threadId) this.activeThread = null;
    }

    /** The replacement a comment offers, or null. */
    replacementOf(threadId: string, commentId: string): string | null {
        const t = this.threads.find(x => x.id === threadId);
        return (t && findComment(t.root, commentId)?.replacement) ?? null;
    }

    /** After the editor applied a comment's replacement: the thread's quote is the new text, the comment resolved. */
    replacementAccepted(threadId: string, commentId: string, text: string): void {
        this.updateThread(threadId, t => ({ ...t, quote: text, root: setResolved(t.root, commentId, true) }));
    }

    /** Zooms the preview `steps` multiples of `step` (a scale, such as 0.1 for 10%) in, or out when negative: to the
     *  next multiple of `step` from the scale it shows or is headed to, then on by whole steps, within `MIN_SCALE` to
     *  `MAX_SCALE`. Precondition: `step` > 0. */
    zoomStep(steps: number, step: number): void {
        if (steps === 0) return;
        const from = (typeof this.zoom === 'number' ? this.zoom : this.scale) / step;
        // A scale a hair off a multiple (from floating point) counts as that multiple.
        const near = Math.round(from);
        const at = Math.abs(from - near) < 1e-6 ? near : from;
        const to = steps > 0 ? Math.floor(at) + steps : Math.ceil(at) + steps;
        this.zoomTo(Math.round(to * step * 1e4) / 1e4);
    }

    /** The preview's zoom: a fit, or a scale kept within `MIN_SCALE` to `MAX_SCALE`. */
    zoomTo(zoom: Zoom): void {
        this.zoom = typeof zoom === 'number' ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, zoom)) : zoom;
    }
}

import type { FileToMerge, Resolved, ResolvedBlob, TreeFile } from '#lib/project/pull.ts';
import { changesOf, resolved, takeAll, type Change, type Side } from './state.ts';

/** How the branch's new head stands to the session's head: `ahead` (commits on top of it), `behind` (the branch was
 *  reset to an older commit) or `diverged` (its history was rewritten). */
export type UpstreamStatus = 'ahead' | 'behind' | 'diverged';

/** The branch moved on GitHub since the session's head: to `commit`, as `status` says. */
export interface Upstream {
    readonly commit: string;
    readonly status: UpstreamStatus;
}

/** One file of a merge, as the merge window shows it: the three texts it starts from, its changes and what became of
 *  each, and the result as it stands. The result's text is the merge editor's; it reports every change here. */
export class MergeFile {
    readonly path: string;
    /** Where the new head moved the file from, when it did. */
    readonly from: string | null;
    /** Whether the file is not text on some side: its texts are blob SHAs then. */
    readonly binary: boolean;
    readonly base: string | null;
    readonly incoming: string | null;
    readonly mine: string | null;
    /** Each text split at `\n` (an absent file as one empty line). */
    readonly lines: { readonly base: readonly string[]; readonly incoming: readonly string[]; readonly mine: readonly string[] };
    changes = $state.raw<Change[]>([]);
    /** The result's text now. */
    result = $state('');
    /** The side the whole file was taken from, until the result is changed otherwise; null when it was not. */
    whole = $state<Side | null>(null);
    /** How many changes wait for a decision. */
    left = $derived(this.changes.filter(c => !resolved(c)).length);
    /** How many of those are conflicts. */
    conflicts = $derived(this.changes.filter(c => c.conflict && !resolved(c)).length);
    /** Whether the file is only taken whole, not merged by lines: a file that is not text, or one moved with no line
     *  changed. Every other file is merged by lines, a side that lacks it reading as empty; it may be taken whole too. */
    readonly entire: boolean;
    /** Whether the file is decided: every change, or the whole file. */
    get done(): boolean {
        return this.whole !== null || (!this.entire && this.left === 0);
    }

    constructor(f: FileToMerge) {
        this.path = f.path;
        this.from = f.from;
        this.binary = f.binary;
        this.base = f.base;
        this.incoming = f.incoming;
        this.mine = f.mine;
        this.lines = { base: (f.base ?? '').split('\n'), incoming: (f.incoming ?? '').split('\n'), mine: (f.mine ?? '').split('\n') };
        this.changes = f.binary ? [] : changesOf(this.lines.base, this.lines.incoming, this.lines.mine);
        this.result = f.base ?? '';
        this.entire = f.binary || this.changes.length === 0;
    }

    /** How the file changed on a side, as the file list's letter says it: added, deleted or modified there. */
    kind(side: Side): 'added' | 'deleted' | 'modified' | 'moved' | null {
        const now = this[side];
        if (side === 'incoming' && this.from !== null) return 'moved';
        if (now === this.base) return null;
        if (this.base === null) return 'added';
        return now === null ? 'deleted' : 'modified';
    }

    /** Takes the whole file from `side`, without a merge editor (one that shows the file has its own `takeAll`). */
    takeWhole(side: Side): void {
        this.changes = takeAll(this.changes, side);
        this.whole = side;
        this.result = this[side] ?? '';
    }

    /** The file as decided: the result's text, or null when the file goes: taken whole from a side that lacks it, or
     *  left empty with a side that lacks it taken. */
    resolvedText(): string | null {
        if (this.whole !== null && this[this.whole] === null) return null;
        // A side that lacks the file is taken when its part of a change is, or when the other side's is left out.
        const gone = (side: Side): boolean =>
            this[side] === null &&
            this.changes.some(c => c.sides[side] === 'applied' || (c.sides[side] === 'none' && c.sides[side === 'mine' ? 'incoming' : 'mine'] === 'ignored'));
        if (this.result === '' && (gone('incoming') || gone('mine'))) return null;
        return this.result;
    }

    /** The file as decided, where it ends up: a moved file at its new path when the move is taken (whole from incoming,
     *  or merged by lines), else at its old one. Precondition: `done`. */
    resolve(): { texts: Resolved[]; blobs: ResolvedBlob[] } {
        const moved = this.from !== null && this.whole !== 'mine';
        const at = moved ? this.path : (this.from ?? this.path);
        const value = this.whole !== null ? this[this.whole] : this.resolvedText();
        const left = this.from !== null ? (moved ? this.from : this.path) : null;
        if (this.binary) return { texts: [], blobs: [{ path: at, sha: value }, ...(left === null ? [] : [{ path: left, sha: null }])] };
        if (moved) return { texts: [{ path: at, from: this.from, text: value }], blobs: [] };
        return { texts: [{ path: at, from: null, text: value }, ...(left === null ? [] : [{ path: left, from: null, text: null }])], blobs: [] };
    }
}

/** A merge of the branch's new head into the session, from the moment the person asks for it until they apply it:
 *  where both start from, the files, and the session's text document as it was when the merge began (the merge is
 *  applied on top of that, so edits made meanwhile stay). */
export class MergePlan {
    /** The session's head the merge starts from. */
    readonly from: string;
    readonly to: string;
    readonly status: UpstreamStatus;
    readonly files: readonly MergeFile[];
    /** The session's text document when the merge began, encoded. */
    readonly state: Uint8Array;
    /** The files only the session changed, that it keeps as they are (`mergeInput`). */
    readonly kept: readonly { readonly path: string; readonly file: TreeFile | null }[];
    /** The file the window shows. */
    current = $state('');
    /** Changes still waiting, in every file. */
    left = $derived.by(() => this.files.reduce((n, f) => n + (f.done ? 0 : Math.max(1, f.left)), 0));

    constructor(from: string, to: string, status: UpstreamStatus, files: readonly FileToMerge[], state: Uint8Array, kept: MergePlan['kept'] = []) {
        this.kept = kept;
        this.from = from;
        this.to = to;
        this.status = status;
        this.files = files.map(f => new MergeFile(f));
        this.state = state;
        this.current = this.files[0]?.path ?? '';
    }

    /** The file of the merge at `path`; undefined when the merge has none there. */
    file(path: string): MergeFile | undefined {
        return this.files.find(f => f.path === path);
    }

    /** Every file as decided, and the files the session keeps; only once every file is (`left` is 0). */
    resolved(): { texts: Resolved[]; blobs: ResolvedBlob[] } {
        const texts: Resolved[] = [];
        const blobs: ResolvedBlob[] = [];
        for (const f of this.files) {
            const r = f.resolve();
            texts.push(...r.texts);
            blobs.push(...r.blobs);
        }
        for (const k of this.kept) {
            if (k.file === null || k.file.text === null) blobs.push({ path: k.path, sha: k.file?.sha ?? null });
            else texts.push({ path: k.path, from: null, text: k.file.text });
        }
        return { texts, blobs };
    }

    /** The text the new head has at `path`, as the merge read it: undefined when it did not, or the file is not text. */
    incomingText(path: string): string | undefined {
        const f = this.files.find(x => x.path === path && !x.binary);
        return f?.incoming ?? undefined;
    }
}

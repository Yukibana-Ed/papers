import type { BaseFile } from '@yukibana/papers-room-protocol';
import * as Y from 'yjs';
import { regions } from '#lib/model/merge.ts';
import { GONE, PATHS, PLACED, displayPaths } from '#lib/room/tree.svelte.ts';

/** Makes `text` read `to`, as one change spanning where they differ. */
export function setText(text: Y.Text, to: string): void {
    const from = text.toJSON();
    let start = 0;
    while (start < from.length && start < to.length && from[start] === to[start]) start++;
    let end = 0;
    while (end < from.length - start && end < to.length - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end++;
    if (from.length - start - end > 0) text.delete(start, from.length - start - end);
    if (to.length - start - end > 0) text.insert(start, to.slice(start, to.length - end));
}

/** Makes `text` read `to`, changing only the lines that differ, each run of them as its own change: lines nobody
 *  changed keep their characters, so concurrent edits elsewhere in the text survive the change. */
export function setLines(text: Y.Text, to: string): void {
    const from = text.toJSON();
    if (from === to) return;
    const a = from.split('\n');
    const b = to.split('\n');
    // Where each line of `from` starts, and where one after the last would.
    const at: number[] = [];
    let offset = 0;
    for (const line of a) {
        at.push(offset);
        offset += line.length + 1;
    }
    at.push(offset);
    // Last first, so that each run's offsets are still where `from` had them.
    for (const r of regions(a, b, a).toReversed()) {
        const old = a.slice(r.base.start, r.base.end);
        const lines = b.slice(r.a.start, r.a.end);
        if (r.base.end < a.length) {
            // A run before the last line: whole lines, each with its line break.
            const start = at[r.base.start] ?? 0;
            text.delete(
                start,
                old.reduce((n, l) => n + l.length + 1, 0),
            );
            if (lines.length) text.insert(start, `${lines.join('\n')}\n`);
        } else if (r.base.start === 0) {
            // The whole text.
            text.delete(0, from.length);
            text.insert(0, lines.join('\n'));
        } else {
            // A run at the end: with the line break before it, which is the previous line's.
            const start = (at[r.base.start] ?? 0) - 1;
            text.delete(start, from.length - start);
            if (lines.length) text.insert(start, `\n${lines.join('\n')}`);
        }
    }
}

/** A text file of a merge as the person decided it: its text at `path`, or null when the file goes from there; with
 *  `from`, the session's file there moves to `path` (the new head moved it). */
export interface Resolved {
    readonly path: string;
    readonly from: string | null;
    readonly text: string | null;
}

/** A file that is not text, as a merge decided it: the blob at `path`, or null when the file goes from there. */
export interface ResolvedBlob {
    readonly path: string;
    readonly sha: string | null;
}

/** A file of a tree as a merge reads it: its blob SHA, and its text, or null when it is not text. */
export interface TreeFile {
    readonly sha: string;
    readonly text: string | null;
}

/** What `mergedUpdate` makes: the update, and the paths of the session's text files after it. */
export interface MergedUpdate {
    readonly update: Uint8Array;
    readonly held: ReadonlySet<string>;
}

/** The Yjs update that makes the session document `state` (an encoded state of the session's text document, as it was
 *  when the merge began) hold what the merge decided, made on a copy of `state`, so that applied to the session now it
 *  keeps whatever was typed since. `after(path)` is the branch's file at the new head.
 *
 *  A text file the session holds (`held`, by path) is changed in place: changed lines keep their unchanged lines'
 *  characters, a move keeps the shared text and changes only its path, and a file with a null text leaves. Any other file
 *  follows the new head as the session lists it (not read until opened): nothing is written for it unless the decision
 *  differs from the new head, and then a text joins the session's texts, and a file that goes, or a blob that differs,
 *  is put in the tree (`GONE`, `PLACED`). Promises: a file whose decision is the new head's needs nothing from the
 *  session but the new head. */
export function mergedUpdate(
    state: Uint8Array,
    texts: readonly Resolved[],
    blobs: readonly ResolvedBlob[],
    held: (path: string) => boolean,
    after: (path: string) => TreeFile | undefined,
): MergedUpdate {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, state);
    const before = Y.encodeStateVector(copy);
    const map = copy.getMap<Y.Text>('files');
    const paths = copy.getMap<string>(PATHS);
    const gone = copy.getMap<string>(GONE);
    const placed = copy.getMap<string>(PLACED);
    copy.transact(() => {
        // A file is found at the path it is shown at; one renamed in the session also by its key, its committed path.
        const keys = new Map([...displayPaths(map, paths)].map(([key, path]) => [path, key]));
        const keyOf = (path: string): string | undefined => keys.get(path) ?? (map.has(path) ? path : undefined);
        const add = (path: string, text: string): void => {
            let fresh = path;
            for (let n = 2; map.has(fresh); n++) fresh = `${path}#${n}`;
            map.set(fresh, new Y.Text(text));
            if (fresh !== path) paths.set(fresh, path);
            gone.delete(path);
        };
        for (const f of texts) {
            const key = keyOf(f.from ?? f.path);
            const now = key === undefined ? undefined : map.get(key);
            if (key !== undefined && now && f.from !== null && f.text !== null) {
                // Moved: the same shared text, at its new path.
                if (key === f.path) paths.delete(key);
                else paths.set(key, f.path);
                keys.set(f.path, key);
                setLines(now, f.text);
            } else if (key !== undefined && now) {
                if (f.text === null) {
                    map.delete(key);
                    paths.delete(key);
                } else setLines(now, f.text);
            } else if (held(f.path)) {
                if (f.text !== null) add(f.path, f.text);
            } else {
                // Not held: the new head's file, unless decided otherwise.
                const there = after(f.path);
                if (f.text === null) {
                    if (there) gone.set(f.path, there.sha);
                } else if (there?.text !== f.text) add(f.path, f.text);
            }
        }
        for (const f of blobs) {
            const there = after(f.path)?.sha;
            if (f.sha === (there ?? null)) {
                placed.delete(f.path);
                if (there !== undefined && gone.get(f.path) === there) gone.delete(f.path);
            } else if (f.sha === null) {
                placed.delete(f.path);
                if (there !== undefined) gone.set(f.path, there);
            } else placed.set(f.path, f.sha);
        }
    });
    return { update: Y.encodeStateAsUpdate(copy, before), held: new Set(displayPaths(map, paths).values()) };
}

/** The texts of the session document `doc` by path, as a merge reads them: each file at the path it is shown at, and a
 *  file renamed in the session also at its committed path (its key), where nothing else is shown, so that the branch's
 *  changes to that path land in it. */
export function sessionTexts(doc: Y.Doc): Map<string, string> {
    const map = doc.getMap<Y.Text>('files');
    const shown = displayPaths(map, doc.getMap<string>(PATHS));
    const out = new Map([...shown].map(([key, path]) => [path, map.get(key)?.toJSON() ?? '']));
    for (const [key, text] of map) if (!out.has(key)) out.set(key, text.toJSON());
    return out;
}

/** A file the branch's new head changed since the commit a merge starts from: its text there (`base`, null when it was
 *  not there), at the new head (`incoming`, null when it is gone), and in the session (`mine`, null when the session does
 *  not have it). With `from`, the new head moved the file there to `path`: `base` and `mine` are the file at `from`.
 *  A `binary` file is not text on some side: its `base`, `incoming` and `mine` are blob SHAs, and it is taken whole. */
export interface FileToMerge {
    readonly path: string;
    readonly from: string | null;
    readonly binary: boolean;
    readonly base: string | null;
    readonly incoming: string | null;
    readonly mine: string | null;
}

/** The files of a merge, ordered by `order`: each text file whose text at the new head (`incoming`, path → text) is not
 *  its text in `base` (path → text, at the commit both sides started from). A file of `base` the new head lacks is gone
 *  when `gone(path)` says so; otherwise the new head has it but it was not read, and it is left out. A file both lack, or
 *  has empty in one and lacks in the other, is not changed. `mine` is the session's files. */
export function filesToMerge(
    base: ReadonlyMap<string, string>,
    incoming: ReadonlyMap<string, string>,
    gone: (path: string) => boolean,
    mine: ReadonlyMap<string, string>,
    order: (a: string, b: string) => number,
): FileToMerge[] {
    const out: FileToMerge[] = [];
    for (const path of new Set([...base.keys(), ...incoming.keys()])) {
        const was = base.get(path) ?? null;
        const now = incoming.get(path) ?? (gone(path) ? null : undefined);
        if (now === undefined || (now ?? '') === (was ?? '')) continue;
        out.push({ path, from: null, binary: false, base: was, incoming: now, mine: mine.get(path) ?? null });
    }
    return out.toSorted((a, b) => order(a.path, b.path));
}

/** The files the session does not hold as text, as a merge takes them: `base`, `incoming` and `mine` are those files of
 *  the three sides (path → file). Returns the files the new head changed (`files`, as `filesToMerge` gives them; a file
 *  that is not text on some side is `binary`), and the files only the session changed (`kept`: what the session has
 *  there, null for none), which stay the session's after the merge. Precondition: the three maps hold no file the
 *  session holds as text. */
export function otherFilesToMerge(
    base: ReadonlyMap<string, TreeFile>,
    incoming: ReadonlyMap<string, TreeFile>,
    mine: ReadonlyMap<string, TreeFile>,
): { files: FileToMerge[]; kept: { path: string; file: TreeFile | null }[] } {
    const files: FileToMerge[] = [];
    const kept: { path: string; file: TreeFile | null }[] = [];
    for (const path of new Set([...base.keys(), ...incoming.keys(), ...mine.keys()])) {
        const sides = [base.get(path) ?? null, incoming.get(path) ?? null, mine.get(path) ?? null] as const;
        const [b, i, m] = sides;
        if (b?.sha === i?.sha) {
            if (m?.sha !== i?.sha) kept.push({ path, file: m });
            continue;
        }
        const binary = sides.some(f => f !== null && f.text === null);
        const value = (f: TreeFile | null): string | null => (f === null ? null : binary ? f.sha : f.text);
        files.push({ path, from: null, binary, base: value(b), incoming: value(i), mine: value(m) });
    }
    return { files, kept };
}

/** How alike two texts are, from 0 to 1: the lines they share (as many times as both have them) against all their
 *  lines, blank lines left out, as git's rename detection measures it, roughly. */
export function likeness(a: string, b: string): number {
    if (a === b) return 1;
    const la = a.split('\n').filter(l => l.trim() !== '');
    const lb = b.split('\n').filter(l => l.trim() !== '');
    if (la.length + lb.length === 0) return 1;
    const count = new Map<string, number>();
    for (const l of la) count.set(l, (count.get(l) ?? 0) + 1);
    let shared = 0;
    for (const l of lb) {
        const n = count.get(l) ?? 0;
        if (n > 0) {
            shared++;
            count.set(l, n - 1);
        }
    }
    return (2 * shared) / (la.length + lb.length);
}

/** How alike a file and its moved copy must be at least (`likeness`), as git's rename detection's default. */
export const MOVE_LIKENESS = 0.5;

/** `files` with each file the new head moved as one: a file it deleted that the session has untouched or changed, and a
 *  file it added that the session lacks, the same blob, or texts alike enough (`MOVE_LIKENESS`), become the file at the
 *  new path, `from` the old one. The most alike pairs are joined first; every other file is as it was. Keeps the order
 *  of `files`, a moved file where it was added. */
export function joinMoves(files: readonly FileToMerge[]): FileToMerge[] {
    const deleted = files.filter(f => f.from === null && f.base !== null && f.incoming === null);
    const added = files.filter(f => f.from === null && f.base === null && f.incoming !== null && f.mine === null);
    const pairs: { d: FileToMerge; a: FileToMerge; score: number }[] = [];
    for (const d of deleted)
        for (const a of added) {
            if (d.binary !== a.binary || d.base === null || a.incoming === null) continue;
            const score = d.binary ? (d.base === a.incoming ? 1 : 0) : likeness(d.base, a.incoming);
            if (score >= MOVE_LIKENESS) pairs.push({ d, a, score });
        }
    const moved = new Map<FileToMerge, FileToMerge>();
    const used = new Set<FileToMerge>();
    for (const { d, a } of pairs.toSorted((x, y) => y.score - x.score)) {
        if (used.has(d) || used.has(a)) continue;
        used.add(d);
        used.add(a);
        moved.set(a, { path: a.path, from: d.path, binary: d.binary, base: d.base, incoming: a.incoming, mine: d.mine });
    }
    return files.flatMap(f => (used.has(f) ? (moved.has(f) ? [moved.get(f) ?? f] : []) : [f]));
}

/** The committed state the room takes for the new head: each file whose text there (`incoming`: path → text and blob; a
 *  file of `committed` that is `gone` reads as empty) is not what the room has as committed (`committed`, path → text). */
export function committedAt(
    incoming: ReadonlyMap<string, { readonly text: string; readonly blob: string }>,
    gone: (path: string) => boolean,
    committed: Readonly<Record<string, string>>,
): BaseFile[] {
    const out: BaseFile[] = [];
    for (const path of new Set([...Object.keys(committed), ...incoming.keys()])) {
        const now = incoming.get(path) ?? (gone(path) ? { text: '', blob: '' } : undefined);
        if (now === undefined || now.text === committed[path]) continue;
        out.push({ path, blob: now.blob, text: now.text, items: '' });
    }
    return out;
}

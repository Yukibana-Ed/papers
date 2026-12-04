import type { BaseFile } from '@yukibana/papers-room-protocol';
import * as Y from 'yjs';
import { regions } from '#lib/model/merge.ts';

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

/** A file of a merge as the person decided it: its text, or null when the file goes. */
export interface Resolved {
    readonly path: string;
    readonly text: string | null;
}

/** The Yjs update that makes the session document `state` (an encoded state of the session's text document, as it was
 *  when the merge began) hold `files` (its `files` map: path → text): changed files keep their unchanged lines' characters,
 *  new files join, and files with a null text leave. Made on a copy of `state`, so that applied to the session now it
 *  keeps whatever was typed since. */
export function mergedUpdate(state: Uint8Array, files: readonly Resolved[]): Uint8Array {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, state);
    const before = Y.encodeStateVector(copy);
    const map = copy.getMap<Y.Text>('files');
    copy.transact(() => {
        for (const f of files) {
            const now = map.get(f.path);
            if (f.text === null) {
                if (now) map.delete(f.path);
            } else if (now) setLines(now, f.text);
            else map.set(f.path, new Y.Text(f.text));
        }
    });
    return Y.encodeStateAsUpdate(copy, before);
}

/** A file the branch's new head changed since the commit a merge starts from: its text there (`base`, null when it was
 *  not there), at the new head (`incoming`, null when it is gone), and in the session (`mine`, null when the session does
 *  not hold it). */
export interface FileToMerge {
    readonly path: string;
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
        out.push({ path, base: was, incoming: now, mine: mine.get(path) ?? null });
    }
    return out.toSorted((a, b) => order(a.path, b.path));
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

import type { FileContents } from '@yukibana/papers-frame-protocol';
import type { Answer, Probe, SnapshotKey } from './latex-lsp.ts';

/** What the frame tells the probe worker (latex-probe-worker.ts): `start` gives it the port to the LaTeX server's
 *  worker and the word it keeps the time its engine must be back by in (milliseconds since 1970, 0 while the engine is
 *  not running), which the frame watches; `files` the project's changes since the last (all of it, the first time) and
 *  the document's main file. */
export type ToProbeWorker =
    | { readonly type: 'start'; readonly port: MessagePort; readonly beat: SharedArrayBuffer }
    | { readonly type: 'files'; readonly changes: readonly (readonly [string, FileContents | null])[]; readonly root: string };

/** What the probe worker tells the frame: it sent a snapshot (`gated`), or it cannot run (`unavailable`). */
export type FromProbeWorker = { readonly type: 'gated' } | { readonly type: 'unavailable'; readonly detail: string };

/** From the probe worker to the server's: the snapshot of the document as it is now, and each probe's answer (null:
 *  not run, since an earlier call of the same command answered). */
export type FromProbes =
    | { readonly type: 'snapshot'; readonly dump: string; readonly key: SnapshotKey }
    | { readonly type: 'answer'; readonly key: string; readonly index: number; readonly answer: Answer | null };

/** From the server's worker to the probe worker: run `probes` from index `from` in the snapshot of key `key`, the calls
 *  of commands in `ok` excepted where they may be skipped (`L1`, `L2`). */
export interface ToProbes {
    readonly type: 'probe';
    readonly key: string;
    readonly probes: readonly Probe[];
    readonly from: number;
    readonly ok: readonly string[];
}

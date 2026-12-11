import type * as Y from 'yjs';

/** The kinds of files builds read that nothing fetched ahead: TeX Live files the engine fetched one at a time (paths
 *  from TeX Live's root), and project files read when a build looked for them. */
export type BuildReadKind = 'tex-live' | 'project';

/** How many paths of each kind are kept: the ones read longest ago go first. */
export const KEPT_READS = 2000;

/** What a project's builds read that nothing fetched ahead, kept in the room's review document so that a first build
 *  elsewhere fetches it all at once: one map per kind (`build-reads:<kind>`), path → when it was last added (epoch ms).
 *  Each path is its own entry, so two people adding at once both keep theirs. */
export class BuildReads {
    readonly #doc: Y.Doc;
    readonly #max: number;

    constructor(doc: Y.Doc, max = KEPT_READS) {
        this.#doc = doc;
        this.#max = max;
    }

    #map(kind: BuildReadKind): Y.Map<number> {
        return this.#doc.getMap<number>(`build-reads:${kind}`);
    }

    /** The paths of `kind`, those added longest ago first. Entries that are not times (others' words) are left out. */
    list(kind: BuildReadKind): string[] {
        return [...this.#map(kind)]
            .filter((e): e is [string, number] => typeof e[1] === 'number')
            .toSorted((a, b) => a[1] - b[1])
            .map(([path]) => path);
    }

    /** Adds `paths` of `kind` as read at `now`, and drops the oldest beyond the most kept, in one change. */
    add(kind: BuildReadKind, paths: readonly string[], now = Date.now()): void {
        if (paths.length === 0) return;
        const map = this.#map(kind);
        this.#doc.transact(() => {
            for (const path of paths) map.set(path, now);
            const all = this.list(kind);
            for (const path of all.slice(0, Math.max(0, all.length - this.#max))) map.delete(path);
        });
    }
}

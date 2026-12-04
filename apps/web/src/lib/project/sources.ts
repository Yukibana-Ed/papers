import { sortPaths } from '#lib/model/filetree.ts';
import type { ZipInput } from './zip.ts';

/** What `sourceFiles` reads of a session. */
export interface SourcesOf {
    readonly repo: { readonly name: string };
    readonly branch: string;
    /** The text files the session holds: path → text. */
    readonly files: Readonly<Record<string, string>>;
    readonly assets: Readonly<Record<string, Uint8Array>>;
    /** The tree's other files: path → blob SHA. */
    readonly otherTree: ReadonlyMap<string, string>;
}

/** The name of the sources' archive and of its one folder: `<repository>-<branch>`, as GitHub names its own, with
 *  each `/` of the branch a `-`. */
export function sourcesName(s: Pick<SourcesOf, 'repo' | 'branch'>): string {
    return `${s.repo.name}-${s.branch.replaceAll('/', '-')}`;
}

/** Every file of the project for the sources' archive, under the folder `folder`, in the file list's order: the text
 *  files as they are now (uncommitted changes included), build inputs as loaded, and the tree's other files through
 *  `read` (by blob SHA). Without `read` (a project of no repository) those are left out: every file of such a project
 *  is held. */
export function sourceFiles(s: SourcesOf, folder: string, read: ((sha: string) => Promise<Uint8Array>) | null): ZipInput[] {
    const enc = new TextEncoder();
    const paths = [...new Set([...Object.keys(s.files), ...s.otherTree.keys()])].toSorted(sortPaths);
    const out: ZipInput[] = [];
    for (const path of paths) {
        const text = s.files[path];
        const asset = s.assets[path];
        const sha = s.otherTree.get(path);
        const name = `${folder}/${path}`;
        if (text !== undefined) out.push({ path: name, bytes: () => enc.encode(text) });
        else if (asset !== undefined) out.push({ path: name, bytes: () => asset });
        else if (read !== null && sha !== undefined) out.push({ path: name, bytes: () => read(sha) });
    }
    return out;
}

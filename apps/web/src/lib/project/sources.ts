import { sortPaths } from './load.ts';
import type { ZipInput } from './zip.ts';

/** What `sourceFiles` reads of a session. */
export interface SourcesOf {
    readonly repo: { readonly name: string };
    readonly branch: string;
    readonly files: Readonly<Record<string, string>>;
    readonly assets: Readonly<Record<string, Uint8Array>>;
    readonly order: readonly string[];
    readonly unread: Readonly<Record<string, string>>;
    readonly otherFiles: readonly string[];
}

/** The name of the sources' archive and of its one folder: `<repository>-<branch>`, as GitHub names its own, with
 *  each `/` of the branch a `-`. */
export function sourcesName(s: Pick<SourcesOf, 'repo' | 'branch'>): string {
    return `${s.repo.name}-${s.branch.replaceAll('/', '-')}`;
}

/** Every file of the project for the sources' archive, under the folder `folder`, in the file list's order: the text
 *  files as they are now (uncommitted changes included), build inputs as loaded, and the files the session does not
 *  hold through `read`; a text file deleted in the session is not in it. Without `read` (a project of no repository) those are left out: every file of such a project
 *  is held. */
export function sourceFiles(s: SourcesOf, folder: string, read: ((path: string) => Promise<Uint8Array>) | null): ZipInput[] {
    const enc = new TextEncoder();
    // A text file the session holds is as the session has it: one deleted here is not read back from the branch.
    const held = new Set([...s.order, ...Object.keys(s.files)]);
    const paths = [...new Set([...held, ...Object.keys(s.assets), ...Object.keys(s.unread), ...s.otherFiles])].toSorted(sortPaths);
    const out: ZipInput[] = [];
    for (const path of paths) {
        const text = s.files[path];
        const asset = s.assets[path];
        const name = `${folder}/${path}`;
        if (text !== undefined) out.push({ path: name, bytes: () => enc.encode(text) });
        else if (asset !== undefined) out.push({ path: name, bytes: () => asset });
        else if (read !== null && !held.has(path)) out.push({ path: name, bytes: () => read(path) });
    }
    return out;
}

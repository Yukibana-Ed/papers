import { ArchiveError, DEFAULT_LIMITS, infoOf, safePath, type ArchiveLimits, type Template } from '@yukibana/papers-templates';

/** A file of a chosen or dropped folder, at its path inside that folder's parent (`paper/main.tex`). */
export interface FolderFile {
    readonly path: string;
    readonly file: File;
}

/** A folder of files as a template: the files under its top folder, by safe path, without `.git/` and macOS metadata.
 *  Throws `ArchiveError` when there are more than `limits` allow, or nothing. */
export async function folderTemplate(entries: readonly FolderFile[], limits: ArchiveLimits = DEFAULT_LIMITS): Promise<Template> {
    const top = entries[0]?.path.split('/')[0] ?? '';
    const strip = entries.every(e => e.path.startsWith(`${top}/`)) ? `${top}/` : '';
    const kept = entries.flatMap(e => {
        const path = safePath(e.path.slice(strip.length));
        return path === null || /(^|\/)(\.git|__MACOSX)\//.test(path) || /(^|\/)(\.DS_Store|\._[^/]*)$/.test(path) ? [] : [{ path, file: e.file }];
    });
    if (!kept.length) throw new ArchiveError('The folder is empty');
    if (kept.length > limits.maxFiles) throw new ArchiveError(`More than ${limits.maxFiles} files`);
    if (kept.reduce((n, e) => n + e.file.size, 0) > limits.maxBytes) throw new ArchiveError('The folder is too large');
    const files = new Map<string, Uint8Array>();
    await Promise.all(kept.map(async e => files.set(e.path, new Uint8Array(await e.file.arrayBuffer()))));
    const name = strip ? top : 'paper';
    return { info: infoOf(files, name), files, origin: name };
}

/** The files of a drop: a dropped folder's files (recursively), at paths starting with its name, and dropped files at
 *  their names. Must be called while the drop event is being handled: the browser forgets the items after it. */
export function droppedEntries(items: DataTransferItemList): Promise<FolderFile[]> {
    const roots = [...items].map(i => i.webkitGetAsEntry()).filter((e): e is FileSystemEntry => e !== null);
    const walk = async (entry: FileSystemEntry, prefix: string): Promise<FolderFile[]> => {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isFile) {
            const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
            return [{ path, file }];
        }
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        const children: FileSystemEntry[] = [];
        // readEntries answers in batches; an empty batch is the end.
        for (;;) {
            const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
            if (!batch.length) break;
            children.push(...batch);
        }
        return (await Promise.all(children.map(c => walk(c, path)))).flat();
    };
    return Promise.all(roots.map(r => walk(r, ''))).then(lists => lists.flat());
}

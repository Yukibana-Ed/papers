// Where a vault's bytes live. The engine reaches storage only through a DataAdapter, so the same engine runs on memory
// (tests, scratch vaults), on IndexedDB, on a folder the user picked, or later on a shared room.

import type { DataWriteOptions, Stat } from 'obsidian';
export type { DataWriteOptions, Stat } from 'obsidian';

/** Obsidian's DataAdapter: vault-relative paths, `/` separated, no leading slash; the root is ''. */
export interface DataAdapter {
    getName(): string;
    exists(normalizedPath: string, sensitive?: boolean): Promise<boolean>;
    stat(normalizedPath: string): Promise<Stat | null>;
    list(normalizedPath: string): Promise<{ files: string[]; folders: string[] }>;
    read(normalizedPath: string): Promise<string>;
    readBinary(normalizedPath: string): Promise<ArrayBuffer>;
    write(normalizedPath: string, data: string, options?: DataWriteOptions): Promise<void>;
    writeBinary(normalizedPath: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void>;
    append(normalizedPath: string, data: string, options?: DataWriteOptions): Promise<void>;
    process(normalizedPath: string, fn: (data: string) => string, options?: DataWriteOptions): Promise<string>;
    getResourcePath(normalizedPath: string): string;
    mkdir(normalizedPath: string): Promise<void>;
    trashSystem(normalizedPath: string): Promise<boolean>;
    trashLocal(normalizedPath: string): Promise<void>;
    rmdir(normalizedPath: string, recursive: boolean): Promise<void>;
    remove(normalizedPath: string): Promise<void>;
    rename(normalizedPath: string, normalizedNewPath: string): Promise<void>;
    copy(normalizedPath: string, normalizedNewPath: string): Promise<void>;
}

interface Entry {
    data: Uint8Array;
    ctime: number;
    mtime: number;
}

/** What changed in a MemoryAdapter, for a host that persists it. */
export type AdapterChange = { kind: 'write'; path: string; data: Uint8Array; ctime: number; mtime: number } | { kind: 'remove'; path: string } | { kind: 'mkdir'; path: string };

/** A file system error with Node's `code`, which is how plugins tell a missing file from a broken one. */
function fileError(code: string, what: string, path: string): Error {
    return Object.assign(new Error(`${code}: ${what} '${path}'`), { code, path });
}

function missing(operation: string, path: string): Error {
    return fileError('ENOENT', `no such file or directory, ${operation}`, path);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Media types by extension for resource URLs; anything else is served as a download (`application/octet-stream`). */
const MEDIA_TYPES: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    bmp: 'image/bmp',
    webp: 'image/webp',
    avif: 'image/avif',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    mp4: 'video/mp4',
    webm: 'video/webm',
    pdf: 'application/pdf',
};

function parentOf(path: string): string {
    const i = path.lastIndexOf('/');
    return i === -1 ? '' : path.slice(0, i);
}

/**
 * A DataAdapter over memory. `onChange` sees every change after it is made, so a host can mirror the vault into
 * IndexedDB or elsewhere.
 */
export class MemoryAdapter implements DataAdapter {
    private readonly files = new Map<string, Entry>();
    private readonly folders = new Set<string>(['']);
    private readonly urls = new Map<string, string>();
    onChange: ((change: AdapterChange) => void) | undefined;

    private readonly name: string;
    private readonly now: () => number;

    constructor(name = 'vault', now: () => number = () => Date.now()) {
        this.name = name;
        this.now = now;
    }

    /** Loads `files` (path → text or bytes) without reporting changes; folders are made as needed. */
    seed(files: Record<string, string | Uint8Array>, time?: number): void {
        const t = time ?? this.now();
        for (const [path, data] of Object.entries(files)) {
            this.ensureFolder(parentOf(path), false);
            this.files.set(path, { data: typeof data === 'string' ? encoder.encode(data) : data, ctime: t, mtime: t });
        }
    }

    /** Every file path, sorted. */
    allFiles(): string[] {
        return [...this.files.keys()].toSorted();
    }

    getName(): string {
        return this.name;
    }

    exists(path: string, sensitive?: boolean): Promise<boolean> {
        if (this.files.has(path) || this.folders.has(path)) return Promise.resolve(true);
        if (sensitive) return Promise.resolve(false);
        const lower = path.toLowerCase();
        return Promise.resolve([...this.files.keys(), ...this.folders].some(p => p.toLowerCase() === lower));
    }

    stat(path: string): Promise<Stat | null> {
        const f = this.files.get(path);
        if (f) return Promise.resolve({ type: 'file', ctime: f.ctime, mtime: f.mtime, size: f.data.byteLength });
        if (this.folders.has(path)) return Promise.resolve({ type: 'folder', ctime: 0, mtime: 0, size: 0 });
        return Promise.resolve(null);
    }

    list(path: string): Promise<{ files: string[]; folders: string[] }> {
        const files = [...this.files.keys()].filter(p => parentOf(p) === path);
        const folders = [...this.folders].filter(p => p !== '' && parentOf(p) === path);
        return Promise.resolve({ files, folders });
    }

    read(path: string): Promise<string> {
        return Promise.resolve(decoder.decode(this.entry(path).data));
    }

    readBinary(path: string): Promise<ArrayBuffer> {
        const data = this.entry(path).data;
        return Promise.resolve(data.slice().buffer);
    }

    write(path: string, data: string, options?: DataWriteOptions): Promise<void> {
        this.put(path, encoder.encode(data), options);
        return Promise.resolve();
    }

    writeBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
        this.put(path, new Uint8Array(data.slice(0)), options);
        return Promise.resolve();
    }

    async append(path: string, data: string, options?: DataWriteOptions): Promise<void> {
        const before = this.files.has(path) ? await this.read(path) : '';
        this.put(path, encoder.encode(before + data), options);
    }

    async appendBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
        const before = this.files.get(path)?.data ?? new Uint8Array();
        const next = new Uint8Array(before.length + data.byteLength);
        next.set(before);
        next.set(new Uint8Array(data), before.length);
        this.put(path, next, options);
    }

    async process(path: string, fn: (data: string) => string, options?: DataWriteOptions): Promise<string> {
        const next = fn(await this.read(path));
        this.put(path, encoder.encode(next), options);
        return next;
    }

    /**
     * A URL the page can load the file from: a blob URL typed by extension, or for SVG a `data:` URL, whose document
     * has an origin of its own, so scripts in an SVG opened as a page never run as the app.
     */
    getResourcePath(path: string): string {
        const f = this.files.get(path);
        if (!f || typeof URL.createObjectURL !== 'function') return `app://local/${encodeURI(path)}?${f?.mtime ?? 0}`;
        const key = `${path}?${f.mtime}`;
        let url = this.urls.get(key);
        if (!url) {
            const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
            url =
                extension === 'svg'
                    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(decoder.decode(f.data))}`
                    : URL.createObjectURL(new Blob([f.data.slice()], { type: MEDIA_TYPES[extension] ?? 'application/octet-stream' }));
            this.urls.set(key, url);
        }
        return url;
    }

    mkdir(path: string): Promise<void> {
        this.ensureFolder(path, true);
        return Promise.resolve();
    }

    async trashSystem(path: string): Promise<boolean> {
        await this.removeAny(path);
        return true;
    }

    async trashLocal(path: string): Promise<void> {
        const stat = await this.stat(path);
        if (!stat) return;
        await this.rename(path, `.trash/${path}`);
    }

    async rmdir(path: string, recursive: boolean): Promise<void> {
        const inside = [...this.files.keys(), ...this.folders].filter(p => p.startsWith(`${path}/`));
        if (inside.length > 0 && !recursive) throw fileError('ENOTEMPTY', 'directory not empty, rmdir', path);
        for (const p of inside) {
            if (this.files.delete(p)) this.onChange?.({ kind: 'remove', path: p });
            this.folders.delete(p);
        }
        this.folders.delete(path);
        this.onChange?.({ kind: 'remove', path });
        return Promise.resolve();
    }

    remove(path: string): Promise<void> {
        if (!this.files.delete(path)) throw missing('unlink', path);
        this.onChange?.({ kind: 'remove', path });
        return Promise.resolve();
    }

    rename(path: string, newPath: string): Promise<void> {
        const f = this.files.get(path);
        if (f) {
            this.ensureFolder(parentOf(newPath), true);
            this.files.delete(path);
            this.files.set(newPath, f);
            this.onChange?.({ kind: 'remove', path });
            this.onChange?.({ kind: 'write', path: newPath, ...f });
            return Promise.resolve();
        }
        if (!this.folders.has(path)) throw missing('rename', path);
        this.ensureFolder(newPath, true);
        for (const p of Array.from(this.folders)) {
            if (p.startsWith(`${path}/`)) {
                this.folders.delete(p);
                this.folders.add(newPath + p.slice(path.length));
            }
        }
        for (const [p, e] of Array.from(this.files)) {
            if (p.startsWith(`${path}/`)) {
                this.files.delete(p);
                this.files.set(newPath + p.slice(path.length), e);
                this.onChange?.({ kind: 'remove', path: p });
                this.onChange?.({ kind: 'write', path: newPath + p.slice(path.length), ...e });
            }
        }
        this.folders.delete(path);
        this.onChange?.({ kind: 'remove', path });
        return Promise.resolve();
    }

    copy(path: string, newPath: string): Promise<void> {
        const f = this.entry(path);
        if (this.files.has(newPath)) throw new Error(`Destination file already exists: ${newPath}`);
        this.put(newPath, f.data.slice(), {});
        return Promise.resolve();
    }

    private async removeAny(path: string): Promise<void> {
        if (this.files.has(path)) await this.remove(path);
        else await this.rmdir(path, true);
    }

    private entry(path: string): Entry {
        const f = this.files.get(path);
        if (!f) throw missing('open', path);
        return f;
    }

    private put(path: string, data: Uint8Array, options: DataWriteOptions | undefined): void {
        this.ensureFolder(parentOf(path), true);
        const prev = this.files.get(path);
        const t = this.now();
        const entry = { data, ctime: options?.ctime ?? prev?.ctime ?? t, mtime: options?.mtime ?? t };
        this.files.set(path, entry);
        this.onChange?.({ kind: 'write', path, ...entry });
    }

    private ensureFolder(path: string, report: boolean): void {
        if (this.folders.has(path)) return;
        this.ensureFolder(parentOf(path), report);
        this.folders.add(path);
        if (report) this.onChange?.({ kind: 'mkdir', path });
    }
}

/** Obsidian's desktop adapter. The engine never makes one; plugins test `instanceof` against it, so it has the adapter's members. */
export class FileSystemAdapterStub extends MemoryAdapter {
    getBasePath(): string {
        return '';
    }

    getFilePath(normalizedPath: string): string {
        return normalizedPath;
    }

    getFullPath(normalizedPath: string): string {
        return normalizedPath;
    }

    static readLocalFile(_path: string): Promise<ArrayBuffer> {
        return Promise.reject(new Error('There is no local file system here.'));
    }

    static mkdir(_path: string): Promise<void> {
        return Promise.reject(new Error('There is no local file system here.'));
    }
}

/** Obsidian's mobile adapter. The engine never makes one; plugins test `instanceof` against it. */
export class CapacitorAdapterStub extends MemoryAdapter {
    getFullPath(normalizedPath: string): string {
        return normalizedPath;
    }
}

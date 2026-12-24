// The vault: the tree of TFile and TFolder objects over a DataAdapter, with Obsidian's create/modify/delete/rename events.

import type { DataAdapter, DataWriteOptions, Stat } from './adapter.ts';
import { Events } from './events.ts';
import { isRecord, normalizePath } from './util.ts';

/** `path` normalized, for a file or folder the vault makes or moves. Requires: no `.` or `..` segment, so it stays inside the vault; throws otherwise. */
function pathInVault(path: string): string {
    const p = normalizePath(path);
    if (p.split('/').some(seg => seg === '.' || seg === '..')) throw new Error(`Not a path inside the vault: ${path}`);
    return p;
}

/** A file or a folder of the vault. */
export abstract class TAbstractFile {
    vault: Vault;
    path: string;
    name: string;
    parent: TFolder | null = null;

    constructor(vault: Vault, path: string) {
        this.vault = vault;
        this.path = path;
        this.name = path.slice(path.lastIndexOf('/') + 1);
    }

    /** Points the file at `path`, as a rename does. */
    setPath(path: string): void {
        this.path = path;
        this.name = path.slice(path.lastIndexOf('/') + 1);
    }
}

/** A file. `basename` is the name without its last extension. */
export class TFile extends TAbstractFile {
    stat: { ctime: number; mtime: number; size: number } = { ctime: 0, mtime: 0, size: 0 };
    basename = '';
    extension = '';

    constructor(vault: Vault, path: string) {
        super(vault, path);
        this.setPath(path);
    }

    override setPath(path: string): void {
        super.setPath(path);
        const dot = this.name.lastIndexOf('.');
        this.basename = dot > 0 ? this.name.slice(0, dot) : this.name;
        this.extension = dot > 0 ? this.name.slice(dot + 1).toLowerCase() : '';
    }
}

/** A folder; the root's path is '/' and its name ''. */
export class TFolder extends TAbstractFile {
    children: TAbstractFile[] = [];

    /** Whether this is the vault's root. */
    isRoot(): boolean {
        return this.path === '/';
    }
}

/** Obsidian's Vault. */
export class Vault extends Events {
    private readonly processing = new Map<string, Promise<unknown>>();
    adapter: DataAdapter;
    configDir = '.obsidian';
    private readonly root: TFolder;
    private readonly byPath = new Map<string, TAbstractFile>();
    private readonly contentCache = new Map<string, string>();
    private config: Record<string, unknown> = {};

    constructor(adapter: DataAdapter) {
        super();
        this.adapter = adapter;
        this.root = new TFolder(this, '/');
        this.root.name = '';
        this.byPath.set('/', this.root);
    }

    /** Reads the whole tree from the adapter (the config folder's files excepted, as in Obsidian) and `app.json`. */
    async load(): Promise<void> {
        await this.loadFolder('');
        try {
            const config: unknown = JSON.parse(await this.adapter.read(`${this.configDir}/app.json`));
            this.config = isRecord(config) ? config : {};
        } catch {
            this.config = {};
        }
    }

    private async loadFolder(path: string): Promise<void> {
        const { files, folders } = await this.adapter.list(path);
        for (const f of folders) {
            if (f === this.configDir || f.startsWith('.')) continue;
            this.addFolder(f);
            await this.loadFolder(f);
        }
        for (const f of files) {
            const stat = await this.adapter.stat(f);
            this.addFile(f, stat);
        }
    }

    private parentFolder(path: string): TFolder {
        const i = path.lastIndexOf('/');
        if (i === -1) return this.root;
        const parentPath = path.slice(0, i);
        const existing = this.byPath.get(parentPath);
        if (existing instanceof TFolder) return existing;
        return this.addFolder(parentPath);
    }

    private addFolder(path: string): TFolder {
        const existing = this.byPath.get(path);
        if (existing instanceof TFolder) return existing;
        const folder = new TFolder(this, path);
        const parent = this.parentFolder(path);
        folder.parent = parent;
        parent.children.push(folder);
        this.byPath.set(path, folder);
        return folder;
    }

    private addFile(path: string, stat: Stat | null): TFile {
        const file = new TFile(this, path);
        if (stat) file.stat = { ctime: stat.ctime, mtime: stat.mtime, size: stat.size };
        const parent = this.parentFolder(path);
        file.parent = parent;
        parent.children.push(file);
        this.byPath.set(path, file);
        return file;
    }

    private detachFromTree(file: TAbstractFile): void {
        file.parent?.children.remove(file);
        this.byPath.delete(file.path);
        if (file instanceof TFolder) for (const c of file.children.slice()) this.detachFromTree(c);
    }

    private async refreshStat(file: TFile): Promise<void> {
        const stat = await this.adapter.stat(file.path);
        if (stat) file.stat = { ctime: stat.ctime, mtime: stat.mtime, size: stat.size };
    }

    /** The vault's name. */
    getName(): string {
        return this.adapter.getName();
    }

    /** The file or folder at `path`, or null. */
    getAbstractFileByPath(path: string): TAbstractFile | null {
        return this.byPath.get(path === '' ? '/' : normalizePath(path)) ?? null;
    }

    /** The file or folder whose path equals `path` ignoring case, or null. */
    getAbstractFileByPathInsensitive(path: string): TAbstractFile | null {
        const exact = this.getAbstractFileByPath(path);
        if (exact) return exact;
        const want = normalizePath(path).toLowerCase();
        for (const [p, f] of this.byPath) if (p.toLowerCase() === want) return f;
        return null;
    }

    /** Whether a file or folder exists at `path` in the vault's adapter. */
    exists(path: string, sensitive = true): Promise<boolean> {
        return this.adapter.exists(normalizePath(path), sensitive);
    }

    /** `base.extension`, or `base 1.extension`, `base 2.extension`… : the first that is free. */
    getAvailablePath(base: string, extension: string): string {
        const ext = extension ? `.${extension}` : '';
        let path = normalizePath(`${base}${ext}`);
        for (let i = 1; this.getAbstractFileByPathInsensitive(path); i++) path = normalizePath(`${base} ${i}${ext}`);
        return path;
    }

    /** A free path for an attachment called `filename.extension`, in the attachment folder for `sourceFile`. */
    async getAvailablePathForAttachments(filename: string, extension: string, sourceFile: TFile | null): Promise<string> {
        const setting = this.getConfig('attachmentFolderPath');
        const folder = typeof setting === 'string' ? setting : '/';
        const parent =
            folder === '/' || folder === ''
                ? ''
                : folder.startsWith('./')
                  ? `${sourceFile?.parent?.isRoot() === false ? `${sourceFile.parent.path}/` : ''}${folder.slice(2)}`
                  : folder;
        return this.getAvailablePath(parent ? `${parent}/${filename}` : filename, extension);
    }

    /** The file at `path`, or null. */
    getFileByPath(path: string): TFile | null {
        const f = this.getAbstractFileByPath(path);
        return f instanceof TFile ? f : null;
    }

    /** The folder at `path`, or null. */
    getFolderByPath(path: string): TFolder | null {
        const f = this.getAbstractFileByPath(path);
        return f instanceof TFolder ? f : null;
    }

    /** The root folder. */
    getRoot(): TFolder {
        return this.root;
    }

    /** Every file and folder, the root included. */
    getAllLoadedFiles(): TAbstractFile[] {
        return [...this.byPath.values()];
    }

    /** Every folder, the root only when asked. */
    getAllFolders(includeRoot = false): TFolder[] {
        return [...this.byPath.values()].filter((f): f is TFolder => f instanceof TFolder && (includeRoot || !f.isRoot()));
    }

    /** Every file. */
    getFiles(): TFile[] {
        return [...this.byPath.values()].filter((f): f is TFile => f instanceof TFile);
    }

    /** Every Markdown file. */
    getMarkdownFiles(): TFile[] {
        return this.getFiles().filter(f => f.extension === 'md');
    }

    /** Calls `cb` on `root` and everything under it. */
    static recurseChildren(root: TFolder, cb: (file: TAbstractFile) => unknown): void {
        const stack: TAbstractFile[] = [root];
        while (stack.length > 0) {
            const f = stack.pop();
            if (!f) break;
            cb(f);
            if (f instanceof TFolder) stack.push(...f.children);
        }
    }

    /** Creates a text file; fails if something is at `path` already. */
    async create(path: string, data: string, options?: DataWriteOptions): Promise<TFile> {
        const p = pathInVault(path);
        if (this.getAbstractFileByPath(p) || (await this.adapter.exists(p))) throw new Error('File already exists.');
        await this.adapter.write(p, data, options);
        const file = this.addFile(p, await this.adapter.stat(p));
        this.contentCache.set(p, data);
        this.trigger('create', file);
        return file;
    }

    /** Creates a binary file; fails if something is at `path` already. */
    async createBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<TFile> {
        const p = pathInVault(path);
        if (this.getAbstractFileByPath(p) || (await this.adapter.exists(p))) throw new Error('File already exists.');
        await this.adapter.writeBinary(p, data, options);
        const file = this.addFile(p, await this.adapter.stat(p));
        this.trigger('create', file);
        return file;
    }

    /** Creates a folder; fails if it exists. */
    async createFolder(path: string): Promise<TFolder> {
        const p = pathInVault(path);
        if (this.getAbstractFileByPath(p)) throw new Error('Folder already exists.');
        await this.adapter.mkdir(p);
        const folder = this.addFolder(p);
        this.trigger('create', folder);
        return folder;
    }

    /** The text of `file`, read from storage. */
    async read(file: TFile): Promise<string> {
        const text = await this.adapter.read(file.path);
        this.contentCache.set(file.path, text);
        return text;
    }

    /** The text of `file`, from memory when the engine has it. */
    async cachedRead(file: TFile): Promise<string> {
        return this.contentCache.get(file.path) ?? this.read(file);
    }

    /** The bytes of `file`. */
    readBinary(file: TFile): Promise<ArrayBuffer> {
        return this.adapter.readBinary(file.path);
    }

    /** A URL the page can load `file` from. */
    getResourcePath(file: TFile): string {
        return this.adapter.getResourcePath(file.path);
    }

    /** Replaces the text of `file`. */
    async modify(file: TFile, data: string, options?: DataWriteOptions): Promise<void> {
        await this.adapter.write(file.path, data, options);
        this.contentCache.set(file.path, data);
        await this.refreshStat(file);
        this.trigger('modify', file);
    }

    /** Replaces the bytes of `file`. */
    async modifyBinary(file: TFile, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
        await this.adapter.writeBinary(file.path, data, options);
        this.contentCache.delete(file.path);
        await this.refreshStat(file);
        this.trigger('modify', file);
    }

    /** Appends `data` to the bytes of `file`. */
    async appendBinary(file: TFile, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
        const old = new Uint8Array(await this.readBinary(file));
        const next = new Uint8Array(old.length + data.byteLength);
        next.set(old);
        next.set(new Uint8Array(data), old.length);
        await this.modifyBinary(file, next.buffer, options);
    }

    /** Appends `data` to the text of `file`. */
    async append(file: TFile, data: string, options?: DataWriteOptions): Promise<void> {
        await this.modify(file, (await this.read(file)) + data, options);
    }

    /**
     * Replaces the text of `file` with `fn` of it; returns the new text. Calls on one file run one after another, so
     * each `fn` sees the text the previous call wrote.
     */
    async process(file: TFile, fn: (data: string) => string, options?: DataWriteOptions): Promise<string> {
        const run = (this.processing.get(file.path) ?? Promise.resolve())
            .catch(() => undefined)
            .then(async () => {
                const next = fn(await this.read(file));
                await this.modify(file, next, options);
                return next;
            });
        this.processing.set(file.path, run);
        try {
            return await run;
        } finally {
            if (this.processing.get(file.path) === run) this.processing.delete(file.path);
        }
    }

    /** Copies `file` to `newPath`. */
    async copy<T extends TAbstractFile>(file: T, newPath: string): Promise<T> {
        const p = pathInVault(newPath);
        if (file instanceof TFile) {
            await this.adapter.copy(file.path, p);
            const copy = this.addFile(p, await this.adapter.stat(p));
            this.trigger('create', copy);
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Obsidian types copy by its argument: a file's copy is a file, a folder's a folder.
            return copy as unknown as T;
        }
        const folder = await this.createFolder(p);
        if (file instanceof TFolder) for (const c of file.children) await this.copy(c, `${p}/${c.name}`);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Obsidian types copy by its argument: a file's copy is a file, a folder's a folder.
        return folder as unknown as T;
    }

    /** Deletes `file` (a folder with everything in it). */
    async delete(file: TAbstractFile, _force?: boolean): Promise<void> {
        if (file instanceof TFolder) await this.adapter.rmdir(file.path, true);
        else await this.adapter.remove(file.path);
        this.forget(file);
    }

    /** Moves `file` to the trash: the system trash when `system`, else the vault's `.trash` folder. */
    async trash(file: TAbstractFile, system: boolean): Promise<void> {
        if (system) await this.adapter.trashSystem(file.path);
        else await this.adapter.trashLocal(file.path);
        this.forget(file);
    }

    private forget(file: TAbstractFile): void {
        const gone: TAbstractFile[] = [];
        if (file instanceof TFolder) Vault.recurseChildren(file, f => gone.push(f));
        else gone.push(file);
        this.detachFromTree(file);
        for (const f of gone.toReversed()) {
            this.contentCache.delete(f.path);
            this.trigger('delete', f);
        }
    }

    /** Moves `file` to `newPath`; fails if something is there. */
    async rename(file: TAbstractFile, newPath: string): Promise<void> {
        const p = pathInVault(newPath);
        if (this.getAbstractFileByPath(p)) throw new Error('Destination file already exists!');
        const oldPath = file.path;
        await this.adapter.rename(oldPath, p);
        const moved: [TAbstractFile, string][] = [];
        file.parent?.children.remove(file);
        const relocate = (f: TAbstractFile, path: string): void => {
            const old = f.path;
            this.byPath.delete(old);
            f.setPath(path);
            this.byPath.set(path, f);
            const text = this.contentCache.get(old);
            if (text !== undefined) {
                this.contentCache.delete(old);
                this.contentCache.set(path, text);
            }
            moved.push([f, old]);
            if (f instanceof TFolder) for (const c of f.children) relocate(c, `${path}/${c.name}`);
        };
        relocate(file, p);
        const parent = this.parentFolder(p);
        file.parent = parent;
        parent.children.push(file);
        for (const [f, old] of moved) this.trigger('rename', f, old);
    }

    /** A value of the vault's `app.json` settings, or of Obsidian's defaults. */
    getConfig(key: string): unknown {
        return key in this.config ? this.config[key] : DEFAULT_CONFIG[key];
    }

    /** Sets a value of `app.json` and writes the file. */
    setConfig(key: string, value: unknown): void {
        this.config[key] = value;
        void this.adapter.write(`${this.configDir}/app.json`, JSON.stringify(this.config, null, 2)).catch((e: unknown) => console.error(e));
        this.trigger('config-changed', key, value);
    }

    /** Whether `path` is the config folder or inside it. */
    isConfigPath(path: string): boolean {
        return path === this.configDir || path.startsWith(`${this.configDir}/`);
    }
}

const DEFAULT_CONFIG: Record<string, unknown> = {
    newLinkFormat: 'shortest',
    useMarkdownLinks: false,
    attachmentFolderPath: '/',
    newFileLocation: 'root',
    newFileFolderPath: '',
    showLineNumber: false,
    tabSize: 4,
    useTab: true,
    foldHeading: true,
    foldIndent: true,
    readableLineLength: true,
    strictLineBreaks: false,
    showFrontmatter: false,
    alwaysUpdateLinks: true,
    livePreview: true,
    propertiesInDocument: 'visible',
    defaultViewMode: 'source',
    spellcheck: false,
    vimMode: false,
    userIgnoreFilters: [],
    mobileToolbarCommands: [],
};

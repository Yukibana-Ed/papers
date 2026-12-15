import { ASSETS } from '#lib/asset-path.ts';

/** A Typst package as tinymist names it when it asks for one. */
export interface PackageSpec {
    readonly namespace: string;
    readonly name: string;
    readonly version: string;
}

/** A file as tinymist's file-system bridge carries it (`tinymist/fsChange`): its bytes, base64-encoded, or an error. */
export type FsContents = { readonly type: 'ok'; readonly content: string } | { readonly type: 'err'; readonly error: string };

/** What tinymist asks to watch (`tinymist/fs/watch`): file URIs to read, and ones it no longer needs. */
export interface WatchParams {
    readonly inserts?: readonly string[];
    readonly removes?: readonly string[];
}

/** Unpacks a package archive (a gzipped tarball), calling `entry` with each file's path in it and its bytes. tinymist's
 *  own `ProxyContext.untar` in the worker. */
export type Untar = (archive: Uint8Array, entry: (path: string, bytes: Uint8Array) => void) => void;

/** Where a package's files are, for tinymist: outside the project's root (`/project`), so no project file is one. */
const ROOT = '/typst-packages';

/** A package's archive on the content origin, the route the compiler (typst-engine.ts) reads packages from too. */
export function packageUrl(spec: PackageSpec): string {
    return `${ASSETS}/typst-packages/${encodeURIComponent(spec.namespace)}/${encodeURIComponent(`${spec.name}-${spec.version}`)}.tar.gz`;
}

/** How long the synchronous read of a package's archive may take, in milliseconds, before the package counts as missing. */
export const FETCH_TIMEOUT = 30_000;

/** The largest package archive read, in bytes (20 MB): a larger one counts as missing. Universe packages are far
 *  smaller; the limit only keeps a broken or hostile archive from filling the worker. */
export const MAX_ARCHIVE = 20 * 1024 * 1024;

/** The most a package may unpack to, in bytes (50 MB): a package whose archive says it unpacks to more (`gzipSize`),
 *  or whose files come to more as they are unpacked, counts as missing. */
export const MAX_UNPACKED = 50 * 1024 * 1024;

/** What gzip `archive` says it unpacks to, in bytes: its trailer's ISIZE (the last four bytes, little-endian), the
 *  size of the last member's data modulo 2^32. Undefined when `archive` is not gzip (it does not start with gzip's
 *  magic bytes, or is too short for a header and a trailer). It is the archive's own claim, read without unpacking:
 *  data of 4 GiB or more, or an archive of several members, can claim less than it unpacks to. */
export function gzipSize(archive: Uint8Array): number | undefined {
    if (archive.byteLength < 18 || archive[0] !== 0x1f || archive[1] !== 0x8b) return undefined;
    return new DataView(archive.buffer, archive.byteOffset, archive.byteLength).getUint32(archive.byteLength - 4, true);
}

/** The archive at `url` on this origin, read synchronously (tinymist resolves a package inside a call that cannot
 *  wait), or undefined when there is none, it takes longer than `FETCH_TIMEOUT`, or it is larger than `MAX_ARCHIVE`.
 *  Only in a worker, where a synchronous request is allowed and may have a timeout. */
export function fetchSync(url: string): Uint8Array | undefined {
    const request = new XMLHttpRequest();
    request.open('GET', url, false);
    request.responseType = 'arraybuffer';
    request.timeout = FETCH_TIMEOUT;
    try {
        request.send(null);
    } catch {
        return undefined;
    }
    const body: unknown = request.response;
    return request.status === 200 && body instanceof ArrayBuffer && body.byteLength <= MAX_ARCHIVE ? new Uint8Array(body) : undefined;
}

function base64(bytes: Uint8Array): string {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
}

/** Typst Universe packages for tinymist in the worker, from the same archives as the compiler's.
 *
 *  `resolve` is tinymist's `resolveFn`: it reads a package's archive from the content origin once, keeps its files, and
 *  answers the directory tinymist then reads them from. tinymist reads files by asking to watch them
 *  (`tinymist/fs/watch`); `watch` answers the package files of such a request here, in the worker, and gives back the
 *  rest for the app (the project's files), so package files never leave the content frame. */
export class LspPackages {
    readonly #files = new Map<string, Uint8Array>();
    readonly #resolved = new Map<string, string>();
    /** The packages found missing, by key: not asked for again. */
    readonly #missing = new Set<string>();
    #fresh: string[] = [];
    readonly #fetch: (url: string) => Uint8Array | undefined;

    constructor(fetch: (url: string) => Uint8Array | undefined = fetchSync) {
        this.#fetch = fetch;
    }

    /** The directory of `spec`'s files, or undefined when the origin has no such package (tinymist then reports it as
     *  not found), its archive is not gzip or does not unpack, or it unpacks to more than `MAX_UNPACKED`. That size is
     *  checked twice: before unpacking, as the gzip trailer gives it (`gzipSize`), which refuses an archive that says
     *  so; and while unpacking, over the files' sizes, after each file is unpacked whole (tinymist's untar gives a file
     *  only whole), which stops one whose trailer claims too little. A package is read once, and a miss is kept too:
     *  asking again answers the same, without reading the origin again.
     *
     *  Only files that are inside the package's directory once their URI is normalised are kept: a name such as
     *  `../x` or `%2e%2e/x` that would stand for a file of the project is left out. */
    resolve(spec: PackageSpec, untar: Untar): string | undefined {
        const key = `${spec.namespace}/${spec.name}/${spec.version}`;
        const known = this.#resolved.get(key);
        if (known !== undefined || this.#missing.has(key)) return known;
        const dir = this.#unpack(spec, key, untar);
        if (dir === undefined) this.#missing.add(key);
        return dir;
    }

    #unpack(spec: PackageSpec, key: string, untar: Untar): string | undefined {
        if (![spec.namespace, spec.name, spec.version].every(plainSegment)) return undefined;
        const archive = this.#fetch(packageUrl(spec));
        if (archive === undefined || archive.byteLength > MAX_ARCHIVE) return undefined;
        const claimed = gzipSize(archive);
        if (claimed === undefined || claimed > MAX_UNPACKED) return undefined;
        const dir = `${ROOT}/${key}`;
        const files = new Map<string, Uint8Array>();
        let unpacked = 0;
        try {
            untar(archive, (path, bytes) => {
                unpacked += bytes.byteLength;
                if (unpacked > MAX_UNPACKED) throw new RangeError('the package unpacks to too much');
                const file = fileIn(dir, path);
                if (file !== null) files.set(file, bytes.slice());
            });
        } catch {
            return undefined;
        }
        for (const [p, b] of files) this.#files.set(p, b);
        this.#resolved.set(key, dir);
        this.#fresh.push(...files.keys());
        return dir;
    }

    /** The files of the packages resolved since the last call, for tinymist as one change (`tinymist/fsChange`): it asks
     *  for a package's files one by one otherwise, each after its last answer. Each URI has its path's segments
     *  percent-encoded, so a name with `#`, `?` or `%` stays whole. */
    fresh(): { uri: string; content: FsContents }[] {
        return this.#fresh.splice(0).map(path => ({ uri: fileUri(path), content: this.#contents(path) }));
    }

    #contents(path: string): FsContents {
        const bytes = this.#files.get(path);
        return bytes === undefined ? { type: 'err', error: 'not in the package' } : { type: 'ok', content: base64(bytes) };
    }

    /** Splits a watch request: the package files it asks for, with their contents (an error for a file the package does
     *  not have), and the request without them for the app, or null when nothing is left for it. A URI is a package
     *  file's when its path is under the packages' directory. */
    watch(params: unknown): { readonly local: { uri: string; content: FsContents }[]; readonly rest: WatchParams | null } {
        const inserts: string[] = [];
        const local: { uri: string; content: FsContents }[] = [];
        for (const uri of uris(params, 'inserts')) {
            const path = packagePath(uri);
            if (path === null) {
                inserts.push(uri);
                continue;
            }
            local.push({ uri, content: this.#contents(path) });
        }
        const removes = uris(params, 'removes').filter(uri => packagePath(uri) === null);
        const rest = inserts.length > 0 || removes.length > 0 ? { inserts, removes } : null;
        return { local, rest };
    }
}

/** Whether `s` can be one segment of a package's directory: not empty, not `.` or `..`, and without a separator. */
function plainSegment(s: string): boolean {
    return s !== '' && s !== '.' && s !== '..' && !/[/\\]/.test(s);
}

/** The `file:` URI of an absolute `path`, each segment percent-encoded. Throws (`URIError`) for a path that is not
 *  well-formed UTF-16. */
function fileUri(path: string): string {
    return `file://${path.split('/').map(encodeURIComponent).join('/')}`;
}

/** The path a package archive's entry `name` has in the package's directory `dir`, normalised as a URL parser (and
 *  tinymist's) normalises it, or null when it is not a file inside `dir` once normalised. */
function fileIn(dir: string, name: string): string | null {
    const inside = name.replace(/^\/+/, '');
    if (inside === '' || inside.endsWith('/')) return null;
    let path: string;
    try {
        path = decodeURIComponent(new URL(fileUri(`${dir}/${inside}`)).pathname);
    } catch {
        return null;
    }
    return path.startsWith(`${dir}/`) && path.length > dir.length + 1 ? path : null;
}

/** The URIs of a watch request's `key`, none when it has no list of them. */
function uris(params: unknown, key: keyof WatchParams): string[] {
    const list: unknown = typeof params === 'object' && params !== null ? Reflect.get(params, key) : undefined;
    return Array.isArray(list) ? list.filter((u): u is string => typeof u === 'string') : [];
}

/** The path of a package file's URI, or null when the URI is not one. */
function packagePath(uri: string): string | null {
    let path: string;
    try {
        const u = new URL(uri);
        if (u.protocol !== 'file:') return null;
        path = decodeURIComponent(u.pathname);
    } catch {
        return null;
    }
    return path.startsWith(`${ROOT}/`) ? path : null;
}

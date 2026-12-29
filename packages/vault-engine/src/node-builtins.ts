// Node's built-in modules as plugins built for Obsidian's mobile app see them. Bundlers leave `require("path")`,
// `require("fs")` and the like in a plugin's code, often at the top level and unguarded, so requiring them must not
// throw. `path` works (POSIX rules, the vault's separators), `events` too, `util` has what needs no Node; every other
// built-in is an empty module, so a plugin that checks for a function finds none and a plugin that calls one fails at
// the call.

import EventEmitter from 'events';

/** The parts of a path that `path.parse` returns and `path.format` takes. */
export interface ParsedPath {
    root: string;
    dir: string;
    base: string;
    ext: string;
    name: string;
}

/** Collapses `.`, `..` and repeated slashes in `segments`; keeps leading `..` unless `absolute`. */
function normalizeSegments(segments: string[], absolute: boolean): string[] {
    const out: string[] = [];
    for (const s of segments) {
        if (s === '' || s === '.') continue;
        if (s === '..') {
            if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
            else if (!absolute) out.push('..');
        } else out.push(s);
    }
    return out;
}

function normalize(p: string): string {
    if (p === '') return '.';
    const absolute = p.startsWith('/');
    const trailing = p.endsWith('/');
    let body = normalizeSegments(p.split('/'), absolute).join('/');
    if (body === '' && !absolute) body = '.';
    if (body !== '' && trailing) body += '/';
    return (absolute ? '/' : '') + body;
}

function join(...parts: string[]): string {
    const joined = parts.filter(p => p !== '').join('/');
    return joined === '' ? '.' : normalize(joined);
}

/** Resolves against `/`, the vault root, since there is no working directory. */
function resolve(...parts: string[]): string {
    let path = '';
    for (let i = parts.length - 1; i >= 0 && !path.startsWith('/'); i--) {
        const part = parts[i] ?? '';
        if (part !== '') path = path === '' ? part : `${part}/${path}`;
    }
    const body = normalizeSegments(path.split('/'), true).join('/');
    return `/${body}`;
}

function isAbsolute(p: string): boolean {
    return p.startsWith('/');
}

function dirname(p: string): string {
    if (p === '') return '.';
    const trimmed = p.length > 1 ? p.replace(/\/+$/, '') : p;
    const i = trimmed.lastIndexOf('/');
    if (i < 0) return '.';
    if (i === 0) return '/';
    return trimmed.slice(0, i);
}

function basename(p: string, ext?: string): string {
    const trimmed = p.replace(/\/+$/, '');
    const base = trimmed.slice(trimmed.lastIndexOf('/') + 1);
    return ext !== undefined && ext !== base && base.endsWith(ext) ? base.slice(0, base.length - ext.length) : base;
}

function extname(p: string): string {
    const base = basename(p);
    const i = base.lastIndexOf('.');
    return i <= 0 ? '' : base.slice(i);
}

function relative(from: string, to: string): string {
    const a = resolve(from).split('/').filter(Boolean);
    const b = resolve(to).split('/').filter(Boolean);
    let common = 0;
    while (common < a.length && common < b.length && a[common] === b[common]) common++;
    return [...Array<string>(a.length - common).fill('..'), ...b.slice(common)].join('/');
}

function parse(p: string): ParsedPath {
    const root = p.startsWith('/') ? '/' : '';
    const base = basename(p);
    const ext = extname(p);
    const dir = p.includes('/') ? dirname(p) : '';
    return { root, dir, base, ext, name: base.slice(0, base.length - ext.length) };
}

function format(parts: Partial<ParsedPath>): string {
    const base = parts.base ?? `${parts.name ?? ''}${parts.ext ?? ''}`;
    const dir = parts.dir ?? parts.root ?? '';
    if (dir === '') return base;
    return dir === parts.root || dir.endsWith('/') ? `${dir}${base}` : `${dir}/${base}`;
}

/** Node's `path` module with POSIX rules; `resolve` treats the vault root `/` as the working directory. */
export interface PathModule {
    sep: '/';
    delimiter: ':';
    normalize(p: string): string;
    join(...parts: string[]): string;
    resolve(...parts: string[]): string;
    isAbsolute(p: string): boolean;
    dirname(p: string): string;
    basename(p: string, ext?: string): string;
    extname(p: string): string;
    relative(from: string, to: string): string;
    parse(p: string): ParsedPath;
    format(parts: Partial<ParsedPath>): string;
    toNamespacedPath(p: string): string;
    posix: PathModule;
}

const pathModule: PathModule = {
    sep: '/',
    delimiter: ':',
    normalize,
    join,
    resolve,
    isAbsolute,
    dirname,
    basename,
    extname,
    relative,
    parse,
    format,
    toNamespacedPath: (p: string) => p,
    get posix() {
        return pathModule;
    },
};

/** Node's built-in module names (Node 24's `builtinModules`) and Electron, whose modules are empty here. */
const EMPTY_BUILTINS = new Set([
    'assert',
    'assert/strict',
    'async_hooks',
    'buffer',
    'child_process',
    'cluster',
    'console',
    'constants',
    'crypto',
    'dgram',
    'diagnostics_channel',
    'dns',
    'dns/promises',
    'domain',
    'electron',
    'fs',
    'fs/promises',
    'http',
    'http2',
    'https',
    'inspector',
    'module',
    'net',
    'os',
    'perf_hooks',
    'process',
    'punycode',
    'querystring',
    'readline',
    'readline/promises',
    'repl',
    'stream',
    'stream/promises',
    'stream/web',
    'string_decoder',
    'sys',
    'timers',
    'timers/promises',
    'tls',
    'trace_events',
    'tty',
    'url',
    'util/types',
    'v8',
    'vm',
    'wasi',
    'worker_threads',
    'zlib',
]);

type Callback = (error: unknown, value?: unknown) => void;

/** The parts of Node's `util` that need no Node: promisify, inherits, deprecate, format, the text codecs. */
const utilModule = Object.freeze({
    promisify(fn: (...args: unknown[]) => unknown): (...args: unknown[]) => Promise<unknown> {
        return (...args) =>
            new Promise((fulfil, reject) => {
                const done: Callback = (error, value) => {
                    if (error === null || error === undefined) fulfil(value);
                    else reject(error instanceof Error ? error : new Error('callback error', { cause: error }));
                };
                fn(...args, done);
            });
    },
    inherits(ctor: { prototype: object; super_?: unknown }, superCtor: { prototype: object }): void {
        ctor.super_ = superCtor;
        Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
    },
    deprecate<F>(fn: F): F {
        return fn;
    },
    format(...args: unknown[]): string {
        return args.map(String).join(' ');
    },
    inspect(value: unknown): string {
        return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
    },
    types: Object.freeze({}),
    TextEncoder,
    TextDecoder,
});

/**
 * The module `require(id)` gives for a Node built-in, or undefined when `id` names none. Returns the `path` module for
 * `path`, `path/posix` and their `node:` forms, `events`, part of `util`, and a frozen empty object for the other built-ins.
 */
export function nodeBuiltin(id: string): unknown {
    const name = id.startsWith('node:') ? id.slice(5) : id;
    if (name === 'path' || name === 'path/posix') return pathModule;
    if (name === 'util') return utilModule;
    if (name === 'events') return EventEmitter;
    return EMPTY_BUILTINS.has(name) ? EMPTY_MODULE : undefined;
}

const EMPTY_MODULE: Readonly<Record<string, never>> = Object.freeze({});

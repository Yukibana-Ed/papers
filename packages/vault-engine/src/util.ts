// Obsidian's small helpers: paths, link text, debouncing, binary encodings, front matter.

import { parse as parseYamlText, stringify as stringifyYamlText } from 'yaml';

import type { FrontMatterInfo } from 'obsidian';
export type { FrontMatterInfo } from 'obsidian';

/** Obsidian's `normalizePath`: one `/` between segments, none at the ends ('' becomes '/'), NFC, no non-breaking spaces. */
export function normalizePath(path: string): string {
    let p = path.replace(/([\\/])+/g, '/').replace(/(^\/+|\/+$)/g, '');
    if (p === '') p = '/';
    return p.replace(/\u00A0|\u202F/g, ' ').normalize('NFC');
}

/**
 * The vault path a `./` or `../` link path points at from a note in `sourceFolder` ('' for the root), or null when it
 * climbs above the root. Requires: `path` starts with `./` or `../`.
 */
export function resolveRelative(path: string, sourceFolder: string): string | null {
    const parts = sourceFolder ? sourceFolder.split('/') : [];
    for (const seg of path.split('/')) {
        if (seg === '..') {
            if (parts.pop() === undefined) return null;
        } else if (seg !== '.' && seg !== '') parts.push(seg);
    }
    return parts.join('/');
}

/** Whether `name` is a GitHub repository as Obsidian's community lists name one: `owner/name`. */
export function isRepoName(name: string): boolean {
    return /^[\w.-]+\/[\w.-]+$/.test(name);
}

/** Whether `value` is a plain object, such as JSON's `{…}`: not null and not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `name` can be one folder or file name in the vault: not empty, `.` or `..`, and without slashes or control characters. */
export function isFolderName(name: string): boolean {
    if (name === '' || name === '.' || name === '..') return false;
    for (let i = 0; i < name.length; i++) {
        const c = name.charCodeAt(i);
        if (c < 32 || c === 0x2f || c === 0x5c) return false;
    }
    return true;
}

/** Splits link text into its path and its `#subpath` (heading or `#^block`). */
export function parseLinktext(linktext: string): { path: string; subpath: string } {
    const i = linktext.indexOf('#');
    if (i === -1) return { path: linktext, subpath: '' };
    return { path: linktext.slice(0, i), subpath: linktext.slice(i) };
}

/** The path part of link text. */
export function getLinkpath(linktext: string): string {
    return parseLinktext(linktext).path;
}

/** Heading text as a link subpath stores it: the characters links cannot hold replaced by spaces, spaces collapsed. */
export function stripHeading(heading: string): string {
    return heading
        .replace(/[!"#$%&()*+,.:;<=>?@^`{|}~/[\]\\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Heading text as a link to it is written. */
export function stripHeadingForLink(heading: string): string {
    return heading
        .replace(/[#|^\\:]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** A debounced function, as Obsidian's `debounce` returns. */
export interface Debouncer<T extends unknown[], V> {
    (...args: T): Debouncer<T, V>;
    cancel(): Debouncer<T, V>;
    run(): V | void;
}

/** Calls `cb` `timeout` ms after the last call (after the first call when `resetTimer` is false), with the last arguments. */
export function debounce<T extends unknown[], V>(cb: (...args: T) => V, timeout = 0, resetTimer = false): Debouncer<T, V> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: T | undefined;
    const run = (): V | void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        const args = pending;
        pending = undefined;
        if (args) return cb(...args);
    };
    const call = (...args: T): Debouncer<T, V> => {
        pending = args;
        if (timer === undefined || resetTimer) {
            if (timer !== undefined) clearTimeout(timer);
            timer = setTimeout(run, timeout);
        }
        return debounced;
    };
    const cancel = (): Debouncer<T, V> => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        pending = undefined;
        return debounced;
    };
    const debounced: Debouncer<T, V> = Object.assign(call, { cancel, run });
    return debounced;
}

/** Base64 of `buffer`. */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
    let s = '';
    for (const b of new Uint8Array(buffer)) s += String.fromCharCode(b);
    return btoa(s);
}

/** The bytes of base64 text. */
export function base64ToArrayBuffer(base64: string): ArrayBuffer {
    const s = atob(base64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out.buffer;
}

/** Lower-case hex of `data`. */
export function arrayBufferToHex(data: ArrayBuffer): string {
    return [...new Uint8Array(data)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** The bytes of hex text. */
export function hexToArrayBuffer(hex: string): ArrayBuffer {
    const out = new Uint8Array(Math.floor(hex.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
    return out.buffer;
}

/** The bytes of `blob`. */
export function getBlobArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
    return blob.arrayBuffer();
}

/** Parses YAML as Obsidian does; null for an empty document. */
export function parseYaml(yaml: string): unknown {
    return parseYamlText(yaml) ?? null;
}

/** Writes `obj` as YAML, as Obsidian's front matter writer does. */
export function stringifyYaml(obj: unknown): string {
    return stringifyYamlText(obj, { lineWidth: 0, nullStr: '' });
}

/** YAML front matter: `---` on the first line, its text (group 1), and `---` alone on a later line. */
export const FRONT_MATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** Locates the YAML front matter at the start of `content`. */
export function getFrontMatterInfo(content: string): FrontMatterInfo {
    const m = FRONT_MATTER.exec(content);
    const open = /^---\r?\n/.exec(content);
    if (!m || !open) return { exists: false, frontmatter: '', from: 0, to: 0, contentStart: 0 };
    const from = open[0].length;
    // The front matter text runs to the start of the closing fence, so it keeps its last line break.
    const close = m[0].lastIndexOf('---');
    const body = m[0].slice(from, close);
    return { exists: true, frontmatter: body, from, to: from + body.length, contentStart: m[0].length };
}

/** Front matter as a record of values. */
/** The smallest single change that makes `before` into `after`, or null when they are the same. */
export function changeBetween(before: string, after: string): { from: number; to: number; insert: string } | null {
    if (before === after) return null;
    const least = Math.min(before.length, after.length);
    let from = 0;
    while (from < least && before[from] === after[from]) from++;
    let end = 0;
    while (end < least - from && before.at(-1 - end) === after.at(-1 - end)) end++;
    return { from, to: before.length - end, insert: after.slice(from, after.length - end) };
}

export type FrontMatter = Record<string, unknown>;

/** The values of `key` (comma or space separated text, or a list), as strings. */
export function parseFrontMatterStringArray(frontmatter: FrontMatter | null | undefined, key: string | RegExp, nospaces = false): string[] | null {
    if (!frontmatter) return null;
    const name = typeof key === 'string' ? key : Object.keys(frontmatter).find(k => key.test(k));
    const v = name === undefined ? undefined : frontmatter[name];
    if (v === null || v === undefined) return null;
    const list = Array.isArray(v) ? v : [v];
    const out: string[] = [];
    for (const item of list) {
        if (typeof item !== 'string' && typeof item !== 'number') continue;
        const s = String(item);
        if (nospaces && (s === '' || /[\s,]/.test(s))) continue;
        out.push(s);
    }
    return out;
}

/** The value of `key` in `frontmatter`, or of the first key matching a pattern. */
export function parseFrontMatterEntry(frontmatter: FrontMatter | null | undefined, key: string | RegExp): unknown {
    if (!frontmatter) return null;
    for (const k of Object.keys(frontmatter)) {
        if (typeof key === 'string' ? k === key : key.test(k)) return frontmatter[k];
    }
    return null;
}

/** The note's aliases, from `aliases`. */
export function parseFrontMatterAliases(frontmatter: FrontMatter | null | undefined): string[] | null {
    return parseFrontMatterStringArray(frontmatter, 'aliases');
}

/** The note's tags, from `tags`, each with a leading `#`; values with spaces or commas are not tags. */
export function parseFrontMatterTags(frontmatter: FrontMatter | null | undefined): string[] | null {
    const tags = parseFrontMatterStringArray(frontmatter, 'tags', true);
    return tags ? tags.map(t => (t.startsWith('#') ? t : `#${t}`)) : null;
}

/** Extensions of the images a note or canvas shows. */
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'avif']);

/**
 * Opens `url` outside the app, as a click on a link to it does: a page that embeds the app and lets no script open windows
 * can still follow links. Requires: called while a click or key press is handled, and `url` is http, https or mailto.
 */
export function openExternal(url: string): void {
    const link = document.body.createEl('a', { href: url, attr: { target: '_blank', rel: 'noopener' } });
    link.click();
    link.remove();
}

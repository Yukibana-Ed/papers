// The vault index: per-file CachedMetadata, link resolution, resolvedLinks and unresolvedLinks, kept current from the
// vault's events, with Obsidian's `changed`, `deleted`, `resolve` and `resolved` events.

import { Events } from './events.ts';
import { type CachedMetadata, type HeadingCache, parseMetadata } from './markdown-parse.ts';
import { parseFrontMatterTags, parseLinktext, stripHeading } from './util.ts';
import { TFile, type TAbstractFile, type Vault } from './vault.ts';

import type { BlockSubpathResult, FootnoteSubpathResult, SubpathResult } from 'obsidian';
export type { BlockSubpathResult, FootnoteSubpathResult, SubpathResult } from 'obsidian';

/** obsidian.d.ts's, except that `next` is null after the last heading of its level, where there is none. */
export interface HeadingSubpathResult extends SubpathResult {
    type: 'heading';
    current: HeadingCache;
    next: HeadingCache | null;
}

export type { CachedMetadata } from './markdown-parse.ts';

/** Obsidian's MetadataCache. */
export class MetadataCache extends Events {
    resolvedLinks: Record<string, Record<string, number>> = {};
    unresolvedLinks: Record<string, Record<string, number>> = {};
    initialized = false;
    private readonly caches = new Map<string, CachedMetadata>();
    private readonly vault: Vault;

    constructor(vault: Vault) {
        super();
        this.vault = vault;
    }

    /** Indexes every Markdown file, resolves every link, and from then on follows the vault's events. */
    async initialize(): Promise<void> {
        for (const file of this.vault.getMarkdownFiles()) this.caches.set(file.path, parseMetadata(await this.vault.cachedRead(file)));
        this.resolveAll();
        this.vault.on('create', (f: TAbstractFile) => {
            if (f instanceof TFile) void this.reindex(f).then(() => this.resolveAll());
        });
        this.vault.on('modify', (f: TAbstractFile) => {
            if (f instanceof TFile) void this.reindex(f).then(() => this.resolveAll());
        });
        this.vault.on('delete', (f: TAbstractFile) => {
            const prev = this.caches.get(f.path);
            this.caches.delete(f.path);
            if (f instanceof TFile && prev) this.trigger('deleted', f, prev);
            this.resolveAll();
        });
        this.vault.on('rename', (f: TAbstractFile, oldPath: string) => {
            const prev = this.caches.get(oldPath);
            if (prev) {
                this.caches.delete(oldPath);
                this.caches.set(f.path, prev);
            }
            this.resolveAll();
        });
        this.initialized = true;
        this.trigger('initialized');
        this.trigger('resolved');
    }

    private async reindex(file: TFile): Promise<void> {
        if (file.extension !== 'md') return;
        const data = await this.vault.cachedRead(file);
        const cache = parseMetadata(data);
        this.caches.set(file.path, cache);
        this.trigger('changed', file, data, cache);
    }

    private resolveAll(): void {
        const resolved: Record<string, Record<string, number>> = {};
        const unresolved: Record<string, Record<string, number>> = {};
        for (const file of this.vault.getMarkdownFiles()) {
            const r: Record<string, number> = {};
            const u: Record<string, number> = {};
            const cache = this.caches.get(file.path);
            const refs = [...(cache?.links ?? []), ...(cache?.embeds ?? []), ...(cache?.frontmatterLinks ?? [])];
            for (const ref of refs) {
                const path = parseLinktext(ref.link).path;
                if (path === '') continue;
                const dest = this.getFirstLinkpathDest(path, file.path);
                if (dest) r[dest.path] = (r[dest.path] ?? 0) + 1;
                else {
                    const key = path.replace(/\.md$/i, '');
                    u[key] = (u[key] ?? 0) + 1;
                }
            }
            resolved[file.path] = r;
            unresolved[file.path] = u;
        }
        this.resolvedLinks = resolved;
        this.unresolvedLinks = unresolved;
        for (const file of this.vault.getMarkdownFiles()) this.trigger('resolve', file);
        this.trigger('resolved');
    }

    /** The metadata of `file`, or null for a file that is not Markdown or not yet indexed. */
    getFileCache(file: TFile): CachedMetadata | null {
        return this.caches.get(file.path) ?? null;
    }

    /** Per-file block caches, filled by Obsidian on demand; plugins read it as an object. */
    blockCache: { cache: Record<string, unknown> } = { cache: {} };

    /** Every value the front matter key `key` has across the vault, distinct. */
    getFrontmatterPropertyValuesForKey(key: string): unknown[] {
        const values = new Set<string>();
        const out: unknown[] = [];
        for (const cache of this.caches.values()) {
            const v = cache.frontmatter?.[key];
            for (const item of Array.isArray(v) ? v : v === undefined ? [] : [v]) {
                const k = JSON.stringify(item);
                if (!values.has(k)) {
                    values.add(k);
                    out.push(item);
                }
            }
        }
        return out;
    }

    /** Whether `path` matches the person's excluded files (`userIgnoreFilters`). */
    isUserIgnored(path: string): boolean {
        const filters = this.vault.getConfig('userIgnoreFilters');
        if (!Array.isArray(filters)) return false;
        return filters.some(f => {
            if (typeof f !== 'string') return false;
            if (f.startsWith('/') && f.endsWith('/') && f.length > 1) {
                try {
                    return new RegExp(f.slice(1, -1)).test(path);
                } catch {
                    return false;
                }
            }
            return path.startsWith(f);
        });
    }

    /** Runs `callback` once the cache is built (now, if it is). */
    onCleanCache(callback: () => unknown): void {
        if (this.initialized) callback();
        else {
            const ref = this.on('resolved', () => {
                this.offref(ref);
                callback();
            });
        }
    }

    /** The metadata of the file at `path`. */
    getCache(path: string): CachedMetadata | null {
        return this.caches.get(path) ?? null;
    }

    /** The file `linkpath` (no subpath) points to from `sourcePath`, or null. */
    getFirstLinkpathDest(linkpath: string, sourcePath: string): TFile | null {
        const path = linkpath.replace(/^\/+/, '');
        if (path === '') return this.vault.getFileByPath(sourcePath);
        const withMd = linkCandidates(path);
        const sourceFolder = sourcePath.includes('/') ? sourcePath.slice(0, sourcePath.lastIndexOf('/')) : '';
        if (path.startsWith('./') || path.startsWith('../')) {
            const parts = sourceFolder ? sourceFolder.split('/') : [];
            for (const seg of path.split('/')) {
                if (seg === '..') parts.pop();
                else if (seg !== '.') parts.push(seg);
            }
            const joined = parts.join('/');
            for (const p of linkCandidates(joined)) {
                const f = this.vault.getFileByPath(p);
                if (f) return f;
            }
            return null;
        }
        for (const p of withMd) {
            const f = this.vault.getFileByPath(p);
            if (f) return f;
        }
        const lower = withMd.map(p => p.toLowerCase());
        const candidates = this.vault.getFiles().filter(f => lower.some(p => f.path.toLowerCase() === p || f.path.toLowerCase().endsWith(`/${p}`)));
        if (candidates.length === 0) return null;
        const sameFolder = candidates.find(f => (f.parent?.path === '/' ? '' : (f.parent?.path ?? '')) === sourceFolder);
        return sameFolder ?? candidates.toSorted((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path))[0] ?? null;
    }

    /** The shortest link text that resolves to `file` from `sourcePath`. */
    fileToLinktext(file: TFile, sourcePath: string, omitMdExtension = true): string {
        const name = omitMdExtension && file.extension === 'md' ? file.basename : file.name;
        const full = omitMdExtension && file.extension === 'md' ? file.path.slice(0, -3) : file.path;
        const dest = this.getFirstLinkpathDest(name, sourcePath);
        return dest === file ? name : full;
    }

    /** Every tag in the vault with its count, body and front matter tags together (Obsidian's internal getTags). */
    getTags(): Record<string, number> {
        const out: Record<string, number> = {};
        for (const cache of this.caches.values()) {
            for (const t of cache.tags ?? []) out[t.tag] = (out[t.tag] ?? 0) + 1;
            for (const t of parseFrontMatterTags(cache.frontmatter) ?? []) out[t] = (out[t] ?? 0) + 1;
        }
        return out;
    }

    /** Files that link to `file`, with the link entries (Obsidian's internal getBacklinksForFile). */
    getBacklinksForFile(file: TFile): { data: Map<string, unknown[]> } {
        const data = new Map<string, unknown[]>();
        for (const [path, cache] of this.caches) {
            const refs = [...(cache.links ?? []), ...(cache.embeds ?? [])].filter(l => this.getFirstLinkpathDest(parseLinktext(l.link).path, path) === file);
            if (refs.length > 0) data.set(path, refs);
        }
        return { data };
    }

    /** Link suggestions for every file and alias (Obsidian's internal getLinkSuggestions). */
    getLinkSuggestions(): { file: TFile | null; path: string; alias?: string }[] {
        const out: { file: TFile | null; path: string; alias?: string }[] = [];
        for (const file of this.vault.getFiles()) {
            out.push({ file, path: file.path });
            const aliases = this.caches.get(file.path)?.frontmatter?.['aliases'];
            if (Array.isArray(aliases)) for (const a of aliases) if (typeof a === 'string') out.push({ file, path: file.path, alias: a });
        }
        return out;
    }

    /** Every indexed path. */
    getCachedFiles(): string[] {
        return [...this.caches.keys()];
    }
}

/**
 * The paths a link path can name, most likely first: as written when it has an extension, then as a note (`v1.2` and
 * `Meeting 2024.01.15` are notes too).
 */
function linkCandidates(path: string): string[] {
    return /\.[^/]+$/.test(path) ? [path, `${path}.md`] : [`${path}.md`, path];
}

/** Finds the heading path, block (`#^id`) or footnote (`#[^id]`) that `subpath` names in a note's cache, or null. */
export function resolveSubpath(cache: CachedMetadata, subpath: string): HeadingSubpathResult | BlockSubpathResult | FootnoteSubpathResult | null {
    const parts = subpath.split('#').filter(Boolean);
    const first = parts[0];
    if (first === undefined) return null;
    if (first.startsWith('^')) {
        const block = cache.blocks?.[first.slice(1).toLowerCase()];
        return block ? { type: 'block', block, start: block.position.start, end: block.position.end } : null;
    }
    const fn = /^\[\^(.+)\]$/.exec(first);
    if (fn) {
        const footnote = cache.footnotes?.find(f => f.id === fn[1]);
        return footnote ? { type: 'footnote', footnote, start: footnote.position.start, end: footnote.position.end } : null;
    }
    const headings = cache.headings ?? [];
    const norm = (s: string) => stripHeading(s).toLowerCase();
    let from = 0;
    let found = -1;
    let level = 0;
    for (const part of parts) {
        found = -1;
        for (let i = from; i < headings.length; i++) {
            const h = headings[i];
            if (!h) continue;
            if (found === -1 && level > 0 && h.level <= level && i > from) break;
            if (norm(h.heading) === norm(part)) {
                found = i;
                break;
            }
        }
        if (found === -1) return null;
        level = headings[found]?.level ?? 0;
        from = found + 1;
    }
    const current = headings[found];
    if (!current) return null;
    let next: HeadingCache | null = null;
    for (let i = found + 1; i < headings.length; i++) {
        const h = headings[i];
        if (h && h.level <= current.level) {
            next = h;
            break;
        }
    }
    return { type: 'heading', current, next, start: current.position.start, end: next ? next.position.start : null };
}

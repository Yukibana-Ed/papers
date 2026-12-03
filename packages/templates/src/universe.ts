import { TemplateError } from './template.ts';

/** Typst Universe's package registry. */
export const UNIVERSE = 'https://packages.typst.org/preview';

/** One template package of Typst Universe, at the newest version our Typst compiles. */
export interface UniverseTemplate {
    readonly name: string;
    readonly version: string;
    readonly description: string;
    /** Names only, without the addresses Universe lists after them. */
    readonly authors: readonly string[];
    /** An SPDX expression. */
    readonly license: string;
    readonly categories: readonly string[];
    readonly disciplines: readonly string[];
    readonly keywords: readonly string[];
    /** When this version was published, Unix seconds (0 when Universe does not say). */
    readonly updated: number;
}

/** The templates of Typst Universe as the New paper page lists them: what `universeCatalog` makes of Universe's
 *  `index.json` (2.5 MB) in a few kilobytes, newest first. */
export interface UniverseCatalog {
    readonly version: 1;
    /** The Typst version the templates were chosen for. */
    readonly typst: string;
    /** When the catalog was made, Unix milliseconds. */
    readonly generated: number;
    readonly templates: readonly UniverseTemplate[];
}

/** The kinds of document the New paper page groups templates by, in its order. A template is under each kind among
 *  its categories, and under `other` when it has none of them. */
export const UNIVERSE_KINDS = ['thesis', 'paper', 'report', 'presentation', 'poster', 'cv', 'book', 'office', 'flyer', 'fun', 'other'] as const;
export type UniverseKind = (typeof UNIVERSE_KINDS)[number];

/** The kinds `t` is listed under: never empty. */
export function kindsOf(t: UniverseTemplate): UniverseKind[] {
    const kinds = UNIVERSE_KINDS.filter(k => t.categories.includes(k));
    return kinds.length ? kinds : ['other'];
}

/** `t`'s small thumbnail on Universe (WebP; served with CORS and CORP, so a cross-origin isolated page can show it). */
export function universeThumbnail(t: Pick<UniverseTemplate, 'name' | 'version'>): string {
    return `${UNIVERSE}/thumbnails/${t.name}-${t.version}-small.webp`;
}

/** `a` compared with `b` as `major.minor.patch` versions: negative, zero or positive. */
export function compareVersions(a: string, b: string): number {
    const x = a.split('.').map(Number);
    const y = b.split('.').map(Number);
    return (x[0] ?? 0) - (y[0] ?? 0) || (x[1] ?? 0) - (y[1] ?? 0) || (x[2] ?? 0) - (y[2] ?? 0);
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []);
const VERSION = /^\d+\.\d+\.\d+$/;

/** Universe's `index.json` (every version of every package) as a catalog: for each template package, its newest
 *  version whose `compiler` (the oldest Typst it needs; absent means any) is at most `typst`, newest first.
 *  Entries that are not packages Universe could have published (no name, no version) are left out.
 *
 *  Precondition: `typst` is `major.minor.patch`. */
export function universeCatalog(index: unknown, typst: string, generated: number): UniverseCatalog {
    if (!Array.isArray(index)) throw new TemplateError('Typst Universe: the index is not a list');
    const newest = new Map<string, Record<string, unknown>>();
    for (const p of index as unknown[]) {
        if (!isRecord(p) || !isRecord(p['template'])) continue;
        const name = p['name'];
        const version = p['version'];
        const compiler = p['compiler'];
        if (typeof name !== 'string' || typeof version !== 'string' || !VERSION.test(version)) continue;
        if (typeof compiler === 'string' && VERSION.test(compiler) && compareVersions(compiler, typst) > 0) continue;
        const seen = newest.get(name);
        if (!seen || compareVersions(version, String(seen['version'])) > 0) newest.set(name, p);
    }
    const templates = [...newest.values()].map((p): UniverseTemplate => ({
        name: String(p['name']),
        version: String(p['version']),
        description: typeof p['description'] === 'string' ? p['description'] : '',
        authors: strings(p['authors']).map(a => a.replace(/\s*<[^>]*>\s*$/, '').trim()),
        license: typeof p['license'] === 'string' ? p['license'] : '',
        categories: strings(p['categories']),
        disciplines: strings(p['disciplines']),
        keywords: strings(p['keywords']),
        updated: typeof p['updatedAt'] === 'number' ? p['updatedAt'] : 0,
    }));
    templates.sort((a, b) => b.updated - a.updated || a.name.localeCompare(b.name));
    return { version: 1, typst, generated, templates };
}

/** A catalog as `universeCatalog` wrote it (read back from JSON). Throws `TemplateError` when it is not one. */
export function parseUniverseCatalog(json: unknown): UniverseCatalog {
    if (!isRecord(json) || json['version'] !== 1 || typeof json['typst'] !== 'string' || !Array.isArray(json['templates'])) {
        throw new TemplateError('The Typst Universe catalog: unsupported version');
    }
    const templates = (json['templates'] as unknown[]).filter(
        (t): t is UniverseTemplate => isRecord(t) && typeof t['name'] === 'string' && typeof t['version'] === 'string' && Array.isArray(t['categories']),
    );
    return { version: 1, typst: json['typst'], generated: typeof json['generated'] === 'number' ? json['generated'] : 0, templates };
}

/** The catalog of Typst Universe templates for `typst`: the one at `url` (made ahead, such as daily), else, when that
 *  is missing, unreadable or for another Typst, made here from Universe's own index. */
export async function loadUniverseCatalog(url: string, typst: string, f: typeof fetch = fetch): Promise<UniverseCatalog> {
    try {
        const r = await f(url);
        if (r.ok) {
            const c = parseUniverseCatalog(await r.json());
            if (c.typst === typst) return c;
        }
    } catch {
        // Made from Universe's index below.
    }
    const r = await f(`${UNIVERSE}/index.json`);
    if (!r.ok) throw new TemplateError(`Typst Universe: the server answered ${r.status}`);
    return universeCatalog(await r.json(), typst, Date.now());
}

/** The templates of `catalog` under `kind` (all of them for `null`) that match every word of `query` in their name,
 *  description, authors, keywords, categories or disciplines, in catalog order. */
export function searchUniverse(catalog: UniverseCatalog, kind: UniverseKind | null, query: string): UniverseTemplate[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return catalog.templates.filter(t => {
        if (kind !== null && !kindsOf(t).includes(kind)) return false;
        if (!words.length) return true;
        const hay = [t.name, t.description, ...t.authors, ...t.keywords, ...t.categories, ...t.disciplines].join(' ').toLowerCase();
        return words.every(w => hay.includes(w));
    });
}

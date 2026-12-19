// The plugin sets: the most-downloaded community plugins that run without Node (no isDesktopOnly), ranked by
// Obsidian's own download counts, downloaded from the GitHub release each plugin's repository names into a local cache. Plugin code is
// never committed: licences vary.

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const RELEASES = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD';

export interface PluginEntry {
    id: string;
    repo: string;
    rank: number;
    downloads: number;
}

export interface CachedPlugin extends PluginEntry {
    dir: string;
    manifest: Record<string, unknown>;
    main: string;
    styles: string | undefined;
}

async function fetchText(url: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, { redirect: 'follow' });
        if (res.ok) return res.text();
        if (res.status === 404 || attempt >= 3) throw new Error(`${res.status} ${url}`);
        await new Promise(r => setTimeout(r, 1000 * 2 ** attempt));
    }
}

async function cached(cacheDir: string, name: string, url: string): Promise<string> {
    const path = join(cacheDir, name);
    if (existsSync(path)) return readFile(path, 'utf8');
    const text = await fetchText(url);
    await writeFile(path, text);
    return text;
}

/** Every community plugin, most downloaded first. */
export async function rankedPlugins(cacheDir: string): Promise<PluginEntry[]> {
    await mkdir(cacheDir, { recursive: true });
    const list = JSON.parse(await cached(cacheDir, 'community-plugins.json', `${RELEASES}/community-plugins.json`)) as { id: string; repo: string }[];
    const stats = JSON.parse(await cached(cacheDir, 'community-plugin-stats.json', `${RELEASES}/community-plugin-stats.json`)) as Record<string, { downloads?: number }>;
    return list
        .map(p => ({ id: p.id, repo: p.repo, rank: 0, downloads: stats[p.id]?.downloads ?? 0 }))
        .toSorted((a, b) => b.downloads - a.downloads)
        .map((p, i) => Object.assign(p, { rank: i + 1 }));
}

/**
 * The release of a plugin that Obsidian would install: the version named by manifest.json on the repository's default
 * branch, and that release's manifest.json, main.js and styles.css (if any), from the cache or GitHub. Null when it
 * cannot be fetched or its manifest names another id.
 */
export async function downloadPlugin(cacheDir: string, entry: PluginEntry): Promise<CachedPlugin | null> {
    try {
        const head = JSON.parse(await fetchText(`https://raw.githubusercontent.com/${entry.repo}/HEAD/manifest.json`)) as { version?: unknown };
        const version = typeof head.version === 'string' ? head.version : '';
        const dir = join(cacheDir, 'plugins', entry.id, version);
        await mkdir(dir, { recursive: true });
        const base = `https://github.com/${entry.repo}/releases/download/${version}`;
        const manifest = JSON.parse(await cached(dir, 'manifest.json', `${base}/manifest.json`)) as Record<string, unknown>;
        if (manifest['id'] !== entry.id) throw new Error(`manifest id ${String(manifest['id'])}`);
        const main = await cached(dir, 'main.js', `${base}/main.js`);
        let styles: string | undefined;
        try {
            styles = await cached(dir, 'styles.css', `${base}/styles.css`);
        } catch {
            styles = undefined;
        }
        return { ...entry, dir, manifest, main, styles };
    } catch (e) {
        console.error(`skip ${entry.id}: ${String(e)}`);
        return null;
    }
}

/**
 * The first `from + count` plugins that run without Node, ranked by downloads, with the first `from` dropped: the
 * development set is (0, 30), the held-out set (30, 30).
 */
export async function pluginSet(cacheDir: string, from: number, count: number): Promise<CachedPlugin[]> {
    const out: CachedPlugin[] = [];
    let seen = 0;
    for (const entry of await rankedPlugins(cacheDir)) {
        if (out.length >= count) break;
        const plugin = await downloadPlugin(cacheDir, entry);
        if (!plugin || plugin.manifest['isDesktopOnly'] === true) continue;
        if (seen++ < from) continue;
        out.push(plugin);
    }
    return out;
}

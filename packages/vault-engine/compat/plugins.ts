// The plugin sets: the most-downloaded community plugins that run without Node (no isDesktopOnly), pinned in
// plugins.lock.json (release version and main.js hash) so that a run judges the engine, not a plugin's new release. The
// files come from each plugin's GitHub release into a local cache. Plugin code is never committed: licences vary.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RELEASES = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD';
const LOCK = join(dirname(fileURLToPath(import.meta.url)), 'plugins.lock.json');

/** A plugin as the lock pins it: its rank by downloads when the lock was written, release version and main.js hash. */
export interface LockedPlugin {
    rank: number;
    id: string;
    repo: string;
    version: string;
    sha256: string;
}

export interface CachedPlugin extends LockedPlugin {
    manifest: Record<string, unknown>;
    main: string;
    styles: string | undefined;
}

/** The body of `url`; a failed or timed-out request is tried again, up to 4 times. Throws on 404 or the 4th failure. */
async function fetchText(url: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) }).catch((e: unknown) => String(e));
        if (typeof res !== 'string' && res.ok) return res.text();
        const failure = typeof res === 'string' ? res : String(res.status);
        if (failure === '404' || attempt >= 3) throw new Error(`${failure} ${url}`);
        await new Promise(r => setTimeout(r, 1000 * 2 ** attempt));
    }
}

async function cached(dir: string, name: string, url: string): Promise<string> {
    const path = join(dir, name);
    if (existsSync(path)) return readFile(path, 'utf8');
    const text = await fetchText(url);
    await writeFile(path, text);
    return text;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The release's manifest.json, main.js and styles.css (when it has one), from `cacheDir` or GitHub. */
async function release(cacheDir: string, id: string, repo: string, version: string): Promise<Omit<CachedPlugin, keyof LockedPlugin>> {
    const dir = join(cacheDir, 'plugins', id, version);
    await mkdir(dir, { recursive: true });
    const base = `https://github.com/${repo}/releases/download/${version}`;
    const manifest = JSON.parse(await cached(dir, 'manifest.json', `${base}/manifest.json`)) as Record<string, unknown>;
    if (manifest['id'] !== id) throw new Error(`${id}: manifest id ${String(manifest['id'])}`);
    const main = await cached(dir, 'main.js', `${base}/main.js`);
    const styles = await cached(dir, 'styles.css', `${base}/styles.css`).catch(() => undefined);
    return { manifest, main, styles };
}

/**
 * The locked plugins ranked `from` to `from + count - 1` among those that run without Node: the development set is
 * (0, 30), the held-out set (30, 30). Throws when a release cannot be fetched or its main.js differs from the lock.
 */
export async function pluginSet(cacheDir: string, from: number, count: number): Promise<CachedPlugin[]> {
    const lock = (JSON.parse(readFileSync(LOCK, 'utf8')) as LockedPlugin[]).slice(from, from + count);
    const out: CachedPlugin[] = [];
    for (const entry of lock) {
        const files = await release(cacheDir, entry.id, entry.repo, entry.version);
        if (sha256(files.main) !== entry.sha256) throw new Error(`${entry.id} ${entry.version}: main.js differs from plugins.lock.json`);
        out.push({ ...entry, ...files });
    }
    return out;
}

/**
 * Rewrites plugins.lock.json with the `count` most-downloaded community plugins that run without Node, today, each at
 * the version its repository's manifest.json names (the release Obsidian installs). Plugins whose release cannot be
 * fetched are left out, and said so.
 */
export async function updateLock(cacheDir: string, count: number): Promise<void> {
    const list = JSON.parse(await fetchText(`${RELEASES}/community-plugins.json`)) as { id: string; repo: string }[];
    const stats = JSON.parse(await fetchText(`${RELEASES}/community-plugin-stats.json`)) as Record<string, { downloads?: number }>;
    const ranked = list.toSorted((a, b) => (stats[b.id]?.downloads ?? 0) - (stats[a.id]?.downloads ?? 0));
    const lock: LockedPlugin[] = [];
    for (const [i, { id, repo }] of ranked.entries()) {
        if (lock.length >= count) break;
        try {
            const head = JSON.parse(await fetchText(`https://raw.githubusercontent.com/${repo}/HEAD/manifest.json`)) as { version?: unknown };
            const version = String(head.version);
            const files = await release(cacheDir, id, repo, version);
            if (files.manifest['isDesktopOnly'] !== true) lock.push({ rank: i + 1, id, repo, version, sha256: sha256(files.main) });
        } catch (e) {
            console.error(`left out ${id}: ${String(e)}`);
        }
    }
    await writeFile(LOCK, `${JSON.stringify(lock, null, 2)}\n`);
}

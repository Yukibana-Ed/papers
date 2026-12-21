// @vitest-environment happy-dom
// What a vault folder, a link or a path can make the engine do before anyone trusts it (the security review of
// 2026-12-21): a vault's plugins wait for this browser's yes, editor clicks open only web and mail links, and no path
// leaves the vault. Rendering attacks are in browser/security.spec.ts, since the sanitizer needs a real browser.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { linkAt } from '../src/editor.ts';
import { createEngine, MemoryAdapter, stopEngine } from '../src/index.ts';
import { resolveRelative } from '../src/util.ts';

afterEach(stopEngine);

const PLUGIN = `module.exports = class extends require('obsidian').Plugin { onload() { window.ranPlugin = (window.ranPlugin || 0) + 1; } };`;

const manifest = (id: string, name: string) => JSON.stringify({ id, name, version: '1.0.0', minAppVersion: '1.0.0', author: '', description: '' });

/** A vault listing three plugins: one as released, one changed after release, one the community list doesn't have. */
function vault(name: string): MemoryAdapter {
    const adapter = new MemoryAdapter(name);
    adapter.seed({
        'Note.md': '# Note\n',
        '.obsidian/community-plugins.json': '["runs", "changed", "local"]',
        '.obsidian/plugins/runs/manifest.json': manifest('runs', 'Runs at start'),
        '.obsidian/plugins/runs/main.js': PLUGIN,
        '.obsidian/plugins/changed/manifest.json': manifest('changed', 'Changed'),
        '.obsidian/plugins/changed/main.js': `${PLUGIN}\n// added`,
        '.obsidian/plugins/local/manifest.json': manifest('local', 'Local'),
        '.obsidian/plugins/local/main.js': PLUGIN,
    });
    return adapter;
}

/** The community list and the releases on GitHub, offline. */
const RELEASES: Record<string, string> = {
    'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD/community-plugins.json': JSON.stringify([
        { id: 'runs', name: 'Runs at start', author: 'a', description: '', repo: 'someone/runs' },
        { id: 'changed', name: 'Changed', author: 'b', description: '', repo: 'someone/changed' },
    ]),
    'https://github.com/someone/runs/releases/download/1.0.0/main.js': PLUGIN,
    'https://github.com/someone/changed/releases/download/1.0.0/main.js': PLUGIN,
};
const offline = (url: string) => Promise.resolve(url in RELEASES ? new Response(RELEASES[url]) : new Response('Not found', { status: 404 }));

const start = (adapter: MemoryAdapter) => createEngine({ adapter, containerEl: document.body.appendChild(document.createElement('div')), requestTransport: offline });
const prompt = () => document.querySelector<HTMLElement>('.modal.mod-trust');
const rows = () =>
    [...(prompt()?.querySelectorAll('.trust-plugin') ?? [])].map(row => ({
        name: row.querySelector('.trust-plugin-name')?.textContent,
        link: row.querySelector('a')?.getAttribute('href') ?? null,
        source: row.querySelector('.trust-plugin-source')?.textContent,
        status: row.querySelector('.trust-plugin-status')?.textContent,
    }));

describe('restricted mode', () => {
    it('runs none of a new vault’s plugins until this browser says yes, then remembers the yes', async () => {
        const app = await start(vault('restricted-yes'));
        expect(app.plugins.isEnabled()).toBe(false);
        expect(app.plugins.getPlugin('runs')).toBeNull();
        expect(await app.plugins.enablePlugin('runs')).toBe(false);
        await vi.waitFor(() => expect(prompt()).toBeTruthy());
        prompt()?.querySelector<HTMLButtonElement>('button.mod-cta')?.click();
        await vi.waitFor(() => expect(app.plugins.getPlugin('runs')).toBeTruthy());
        expect(prompt()).toBeNull();

        await stopEngine();
        const again = await start(vault('restricted-yes'));
        expect(again.plugins.getPlugin('runs')).toBeTruthy();
        await Promise.resolve();
        expect(prompt()).toBeNull();
    });

    it('links each plugin to its release by the community list, and says whether its code is that release’s', async () => {
        await start(vault('restricted-sources'));
        await vi.waitFor(() => expect(rows()).toHaveLength(3));
        await vi.waitFor(() => expect(rows().map(r => r.status)).not.toContain('Checking'));
        expect(rows()).toEqual([
            { name: 'Runs at start', link: 'https://github.com/someone/runs/releases/tag/1.0.0', source: 'someone/runs 1.0.0', status: 'Matches release' },
            { name: 'Changed', link: 'https://github.com/someone/changed/releases/tag/1.0.0', source: 'someone/changed 1.0.0', status: 'Differs from release' },
            { name: 'Local', link: null, source: 'local 1.0.0', status: 'Not in community list' },
        ]);
        prompt()?.querySelector<HTMLElement>('.modal-close-button')?.click();
    });

    it('keeps them off on Keep off or Escape, and asks again next time', async () => {
        const app = await start(vault('restricted-no'));
        await vi.waitFor(() => expect(prompt()).toBeTruthy());
        [...(prompt()?.querySelectorAll('button') ?? [])].find(b => b.textContent === 'Keep off')?.click();
        expect(prompt()).toBeNull();
        expect(app.plugins.getPlugin('runs')).toBeNull();
        expect(app.plugins.isEnabled()).toBe(false);

        await stopEngine();
        await start(vault('restricted-no'));
        await vi.waitFor(() => expect(prompt()).toBeTruthy());
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(prompt()).toBeNull();
    });

    it('stops every plugin when trust is taken back, keeping the enabled list', async () => {
        const app = await createEngine({ adapter: vault('restricted-off'), containerEl: document.body.appendChild(document.createElement('div')), trustPlugins: true });
        expect(app.plugins.getPlugin('runs')).toBeTruthy();
        await app.plugins.setEnable(false);
        expect(app.plugins.getPlugin('runs')).toBeNull();
        expect(await app.plugins.listedIds()).toEqual(['runs', 'changed', 'local']);
        expect(app.loadLocalStorage('trusted-plugins')).toBeNull();
    });

    it('the Community plugins page shows each plugin’s source, turns the vault’s plugins on, and turns one off or uninstalls it', async () => {
        const adapter = vault('plugins-page');
        const app = await start(adapter);
        await vi.waitFor(() => expect(prompt()).toBeTruthy());
        prompt()?.querySelector<HTMLElement>('.modal-close-button')?.click();
        app.setting.open();
        app.setting.openTabById('community-plugins');
        const page = () => document.querySelector('.vertical-tab-content:not([hidden])') ?? document.body;
        const plugins = () =>
            [...page().querySelectorAll('.setting-item.mod-plugin')].map(row => ({
                name: row.querySelector('.setting-item-name')?.textContent,
                status: row.querySelector('.trust-plugin-status')?.textContent,
                on: row.querySelector('.checkbox-container')?.classList.contains('is-enabled'),
                locked: row.querySelector('.checkbox-container')?.classList.contains('is-disabled'),
            }));
        await vi.waitFor(() => expect(plugins().map(p => p.status)).toEqual(['Differs from release', 'Not in community list', 'Matches release']));
        expect(plugins().map(p => [p.name, p.on, p.locked])).toEqual([
            ['Changed', true, true],
            ['Local', true, true],
            ['Runs at start', true, true],
        ]);

        page().querySelector<HTMLElement>('.setting-item:not(.mod-plugin) .checkbox-container')?.click();
        await vi.waitFor(() => expect(prompt()).toBeTruthy());
        prompt()?.querySelector<HTMLButtonElement>('button.mod-cta')?.click();
        await vi.waitFor(() => expect(app.plugins.getPlugin('runs')).toBeTruthy());
        await vi.waitFor(() => expect(plugins().map(p => p.locked)).toEqual([false, false, false]));

        page().querySelectorAll<HTMLElement>('.setting-item.mod-plugin')[0]?.querySelector<HTMLElement>('.checkbox-container')?.click();
        const listed = async () => JSON.parse(await adapter.read('.obsidian/community-plugins.json')) as unknown;
        await vi.waitFor(async () => expect(await listed()).toEqual(['runs', 'local']));
        expect(app.plugins.getPlugin('changed')).toBeNull();

        page().querySelectorAll<HTMLElement>('.setting-item.mod-plugin')[1]?.querySelector<HTMLElement>('.clickable-icon')?.click();
        await vi.waitFor(() => expect(plugins().map(p => p.name)).toEqual(['Changed', 'Runs at start']));
        expect(await adapter.exists('.obsidian/plugins/local')).toBe(false);
        expect(await listed()).toEqual(['runs']);
        app.setting.close();
    });
});

describe('links and paths', () => {
    it('opens only http, https and mailto links from the editor', () => {
        expect(linkAt('[a](https://example.com)', 2)).toEqual({ target: 'https://example.com', external: true });
        expect(linkAt('mailto:a@example.com is bare', 0)).toBeNull();
        expect(linkAt('[m](mailto:a@example.com)', 2)).toEqual({ target: 'mailto:a@example.com', external: true });
        expect(linkAt('[a](javascript:alert(1))', 2)).toBeNull();
        expect(linkAt('javascript://x%0aalert(1)', 3)).toBeNull();
        expect(linkAt('[d](data:text/html,hi)', 2)).toBeNull();
        expect(linkAt('[f](file:///etc/passwd)', 2)).toBeNull();
        expect(linkAt('[[Note]]', 3)).toEqual({ target: 'Note', external: false });
    });

    it('resolves ./ and ../ from the linking note’s folder, and never above the vault', () => {
        expect(resolveRelative('./x.md', 'A/B')).toBe('A/B/x.md');
        expect(resolveRelative('../x.md', 'A/B')).toBe('A/x.md');
        expect(resolveRelative('../x.md', '')).toBeNull();
        expect(resolveRelative('../../x.md', 'A')).toBeNull();
    });

    it('makes a missing linked note beside the linking note, and none for a link out of the vault', async () => {
        const adapter = new MemoryAdapter('links');
        adapter.seed({ 'Sub/Rel.md': '' });
        const app = await createEngine({ adapter, containerEl: document.body.appendChild(document.createElement('div')), restoreLayout: false });
        await app.workspace.openLinkText('./Sibling', 'Sub/Rel.md');
        expect(app.vault.getFileByPath('Sub/Sibling.md')).toBeTruthy();
        await app.workspace.openLinkText('../../outside.md', 'Sub/Rel.md');
        expect(
            app.vault
                .getFiles()
                .map(f => f.path)
                .toSorted(),
        ).toEqual(['Sub/Rel.md', 'Sub/Sibling.md']);
    });

    it('refuses . and .. segments when making, copying or moving files', async () => {
        const app = await start(new MemoryAdapter('paths'));
        await expect(app.vault.create('../outside.md', '')).rejects.toThrow('Not a path inside the vault');
        await expect(app.vault.createFolder('a/./b')).rejects.toThrow('Not a path inside the vault');
        const file = await app.vault.create('in.md', '');
        await expect(app.vault.rename(file, 'a/../../b.md')).rejects.toThrow('Not a path inside the vault');
        await expect(app.vault.copy(file, '..')).rejects.toThrow('Not a path inside the vault');
        expect(await adapterPaths(app.vault.adapter)).toEqual(['in.md']);
    });
});

async function adapterPaths(adapter: { list(path: string): Promise<{ files: string[] }> }): Promise<string[]> {
    return (await adapter.list('')).files.filter(p => !p.startsWith('.obsidian/'));
}

// @vitest-environment happy-dom
// What plugins expect beyond the documented API, read off the plugins' own code: Node's error codes, core plugins that
// are off when the engine lacks them, and embeds that save what is typed into them.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MemoryAdapter, createEngine, stopEngine, type App } from '../src/index.ts';
import { readCanvas } from '../src/canvas.ts';
import { MarkdownEmbed } from '../src/embed.ts';
import { subpathRange } from '../src/render.ts';
import { Setting, SettingGroup } from '../src/settings.ts';
import { ItemView, MarkdownView } from '../src/views.ts';

afterEach(stopEngine);

async function engine(files: Record<string, string>, trustPlugins = false): Promise<{ app: App; adapter: MemoryAdapter }> {
    const adapter = new MemoryAdapter(`expectations-${Math.random()}`);
    adapter.seed(files);
    const app = await createEngine({ adapter, containerEl: document.body.appendChild(document.createElement('div')), trustPlugins });
    return { app, adapter };
}

describe('file errors', () => {
    it('a missing file has the code ENOENT, whatever was tried', async () => {
        const { adapter } = await engine({ 'd/a.md': '' });
        const code = async (run: () => Promise<unknown>) => {
            try {
                await run();
            } catch (e) {
                return Reflect.get(Object(e) as object, 'code') as unknown;
            }
            return 'no error';
        };
        expect(await code(() => adapter.read('no.md'))).toBe('ENOENT');
        expect(await code(async () => adapter.remove('no.md'))).toBe('ENOENT');
        expect(await code(async () => adapter.rename('no.md', 'b.md'))).toBe('ENOENT');
        expect(await code(() => adapter.rmdir('d', false))).toBe('ENOTEMPTY');
    });
});

describe('recent files', () => {
    it('lists what was opened, in one tab or several, by kind; renames follow', async () => {
        const { app } = await engine({ 'a.md': '', 'b.md': '', 'c.canvas': '' });
        for (const link of ['a', 'b', 'c.canvas', 'a']) await app.workspace.openLinkText(link, '');
        expect(app.workspace.getLastOpenFiles()).toEqual(['a.md', 'c.canvas', 'b.md']);
        const file = app.vault.getFileByPath('b.md');
        if (!file) throw new Error('no b.md');
        await app.vault.rename(file, 'd.md');
        const kinds = { showMarkdown: true, showCanvas: false, showImages: true, showNonImageAttachments: true };
        expect(app.workspace.getRecentFiles({ ...kinds, maxCount: 5 })).toEqual(['a.md', 'd.md']);
        expect(app.workspace.getRecentFiles({ ...kinds, maxCount: 1 })).toEqual(['a.md']);
    });
});

describe('core plugins', () => {
    it('those the engine lacks are there, and off', async () => {
        const { app } = await engine({});
        const { internalPlugins } = app;
        expect(internalPlugins.getEnabledPluginById('switcher')).not.toBeNull();
        expect(internalPlugins.getEnabledPluginById('canvas')).not.toBeNull();
        for (const id of ['bases', 'graph', 'global-search', 'page-preview', 'sync']) {
            expect(internalPlugins.getPluginById(id), id).not.toBeNull();
            expect(internalPlugins.getEnabledPluginById(id), id).toBeNull();
        }
    });
});

describe('embeds', () => {
    const NOTE = '# A\n\none\n\n## B\n\ntwo ^id\n\n# C\n\nthree\n';

    it('a subpath names a heading with what is under it, or a block', () => {
        const part = (subpath: string) => {
            const r = subpathRange(NOTE, subpath);
            return r && NOTE.slice(...r).trim();
        };
        expect(part('#A')).toBe('# A\n\none\n\n## B\n\ntwo ^id');
        expect(part('#A#B')).toBe('## B\n\ntwo ^id');
        expect(part('#^id')).toBe('two ^id');
    });

    async function open(app: App): Promise<{ embed: MarkdownEmbed; type: (text: string) => void }> {
        const embed = new MarkdownEmbed({ app, containerEl: document.body.createDiv() }, app.vault.getFileByPath('n.md'), '#C');
        embed.load();
        await embed.loadFile();
        embed.editable = true;
        embed.showEditor();
        return { embed, type: text => embed.editor?.replaceRange(text, { line: 2, ch: 0 }) };
    }

    it('saves what is typed into its part of the note, at once when it closes', async () => {
        const { app, adapter } = await engine({ 'n.md': NOTE });
        const { embed, type } = await open(app);
        type('X');
        embed.unload();
        await expect.poll(() => adapter.read('n.md')).toBe(NOTE.replace('three', 'Xthree'));
    });

    it('writes nothing when someone else changed that part', async () => {
        const { app, adapter } = await engine({ 'n.md': NOTE });
        const { embed, type } = await open(app);
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        type('X');
        await adapter.write('n.md', 'something else\n');
        embed.unload();
        await expect.poll(() => error.mock.calls.length).toBe(1);
        expect(String(error.mock.calls[0]?.[0])).toContain('not saved');
        expect(await adapter.read('n.md')).toBe('something else\n');
        error.mockRestore();
    });
});

describe('file views', () => {
    it('still know their file when they unload, and not after', async () => {
        const { app } = await engine({ 'a.md': '' });
        await app.workspace.openLinkText('a', '');
        const view = app.workspace.getActiveViewOfType(MarkdownView);
        if (!view) throw new Error('no view');
        let seen: string | undefined;
        view.register(() => (seen = view.file?.path));
        await view.close();
        expect(seen).toBe('a.md');
        expect(view.file).toBeNull();
    });
});

describe('leaves', () => {
    it('given two views at once show the later one, and close the other', async () => {
        const { app } = await engine({ 'a.md': 'a', 'b.md': 'b' });
        const closed: string[] = [];
        const opened: string[] = [];
        for (const type of ['one', 'two']) {
            app.viewRegistry.registerView(
                type,
                leaf =>
                    new (class extends ItemView {
                        getViewType = () => type;
                        getDisplayText = () => type;
                        override async onOpen() {
                            opened.push(type);
                            await new Promise(r => setTimeout(r, 5));
                        }
                        override onunload() {
                            closed.push(type);
                        }
                    })(leaf),
            );
        }
        const leaf = app.workspace.getLeaf(false);
        await Promise.all([leaf.setViewState({ type: 'one' }), leaf.setViewState({ type: 'two' })]);
        expect(leaf.view.getViewType()).toBe('two');
        expect(leaf.containerEl.querySelectorAll('.workspace-leaf-content')).toHaveLength(1);
        expect(opened.filter(t => t === 'one')).toEqual(closed);
    });
});

describe('canvas files', () => {
    it('an empty file is an empty canvas, and anything but a canvas is none', () => {
        expect(readCanvas('')).toMatchObject({ nodes: [], edges: [] });
        for (const text of ['{', '[]', '"x"', 'null']) expect(readCanvas(text), text).toBeNull();
    });
});

describe('settings', () => {
    it('classes in a list may hold several, as plugins write them', async () => {
        await engine({});
        expect(createDiv({ cls: ['a b', 'c'] }).className).toBe('a b c');
    });

    it('a row can be hidden or open another page; a group puts its buttons beside the heading', async () => {
        await engine({});
        const el = createDiv();
        let opened = 0;
        const row = new Setting(el).setName('Go').setNavigable(() => opened++);
        row.settingEl.click();
        expect(opened).toBe(1);
        expect(row.setVisibility(false).settingEl.style.display).toBe('none');

        const group = new SettingGroup(el).setHeading('Heading');
        group.addExtraButton(b => b.setIcon('x')).addExtraButton(b => b.setIcon('y'));
        expect(group.headerEl.children).toHaveLength(2);
        expect(group.controlEl.children).toHaveLength(2);
    });
});

describe('platform', () => {
    const vault = (main: string) => ({
        '.obsidian/community-plugins.json': '["p"]',
        '.obsidian/plugins/p/manifest.json': JSON.stringify({ id: 'p', name: 'P', version: '1.0.0', minAppVersion: '1.0.0', author: '', description: '' }),
        '.obsidian/plugins/p/main.js': main,
    });

    it('a plugin that fails for want of Node on the desktop runs as on a tablet, and its first try leaves nothing', async () => {
        const { app } = await engine(
            vault(`
                const { Platform, Plugin } = require('obsidian');
                module.exports = class extends Plugin {
                    onload() {
                        this.addCommand({ id: Platform.isDesktop ? 'desktop' : 'tablet', name: 'x', callback() {} });
                        if (Platform.isDesktop) require('http').createServer();
                    }
                };`),
            true,
        );
        expect(app.plugins.loadErrors.size).toBe(0);
        expect(app.plugins.enabledPlugins.has('p')).toBe(true);
        expect(Object.keys(app.commands.commands).filter(c => c.startsWith('p:'))).toEqual(['p:tablet']);
    });

    it('a plugin that fails either way reports its first error', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { app } = await engine(
            vault(`
                const { Platform, Plugin } = require('obsidian');
                module.exports = class extends Plugin { onload() { throw new Error(Platform.isDesktop ? 'first' : 'second'); } };`),
            true,
        );
        expect(String(app.plugins.loadErrors.get('p'))).toBe('Error: first');
        expect(app.plugins.enabledPlugins.has('p')).toBe(false);
        error.mockRestore();
    });
});

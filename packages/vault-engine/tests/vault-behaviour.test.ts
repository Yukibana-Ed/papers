// @vitest-environment happy-dom
// What the review of the engine found unguarded: writes plugins make to an open note, concurrent Vault.process calls,
// deleting folders, front matter whose values contain `---`, links to note names with dots, block ids in any case,
// ES5 subclasses whose base constructor closes over `this`, and what a disabled plugin leaves behind.
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryAdapter, createEngine, stopEngine, type AdapterChange, type App } from '../src/index.ts';
import { getFrontMatterInfo } from '../src/util.ts';
import { resolveSubpath } from '../src/metadata.ts';
import { parseMetadata } from '../src/markdown-parse.ts';
import { MarkdownView } from '../src/views.ts';
import { MarkdownPreviewRenderer } from '../src/render.ts';
import { TextComponent } from '../src/settings.ts';
import { es5Callable } from '../src/events.ts';

afterEach(stopEngine);

const PLUGIN = `
const { Plugin } = require('obsidian');
module.exports = class P extends Plugin {
    onload() {
        this.addCommand({ id: 'go', name: 'Go', callback: () => {} });
        this.addRibbonIcon('dice', 'Roll', () => {});
        this.registerMarkdownCodeBlockProcessor('pblock', (src, el) => el.setText(src));
        this.registerEvent(this.app.vault.on('modify', () => { window.pluginSawModify = (window.pluginSawModify || 0) + 1; }));
    }
};
`;

async function engine(files: Record<string, string>, changes?: AdapterChange[]): Promise<{ app: App; adapter: MemoryAdapter }> {
    const adapter = new MemoryAdapter(`behaviour-${Math.random()}`);
    adapter.seed({
        '.obsidian/community-plugins.json': '["p"]',
        '.obsidian/plugins/p/manifest.json': JSON.stringify({ id: 'p', name: 'P', version: '1.0.0', minAppVersion: '1.0.0', author: '', description: '' }),
        '.obsidian/plugins/p/main.js': PLUGIN,
        ...files,
    });
    if (changes) adapter.onChange = c => changes.push(c);
    const app = await createEngine({ adapter, containerEl: document.body.appendChild(document.createElement('div')), trustPlugins: true });
    return { app, adapter };
}

describe('writes', () => {
    it('an open note shows what a plugin wrote to it, so the next edit does not overwrite that', async () => {
        const { app } = await engine({ 'a.md': 'one\n' });
        const file = app.vault.getFileByPath('a.md');
        if (!file) throw new Error('no a.md');
        const leaf = app.workspace.getLeaf(false);
        await leaf.openFile(file);
        const view = leaf.view;
        if (!(view instanceof MarkdownView)) throw new Error('not a MarkdownView');
        await app.vault.process(file, s => `${s}two\n`);
        await new Promise(r => setTimeout(r, 0));
        expect(view.editor.getValue()).toBe('one\ntwo\n');
        view.editor.replaceRange('X', { line: 0, ch: 0 });
        await view.save();
        expect(await app.vault.read(file)).toBe('Xone\ntwo\n');
    });

    it('Vault.process calls on one file run one after another', async () => {
        const { app } = await engine({ 'n.md': '0' });
        const file = app.vault.getFileByPath('n.md');
        if (!file) throw new Error('no n.md');
        await Promise.all([app.vault.process(file, s => `${s}A`), app.vault.process(file, s => `${s}B`)]);
        expect(await app.vault.read(file)).toBe('0AB');
    });

    it('deleting a folder reports every file in it, so stored copies go too', async () => {
        const changes: AdapterChange[] = [];
        const { app } = await engine({ 'd/x.md': '', 'd/e/y.md': '' }, changes);
        const folder = app.vault.getFolderByPath('d');
        if (!folder) throw new Error('no d');
        await app.vault.delete(folder, true);
        expect(changes.filter(c => c.kind === 'remove').map(c => c.path)).toEqual(expect.arrayContaining(['d/x.md', 'd/e/y.md']));
    });
});

describe('front matter (Help: Properties)', () => {
    it('ends only at a line that is `---`, not at a value ending in ---', () => {
        const text = '---\nsep: ---\nb: c\n---\nbody';
        const info = getFrontMatterInfo(text);
        expect(info.frontmatter).toBe('sep: ---\nb: c\n');
        expect(text.slice(info.contentStart)).toBe('body');
        expect(parseMetadata(text).frontmatter).toEqual({ sep: '---', b: 'c' });
        expect(getFrontMatterInfo('---\n---\nx').exists).toBe(true);
    });
});

describe('links (Help: Internal links)', () => {
    it('resolve to notes whose names contain dots', async () => {
        const { app } = await engine({ 'v1.2.md': '', 'Meeting 2024.01.15.md': '', 'img.png': '' });
        expect(app.metadataCache.getFirstLinkpathDest('v1.2', '')?.path).toBe('v1.2.md');
        expect(app.metadataCache.getFirstLinkpathDest('Meeting 2024.01.15', '')?.path).toBe('Meeting 2024.01.15.md');
        expect(app.metadataCache.getFirstLinkpathDest('img.png', '')?.path).toBe('img.png');
    });

    it('find block ids in any case and headings by their text', () => {
        const cache = parseMetadata('# Top\n\n## Part B\n\ntext ^AbC\n\n## Next\n');
        expect(resolveSubpath(cache, '#^abc')?.type).toBe('block');
        expect(resolveSubpath(cache, '#^ABC')?.type).toBe('block');
        expect(resolveSubpath(cache, '#Top#Part B')?.start.line).toBe(2);
    });
});

describe('plugins', () => {
    it('an ES5 subclass of a component keeps the callbacks its base constructor set up', () => {
        const Text = es5Callable(TextComponent);
        function Old(this: TextComponent, el: HTMLElement): TextComponent {
            const self = (Text as unknown as (this: unknown, el: HTMLElement) => TextComponent).call(this, el);
            return self;
        }
        Object.setPrototypeOf(Old.prototype, TextComponent.prototype);
        const OldCtor = Old as unknown as new (el: HTMLElement) => TextComponent;
        const c = new OldCtor(document.createElement('div'));
        let seen = '';
        c.onChange(v => (seen = v));
        c.inputEl.value = 'typed';
        c.inputEl.dispatchEvent(new Event('input'));
        expect(seen).toBe('typed');
    });

    it('a disabled plugin leaves no command, ribbon button, code block processor or event listener behind', async () => {
        const { app } = await engine({ 'a.md': '' });
        expect(app.commands.findCommand('p:go')).toBeTruthy();
        expect(app.dom.appContainerEl.querySelector('[data-ribbon-id="p:Roll"]')).toBeTruthy();
        expect(MarkdownPreviewRenderer.codeBlockProcessors.has('pblock')).toBe(true);
        await app.plugins.disablePlugin('p');
        expect(app.commands.findCommand('p:go')).toBeUndefined();
        expect(app.hotkeyManager.getDefaultHotkeys('p:go')).toBeUndefined();
        expect(app.dom.appContainerEl.querySelector('[data-ribbon-id="p:Roll"]')).toBeNull();
        expect(MarkdownPreviewRenderer.codeBlockProcessors.has('pblock')).toBe(false);
        const w = window as unknown as { pluginSawModify?: number };
        w.pluginSawModify = 0;
        const file = app.vault.getFileByPath('a.md');
        if (file) await app.vault.modify(file, 'x');
        expect(w.pluginSawModify).toBe(0);
    });
});

describe('renames (Help: Internal links, "Automatically update internal links")', () => {
    it('rewrite the links that resolved to the note, in their own form, and leave links to a namesake alone', async () => {
        const { app } = await engine({
            'A/Note.md': '# H\n',
            'B/Note.md': '',
            'A/x.md': 'See [[Note]], [[Note#H|the heading]], ![[Note|100]] and [t](Note.md#H).\n\n| a | b |\n| - | - |\n| c | [[Note\\|alias]] |\n',
            'B/y.md': 'Mine: [[Note]]\n',
        });
        const note = app.vault.getFileByPath('A/Note.md');
        if (!note) throw new Error('no A/Note.md');
        await app.fileManager.renameFile(note, 'A/Renamed.md');
        expect(await app.vault.adapter.read('A/x.md')).toBe(
            'See [[Renamed]], [[Renamed#H|the heading]], ![[Renamed|100]] and [t](Renamed.md#H).\n\n| a | b |\n| - | - |\n| c | [[Renamed\\|alias]] |\n',
        );
        expect(await app.vault.adapter.read('B/y.md')).toBe('Mine: [[Note]]\n');
    });
});

describe('new files', () => {
    it('are numbered past taken names in any case, and attachments go where the setting says for their note', async () => {
        const { app } = await engine({ 'Untitled.md': '', 'untitled 1.md': '', 'N/n.md': '', 'N/img/p.png': '', '.obsidian/app.json': '{"attachmentFolderPath":"./img"}' });
        expect((await app.fileManager.createNewMarkdownFile(null)).path).toBe('Untitled 2.md');
        expect(await app.fileManager.getAvailablePathForAttachment('p.png', 'N/n.md')).toBe('N/img/p 1.png');
        expect(await app.fileManager.getAvailablePathForAttachment('p.png')).toBe('img/p.png');
    });
});

describe('saving', () => {
    it('writes what was typed at once when the page is hidden or left, not two seconds later', async () => {
        const { app } = await engine({ 'a.md': 'one\n' });
        const file = app.vault.getFileByPath('a.md');
        if (!file) throw new Error('no a.md');
        const leaf = app.workspace.getLeaf(false);
        await leaf.openFile(file);
        const view = leaf.view;
        if (!(view instanceof MarkdownView)) throw new Error('not a MarkdownView');
        view.editor.replaceRange('X', { line: 0, ch: 0 });
        view.requestSave();
        window.dispatchEvent(new Event('pagehide'));
        await new Promise(r => setTimeout(r, 0));
        expect(await app.vault.adapter.read('a.md')).toBe('Xone\n');
    });

    it('writes what was typed when the tab closes, and nothing after', async () => {
        const { app } = await engine({ 'a.md': 'one\n' });
        const file = app.vault.getFileByPath('a.md');
        if (!file) throw new Error('no a.md');
        const leaf = app.workspace.getLeaf(false);
        await leaf.openFile(file);
        const view = leaf.view;
        if (!(view instanceof MarkdownView)) throw new Error('not a MarkdownView');
        view.editor.replaceRange('X', { line: 0, ch: 0 });
        view.requestSave();
        await view.close();
        expect(await app.vault.adapter.read('a.md')).toBe('Xone\n');
        await view.requestSave.run();
        await new Promise(r => setTimeout(r, 0));
        expect(await app.vault.adapter.read('a.md')).toBe('Xone\n');
    });
});

describe('plugin lifecycle', () => {
    const failing = `module.exports = class extends require('obsidian').Plugin {
        onload() { this.addCommand({ id: 'half', name: 'Half', callback: () => {} }); throw new Error('boom'); }
    };`;
    const versioned = (n: number) => `module.exports = class extends require('obsidian').Plugin { onload() { window.pluginVersion = ${n}; } };`;
    const manifest = (id: string) => ({ id, name: id, version: '1.0.0', minAppVersion: '1.0.0', author: '', description: '' });

    it('a plugin whose onload throws leaves nothing it registered behind', async () => {
        const { app } = await engine({
            '.obsidian/community-plugins.json': '["bad"]',
            '.obsidian/plugins/bad/manifest.json': JSON.stringify(manifest('bad')),
            '.obsidian/plugins/bad/main.js': failing,
        });
        expect(app.plugins.loadErrors.has('bad')).toBe(true);
        expect(app.commands.findCommand('bad:half')).toBeUndefined();
        expect(app.plugins.getPlugin('bad')).toBeNull();
    });

    it('installing a plugin again runs the new code once it is enabled', async () => {
        const { app } = await engine({});
        const w = window as unknown as { pluginVersion?: number };
        await app.plugins.install({ manifest: manifest('v'), main: versioned(1) });
        await app.plugins.enablePluginAndSave('v');
        expect(w.pluginVersion).toBe(1);
        await app.plugins.install({ manifest: manifest('v'), main: versioned(2) });
        await app.plugins.enablePluginAndSave('v');
        expect(w.pluginVersion).toBe(2);
    });

    it('refuses plugin ids and theme names that are not one folder name', async () => {
        const { app } = await engine({});
        await expect(app.plugins.install({ manifest: manifest('../escape'), main: versioned(0) })).rejects.toThrow('Not a plugin id');
        await expect(app.customCss.installTheme({ name: 'a/b', version: '1', minAppVersion: '1', author: '' }, '')).rejects.toThrow('Not a theme name');
    });

    it('applies a snippet toggled on and off quickly at most once', async () => {
        const { app } = await engine({ '.obsidian/snippets/s.css': 'body { --x: 1 }' });
        await app.customCss.readSnippets();
        for (const on of [true, false, true, true]) app.customCss.setCssEnabledStatus('s', on);
        await new Promise(r => setTimeout(r, 10));
        expect(document.head.querySelectorAll('style[data-snippet="s"]')).toHaveLength(1);
        app.customCss.setCssEnabledStatus('s', false);
        await new Promise(r => setTimeout(r, 10));
        expect(document.head.querySelectorAll('style[data-snippet="s"]')).toHaveLength(0);
    });
});

// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';

import { createEngine, MemoryAdapter } from '../src/index.ts';
import { MarkdownRenderer } from '../src/render.ts';
import { Component } from '../src/events.ts';

const pluginCode = `
const { Plugin, PluginSettingTab, Setting, Notice } = require('obsidian');
const { EditorView } = require('@codemirror/view');
class Tab extends PluginSettingTab {
    display() { this.containerEl.empty(); new Setting(this.containerEl).setName('Greeting').addText(t => t.setValue(this.plugin.settings.greeting)); }
}
// ES5-compiled subclass, as 13 of the top 263 mobile plugins ship.
var Old = (function (_super) {
    function Old() { var _this = _super.call(this) || this; _this.old = true; return _this; }
    Old.prototype = Object.create(_super.prototype);
    Old.prototype.constructor = Old;
    return Old;
}(require('obsidian').Component));
module.exports = class Hello extends Plugin {
    async onload() {
        this.settings = Object.assign({ greeting: 'hi' }, await this.loadData());
        this.addCommand({ id: 'say', name: 'Say hello', callback: () => { this.said = (this.said || 0) + 1; } });
        this.addRibbonIcon('dice', 'Hello', () => {});
        this.addSettingTab(new Tab(this.app, this));
        this.registerMarkdownCodeBlockProcessor('hello', (src, el) => { el.createEl('b', { text: src.trim().toUpperCase() }); });
        this.registerEditorExtension(EditorView.lineWrapping);
        this.old = new Old();
        await this.saveData(this.settings);
    }
};
`;

function vault(): MemoryAdapter {
    const adapter = new MemoryAdapter('test');
    adapter.seed({
        'Alpha.md': '---\ntags: [a]\n---\n# Alpha\n\nSee [[Beta]] and [[Missing]].\n\n```hello\nworld\n```\n',
        'Beta.md': '# Beta\n\nBack to [[Alpha#Alpha]]. #tag\n',
        '.obsidian/community-plugins.json': '["hello"]',
        '.obsidian/plugins/hello/manifest.json': JSON.stringify({ id: 'hello', name: 'Hello', version: '1.0.0', minAppVersion: '1.0.0', author: 'x', description: 'x' }),
        '.obsidian/plugins/hello/main.js': pluginCode,
    });
    return adapter;
}

describe('engine', () => {
    it('loads a vault and a plugin, and runs its command, code block and settings', async () => {
        const containerEl = document.createElement('div');
        document.body.appendChild(containerEl);
        const app = await createEngine({ adapter: vault(), containerEl, openPath: 'Alpha.md', trustPlugins: true });
        expect([...app.plugins.loadErrors]).toEqual([]);
        const plugin = app.plugins.getPlugin('hello') as unknown as { said?: number; old: { old: boolean; _loaded: boolean } };
        expect(plugin).toBeTruthy();
        expect(plugin.old.old).toBe(true);
        expect(plugin.old._loaded).toBe(false);
        expect(app.commands.executeCommandById('hello:say')).toBe(true);
        expect(plugin.said).toBe(1);
        expect(app.metadataCache.resolvedLinks['Alpha.md']).toEqual({ 'Beta.md': 1 });
        expect(app.metadataCache.unresolvedLinks['Alpha.md']).toEqual({ Missing: 1 });
        expect(await app.vault.adapter.read('.obsidian/plugins/hello/data.json')).toContain('greeting');
        expect(app.workspace.getActiveFile()?.path).toBe('Alpha.md');

        const el = document.body.createDiv();
        await MarkdownRenderer.render(app, '```hello\nworld\n```\n\n[[Beta]] ==hi==', el, 'Alpha.md', new Component());
        expect(el.querySelector('.block-language-hello b')?.textContent).toBe('WORLD');
        expect(el.querySelector('a.internal-link')?.getAttribute('data-href')).toBe('Beta');
        expect(el.querySelector('mark')?.textContent).toBe('hi');

        app.setting.open();
        app.setting.openTabById('hello');
        expect(document.querySelector('.setting-item-name')?.textContent).toBe('Greeting');
    });
});

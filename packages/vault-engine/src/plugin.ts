// Plugins: the Plugin base class with everything it registers, and the plugin manager that loads released main.js files.

import type { Extension } from '@codemirror/state';
import type { App, Command } from './app.ts';
import type { EditorSuggest } from './editor.ts';
import { Component } from './events.ts';
import { setIcon } from './icons.ts';
import { requestUrl } from './network.ts';
import { MarkdownPreviewRenderer, type MarkdownPostProcessor, type MarkdownPostProcessorContext } from './render.ts';
import type { PluginSettingTab } from './settings.ts';
import type { ViewCreator } from './workspace.ts';

/** A plugin's manifest.json. */
export interface PluginManifest {
    id: string;
    name: string;
    version: string;
    minAppVersion: string;
    description: string;
    author: string;
    authorUrl?: string;
    isDesktopOnly?: boolean;
    dir?: string;
    fundingUrl?: string | Record<string, string>;
}

/** The base class of every plugin's main class. */
export abstract class Plugin extends Component {
    app: App;
    manifest: PluginManifest;

    constructor(app: App, manifest: PluginManifest) {
        super();
        this.app = app;
        this.manifest = manifest;
    }

    /** Called when the user enables the plugin (not on every start). */
    onUserEnable(): void {}

    /** Adds a ribbon button; returns it. */
    addRibbonIcon(icon: string, title: string, callback: (evt: MouseEvent) => unknown): HTMLElement {
        const el = this.app.workspace.leftRibbon.addRibbonItemButton(`${this.manifest.id}:${title}`, icon, title, callback);
        this.register(() => el.detach());
        return el;
    }

    /** Adds a status bar item; returns it. */
    addStatusBarItem(): HTMLElement {
        const el = this.app.statusBar.containerEl.createDiv('status-bar-item');
        el.addClass(`plugin-${this.manifest.id.toLowerCase().replace(/[^_a-z0-9-]/g, '-')}`);
        this.register(() => el.detach());
        return el;
    }

    /** Adds a command, its id prefixed with the plugin's id; returns it. */
    addCommand(command: Command): Command {
        const full: Command = { ...command, id: `${this.manifest.id}:${command.id}`, name: `${this.manifest.name}: ${command.name}` };
        this.app.commands.addCommand(full);
        this.register(() => this.app.commands.removeCommand(full.id));
        return full;
    }

    /** Removes a command this plugin added. */
    removeCommand(commandId: string): void {
        this.app.commands.removeCommand(`${this.manifest.id}:${commandId}`);
    }

    /** Adds a settings page. */
    addSettingTab(settingTab: PluginSettingTab): void {
        this.app.setting.addSettingTab(settingTab);
        this.register(() => this.app.setting.removeSettingTab(settingTab));
    }

    /** Registers a view type. */
    registerView(type: string, viewCreator: ViewCreator): void {
        this.app.viewRegistry.registerView(type, viewCreator);
        this.register(() => {
            this.app.workspace.detachLeavesOfType(type);
            this.app.viewRegistry.unregisterView(type);
        });
    }

    /** Opens files with these extensions in `viewType`. */
    registerExtensions(extensions: string[], viewType: string): void {
        this.app.viewRegistry.registerExtensions(extensions, viewType);
        this.register(() => this.app.viewRegistry.unregisterExtensions(extensions));
    }

    /** Runs `postProcessor` on every rendered section; returns it. */
    registerMarkdownPostProcessor(postProcessor: MarkdownPostProcessor, sortOrder?: number): MarkdownPostProcessor {
        MarkdownPreviewRenderer.registerPostProcessor(postProcessor, sortOrder);
        this.register(() => MarkdownPreviewRenderer.unregisterPostProcessor(postProcessor));
        return postProcessor;
    }

    /** Renders fenced code blocks of `language` with `handler`. */
    registerMarkdownCodeBlockProcessor(
        language: string,
        handler: (source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) => Promise<unknown> | void,
        _sortOrder?: number,
    ): MarkdownPostProcessor {
        const pp = MarkdownPreviewRenderer.createCodeBlockPostProcessor(language, handler);
        this.register(() => MarkdownPreviewRenderer.codeBlockProcessors.delete(language));
        return pp;
    }

    /** Adds CodeMirror 6 extensions to every editor; the array may be changed later, followed by workspace.updateOptions(). */
    registerEditorExtension(extension: Extension): void {
        const list = Array.isArray(extension) ? (extension as unknown[]) : [extension];
        this.app.workspace.registeredEditorExtensions.push(list);
        this.app.workspace.updateOptions();
        this.register(() => {
            this.app.workspace.registeredEditorExtensions.remove(list);
            this.app.workspace.updateOptions();
        });
    }

    /** Adds a suggester to the editor. */
    registerEditorSuggest(editorSuggest: EditorSuggest<unknown>): void {
        this.app.workspace.editorSuggests.push(editorSuggest);
        this.register(() => this.app.workspace.editorSuggests.remove(editorSuggest));
    }

    /** Handles `obsidian://action` URLs. */
    registerObsidianProtocolHandler(action: string, handler: (params: Record<string, string>) => unknown): void {
        this.app.protocolHandlers.set(action, handler);
        this.register(() => this.app.protocolHandlers.delete(action));
    }

    /** Makes a view a source of hover link previews. */
    registerHoverLinkSource(id: string, info: { display: string; defaultMod: boolean }): void {
        this.app.workspace.registerHoverLinkSource(id, info);
        this.register(() => this.app.workspace.unregisterHoverLinkSource(id));
    }

    /** Called when data.json changed outside the plugin. */
    onExternalSettingsChange(): void {}

    private dataPath(): string {
        return `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/data.json`;
    }

    /** The plugin's data.json, or null. */
    /** Command-line handlers (Obsidian's CLI); the engine has no command line, so this only records nothing. */
    registerCliHandler(_command: string, _handler: (...args: unknown[]) => unknown): void {}

    /** Bases views; the engine has no Bases, so the view is never shown. */
    registerBasesView(_viewId: string, _registration: unknown): boolean {
        return false;
    }

    async loadData(): Promise<unknown> {
        const path = this.dataPath();
        if (!(await this.app.vault.adapter.exists(path))) return null;
        try {
            return JSON.parse(await this.app.vault.adapter.read(path)) as unknown;
        } catch {
            return null;
        }
    }

    /** Writes the plugin's data.json. */
    async saveData(data: unknown): Promise<void> {
        await this.app.vault.adapter.write(this.dataPath(), JSON.stringify(data, null, 2));
    }
}

/** A plugin release: the three files Obsidian downloads. */
export interface PluginBundle {
    manifest: PluginManifest;
    main: string;
    styles?: string;
}

/** Calls the plugin's module code with a CommonJS `require`; returns its exports. */
export type ModuleRunner = (code: string, require: (id: string) => unknown, sourceUrl: string) => Record<string, unknown>;

/** Runs CommonJS code as Obsidian does: wrapped in a function of require, module and exports, evaluated globally. */
export const evalModule: ModuleRunner = (code, require, sourceUrl) => {
    const module = { exports: {} as Record<string, unknown> };
    const wrapped = `(function anonymous(require,module,exports){${code}\n})\n//# sourceURL=${sourceUrl}`;
    // oxlint-disable-next-line no-eval -- running plugin code is the point; Obsidian evaluates main.js the same way.
    const fn = (0, eval)(wrapped) as (r: typeof require, m: typeof module, e: Record<string, unknown>) => void;
    fn(require, module, module.exports);
    return module.exports;
};

/** Obsidian's plugin manager (`app.plugins`). */
export class Plugins {
    app: App;
    manifests: Record<string, PluginManifest> = {};
    plugins: Record<string, Plugin> = {};
    enabledPlugins = new Set<string>();
    private readonly bundles = new Map<string, PluginBundle>();
    private readonly styleEls = new Map<string, HTMLStyleElement>();
    /** Errors thrown while loading, by plugin id, for tests and the app. */
    loadErrors = new Map<string, unknown>();
    requireModule: ((id: string) => unknown) | undefined;
    runModule: ModuleRunner = evalModule;

    /** Updates found by checkForUpdates; the engine never finds any. */
    updates: Record<string, unknown> = {};

    constructor(app: App) {
        this.app = app;
    }

    /** Whether community plugins are on (always, in the engine). */
    isEnabled(): boolean {
        return true;
    }

    getPlugin(id: string): Plugin | null {
        return this.plugins[id] ?? null;
    }

    /** Reads every plugin folder's manifest from the config folder. */
    /** The folder plugins live in. */
    getPluginFolder(): string {
        return `${this.app.vault.configDir}/plugins`;
    }

    async checkForUpdates(): Promise<void> {}

    /** Writes the enabled list to community-plugins.json. */
    async requestSaveConfig(): Promise<void> {
        await this.app.vault.adapter.write(`${this.app.vault.configDir}/community-plugins.json`, JSON.stringify([...this.enabledPlugins]));
    }

    /** Installs a plugin from a GitHub repository's release (Obsidian's community browser); needs network access through requestUrl. */
    async installPlugin(repo: string, version: string, manifest: PluginManifest): Promise<void> {
        const base = `https://github.com/${repo}/releases/download/${version}`;
        const fetchText = async (name: string) => {
            return (await requestUrl(`${base}/${name}`)).text;
        };
        const main = await fetchText('main.js');
        let styles: string | undefined;
        try {
            styles = await fetchText('styles.css');
        } catch {
            styles = undefined;
        }
        await this.install(styles === undefined ? { manifest, main } : { manifest, main, styles });
    }

    async loadManifests(): Promise<void> {
        const dir = `${this.app.vault.configDir}/plugins`;
        if (!(await this.app.vault.adapter.exists(dir))) return;
        for (const folder of (await this.app.vault.adapter.list(dir)).folders) {
            try {
                const manifest = JSON.parse(await this.app.vault.adapter.read(`${folder}/manifest.json`)) as PluginManifest;
                manifest.dir = folder;
                this.manifests[manifest.id] = manifest;
            } catch (e) {
                console.error(e);
            }
        }
    }

    /** Writes a release's files into the vault's plugin folder and remembers the manifest. */
    async install(bundle: PluginBundle): Promise<void> {
        const dir = `${this.app.vault.configDir}/plugins/${bundle.manifest.id}`;
        await this.app.vault.adapter.mkdir(dir);
        await this.app.vault.adapter.write(`${dir}/manifest.json`, JSON.stringify(bundle.manifest, null, 2));
        await this.app.vault.adapter.write(`${dir}/main.js`, bundle.main);
        if (bundle.styles !== undefined) await this.app.vault.adapter.write(`${dir}/styles.css`, bundle.styles);
        this.manifests[bundle.manifest.id] = { ...bundle.manifest, dir };
        this.bundles.set(bundle.manifest.id, bundle);
    }

    /** Loads and enables plugin `id`, recording it in community-plugins.json; true when it loaded. */
    async enablePluginAndSave(id: string): Promise<boolean> {
        const ok = await this.enablePlugin(id);
        if (ok) await this.saveEnabled();
        return ok;
    }

    /** Loads and enables plugin `id`; true when it loaded. */
    async enablePlugin(id: string): Promise<boolean> {
        if (this.plugins[id]) return true;
        const ok = await this.loadPlugin(id);
        if (ok) {
            this.enabledPlugins.add(id);
            this.getPlugin(id)?.onUserEnable();
        }
        return ok;
    }

    /** Unloads plugin `id`. */
    async disablePlugin(id: string): Promise<void> {
        const plugin = this.plugins[id];
        if (plugin) {
            plugin.unload();
            delete this.plugins[id];
        }
        this.styleEls.get(id)?.remove();
        this.styleEls.delete(id);
        this.enabledPlugins.delete(id);
        return Promise.resolve();
    }

    async disablePluginAndSave(id: string): Promise<void> {
        await this.disablePlugin(id);
        await this.saveEnabled();
    }

    private async saveEnabled(): Promise<void> {
        await this.app.vault.adapter.write(`${this.app.vault.configDir}/community-plugins.json`, JSON.stringify([...this.enabledPlugins], null, 2));
    }

    /** Loads the plugins community-plugins.json lists. */
    async loadEnabledFromConfig(): Promise<void> {
        const path = `${this.app.vault.configDir}/community-plugins.json`;
        if (!(await this.app.vault.adapter.exists(path))) return;
        const ids = JSON.parse(await this.app.vault.adapter.read(path)) as string[];
        for (const id of ids) await this.enablePlugin(id);
    }

    /** Evaluates plugin `id`'s main.js, constructs its plugin class and loads it; errors are kept in loadErrors. */
    async loadPlugin(id: string): Promise<boolean> {
        const manifest = this.manifests[id];
        if (!manifest) return false;
        const dir = manifest.dir ?? `${this.app.vault.configDir}/plugins/${id}`;
        try {
            const bundle = this.bundles.get(id);
            const code = bundle?.main ?? (await this.app.vault.adapter.read(`${dir}/main.js`));
            let styles = bundle?.styles;
            if (styles === undefined && (await this.app.vault.adapter.exists(`${dir}/styles.css`))) styles = await this.app.vault.adapter.read(`${dir}/styles.css`);
            const require = this.requireModule;
            if (!require) throw new Error('The engine has no module table.');
            const exports = this.runModule(code, require, `plugin:${encodeURIComponent(id)}`);
            const PluginClass = (exports['default'] ?? exports) as new (app: App, manifest: PluginManifest) => Plugin;
            if (typeof PluginClass !== 'function') throw new Error(`Plugin ${id} exports no class.`);
            if (styles) {
                // Before the theme and snippets, which style plugins too.
                const style = createEl('style', { text: styles, attr: { 'data-plugin': id } });
                document.head.insertBefore(style, document.head.querySelector('#css-theme, style[data-snippet]'));
                this.styleEls.set(id, style);
            }
            const plugin = new PluginClass(this.app, manifest);
            this.plugins[id] = plugin;
            await this.loadComponent(plugin);
            return true;
        } catch (e) {
            this.loadErrors.set(id, e);
            console.error(`Plugin failure: ${id}`, e);
            delete this.plugins[id];
            return false;
        }
    }

    /** Loads `plugin` as Obsidian does: `load` runs `onload`, which plugins usually make async; that is awaited. */
    private async loadComponent(plugin: Plugin): Promise<void> {
        if (plugin._loaded) return;
        plugin._loaded = true;
        await (plugin.onload() as unknown as Promise<void> | undefined);
        for (const c of plugin._children.slice()) c.load();
    }
}

/** A ribbon icon element Obsidian-style, for places outside a plugin. */
export function ribbonIcon(el: HTMLElement, icon: string): void {
    setIcon(el, icon);
}

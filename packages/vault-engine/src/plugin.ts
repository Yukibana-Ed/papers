// Plugins: the Plugin base class with everything it registers, and the plugin manager that loads released main.js files.

import type { Extension } from '@codemirror/state';
import type { App, Command } from './app.ts';
import type { EditorSuggest } from './editor.ts';
import { Component } from './events.ts';
import { setIcon } from './icons.ts';
import { requestUrl } from './network.ts';
import { MarkdownPreviewRenderer, type MarkdownPostProcessor, type MarkdownPostProcessorContext } from './render.ts';
import type { PluginSettingTab } from './settings.ts';
import { Modal } from './ui.ts';
import { isFolderName, isRecord, isRepoName } from './util.ts';
import type { ViewCreator } from './workspace.ts';

import type { PluginManifest } from 'obsidian';
export type { PluginManifest } from 'obsidian';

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
        this.app.workspace.refreshLivePreviews();
        this.register(() => {
            MarkdownPreviewRenderer.codeBlockProcessors.delete(language);
            this.app.workspace.refreshLivePreviews();
        });
        return pp;
    }

    /** Adds CodeMirror 6 extensions to every editor; the array may be changed later, followed by workspace.updateOptions(). */
    registerEditorExtension(extension: Extension): void {
        // A plugin's own array is kept, not copied: plugins change it later and call workspace.updateOptions().
        const list = Array.isArray(extension) ? extension : [extension];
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

/** What plugins' code runs in. */
export interface PluginEnvironment {
    /** The module table plugins `require` from. */
    requireModule: (id: string) => unknown;
    /** The same with the `Platform` of a tablet, for plugins that fail to load with the first. */
    requireOnTablet: (id: string) => unknown;
    /** How plugin code runs; defaults to indirect eval, as in Obsidian. */
    runModule?: ModuleRunner;
}

/** Runs CommonJS code as Obsidian does: wrapped in a function of require, module and exports, evaluated globally. */
export const evalModule: ModuleRunner = (code, require, sourceUrl) => {
    const module = { exports: {} as Record<string, unknown> };
    const wrapped = `(function anonymous(require,module,exports){${code}\n})\n//# sourceURL=${sourceUrl}`;
    // Running plugin code is the point; Obsidian evaluates main.js the same way, as the module function wrapped above.
    // oxlint-disable-next-line no-eval, typescript/no-unsafe-type-assertion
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
    /** The module table plugins `require` from. */
    readonly requireModule: PluginEnvironment['requireModule'];
    private readonly requireOnTablet: PluginEnvironment['requireOnTablet'];
    private readonly runModule: ModuleRunner;

    /** Updates found by checkForUpdates; the engine never finds any. */
    updates: Record<string, unknown> = {};
    private trusted: boolean;
    private asking: Promise<boolean> | null = null;
    private repos: Promise<Map<string, string> | null> | null = null;

    /** Requires: `app.loadLocalStorage` works (the App sets its storage key before making its plugin manager). */
    constructor(app: App, environment: PluginEnvironment) {
        this.app = app;
        this.requireModule = environment.requireModule;
        this.requireOnTablet = environment.requireOnTablet;
        this.runModule = environment.runModule ?? evalModule;
        this.trusted = app.loadLocalStorage(TRUST_KEY) === true;
    }

    /** Whether this browser lets the vault's plugins run; until it does, none runs (Obsidian's restricted mode). */
    isEnabled(): boolean {
        return this.trusted;
    }

    /**
     * Lets the vault's plugins run in this browser, or stops them, and keeps the choice for this vault.
     * Promises: on, the plugins community-plugins.json lists are loaded; off, every plugin is unloaded and the list is
     * left as it is.
     */
    async setEnable(on: boolean): Promise<void> {
        this.trusted = on;
        this.app.saveLocalStorage(TRUST_KEY, on || null);
        if (on) await this.loadEnabledFromConfig();
        else for (const id of Object.keys(this.plugins)) await this.disablePlugin(id);
    }

    /**
     * Asks whether to let the vault's plugins run, unless they may already; resolves with the answer, after
     * `setEnable(true)` on yes. Promises: one question at a time; a second call while it is open gets the same answer.
     */
    askTrust(): Promise<boolean> {
        if (this.trusted) return Promise.resolve(true);
        this.asking ??= (async () => {
            const repos = this.communityList();
            const rows: TrustRow[] = [];
            for (const id of await this.listedIds()) {
                const manifest = this.manifests[id];
                if (manifest) rows.push({ id, name: manifest.name, version: manifest.version, source: this.pluginSource(manifest, repos) });
            }
            const yes = await new Promise<boolean>(resolve => new TrustModal(this.app, rows, resolve).open());
            if (yes) await this.setEnable(true);
            this.asking = null;
            return yes;
        })();
        return this.asking;
    }

    /** Obsidian's community list as repositories by plugin id, fetched once a session (again after a failure); null when it can't be fetched. */
    communityList(): Promise<Map<string, string> | null> {
        this.repos ??= communityRepos().then(repos => {
            if (!repos) this.repos = null;
            return repos;
        });
        return this.repos;
    }

    /**
     * Where the installed plugin `manifest` names comes from, by Obsidian's community list (`repos`, null when it could
     * not be fetched): its repository, and whether its main.js is that repository's release of the manifest's version.
     */
    async pluginSource(manifest: PluginManifest, repos: Promise<Map<string, string> | null>): Promise<PluginSource> {
        const list = await repos;
        if (!list) return { kind: 'unchecked' };
        const repo = list.get(manifest.id);
        if (!repo) return { kind: 'unlisted' };
        const local = this.bundles.get(manifest.id)?.main ?? this.app.vault.adapter.read(`${manifest.dir ?? `${this.getPluginFolder()}/${manifest.id}`}/main.js`);
        try {
            const [ours, theirs] = await Promise.all([local, requestUrl(`${releaseUrl(repo, manifest.version, 'download')}/main.js`).text]);
            return { kind: 'listed', repo, release: ours === theirs ? 'same' : 'differs' };
        } catch (e) {
            const missing = e instanceof Error && 'status' in e && e.status === 404;
            return { kind: 'listed', repo, release: missing ? 'missing' : 'unchecked' };
        }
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
                const manifest = readManifest(JSON.parse(await this.app.vault.adapter.read(`${folder}/manifest.json`)));
                if (!manifest) throw new Error(`${folder}/manifest.json has no valid id and name`);
                manifest.dir = folder;
                this.manifests[manifest.id] = manifest;
            } catch (e) {
                console.error(e);
            }
        }
    }

    /**
     * Writes a release's files into the vault's plugin folder and remembers the manifest; a loaded copy of the plugin is
     * unloaded first, so enabling it runs the new code. Requires: the id is a folder name (see isFolderName); throws otherwise.
     */
    async install(bundle: PluginBundle): Promise<void> {
        if (!isFolderName(bundle.manifest.id)) throw new Error(`Not a plugin id: ${bundle.manifest.id}`);
        if (this.plugins[bundle.manifest.id]) await this.disablePlugin(bundle.manifest.id);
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
            delete this.plugins[id];
            try {
                plugin.unload();
            } catch (e) {
                console.error(`Plugin failure on unload: ${id}`, e);
            }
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

    /** Disables plugin `id`, takes it off community-plugins.json and deletes its folder, its settings with it. */
    async uninstallPlugin(id: string): Promise<void> {
        const manifest = this.manifests[id];
        await this.disablePlugin(id);
        const listed = await this.listedIds();
        if (listed.includes(id))
            await this.app.vault.adapter.write(
                `${this.app.vault.configDir}/community-plugins.json`,
                JSON.stringify(
                    listed.filter(x => x !== id),
                    null,
                    2,
                ),
            );
        const dir = manifest?.dir ?? `${this.getPluginFolder()}/${id}`;
        if (await this.app.vault.adapter.exists(dir)) await this.app.vault.adapter.rmdir(dir, true);
        delete this.manifests[id];
        this.bundles.delete(id);
    }

    private async saveEnabled(): Promise<void> {
        await this.app.vault.adapter.write(`${this.app.vault.configDir}/community-plugins.json`, JSON.stringify([...this.enabledPlugins], null, 2));
    }

    /** The ids community-plugins.json lists; none when it is missing or not a list of strings. */
    async listedIds(): Promise<string[]> {
        const path = `${this.app.vault.configDir}/community-plugins.json`;
        if (!(await this.app.vault.adapter.exists(path))) return [];
        try {
            const ids: unknown = JSON.parse(await this.app.vault.adapter.read(path));
            return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
        } catch {
            return [];
        }
    }

    /** Loads the plugins community-plugins.json lists. */
    async loadEnabledFromConfig(): Promise<void> {
        for (const id of await this.listedIds()) await this.enablePlugin(id);
    }

    /**
     * Evaluates plugin `id`'s main.js, constructs its plugin class and loads it. A plugin that fails is tried again as on
     * a tablet, where it cannot expect Node, unless it is for desktops only; the first error is kept in loadErrors when
     * that fails too. Promises: nothing runs while the vault's plugins may not (`isEnabled()` false).
     */
    async loadPlugin(id: string): Promise<boolean> {
        const manifest = this.manifests[id];
        if (!manifest) return false;
        if (!this.trusted) {
            this.loadErrors.set(id, new Error('Restricted mode is on.'));
            return false;
        }
        try {
            await this.run(manifest, this.requireModule);
            return true;
        } catch (e) {
            if (manifest.isDesktopOnly !== true) {
                try {
                    await this.run(manifest, this.requireOnTablet);
                    console.warn(`Plugin ${id} loads only as on a tablet`, e);
                    return true;
                } catch {
                    // The first error says more: the engine's own platform is the desktop.
                }
            }
            this.loadErrors.set(id, e);
            console.error(`Plugin failure: ${id}`, e);
            return false;
        }
    }

    /** Runs a plugin's code with `require` and loads its plugin. When that throws, what it registered before (commands, views, events, styles) is gone again. */
    private async run(manifest: PluginManifest, require: (id: string) => unknown): Promise<void> {
        const { id } = manifest;
        const dir = manifest.dir ?? `${this.app.vault.configDir}/plugins/${id}`;
        try {
            const bundle = this.bundles.get(id);
            const code = bundle?.main ?? (await this.app.vault.adapter.read(`${dir}/main.js`));
            let styles = bundle?.styles;
            if (styles === undefined && (await this.app.vault.adapter.exists(`${dir}/styles.css`))) styles = await this.app.vault.adapter.read(`${dir}/styles.css`);
            const exports = this.runModule(code, require, `plugin:${encodeURIComponent(id)}`);
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A plugin's export; checked to be a function next.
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
        } catch (e) {
            await this.disablePlugin(id).catch((err: unknown) => console.error(err));
            throw e;
        }
    }

    /** Loads `plugin` as Obsidian does: `load` runs `onload`, which plugins usually make async; that is awaited. */
    private async loadComponent(plugin: Plugin): Promise<void> {
        if (plugin._loaded) return;
        plugin._loaded = true;
        // Declared void, but most plugins' onload is async.
        const loading: unknown = plugin.onload();
        if (loading instanceof Promise) await loading;
        for (const c of plugin._children.slice()) c.load();
    }
}

/**
 * The plugin manifest `data` describes, or null when it has no string id, name and version, or its id could not name a
 * folder. Missing descriptive fields read as empty; any other field is kept as given.
 */
export function readManifest(data: unknown): PluginManifest | null {
    if (!isRecord(data)) return null;
    const { id, name, version, minAppVersion, author, description } = data;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof version !== 'string' || !isFolderName(id)) return null;
    const text = (value: unknown) => (typeof value === 'string' ? value : '');
    return { ...data, id, name, version, minAppVersion: text(minAppVersion), author: text(author), description: text(description) };
}

/** Where the App keeps whether this browser trusts the vault's plugins. */
const TRUST_KEY = 'trusted-plugins';

/** Obsidian's public list of community plugins (obsidianmd/obsidian-releases): id, name, author and GitHub repository of each. */
const PLUGIN_LIST = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD/community-plugins.json';

/**
 * Where an installed plugin comes from, by Obsidian's community list. 'unlisted': the list has no plugin with its id.
 * 'unchecked': the list could not be fetched. 'listed': the list's repository, and whether the installed main.js is
 * that repository's release of the manifest's version ('missing': no such release; 'unchecked': not fetched).
 */
export type PluginSource = { kind: 'unchecked' } | { kind: 'unlisted' } | { kind: 'listed'; repo: string; release: 'same' | 'differs' | 'missing' | 'unchecked' };

/** The community list's repository by plugin id, or null when the list can't be fetched. */
async function communityRepos(): Promise<Map<string, string> | null> {
    try {
        const list: unknown = await requestUrl(PLUGIN_LIST).json;
        const repos = new Map<string, string>();
        if (!Array.isArray(list)) return null;
        for (const entry of list as unknown[]) {
            if (!isRecord(entry)) continue;
            const { id, repo } = entry;
            if (typeof id === 'string' && typeof repo === 'string' && isRepoName(repo)) repos.set(id, repo);
        }
        return repos;
    } catch {
        return null;
    }
}

/** The GitHub release page (`tag`) or asset folder (`download`) of `version` in `repo`. Requires: `isRepoName(repo)`. */
function releaseUrl(repo: string, version: string, kind: 'tag' | 'download'): string {
    return `https://github.com/${repo}/releases/${kind}/${encodeURIComponent(version)}`;
}

/** One plugin in the trust question. */
interface TrustRow {
    id: string;
    name: string;
    version: string;
    source: Promise<PluginSource>;
}

/** What the trust question says about a plugin's source, and whether that is a warning. */
function describeSource(source: PluginSource): { text: string; tone: 'ok' | 'warning' | 'muted' } {
    if (source.kind === 'unlisted') return { text: 'Not in community list', tone: 'warning' };
    if (source.kind === 'unchecked' || source.release === 'unchecked') return { text: 'Not checked', tone: 'muted' };
    if (source.release === 'same') return { text: 'Matches release', tone: 'ok' };
    return { text: source.release === 'missing' ? 'No such release' : 'Differs from release', tone: 'warning' };
}

/**
 * Shows plugin `id` at `version` in `where` (linked to its release once `source` says the community list has it) and
 * what `source` says of its code in `status`.
 */
export function showPluginSource(where: HTMLElement, status: HTMLElement, id: string, version: string, source: Promise<PluginSource>): void {
    where.setText(`${id} ${version}`);
    status.setText('Checking');
    void source.then(s => {
        if (s.kind === 'listed') {
            where.empty();
            where.createEl('a', {
                cls: 'external-link',
                text: `${s.repo} ${version}`,
                href: releaseUrl(s.repo, version, 'tag'),
                attr: { target: '_blank', rel: 'noopener noreferrer' },
            });
        }
        const { text, tone } = describeSource(s);
        status.setText(text);
        status.addClass(`mod-${tone}`);
    });
}

/**
 * The question before a vault's plugins first run in this browser: each plugin with its version, linked to its release
 * when the community list has it, and whether its code is that release's. `answer` gets true for Turn on, else false.
 */
class TrustModal extends Modal {
    private readonly rows: TrustRow[];
    private readonly answer: (yes: boolean) => void;
    private answered = false;

    constructor(app: App, rows: TrustRow[], answer: (yes: boolean) => void) {
        super(app);
        this.rows = rows;
        this.answer = answer;
    }

    override onOpen(): void {
        this.modalEl.addClass('mod-trust');
        this.setTitle("Turn on this vault's plugins?");
        const list = this.contentEl.createDiv('trust-plugins');
        for (const row of this.rows) {
            const item = list.createDiv('trust-plugin');
            item.createSpan({ cls: 'trust-plugin-name', text: row.name });
            showPluginSource(item.createSpan('trust-plugin-source'), item.createSpan('trust-plugin-status'), row.id, row.version, row.source);
        }
        const buttons = this.modalEl.createDiv('modal-button-container');
        const choose = (yes: boolean) => {
            this.answered = true;
            this.answer(yes);
            this.close();
        };
        buttons.createEl('button', { cls: 'mod-cta', text: 'Turn on' }).addEventListener('click', () => choose(true));
        buttons.createEl('button', { text: 'Keep off' }).addEventListener('click', () => choose(false));
    }

    override onClose(): void {
        void super.onClose();
        if (!this.answered) this.answer(false);
    }
}

/** A ribbon icon element Obsidian-style, for places outside a plugin. */
export function ribbonIcon(el: HTMLElement, icon: string): void {
    setIcon(el, icon);
}

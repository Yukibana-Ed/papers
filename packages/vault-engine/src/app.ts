// The App object plugins receive, and the services hung off it: commands, the settings dialog, the view registry,
// Obsidian's core plugins as plugins see them, and the file manager.

import type { DataAdapter } from './adapter.ts';
import type { Editor } from './editor.ts';
import type { MarkdownFileInfo } from './editor-state.ts';
import { AppearanceTab } from './appearance-tab.ts';
import { addEditingModeItem, EditorTab } from './editor-tab.ts';
import { CanvasView } from './canvas.ts';
import { CustomCss } from './css.ts';
import { EmbedRegistry } from './embed.ts';
import { Component, Events } from './events.ts';
import { setIcon } from './icons.ts';
import { MetadataCache } from './metadata.ts';
import { Plugins, type PluginEnvironment } from './plugin.ts';
import type { SettingTab } from './settings.ts';
import { HotkeyManager, type Hotkey } from './hotkeys.ts';
import { HotkeysTab } from './hotkeys-tab.ts';
import { PluginsTab } from './plugins-tab.ts';
import { registerCoreCommands } from './commands.ts';
import { QuickSwitcherModal, SWITCHER_DEFAULTS } from './switcher.ts';
import { Keymap, Modal, Scope } from './ui.ts';
import { normalizePath, parseYaml, stringifyYaml, getFrontMatterInfo, parseLinktext, isRecord } from './util.ts';
import { TFile, TFolder, Vault, type TAbstractFile } from './vault.ts';
import { MarkdownView } from './views.ts';
import { Workspace, type ViewCreator } from './workspace.ts';

import type { ReferenceCache } from 'obsidian';

export type { Hotkey } from './hotkeys.ts';

/** A command, as plugins define it. */
export interface Command {
    id: string;
    name: string;
    icon?: string;
    mobileOnly?: boolean;
    repeatable?: boolean;
    callback?: () => unknown;
    checkCallback?: (checking: boolean) => boolean | void;
    editorCallback?: (editor: Editor, ctx: MarkdownFileInfo) => unknown;
    editorCheckCallback?: (checking: boolean, editor: Editor, ctx: MarkdownFileInfo) => boolean | void;
    hotkeys?: Hotkey[];
}

/** A string setting from app.json, or `fallback` when it is missing or not a string. */
function configString(value: unknown, fallback: string): string {
    return typeof value === 'string' ? value : fallback;
}

/** Secrets plugins keep (`app.secretStorage`), in this browser's local storage. */
export class SecretStorage extends Events {
    private readonly prefix: string;

    constructor(prefix: string) {
        super();
        this.prefix = prefix;
    }

    /** Stores `secret` under `id`. Requires: `id` is lowercase letters, digits and dashes; throws otherwise. */
    setSecret(id: string, secret: string): void {
        if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Invalid secret id: ${id}`);
        window.localStorage.setItem(this.prefix + id, secret);
        this.trigger('changed', id);
    }

    deleteSecret(id: string): void {
        window.localStorage.removeItem(this.prefix + id);
        this.trigger('changed', id);
    }

    getSecret(id: string): string | null {
        return window.localStorage.getItem(this.prefix + id);
    }

    listSecrets(): string[] {
        const ids: string[] = [];
        for (let i = 0; i < window.localStorage.length; i++) {
            const key = window.localStorage.key(i);
            if (key?.startsWith(this.prefix)) ids.push(key.slice(this.prefix.length));
        }
        return ids.toSorted();
    }
}

/** The command registry (`app.commands`). */
export class Commands {
    app: App;
    commands: Record<string, Command> = {};
    editorCommands: Record<string, Command> = {};

    constructor(app: App) {
        this.app = app;
    }

    /** Adds `command`; its `hotkeys` become its default hotkeys. */
    addCommand(command: Command): void {
        this.commands[command.id] = command;
        if (command.editorCallback || command.editorCheckCallback) this.editorCommands[command.id] = command;
        if (command.hotkeys) this.app.hotkeyManager.addDefaultHotkeys(command.id, command.hotkeys);
        this.app.hotkeyManager.baked = false;
    }

    removeCommand(id: string): void {
        delete this.commands[id];
        delete this.editorCommands[id];
        this.app.hotkeyManager.removeDefaultHotkeys(id);
    }

    findCommand(id: string): Command | undefined {
        return this.commands[id];
    }

    listCommands(): Command[] {
        return Object.values(this.commands);
    }

    /** Whether `command` can run now (its check callback says so, or the editor it needs is there). */
    isAvailable(command: Command): boolean {
        const info = this.app.workspace.activeEditor;
        if (command.editorCheckCallback) return info?.editor ? command.editorCheckCallback(true, info.editor, info) === true : false;
        if (command.editorCallback) return Boolean(info?.editor);
        if (command.checkCallback) return command.checkCallback(true) === true;
        return true;
    }

    /** Runs `command` if it can run now; true when it ran. */
    executeCommand(command: Command): boolean {
        const info = this.app.workspace.activeEditor;
        if (command.editorCheckCallback) {
            if (!info?.editor || command.editorCheckCallback(true, info.editor, info) !== true) return false;
            command.editorCheckCallback(false, info.editor, info);
            return true;
        }
        if (command.editorCallback) {
            if (!info?.editor) return false;
            void Promise.resolve(command.editorCallback(info.editor, info)).catch((e: unknown) => console.error(e));
            return true;
        }
        if (command.checkCallback) {
            if (command.checkCallback(true) !== true) return false;
            command.checkCallback(false);
            return true;
        }
        if (command.callback) {
            void Promise.resolve(command.callback()).catch((e: unknown) => console.error(e));
            return true;
        }
        return false;
    }

    executeCommandById(id: string): boolean {
        const command = this.commands[id];
        return command ? this.executeCommand(command) : false;
    }
}

/** The settings dialog (`app.setting`). */
export class SettingDialog extends Modal {
    pluginTabs: SettingTab[] = [];
    settingTabs: SettingTab[] = [];
    activeTab: SettingTab | null = null;
    tabHeadersEl: HTMLElement;
    tabContentContainer: HTMLElement;

    constructor(app: App) {
        super(app);
        this.modalEl.addClass('mod-settings', 'mod-sidebar-layout');
        const container = this.contentEl.createDiv('vertical-tabs-container');
        this.tabHeadersEl = container.createDiv('vertical-tab-header');
        this.tabContentContainer = container.createDiv('vertical-tab-content-container');
    }

    addSettingTab(tab: SettingTab): void {
        this.pluginTabs.push(tab);
    }

    removeSettingTab(tab: SettingTab): void {
        this.pluginTabs.remove(tab);
    }

    override onOpen(): void {
        this.tabHeadersEl.empty();
        const section = (title: string, tabs: SettingTab[]) => {
            if (!tabs.length) return;
            const group = this.tabHeadersEl.createDiv('vertical-tab-header-group');
            group.createDiv({ cls: 'vertical-tab-header-group-title', text: title });
            const items = group.createDiv('vertical-tab-header-group-items');
            for (const tab of tabs) {
                const nav = items.createDiv({ cls: 'vertical-tab-nav-item', text: tab.name, attr: { 'data-setting-id': tab.id } });
                nav.addEventListener('click', () => this.openTab(tab));
            }
        };
        section('Options', this.settingTabs);
        section('Community plugins', this.pluginTabs);
        const first = this.activeTab ?? this.settingTabs[0] ?? this.pluginTabs[0];
        if (first) this.openTab(first);
    }

    override onClose(): void {
        this.activeTab?.hide();
        this.activeTab = null;
        this.tabContentContainer.empty();
    }

    /** Shows `tab`'s page, alone. */
    openTab(tab: SettingTab): void {
        if (this.activeTab?.containerEl.isConnected) this.activeTab.hide();
        this.tabContentContainer.empty();
        this.activeTab = tab;
        this.tabContentContainer.appendChild(tab.containerEl);
        for (const nav of this.tabHeadersEl.querySelectorAll('.vertical-tab-nav-item')) nav.toggleClass('is-active', nav.getAttribute('data-setting-id') === tab.id);
        tab.display();
    }

    /** Opens the dialog on the page of `id`; returns the tab. */
    /** Settings pages (1.13) open as tabs in the engine. */
    openPage(page: { rootEl: HTMLElement }): void {
        this.tabContentContainer.empty();
        this.tabContentContainer.appendChild(page.rootEl);
    }

    closePage(): void {
        if (this.activeTab) this.openTab(this.activeTab);
    }

    /** Scrolls the open tab to the setting with `id`. */
    scrollToDefinition(id: string): void {
        this.tabContentContainer.querySelector(`[data-setting-id="${CSS.escape(id)}"]`)?.scrollIntoView();
    }

    /** Redraws the list of plugin tabs. */
    updatePluginSection(): void {
        if (this.containerEl.isConnected) this.onOpen();
    }

    openTabById(id: string): SettingTab | undefined {
        const tab = [...this.pluginTabs, ...this.settingTabs].find(t => t.id === id);
        if (!this.containerEl.isConnected) {
            this.activeTab = tab ?? null;
            this.open();
        } else if (tab) this.openTab(tab);
        return tab;
    }
}

/** Which view shows which file extension, and how views are made (`app.viewRegistry`). */
export class ViewRegistry extends Events {
    viewByType: Record<string, ViewCreator> = {};
    typeByExtension: Record<string, string> = {};

    /** Registers `creator` for `type` and fires 'view-registered'. Requires: `type` is not registered. */
    registerView(type: string, creator: ViewCreator): void {
        if (this.viewByType[type]) throw new Error(`Attempting to register an existing view type "${type}"`);
        this.viewByType[type] = creator;
        this.trigger('view-registered', type);
    }

    unregisterView(type: string): void {
        delete this.viewByType[type];
    }

    registerExtensions(extensions: string[], type: string): void {
        for (const e of extensions) this.typeByExtension[e] = type;
    }

    unregisterExtensions(extensions: string[]): void {
        for (const e of extensions) delete this.typeByExtension[e];
    }

    getViewCreatorByType(type: string): ViewCreator | undefined {
        return this.viewByType[type];
    }

    getTypeByExtension(extension: string): string | undefined {
        return this.typeByExtension[extension];
    }

    isExtensionRegistered(extension: string): boolean {
        return extension in this.typeByExtension;
    }
}

/** Shows the file explorer and, when its view can, `file` in it. */
function revealInFolder(app: App, file: TAbstractFile): void {
    const leaf = app.workspace.getLeavesOfType('file-explorer')[0];
    if (!leaf) return;
    void app.workspace.revealLeaf(leaf);
    const reveal: unknown = Reflect.get(leaf.view, 'revealInFolder');
    if (typeof reveal === 'function') Reflect.apply(reveal, leaf.view, [file]);
}

/** What a core plugin holds: its id, name and options, and what plugins reach for by name. */
export type InternalPluginInstance = { id: string; name: string; options: object } & Record<string, unknown>;

/**
 * One of Obsidian's core plugins, as other plugins look at it: a component that is loaded while enabled. Enabling and
 * disabling change the flags and fire `app.internalPlugins` events.
 */
export class InternalPlugin extends Component {
    readonly id: string;
    enabled: boolean;
    readonly instance: InternalPluginInstance;
    /** Makes each of the plugin's views in a leaf, by view type. */
    readonly views: Record<string, ViewCreator>;
    private readonly owner: InternalPlugins;

    constructor(id: string, enabled: boolean, instance: InternalPluginInstance, owner: InternalPlugins, views: Record<string, ViewCreator> = {}) {
        super();
        this.id = id;
        this.views = views;
        this.enabled = enabled;
        this.instance = instance;
        this.owner = owner;
        if (enabled) this.load();
    }

    /** Enables the plugin and loads it; does nothing when it is enabled. */
    enable(_fromUser?: boolean): Promise<void> {
        if (!this.enabled) {
            this.enabled = true;
            this.owner.config[this.id] = true;
            this.load();
            this.owner.trigger('change', this);
        }
        return Promise.resolve();
    }

    /** Disables the plugin and unloads it; does nothing when it is disabled. */
    disable(_fromUser?: boolean): void {
        if (!this.enabled) return;
        this.enabled = false;
        this.owner.config[this.id] = false;
        this.unload();
        this.owner.trigger('change', this);
    }
}

/** The core plugins the engine has, with their options; the rest it lacks. */
const CORE_PLUGINS: [id: string, name: string, options: object][] = [
    ['file-explorer', 'Files', {}],
    ['switcher', 'Quick switcher', SWITCHER_DEFAULTS],
    ['command-palette', 'Command palette', {}],
    ['daily-notes', 'Daily notes', { format: '', folder: '', template: '', autorun: false }],
    ['canvas', 'Canvas', {}],
];

/** Core plugins of Obsidian the engine does not have. */
const ABSENT_CORE_PLUGINS: [id: string, name: string, options: object][] = [
    ['global-search', 'Search', {}],
    ['graph', 'Graph view', {}],
    ['backlink', 'Backlinks', {}],
    ['outgoing-link', 'Outgoing links', {}],
    ['tag-pane', 'Tags', {}],
    ['page-preview', 'Page preview', {}],
    ['templates', 'Templates', { folder: '', dateFormat: 'YYYY-MM-DD', timeFormat: 'HH:mm' }],
    ['note-composer', 'Note composer', {}],
    ['editor-status', 'Editing status', {}],
    ['bookmarks', 'Bookmarks', {}],
    ['outline', 'Outline', {}],
    ['word-count', 'Word count', {}],
    ['bases', 'Bases', {}],
    ['properties', 'Properties view', {}],
    ['sync', 'Sync', {}],
];

/**
 * Obsidian's core plugins (`app.internalPlugins`). A plugin that uses one asks first whether it is enabled, since
 * anyone can turn it off in Obsidian; so the ones the engine lacks are there and disabled, never claimed.
 */
export class InternalPlugins extends Events {
    plugins: Record<string, InternalPlugin> = {};
    config: Record<string, boolean> = {};

    constructor(app: App) {
        super();
        const add = ([id, name, options]: (typeof CORE_PLUGINS)[number], enabled: boolean, views?: Record<string, ViewCreator>) => {
            this.plugins[id] = new InternalPlugin(id, enabled, { id, name, options: { ...options } }, this, views);
            this.config[id] = enabled;
        };
        for (const core of CORE_PLUGINS) add(core, true, core[0] === 'canvas' ? { canvas: leaf => new CanvasView(leaf) } : {});
        for (const core of ABSENT_CORE_PLUGINS) add(core, false);
        const switcher = this.plugins['switcher']?.instance;
        if (switcher) switcher['QuickSwitcherModal'] = QuickSwitcherModal;
        // Sync's status, which plugins read without asking whether it is on.
        const sync = this.plugins['sync']?.instance;
        if (sync) Object.assign(sync, { syncing: false, syncStatus: '' });
        const explorer = this.plugins['file-explorer']?.instance;
        if (explorer) explorer['revealInFolder'] = (file: TAbstractFile) => revealInFolder(app, file);
    }

    getPluginById(id: string): InternalPlugin | null {
        return this.plugins[id] ?? null;
    }

    getEnabledPluginById(id: string): InternalPluginInstance | null {
        const p = this.plugins[id];
        return p?.enabled ? p.instance : null;
    }

    getEnabledPlugins(): InternalPluginInstance[] {
        return Object.values(this.plugins)
            .filter(p => p.enabled)
            .map(p => p.instance);
    }
}

/** Obsidian's FileManager. */
export class FileManager {
    app: App;

    constructor(app: App) {
        this.app = app;
    }

    /** The folder new notes go to, from the vault's settings. */
    getNewFileParent(sourcePath: string, _newFilePath?: string): TFolder {
        const location = this.app.vault.getConfig('newFileLocation');
        if (location === 'current') {
            const parent = this.app.vault.getAbstractFileByPath(sourcePath)?.parent;
            if (parent) return parent;
        }
        if (location === 'folder') {
            const folder = this.app.vault.getFolderByPath(configString(this.app.vault.getConfig('newFileFolderPath'), ''));
            if (folder) return folder;
        }
        return this.app.vault.getRoot();
    }

    /** A new note in `folder` (the vault's default when null), named `name` or "Untitled", numbered to be unique. */
    createNewMarkdownFile(folder: TFolder | null, name = 'Untitled', content = ''): Promise<TFile> {
        return this.createNewFile(folder, name, 'md', content);
    }

    /**
     * Moves `file` to `newPath` and rewrites every link and embed that resolved to it, in the same form (wikilink or
     * Markdown link), with its subpath and alias. Links to another note of the same name stay as they are, and so does
     * a link whose text changed since the note was indexed.
     */
    async renameFile(file: TAbstractFile, newPath: string): Promise<void> {
        const refs = file instanceof TFile ? this.referencesTo(file) : new Map<string, ReferenceCache[]>();
        await this.app.vault.rename(file, normalizePath(newPath));
        if (!(file instanceof TFile)) return;
        for (const [sourcePath, list] of refs) {
            const source = this.app.vault.getFileByPath(sourcePath);
            if (!source) continue;
            await this.app.vault.process(source, text => {
                let out = text;
                for (const ref of list.toSorted((a, b) => b.position.start.offset - a.position.start.offset)) {
                    const { start, end } = ref.position;
                    if (out.slice(start.offset, end.offset) === ref.original) out = out.slice(0, start.offset) + this.relink(ref, file, sourcePath) + out.slice(end.offset);
                }
                return out;
            });
        }
    }

    /** The links and embeds that resolve to `file` now, by the path of the note they are in. */
    private referencesTo(file: TFile): Map<string, ReferenceCache[]> {
        const out = new Map<string, ReferenceCache[]>();
        const cache = this.app.metadataCache;
        for (const [sourcePath, targets] of Object.entries(cache.resolvedLinks)) {
            if (!(file.path in targets)) continue;
            const meta = cache.getCache(sourcePath);
            const refs = [...(meta?.links ?? []), ...(meta?.embeds ?? [])].filter(ref => cache.getFirstLinkpathDest(parseLinktext(ref.link).path, sourcePath) === file);
            if (refs.length > 0) out.set(sourcePath, refs);
        }
        return out;
    }

    /** `ref` pointed at `file` from the note at `sourcePath`, written as it was: embed or not, wikilink (keeping its alias) or Markdown link (keeping its label). */
    private relink(ref: ReferenceCache, file: TFile, sourcePath: string): string {
        const { subpath } = parseLinktext(ref.link);
        const embed = ref.original.startsWith('!') ? '!' : '';
        if (ref.original.startsWith(`${embed}[[`)) {
            // In a table the alias bar is written `\|`; it is kept as written.
            const bar = ref.original.search(/\\?\|/);
            const alias = bar === -1 ? '' : ref.original.slice(bar, -2);
            return `${embed}[[${this.app.metadataCache.fileToLinktext(file, sourcePath)}${subpath}${alias}]]`;
        }
        const label = /^!?\[([^\]]*)\]/.exec(ref.original)?.[1] ?? '';
        return `${embed}[${label}](${encodeURI(this.app.metadataCache.fileToLinktext(file, sourcePath, false) + subpath)})`;
    }

    /** A link to `file` written as the vault's settings say (wikilink or Markdown link). */
    generateMarkdownLink(file: TFile, sourcePath: string, subpath = '', alias = ''): string {
        const linktext = this.app.metadataCache.fileToLinktext(file, sourcePath, file.extension === 'md');
        const embed = file.extension !== 'md' && /^(png|jpe?g|gif|bmp|svg|webp|avif|mp3|mp4|pdf)$/.test(file.extension) ? '!' : '';
        if (this.app.vault.getConfig('useMarkdownLinks') === true) return `${embed}[${alias || file.basename}](${encodeURI(file.path)}${subpath})`;
        return `${embed}[[${linktext}${subpath}${alias ? `|${alias}` : ''}]]`;
    }

    /** Reads the front matter of `file`, lets `fn` change it in place, writes it back. Rejects, writing nothing, when the front matter is YAML but not a map. */
    async processFrontMatter(file: TFile, fn: (frontmatter: Record<string, unknown>) => void, options?: { ctime?: number; mtime?: number }): Promise<void> {
        await this.app.vault.process(
            file,
            text => {
                const info = getFrontMatterInfo(text);
                const parsed: unknown = info.exists ? parseYaml(info.frontmatter) : null;
                if (parsed !== null && !isRecord(parsed)) throw new Error(`The front matter of ${file.path} is not a list of properties.`);
                const data = parsed ?? {};
                fn(data);
                const yaml = Object.keys(data).length > 0 ? stringifyYaml(data) : '';
                const body = info.exists ? text.slice(info.contentStart) : text;
                return yaml ? `---\n${yaml}---\n${body}` : body;
            },
            options,
        );
    }

    /** A free path for a new attachment named `filename`, where the vault's attachment setting puts it for the note at `sourcePath`. */
    getAvailablePathForAttachment(filename: string, sourcePath?: string): Promise<string> {
        const dot = filename.lastIndexOf('.');
        const source = sourcePath === undefined ? null : this.app.vault.getFileByPath(sourcePath);
        return this.app.vault.getAvailablePathForAttachments(dot > 0 ? filename.slice(0, dot) : filename, dot > 0 ? filename.slice(dot + 1) : '', source);
    }

    /** Moves `file` to the trash the vault's settings name. */
    async trashFile(file: TAbstractFile): Promise<void> {
        await this.app.vault.trash(file, true);
    }

    /** Asks before deleting; the engine deletes without asking. */
    async promptForDeletion(file: TAbstractFile): Promise<boolean> {
        await this.trashFile(file);
        return true;
    }

    promptForFileDeletion(file: TFile): Promise<boolean> {
        return this.promptForDeletion(file);
    }

    promptForFolderDeletion(folder: TFolder): Promise<boolean> {
        return this.promptForDeletion(folder);
    }

    /** Obsidian asks for a new name in place; the engine has no inline rename, so the file keeps its name. */
    async promptForFileRename(_file: TAbstractFile): Promise<void> {}

    /** Creates `<name>.<extension>` (numbered if taken) in `folder` with `data`. */
    async createNewFile(folder: TFolder | null, name = 'Untitled', extension = 'md', data = ''): Promise<TFile> {
        const parent = folder ?? this.getNewFileParent('');
        return this.app.vault.create(this.app.vault.getAvailablePath(parent.isRoot() ? name : `${parent.path}/${name}`, extension), data);
    }
}

/** A property name with its type, as plugins read it from the property type registry. */
export interface PropertyInfo {
    name: string;
    type: string;
    count?: number;
}

/** The type a property value suggests, by the kinds the Help names: list, number, checkbox, date, date & time, text. */
function inferPropertyType(key: string, value: unknown): string {
    const k = key.toLowerCase();
    if (k === 'tags' || k === 'aliases') return k;
    if (Array.isArray(value)) return 'multitext';
    if (typeof value === 'number') return 'number';
    if (typeof value === 'boolean') return 'checkbox';
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return 'datetime';
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return 'date';
    return 'text';
}

/** What a property widget's `render` gets: where the value goes and how to report a change. */
export interface PropertyRenderContext {
    app: App;
    key: string;
    sourcePath: string;
    onChange(value: unknown): void;
    blur(): void;
}

/** How one property type is shown and edited (the `registeredTypeWidgets` plugins patch). */
export interface PropertyWidget {
    type: string;
    icon: string;
    name(): string;
    default(): unknown;
    validate(value: unknown): boolean;
    render(el: HTMLElement, data: { key: string; type: string; value: unknown }, ctx: PropertyRenderContext): { focus(): void };
}

function inputWidget(
    type: string,
    icon: string,
    label: string,
    inputType: string,
    validate: (value: unknown) => boolean,
    read: (input: HTMLInputElement) => unknown,
): PropertyWidget {
    return {
        type,
        icon,
        name: () => label,
        default: () => (type === 'checkbox' ? false : type === 'multitext' || type === 'tags' || type === 'aliases' ? [] : null),
        validate,
        render(el, data, ctx) {
            const input = el.createEl('input', { cls: `metadata-input metadata-input-${inputType}`, type: inputType });
            const value = data.value;
            if (inputType === 'checkbox') input.checked = value === true;
            else input.value = Array.isArray(value) ? value.map(String).join(', ') : typeof value === 'string' || typeof value === 'number' ? String(value) : '';
            input.addEventListener('change', () => ctx.onChange(read(input)));
            input.addEventListener('blur', () => ctx.blur());
            return { focus: () => input.focus() };
        },
    };
}

const listOf = (input: HTMLInputElement) =>
    input.value
        .split(',')
        .map(v => v.trim())
        .filter(Boolean);
const isText = (v: unknown) => v === null || typeof v === 'string';
const isList = (v: unknown) => v === null || Array.isArray(v);

/** The widgets for the property types the Help names, plus `unknown` for values no type fits. */
function propertyWidgets(): Record<string, PropertyWidget> {
    return {
        text: inputWidget('text', 'lucide-text', 'Text', 'text', isText, i => i.value),
        multitext: inputWidget('multitext', 'lucide-list', 'List', 'text', isList, listOf),
        number: inputWidget(
            'number',
            'lucide-binary',
            'Number',
            'number',
            v => v === null || typeof v === 'number',
            i => (i.value === '' ? null : Number(i.value)),
        ),
        checkbox: inputWidget(
            'checkbox',
            'lucide-check-square',
            'Checkbox',
            'checkbox',
            v => v === null || typeof v === 'boolean',
            i => i.checked,
        ),
        date: inputWidget('date', 'lucide-calendar', 'Date', 'date', isText, i => i.value || null),
        datetime: inputWidget('datetime', 'lucide-clock', 'Date & time', 'datetime-local', isText, i => i.value || null),
        aliases: inputWidget('aliases', 'lucide-forward', 'Aliases', 'text', isList, listOf),
        tags: inputWidget('tags', 'lucide-tags', 'Tags', 'text', isList, listOf),
        unknown: inputWidget(
            'unknown',
            'lucide-file-question',
            'Unknown',
            'text',
            () => true,
            i => i.value,
        ),
    };
}

/**
 * The vault's property types: one type per property name across the vault (Help: Properties). Names are compared
 * lowercased. A type someone set wins; otherwise the type is read from the first value seen.
 */
export class MetadataTypeManager extends Events {
    /** Types set by name (lowercased). */
    types: Record<string, PropertyInfo> = {};
    /** The widget of each type, by type name. */
    registeredTypeWidgets: Record<string, PropertyWidget> = propertyWidgets();
    private readonly app: App;

    constructor(app: App) {
        super();
        this.app = app;
    }

    /** Every property in the vault by lowercased name, as getAllProperties gives it. */
    get properties(): Record<string, PropertyInfo> {
        return this.getAllProperties();
    }

    /** The type set for property `name` (any case), or null when none was set. */
    getAssignedWidget(name: string): string | null {
        return this.types[name.toLowerCase()]?.type ?? null;
    }

    getAssignedType(name: string): string | null {
        return this.getAssignedWidget(name);
    }

    /** The widget of `type`; the `unknown` widget for a type with none. */
    getWidget(type: string): PropertyWidget {
        return this.registeredTypeWidgets[type] ?? this.registeredTypeWidgets['unknown'] ?? propertyWidgets()['text']!;
    }

    /** The widget `value` suggests for property `key` (inferred) and the one its type calls for (expected). */
    getTypeInfo(property: { key: string; value: unknown }): { inferred: PropertyWidget; expected: PropertyWidget } {
        const inferred = this.getWidget(inferPropertyType(property.key, property.value));
        return { inferred, expected: this.getWidget(this.getPropertyInfo(property.key).type) };
    }

    /** Every property used in the vault's front matter, by lowercased name, with its type and how many notes use it. */
    getAllProperties(): Record<string, PropertyInfo> {
        const out: Record<string, PropertyInfo> = {};
        for (const file of this.app.vault.getMarkdownFiles()) {
            const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
            if (!fm) continue;
            for (const [name, value] of Object.entries(fm)) {
                const key = name.toLowerCase();
                const known = out[key];
                if (known) known.count = (known.count ?? 0) + 1;
                else out[key] = { name, type: this.types[key]?.type ?? inferPropertyType(name, value), count: 1 };
            }
        }
        return out;
    }

    /** The property `name` (any case) with its type; a property no note uses is `text` unless a type was set. */
    getPropertyInfo(name: string): PropertyInfo {
        const key = name.toLowerCase();
        return this.getAllProperties()[key] ?? this.types[key] ?? { name, type: inferPropertyType(name, undefined) };
    }

    /** Sets the type of property `name` for the whole vault. */
    setType(name: string, type: string): void {
        this.types[name.toLowerCase()] = { name, type };
        this.trigger('changed', name);
    }
}

/** Folded headings and list items per file, as plugins copy them between notes. Kept per vault in local storage. */
export class FoldManager {
    private readonly app: App;

    constructor(app: App) {
        this.app = app;
    }

    /** The folds saved for `file`, or null. */
    load(file: TFile): unknown {
        return this.app.loadLocalStorage(`fold:${file.path}`);
    }

    /** Saves `info` as the folds of `file`. */
    save(file: TFile, info: unknown): void {
        this.app.saveLocalStorage(`fold:${file.path}`, info);
    }
}

/** Options of an engine instance. */
export interface AppOptions extends PluginEnvironment {
    adapter: DataAdapter;
    containerEl: HTMLElement;
}

/** Obsidian's App. */
export class App {
    vault: Vault;
    workspace: Workspace;
    metadataCache: MetadataCache;
    fileManager: FileManager;
    keymap: Keymap;
    scope: Scope;
    lastEvent: MouseEvent | KeyboardEvent | null = null;
    plugins: Plugins;
    internalPlugins: InternalPlugins;
    commands: Commands;
    setting: SettingDialog;
    viewRegistry: ViewRegistry;
    secretStorage: SecretStorage;
    statusBar: { containerEl: HTMLElement };
    hotkeyManager: HotkeyManager;
    dom: { appContainerEl: HTMLElement; workspaceEl: HTMLElement; statusBarEl: HTMLElement };
    customCss: CustomCss;
    metadataTypeManager: MetadataTypeManager;
    foldManager: FoldManager;
    embedRegistry = new EmbedRegistry();
    isMobile = false;
    appId: string;
    protocolHandlers = new Map<string, (params: Record<string, string>) => unknown>();
    title = 'Obsidian';
    private readonly localStorageKey: string;

    constructor(options: AppOptions) {
        const container = options.containerEl;
        container.addClass('app-container');
        const main = container.createDiv('horizontal-main-container');
        const workspaceEl = main.createDiv('workspace');
        const statusBarEl = container.createDiv('status-bar');
        this.statusBar = { containerEl: statusBarEl };
        this.dom = { appContainerEl: container, workspaceEl, statusBarEl };
        this.vault = new Vault(options.adapter);
        this.appId = options.adapter.getName();
        this.localStorageKey = `vault-engine:${this.appId}:`;
        this.scope = new Scope();
        this.keymap = new Keymap(this.scope);
        this.metadataCache = new MetadataCache(this.vault);
        this.workspace = new Workspace(this, workspaceEl);
        this.fileManager = new FileManager(this);
        this.viewRegistry = new ViewRegistry();
        this.viewRegistry.registerView('markdown', leaf => new MarkdownView(leaf));
        this.viewRegistry.registerExtensions(['md'], 'markdown');
        this.viewRegistry.registerView('canvas', leaf => new CanvasView(leaf));
        this.viewRegistry.registerExtensions(['canvas'], 'canvas');
        this.hotkeyManager = new HotkeyManager(this);
        this.commands = new Commands(this);
        this.internalPlugins = new InternalPlugins(this);
        this.plugins = new Plugins(this, options);
        this.setting = new SettingDialog(this);
        this.setting.settingTabs.push(new EditorTab(this), new AppearanceTab(this), new HotkeysTab(this), new PluginsTab(this));
        this.secretStorage = new SecretStorage(`${this.localStorageKey}secret:`);
        this.customCss = new CustomCss(this);
        this.metadataTypeManager = new MetadataTypeManager(this);
        this.foldManager = new FoldManager(this);
        this.vault.on('rename', (file: TAbstractFile) => this.workspace.onFileRename(file));
        this.viewRegistry.on('view-registered', (type: string) => {
            for (const leaf of this.workspace.getAllLeaves()) void leaf.showPending(type).catch((e: unknown) => console.error(e));
        });
        registerCoreCommands(this);
        addEditingModeItem(this);
    }

    /** A value the app keeps for this vault in local storage. */
    loadLocalStorage(key: string): unknown {
        const raw = window.localStorage.getItem(this.localStorageKey + key);
        if (raw === null) return null;
        try {
            return JSON.parse(raw) as unknown;
        } catch {
            return null;
        }
    }

    /** Keeps `data` for this vault in local storage; null removes it. */
    saveLocalStorage(key: string, data: unknown): void {
        if (data === null || data === undefined) window.localStorage.removeItem(this.localStorageKey + key);
        else window.localStorage.setItem(this.localStorageKey + key, JSON.stringify(data));
    }

    /** Whether the dark colour scheme is on. */
    isDarkMode(): boolean {
        return document.body.hasClass('theme-dark');
    }

    /** The colour scheme in use: 'obsidian' (dark) or 'moonstone' (light), also when it follows the system's. */
    getTheme(): string {
        return document.body.hasClass('theme-dark') ? 'obsidian' : 'moonstone';
    }

    /** Switches to the 'obsidian' (dark), 'moonstone' (light) or 'system' colour scheme and saves it in appearance.json. */
    changeTheme(theme: string): void {
        this.customCss.setColorScheme(theme);
    }

    /** The accent colour in use, as CSS writes it. Undocumented; Excalidraw calls it. */
    getAccentColor(): string {
        return getComputedStyle(document.body).getPropertyValue('--color-accent').trim();
    }

    /** The older name of changeTheme, which plugins still call. */
    setTheme(theme: string): void {
        this.changeTheme(theme);
    }

    /** Applies the `baseFontSize` setting (pixels) to the text; plugins call it after they change the setting. */
    updateFontSize(): void {
        const size = this.vault.getConfig('baseFontSize');
        if (typeof size === 'number') document.body.style.setProperty('--font-text-size', `${size}px`);
    }

    openWithDefaultApp(_path: string): void {}

    showInFolder(_path: string): void {}

    emulateMobile(_emulate: boolean): void {}

    /** Calls a protocol handler, as an `obsidian://` URL would. */
    handleProtocol(action: string, params: Record<string, string>): void {
        this.protocolHandlers.get(action)?.(params);
    }

    /**
     * Handles a key press: the innermost scope first (a modal's, a menu's), then, when no modal or menu holds the
     * keyboard, the hotkeys of the commands that can run now. A hotkey that ran a command is not passed on, so the
     * editor and the browser do not act on it too.
     */
    handleKeydown(evt: KeyboardEvent): void {
        this.lastEvent = evt;
        if (!this.keymap.handleKey(evt)) {
            evt.preventDefault();
            return;
        }
        if (!this.keymap.isRootActive()) return;
        for (const id of this.hotkeyManager.commandsForEvent(evt)) {
            const command = this.commands.findCommand(id);
            if (!command) continue;
            if (evt.repeat && !command.repeatable) {
                if (this.commands.isAvailable(command)) evt.preventDefault();
                continue;
            }
            if (this.commands.executeCommand(command)) {
                evt.preventDefault();
                evt.stopPropagation();
                return;
            }
        }
    }

    /**
     * Follows a click on an internal link anywhere in the page (reading view, embeds, plugin renders): opens its note,
     * in a new tab with Mod. A click a plugin already handled (default prevented) is left alone; tags open nothing yet.
     */
    handleLinkClick(evt: MouseEvent): void {
        const link = evt.target instanceof Element ? evt.target.closest('a.internal-link, a.tag') : null;
        if (!link || evt.defaultPrevented) return;
        evt.preventDefault();
        const href = link.getAttribute('data-href');
        if (!link.matches('a.internal-link') || href === null) return;
        void this.workspace.openLinkText(href, this.workspace.getActiveFile()?.path ?? '', Keymap.isModEvent(evt)).catch((e: unknown) => console.error(e));
    }

    /** Opens a note by link text from the active file. */
    openLink(linktext: string): Promise<void> {
        return this.workspace.openLinkText(parseLinktext(linktext).path, this.workspace.getActiveFile()?.path ?? '');
    }
}

/** Renders the ribbon/status icon helper for hosts. */
export function iconInto(el: HTMLElement, icon: string): void {
    setIcon(el, icon);
}

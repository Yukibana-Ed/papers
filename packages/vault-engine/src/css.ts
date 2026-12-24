// Themes and CSS snippets (`app.customCss`), kept as Obsidian keeps them in the vault: `.obsidian/themes/<name>/`
// (theme.css and manifest.json), `.obsidian/snippets/<name>.css`, and the choices in `.obsidian/appearance.json`
// (cssTheme, enabledCssSnippets, theme: 'moonstone' light, 'obsidian' dark, or 'system'). The theme's and the snippets'
// CSS go into `style` elements after the engine's and the plugins' styles, so they win; Style Settings reads its
// `@settings` comments from those elements' text.

import type { App } from './app.ts';
import { requestUrl } from './network.ts';
import { isFolderName, isRecord, isRepoName } from './util.ts';

/** A theme's manifest.json. */
export interface ThemeManifest {
    name: string;
    version: string;
    minAppVersion?: string;
    author?: string;
    authorUrl?: string;
}

/** The theme manifest `data` describes, or null when it has no string name and version. Other fields are kept as given. */
function readThemeManifest(data: unknown): ThemeManifest | null {
    if (!isRecord(data) || typeof data['name'] !== 'string' || typeof data['version'] !== 'string') return null;
    return { ...data, name: data['name'], version: data['version'] };
}

export type ColorScheme = 'moonstone' | 'obsidian' | 'system';

function isColorScheme(value: unknown): value is ColorScheme {
    return value === 'moonstone' || value === 'obsidian' || value === 'system';
}

/** Obsidian's public list of community themes (obsidianmd/obsidian-releases). */
const THEME_LIST = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD/community-css-themes.json';

/** What `.obsidian/appearance.json` holds that the engine reads. */
interface Appearance {
    cssTheme?: string;
    enabledCssSnippets?: string[];
    theme?: string;
    accentColor?: string;
    [key: string]: unknown;
}

/** `app.customCss`: the installed themes, the chosen one, and the snippets. */
export class CustomCss {
    app: App;
    /** Snippet names (file names without `.css`) in the snippets folder. */
    snippets: string[] = [];
    enabledSnippets = new Set<string>();
    /** The chosen theme's name; '' is the default look. */
    theme = '';
    /** Installed themes by name. */
    themes: Record<string, ThemeManifest> = {};
    private readonly themeEl: HTMLStyleElement;
    private readonly snippetEls = new Map<string, HTMLStyleElement>();
    private snippetGeneration = 0;
    private appearance: Appearance = {};
    /** The chosen colour scheme: 'moonstone' (light), 'obsidian' (dark) or 'system'. */
    private scheme: ColorScheme = 'moonstone';
    private readonly systemDark = window.matchMedia('(prefers-color-scheme: dark)');
    private readonly followSystem = (): void => {
        if (this.scheme === 'system') this.applyScheme();
    };

    constructor(app: App) {
        this.app = app;
        this.themeEl = document.createElement('style');
        this.themeEl.id = 'css-theme';
        this.systemDark.addEventListener('change', this.followSystem);
    }

    /** Takes the theme's and the snippets' styles off the page and stops following the system's colour scheme (when the engine stops). */
    unload(): void {
        this.systemDark.removeEventListener('change', this.followSystem);
        this.snippetGeneration++;
        this.themeEl.remove();
        for (const el of this.snippetEls.values()) el.remove();
        this.snippetEls.clear();
    }

    getSnippetsFolder(): string {
        return `${this.app.vault.configDir}/snippets`;
    }

    getSnippetPath(name?: string): string {
        return name ? `${this.getSnippetsFolder()}/${name}.css` : this.getSnippetsFolder();
    }

    getThemeFolder(): string {
        return `${this.app.vault.configDir}/themes`;
    }

    getThemePath(name: string): string {
        return `${this.getThemeFolder()}/${name}`;
    }

    private get appearancePath(): string {
        return `${this.app.vault.configDir}/appearance.json`;
    }

    /**
     * Reads appearance.json, the installed themes and the snippets, and applies them: colour scheme, theme CSS, enabled
     * snippets. Promises: a theme or snippet that cannot be read is skipped (and reported on the console).
     */
    async load(): Promise<void> {
        const adapter = this.app.vault.adapter;
        if (await adapter.exists(this.appearancePath)) {
            try {
                const appearance: unknown = JSON.parse(await adapter.read(this.appearancePath));
                if (isRecord(appearance)) this.appearance = appearance;
            } catch (e) {
                console.error(e);
            }
        }
        this.theme = typeof this.appearance.cssTheme === 'string' ? this.appearance.cssTheme : '';
        this.enabledSnippets = new Set(Array.isArray(this.appearance.enabledCssSnippets) ? this.appearance.enabledCssSnippets.filter(s => typeof s === 'string') : []);
        if (isColorScheme(this.appearance.theme)) this.scheme = this.appearance.theme;
        this.applyScheme();
        if (typeof this.appearance.accentColor === 'string' && this.appearance.accentColor) document.body.style.setProperty('--accent-color', this.appearance.accentColor);
        await this.readThemes();
        await this.readSnippets();
        await this.applyTheme();
        await this.applySnippets();
    }

    /** Lists the installed themes from their manifests. */
    async readThemes(): Promise<void> {
        const adapter = this.app.vault.adapter;
        const dir = this.getThemeFolder();
        this.themes = {};
        if (!(await adapter.exists(dir))) return;
        for (const folder of (await adapter.list(dir)).folders) {
            const name = folder.slice(dir.length + 1);
            try {
                const manifest = ((await adapter.exists(`${folder}/manifest.json`)) ? readThemeManifest(JSON.parse(await adapter.read(`${folder}/manifest.json`))) : null) ?? {
                    name,
                    version: '',
                };
                if (await adapter.exists(`${folder}/theme.css`)) this.themes[name] = { ...manifest, name };
            } catch (e) {
                console.error(e);
            }
        }
    }

    async readSnippets(): Promise<void> {
        const dir = this.getSnippetsFolder();
        this.snippets = [];
        if (!(await this.app.vault.adapter.exists(dir))) return;
        this.snippets = (await this.app.vault.adapter.list(dir)).files.filter(f => f.endsWith('.css')).map(f => f.slice(dir.length + 1, -4));
    }

    /** Chooses theme `name` ('' for the default look), saves the choice and restyles. */
    setTheme(name: string): void {
        this.theme = name;
        void this.saveAppearance({ cssTheme: name });
        void this.applyTheme();
    }

    /** Turns snippet `name` on or off, saves the choice and restyles. */
    setCssEnabledStatus(name: string, enabled: boolean): void {
        if (enabled) this.enabledSnippets.add(name);
        else this.enabledSnippets.delete(name);
        void this.saveAppearance({ enabledCssSnippets: [...this.enabledSnippets] });
        void this.applySnippets();
    }

    /** The chosen colour scheme: 'moonstone' (light), 'obsidian' (dark) or 'system' (the system's, followed as it changes). */
    getColorScheme(): ColorScheme {
        return this.scheme;
    }

    /** Uses and saves colour scheme `theme`; anything but 'moonstone', 'obsidian' and 'system' is ignored. */
    setColorScheme(theme: string): void {
        if (!isColorScheme(theme)) return;
        this.scheme = theme;
        this.applyScheme();
        void this.saveAppearance({ theme });
    }

    /** Writes `manifest` and `css` as installed theme `manifest.name`. Requires: the name is a folder name (see isFolderName); throws otherwise. */
    async installTheme(manifest: ThemeManifest, css: string): Promise<void> {
        if (!isFolderName(manifest.name)) throw new Error(`Not a theme name: ${manifest.name}`);
        const adapter = this.app.vault.adapter;
        const dir = this.getThemePath(manifest.name);
        if (!(await adapter.exists(this.getThemeFolder()))) await adapter.mkdir(this.getThemeFolder());
        if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
        await adapter.write(`${dir}/manifest.json`, JSON.stringify(manifest, null, 2));
        await adapter.write(`${dir}/theme.css`, css);
        this.themes[manifest.name] = manifest;
        if (this.theme === manifest.name) await this.applyTheme();
    }

    /**
     * Downloads the theme in GitHub repository `repo` (owner/name): manifest.json and theme.css from its latest release,
     * or from the default branch when the release has none, as community themes publish them. Resolves with the manifest.
     */
    async downloadTheme(repo: string): Promise<ThemeManifest> {
        const fetchPair = async (base: string) => {
            const manifest = readThemeManifest(await requestUrl(`${base}/manifest.json`).json);
            if (!manifest) throw new Error(`${base}/manifest.json has no name and version`);
            const css = (await requestUrl(`${base}/theme.css`)).text;
            return { manifest, css };
        };
        let got: { manifest: ThemeManifest; css: string };
        try {
            got = await fetchPair(`https://github.com/${repo}/releases/latest/download`);
        } catch {
            got = await fetchPair(`https://raw.githubusercontent.com/${repo}/HEAD`);
        }
        await this.installTheme(got.manifest, got.css);
        return got.manifest;
    }

    /**
     * The repository of the theme `query` names: `query` itself when it is `owner/name`, else the repository of the theme
     * with that name (any case) in the community theme list. Rejects when the list has no such theme.
     */
    async resolveThemeRepo(query: string): Promise<string> {
        const trimmed = query.trim();
        if (isRepoName(trimmed)) return trimmed;
        const list: unknown = await requestUrl(THEME_LIST).json;
        const found = Array.isArray(list)
            ? list.find((t: unknown) => isRecord(t) && typeof t['name'] === 'string' && t['name'].toLowerCase() === trimmed.toLowerCase())
            : undefined;
        const repo: unknown = isRecord(found) ? found['repo'] : undefined;
        if (typeof repo !== 'string' || !isRepoName(repo)) throw new Error(`No community theme is named ${trimmed}`);
        return repo;
    }

    /** Removes installed theme `name`; the default look returns if it was chosen. */
    async removeTheme(name: string): Promise<void> {
        await this.app.vault.adapter.rmdir(this.getThemePath(name), true);
        delete this.themes[name];
        if (this.theme === name) this.setTheme('');
    }

    private applyScheme(): void {
        const dark = this.scheme === 'obsidian' || (this.scheme === 'system' && this.systemDark.matches);
        document.body.toggleClass('theme-dark', dark);
        document.body.toggleClass('theme-light', !dark);
        this.app.workspace.trigger('css-change');
    }

    private async applyTheme(): Promise<void> {
        let css = '';
        if (this.theme && this.themes[this.theme]) {
            try {
                css = await this.app.vault.adapter.read(`${this.getThemePath(this.theme)}/theme.css`);
            } catch (e) {
                console.error(e);
            }
        }
        this.themeEl.textContent = css;
        if (css) {
            document.head.appendChild(this.themeEl);
            for (const el of this.snippetEls.values()) document.head.appendChild(el);
        } else this.themeEl.remove();
        this.app.workspace.trigger('css-change');
    }

    /** Applies the enabled snippets. Promises: when calls overlap, only the latest one's snippets are applied, once each. */
    private async applySnippets(): Promise<void> {
        const generation = ++this.snippetGeneration;
        const texts = new Map<string, string>();
        for (const name of this.snippets) {
            if (!this.enabledSnippets.has(name)) continue;
            try {
                texts.set(name, await this.app.vault.adapter.read(this.getSnippetPath(name)));
            } catch (e) {
                console.error(e);
            }
        }
        if (generation !== this.snippetGeneration) return;
        for (const el of this.snippetEls.values()) el.remove();
        this.snippetEls.clear();
        for (const [name, css] of texts) {
            const el = document.head.createEl('style', { text: css, attr: { 'data-snippet': name } });
            this.snippetEls.set(name, el);
        }
        this.app.workspace.trigger('css-change');
    }

    private async saveAppearance(change: Partial<Appearance>): Promise<void> {
        Object.assign(this.appearance, change);
        await this.app.vault.adapter.write(this.appearancePath, JSON.stringify(this.appearance, null, 2));
    }
}

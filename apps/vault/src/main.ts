// A browser vault on the engine: the vault in IndexedDB, a file list, a command palette, and plugin install from a
// folder. With `?harness` it starts nothing and exposes `window.harness` for the compatibility suite instead.

import '@yukibana/design/tokens.css';
import '@yukibana/papers-vault-engine/styles.css';
import './app.css';

import { createEngine, FILE_DRAG_TYPE, ItemView, Keymap, MemoryAdapter, Notice, type App, type PluginManifest, type WorkspaceLeaf } from '@yukibana/papers-vault-engine';

import { DEMO_VAULT } from './demo.ts';
import { openStoredVault } from './storage.ts';

const EXPLORER = 'file-explorer';

/** The vault's files as a list: a click opens the file (Ctrl+click or a middle-click in a new tab), a drag places it. */
class ExplorerView extends ItemView {
    getViewType(): string {
        return EXPLORER;
    }

    getDisplayText(): string {
        return 'Files';
    }

    override getIcon(): string {
        return 'folder-closed';
    }

    override async onOpen(): Promise<void> {
        const refresh = () => this.draw();
        this.registerEvent(this.app.vault.on('create', refresh));
        this.registerEvent(this.app.vault.on('delete', refresh));
        this.registerEvent(this.app.vault.on('rename', refresh));
        this.registerEvent(this.app.workspace.on('file-open', refresh));
        this.draw();
        await Promise.resolve();
    }

    private draw(): void {
        const el = this.contentEl;
        el.empty();
        el.addClass('vault-files');
        const active = this.app.workspace.getActiveFile();
        for (const file of this.app.vault.getFiles().toSorted((a, b) => a.path.localeCompare(b.path))) {
            const item = el.createDiv({ cls: 'vault-file', text: file.extension === 'md' ? file.path.slice(0, -3) : file.path, attr: { draggable: 'true' } });
            item.toggleClass('is-active', file === active);
            const open = (evt: MouseEvent) => void this.app.workspace.getLeaf(Keymap.isModEvent(evt)).openFile(file);
            item.addEventListener('click', open);
            item.addEventListener('auxclick', evt => {
                if (evt.button === 1) open(evt);
            });
            item.addEventListener('dragstart', evt => evt.dataTransfer?.setData(FILE_DRAG_TYPE, file.path));
            item.addEventListener('contextmenu', evt => this.app.workspace.openFileMenu(evt, file));
        }
    }
}

/** Every file a directory input picked, by path inside the picked folder. */
async function readPicked(files: FileList): Promise<Record<string, Uint8Array>> {
    const out: Record<string, Uint8Array> = {};
    for (const file of Array.from(files)) {
        const path = file.webkitRelativePath.split('/').slice(1).join('/');
        if (path) out[path] = new Uint8Array(await file.arrayBuffer());
    }
    return out;
}

/** Asks for a folder; resolves with its files, or null when the person cancels. */
function pickFolder(): Promise<Record<string, Uint8Array> | null> {
    return new Promise(resolve => {
        const input = document.createElement('input');
        input.type = 'file';
        input.webkitdirectory = true;
        input.addEventListener('change', () => void (input.files ? readPicked(input.files).then(resolve) : resolve(null)));
        input.addEventListener('cancel', () => resolve(null));
        input.click();
    });
}

function notify(message: string): Notice {
    return new Notice(message);
}

/** The manifest in `json`, or null without a string id and name. */
function readManifest(json: unknown): PluginManifest | null {
    if (typeof json !== 'object' || json === null) return null;
    const m: Record<string, unknown> = { ...json };
    const str = (key: string) => (typeof m[key] === 'string' ? m[key] : '');
    if (!str('id') || !str('name')) return null;
    return {
        id: str('id'),
        name: str('name'),
        version: str('version'),
        minAppVersion: str('minAppVersion'),
        description: str('description'),
        author: str('author'),
        isDesktopOnly: m['isDesktopOnly'] === true,
    };
}

async function installFromFolder(app: App): Promise<void> {
    if (!(await app.plugins.askTrust())) return;
    const files = await pickFolder();
    if (!files) return;
    const text = (name: string) => {
        const data = files[name];
        return data ? new TextDecoder().decode(data) : undefined;
    };
    const manifestText = text('manifest.json');
    const code = text('main.js');
    let manifest: PluginManifest | null = null;
    try {
        manifest = manifestText ? readManifest(JSON.parse(manifestText)) : null;
    } catch {
        manifest = null;
    }
    if (!manifest || !code) {
        notify('The folder needs manifest.json (with id and name) and main.js.');
        return;
    }
    const styles = text('styles.css');
    await app.plugins.install(styles === undefined ? { manifest, main: code } : { manifest, main: code, styles });
    const ok = await app.plugins.enablePluginAndSave(manifest.id);
    notify(ok ? `${manifest.name} enabled` : `${manifest.name} failed to load: ${String(app.plugins.loadErrors.get(manifest.id))}`);
}

function wireChrome(app: App, replace: (files: Record<string, Uint8Array>) => Promise<void>): void {
    app.viewRegistry.registerView(EXPLORER, (leaf: WorkspaceLeaf) => new ExplorerView(leaf));
    void app.workspace.ensureSideLeaf(EXPLORER, 'left', { reveal: true });
    const commandButton = (elId: string, commandId: string) => {
        const el = document.getElementById(elId);
        if (!el) return;
        el.setAttribute('title', app.workspace.describeCommand(el.getAttribute('aria-label') ?? '', commandId));
        el.addEventListener('click', () => app.commands.executeCommandById(commandId));
    };
    commandButton('commands', 'command-palette:open');
    commandButton('settings', 'app:open-settings');
    document.getElementById('install')?.addEventListener('click', () => void installFromFolder(app));
    document.getElementById('open-folder')?.addEventListener('click', () => {
        void pickFolder().then(async files => {
            if (!files) return;
            // Another folder's plugins are not the ones this browser trusted.
            await app.plugins.setEnable(false);
            await replace(files);
            location.reload();
        });
    });
}

/** Routes requestUrl through the dev server's proxy when it has one (`vite dev` and `vite preview`); the header marks the app's own calls. */
const viaProxy = (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    headers.set('x-vault-proxy', '1');
    return fetch(`/proxy?url=${encodeURIComponent(url)}`, { ...init, headers });
};

async function main(): Promise<void> {
    const containerEl = document.getElementById('app');
    if (!containerEl) throw new Error('index.html has no #app');
    if (new URLSearchParams(location.search).has('harness')) {
        window.harness = {
            start: async files => {
                const adapter = new MemoryAdapter('harness');
                adapter.seed(files);
                return createEngine({ adapter, containerEl, requestTransport: viaProxy, restoreLayout: false, trustPlugins: true });
            },
        };
        return;
    }
    const stored = await openStoredVault(() => DEMO_VAULT);
    const app = await createEngine({ adapter: stored.adapter, containerEl, requestTransport: viaProxy, openPath: 'Welcome.md' });
    wireChrome(app, files => stored.replace(files));
}

declare global {
    interface Window {
        harness?: { start(files: Record<string, string | Uint8Array>): Promise<App> };
    }
}

void main();

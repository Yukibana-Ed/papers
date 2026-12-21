// A browser vault on the engine: the vault in IndexedDB, a file list, a command palette, and plugin install from a
// folder. With `?harness` it starts nothing and exposes `window.harness` for the compatibility suite instead.

import '@yukibana/design/tokens.css';
import '@yukibana/papers-vault-engine/styles.css';
import './app.css';

import {
    createEngine,
    FILE_DRAG_TYPE,
    ItemView,
    Keymap,
    MemoryAdapter,
    Modal,
    Notice,
    readManifest,
    type App,
    type PluginManifest,
    type WorkspaceLeaf,
} from '@yukibana/papers-vault-engine';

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

/** A folder a directory input picked: its name and every file in it, by path inside it. */
interface PickedFolder {
    name: string;
    files: Record<string, Uint8Array>;
}

async function readPicked(files: FileList): Promise<PickedFolder> {
    const out: PickedFolder = { name: '', files: {} };
    for (const file of Array.from(files)) {
        const [name = '', ...rest] = file.webkitRelativePath.split('/');
        out.name ||= name;
        if (rest.length) out.files[rest.join('/')] = new Uint8Array(await file.arrayBuffer());
    }
    return out;
}

/** Asks for a folder; resolves with it, or null when the person cancels. */
function pickFolder(): Promise<PickedFolder | null> {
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

/** Asks whether to replace the open vault with folder `name`; resolves true on Replace. */
function confirmReplace(app: App, name: string): Promise<boolean> {
    return new Promise(resolve => {
        let replace = false;
        const modal = new Modal(app).setTitle(`Replace this vault with ${name}?`).setCloseCallback(() => resolve(replace));
        const buttons = modal.modalEl.createDiv('modal-button-container');
        buttons.createEl('button', { cls: 'mod-warning', text: 'Replace' }).addEventListener('click', () => {
            replace = true;
            modal.close();
        });
        buttons.createEl('button', { text: 'Cancel' }).addEventListener('click', () => modal.close());
        modal.open();
    });
}

async function installFromFolder(app: App): Promise<void> {
    if (!(await app.plugins.askTrust())) return;
    const files = (await pickFolder())?.files;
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
        notify('The folder needs manifest.json (with id, name and version) and main.js.');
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
        void pickFolder().then(async folder => {
            if (!folder || !(await confirmReplace(app, folder.name))) return;
            // Another folder's plugins are not the ones this browser trusted.
            await app.plugins.setEnable(false);
            await replace(folder.files);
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

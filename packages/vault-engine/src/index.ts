// The vault engine: Obsidian's plugin API over a vault held by any DataAdapter, in plain browser JavaScript.
// Obsidian's declarations type the DOM additions the engine installs, for the engine and for apps that import it.
/// <reference types="obsidian" />

import moment from 'moment';

import type { DataAdapter } from './adapter.ts';
import { createObsidianModule, createRequire, onTablet } from './api.ts';
import { setRequestTransport, type RequestTransport } from './network.ts';
import { App } from './app.ts';
import { installDomExtensions } from './dom.ts';
import { installLegacyGlobals } from './legacy.ts';
import type { ModuleRunner } from './plugin.ts';
import { MarkdownRenderer } from './render.ts';
import { TFile } from './vault.ts';

export { MemoryAdapter, type AdapterChange, type DataAdapter, type Stat } from './adapter.ts';
export { createObsidianModule, createRequire } from './api.ts';
export { setRequestTransport, type RequestTransport } from './network.ts';
export { App, type Command } from './app.ts';
export { Component, Events } from './events.ts';
export { setIcon } from './icons.ts';
export { FuzzySuggestModal, Keymap, Modal, Notice } from './ui.ts';
export { printHotkey, type Hotkey } from './hotkeys.ts';
export { ItemView } from './views.ts';
export { FILE_DRAG_TYPE, type WorkspaceLeaf } from './workspace.ts';
export { parseMetadata, type CachedMetadata } from './markdown-parse.ts';
export { readManifest, type PluginBundle, type PluginManifest, type ModuleRunner } from './plugin.ts';
export { TFile, TFolder, type TAbstractFile } from './vault.ts';

export interface EngineOptions {
    /** Where the vault's files live. */
    adapter: DataAdapter;
    /** The element the app fills; it should fill the page or a fixed-size box. */
    containerEl: HTMLElement;
    /** How plugin code runs; defaults to indirect eval, as in Obsidian. */
    runModule?: ModuleRunner;
    /** How requestUrl reaches the network, e.g. through a CORS proxy. */
    requestTransport?: RequestTransport;
    /**
     * Run the plugins `.obsidian/community-plugins.json` lists without asking, and trust the vault in this browser from
     * then on; for hosts that vouch for the vault, and tests. Default false: they run once this browser trusts the
     * vault, and the engine asks once the layout is ready.
     */
    trustPlugins?: boolean;
    /** The note to open first when no layout is restored; by default none, as in a vault Obsidian opens for the first time. */
    openPath?: string;
    /** Restore the tabs and panes this browser had open for the vault, and keep them as they change; default true. */
    restoreLayout?: boolean;
}

declare global {
    interface Window {
        app?: App;
        moment?: typeof moment;
    }
}

/** The engine running in this window, and what stops its page listeners. */
let running: { app: App; listeners: AbortController } | null = null;

/**
 * Starts an engine in this window and resolves once its layout is ready: the vault is read, the metadata cache
 * resolved, enabled plugins loaded, and the layout restored or the first note open.
 *
 * Requires: no other engine runs in this window (plugins use the global `app`, as in Obsidian); see stopEngine.
 * Promises: `window.app` is the returned App; plugin load failures are in `app.plugins.loadErrors`, not thrown; a
 * vault's plugins run only once this browser trusts it (see `trustPlugins`).
 */
export async function createEngine(options: EngineOptions): Promise<App> {
    if (running) throw new Error('An engine already runs in this window; stopEngine() first.');
    installDomExtensions(window);
    installLegacyGlobals(window);
    window.moment = moment;
    if (options.requestTransport) setRequestTransport(options.requestTransport);
    const obsidian = createObsidianModule();
    const app = new App({ ...options, requireModule: createRequire(obsidian), requireOnTablet: createRequire(onTablet(obsidian)) });
    window.app = app;
    MarkdownRenderer.defaultApp = app;
    const listeners = new AbortController();
    running = { app, listeners };
    const { signal } = listeners;
    document.body.addClass('theme-light');
    document.addEventListener('keydown', evt => app.handleKeydown(evt), { capture: true, signal });
    window.addEventListener('keydown', evt => app.keepFromBrowser(evt), { signal });
    document.addEventListener('click', evt => app.handleLinkClick(evt), { signal });
    document.addEventListener(
        'auxclick',
        evt => {
            if (evt.button === 1) app.handleLinkClick(evt);
        },
        { signal },
    );
    // The mouse's back and forward buttons go through the active tab's history; the browser would leave the page.
    document.addEventListener(
        'mouseup',
        evt => {
            if (evt.button !== 3 && evt.button !== 4) return;
            evt.preventDefault();
            app.commands.executeCommandById(evt.button === 3 ? 'app:go-back' : 'app:go-forward');
        },
        { signal },
    );

    await app.vault.load();
    await app.metadataCache.initialize();
    await app.customCss.load();
    await app.hotkeyManager.load();
    await app.metadataTypeManager.load();
    await app.plugins.loadManifests();
    if (options.trustPlugins === true) await app.plugins.setEnable(true);
    else if (app.plugins.isEnabled()) await app.plugins.loadEnabledFromConfig();

    if (options.restoreLayout === false || !(await app.workspace.loadLayout())) {
        const first = options.openPath ? app.vault.getAbstractFileByPath(options.openPath) : null;
        const leaf = app.workspace.getLeaf(false);
        if (first instanceof TFile) await leaf.openFile(first);
        app.workspace.setActiveLeaf(leaf, { focus: false });
    }
    app.workspace.markLayoutReady();
    if (!app.plugins.isEnabled() && (await app.plugins.listedIds()).length > 0) void app.plugins.askTrust();
    return app;
}

/**
 * Stops the engine running in this window, so that another can start: saves the layout and what was typed, closes
 * every view, unloads the plugins, and takes its listeners and styles off the page. Does nothing when none runs.
 * Promises: the vault's files and this browser's choices (trust, layout) are kept for the next engine.
 */
export async function stopEngine(): Promise<void> {
    if (!running) return;
    const { app, listeners } = running;
    running = null;
    listeners.abort();
    app.workspace.stopKeepingLayout();
    for (const leaf of app.workspace.getAllLeaves()) await leaf.view.close().catch((e: unknown) => console.error(e));
    for (const id of Object.keys(app.plugins.plugins)) await app.plugins.disablePlugin(id).catch((e: unknown) => console.error(e));
    app.customCss.unload();
    app.dom.appContainerEl.empty();
    if (window.app === app) delete window.app;
    MarkdownRenderer.defaultApp = null;
}

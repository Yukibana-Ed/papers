// The vault engine: Obsidian's plugin API over a vault held by any DataAdapter, in plain browser JavaScript.
// Obsidian's declarations type the DOM additions the engine installs, for the engine and for apps that import it.
/// <reference types="obsidian" />

import moment from 'moment';

import type { DataAdapter } from './adapter.ts';
import { createObsidianModule, createRequire } from './api.ts';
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
export { FuzzySuggestModal, Keymap, Notice } from './ui.ts';
export { printHotkey, type Hotkey } from './hotkeys.ts';
export { FILE_DRAG_TYPE, ItemView, type WorkspaceLeaf } from './workspace.ts';
export { parseMetadata, type CachedMetadata } from './markdown-parse.ts';
export type { PluginBundle, PluginManifest, ModuleRunner } from './plugin.ts';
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

/**
 * Starts an engine in this window and resolves once its layout is ready: the vault is read, the metadata cache
 * resolved, enabled plugins loaded, and the layout restored or the first note open.
 *
 * Requires: no other engine runs in this window (plugins use the global `app`, as in Obsidian).
 * Promises: `window.app` is the returned App; plugin load failures are in `app.plugins.loadErrors`, not thrown; a
 * vault's plugins run only once this browser trusts it (see `trustPlugins`).
 */
export async function createEngine(options: EngineOptions): Promise<App> {
    installDomExtensions(window);
    installLegacyGlobals(window);
    window.moment = moment;
    if (options.requestTransport) setRequestTransport(options.requestTransport);
    const app = new App({ adapter: options.adapter, containerEl: options.containerEl });
    window.app = app;
    MarkdownRenderer.defaultApp = app;
    app.plugins.requireModule = createRequire(createObsidianModule());
    if (options.runModule) app.plugins.runModule = options.runModule;
    document.body.addClass('theme-light');
    document.addEventListener('keydown', evt => app.handleKeydown(evt), true);
    document.addEventListener('click', evt => app.handleLinkClick(evt));
    document.addEventListener('auxclick', evt => {
        if (evt.button === 1) app.handleLinkClick(evt);
    });
    // The mouse's back and forward buttons go through the active tab's history; the browser would leave the page.
    document.addEventListener('mouseup', evt => {
        if (evt.button !== 3 && evt.button !== 4) return;
        evt.preventDefault();
        app.commands.executeCommandById(evt.button === 3 ? 'app:go-back' : 'app:go-forward');
    });

    await app.vault.load();
    await app.metadataCache.initialize();
    await app.customCss.load();
    await app.hotkeyManager.load();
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

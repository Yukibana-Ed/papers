// Page functions the suite runs in the engine's page. Each takes one JSON argument and returns JSON. They work on what
// plugins see, untyped, so they are plain JavaScript; `app` is the page's global and `window.__obsidian` is the
// `obsidian` module, which the probe plugin (PROBE_PLUGIN) stores when it loads, as any plugin would get it.

/** The probe plugin's main.js: it hands the `obsidian` module to the page functions. */
export const PROBE_PLUGIN = `module.exports = class extends require('obsidian').Plugin { onload() { window.__obsidian = require('obsidian'); } };`;

/** Every export of the obsidian module with its kind and members, and the type of each `app` path asked for. */
export async function probeApi(arg) {
    const o = window.__obsidian;
    const exports = {};
    for (const name of Object.keys(o)) {
        const v = o[name];
        let kind = v === null ? 'null' : typeof v;
        const members = [];
        if (kind === 'function' && v.prototype) {
            for (let p = v.prototype; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
                for (const m of Object.getOwnPropertyNames(p)) if (m !== 'constructor' && !members.includes(m)) members.push(m);
            }
            for (const m of Object.getOwnPropertyNames(v)) if (!['length', 'name', 'prototype'].includes(m)) members.push(`static ${m}`);
        } else if (kind === 'object') {
            for (const m of Object.keys(v)) members.push(m);
        }
        exports[name] = { kind, members: members.toSorted((a, b) => a.localeCompare(b)) };
    }
    const paths = {};
    for (const path of arg.paths) {
        let v = window;
        for (const part of path.split('.')) {
            try {
                v = v == null ? undefined : v[part];
            } catch {
                v = undefined;
            }
        }
        paths[path] = v === null ? 'null' : Array.isArray(v) ? 'array' : v instanceof Map ? 'map' : v instanceof Set ? 'set' : typeof v;
    }
    return { exports, paths };
}

/**
 * Each note rendered as the reading view renders it, with the errors rendering raised, and for each code block language
 * a plugin registered that the note uses: whether its processor ran and drew something (filled or replaced its element).
 */
export async function probeRender(arg) {
    const o = window.__obsidian;
    const processors = o.MarkdownPreviewRenderer.codeBlockProcessors;
    const out = {};
    for (const path of arg.paths) {
        const file = app.vault.getAbstractFileByPath(path);
        const text = await app.vault.cachedRead(file);
        const used = [...processors.keys()].filter(lang => new RegExp('^\\s*(```|~~~)\\s*' + lang.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'm').test(text));
        const els = {};
        const originals = new Map(used.map(lang => [lang, processors.get(lang)]));
        for (const [lang, fn] of originals) processors.set(lang, (source, el, ctx) => ((els[lang] = el), fn(source, el, ctx)));
        const el = document.createElement('div');
        el.className = 'markdown-preview-view markdown-rendered';
        document.body.append(el);
        const component = new o.Component();
        component.load();
        const errors = catchErrors();
        try {
            await o.MarkdownRenderer.render(app, text, el, path, component);
            await new Promise(r => setTimeout(r, 300));
            const blocks = {};
            for (const lang of used) {
                const b = els[lang];
                blocks[lang] = !b ? 'not called' : !b.isConnected || b.childNodes.length > 0 ? 'drew' : 'empty';
            }
            out[path] = { blocks, errors: errors.stop() };
        } catch (e) {
            out[path] = { threw: String(e), errors: errors.stop() };
        }
        for (const [lang, fn] of originals) if (processors.get(lang)) processors.set(lang, fn);
        component.unload();
        el.remove();
    }
    return out;
}

/** What the plugin registered while loading. */
export async function probeLoad(arg) {
    const id = arg.id;
    const plugin = app.plugins.plugins[id];
    const tabs = app.setting.pluginTabs || [];
    const tab = tabs.find(t => t.id === id);
    return {
        loaded: !!plugin,
        commands: Object.keys(app.commands.commands)
            .filter(c => c.startsWith(`${id}:`))
            .toSorted((a, b) => a.localeCompare(b)),
        ribbon: [...document.querySelectorAll('.side-dock-ribbon-action')]
            .map(e => e.getAttribute('aria-label'))
            .filter(l => !arg.baseRibbon.includes(l))
            .toSorted((a, b) => a.localeCompare(b)),
        settingTab: !!tab,
        openViews: openViews(Object.keys(app.viewRegistry.viewByType).filter(v => !arg.baseViews.includes(v))),
        views: Object.keys(app.viewRegistry.viewByType)
            .filter(v => !arg.baseViews.includes(v))
            .toSorted((a, b) => a.localeCompare(b)),
        statusBarItems: document.querySelectorAll(`.status-bar-item.plugin-${id.toLowerCase().replace(/[^_a-zA-Z0-9-]/g, '-')}`).length,
    };
}

/** The base ribbon labels and view types, before any plugin: what probeLoad leaves out. */
export async function probeBase() {
    return {
        ribbon: [...document.querySelectorAll('.side-dock-ribbon-action')].map(e => e.getAttribute('aria-label')),
        views: Object.keys(app.viewRegistry.viewByType),
    };
}

async function closeOverlays() {
    for (let i = 0; i < 3 && document.querySelector('.modal-container, .menu, .suggestion-container'); i++) {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        await new Promise(r => setTimeout(r, 100));
    }
    for (const e of document.querySelectorAll('.modal-container, .menu, .suggestion-container')) e.remove();
    for (const e of document.querySelectorAll('.notice')) e.remove();
}

/** Starts collecting uncaught errors, rejections and console errors; `stop()` ends it and returns them. */
function catchErrors() {
    const seen = [];
    // Chromium reports a ResizeObserver callback that resized again as an error event; it is a notice, not a failure.
    const onError = e => {
        const message = String(e.message || e.error);
        if (!message.startsWith('ResizeObserver loop')) seen.push(`error: ${message.slice(0, 200)}`);
    };
    // A request the offline world refused, left uncaught: the runner records the host; when it lands is timing.
    const onRejection = e => {
        if (e.reason && e.reason.message === 'Failed to fetch' && String(e.reason.stack).includes('viaProxy')) return;
        seen.push(`rejection: ${String(e.reason && (e.reason.message || e.reason)).slice(0, 200)}`);
    };
    const consoleError = console.error;
    console.error = (...args) => {
        const message = args.map(a => (a && a.message) || String(a)).join(' ');
        // A plugin's own report of a request the offline world refused.
        if (!message.includes('Failed to fetch')) seen.push(`console: ${message.slice(0, 200)}`);
        consoleError.apply(console, args);
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return {
        stop() {
            window.removeEventListener('error', onError);
            window.removeEventListener('unhandledrejection', onRejection);
            console.error = consoleError;
            return seen.slice(0, 5);
        },
    };
}

/** The ids of the plugin's commands, sorted. */
export async function probeCommands(arg) {
    return Object.keys(app.commands.commands)
        .filter(c => c.startsWith(`${arg.id}:`))
        .toSorted((a, b) => a.localeCompare(b));
}

/** Puts the vault's notes back as `notes` has them: a command may have edited, moved or deleted them. */
async function restoreNotes(notes) {
    for (const [path, text] of Object.entries(notes)) {
        const file = app.vault.getAbstractFileByPath(path);
        if (!file) await app.vault.create(path, text);
        else if ((await app.vault.read(file)) !== text) await app.vault.modify(file, text);
    }
}

/** The view types of `types` that are open, each with whether its view drew anything. */
function openViews(types) {
    const out = {};
    for (const type of types) {
        const views = app.workspace.getLeavesOfType(type).map(l => l.view);
        if (views.length) out[type] = views.some(drewSomething);
    }
    return out;
}

function drewSomething(view) {
    const el = view && view.containerEl;
    return !!el && el.textContent.trim().length + el.querySelectorAll('*').length > 2;
}

/**
 * One command run (or, for `ribbon`, the ribbon icon with that label clicked) in a vault holding `notes`, with `note`
 * open in the editor, the cursor at `cursor` and a link on the clipboard: whether it threw, which errors it raised, and
 * which of the plugin's `views` are open after it.
 */
export async function probeCommand(arg) {
    await closeOverlays();
    await restoreNotes(arg.notes);
    await navigator.clipboard.writeText('https://example.org/page').catch(() => {});
    const note = app.vault.getAbstractFileByPath(arg.note);
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(note, { state: { mode: 'source' }, active: true });
    app.workspace.setActiveLeaf(leaf, { focus: true });
    const editor = app.workspace.activeEditor && app.workspace.activeEditor.editor;
    if (editor) editor.setCursor(arg.cursor);
    const errors = catchErrors();
    let threw = null;
    try {
        const icon = [...document.querySelectorAll('.side-dock-ribbon-action')].find(e => e.getAttribute('aria-label') === arg.ribbon);
        const r = arg.ribbon === undefined ? app.commands.executeCommandById(arg.command) : icon && icon.click();
        // A command may return a promise that waits for a person (a modal); five seconds is enough to see it fail.
        if (r && typeof r.then === 'function') await Promise.race([r, new Promise(res => setTimeout(res, 5000))]);
    } catch (e) {
        threw = String(e).slice(0, 200);
    }
    await new Promise(r => setTimeout(r, 500));
    const out = { threw, errors: errors.stop(), views: openViews(arg.views) };
    await closeOverlays();
    return out;
}

/** The plugin's settings tab opened: whether it threw, which errors it raised, and how many items it shows; null without one. */
export async function probeSettings(arg) {
    if (!(app.setting.pluginTabs || []).some(t => t.id === arg.id)) return null;
    const errors = catchErrors();
    let threw = null;
    let items = 0;
    try {
        app.setting.open();
        app.setting.openTabById(arg.id);
        await new Promise(r => setTimeout(r, 500));
        items = document.querySelectorAll('.modal-container .vertical-tab-content .setting-item').length;
        app.setting.close();
    } catch (e) {
        threw = String(e).slice(0, 200);
    }
    const out = { threw, items, errors: errors.stop() };
    await closeOverlays();
    return out;
}

/**
 * Each view type in `arg.views` opened in a new tab without a state: whether it threw, which errors it raised, and
 * whether it drew anything. A plugin that opens its view with a state may well fail here.
 */
export async function probeViews(arg) {
    const out = {};
    for (const type of arg.views) {
        const errors = catchErrors();
        let threw = null;
        let drew = false;
        try {
            const leaf = app.workspace.getLeaf('tab');
            await leaf.setViewState({ type, active: true });
            await new Promise(r => setTimeout(r, 300));
            drew = drewSomething(leaf.view);
            leaf.detach();
        } catch (e) {
            threw = String(e).slice(0, 200);
        }
        out[type] = { threw, drew, errors: errors.stop() };
    }
    await closeOverlays();
    return out;
}

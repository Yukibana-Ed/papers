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

/** A rendered tree as JSON: tags, sorted classes, the attributes that carry meaning, and trimmed text. */
function serialize(node) {
    if (node.nodeType === 3) {
        const t = node.textContent.replace(/\s+/g, ' ').trim();
        return t ? t : null;
    }
    if (node.nodeType !== 1) return null;
    const tag = node.tagName.toLowerCase();
    if (tag === 'svg' || tag === 'style' || tag === 'script') return null;
    const out = { t: tag };
    const cls = [...node.classList].filter(c => !c.startsWith('is-hidden')).toSorted((a, b) => a.localeCompare(b));
    if (cls.length) out.c = cls.join(' ');
    for (const a of ['href', 'data-href', 'src', 'alt', 'data-callout', 'data-task', 'type', 'data-heading', 'colspan', 'start']) {
        const v = node.getAttribute(a);
        if (v !== null) out[a] = a === 'src' && v.startsWith('blob:') ? 'blob:' : v.replace(/^app:\/\/[^/]+\//, 'app://');
    }
    if (tag === 'input' && node.type === 'checkbox') out.checked = node.checked;
    const kids = [];
    for (const c of node.childNodes) {
        const s = serialize(c);
        if (s !== null) kids.push(s);
    }
    if (kids.length) out.k = kids;
    return out;
}

/** Each note rendered as the reading view renders it, serialised, with the errors rendering raised. */
export async function probeRender(arg) {
    const o = window.__obsidian;
    const out = {};
    for (const path of arg.paths) {
        const file = app.vault.getAbstractFileByPath(path);
        const text = await app.vault.cachedRead(file);
        const el = document.createElement('div');
        el.className = 'markdown-preview-view markdown-rendered';
        document.body.append(el);
        const component = new o.Component();
        component.load();
        const errors = catchErrors();
        try {
            await o.MarkdownRenderer.render(app, text, el, path, component);
            await new Promise(r => setTimeout(r, 300));
            out[path] = { tree: serialize(el).k ?? [], errors: errors.stop() };
        } catch (e) {
            out[path] = { threw: String(e), errors: errors.stop() };
        }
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
        seen.push(
            `console: ${args
                .map(a => (a && a.message) || String(a))
                .join(' ')
                .slice(0, 200)}`,
        );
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

/** One command run on `note`, open in the editor with the cursor at `line`: whether it threw and which errors it raised. */
export async function probeCommand(arg) {
    await closeOverlays();
    const note = app.vault.getAbstractFileByPath(arg.note);
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(note, { state: { mode: 'source' }, active: true });
    app.workspace.setActiveLeaf(leaf, { focus: true });
    const editor = app.workspace.activeEditor && app.workspace.activeEditor.editor;
    if (editor) editor.setCursor({ line: arg.line, ch: 0 });
    const errors = catchErrors();
    let threw = null;
    try {
        const r = app.commands.executeCommandById(arg.command);
        // A command may return a promise that waits for a person (a modal); five seconds is enough to see it fail.
        if (r && typeof r.then === 'function') await Promise.race([r, new Promise(res => setTimeout(res, 5000))]);
    } catch (e) {
        threw = String(e).slice(0, 200);
    }
    await new Promise(r => setTimeout(r, 500));
    const out = { threw, errors: errors.stop() };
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

/** Each view type in `arg.views` opened in a new tab: whether it threw, which errors it raised, and whether it drew anything. */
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
            drew = !!(leaf.view && leaf.view.containerEl && leaf.view.containerEl.textContent.trim().length + leaf.view.containerEl.querySelectorAll('*').length > 2);
            leaf.detach();
        } catch (e) {
            threw = String(e).slice(0, 200);
        }
        out[type] = { threw, drew, errors: errors.stop() };
    }
    await closeOverlays();
    return out;
}

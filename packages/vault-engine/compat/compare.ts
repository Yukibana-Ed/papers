// What the engine is checked against, without running Obsidian: the documented API (the MIT-licensed obsidian.d.ts)
// and what each plugin's own code uses and declares. A check passes or fails; failures on the accepted list are counted
// apart, each with its reason.

import { readFileSync } from 'node:fs';

export interface Accepted {
    /** Layer and key, as the report names them: e.g. `api:Vault.adapter`, `plugin:dataview runs`. A trailing * matches a prefix. */
    key: string;
    reason: string;
}

export interface LayerResult {
    total: number;
    passed: number;
    accepted: string[];
    /** Failing keys with a short description of each. */
    failed: Record<string, string>;
}

export function emptyLayer(): LayerResult {
    return { total: 0, passed: 0, accepted: [], failed: {} };
}

export function isAccepted(accepted: Accepted[], key: string): boolean {
    return accepted.some(a => (a.key.endsWith('*') ? key.startsWith(a.key.slice(0, -1)) : a.key === key));
}

/** Adds one check to a layer: `problem` is empty when it passes, otherwise what is wrong. */
export function record(layer: LayerResult, accepted: Accepted[], key: string, problem: string): void {
    layer.total++;
    if (!problem) layer.passed++;
    else if (isAccepted(accepted, key)) layer.accepted.push(key);
    else layer.failed[key] = problem;
}

/** One documented export: its declaration kind and, for a class, its documented methods (statics prefixed `static `). */
export interface DocumentedExport {
    kind: 'class' | 'function' | 'const' | 'let' | 'var' | 'enum';
    methods: string[];
}

/**
 * The documented runtime exports of the obsidian package, read from `dts`. Requires: the file uses the package's own
 * layout (top-level `export [declare] [abstract] class|function|const …` lines, members indented by four spaces). Members
 * declared with a call signature count as methods; properties are left out, as they live on instances.
 */
export function documentedApi(dts: string): Map<string, DocumentedExport> {
    const api = new Map<string, DocumentedExport>();
    let current: DocumentedExport | null = null;
    for (const line of readFileSync(dts, 'utf8').split('\n')) {
        const exp = /^export (?:declare )?(?:abstract )?(class|function|const|let|var|enum) ([A-Za-z_$][\w$]*)/.exec(line);
        if (exp?.[1] && exp[2]) {
            const entry: DocumentedExport = { kind: exp[1] as DocumentedExport['kind'], methods: [] };
            if (!api.has(exp[2])) api.set(exp[2], entry);
            current = exp[1] === 'class' ? (api.get(exp[2]) ?? null) : null;
            continue;
        }
        if (line.startsWith('}')) current = null;
        const member = current ? /^ {4}(static )?(?:abstract )?([A-Za-z_$][\w$]*)\??(?:<[^>]*>)?\(/.exec(line) : null;
        if (member?.[2] && member[2] !== 'constructor') {
            const name = member[1] ? `static ${member[2]}` : member[2];
            if (!current?.methods.includes(name)) current?.methods.push(name);
        }
    }
    return api;
}

/** What a plugin's bundled code uses from the `obsidian` module and from `app`, and what it registers. */
export interface PluginUse {
    exports: string[];
    appPaths: string[];
    declares: { commands: boolean; settingTab: boolean; views: boolean; ribbon: boolean; codeBlocks: boolean };
}

const APP_PATH =
    /\bapp\.(plugins|commands|setting|internalPlugins|vault|workspace|metadataCache|fileManager|viewRegistry|customCss|dom|hotkeyManager|keymap|scope|statusBar|lastEvent|isMobile|appId|secretStorage|metadataTypeManager|foldManager|dragManager|embedRegistry|loadLocalStorage|saveLocalStorage|openWithDefaultApp|showInFolder)\b(?:\.([A-Za-z_$][\w$]*))?/g;

/**
 * Reads `code` (a plugin's main.js) for the names it takes from `require('obsidian')`, the `app.*` paths it reads, and
 * the kinds of things it registers. Static and approximate: a name built at run time is not seen, and through a
 * minified binding only names in `documented` are counted.
 */
export function pluginUse(code: string, documented: ReadonlySet<string>): PluginUse {
    const exports = new Set<string>();
    for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*require\(\s*["']obsidian["']\s*\)/g)) {
        const v = m[1] ?? '';
        // A minified binding (`n`, `Ae`) is reused by other scopes in the same bundle, so only documented names count
        // through it; a named one (`obsidian`, `import_obsidian`) is trusted for every name.
        const trusted = /obsidian/i.test(v);
        const escaped = v.replace(/\$/g, '\\$');
        for (const u of code.matchAll(new RegExp(`(?<![\\w$.])${escaped}\\.([A-Za-z_$][\\w$]*)`, 'g'))) {
            const name = u[1] ?? '';
            if (trusted || documented.has(name)) exports.add(name);
        }
    }
    for (const m of code.matchAll(/\{([^{}]*)\}\s*=\s*require\(\s*["']obsidian["']\s*\)/g)) {
        for (const part of (m[1] ?? '').split(',')) {
            const name = part.split(':')[0]?.trim();
            if (name) exports.add(name);
        }
    }
    exports.delete('default');
    const appPaths = new Set<string>();
    for (const m of code.matchAll(APP_PATH)) appPaths.add(m[2] ? `app.${m[1]}.${m[2]}` : `app.${m[1]}`);
    return {
        exports: [...exports].toSorted(),
        appPaths: [...appPaths].toSorted(),
        declares: {
            commands: /\.addCommand\(/.test(code),
            settingTab: /\.addSettingTab\(/.test(code),
            views: /\.registerView\(/.test(code),
            ribbon: /\.addRibbonIcon\(/.test(code),
            codeBlocks: /\.registerMarkdownCodeBlockProcessor\(/.test(code),
        },
    };
}

// The `obsidian` module as plugins require it, and the table of every module a plugin may require.

import * as cmAutocomplete from '@codemirror/autocomplete';
import * as cmCollab from '@codemirror/collab';
import * as cmCommands from '@codemirror/commands';
import * as cmLanguage from '@codemirror/language';
import * as cmLint from '@codemirror/lint';
import * as cmSearch from '@codemirror/search';
import * as cmState from '@codemirror/state';
import * as cmView from '@codemirror/view';
import * as lezerCommon from '@lezer/common';
import * as lezerHighlight from '@lezer/highlight';
import * as lezerLr from '@lezer/lr';
import DOMPurify from 'dompurify';
import moment from 'moment';

import { FileSystemAdapterStub, CapacitorAdapterStub } from './adapter.ts';
import { App, FileManager, SecretStorage } from './app.ts';
import { Editor, EditorSuggest, editorEditorField, editorInfoField, editorLivePreviewField, editorViewField, livePreviewState } from './editor.ts';
import { Component, Events, es5Callable } from './events.ts';
import { addIcon, displayTooltip, getIcon, getIconIds, removeIcon, setIcon, setTooltip } from './icons.ts';
import type { BlockCache, CachedMetadata, FootnoteCache, HeadingCache, LinkCache, Loc } from './markdown-parse.ts';
import { MetadataCache } from './metadata.ts';
import { Plugin } from './plugin.ts';
import { MarkdownPreviewRenderer, MarkdownRenderChild, MarkdownRenderer, finishRenderMath, renderMath } from './render.ts';
import { fuzzySearch, prepareFuzzySearch, prepareSimpleSearch, renderMatches, renderResults, sortSearchResults } from './search.ts';
import {
    AbstractTextComponent,
    BaseComponent,
    ButtonComponent,
    ColorComponent,
    DropdownComponent,
    ExtraButtonComponent,
    MomentFormatComponent,
    PluginSettingTab,
    ProgressBarComponent,
    SearchComponent,
    SecretComponent,
    Setting,
    SettingGroup,
    SettingTab,
    SliderComponent,
    TextAreaComponent,
    TextComponent,
    ToggleComponent,
    ValueComponent,
} from './settings.ts';
import { AbstractInputSuggest, FuzzySuggestModal, HoverPopover, Keymap, Menu, MenuItem, Modal, Notice, PopoverSuggest, Scope, SuggestModal } from './ui.ts';
import {
    arrayBufferToBase64,
    arrayBufferToHex,
    base64ToArrayBuffer,
    debounce,
    getBlobArrayBuffer,
    getFrontMatterInfo,
    getLinkpath,
    hexToArrayBuffer,
    normalizePath,
    parseFrontMatterAliases,
    parseFrontMatterEntry,
    parseFrontMatterStringArray,
    parseFrontMatterTags,
    parseLinktext,
    parseYaml,
    stringifyYaml,
    stripHeading,
    stripHeadingForLink,
} from './util.ts';
import { TAbstractFile, TFile, TFolder, Vault } from './vault.ts';
import {
    EditableFileView,
    FileView,
    ItemView,
    MarkdownPreviewView,
    MarkdownView,
    TextFileView,
    View,
    Workspace,
    WorkspaceContainer,
    WorkspaceFloating,
    WorkspaceItem,
    WorkspaceLeaf,
    WorkspaceMobileDrawer,
    WorkspaceParent,
    WorkspaceRibbon,
    WorkspaceRoot,
    WorkspaceSidedock,
    WorkspaceSplit,
    WorkspaceTabs,
    WorkspaceWindow,
} from './workspace.ts';

/** The Obsidian version the engine answers as. */
export const apiVersion = '1.15.1';

/** True when the engine's API version is at least `version` (dotted numbers). */
export function requireApiVersion(version: string): boolean {
    const want = version.split('.').map(Number);
    const have = apiVersion.split('.').map(Number);
    for (let i = 0; i < Math.max(want.length, have.length); i++) {
        const a = have[i] ?? 0;
        const b = want[i] ?? 0;
        if (a !== b) return a > b;
    }
    return true;
}

/** The engine runs in a browser: a desktop layout without Node or Electron. */
export const Platform = {
    isDesktop: true,
    isMobile: false,
    isDesktopApp: false,
    isMobileApp: false,
    isIosApp: false,
    isAndroidApp: false,
    isPhone: false,
    isTablet: false,
    isMacOS: typeof navigator !== 'undefined' && /Mac/.test(navigator.platform),
    isWin: typeof navigator !== 'undefined' && /Win/.test(navigator.platform),
    isLinux: typeof navigator !== 'undefined' && /Linux/.test(navigator.platform),
    isSafari: typeof navigator !== 'undefined' && /^((?!chrome|android).)*safari/i.test(navigator.userAgent),
    resourcePathPrefix: 'blob:',
};

/** The interface language Obsidian would use: the stored `language`, else English. */
export function getLanguage(): string {
    return window.localStorage.getItem('language') ?? 'en';
}

// ---------------------------------------------------------------------------------------------------------------------
// Network

export interface RequestUrlParam {
    url: string;
    method?: string;
    contentType?: string;
    body?: string | ArrayBuffer;
    headers?: Record<string, string>;
    throw?: boolean;
}

export interface RequestUrlResponse {
    status: number;
    headers: Record<string, string>;
    arrayBuffer: ArrayBuffer;
    json: unknown;
    text: string;
}

export interface RequestUrlResponsePromise extends Promise<RequestUrlResponse> {
    arrayBuffer: Promise<ArrayBuffer>;
    json: Promise<unknown>;
    text: Promise<string>;
}

/** How requestUrl reaches the network. Obsidian has no CORS limits; a host may route requests through a proxy. */
export type RequestTransport = (url: string, init: RequestInit) => Promise<Response>;

let transport: RequestTransport = (url, init) => fetch(url, init);

/** Sets how requestUrl and request reach the network. */
export function setRequestTransport(next: RequestTransport): void {
    transport = next;
}

async function performRequest(param: RequestUrlParam | string): Promise<RequestUrlResponse> {
    const p = typeof param === 'string' ? { url: param } : param;
    const headers = new Headers(p.headers);
    if (p.contentType) headers.set('content-type', p.contentType);
    const res = await transport(p.url, { method: p.method ?? 'GET', headers, body: p.body ?? null });
    const arrayBuffer = await res.arrayBuffer();
    const text = new TextDecoder().decode(arrayBuffer);
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => (out[k] = v));
    if (res.status >= 400 && p.throw !== false) throw Object.assign(new Error(`Request failed, status ${res.status}`), { status: res.status, headers: out });
    let json: unknown = undefined;
    const response: RequestUrlResponse = {
        status: res.status,
        headers: out,
        arrayBuffer,
        text,
        get json() {
            json ??= JSON.parse(text) as unknown;
            return json;
        },
    };
    return response;
}

/** Fetches a URL as Obsidian's requestUrl does: the promise also has arrayBuffer, json and text promises. */
export function requestUrl(param: RequestUrlParam | string): RequestUrlResponsePromise {
    const promise = performRequest(param);
    return Object.assign(promise, {
        arrayBuffer: promise.then(r => r.arrayBuffer),
        json: promise.then(r => r.json),
        text: promise.then(r => r.text),
    });
}

/** Fetches a URL and returns its body as text. */
export async function request(param: RequestUrlParam | string): Promise<string> {
    return (await performRequest(param)).text;
}

// ---------------------------------------------------------------------------------------------------------------------
// Metadata helpers

export interface SubpathResult {
    start: Loc;
    end: Loc | null;
}

export interface HeadingSubpathResult extends SubpathResult {
    type: 'heading';
    current: HeadingCache;
    next: HeadingCache | null;
}

export interface BlockSubpathResult extends SubpathResult {
    type: 'block';
    block: BlockCache;
    list?: unknown;
}

export interface FootnoteSubpathResult extends SubpathResult {
    type: 'footnote';
    footnote: FootnoteCache;
}

/** Finds the heading path, block (`#^id`) or footnote (`#[^id]`) that `subpath` names in a note's cache, or null. */
export function resolveSubpath(cache: CachedMetadata, subpath: string): HeadingSubpathResult | BlockSubpathResult | FootnoteSubpathResult | null {
    const parts = subpath.split('#').filter(Boolean);
    const first = parts[0];
    if (first === undefined) return null;
    if (first.startsWith('^')) {
        const block = cache.blocks?.[first.slice(1).toLowerCase()];
        return block ? { type: 'block', block, start: block.position.start, end: block.position.end } : null;
    }
    const fn = /^\[\^(.+)\]$/.exec(first);
    if (fn) {
        const footnote = cache.footnotes?.find(f => f.id === fn[1]);
        return footnote ? { type: 'footnote', footnote, start: footnote.position.start, end: footnote.position.end } : null;
    }
    const headings = cache.headings ?? [];
    const norm = (s: string) => stripHeading(s).toLowerCase();
    let from = 0;
    let found = -1;
    let level = 0;
    for (const part of parts) {
        found = -1;
        for (let i = from; i < headings.length; i++) {
            const h = headings[i];
            if (!h) continue;
            if (found === -1 && level > 0 && h.level <= level && i > from) break;
            if (norm(h.heading) === norm(part)) {
                found = i;
                break;
            }
        }
        if (found === -1) return null;
        level = headings[found]?.level ?? 0;
        from = found + 1;
    }
    const current = headings[found];
    if (!current) return null;
    let next: HeadingCache | null = null;
    for (let i = found + 1; i < headings.length; i++) {
        const h = headings[i];
        if (h && h.level <= current.level) {
            next = h;
            break;
        }
    }
    return { type: 'heading', current, next, start: current.position.start, end: next ? next.position.start : null };
}

/** Every tag of a note, front matter tags first, each with a leading '#'; null without a cache. */
export function getAllTags(cache: CachedMetadata | null): string[] | null {
    if (!cache) return null;
    const tags: string[] = [];
    for (const t of parseFrontMatterTags(cache.frontmatter ?? null) ?? []) tags.push(t);
    for (const t of cache.tags ?? []) tags.push(t.tag);
    return tags;
}

export interface Reference {
    link: string;
    original: string;
    displayText?: string;
}

/** Calls `cb` on each reference until it returns true; returns whether one did. */
export function iterateRefs<T extends Reference>(refs: T[], cb: (ref: T) => boolean | void): boolean {
    for (const ref of refs) if (cb(ref) === true) return true;
    return false;
}

/** Calls `cb` on the note's links then embeds until it returns true; returns whether one did. */
export function iterateCacheRefs(cache: CachedMetadata, cb: (ref: LinkCache) => boolean | void): boolean {
    return iterateRefs(cache.links ?? [], cb) || iterateRefs(cache.embeds ?? [], cb);
}

/** Splits a Bases property id such as `note.status` into its type and name. */
export function parsePropertyId(propertyId: string): { type: string; name: string } {
    const dot = propertyId.indexOf('.');
    return dot < 0 ? { type: 'note', name: propertyId } : { type: propertyId.slice(0, dot), name: propertyId.slice(dot + 1) };
}

// ---------------------------------------------------------------------------------------------------------------------
// HTML

/** Parses HTML into a fragment with scripts, handlers and other unsafe markup removed. */
export function sanitizeHTMLToDom(html: string): DocumentFragment {
    return DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true });
}

/** Converts HTML to Markdown: headings, paragraphs, emphasis, code, links, images, lists, quotes and rules. */
export function htmlToMarkdown(html: string | HTMLElement | Document | DocumentFragment): string {
    let root: Node;
    if (typeof html === 'string') root = sanitizeHTMLToDom(html);
    else if (html instanceof Document) root = html.body;
    else root = html;
    return blocksToMarkdown(root)
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function inlineToMarkdown(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').replace(/\s+/g, ' ');
    if (!(node instanceof HTMLElement)) return '';
    const inner = () => Array.from(node.childNodes, inlineToMarkdown).join('');
    switch (node.tagName) {
        case 'STRONG':
        case 'B':
            return `**${inner()}**`;
        case 'EM':
        case 'I':
            return `*${inner()}*`;
        case 'DEL':
        case 'S':
            return `~~${inner()}~~`;
        case 'MARK':
            return `==${inner()}==`;
        case 'CODE':
            return `\`${node.textContent ?? ''}\``;
        case 'BR':
            return '\n';
        case 'A':
            return `[${inner()}](${node.getAttribute('href') ?? ''})`;
        case 'IMG':
            return `![${node.getAttribute('alt') ?? ''}](${node.getAttribute('src') ?? ''})`;
        default:
            return inner();
    }
}

function blocksToMarkdown(node: Node, indent = ''): string {
    let out = '';
    let inline = '';
    const flush = () => {
        if (inline.trim()) out += `${indent}${inline.trim()}\n\n`;
        inline = '';
    };
    for (const child of Array.from(node.childNodes)) {
        if (!(child instanceof HTMLElement)) {
            inline += inlineToMarkdown(child);
            continue;
        }
        const tag = child.tagName;
        const heading = /^H([1-6])$/.exec(tag);
        if (heading) {
            flush();
            out += `${indent}${'#'.repeat(Number(heading[1]))} ${inlineToMarkdown(child).trim()}\n\n`;
        } else if (tag === 'P' || tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE') {
            flush();
            out += blocksToMarkdown(child, indent);
        } else if (tag === 'PRE') {
            flush();
            const lang = /language-(\S+)/.exec(child.querySelector('code')?.className ?? '')?.[1] ?? '';
            out += `${indent}\`\`\`${lang}\n${(child.textContent ?? '').replace(/\n$/, '')}\n\`\`\`\n\n`;
        } else if (tag === 'BLOCKQUOTE') {
            flush();
            const body = blocksToMarkdown(child).trim();
            out += `${body
                .split('\n')
                .map(l => `${indent}> ${l}`.trimEnd())
                .join('\n')}\n\n`;
        } else if (tag === 'UL' || tag === 'OL') {
            flush();
            let n = 1;
            for (const li of Array.from(child.children)) {
                const marker = tag === 'OL' ? `${n++}. ` : '- ';
                const body = blocksToMarkdown(li, '').trim().split('\n');
                out += `${indent}${marker}${body[0] ?? ''}\n`;
                for (const line of body.slice(1)) if (line.trim()) out += `${indent}${' '.repeat(marker.length)}${line}\n`;
            }
            out += '\n';
        } else if (tag === 'HR') {
            flush();
            out += `${indent}---\n\n`;
        } else {
            inline += inlineToMarkdown(child);
        }
    }
    flush();
    return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Loaders Obsidian bundles; the engine has none of these libraries.

function unavailable(name: string): Promise<never> {
    return Promise.reject(new Error(`${name} is not available in this engine.`));
}

export const loadMermaid = (): Promise<unknown> => unavailable('Mermaid');
export const loadPdfJs = (): Promise<unknown> => unavailable('PDF.js');
export const loadPixi = (): Promise<unknown> => unavailable('Pixi');
export const loadPrism = (): Promise<unknown> => unavailable('Prism');
/** MathJax is replaced by KaTeX, which renderMath uses; there is nothing to load. */
export const loadMathJax = (): Promise<void> => Promise.resolve();

// ---------------------------------------------------------------------------------------------------------------------
// Small classes

/** Popover states, as Obsidian numbers them. */
export const PopoverState = { Showing: 0, Shown: 1, Hiding: 2, Hidden: 3 } as const;

export class MenuSeparator {}

/** A file outside the vault; the engine has none, so only instanceof checks see this class. */
export class TExternalFile extends TFile {
    getRealPath(): string {
        return this.path;
    }
}

/** A modal with a button row, for confirmations. */
export class ConfirmationModal extends Modal {
    buttonContainerEl: HTMLElement;

    constructor(app: App) {
        super(app);
        this.buttonContainerEl = this.modalEl.createDiv('modal-button-container');
    }

    /** Adds a button that runs `callback`; returns the modal. */
    addButton(cls: string, text: string, callback: (evt: MouseEvent) => unknown): this {
        this.buttonContainerEl.createEl('button', { cls, text }).addEventListener('click', evt => {
            callback(evt);
        });
        return this;
    }

    addCancelButton(): this {
        return this.addButton('', 'Cancel', () => this.close());
    }
}

/** A button that asks for a second click before it acts. */
export class ConfirmationButton extends ButtonComponent {
    private armed = false;

    override onClick(handler: (evt: MouseEvent) => unknown): this {
        return super.onClick(evt => {
            if (!this.armed) {
                this.armed = true;
                this.buttonEl.addClass('mod-warning');
                return;
            }
            this.armed = false;
            this.buttonEl.removeClass('mod-warning');
            handler(evt);
        });
    }
}

/** A list of pending promises that can be awaited together. */
export class Tasks {
    private readonly promises: Promise<unknown>[] = [];

    add(callback: () => Promise<unknown>): void {
        this.promises.push(callback());
    }

    addPromise(promise: Promise<unknown>): void {
        this.promises.push(promise);
    }

    isEmpty(): boolean {
        return this.promises.length === 0;
    }

    promise(): Promise<unknown[]> {
        return Promise.all(this.promises);
    }
}

/** A settings page in the settings dialog (Obsidian 1.11+). */
export abstract class SettingPage {
    rootEl: HTMLElement;
    titlebarEl: HTMLElement;
    contentEl: HTMLElement;

    constructor() {
        this.rootEl = createDiv('vertical-tab-content');
        this.titlebarEl = this.rootEl.createDiv('setting-page-titlebar');
        this.contentEl = this.rootEl.createDiv('setting-page-content');
    }
}

/** Shows a property value (Bases). */
export class DisplayValueComponent {
    containerEl: HTMLElement;
    valueEl: HTMLElement;

    constructor(containerEl: HTMLElement) {
        this.containerEl = containerEl;
        this.valueEl = containerEl.createDiv('display-value');
    }
}

/** Context for hover popovers while rendering. */
export class RenderContext {
    hoverPopover: HoverPopover | null = null;
}

/** The view used for editing; the engine's MarkdownView edits itself, so this is only for instanceof checks. */
export class MarkdownEditView {}

// Bases values. The engine has no Bases; these exist so plugins that extend or check them load.
export class Value {
    toString(): string {
        return '';
    }

    isTruthy(): boolean {
        return false;
    }
}
export class NotNullValue extends Value {}
export class NullValue extends Value {}
export class PrimitiveValue extends NotNullValue {}
export class StringValue extends PrimitiveValue {}
export class NumberValue extends PrimitiveValue {}
export class BooleanValue extends PrimitiveValue {}
export class DateValue extends NotNullValue {}
export class RelativeDateValue extends DateValue {}
export class DurationValue extends NotNullValue {}
export class FileValue extends NotNullValue {}
export class LinkValue extends StringValue {}
export class UrlValue extends StringValue {}
export class TagValue extends StringValue {}
export class HTMLValue extends StringValue {}
export class IconValue extends StringValue {}
export class ImageValue extends StringValue {}
export class RegExpValue extends NotNullValue {}
export class ListValue extends NotNullValue {}
export class ObjectValue extends NotNullValue {}
export class BasesView extends Component {}
export class BasesEntry {}
export class BasesEntryGroup {}
export class BasesQueryResult {}
export class BasesViewConfig {}
export class QueryController extends Component {}

// ---------------------------------------------------------------------------------------------------------------------
// The module

const classes = {
    AbstractInputSuggest,
    AbstractTextComponent,
    App,
    BaseComponent,
    BasesEntry,
    BasesEntryGroup,
    BasesQueryResult,
    BasesView,
    BasesViewConfig,
    BooleanValue,
    ButtonComponent,
    CapacitorAdapter: CapacitorAdapterStub,
    ColorComponent,
    Component,
    ConfirmationButton,
    ConfirmationModal,
    DateValue,
    DisplayValueComponent,
    DropdownComponent,
    DurationValue,
    EditableFileView,
    Editor,
    EditorSuggest,
    Events,
    ExtraButtonComponent,
    FileManager,
    FileSystemAdapter: FileSystemAdapterStub,
    FileValue,
    FileView,
    FuzzySuggestModal,
    HTMLValue,
    HoverPopover,
    IconValue,
    ImageValue,
    ItemView,
    Keymap,
    LinkValue,
    ListValue,
    MarkdownEditView,
    MarkdownPreviewRenderer,
    MarkdownPreviewView,
    MarkdownRenderChild,
    MarkdownRenderer,
    MarkdownView,
    Menu,
    MenuItem,
    MenuSeparator,
    MetadataCache,
    Modal,
    MomentFormatComponent,
    NotNullValue,
    Notice,
    NullValue,
    NumberValue,
    ObjectValue,
    Plugin,
    PluginSettingTab,
    PopoverSuggest,
    PrimitiveValue,
    ProgressBarComponent,
    QueryController,
    RegExpValue,
    RelativeDateValue,
    RenderContext,
    Scope,
    SearchComponent,
    SecretComponent,
    SecretStorage,
    Setting,
    SettingGroup,
    SettingPage,
    SettingTab,
    SliderComponent,
    StringValue,
    SuggestModal,
    TAbstractFile,
    TExternalFile,
    TFile,
    TFolder,
    TagValue,
    Tasks,
    TextAreaComponent,
    TextComponent,
    TextFileView,
    ToggleComponent,
    UrlValue,
    Value,
    ValueComponent,
    Vault,
    View,
    Workspace,
    WorkspaceContainer,
    WorkspaceFloating,
    WorkspaceItem,
    WorkspaceLeaf,
    WorkspaceMobileDrawer,
    WorkspaceParent,
    WorkspaceRibbon,
    WorkspaceRoot,
    WorkspaceSidedock,
    WorkspaceSplit,
    WorkspaceTabs,
    WorkspaceWindow,
};

const functions = {
    Platform,
    PopoverState,
    addIcon,
    apiVersion,
    arrayBufferToBase64,
    arrayBufferToHex,
    base64ToArrayBuffer,
    debounce,
    displayTooltip,
    editorEditorField,
    editorInfoField,
    editorLivePreviewField,
    editorViewField,
    finishRenderMath,
    fuzzySearch,
    getAllTags,
    getBlobArrayBuffer,
    getFrontMatterInfo,
    getIcon,
    getIconIds,
    getLanguage,
    getLinkpath,
    hexToArrayBuffer,
    htmlToMarkdown,
    iterateCacheRefs,
    iterateRefs,
    livePreviewState,
    loadMathJax,
    loadMermaid,
    loadPdfJs,
    loadPixi,
    loadPrism,
    moment,
    normalizePath,
    parseFrontMatterAliases,
    parseFrontMatterEntry,
    parseFrontMatterStringArray,
    parseFrontMatterTags,
    parseLinktext,
    parsePropertyId,
    parseYaml,
    prepareFuzzySearch,
    prepareSimpleSearch,
    removeIcon,
    renderMatches,
    renderMath,
    renderResults,
    request,
    requestUrl,
    requireApiVersion,
    resolveSubpath,
    sanitizeHTMLToDom,
    setIcon,
    setTooltip,
    sortSearchResults,
    stringifyYaml,
    stripHeading,
    stripHeadingForLink,
};

/**
 * Builds the `obsidian` module object plugins receive. Every class is wrapped so ES5-compiled subclasses
 * (`_super.call(this)`) can call it; `instanceof` and static members still see the class itself.
 */
export function createObsidianModule(): Record<string, unknown> {
    const module: Record<string, unknown> = { ...functions };
    for (const [name, cls] of Object.entries(classes)) module[name] = es5Callable(cls);
    return Object.freeze(module);
}

/** The modules a plugin may require besides `obsidian`, at the versions the obsidian package pins. */
export const sharedModules: Record<string, unknown> = {
    '@codemirror/autocomplete': cmAutocomplete,
    '@codemirror/collab': cmCollab,
    '@codemirror/commands': cmCommands,
    '@codemirror/language': cmLanguage,
    '@codemirror/lint': cmLint,
    '@codemirror/search': cmSearch,
    '@codemirror/state': cmState,
    '@codemirror/view': cmView,
    '@lezer/common': lezerCommon,
    '@lezer/highlight': lezerHighlight,
    '@lezer/lr': lezerLr,
};

/**
 * A CommonJS `require` over the shared modules and `obsidian`. Requires: `obsidian` is the module from createObsidianModule.
 * Throws "Cannot find module" for anything else, as Obsidian on mobile does.
 */
export function createRequire(obsidian: Record<string, unknown>): (id: string) => unknown {
    return id => {
        if (id === 'obsidian') return obsidian;
        const shared = sharedModules[id];
        if (shared !== undefined) return shared;
        throw new Error(`Cannot find module '${id}'`);
    };
}

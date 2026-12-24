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
import moment from 'moment';

import { FileSystemAdapterStub, CapacitorAdapterStub } from './adapter.ts';
import { App, FileManager, SecretStorage } from './app.ts';
import { Editor, EditorSuggest, editorEditorField, editorInfoField, editorLivePreviewField, editorViewField, livePreviewState } from './editor.ts';
import { Component, Events, es5Callable } from './events.ts';
import { addIcon, displayTooltip, getIcon, getIconIds, removeIcon, setIcon, setTooltip } from './icons.ts';
import type { CachedMetadata, LinkCache } from './markdown-parse.ts';
import { loadMathJax, loadMermaid, loadPdfJs, loadPixi, loadPrism } from './libraries.ts';
import { MetadataCache, resolveSubpath } from './metadata.ts';
import { request, requestUrl } from './network.ts';
import { Plugin } from './plugin.ts';
import { MarkdownPreviewRenderer, MarkdownRenderChild, MarkdownRenderer, finishRenderMath, renderMath } from './render.ts';
import { htmlToMarkdown, sanitizeHTMLToDom } from './html.ts';
import { fuzzySearch, prepareFuzzySearch, prepareSimpleSearch, renderMatches, renderResults, sortSearchResults } from './search.ts';
import {
    AbstractTextComponent,
    BaseComponent,
    ButtonComponent,
    ColorComponent,
    ConfirmationButton,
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
import { AbstractInputSuggest, ConfirmationModal, FuzzySuggestModal, HoverPopover, Keymap, Menu, MenuItem, Modal, Notice, PopoverSuggest, Scope, SuggestModal } from './ui.ts';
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
import { nodeBuiltin } from './node-builtins.ts';
import { EditableFileView, FileView, ItemView, MarkdownPreviewView, MarkdownView, TextFileView, View } from './views.ts';
import {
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

import type { Reference } from 'obsidian';
export type { Reference } from 'obsidian';

/** The Obsidian version the engine answers as: the version of the `obsidian` typings it implements (a test keeps them equal). */
export const apiVersion = '1.16.0';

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

/**
 * The engine runs in a browser: the desktop layout, without Node or Electron. Plugins ask `isMobileApp` before they use
 * Node, and Obsidian's mobile app is the one that has none, so it is true here.
 */
export const Platform = {
    isDesktop: true,
    isMobile: false,
    isDesktopApp: false,
    isMobileApp: true,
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

/** Obsidian's mobile app on a tablet: what a plugin is told when it cannot load with `Platform`. */
const TABLET: typeof Platform = { ...Platform, isDesktop: false, isMobile: true, isTablet: true };

/** The interface language Obsidian would use: the stored `language`, else English. */
export function getLanguage(): string {
    return window.localStorage.getItem('language') ?? 'en';
}

// ---------------------------------------------------------------------------------------------------------------------
// Metadata helpers

/** Every tag of a note, front matter tags first, each with a leading '#'; null without a cache. */
export function getAllTags(cache: CachedMetadata | null): string[] | null {
    if (!cache) return null;
    const tags: string[] = [];
    for (const t of parseFrontMatterTags(cache.frontmatter ?? null) ?? []) tags.push(t);
    for (const t of cache.tags ?? []) tags.push(t.tag);
    return tags;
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

    hide(): void {
        this.contentEl.empty();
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

/**
 * Node properties Obsidian's fork of CodeMirror's language package adds: the CSS classes of a token and of a line.
 * Plugins read them off the editor's syntax tree; this engine's tree carries none, so they read undefined.
 */
const obsidianNodeProps = {
    tokenClassNodeProp: new lezerCommon.NodeProp<string>(),
    lineClassNodeProp: new lezerCommon.NodeProp<string>(),
};

/** The `obsidian` module for a plugin that is to run as on a tablet. */
export function onTablet(obsidian: Record<string, unknown>): Record<string, unknown> {
    return Object.freeze({ ...obsidian, Platform: TABLET });
}

/** The modules a plugin may require besides `obsidian`, at the versions the obsidian package pins. */
export const sharedModules: Record<string, unknown> = {
    '@codemirror/autocomplete': cmAutocomplete,
    '@codemirror/collab': cmCollab,
    '@codemirror/commands': cmCommands,
    '@codemirror/language': { ...cmLanguage, ...obsidianNodeProps },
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
 * Node built-ins come from nodeBuiltin (a working `path`, empty modules for most others). Throws "Cannot find module" for
 * anything else.
 */
export function createRequire(obsidian: Record<string, unknown>): (id: string) => unknown {
    return id => {
        if (id === 'obsidian') return obsidian;
        const shared = sharedModules[id];
        if (shared !== undefined) return shared;
        const builtin = nodeBuiltin(id);
        if (builtin !== undefined) return builtin;
        throw new Error(`Cannot find module '${id}'`);
    };
}

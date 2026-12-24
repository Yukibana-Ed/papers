// The quick switcher (`Mod+O`): finds a note by name or alias, or makes one. Its class is on the Quick switcher core
// plugin (`app.internalPlugins.plugins.switcher.instance.QuickSwitcherModal`), where plugins take it to extend or patch.

import type { App } from './app.ts';
import { prepareFuzzySearch, renderResults, type SearchResult } from './search.ts';
import { Keymap, SuggestModal } from './ui.ts';
import { parseFrontMatterAliases } from './util.ts';
import type { TFile } from './vault.ts';

/** The Quick switcher core plugin's options, with the names plugins read them by. */
export interface SwitcherOptions {
    /** Leaves out notes that are only linked to. */
    showExistingOnly?: boolean;
    /** Lists files the app can open besides notes. */
    showAttachments?: boolean;
    /** Lists every file. */
    showAllFileTypes?: boolean;
}

export const SWITCHER_DEFAULTS: Required<SwitcherOptions> = { showExistingOnly: false, showAttachments: true, showAllFileTypes: false };

/** One entry: a file by its path (`match` is null when nothing was searched for), a file by an alias, or a note that is linked to but does not exist. */
export type SwitcherSuggestion =
    | { type: 'file'; file: TFile; match: SearchResult | null }
    | { type: 'alias'; file: TFile; alias: string; match: SearchResult }
    | { type: 'unresolved'; linktext: string; match: SearchResult };

export class QuickSwitcherModal extends SuggestModal<SwitcherSuggestion> {
    private readonly options: Required<SwitcherOptions>;

    constructor(app: App, options: SwitcherOptions = {}) {
        super(app);
        this.options = { ...SWITCHER_DEFAULTS, ...options };
        this.emptyStateText = 'No notes found. Enter to create.';
        this.setPlaceholder('Find or create a note…');
        this.scope.register(['Shift'], 'Enter', evt => {
            this.create(evt);
            return false;
        });
    }

    get isOpen(): boolean {
        return this.containerEl.isConnected;
    }

    private lists(file: TFile): boolean {
        if (file.extension === 'md' || this.options.showAllFileTypes) return true;
        return this.options.showAttachments && this.app.viewRegistry.isExtensionRegistered(file.extension);
    }

    /** With no query the recent files, else every file, alias and (unless showExistingOnly) unresolved link that matches, best first. */
    getSuggestions(query: string): SwitcherSuggestion[] {
        const wanted = query.trim();
        const files = this.app.vault.getFiles().filter(f => this.lists(f));
        if (!wanted) {
            const recent = this.app.workspace.getLastOpenFiles();
            const place = (f: TFile) => (recent.includes(f.path) ? recent.indexOf(f.path) : recent.length);
            return files.toSorted((a, b) => place(a) - place(b) || b.stat.mtime - a.stat.mtime).map(file => ({ type: 'file', file, match: null }));
        }
        const search = prepareFuzzySearch(wanted);
        const out: (SwitcherSuggestion & { match: SearchResult })[] = [];
        for (const file of files) {
            const match = search(pathText(file));
            if (match) out.push({ type: 'file', file, match });
            for (const alias of parseFrontMatterAliases(this.app.metadataCache.getFileCache(file)?.frontmatter ?? null) ?? []) {
                const found = search(alias);
                if (found) out.push({ type: 'alias', file, alias, match: found });
            }
        }
        if (!this.options.showExistingOnly) {
            for (const linktext of new Set(Object.values(this.app.metadataCache.unresolvedLinks).flatMap(links => Object.keys(links)))) {
                const match = search(linktext);
                if (match) out.push({ type: 'unresolved', linktext, match });
            }
        }
        return out.toSorted((a, b) => b.match.score - a.match.score);
    }

    renderSuggestion(value: SwitcherSuggestion | null, el: HTMLElement): void {
        if (!value) return;
        el.addClass('mod-complex');
        const content = el.createDiv('suggestion-content');
        const text = value.type === 'file' ? pathText(value.file) : value.type === 'alias' ? value.alias : value.linktext;
        renderResults(content.createDiv('suggestion-title'), text, value.match);
        if (value.type === 'alias') content.createDiv({ cls: 'suggestion-note', text: pathText(value.file) });
        if (value.type === 'unresolved') el.createDiv({ cls: 'suggestion-aux', text: 'Create' });
    }

    onChooseSuggestion(value: SwitcherSuggestion | null, evt: MouseEvent | KeyboardEvent): void {
        if (value?.type === 'file' || value?.type === 'alias') void this.app.workspace.getLeaf(Keymap.isModEvent(evt)).openFile(value.file);
        else void this.app.workspace.openLinkText(value ? value.linktext : this.inputEl.value.trim(), '', Keymap.isModEvent(evt)).catch((e: unknown) => console.error(e));
    }

    override selectActiveSuggestion(evt: MouseEvent | KeyboardEvent): void {
        if (this.chooser.values.length === 0) this.create(evt);
        else super.selectActiveSuggestion(evt);
    }

    /** Opens the note named exactly what is typed, making it when there is none; does nothing with an empty field. */
    private create(evt: MouseEvent | KeyboardEvent): void {
        if (!this.inputEl.value.trim()) return;
        this.close();
        this.onChooseSuggestion(null, evt);
    }
}

/** A file's path as links write it: without `.md`. */
function pathText(file: TFile): string {
    return file.extension === 'md' ? file.path.slice(0, -3) : file.path;
}

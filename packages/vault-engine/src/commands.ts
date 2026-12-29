// The app's own commands, under the ids plugins run them by (`app.commands.executeCommandById('editor:toggle-bold')`),
// with their default hotkeys; and the command palette they open.

import { openSearchPanel } from '@codemirror/search';
import { addCursorAbove, addCursorBelow, deleteLine, moveLineDown, moveLineUp } from '@codemirror/commands';
import { foldAll, toggleFold, unfoldAll } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import type { App, Command } from './app.ts';
import * as format from './formatting.ts';
import { isMac, printHotkey, type Hotkey, type Modifier } from './hotkeys.ts';
import { indentLines, unindentLines } from './indenting.ts';
import { renderResults } from './search.ts';
import { QuickSwitcherModal } from './switcher.ts';
import { TABLE_ACTIONS, type TableAction } from './table-editor.ts';
import { FuzzySuggestModal, type FuzzyMatch } from './ui.ts';
import { isInProperties } from './metadata-editor.ts';
import { MarkdownView, TextFileView } from './views.ts';
import { WorkspaceLeaf, WorkspaceTabs } from './workspace.ts';

/** Every command that can run now, with its hotkeys beside its name. */
export class CommandPalette extends FuzzySuggestModal<Command> {
    constructor(app: App) {
        super(app);
        this.setPlaceholder('Select a command…');
    }

    getItems(): Command[] {
        return this.app.commands
            .listCommands()
            .filter(c => this.app.commands.isAvailable(c))
            .toSorted((a, b) => a.name.localeCompare(b.name));
    }

    getItemText(item: Command): string {
        return item.name;
    }

    override renderSuggestion(item: FuzzyMatch<Command>, el: HTMLElement): void {
        el.addClass('mod-complex');
        renderResults(el.createDiv('suggestion-content').createDiv('suggestion-title'), item.item.name, item.match);
        const keys = this.app.hotkeyManager.getHotkeysForCommand(item.item.id);
        if (!keys.length) return;
        const aux = el.createDiv('suggestion-aux');
        for (const k of keys) aux.createEl('kbd', { cls: 'suggestion-hotkey', text: printHotkey(k) });
    }

    onChooseItem(item: Command): void {
        this.app.commands.executeCommand(item);
    }
}

const key = (k: string, ...modifiers: Modifier[]): Hotkey[] => [{ modifiers, key: k }];

/** The active Markdown view, when it is in editing mode. */
function editedNote(app: App): MarkdownView | null {
    const view = app.workspace.getActiveViewOfType(MarkdownView);
    return view?.getMode() === 'source' ? view : null;
}

/** What an editor command is for: text anywhere, in a table cell too; the lines of a note, which a cell has none of; or the note as a whole. */
type Scope = 'text' | 'lines' | 'note';

/** Makes editor commands: shown and run only while a Markdown note is open for editing, on what `scope` says. */
function editorCommands(app: App, scope: Scope): (id: string, name: string, run: (cm: EditorView) => unknown, hotkeys?: Hotkey[]) => Command {
    const activeEditor = (): EditorView | null => {
        const note = editedNote(app);
        const cell = note?.editMode.tableCell;
        if (!note || scope === 'note') return note?.editor.cm ?? null;
        if (isInProperties()) return null;
        if (!cell) return note.editor.cm;
        return scope === 'text' ? cell.cm : null;
    };
    return (id, name, run, hotkeys) => ({
        id,
        name,
        ...(hotkeys ? { hotkeys } : {}),
        checkCallback: checking => {
            const cm = activeEditor();
            if (!cm) return false;
            if (!checking) run(cm);
            return true;
        },
    });
}

/** A command on the table being edited. */
function tableCommand(app: App, action: TableAction): Command {
    const { id, name } = action;
    return {
        id,
        name,
        checkCallback: checking => {
            const open = editedNote(app)?.editMode.tableCell;
            if (!open || !action.can(open.table.table, open.cell.row, open.cell.col)) return false;
            if (!checking) action.run(open.table, open.cell.row, open.cell.col);
            return true;
        },
    };
}

/** Selects the tab `step` places after the active one in its group, wrapping around. */
function cycleTab(app: App, step: number): boolean {
    const leaf = app.workspace.activeLeaf;
    const tabs = leaf?.parent;
    if (!leaf || !(tabs instanceof WorkspaceTabs) || tabs.children.length < 2) return false;
    const next = tabs.children[(tabs.children.indexOf(leaf) + step + tabs.children.length) % tabs.children.length];
    if (next instanceof WorkspaceLeaf && next !== leaf) app.workspace.setActiveLeaf(next, { focus: true });
    return true;
}

/** A check callback that runs `run` on the active leaf, and is available while there is one. */
function onActiveLeaf(app: App, run: (leaf: WorkspaceLeaf) => unknown): (checking: boolean) => boolean {
    return checking => {
        const leaf = app.workspace.activeLeaf;
        if (!leaf) return false;
        if (!checking) void Promise.resolve(run(leaf)).catch((e: unknown) => console.error(e));
        return true;
    };
}

/** A check callback that selects the tab `pick` chooses from the active group's tab count. */
function goToTab(app: App, pick: (count: number) => number): (checking: boolean) => boolean {
    return checking => {
        const tabs = app.workspace.activeLeaf?.parent;
        const target = tabs instanceof WorkspaceTabs ? tabs.children[pick(tabs.children.length)] : undefined;
        if (!(target instanceof WorkspaceLeaf)) return false;
        if (!checking) app.workspace.setActiveLeaf(target, { focus: true });
        return true;
    };
}

/** A check callback that moves the active tab back (-1) or forward (1) in its history, available when it can. */
function navigate(app: App, step: -1 | 1): (checking: boolean) => boolean {
    return checking => {
        const leaf = app.workspace.activeLeaf;
        if (!leaf?.history[step < 0 ? 'backHistory' : 'forwardHistory'].length) return false;
        if (!checking) void leaf.navigate(step).catch((e: unknown) => console.error(e));
        return true;
    };
}

/** Saves every open note now, instead of when its save delay runs out. */
async function saveAll(app: App): Promise<void> {
    const saves: Promise<void>[] = [];
    app.workspace.iterateAllLeaves(leaf => {
        if (leaf.view instanceof TextFileView) saves.push(leaf.view.save());
    });
    await Promise.all(saves);
}

/** Adds the app's own commands to `app.commands`. */
export function registerCoreCommands(app: App): void {
    const ws = app.workspace;
    const text = editorCommands(app, 'text');
    const lines = editorCommands(app, 'lines');
    const note = editorCommands(app, 'note');
    const commands: Command[] = [
        { id: 'command-palette:open', name: 'Command palette: Open command palette', hotkeys: key('P', 'Mod'), callback: () => new CommandPalette(app).open() },
        { id: 'switcher:open', name: 'Quick switcher: Open quick switcher', hotkeys: key('O', 'Mod'), callback: () => new QuickSwitcherModal(app).open() },
        { id: 'app:open-settings', name: 'Open settings', hotkeys: key(',', 'Mod'), callback: () => app.setting.open() },
        {
            id: 'file-explorer:new-file',
            name: 'Create new note',
            hotkeys: key('N', 'Mod'),
            callback: async () => {
                const file = await app.fileManager.createNewMarkdownFile(null);
                const leaf = ws.getLeaf(false);
                await leaf.openFile(file, { state: { mode: 'source' } });
                ws.setActiveLeaf(leaf, { focus: true });
            },
        },
        {
            id: 'workspace:new-tab',
            name: 'New tab',
            hotkeys: key('T', 'Mod'),
            callback: () => ws.setActiveLeaf(ws.getLeaf('tab'), { focus: true }),
        },
        {
            id: 'workspace:close',
            name: 'Close current tab',
            // Alt+E because browsers keep Ctrl+W; not on macOS, where Option+E types an accent.
            hotkeys: isMac ? key('W', 'Mod') : [...key('W', 'Mod'), ...key('E', 'Alt')],
            checkCallback: onActiveLeaf(app, leaf => leaf.detach()),
        },
        { id: 'workspace:close-others', name: 'Close all other tabs', checkCallback: onActiveLeaf(app, leaf => ws.closeOthers(leaf)) },
        {
            id: 'workspace:undo-close-pane',
            name: 'Undo close tab',
            hotkeys: key('T', 'Mod', 'Shift'),
            checkCallback: checking => {
                if (!ws.closedLeaves.length) return false;
                if (!checking) void ws.reopenClosedLeaf().catch((e: unknown) => console.error(e));
                return true;
            },
        },
        { id: 'workspace:split-vertical', name: 'Split right', checkCallback: onActiveLeaf(app, leaf => ws.splitLeaf(leaf, 'vertical')) },
        { id: 'workspace:split-horizontal', name: 'Split down', checkCallback: onActiveLeaf(app, leaf => ws.splitLeaf(leaf, 'horizontal')) },
        { id: 'workspace:toggle-pin', name: 'Toggle pin', checkCallback: onActiveLeaf(app, leaf => leaf.togglePinned()) },
        ...Array.from({ length: 8 }, (_, i): Command => ({
            id: `workspace:goto-tab-${i + 1}`,
            name: `Go to tab #${i + 1}`,
            hotkeys: key(String(i + 1), 'Mod'),
            checkCallback: goToTab(app, () => i),
        })),
        { id: 'workspace:goto-last-tab', name: 'Go to last tab', hotkeys: key('9', 'Mod'), checkCallback: goToTab(app, count => count - 1) },
        { id: 'app:go-back', name: 'Navigate back', hotkeys: key('ArrowLeft', 'Mod', 'Alt'), checkCallback: navigate(app, -1) },
        { id: 'app:go-forward', name: 'Navigate forward', hotkeys: key('ArrowRight', 'Mod', 'Alt'), checkCallback: navigate(app, 1) },
        { id: 'workspace:next-tab', name: 'Go to next tab', hotkeys: key('Tab', 'Ctrl'), checkCallback: checking => (checking ? cycleTab(app, 0) : cycleTab(app, 1)) },
        {
            id: 'workspace:previous-tab',
            name: 'Go to previous tab',
            hotkeys: key('Tab', 'Ctrl', 'Shift'),
            checkCallback: checking => (checking ? cycleTab(app, 0) : cycleTab(app, -1)),
        },
        {
            id: 'markdown:add-metadata-property',
            name: 'Add file property',
            hotkeys: key(';', 'Mod'),
            checkCallback: checking => {
                const view = ws.getActiveViewOfType(MarkdownView);
                if (!view?.canAddProperty) return false;
                if (!checking) view.addProperty();
                return true;
            },
        },
        {
            id: 'markdown:toggle-preview',
            name: 'Toggle reading view',
            hotkeys: key('E', 'Mod'),
            checkCallback: checking => {
                const view = ws.getActiveViewOfType(MarkdownView);
                if (!view) return false;
                if (!checking) void view.setMode(view.getMode() === 'source' ? 'preview' : 'source');
                return true;
            },
        },
        {
            id: 'editor:toggle-source',
            name: 'Toggle Live Preview/Source mode',
            checkCallback: checking => {
                const view = ws.getActiveViewOfType(MarkdownView);
                if (view?.getMode() !== 'source') return false;
                if (!checking) view.setLive(!view.isLivePreview());
                return true;
            },
        },
        {
            id: 'editor:save-file',
            name: 'Save current file',
            hotkeys: key('S', 'Mod'),
            checkCallback: checking => {
                const view = ws.getActiveViewOfType(TextFileView);
                if (!view) return false;
                if (!checking) void view.save();
                return true;
            },
        },
        {
            id: 'editor:focus',
            name: 'Focus on editor',
            checkCallback: checking => {
                const cm = editedNote(app)?.editor.cm;
                if (!cm) return false;
                if (!checking) cm.focus();
                return true;
            },
        },
        { id: 'app:toggle-left-sidebar', name: 'Toggle left sidebar', callback: () => ws.leftSplit.toggle() },
        { id: 'app:toggle-right-sidebar', name: 'Toggle right sidebar', callback: () => ws.rightSplit.toggle() },
        {
            id: 'app:reload',
            name: 'Reload app',
            callback: async () => {
                await saveAll(app);
                location.reload();
            },
        },
        text('editor:toggle-bold', 'Toggle bold', cm => format.toggleMark(cm, '**'), key('B', 'Mod')),
        text('editor:toggle-italics', 'Toggle italic', cm => format.toggleMark(cm, '*'), key('I', 'Mod')),
        text('editor:toggle-strikethrough', 'Toggle strikethrough', cm => format.toggleMark(cm, '~~')),
        text('editor:toggle-highlight', 'Toggle highlight', cm => format.toggleMark(cm, '==')),
        text('editor:toggle-code', 'Toggle code', cm => format.toggleMark(cm, '`')),
        text('editor:toggle-inline-math', 'Toggle inline math', cm => format.toggleMark(cm, '$')),
        text('editor:toggle-comments', 'Toggle comment', cm => format.toggleMark(cm, '%%'), key('/', 'Mod')),
        text('editor:clear-formatting', 'Clear formatting', format.clearFormatting),
        ...[1, 2, 3, 4, 5, 6].map(n => lines(`editor:set-heading-${n}`, `Set as heading ${n}`, cm => format.setHeading(cm, n))),
        lines('editor:set-heading-0', 'Remove heading', cm => format.setHeading(cm, 0)),
        lines('editor:toggle-bullet-list', 'Toggle bullet list', format.toggleBulletList),
        lines('editor:toggle-numbered-list', 'Toggle numbered list', format.toggleNumberList),
        lines('editor:toggle-checklist-status', 'Toggle checkbox status', format.toggleChecklist, key('L', 'Mod')),
        lines('editor:cycle-list-checklist', 'Cycle bullet/checkbox', format.cycleChecklist),
        lines('editor:indent-list', 'Indent list item', indentLines),
        lines('editor:unindent-list', 'Unindent list item', unindentLines),
        lines('editor:toggle-blockquote', 'Toggle blockquote', format.toggleBlockquote),
        text('editor:insert-link', 'Insert Markdown link', format.insertLink, key('K', 'Mod')),
        text('editor:insert-wikilink', 'Add internal link', format.insertWikilink),
        text('editor:insert-embed', 'Add embed', format.insertEmbed),
        text('editor:insert-tag', 'Add tag', format.insertTag),
        lines('editor:insert-footnote', 'Insert footnote', format.insertFootnote),
        lines('editor:insert-callout', 'Insert callout', format.insertCallout),
        lines('editor:insert-codeblock', 'Insert code block', format.insertCodeBlock),
        lines('editor:insert-mathblock', 'Insert math block', format.insertMathBlock),
        lines('editor:insert-table', 'Insert table', format.insertTable),
        lines('editor:insert-horizontal-rule', 'Insert horizontal rule', format.insertRule),
        lines('editor:swap-line-up', 'Move line up', moveLineUp),
        lines('editor:swap-line-down', 'Move line down', moveLineDown),
        lines('editor:delete-paragraph', 'Delete paragraph', deleteLine),
        lines('editor:add-cursor-above', 'Add cursor above', addCursorAbove),
        lines('editor:add-cursor-below', 'Add cursor below', addCursorBelow),
        lines('editor:toggle-fold', 'Toggle fold on the current line', toggleFold),
        note('editor:fold-all', 'Fold all headings and lists', foldAll),
        note('editor:unfold-all', 'Unfold all headings and lists', unfoldAll),
        note('editor:open-search', 'Search current file', cm => void openSearchPanel(cm), key('F', 'Mod')),
        note('editor:open-search-replace', 'Search and replace in current file', cm => void openSearchPanel(cm), isMac ? key('F', 'Mod', 'Alt') : key('H', 'Mod')),
        ...TABLE_ACTIONS.map(action => tableCommand(app, action)),
    ];
    for (const command of commands) app.commands.addCommand(command);
}

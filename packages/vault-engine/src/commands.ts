// The app's own commands, under the ids plugins run them by (`app.commands.executeCommandById('editor:toggle-bold')`),
// with their default hotkeys; and the command palette and quick switcher they open.

import { openSearchPanel } from '@codemirror/search';
import { EditorSelection, type SelectionRange } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { App, Command } from './app.ts';
import { isMac, printHotkey, type Hotkey, type Modifier } from './hotkeys.ts';
import { renderResults } from './search.ts';
import { FuzzySuggestModal, Keymap, type FuzzyMatch } from './ui.ts';
import type { TFile } from './vault.ts';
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

/** The vault's files by path; the chosen one opens (in a new tab with Mod). */
export class QuickSwitcher extends FuzzySuggestModal<TFile> {
    constructor(app: App) {
        super(app);
        this.setPlaceholder('Find a file…');
    }

    getItems(): TFile[] {
        return this.app.vault.getFiles().toSorted((a, b) => b.stat.mtime - a.stat.mtime);
    }

    getItemText(item: TFile): string {
        return item.extension === 'md' ? item.path.slice(0, -3) : item.path;
    }

    onChooseItem(item: TFile, evt: MouseEvent | KeyboardEvent): void {
        void this.app.workspace.getLeaf(Keymap.isModEvent(evt)).openFile(item);
    }
}

/** Wraps each selection in `mark` (the word at an empty cursor), or unwraps it when it is already wrapped. */
function toggleMark(cm: EditorView, mark: string): void {
    const n = mark.length;
    cm.dispatch(
        cm.state.changeByRange(range => {
            const r: SelectionRange = range.empty ? (cm.state.wordAt(range.head) ?? range) : range;
            const doc = cm.state.doc;
            const inner = doc.sliceString(r.from, r.to);
            if (inner.length >= 2 * n && inner.startsWith(mark) && inner.endsWith(mark)) {
                return {
                    changes: [
                        { from: r.from, to: r.from + n },
                        { from: r.to - n, to: r.to },
                    ],
                    range: EditorSelection.range(r.from, r.to - 2 * n),
                };
            }
            if (doc.sliceString(r.from - n, r.from) === mark && doc.sliceString(r.to, r.to + n) === mark) {
                return {
                    changes: [
                        { from: r.from - n, to: r.from },
                        { from: r.to, to: r.to + n },
                    ],
                    range: EditorSelection.range(r.from - n, r.to - n),
                };
            }
            return {
                changes: [
                    { from: r.from, insert: mark },
                    { from: r.to, insert: mark },
                ],
                range: r.empty ? EditorSelection.cursor(r.from + n) : EditorSelection.range(r.from + n, r.to + n),
            };
        }),
    );
}

/** Turns each selection into a Markdown link `[text]()` with the cursor where the missing part goes. */
function insertLink(cm: EditorView): void {
    cm.dispatch(
        cm.state.changeByRange(r => {
            const text = cm.state.doc.sliceString(r.from, r.to);
            const insert = `[${text}]()`;
            return { changes: { from: r.from, to: r.to, insert }, range: EditorSelection.cursor(r.from + (text ? insert.length - 1 : 1)) };
        }),
    );
}

const TASK = /^(\s*(?:[-*+]|\d+[.)])\s+)\[(.)\]\s/;
const ITEM = /^(\s*(?:[-*+]|\d+[.)])\s+)/;

/** Cycles the selected lines: text → open task → done task → open task (a list item gains a checkbox). */
function toggleChecklist(cm: EditorView): void {
    const doc = cm.state.doc;
    const lines = new Set<number>();
    for (const r of cm.state.selection.ranges) for (let l = doc.lineAt(r.from).number; l <= doc.lineAt(r.to).number; l++) lines.add(l);
    const changes = [...lines].map(n => {
        const line = doc.line(n);
        const task = TASK.exec(line.text);
        if (task?.[1] !== undefined) {
            const at = line.from + task[1].length + 1;
            return { from: at, to: at + 1, insert: task[2] === ' ' ? 'x' : ' ' };
        }
        const item = ITEM.exec(line.text);
        if (item?.[1] !== undefined) return { from: line.from + item[1].length, insert: '[ ] ' };
        const indent = /^\s*/.exec(line.text)?.[0].length ?? 0;
        return { from: line.from + indent, insert: '- [ ] ' };
    });
    cm.dispatch({ changes });
}

const key = (k: string, ...modifiers: Modifier[]): Hotkey[] => [{ modifiers, key: k }];

/** The CodeMirror view of the active Markdown editor, or null when none is in editing mode. */
function activeEditor(app: App): EditorView | null {
    const view = app.workspace.getActiveViewOfType(MarkdownView);
    return view && view.getMode() === 'source' ? view.editor.cm : null;
}

/** An editor command: shown and run only while a Markdown note is open for editing. */
function editorCommand(app: App, id: string, name: string, run: (cm: EditorView) => void, hotkeys?: Hotkey[]): Command {
    return {
        id,
        name,
        ...(hotkeys ? { hotkeys } : {}),
        checkCallback: checking => {
            const cm = activeEditor(app);
            if (!cm) return false;
            if (!checking) run(cm);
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
    const commands: Command[] = [
        { id: 'command-palette:open', name: 'Command palette: Open command palette', hotkeys: key('P', 'Mod'), callback: () => new CommandPalette(app).open() },
        { id: 'switcher:open', name: 'Quick switcher: Open quick switcher', hotkeys: key('O', 'Mod'), callback: () => new QuickSwitcher(app).open() },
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
                const cm = activeEditor(app);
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
        editorCommand(app, 'editor:toggle-bold', 'Toggle bold', cm => toggleMark(cm, '**'), key('B', 'Mod')),
        editorCommand(app, 'editor:toggle-italics', 'Toggle italic', cm => toggleMark(cm, '*'), key('I', 'Mod')),
        editorCommand(app, 'editor:toggle-strikethrough', 'Toggle strikethrough', cm => toggleMark(cm, '~~')),
        editorCommand(app, 'editor:toggle-highlight', 'Toggle highlight', cm => toggleMark(cm, '==')),
        editorCommand(app, 'editor:toggle-code', 'Toggle code', cm => toggleMark(cm, '`')),
        editorCommand(app, 'editor:toggle-comments', 'Toggle comment', cm => toggleMark(cm, '%%'), key('/', 'Mod')),
        editorCommand(app, 'editor:insert-link', 'Insert Markdown link', insertLink, key('K', 'Mod')),
        editorCommand(app, 'editor:toggle-checklist-status', 'Toggle checkbox status', toggleChecklist, key('L', 'Mod')),
        editorCommand(app, 'editor:open-search', 'Search current file', cm => void openSearchPanel(cm), key('F', 'Mod')),
        editorCommand(app, 'editor:open-search-replace', 'Search and replace in current file', cm => void openSearchPanel(cm), isMac ? key('F', 'Mod', 'Alt') : key('H', 'Mod')),
    ];
    for (const command of commands) app.commands.addCommand(command);
}

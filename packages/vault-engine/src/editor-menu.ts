// The editor's context menu: the clipboard, formatting, what can be inserted, the table under the cursor, and what plugins
// add on `editor-menu`. Its items run the app's own commands, so they do what the palette and the hotkeys do.

import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { App } from './app.ts';
import type { Editor } from './editor.ts';
import type { MarkdownFileInfo } from './editor-state.ts';
import { addTableItems, type TableCell } from './table-editor.ts';
import { Menu, Notice } from './ui.ts';

type Item = [title: string, icon: string, command: string];

const FORMAT: Item[] = [
    ['Bold', 'lucide-bold', 'editor:toggle-bold'],
    ['Italic', 'lucide-italic', 'editor:toggle-italics'],
    ['Strikethrough', 'lucide-strikethrough', 'editor:toggle-strikethrough'],
    ['Highlight', 'lucide-highlighter', 'editor:toggle-highlight'],
    ['Code', 'lucide-code', 'editor:toggle-code'],
    ['Math', 'lucide-sigma', 'editor:toggle-inline-math'],
    ['Comment', 'lucide-percent', 'editor:toggle-comments'],
    ['Clear formatting', 'lucide-eraser', 'editor:clear-formatting'],
];

const PARAGRAPH: Item[] = [
    ['Bullet list', 'lucide-list', 'editor:toggle-bullet-list'],
    ['Numbered list', 'lucide-list-ordered', 'editor:toggle-numbered-list'],
    ['Task list', 'lucide-list-checks', 'editor:toggle-checklist-status'],
    ...[1, 2, 3, 4, 5, 6].map((n): Item => [`Heading ${n}`, `lucide-heading-${n}`, `editor:set-heading-${n}`]),
    ['Body', 'lucide-pilcrow', 'editor:set-heading-0'],
    ['Quote', 'lucide-quote', 'editor:toggle-blockquote'],
];

const INSERT: Item[] = [
    ['Table', 'lucide-table', 'editor:insert-table'],
    ['Callout', 'lucide-quote', 'editor:insert-callout'],
    ['Code block', 'lucide-code-2', 'editor:insert-codeblock'],
    ['Math block', 'lucide-sigma', 'editor:insert-mathblock'],
    ['Horizontal rule', 'lucide-minus', 'editor:insert-horizontal-rule'],
    ['Footnote', 'lucide-superscript', 'editor:insert-footnote'],
];

/** Puts what the clipboard holds in place of the selection, as text. */
async function paste(cm: EditorView): Promise<void> {
    try {
        cm.dispatch(cm.state.replaceSelection(await navigator.clipboard.readText()), { userEvent: 'input.paste', scrollIntoView: true });
    } catch {
        // oxlint-disable-next-line no-new -- A notice shows by being made.
        new Notice('The browser did not allow reading the clipboard.');
    }
}

/** Shows the menu of an editor where `evt` was. `cell` is the table cell the editor is for, if it is for one. */
function showEditorMenu(app: App, evt: MouseEvent, editor: Editor, info: MarkdownFileInfo, cell: TableCell | null): void {
    const { cm } = editor;
    const menu = new Menu();
    const add = (to: Menu, section: string, items: Item[]) => {
        for (const [title, icon, id] of items) {
            const command = app.commands.commands[id];
            if (command && app.commands.isAvailable(command))
                to.addItem(item =>
                    item
                        .setSection(section)
                        .setTitle(title)
                        .setIcon(icon)
                        .onClick(() => void app.commands.executeCommandById(id)),
                );
        }
    };
    const group = (title: string, icon: string, items: Item[]) => menu.addItem(item => add(item.setSection('selection').setTitle(title).setIcon(icon).setSubmenu(), '', items));
    if (cell) addTableItems(menu, cell);
    add(menu, 'selection-link', [
        ['Add link', 'lucide-link', 'editor:insert-wikilink'],
        ['Add external link', 'lucide-link-2', 'editor:insert-link'],
    ]);
    group('Format', 'lucide-type', FORMAT);
    if (!cell) {
        group('Paragraph', 'lucide-pilcrow', PARAGRAPH);
        group('Insert', 'lucide-plus', INSERT);
    }
    const nothing = cm.state.selection.main.empty;
    const clipboard = (title: string, icon: string, run: () => unknown, disabled = false) =>
        menu.addItem(item => item.setSection('clipboard').setTitle(title).setIcon(icon).setDisabled(disabled).onClick(run));
    clipboard('Cut', 'lucide-scissors', () => document.execCommand('cut'), nothing);
    clipboard('Copy', 'lucide-copy', () => document.execCommand('copy'), nothing);
    clipboard('Paste', 'lucide-clipboard-paste', () => paste(cm));
    app.workspace.trigger('editor-menu', menu, editor, info);
    menu.showAtMouseEvent(evt);
}

/** Shows the editor's menu on a right click. `at` says which editor that is, and the cell it is for. */
export function editorMenu(app: App, at: () => { editor: Editor; info: MarkdownFileInfo; cell: TableCell | null }): Extension {
    return EditorView.domEventHandlers({
        contextmenu(evt, cm) {
            // Shift+right click is the browser's own menu, with its spelling suggestions.
            if (evt.shiftKey) return false;
            const pos = cm.posAtCoords({ x: evt.clientX, y: evt.clientY });
            const { main } = cm.state.selection;
            if (pos !== null && (pos < main.from || pos > main.to)) cm.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer' });
            cm.focus();
            evt.preventDefault();
            const { editor, info, cell } = at();
            showEditorMenu(app, evt, editor, info, cell);
            return true;
        },
    });
}

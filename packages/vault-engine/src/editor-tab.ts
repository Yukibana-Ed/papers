// The Editor page of the settings dialog, and the status bar's switch between reading, live preview and source mode.

import type { App } from './app.ts';
import { setIcon, setTooltip } from './icons.ts';
import { Setting, SettingTab } from './settings.ts';
import { Menu } from './ui.ts';
import { MarkdownView } from './views.ts';

export class EditorTab extends SettingTab {
    constructor(app: App) {
        super(app);
        this.id = 'editor';
        this.name = 'Editor';
        this.icon = 'lucide-pencil';
    }

    override display(): void {
        const el = this.containerEl;
        el.empty();
        const { vault } = this.app;
        new Setting(el).setName('Default view for new tabs').addDropdown(d =>
            d
                .addOptions({ source: 'Editing view', preview: 'Reading view' })
                .setValue(vault.getConfig('defaultViewMode') === 'preview' ? 'preview' : 'source')
                .onChange(v => vault.setConfig('defaultViewMode', v)),
        );
        new Setting(el).setName('Default editing mode').addDropdown(d =>
            d
                .addOptions({ live: 'Live Preview', source: 'Source mode' })
                .setValue(vault.getConfig('livePreview') === false ? 'source' : 'live')
                .onChange(v => vault.setConfig('livePreview', v === 'live')),
        );
        new Setting(el).setName('Properties in document').addDropdown(d =>
            d
                .addOptions({ visible: 'Visible', hidden: 'Hidden', source: 'Source' })
                .setValue(String(vault.getConfig('propertiesInDocument')))
                .onChange(v => vault.setConfig('propertiesInDocument', v)),
        );
        new Setting(el).setName('Indent using tabs').addToggle(t => t.setValue(vault.getConfig('useTab') !== false).onChange(v => vault.setConfig('useTab', v)));
        new Setting(el).setName('Indent visual width').addText(t => {
            Object.assign(t.inputEl, { type: 'number', min: '1', max: '16' });
            t.setValue(String(vault.getConfig('tabSize'))).onChange(v => {
                if (t.inputEl.value && t.inputEl.checkValidity()) vault.setConfig('tabSize', Number(v));
            });
        });
    }
}

/** The ways to look at a note: the reading view, and the two of the editor. */
const MODES = [
    { name: 'Reading view', icon: 'lucide-book-open', mode: 'preview', live: null },
    { name: 'Live Preview', icon: 'lucide-pencil', mode: 'source', live: true },
    { name: 'Source mode', icon: 'lucide-code', mode: 'source', live: false },
] as const;

/** Adds the status bar item that shows the active note's mode, and changes it from a menu; it is hidden when no note is active. */
export function addEditingModeItem(app: App): void {
    const el = app.statusBar.containerEl.createDiv('status-bar-item mod-clickable clickable-icon');
    const view = () => app.workspace.getActiveViewOfType(MarkdownView);
    const isShown = (note: MarkdownView, { mode, live }: (typeof MODES)[number]) => note.getMode() === mode && (live === null || note.isLivePreview() === live);
    const update = (): void => {
        const note = view();
        const shown = note && MODES.find(m => isShown(note, m));
        el.toggle(shown !== undefined && shown !== null);
        if (!shown) return;
        setIcon(el, shown.icon);
        setTooltip(el, shown.name, { placement: 'top' });
    };
    app.workspace.on('active-leaf-change', update);
    app.workspace.on('layout-change', update);
    el.addEventListener('click', evt => {
        const note = view();
        if (!note) return;
        const menu = new Menu();
        for (const m of MODES)
            menu.addItem(item =>
                item
                    .setTitle(m.name)
                    .setIcon(m.icon)
                    .setChecked(isShown(note, m))
                    .onClick(async () => {
                        if (m.live !== null) note.setLive(m.live);
                        await note.setMode(m.mode);
                    }),
            );
        menu.showAtMouseEvent(evt);
    });
    update();
}

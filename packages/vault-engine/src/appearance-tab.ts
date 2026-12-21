// The Appearance page of the settings dialog: colour scheme, theme (installed, or installed from GitHub by repository
// or by its name in Obsidian's public community theme list), and CSS snippets.

import type { App } from './app.ts';
import { Setting, SettingTab } from './settings.ts';
import { Notice } from './ui.ts';

function notify(message: string): Notice {
    return new Notice(message);
}

export class AppearanceTab extends SettingTab {
    constructor(app: App) {
        super(app);
        this.id = 'appearance';
        this.name = 'Appearance';
        this.icon = 'lucide-palette';
    }

    override display(): void {
        const el = this.containerEl;
        el.empty();
        const css = this.app.customCss;
        new Setting(el).setName('Base color scheme').addDropdown(d =>
            d
                .addOptions({ system: 'Adapt to system', moonstone: 'Light', obsidian: 'Dark' })
                .setValue(css.getColorScheme())
                .onChange(v => css.setColorScheme(v)),
        );
        new Setting(el).setName('Themes').setHeading();
        new Setting(el).setName('Theme').addDropdown(d => {
            d.addOption('', 'Default');
            for (const name of Object.keys(css.themes).toSorted()) d.addOption(name, name);
            d.setValue(css.theme).onChange(v => css.setTheme(v));
        });
        let query = '';
        new Setting(el)
            .setName('Install theme')
            .addText(t => t.setPlaceholder('Minimal or owner/repo').onChange(v => (query = v)))
            .addButton(b =>
                b
                    .setButtonText('Install and use')
                    .setCta()
                    .onClick(async () => {
                        if (!query.trim()) return;
                        b.setDisabled(true);
                        try {
                            const manifest = await css.downloadTheme(await css.resolveThemeRepo(query));
                            css.setTheme(manifest.name);
                            notify(`${manifest.name} installed`);
                            this.display();
                        } catch (e) {
                            notify(`Theme not installed: ${e instanceof Error ? e.message : String(e)}`);
                            b.setDisabled(false);
                        }
                    }),
            );
        for (const name of Object.keys(css.themes).toSorted()) {
            new Setting(el)
                .setName(name)
                .setDesc(css.themes[name]?.version ?? '')
                .addButton(b =>
                    b
                        .setButtonText('Remove')
                        .setWarning()
                        .onClick(async () => {
                            await css.removeTheme(name);
                            this.display();
                        }),
                );
        }
        new Setting(el)
            .setName('CSS snippets')
            .setHeading()
            .addExtraButton(b =>
                b
                    .setIcon('lucide-refresh-cw')
                    .setTooltip('Reload snippets')
                    .onClick(async () => {
                        await css.readSnippets();
                        this.display();
                    }),
            );
        for (const name of css.snippets) {
            new Setting(el).setName(name).addToggle(t => t.setValue(css.enabledSnippets.has(name)).onChange(on => css.setCssEnabledStatus(name, on)));
        }
    }
}

// The Community plugins page of the settings dialog: whether the vault's plugins run in this browser, and each
// installed plugin with its source (as the trust question shows it), on or off, and Uninstall.

import type { App } from './app.ts';
import { showPluginSource } from './plugin.ts';
import { Setting, SettingTab } from './settings.ts';

export class PluginsTab extends SettingTab {
    /** Bumped by each draw, so that a slower earlier draw stops before it adds rows. */
    private drawing = 0;

    constructor(app: App) {
        super(app);
        this.id = 'community-plugins';
        this.name = 'Community plugins';
        this.icon = 'lucide-puzzle';
    }

    override display(): void {
        void this.draw().catch((e: unknown) => console.error(e));
    }

    private async draw(): Promise<void> {
        const generation = ++this.drawing;
        const plugins = this.app.plugins;
        const listed = new Set(await plugins.listedIds());
        if (generation !== this.drawing) return;
        const el = this.containerEl;
        el.empty();
        const on = plugins.isEnabled();
        new Setting(el).setName('Community plugins').addToggle(t =>
            t.setValue(on).onChange(async value => {
                if (value) await plugins.askTrust();
                else await plugins.setEnable(false);
                this.display();
            }),
        );
        new Setting(el).setName('Installed plugins').setHeading();
        const repos = plugins.communityList();
        for (const manifest of Object.values(plugins.manifests).toSorted((a, b) => a.name.localeCompare(b.name))) {
            const { id } = manifest;
            const setting = new Setting(el).setName(manifest.name).setClass('mod-plugin');
            setting.descEl.addClass('plugin-source');
            showPluginSource(
                setting.descEl.createSpan('trust-plugin-source'),
                setting.descEl.createSpan('trust-plugin-status'),
                id,
                manifest.version,
                plugins.pluginSource(manifest, repos),
            );
            setting
                .addExtraButton(b =>
                    b
                        .setIcon('lucide-trash-2')
                        .setTooltip('Uninstall')
                        .onClick(async () => {
                            await plugins.uninstallPlugin(id);
                            this.display();
                        }),
                )
                .addToggle(t =>
                    t
                        .setValue(on ? plugins.enabledPlugins.has(id) : listed.has(id))
                        .setDisabled(!on)
                        .onChange(async value => {
                            if (value) await plugins.enablePluginAndSave(id);
                            else await plugins.disablePluginAndSave(id);
                            this.display();
                        }),
                );
        }
    }
}

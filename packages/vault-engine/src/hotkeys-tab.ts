// The Hotkeys page of the settings dialog: every command with its hotkeys, for this vault (hotkeys.json) or for this
// browser (overrides on top, for keys the browser keeps or that clash with it). Plugins open it with
// `app.setting.openTabById('hotkeys')` and narrow it with `setQuery`.

import type { App } from './app.ts';
import { hotkeyId, hotkeyOf, isBrowserReserved, printHotkey, type Hotkey, type HotkeyLayer } from './hotkeys.ts';
import { setIcon, setTooltip } from './icons.ts';
import { SearchComponent, Setting, SettingTab } from './settings.ts';
import { Scope } from './ui.ts';

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);

export class HotkeysTab extends SettingTab {
    searchComponent: SearchComponent;
    /** Which hotkeys the page shows and edits. */
    layer: HotkeyLayer = 'vault';
    private readonly listEl: HTMLElement;
    private recording: Scope | null = null;

    constructor(app: App) {
        super(app);
        this.id = 'hotkeys';
        this.name = 'Hotkeys';
        this.icon = 'lucide-keyboard';
        let search: SearchComponent | undefined;
        new Setting(this.containerEl).setName('Applies to').addDropdown(d =>
            d
                .addOptions({ vault: 'This vault', browser: 'This browser' })
                .setValue(this.layer)
                .onChange(v => {
                    this.layer = v === 'browser' ? 'browser' : 'vault';
                    this.updateHotkeyVisibility();
                }),
        );
        new Setting(this.containerEl).setClass('setting-hotkey-search').addSearch(s => {
            search = s;
            s.setPlaceholder('Filter').onChange(() => this.updateHotkeyVisibility());
        });
        if (!search) throw new Error('addSearch did not run its callback');
        this.searchComponent = search;
        this.listEl = this.containerEl.createDiv('hotkey-list-container');
    }

    override display(): void {
        this.updateHotkeyVisibility();
    }

    override hide(): void {
        this.stopRecording();
        super.hide();
    }

    /** Shows only the commands whose name or id contains `query`. */
    setQuery(query: string): void {
        this.searchComponent.setValue(query);
        this.updateHotkeyVisibility();
    }

    /** The hotkeys of command `id` on this page's layer. */
    private shown(id: string): Hotkey[] {
        const hm = this.app.hotkeyManager;
        return this.layer === 'vault' ? hm.getVaultHotkeysForCommand(id) : hm.getHotkeysForCommand(id);
    }

    private ownEntry(id: string): Hotkey[] | undefined {
        const hm = this.app.hotkeyManager;
        return this.layer === 'vault' ? hm.getHotkeys(id) : hm.getBrowserHotkeys(id);
    }

    private save(id: string, keys: Hotkey[] | null): void {
        const hm = this.app.hotkeyManager;
        if (this.layer === 'vault') {
            if (keys) hm.setHotkeys(id, keys);
            else hm.removeHotkeys(id);
        } else if (keys) hm.setBrowserHotkeys(id, keys);
        else hm.removeBrowserHotkeys(id);
        this.updateHotkeyVisibility();
    }

    /** Redraws the command list for the current query and layer. */
    updateHotkeyVisibility(): void {
        this.stopRecording();
        const query = this.searchComponent.getValue().trim().toLowerCase();
        const commands = this.app.commands.listCommands().toSorted((a, b) => a.name.localeCompare(b.name));
        const users = new Map<string, string[]>();
        for (const c of commands) {
            for (const k of this.shown(c.id)) {
                const names = users.get(hotkeyId(k)) ?? [];
                names.push(c.name);
                users.set(hotkeyId(k), names);
            }
        }
        this.listEl.empty();
        for (const command of commands) {
            if (query && !command.name.toLowerCase().includes(query) && !command.id.toLowerCase().includes(query)) continue;
            const keys = this.shown(command.id);
            const setting = new Setting(this.listEl).setName(command.name);
            setting.settingEl.setAttribute('data-command-id', command.id);
            const keysEl = setting.controlEl.createDiv('setting-command-hotkeys');
            for (const k of keys) {
                const chip = keysEl.createSpan({ cls: 'setting-hotkey', text: printHotkey(k) });
                const others = (users.get(hotkeyId(k)) ?? []).filter(n => n !== command.name);
                if (others.length) {
                    chip.addClass('has-conflict');
                    setTooltip(chip, `Also runs ${others.join(', ')}`);
                } else if (this.layer === 'vault' && isBrowserReserved(k)) {
                    chip.addClass('is-browser-reserved');
                    const here = this.app.hotkeyManager.getHotkeysForCommand(command.id).filter(h => !keys.some(v => hotkeyId(v) === hotkeyId(h)));
                    setTooltip(chip, here.length ? `Kept by the browser · ${here.map(printHotkey).join(', ')} here` : 'Kept by the browser');
                }
                const remove = chip.createSpan('setting-delete-hotkey');
                setIcon(remove, 'lucide-x');
                setTooltip(remove, 'Remove');
                remove.addEventListener('click', () =>
                    this.save(
                        command.id,
                        keys.filter(v => v !== k),
                    ),
                );
            }
            if (this.ownEntry(command.id))
                setting.addExtraButton(b =>
                    b
                        .setIcon('lucide-rotate-ccw')
                        .setTooltip('Restore default')
                        .onClick(() => this.save(command.id, null)),
                );
            setting.addExtraButton(b =>
                b
                    .setIcon('lucide-plus-circle')
                    .setTooltip('Add hotkey')
                    .onClick(() => this.record(command.id, keysEl)),
            );
        }
    }

    /** Waits for the next key press and adds it to command `id`'s hotkeys; Escape cancels. */
    private record(id: string, keysEl: HTMLElement): void {
        this.stopRecording();
        const prompt = keysEl.createSpan({ cls: 'setting-hotkey mod-active', text: 'Press hotkey…' });
        const scope = new Scope();
        scope.register(null, null, evt => {
            if (MODIFIER_KEYS.has(evt.key)) return false;
            const pressed = hotkeyOf(evt);
            if (evt.key === 'Escape' && pressed.modifiers.length === 0) {
                prompt.remove();
                this.stopRecording();
                return false;
            }
            const keys = this.shown(id);
            if (!keys.some(k => hotkeyId(k) === hotkeyId(pressed))) this.save(id, [...keys, pressed]);
            else this.updateHotkeyVisibility();
            return false;
        });
        this.recording = scope;
        this.app.keymap.pushScope(scope);
    }

    private stopRecording(): void {
        if (!this.recording) return;
        this.app.keymap.popScope(this.recording);
        this.recording = null;
    }
}

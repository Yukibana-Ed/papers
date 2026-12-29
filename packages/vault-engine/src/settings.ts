// Settings: the Setting row builder, its components, and the setting tabs plugins add.

import moment from 'moment';

import type { App } from './app.ts';
import { setIcon, setTooltip } from './icons.ts';
import type { Plugin } from './plugin.ts';
import { isRecord } from './util.ts';

/** Something with a `disabled` state. */
/** A stored setting value as control text: strings, numbers and booleans as written, anything else as `fallback`. */
function shown(value: unknown, fallback: string): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return fallback;
}

export class BaseComponent {
    disabled = false;

    then(cb: (component: this) => unknown): this {
        cb(this);
        return this;
    }

    setDisabled(disabled: boolean): this {
        this.disabled = disabled;
        return this;
    }
}

/** A component with a value, and a callback for when the user changes it. */
export abstract class ValueComponent<T> extends BaseComponent {
    private changeCallback: ((value: T) => unknown) | undefined;

    /** Calls `callback` with the new value each time the user changes it; a rejection is logged. */
    onChange(callback: (value: T) => unknown): this {
        this.changeCallback = callback;
        return this;
    }

    /** Tells the onChange callback the current value. */
    protected changed(): void {
        void Promise.resolve(this.changeCallback?.(this.getValue())).catch((e: unknown) => console.error(e));
    }

    registerOptionListener(listeners: Record<string, (value?: T) => T>, key: string): this {
        listeners[key] = (value?: T) => {
            if (value !== undefined) this.setValue(value);
            return this.getValue();
        };
        return this;
    }

    abstract getValue(): T;
    abstract setValue(value: T): this;
}

/** A text input. */
export abstract class AbstractTextComponent<E extends HTMLInputElement | HTMLTextAreaElement> extends ValueComponent<string> {
    inputEl: E;

    constructor(inputEl: E) {
        super();
        this.inputEl = inputEl;
        inputEl.addEventListener('input', () => this.onChanged());
    }

    override setDisabled(disabled: boolean): this {
        super.setDisabled(disabled);
        this.inputEl.disabled = disabled;
        return this;
    }

    getValue(): string {
        return this.inputEl.value;
    }

    setValue(value: string): this {
        this.inputEl.value = value;
        return this;
    }

    setPlaceholder(placeholder: string): this {
        this.inputEl.placeholder = placeholder;
        return this;
    }

    onChanged(): void {
        this.changed();
    }
}

export class TextComponent extends AbstractTextComponent<HTMLInputElement> {
    constructor(containerEl: HTMLElement) {
        super(containerEl.createEl('input', { type: 'text', attr: { spellcheck: 'false' } }));
    }
}

export class TextAreaComponent extends AbstractTextComponent<HTMLTextAreaElement> {
    constructor(containerEl: HTMLElement) {
        super(containerEl.createEl('textarea', { attr: { spellcheck: 'false' } }));
    }
}

export class SearchComponent extends AbstractTextComponent<HTMLInputElement> {
    clearButtonEl: HTMLElement;
    containerEl: HTMLElement;

    constructor(containerEl: HTMLElement) {
        const wrap = containerEl.createDiv('search-input-container');
        super(wrap.createEl('input', { type: 'search', attr: { enterkeyhint: 'search', spellcheck: 'false' } }));
        this.containerEl = wrap;
        this.clearButtonEl = wrap.createDiv('search-input-clear-button');
        this.clearButtonEl.addEventListener('click', () => {
            this.setValue('');
            this.onChanged();
        });
        this.clearButtonEl.toggle(false);
    }

    override setValue(value: string): this {
        super.setValue(value);
        this.clearButtonEl.toggle(value !== '');
        return this;
    }

    override onChanged(): void {
        this.clearButtonEl.toggle(this.getValue() !== '');
        super.onChanged();
    }

    setClass(cls: string): this {
        this.containerEl.addClass(cls);
        return this;
    }
}

export class MomentFormatComponent extends TextComponent {
    sampleEl: HTMLElement | undefined;
    defaultFormat = '';

    setDefaultFormat(defaultFormat: string): this {
        this.defaultFormat = defaultFormat;
        this.setPlaceholder(defaultFormat);
        return this;
    }

    setSampleEl(sampleEl: HTMLElement): this {
        this.sampleEl = sampleEl;
        this.updateSample();
        return this;
    }

    override setValue(value: string): this {
        super.setValue(value);
        this.updateSample();
        return this;
    }

    override onChanged(): void {
        super.onChanged();
        this.updateSample();
    }

    updateSample(): void {
        this.sampleEl?.setText(moment().format(this.getValue() || this.defaultFormat));
    }
}

export class ToggleComponent extends ValueComponent<boolean> {
    toggleEl: HTMLElement;
    private value = false;

    constructor(containerEl: HTMLElement) {
        super();
        this.toggleEl = containerEl.createDiv('checkbox-container');
        this.toggleEl.createEl('input', { type: 'checkbox', attr: { tabindex: 0 } });
        this.toggleEl.addEventListener('click', e => this.onClick(e));
    }

    getValue(): boolean {
        return this.value;
    }

    setValue(on: boolean): this {
        this.value = on;
        this.toggleEl.toggleClass('is-enabled', on);
        const input = this.toggleEl.querySelector('input');
        if (input) input.checked = on;
        return this;
    }

    setTooltip(tooltip: string): this {
        setTooltip(this.toggleEl, tooltip);
        return this;
    }

    onClick(e?: Event): void {
        e?.preventDefault();
        if (this.disabled) return;
        this.setValue(!this.value);
        this.changed();
    }

    override setDisabled(disabled: boolean): this {
        super.setDisabled(disabled);
        this.toggleEl.toggleClass('is-disabled', disabled);
        return this;
    }
}

export class DropdownComponent extends ValueComponent<string> {
    selectEl: HTMLSelectElement;

    constructor(containerEl: HTMLElement) {
        super();
        this.selectEl = containerEl.createEl('select', 'dropdown');
        this.selectEl.addEventListener('change', () => this.changed());
    }

    addOption(value: string, display: string): this {
        this.selectEl.createEl('option', { value, text: display });
        return this;
    }

    addOptions(options: Record<string, string>): this {
        for (const [v, d] of Object.entries(options)) this.addOption(v, d);
        return this;
    }

    getValue(): string {
        return this.selectEl.value;
    }

    setValue(value: string): this {
        this.selectEl.value = value;
        return this;
    }

    override setDisabled(disabled: boolean): this {
        super.setDisabled(disabled);
        this.selectEl.disabled = disabled;
        return this;
    }
}

export class ButtonComponent extends BaseComponent {
    buttonEl: HTMLButtonElement;
    private clickCallback: ((evt: MouseEvent) => unknown) | undefined;

    constructor(containerEl: HTMLElement) {
        super();
        this.buttonEl = containerEl.createEl('button');
        this.buttonEl.addEventListener('click', e => {
            if (!this.disabled) void Promise.resolve(this.clickCallback?.(e)).catch((err: unknown) => console.error(err));
        });
    }

    setButtonText(name: string): this {
        this.buttonEl.setText(name);
        return this;
    }

    setIcon(icon: string): this {
        setIcon(this.buttonEl, icon);
        return this;
    }

    setTooltip(tooltip: string): this {
        setTooltip(this.buttonEl, tooltip);
        return this;
    }

    setDestructive(): this {
        this.buttonEl.addClass('mod-destructive');
        return this;
    }

    removeDestructive(): this {
        this.buttonEl.removeClass('mod-destructive');
        return this;
    }

    setCta(): this {
        this.buttonEl.addClass('mod-cta');
        return this;
    }

    removeCta(): this {
        this.buttonEl.removeClass('mod-cta');
        return this;
    }

    setWarning(): this {
        this.buttonEl.addClass('mod-warning');
        return this;
    }

    setClass(cls: string): this {
        this.buttonEl.addClass(cls);
        return this;
    }

    onClick(callback: (evt: MouseEvent) => unknown): this {
        this.clickCallback = callback;
        return this;
    }

    override setDisabled(disabled: boolean): this {
        super.setDisabled(disabled);
        this.buttonEl.disabled = disabled;
        return this;
    }
}

export class ExtraButtonComponent extends BaseComponent {
    extraSettingsEl: HTMLElement;
    private clickCallback: (() => unknown) | undefined;

    constructor(containerEl: HTMLElement) {
        super();
        this.extraSettingsEl = containerEl.createDiv('clickable-icon extra-setting-button');
        this.extraSettingsEl.addEventListener('click', () => {
            if (!this.disabled) void Promise.resolve(this.clickCallback?.()).catch((e: unknown) => console.error(e));
        });
    }

    setIcon(icon: string): this {
        setIcon(this.extraSettingsEl, icon);
        return this;
    }

    setTooltip(tooltip: string): this {
        setTooltip(this.extraSettingsEl, tooltip);
        return this;
    }

    onClick(callback: () => unknown): this {
        this.clickCallback = callback;
        return this;
    }
}

export class SliderComponent extends ValueComponent<number> {
    sliderEl: HTMLInputElement;

    constructor(containerEl: HTMLElement) {
        super();
        this.sliderEl = containerEl.createEl('input', { type: 'range', cls: 'slider' });
        this.sliderEl.addEventListener('input', () => this.changed());
    }

    setLimits(min: number | null, max: number | null, step: number | 'any'): this {
        if (min !== null) this.sliderEl.min = String(min);
        if (max !== null) this.sliderEl.max = String(max);
        this.sliderEl.step = String(step);
        return this;
    }

    setInstant(_instant: boolean): this {
        return this;
    }

    setDynamicTooltip(): this {
        return this;
    }

    /** How the value is shown beside the slider; an empty string hides it. */
    setDisplayFormat(format: (value: number) => string): this {
        this.displayFormat = format;
        return this;
    }

    displayFormat: ((value: number) => string) | undefined;

    showTooltip(): void {}

    getValuePretty(): string {
        return this.displayFormat ? this.displayFormat(this.getValue()) : String(this.getValue());
    }

    getValue(): number {
        return Number(this.sliderEl.value);
    }

    setValue(value: number): this {
        this.sliderEl.value = String(value);
        return this;
    }
}

export class ColorComponent extends ValueComponent<string> {
    colorPickerEl: HTMLInputElement;

    constructor(containerEl: HTMLElement) {
        super();
        this.colorPickerEl = containerEl.createEl('input', { type: 'color' });
        this.colorPickerEl.addEventListener('change', () => this.changed());
    }

    getValue(): string {
        return this.colorPickerEl.value;
    }

    setValue(value: string): this {
        this.colorPickerEl.value = value;
        return this;
    }

    getValueRgb(): { r: number; g: number; b: number } {
        const v = this.getValue().replace('#', '');
        return { r: parseInt(v.slice(0, 2), 16), g: parseInt(v.slice(2, 4), 16), b: parseInt(v.slice(4, 6), 16) };
    }

    setValueRgb(rgb: { r: number; g: number; b: number }): this {
        return this.setValue(`#${[rgb.r, rgb.g, rgb.b].map(n => n.toString(16).padStart(2, '0')).join('')}`);
    }

    /** The colour as hue (0-360), saturation and lightness (0-1). */
    getValueHsl(): { h: number; s: number; l: number } {
        const { r, g, b } = this.getValueRgb();
        const [rr, gg, bb] = [r / 255, g / 255, b / 255];
        const max = Math.max(rr, gg, bb);
        const min = Math.min(rr, gg, bb);
        const l = (max + min) / 2;
        if (max === min) return { h: 0, s: 0, l };
        const d = max - min;
        const sat = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        const h = max === rr ? (gg - bb) / d + (gg < bb ? 6 : 0) : max === gg ? (bb - rr) / d + 2 : (rr - gg) / d + 4;
        return { h: h * 60, s: sat, l };
    }

    setValueHsl(hsl: { h: number; s: number; l: number }): this {
        const k = (n: number) => (n + hsl.h / 30) % 12;
        const a = hsl.s * Math.min(hsl.l, 1 - hsl.l);
        const f = (n: number) => Math.round(255 * (hsl.l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
        return this.setValueRgb({ r: f(0), g: f(8), b: f(4) });
    }
}

export class ProgressBarComponent extends ValueComponent<number> {
    progressBar: HTMLElement;
    private value = 0;

    constructor(containerEl: HTMLElement) {
        super();
        this.progressBar = containerEl.createDiv('setting-progress-bar');
        this.progressBar.createDiv('setting-progress-bar-inner');
    }

    getValue(): number {
        return this.value;
    }

    setValue(value: number): this {
        this.value = value;
        this.progressBar.querySelector<HTMLElement>('.setting-progress-bar-inner')?.setCssStyles({ width: `${value}%` });
        return this;
    }
}

/** A field for a secret that the engine keeps out of plugin data (Obsidian 1.11's SecretComponent). */
export class SecretComponent extends AbstractTextComponent<HTMLInputElement> {
    constructor(_app: App, containerEl: HTMLElement) {
        super(containerEl.createEl('input', { type: 'password' }));
    }
}

/** One row of a settings page: name, description and controls. */
export class Setting {
    settingEl: HTMLElement;
    infoEl: HTMLElement;
    nameEl: HTMLElement;
    descEl: HTMLElement;
    controlEl: HTMLElement;
    components: BaseComponent[] = [];

    constructor(containerEl: HTMLElement) {
        this.settingEl = containerEl.createDiv('setting-item');
        this.infoEl = this.settingEl.createDiv('setting-item-info');
        this.nameEl = this.infoEl.createDiv('setting-item-name');
        this.descEl = this.infoEl.createDiv('setting-item-description');
        this.controlEl = this.settingEl.createDiv('setting-item-control');
    }

    setName(name: string | DocumentFragment): this {
        this.nameEl.setText(name);
        return this;
    }

    setDesc(desc: string | DocumentFragment): this {
        this.descEl.setText(desc);
        return this;
    }

    setClass(cls: string): this {
        this.settingEl.addClass(cls);
        return this;
    }

    setTooltip(tooltip: string): this {
        setTooltip(this.nameEl, tooltip);
        return this;
    }

    setHeading(): this {
        this.settingEl.addClass('setting-item-heading');
        return this;
    }

    /** Shows or hides the whole row. Undocumented; Excalidraw calls it. */
    setVisibility(visible: boolean): this {
        this.settingEl.toggle(visible);
        return this;
    }

    /** Makes the row a link to somewhere else: a click on it calls `open`. Undocumented; Importer calls it. */
    setNavigable(open: () => unknown): this {
        this.settingEl.addClass('is-navigable');
        setIcon(this.controlEl.createDiv('setting-item-chevron'), 'lucide-chevron-right');
        this.settingEl.addEventListener('click', () => open());
        return this;
    }

    setDisabled(disabled: boolean): this {
        this.settingEl.toggleClass('is-disabled', disabled);
        for (const c of this.components) c.setDisabled(disabled);
        return this;
    }

    private add<C extends BaseComponent>(c: C, cb: (component: C) => unknown): this {
        this.components.push(c);
        cb(c);
        return this;
    }

    addButton(cb: (component: ButtonComponent) => unknown): this {
        return this.add(new ButtonComponent(this.controlEl), cb);
    }

    addExtraButton(cb: (component: ExtraButtonComponent) => unknown): this {
        return this.add(new ExtraButtonComponent(this.controlEl), cb);
    }

    addToggle(cb: (component: ToggleComponent) => unknown): this {
        return this.add(new ToggleComponent(this.controlEl), cb);
    }

    addText(cb: (component: TextComponent) => unknown): this {
        return this.add(new TextComponent(this.controlEl), cb);
    }

    addSearch(cb: (component: SearchComponent) => unknown): this {
        return this.add(new SearchComponent(this.controlEl), cb);
    }

    addTextArea(cb: (component: TextAreaComponent) => unknown): this {
        return this.add(new TextAreaComponent(this.controlEl), cb);
    }

    addMomentFormat(cb: (component: MomentFormatComponent) => unknown): this {
        return this.add(new MomentFormatComponent(this.controlEl), cb);
    }

    addDropdown(cb: (component: DropdownComponent) => unknown): this {
        return this.add(new DropdownComponent(this.controlEl), cb);
    }

    addColorPicker(cb: (component: ColorComponent) => unknown): this {
        return this.add(new ColorComponent(this.controlEl), cb);
    }

    addProgressBar(cb: (component: ProgressBarComponent) => unknown): this {
        return this.add(new ProgressBarComponent(this.controlEl), cb);
    }

    addSlider(cb: (component: SliderComponent) => unknown): this {
        return this.add(new SliderComponent(this.controlEl), cb);
    }

    addComponent<T extends BaseComponent>(cb: (el: HTMLElement) => T): this {
        this.components.push(cb(this.controlEl));
        return this;
    }

    then(cb: (setting: this) => unknown): this {
        cb(this);
        return this;
    }

    clear(): this {
        this.controlEl.empty();
        this.components = [];
        return this;
    }

    /** Shows `message` under the setting as an error; null clears it. */
    setErrorMessage(message: string | null): this {
        this.settingEl.toggleClass('mod-error', message !== null);
        let el = this.infoEl.querySelector<HTMLElement>('.setting-item-error');
        if (message === null) el?.remove();
        else {
            el ??= this.infoEl.createDiv('setting-item-error');
            el.setText(message);
        }
        return this;
    }

    /** Adds a read-only value display (Bases). */
    addDisplayValue(cb: (el: HTMLElement) => unknown): this {
        cb(this.controlEl.createDiv('display-value'));
        return this;
    }
}

/** A titled group of settings (Obsidian 1.11). */
export class SettingGroup {
    groupEl: HTMLElement;
    headerEl: HTMLElement;
    /** Buttons beside the heading. */
    controlEl: HTMLElement;
    listEl: HTMLElement;

    constructor(containerEl: HTMLElement) {
        this.groupEl = containerEl.createDiv('setting-group');
        this.headerEl = this.groupEl.createDiv('setting-item setting-item-heading');
        this.controlEl = createDiv('setting-item-control');
        this.listEl = this.groupEl.createDiv('setting-items');
    }

    setHeading(text: string | DocumentFragment): this {
        this.headerEl.createDiv({ cls: 'setting-item-name' }).setText(text);
        this.headerEl.append(this.controlEl);
        return this;
    }

    addClass(cls: string): this {
        this.groupEl.addClass(cls);
        return this;
    }

    addSetting(cb: (setting: Setting) => unknown): this {
        cb(new Setting(this.listEl));
        return this;
    }

    /** A search field in the group's header. */
    addSearch(cb: (component: SearchComponent) => unknown): this {
        this.headerEl.append(this.controlEl);
        cb(new SearchComponent(this.controlEl));
        return this;
    }

    addExtraButton(cb: (component: ExtraButtonComponent) => unknown): this {
        this.headerEl.append(this.controlEl);
        cb(new ExtraButtonComponent(this.controlEl));
        return this;
    }
}

/** One control of a declarative setting (Obsidian 1.13 setting definitions). */
interface ControlDefinition {
    type: string;
    key: string;
    defaultValue?: unknown;
    options?: Record<string, string>;
    placeholder?: string;
    min?: number;
    max?: number;
    step?: number;
    displayFormat?: (value: number) => string;
    disabled?: boolean | (() => boolean);
}

/** A declarative setting or group, as getSettingDefinitions returns them; read loosely, since plugins hand them over. */
interface DefinitionItem {
    type?: string;
    name?: string;
    desc?: string | DocumentFragment;
    heading?: string;
    cls?: string;
    items?: DefinitionItem[];
    control?: ControlDefinition;
    action?: (el: HTMLElement, index: number) => void;
    disabled?: boolean | (() => boolean);
    render?: (setting: Setting, group: SettingGroup) => unknown;
    visible?: boolean | (() => boolean);
}

const isTrue = (v: boolean | (() => boolean) | undefined, fallback: boolean) => (v === undefined ? fallback : typeof v === 'function' ? v() : v);

/** A page of the settings dialog. */
export abstract class SettingTab {
    app: App;
    containerEl: HTMLElement;
    id = '';
    name = '';
    icon = 'lucide-settings';
    settingItems: unknown[] = [];

    constructor(app: App) {
        this.app = app;
        this.containerEl = createDiv('vertical-tab-content');
    }

    /** Declarative settings; none unless a subclass overrides it. */
    getSettingDefinitions(): unknown[] {
        return [];
    }

    /** Re-reads the declarative settings into settingItems. */
    update(): void {
        this.settingItems = this.getSettingDefinitions();
    }

    /** A control's value: from the vault's app.json, as Obsidian's own tabs keep theirs. */
    getControlValue(key: string): unknown {
        return this.app.vault.getConfig(key);
    }

    setControlValue(key: string, value: unknown): void | Promise<void> {
        this.app.vault.setConfig(key, value);
    }

    /** Re-applies `visible` and `disabled` by drawing the page again. */
    refreshDomState(): void {
        this.display();
    }

    /** Draws the declarative settings; tabs that draw themselves override this. */
    display(): void {
        this.containerEl.empty();
        this.update();
        const group = new SettingGroup(this.containerEl);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Plugins' declarative settings; renderItem reads each field by its type.
        this.settingItems.forEach((item, i) => this.renderItem(item as DefinitionItem, group, i));
    }

    hide(): void {
        this.containerEl.empty();
    }

    private renderItem(item: DefinitionItem, group: SettingGroup, index: number): void {
        if (!isTrue(item.visible, true)) return;
        if (item.items && (item.type === 'group' || item.type === 'list' || item.type === 'page')) {
            const inner = new SettingGroup(this.containerEl);
            if (item.heading ?? item.name) inner.setHeading(item.heading ?? item.name ?? '');
            if (item.cls) inner.addClass(item.cls);
            item.items.forEach((child, i) => this.renderItem(child, inner, i));
            return;
        }
        group.addSetting(setting => {
            if (item.name) setting.setName(item.name);
            if (item.desc) setting.setDesc(item.desc);
            if (item.render) {
                item.render(setting, group);
                return;
            }
            if (item.action) {
                // An action row runs its callback when clicked (SettingDefinitionAction), never while drawing.
                const action = item.action;
                const disabled = isTrue(item.disabled, false);
                setting.settingEl.addClass('mod-clickable');
                setting.settingEl.toggleClass('is-disabled', disabled);
                setting.settingEl.addEventListener('click', () => {
                    if (!disabled) action(setting.settingEl, index);
                });
                return;
            }
            if (item.control) this.addControl(setting, item.control);
        });
    }

    private addControl(setting: Setting, c: ControlDefinition): void {
        const current = this.getControlValue(c.key) ?? c.defaultValue;
        const save = (value: unknown) => void Promise.resolve(this.setControlValue(c.key, value)).catch((e: unknown) => console.error(e));
        const disabled = isTrue(c.disabled, false);
        switch (c.type) {
            case 'toggle':
                setting.addToggle(t =>
                    t
                        .setValue(current === true)
                        .setDisabled(disabled)
                        .onChange(save),
                );
                break;
            case 'dropdown':
                setting.addDropdown(d =>
                    d
                        .addOptions(c.options ?? {})
                        .setValue(shown(current, ''))
                        .setDisabled(disabled)
                        .onChange(save),
                );
                break;
            case 'textarea':
                setting.addTextArea(t =>
                    t
                        .setPlaceholder(c.placeholder ?? '')
                        .setValue(shown(current, ''))
                        .setDisabled(disabled)
                        .onChange(save),
                );
                break;
            case 'number':
                setting.addText(t => {
                    t.inputEl.type = 'number';
                    t.setValue(shown(current, ''))
                        .setDisabled(disabled)
                        .onChange(v => save(Number(v)));
                });
                break;
            case 'slider':
                setting.addSlider(sl => {
                    sl.setLimits(c.min ?? 0, c.max ?? 100, c.step ?? 1)
                        .setValue(Number(current ?? 0))
                        .setDisabled(disabled)
                        .onChange(save);
                    if (c.displayFormat) sl.setDisplayFormat(c.displayFormat);
                });
                break;
            case 'color':
                setting.addColorPicker(cp => cp.setValue(shown(current, '#000000')).setDisabled(disabled).onChange(save));
                break;
            default:
                setting.addText(t =>
                    t
                        .setPlaceholder(c.placeholder ?? '')
                        .setValue(shown(current, ''))
                        .setDisabled(disabled)
                        .onChange(save),
                );
        }
    }
}

/** A plugin's page of the settings dialog. */
export abstract class PluginSettingTab extends SettingTab {
    plugin: Plugin;

    constructor(app: App, plugin: Plugin) {
        super(app);
        this.plugin = plugin;
        this.id = plugin.manifest.id;
        this.name = plugin.manifest.name;
    }

    /** Reads `this.plugin.settings[key]`. */
    override getControlValue(key: string): unknown {
        const settings: unknown = Reflect.get(this.plugin, 'settings');
        return isRecord(settings) ? settings[key] : undefined;
    }

    /** Sets `this.plugin.settings[key]` and saves the plugin's data. */
    override async setControlValue(key: string, value: unknown): Promise<void> {
        const current: unknown = Reflect.get(this.plugin, 'settings');
        const settings: Record<string, unknown> = isRecord(current) ? current : {};
        settings[key] = value;
        Reflect.set(this.plugin, 'settings', settings);
        await this.plugin.saveData(settings);
    }
}

/** A button that asks for a second click before it acts. */
export class ConfirmationButton extends ButtonComponent {
    private armed = false;

    setInitialFocus(): this {
        this.buttonEl.focus();
        return this;
    }

    setSecondary(): this {
        this.buttonEl.addClass('mod-secondary');
        return this;
    }

    setCancel(): this {
        this.buttonEl.addClass('mod-cancel');
        return this;
    }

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

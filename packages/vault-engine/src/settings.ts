// Settings: the Setting row builder, its components, and the setting tabs plugins add.

import type { App } from './app.ts';
import { setIcon, setTooltip } from './icons.ts';
import type { Plugin } from './plugin.ts';

/** Something with a `disabled` state. */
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

/** A component with a value. */
export abstract class ValueComponent<T> extends BaseComponent {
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
    private changeCallback: ((value: string) => unknown) | undefined;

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
        void Promise.resolve(this.changeCallback?.(this.getValue())).catch((e: unknown) => console.error(e));
    }

    onChange(callback: (value: string) => unknown): this {
        this.changeCallback = callback;
        return this;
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
        const m = (window as unknown as { moment?: () => { format(f: string): string } }).moment;
        if (this.sampleEl && m) this.sampleEl.setText(m().format(this.getValue() || this.defaultFormat));
    }
}

export class ToggleComponent extends ValueComponent<boolean> {
    toggleEl: HTMLElement;
    private value = false;
    private changeCallback: ((value: boolean) => unknown) | undefined;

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
        void Promise.resolve(this.changeCallback?.(this.value)).catch((err: unknown) => console.error(err));
    }

    onChange(callback: (value: boolean) => unknown): this {
        this.changeCallback = callback;
        return this;
    }

    override setDisabled(disabled: boolean): this {
        super.setDisabled(disabled);
        this.toggleEl.toggleClass('is-disabled', disabled);
        return this;
    }
}

export class DropdownComponent extends ValueComponent<string> {
    selectEl: HTMLSelectElement;
    private changeCallback: ((value: string) => unknown) | undefined;

    constructor(containerEl: HTMLElement) {
        super();
        this.selectEl = containerEl.createEl('select', 'dropdown');
        this.selectEl.addEventListener('change', () => void Promise.resolve(this.changeCallback?.(this.selectEl.value)).catch((e: unknown) => console.error(e)));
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

    onChange(callback: (value: string) => unknown): this {
        this.changeCallback = callback;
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
    private changeCallback: ((value: number) => unknown) | undefined;

    constructor(containerEl: HTMLElement) {
        super();
        this.sliderEl = containerEl.createEl('input', { type: 'range', cls: 'slider' });
        this.sliderEl.addEventListener('input', () => void Promise.resolve(this.changeCallback?.(this.getValue())).catch((e: unknown) => console.error(e)));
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

    showTooltip(): void {}

    getValuePretty(): string {
        return String(this.getValue());
    }

    getValue(): number {
        return Number(this.sliderEl.value);
    }

    setValue(value: number): this {
        this.sliderEl.value = String(value);
        return this;
    }

    onChange(callback: (value: number) => unknown): this {
        this.changeCallback = callback;
        return this;
    }
}

export class ColorComponent extends ValueComponent<string> {
    colorPickerEl: HTMLInputElement;
    private changeCallback: ((value: string) => unknown) | undefined;

    constructor(containerEl: HTMLElement) {
        super();
        this.colorPickerEl = containerEl.createEl('input', { type: 'color' });
        this.colorPickerEl.addEventListener('change', () => void Promise.resolve(this.changeCallback?.(this.getValue())).catch((e: unknown) => console.error(e)));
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

    onChange(callback: (value: string) => unknown): this {
        this.changeCallback = callback;
        return this;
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
}

/** A titled group of settings (Obsidian 1.11). */
export class SettingGroup {
    groupEl: HTMLElement;
    headerEl: HTMLElement;
    listEl: HTMLElement;

    constructor(containerEl: HTMLElement) {
        this.groupEl = containerEl.createDiv('setting-group');
        this.headerEl = this.groupEl.createDiv('setting-item setting-item-heading');
        this.listEl = this.groupEl.createDiv('setting-items');
    }

    setHeading(text: string | DocumentFragment): this {
        this.headerEl.createDiv({ cls: 'setting-item-name' }).setText(text);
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
}

/** A page of the settings dialog. */
export abstract class SettingTab {
    app: App;
    containerEl: HTMLElement;
    id = '';
    name = '';
    icon = 'lucide-settings';

    constructor(app: App) {
        this.app = app;
        this.containerEl = createDiv('vertical-tab-content');
    }

    abstract display(): void;

    hide(): void {
        this.containerEl.empty();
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
}

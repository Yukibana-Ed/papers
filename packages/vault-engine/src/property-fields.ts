// The fields a property's value is read and changed in, one kind per type (Help: Properties, Property types). Element
// classes, and what `render` returns, are what plugins and themes look for.

import type { App } from './app.ts';
import { setIcon } from './icons.ts';
import { prepareFuzzySearch } from './search.ts';
import { AbstractInputSuggest } from './ui.ts';
import { parseLinktext } from './util.ts';

/** What a property widget's `render` gets besides the value: the property, and how to report a change. */
export interface PropertyRenderContext {
    app: App;
    key: string;
    sourcePath: string;
    /** Takes the property's new value; `typing` says that it is one of many, key by key. */
    onChange(value: unknown, typing?: boolean): void;
    /** The value is done: the keyboard goes on. */
    blur(): void;
}

/** Where a field's cursor goes: before or after its text, or around it. */
export type FieldFocus = 'both' | 'end' | 'start';

/** A property's value on the page. */
export interface PropertyField {
    readonly type: string;
    focus(at?: FieldFocus): void;
}

/** How one property type is shown and edited (the `registeredTypeWidgets` plugins patch). */
export interface PropertyWidget {
    type: string;
    icon: string;
    name(): string;
    /** Whether a field of this type can hold `value`. */
    validate(value: unknown): boolean;
    /** Draws `value` in `el`, which is empty. */
    render(el: HTMLElement, value: unknown, ctx: PropertyRenderContext): PropertyField;
}

/** `value` as one line of text. */
export function textOf(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return value === null || value === undefined ? '' : JSON.stringify(value);
}

const LINK = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/;
const URL = /^https?:\/\/\S+$/;

/** The link that `text` as a whole is, a wikilink or a URL, or null. */
function linkOf(text: string, { app, sourcePath }: PropertyRenderContext): HTMLElement | null {
    const link = LINK.exec(text);
    if (link) {
        const target = link[1] ?? '';
        const a = createEl('a', { cls: 'metadata-link-inner internal-link', text: link[2] ?? target, href: target, attr: { 'data-href': target } });
        a.toggleClass('is-unresolved', !app.metadataCache.getFirstLinkpathDest(parseLinktext(target).path, sourcePath));
        return a;
    }
    return URL.test(text) ? createEl('a', { cls: 'metadata-link-inner external-link', text, href: text, attr: { target: '_blank', rel: 'noopener nofollow' } }) : null;
}

/** Puts the cursor in `el`, a text field or editable element. */
export function focusText(el: HTMLElement, at: FieldFocus = 'end'): void {
    el.focus();
    if (el instanceof HTMLInputElement) {
        // Number and date fields have no cursor to place.
        if (el.type === 'text') el.setSelectionRange(at === 'end' ? el.value.length : 0, at === 'start' ? 0 : el.value.length);
        return;
    }
    const range = document.createRange();
    range.selectNodeContents(el);
    if (at !== 'both') range.collapse(at === 'start');
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
}

/** A suggestion for a field: what it shows, and the text the field gets. */
export interface FieldSuggestion {
    readonly text: string;
    readonly note?: string;
    readonly value: string;
}

/** What a field's suggestions are, and what one does. */
interface SuggestOptions {
    /** The note links are suggested in, after `[[`; null for a field without links. */
    readonly linksIn: string | null;
    /** The texts the field can hold. */
    find(): FieldSuggestion[];
    /** Puts the text of a suggestion in the field. */
    choose(text: string): void;
}

/** Completes the text of a field. Only a link is chosen before one is pointed at, so that Enter takes what was typed. */
class FieldSuggest extends AbstractInputSuggest<FieldSuggestion> {
    private readonly options: SuggestOptions;

    constructor(app: App, el: HTMLInputElement | HTMLDivElement, options: SuggestOptions) {
        super(app, el);
        this.options = options;
        this.suggestEl.addClass('mod-property');
        this.onSelect(({ value }) => options.choose(value));
    }

    protected getSuggestions(query: string): FieldSuggestion[] {
        const { linksIn } = this.options;
        const open = query.lastIndexOf('[[');
        this.preselect = linksIn !== null && open >= 0 && !query.includes(']]', open);
        if (this.preselect && linksIn !== null) return matching(linkSuggestions(this.app, linksIn, query.slice(0, open)), query.slice(open + 2));
        return matching(this.options.find(), query).filter(({ value }) => value !== query);
    }

    renderSuggestion({ text, note }: FieldSuggestion, el: HTMLElement): void {
        el.createDiv({ cls: 'suggestion-content', text });
        if (note) el.createDiv({ cls: 'suggestion-note', text: note });
    }
}

/** Suggests texts for the field `el`, best first, as `options` says. */
export const suggestIn = (app: App, el: HTMLInputElement | HTMLDivElement, options: SuggestOptions): AbstractInputSuggest<FieldSuggestion> => new FieldSuggest(app, el, options);

function matching(suggestions: FieldSuggestion[], query: string): FieldSuggestion[] {
    if (!query.trim()) return suggestions;
    const search = prepareFuzzySearch(query);
    const found = suggestions.flatMap(suggestion => {
        const match = search(suggestion.text);
        return match ? [{ suggestion, score: match.score }] : [];
    });
    return found.toSorted((a, b) => b.score - a.score).map(({ suggestion }) => suggestion);
}

/** A link to each note and alias, after the text `before`. */
function linkSuggestions(app: App, sourcePath: string, before: string): FieldSuggestion[] {
    return app.metadataCache.getLinkSuggestions().flatMap(({ file, path, alias }) => {
        if (!file) return [];
        const target = app.metadataCache.fileToLinktext(file, sourcePath);
        return [
            {
                text: alias ?? target,
                ...(path === target || path === `${target}.md` ? {} : { note: path }),
                value: `${before}[[${target}${alias === undefined ? '' : `|${alias}`}]]`,
            },
        ];
    });
}

/** The texts property `key` has in other notes. */
const usedValues = ({ app, key }: PropertyRenderContext): FieldSuggestion[] =>
    app.metadataCache
        .getFrontmatterPropertyValuesForKey(key)
        .map(textOf)
        .filter(Boolean)
        .map(text => ({ text, value: text }));

const usedTags = ({ app }: PropertyRenderContext): FieldSuggestion[] =>
    Object.entries(app.metadataCache.getTags())
        .toSorted(([, a], [, b]) => b - a)
        .map(([tag]) => ({ text: tag.slice(1), value: tag.slice(1) }));

/** An element for one line of typed text. Enter ends it; what is pasted loses its line breaks. */
function lineField(cls: string, ctx: PropertyRenderContext): HTMLDivElement {
    const el = createDiv({ cls, attr: { contenteditable: 'plaintext-only', role: 'textbox', tabindex: '0', spellcheck: 'false', 'aria-label': ctx.key } });
    el.addEventListener('paste', evt => {
        evt.preventDefault();
        document.execCommand('insertText', false, evt.clipboardData?.getData('text/plain').replace(/\s*\n\s*/g, ' ') ?? '');
    });
    return el;
}

/** Text. A link shows as one until it is edited. */
class TextField implements PropertyField {
    readonly type = 'text';
    readonly inputEl: HTMLDivElement;
    private readonly el: HTMLElement;
    private readonly ctx: PropertyRenderContext;

    constructor(el: HTMLElement, value: unknown, ctx: PropertyRenderContext) {
        this.el = el;
        this.ctx = ctx;
        this.inputEl = lineField('metadata-input-longtext', ctx);
        this.inputEl.textContent = textOf(value);
        const change = () => ctx.onChange(this.inputEl.textContent || null, true);
        this.inputEl.addEventListener('input', change);
        this.inputEl.addEventListener('blur', () => this.show());
        this.inputEl.addEventListener('keydown', evt => {
            if (evt.key !== 'Enter' || evt.defaultPrevented || evt.isComposing) return;
            evt.preventDefault();
            ctx.blur();
        });
        suggestIn(ctx.app, this.inputEl, {
            linksIn: ctx.sourcePath,
            find: () => [],
            choose: text => {
                this.inputEl.textContent = text;
                focusText(this.inputEl);
                change();
            },
        });
        this.show();
    }

    private show(): void {
        const link = linkOf(this.inputEl.textContent ?? '', this.ctx);
        if (!link) {
            if (!this.inputEl.isConnected) this.el.replaceChildren(this.inputEl);
            return;
        }
        const box = createDiv('metadata-link');
        box.append(link);
        box.addEventListener('click', evt => {
            if (evt.target === box) this.focus();
        });
        this.el.replaceChildren(box);
    }

    focus(at?: FieldFocus): void {
        this.el.replaceChildren(this.inputEl);
        focusText(this.inputEl, at);
    }
}

/** A list: a pill for each value, and a line to add one in. */
class ListField implements PropertyField {
    readonly type: string;
    readonly multiselect: MultiSelect;

    constructor(type: string, el: HTMLElement, value: unknown, ctx: PropertyRenderContext) {
        this.type = type;
        const tags = type === 'tags';
        const values = Array.isArray(value) ? value.filter(v => textOf(v)) : tags ? textOf(value).split(/[\s,]+/) : [value];
        this.multiselect = new MultiSelect(
            el,
            values.filter(v => textOf(v)),
            ctx,
            {
                clean: text => (tags ? text.trim().replace(/^#/, '').replace(/\s+/g, '-') : text.trim()),
                suggest: () => (tags ? usedTags(ctx) : usedValues(ctx)),
            },
        );
    }

    focus(at?: FieldFocus): void {
        this.multiselect.focus(at);
    }
}

interface MultiSelectOptions {
    /** The value typed as `text`; '' for none. */
    clean(text: string): string;
    suggest(): FieldSuggestion[];
}

/** The pills of a list, and the line where the next is typed. */
class MultiSelect {
    values: unknown[];
    /** The pill of each value. */
    elements: HTMLElement[] = [];
    readonly inputEl: HTMLDivElement;
    readonly containerEl: HTMLElement;
    private readonly ctx: PropertyRenderContext;
    private readonly options: MultiSelectOptions;

    constructor(el: HTMLElement, values: unknown[], ctx: PropertyRenderContext, options: MultiSelectOptions) {
        this.values = values;
        this.ctx = ctx;
        this.options = options;
        this.containerEl = el.createDiv('multi-select-container');
        this.inputEl = lineField('multi-select-input', ctx);
        this.containerEl.append(this.inputEl);
        this.containerEl.addEventListener('click', evt => {
            if (evt.target === this.containerEl) this.focus();
        });
        this.inputEl.addEventListener('blur', () => this.add());
        this.inputEl.addEventListener('keydown', evt => this.onKey(evt));
        suggestIn(ctx.app, this.inputEl, {
            linksIn: ctx.sourcePath,
            find: () => {
                const has = new Set(this.values.map(textOf));
                return options.suggest().filter(({ value }) => !has.has(value));
            },
            choose: text => {
                this.inputEl.textContent = text;
                this.add();
                this.focus();
            },
        });
        this.renderValues();
    }

    /** Draws the pills again. */
    renderValues(): void {
        for (const el of this.elements) el.remove();
        this.elements = this.values.map((value, i) => this.pill(value, i));
        this.inputEl.before(...this.elements);
    }

    focus(at?: FieldFocus): void {
        focusText(this.inputEl, at);
    }

    private pill(value: unknown, index: number): HTMLElement {
        const text = textOf(value);
        const pill = createDiv({ cls: 'multi-select-pill', attr: { tabindex: '-1' } });
        const link = linkOf(text, this.ctx);
        const content = pill.createDiv('multi-select-pill-content');
        content.append(link ?? createSpan({ text }));
        const remove = pill.createDiv({ cls: 'multi-select-pill-remove-button', attr: { role: 'button', 'aria-label': `Remove ${text}` } });
        setIcon(remove, 'lucide-x');
        remove.addEventListener('mousedown', evt => evt.preventDefault());
        remove.addEventListener('click', () => {
            this.set(this.values.toSpliced(index, 1));
            this.focus();
        });
        pill.addEventListener('dblclick', () => this.edit(index));
        pill.addEventListener('keydown', evt => this.onPillKey(evt, index));
        return pill;
    }

    private set(values: unknown[]): void {
        this.values = values;
        this.renderValues();
        this.ctx.onChange(values);
    }

    /** Makes what is typed a value. Returns whether there was any. */
    private add(): boolean {
        const text = this.options.clean(this.inputEl.textContent ?? '');
        this.inputEl.empty();
        if (!text) return false;
        if (!this.values.some(value => textOf(value) === text)) this.set([...this.values, text]);
        return true;
    }

    /** Takes the value at `index` out of the list, to be typed again. */
    private edit(index: number): void {
        const text = textOf(this.values[index]);
        this.add();
        this.set(this.values.toSpliced(index, 1));
        this.inputEl.textContent = text;
        this.focus();
    }

    private onKey(evt: KeyboardEvent): void {
        if (evt.defaultPrevented || evt.isComposing) return;
        const empty = !this.inputEl.textContent;
        if (evt.key === 'Enter' || evt.key === ',') {
            evt.preventDefault();
            if (!this.add() && evt.key === 'Enter') this.ctx.blur();
        } else if (empty && (evt.key === 'Backspace' || evt.key === 'ArrowLeft') && !evt.ctrlKey && !evt.metaKey && this.elements.length) {
            evt.preventDefault();
            this.elements.at(-1)?.focus();
        }
    }

    private onPillKey(evt: KeyboardEvent, index: number): void {
        if (evt.ctrlKey || evt.metaKey || evt.altKey) return;
        const to = (next: number) => {
            const el = this.elements[next];
            if (el) el.focus();
            else if (next >= 0) this.focus('start');
        };
        if (evt.key === 'ArrowLeft') to(index - 1);
        else if (evt.key === 'ArrowRight') to(index + 1);
        else if (evt.key === 'Enter') this.edit(index);
        else if (evt.key === 'Backspace' || evt.key === 'Delete') {
            this.set(this.values.toSpliced(index, 1));
            to(evt.key === 'Delete' ? index : Math.max(0, index - 1));
        } else return;
        evt.preventDefault();
        evt.stopPropagation();
    }
}

/** An `<input>` of the kind a value calls for. `read` gives its value, or undefined while it holds none that is whole. */
function inputField(
    { type, input, cls }: { type: string; input: string; cls: string },
    el: HTMLElement,
    text: string,
    ctx: PropertyRenderContext,
    read: (input: HTMLInputElement) => unknown,
): PropertyField & { inputEl: HTMLInputElement } {
    const inputEl = el.createEl('input', { cls: `metadata-input ${cls}`, type: input, attr: { 'aria-label': ctx.key } });
    inputEl.value = text;
    inputEl.addEventListener('input', () => {
        const value = read(inputEl);
        if (value !== undefined) ctx.onChange(value, true);
    });
    inputEl.addEventListener('keydown', evt => {
        if (evt.key !== 'Enter' || evt.defaultPrevented) return;
        evt.preventDefault();
        ctx.blur();
    });
    return { type, inputEl, focus: at => focusText(inputEl, at) };
}

function checkbox(el: HTMLElement, value: unknown, ctx: PropertyRenderContext): PropertyField {
    const box = el.createEl('input', {
        cls: 'metadata-input-checkbox',
        type: 'checkbox',
        attr: { 'data-indeterminate': String(typeof value !== 'boolean'), 'aria-label': ctx.key },
    });
    box.checked = value === true;
    box.indeterminate = typeof value !== 'boolean';
    box.addEventListener('change', () => {
        box.setAttribute('data-indeterminate', 'false');
        ctx.onChange(box.checked);
    });
    box.addEventListener('keydown', evt => {
        if (evt.key !== 'Enter') return;
        evt.preventDefault();
        ctx.blur();
    });
    return { type: 'checkbox', focus: () => box.focus() };
}

const isNone = (value: unknown): value is null | undefined => value === null || value === undefined;
const isScalar = (value: unknown): boolean => isNone(value) || typeof value !== 'object';
const isTextOr =
    (pattern: RegExp) =>
    (value: unknown): boolean =>
        isNone(value) || value === '' || (typeof value === 'string' && pattern.test(value));
const isList = (value: unknown): boolean => isNone(value) || typeof value === 'string' || (Array.isArray(value) && value.every(isScalar));

const DATETIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?$/;

/** `value`, a date and time, as a datetime-local field holds it: without its seconds when they are zero. */
function localDatetime(value: unknown): string {
    const [, date = '', time = '', seconds = '00'] = DATETIME.exec(textOf(value)) ?? [];
    return date && `${date}T${time}${seconds === '00' ? '' : `:${seconds}`}`;
}

/** The widgets of the property types Help names, plus `unknown` for values no type fits. */
export function propertyWidgets(): Record<string, PropertyWidget> {
    const list = (type: string, icon: string, label: string): PropertyWidget => ({
        type,
        icon,
        name: () => label,
        validate: isList,
        render: (el, value, ctx) => new ListField(type, el, value, ctx),
    });
    return {
        text: {
            type: 'text',
            icon: 'lucide-text',
            name: () => 'Text',
            validate: value => isNone(value) || typeof value === 'string',
            render: (el, value, ctx) => new TextField(el, value, ctx),
        },
        multitext: list('multitext', 'lucide-list', 'List'),
        number: {
            type: 'number',
            icon: 'lucide-binary',
            name: () => 'Number',
            validate: value => isNone(value) || typeof value === 'number',
            render: (el, value, ctx) => {
                const field = inputField({ type: 'number', input: 'number', cls: 'metadata-input-number' }, el, textOf(value), ctx, input =>
                    input.validity.badInput ? undefined : input.value === '' ? null : Number(input.value),
                );
                field.inputEl.step = 'any';
                return field;
            },
        },
        checkbox: {
            type: 'checkbox',
            icon: 'lucide-check-square',
            name: () => 'Checkbox',
            validate: value => isNone(value) || typeof value === 'boolean',
            render: checkbox,
        },
        date: {
            type: 'date',
            icon: 'lucide-calendar',
            name: () => 'Date',
            validate: isTextOr(/^\d{4}-\d{2}-\d{2}$/),
            render: (el, value, ctx) => inputField({ type: 'date', input: 'date', cls: 'metadata-input-text mod-date' }, el, textOf(value), ctx, input => input.value || null),
        },
        datetime: {
            type: 'datetime',
            icon: 'lucide-clock',
            name: () => 'Date & time',
            validate: isTextOr(DATETIME),
            render: (el, value, ctx) =>
                inputField({ type: 'datetime', input: 'datetime-local', cls: 'metadata-input-text mod-datetime' }, el, localDatetime(value), ctx, input =>
                    input.value ? (input.value.length === 16 ? `${input.value}:00` : input.value) : null,
                ),
        },
        aliases: list('aliases', 'lucide-forward', 'Aliases'),
        tags: list('tags', 'lucide-tags', 'Tags'),
        unknown: {
            type: 'unknown',
            icon: 'lucide-file-question',
            name: () => 'Unknown',
            validate: () => true,
            render: (el, value) => {
                const text = el.createDiv({ cls: 'metadata-property-value-item mod-unknown', text: isNone(value) ? 'null' : textOf(value), attr: { tabindex: '-1' } });
                return { type: 'unknown', focus: () => text.focus() };
            },
        },
    };
}

/** `value` as `type` holds it, or `value` itself when that would lose something. */
export function convertValue(value: unknown, type: string): unknown {
    if (isNone(value) || value === '') return null;
    const list = Array.isArray(value);
    if (type === 'multitext') return list ? value : [value];
    const one: unknown = list ? (value.length === 1 ? value[0] : value) : value;
    if (typeof one === 'object') return value;
    const text = textOf(one);
    if (type === 'text') return text;
    if (type === 'number' && text.trim() && Number.isFinite(Number(text))) return Number(text);
    if (type === 'checkbox' && /^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
    if (type === 'date') return DATETIME.exec(text)?.[1] ?? value;
    if (type === 'datetime' && /^\d{4}-\d{2}-\d{2}$/.test(text)) return `${text}T00:00:00`;
    return value;
}

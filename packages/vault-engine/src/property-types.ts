// Property types (Help: Properties): one type per property name across the vault. A type someone set is kept in the
// vault's types.json; any other follows from the values notes hold.

import type { App } from './app.ts';
import { Events } from './events.ts';
import { propertyWidgets, type PropertyWidget } from './property-fields.ts';
import { isRecord } from './util.ts';

/** A property name with its type, as plugins read it from the property type registry. */
export interface PropertyInfo {
    name: string;
    type: string;
    count?: number;
}

/** The types of the properties the app itself reads. They can't be changed. */
const FIXED: Record<string, string> = { aliases: 'aliases', cssclasses: 'multitext', tags: 'tags' };

/** Whether the type of property `name` is the app's own to say. */
export const hasFixedType = (name: string): boolean => name.toLowerCase() in FIXED;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** The type a property's value suggests; `unknown` for a value no type fits. */
function inferPropertyType(key: string, value: unknown): string {
    const fixed = FIXED[key.toLowerCase()];
    if (fixed) return fixed;
    if (Array.isArray(value)) return value.some(isRecord) ? 'unknown' : 'multitext';
    if (typeof value === 'number') return 'number';
    if (typeof value === 'boolean') return 'checkbox';
    if (typeof value === 'string' && DATETIME.test(value)) return 'datetime';
    if (typeof value === 'string' && DATE.test(value)) return 'date';
    return isRecord(value) ? 'unknown' : 'text';
}

/** The types in `json`, the text of a types.json: `{"types": {"name": "type"}}`. */
function parseTypes(json: string | null): Record<string, PropertyInfo> {
    let read: unknown = null;
    try {
        read = json === null ? null : JSON.parse(json);
    } catch {
        // An unreadable file sets no types.
    }
    const types = isRecord(read) && isRecord(read['types']) ? read['types'] : {};
    const found: Record<string, PropertyInfo> = {};
    for (const [name, type] of Object.entries(types)) if (typeof type === 'string') found[name.toLowerCase()] = { name, type };
    return found;
}

/** The vault's property types. Names are compared lowercased. */
export class MetadataTypeManager extends Events {
    /** Types set by name (lowercased). */
    types: Record<string, PropertyInfo> = {};
    /** The widget of each type, by type name. */
    registeredTypeWidgets: Record<string, PropertyWidget> = propertyWidgets();
    private readonly app: App;
    /** What getAllProperties gives, until a note or type changes. */
    private all: Record<string, PropertyInfo> | null = null;
    /** Done when types.json has every type set so far. */
    private saved: Promise<void> = Promise.resolve();
    /** Whether a write that has not started will hold the types set now. */
    private saving = false;

    constructor(app: App) {
        super();
        this.app = app;
        const forget = () => {
            this.all = null;
        };
        app.metadataCache.on('changed', forget);
        app.metadataCache.on('deleted', forget);
        app.metadataCache.on('initialized', forget);
    }

    private get path(): string {
        return `${this.app.vault.configDir}/types.json`;
    }

    /** Reads types.json. */
    async load(): Promise<void> {
        const { adapter } = this.app.vault;
        this.all = null;
        this.types = parseTypes((await adapter.exists(this.path)) ? await adapter.read(this.path) : null);
    }

    /** Every property in the vault by lowercased name, as getAllProperties gives it. */
    get properties(): Record<string, PropertyInfo> {
        return this.getAllProperties();
    }

    /** The type set for property `name` (any case), or null when none was set. */
    getAssignedWidget(name: string): string | null {
        const key = name.toLowerCase();
        return FIXED[key] ?? this.types[key]?.type ?? null;
    }

    getAssignedType(name: string): string | null {
        return this.getAssignedWidget(name);
    }

    /** The widget of `type`; the `unknown` widget for a type with none. */
    getWidget(type: string): PropertyWidget {
        const widget = this.registeredTypeWidgets[type] ?? this.registeredTypeWidgets['unknown'] ?? propertyWidgets()['unknown'];
        if (!widget) throw new Error(`There is no widget for the property type ${type}.`);
        return widget;
    }

    /** The widget `value` suggests for property `key` (inferred) and the one its type calls for (expected). */
    getTypeInfo({ key, value }: { key: string; value: unknown }): { inferred: PropertyWidget; expected: PropertyWidget } {
        const type = inferPropertyType(key, value);
        const expected = this.getAssignedWidget(key) ?? (value === null || value === undefined ? this.getPropertyInfo(key).type : type);
        return { inferred: this.getWidget(type), expected: this.getWidget(expected) };
    }

    /** Every property used in the vault's front matter, by lowercased name, with its type and how many notes use it. */
    getAllProperties(): Record<string, PropertyInfo> {
        return (this.all ??= this.readAll());
    }

    private readAll(): Record<string, PropertyInfo> {
        const out: Record<string, PropertyInfo> = {};
        for (const file of this.app.vault.getMarkdownFiles()) {
            const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
            if (!fm) continue;
            for (const [name, value] of Object.entries(fm)) {
                const key = name.toLowerCase();
                const known = out[key];
                if (known) known.count = (known.count ?? 0) + 1;
                else out[key] = { name, type: this.getAssignedWidget(name) ?? inferPropertyType(name, value), count: 1 };
            }
        }
        return out;
    }

    /** The property `name` (any case) with its type; a property no note uses is `text` unless a type was set. */
    getPropertyInfo(name: string): PropertyInfo {
        const key = name.toLowerCase();
        return this.getAllProperties()[key] ?? this.types[key] ?? { name, type: inferPropertyType(name, undefined) };
    }

    /** Sets the type of property `name` for the whole vault; done when types.json has it. */
    setType(name: string, type: string): Promise<void> {
        this.types[name.toLowerCase()] = { name, type };
        this.all = null;
        this.trigger('changed', name);
        if (!this.saving) {
            this.saving = true;
            const save = () => this.save();
            this.saved = this.saved.then(save, save);
        }
        return this.saved;
    }

    private async save(): Promise<void> {
        this.saving = false;
        const types = Object.fromEntries(Object.values(this.types).map(info => [info.name, info.type]));
        await this.app.vault.adapter.write(this.path, JSON.stringify({ types }, null, 2));
    }
}

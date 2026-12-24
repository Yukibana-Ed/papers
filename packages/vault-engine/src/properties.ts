// A note's properties (its YAML front matter) as the list at the top of the note, in live preview and the reading view.
// The element classes are the ones plugins and themes select.

import { parse as parseYamlText } from 'yaml';
import type { App } from './app.ts';
import { setIcon } from './icons.ts';
import { FRONT_MATTER, isRecord, parseLinktext } from './util.ts';

type PropertyType = 'aliases' | 'checkbox' | 'date' | 'datetime' | 'multitext' | 'number' | 'tags' | 'text';

const ICONS: Record<PropertyType, string> = {
    aliases: 'lucide-forward',
    checkbox: 'lucide-check-square',
    date: 'lucide-calendar',
    datetime: 'lucide-clock',
    multitext: 'lucide-list',
    number: 'lucide-binary',
    tags: 'lucide-tags',
    text: 'lucide-text',
};

/** The properties `text`'s front matter holds, or null when there are none to show: no front matter, none closed, or not a list of names and values. */
export function frontMatterValues(text: string): Record<string, unknown> | null {
    const yaml = FRONT_MATTER.exec(text)?.[1];
    if (!yaml) return null;
    try {
        const values: unknown = parseYamlText(yaml);
        return isRecord(values) && !Array.isArray(values) && Object.keys(values).length ? values : null;
    } catch {
        return null;
    }
}

function typeOf(key: string, value: unknown): PropertyType {
    if (/^tags?$/i.test(key)) return 'tags';
    if (/^alias(?:es)?$/i.test(key)) return 'aliases';
    if (Array.isArray(value)) return 'multitext';
    if (typeof value === 'boolean') return 'checkbox';
    if (typeof value === 'number') return 'number';
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return 'date';
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return 'datetime';
    return 'text';
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : value === null || value === undefined ? '' : JSON.stringify(value));

/** Writes one value: a wikilink or URL as a link, anything else as text. */
function writeValue(app: App, el: HTMLElement, value: unknown, path: string): void {
    const text = textOf(value);
    const link = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(text);
    if (link) {
        const target = link[1] ?? '';
        const a = el.createEl('a', { cls: 'metadata-link-inner internal-link', text: link[2] ?? target, href: target, attr: { 'data-href': target } });
        a.toggleClass('is-unresolved', !app.metadataCache.getFirstLinkpathDest(parseLinktext(target).path, path));
    } else if (/^https?:\/\/\S+$/.test(text)) {
        el.createEl('a', { cls: 'metadata-link-inner external-link', text, href: text, attr: { target: '_blank', rel: 'noopener nofollow' } });
    } else el.appendText(text);
}

/**
 * Draws the properties of the front matter in `text` into `el`; nothing when it has none. `onCheck` is told when a checkbox
 * property is ticked or cleared; without it the checkboxes are off.
 */
export function renderProperties(app: App, text: string, el: HTMLElement, path: string, onCheck?: (change: { key: string; checked: boolean }) => void): void {
    const values = frontMatterValues(text);
    if (!values) return;
    const container = el.createDiv({ cls: 'metadata-container', attr: { 'data-property-count': String(Object.keys(values).length) } });
    container.createDiv('metadata-properties-heading').createDiv({ cls: 'metadata-properties-title', text: 'Properties' });
    const list = container.createDiv('metadata-content').createDiv('metadata-properties');
    for (const [key, value] of Object.entries(values)) {
        const type = typeOf(key, value);
        const row = list.createDiv({ cls: 'metadata-property', attr: { 'data-property-key': key, 'data-property-type': type } });
        const name = row.createDiv('metadata-property-key');
        setIcon(name.createSpan('metadata-property-icon'), ICONS[type]);
        name.createSpan({ cls: 'metadata-property-key-input', text: key });
        const cell = row.createDiv('metadata-property-value');
        if (type === 'checkbox') {
            const box = cell.createEl('input', { cls: 'metadata-input-checkbox', type: 'checkbox' });
            box.checked = value === true;
            box.disabled = !onCheck;
            box.addEventListener('change', () => onCheck?.({ key, checked: box.checked }));
        } else if (type === 'tags' || type === 'aliases' || type === 'multitext') {
            const pills = cell.createDiv('multi-select-container');
            const items = Array.isArray(value) ? value : type === 'tags' ? textOf(value).split(/[\s,]+/) : [value];
            for (const item of items) {
                if (!textOf(item)) continue;
                writeValue(app, pills.createDiv('multi-select-pill').createDiv('multi-select-pill-content'), item, path);
            }
        } else writeValue(app, cell.createDiv(`metadata-input-${type === 'number' ? 'number' : 'longtext'}`), value, path);
    }
}

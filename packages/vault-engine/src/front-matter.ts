// A note's properties as text: reads the YAML front matter, and changes one property while the rest keeps its words,
// order and comments. A front matter here is the note's text from its first `---` to its closing one, without the line
// break after that, or '' for a note that has none.

import type { Text } from '@codemirror/state';
import { type Document, isMap, isNode, isScalar, type Pair, parseDocument } from 'yaml';
import { isRecord, stringifyYaml } from './util.ts';

/** A property: its name and value. */
export interface Property {
    readonly key: string;
    readonly value: unknown;
}

/** The front matter `doc` starts with, or ''. */
export function frontMatterOf(doc: Text): string {
    if (doc.line(1).text !== '---') return '';
    for (let n = 2; n <= doc.lines; n++) {
        const line = doc.line(n);
        if (/^---[ \t]*$/.test(line.text)) return doc.sliceString(0, line.to);
    }
    return '';
}

/** The YAML between the fences of `frontMatter`, without its last line break. */
const yamlOf = (frontMatter: string): string => frontMatter.slice(4, Math.max(4, frontMatter.lastIndexOf('\n')));

/** The front matter that holds `yaml`. Requires: `yaml` does not end in a line break. */
const frontMatterWith = (yaml: string): string => (yaml.trim() ? `---\n${yaml}\n---` : '');

/** The front matter that holds `properties`, each once. */
const written = (properties: readonly Property[]): string =>
    frontMatterWith(properties.length ? stringifyYaml(new Map(properties.map(({ key, value }) => [key, value]))).trimEnd() : '');

interface Parsed {
    readonly properties: Property[];
    /** The properties' nodes, where each stands on lines of its own; null for YAML written as JSON. */
    readonly pairs: { readonly key: string; readonly from: number; readonly keyTo: number; readonly to: number }[] | null;
}

/** The values of `document`, or null when it refers to what it does not hold. */
function valuesOf(document: Document): unknown {
    try {
        return document.toJS({ mapAsMap: true });
    } catch {
        return null;
    }
}

function parse(yaml: string): Parsed | null {
    const document = parseDocument(yaml);
    if (document.errors.length) return null;
    const { contents } = document;
    if (contents === null || (isScalar(contents) && contents.value === null)) return { properties: [], pairs: [] };
    const values = valuesOf(document);
    if (!isMap(contents) || !(values instanceof Map)) return null;
    const properties = [...values].map(([key, value]) => ({ key: String(key), value: plain(value) }));
    const places = contents.items.map(placeOf);
    const pairs = contents.flow ? null : places.filter(place => place !== null);
    return { properties, pairs: pairs?.length === properties.length ? pairs : null };
}

/** `value` with records for its maps. */
function plain(value: unknown): unknown {
    if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), plain(v)]));
    return Array.isArray(value) ? value.map(plain) : value;
}

function placeOf({ key, value }: Pair): { key: string; from: number; keyTo: number; to: number } | null {
    if (!isScalar(key) || !key.range) return null;
    const [from, keyTo] = key.range;
    return { key: String(key.value), from, keyTo, to: isNode(value) && value.range ? value.range[1] : keyTo };
}

/** The properties of `frontMatter` in their order, or null when it is not a list of names, each once, and values. */
export function propertiesOf(frontMatter: string): Property[] | null {
    return parse(yamlOf(frontMatter))?.properties ?? null;
}

/** Whether two property values are the same. */
export function sameValue(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
    if (!isRecord(a) || !isRecord(b) || Array.isArray(a) || Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => k in b && sameValue(a[k], b[k]));
}

/** `yaml` with the text from `from` to `to` replaced, as a front matter, if that holds `expected`; else `expected` written anew. */
function replaced(yaml: string, from: number, to: number, insert: string, expected: readonly Property[]): string {
    const next = yaml.slice(0, from) + insert + yaml.slice(to);
    const read = parse(next)?.properties;
    return read?.length === expected.length && read.every(({ key, value }, i) => key === expected[i]?.key && sameValue(value, expected[i].value))
        ? frontMatterWith(next)
        : written(expected);
}

/** `key` with `value`, as a line or more of YAML. */
const lineOf = (key: string, value: unknown): string => stringifyYaml({ [key]: value }).trimEnd();

/** `frontMatter` with property `key` set to `value`, last if it is new. Requires: `frontMatter` is '' or holds properties. */
export function withProperty(frontMatter: string, key: string, value: unknown): string {
    const yaml = yamlOf(frontMatter);
    const parsed = parse(yaml);
    if (!parsed) return frontMatter;
    const at = parsed.properties.findIndex(p => p.key === key);
    const expected = at < 0 ? [...parsed.properties, { key, value }] : parsed.properties.with(at, { key, value });
    if (!parsed.pairs) return written(expected);
    const place = parsed.pairs[at];
    if (!place) {
        const end = yaml.trimEnd().length;
        return replaced(yaml, end, end, `${end ? '\n' : ''}${lineOf(key, value)}`, expected);
    }
    // A list's place ends after its last line break.
    const old = yaml.slice(place.keyTo, place.to);
    const to = place.to - (old.length - old.trimEnd().length);
    return replaced(yaml, place.keyTo, Math.max(place.keyTo, to), lineOf('k', value).slice(1), expected);
}

/** `frontMatter` without the properties named `keys`; '' when none is left. Requires: as `withProperty`. */
export function withoutProperties(frontMatter: string, keys: readonly string[]): string {
    return keys.reduce((text, key) => {
        const yaml = yamlOf(text);
        const parsed = parse(yaml);
        const at = parsed?.properties.findIndex(p => p.key === key) ?? -1;
        if (!parsed || at < 0) return text;
        const expected = parsed.properties.toSpliced(at, 1);
        const place = parsed.pairs?.[at];
        if (!place || !expected.length) return written(expected);
        const last = place.from + yaml.slice(place.from, place.to).trimEnd().length;
        const lineEnd = yaml.indexOf('\n', last);
        const from = lineEnd < 0 ? Math.max(0, place.from - 1) : place.from;
        return replaced(yaml, from, lineEnd < 0 ? yaml.length : lineEnd + 1, '', expected);
    }, frontMatter);
}

/** `frontMatter` with the property `key` named `name`. Requires: as `withProperty`; no property is named `name`. */
export function withRenamedProperty(frontMatter: string, key: string, name: string): string {
    const yaml = yamlOf(frontMatter);
    const parsed = parse(yaml);
    const at = parsed?.properties.findIndex(p => p.key === key) ?? -1;
    const old = parsed?.properties[at];
    if (!parsed || !old) return frontMatter;
    const expected = parsed.properties.with(at, { key: name, value: old.value });
    const place = parsed.pairs?.[at];
    return place ? replaced(yaml, place.from, place.keyTo, lineOf(name, null).replace(/:$/, ''), expected) : written(expected);
}

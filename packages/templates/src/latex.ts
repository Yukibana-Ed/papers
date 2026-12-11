import { untargz } from './archive.ts';
import { TemplateError, type Template } from './template.ts';

/** The kinds of document the New paper page groups LaTeX class templates by, in its order. */
export const LATEX_KINDS = ['thesis', 'paper', 'report', 'presentation', 'poster', 'cv', 'letter', 'book', 'exam', 'notes'] as const;
export type LatexKind = (typeof LATEX_KINDS)[number];

/** CTAN's catalogue topics, as TeX Live lists them for each package, and the kind each makes a class. */
export const LATEX_TOPIC_KINDS: Readonly<Record<string, LatexKind>> = {
    dissertation: 'thesis',
    journalpub: 'paper',
    confproc: 'paper',
    'report-like': 'report',
    presentation: 'presentation',
    poster: 'poster',
    cv: 'cv',
    letter: 'letter',
    'book-pub': 'book',
    exam: 'exam',
    exercise: 'exam',
    notes: 'notes',
};

/** A document class of TeX Live with the template its authors ship (in its documentation or sources), as the New paper
 *  page lists it. */
export interface LatexTemplate {
    /** The TeX Live package. */
    readonly name: string;
    /** The class the template's `\documentclass` names. */
    readonly class: string;
    readonly description: string;
    /** CTAN's licence keys, such as `lppl1.3c`. */
    readonly licence: string;
    /** The package's own version, or `''`. */
    readonly version: string;
    readonly kinds: readonly LatexKind[];
    /** `pdflatex`, `xelatex` or `lualatex`. */
    readonly engine: string;
    /** The template's root file, inside its archive. */
    readonly root: string;
    /** Its `\title{…}` text when that is plain, so that a new paper's title replaces it. */
    readonly title: string;
    /** The archive (`.tar.gz`) with the template's files, relative to the catalog's folder. */
    readonly archive: string;
    readonly files: number;
}

/** LaTeX class templates from TeX Live, made by `scripts/latex-catalog.ts`. */
export interface LatexCatalog {
    readonly version: 1;
    /** The TeX Live year the classes were taken from. */
    readonly texlive: string;
    readonly generated: number;
    readonly templates: readonly LatexTemplate[];
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** A catalog as `scripts/latex-catalog.ts` wrote it (read back from JSON). Throws `TemplateError` when it is not one. */
export function parseLatexCatalog(json: unknown): LatexCatalog {
    if (!isRecord(json) || json['version'] !== 1 || typeof json['texlive'] !== 'string' || !Array.isArray(json['templates'])) {
        throw new TemplateError('The LaTeX catalog: unsupported version');
    }
    const templates = (json['templates'] as unknown[]).filter(
        (t): t is LatexTemplate => isRecord(t) && typeof t['name'] === 'string' && typeof t['root'] === 'string' && typeof t['archive'] === 'string' && Array.isArray(t['kinds']),
    );
    return { version: 1, texlive: json['texlive'], generated: typeof json['generated'] === 'number' ? json['generated'] : 0, templates };
}

/** The LaTeX catalog at `url` (`/catalog/latex.json` on the app). */
export async function loadLatexCatalog(url: string, f: typeof fetch = fetch): Promise<LatexCatalog> {
    const r = await f(url);
    if (!r.ok) throw new TemplateError(`The LaTeX catalog: the server answered ${r.status}`);
    return parseLatexCatalog(await r.json());
}

/** The templates of `catalog` under `kind` (all for `null`) matching every word of `query` in their package, class or
 *  description, in catalog order. */
export function searchLatex(catalog: LatexCatalog, kind: LatexKind | null, query: string): LatexTemplate[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return catalog.templates.filter(t => {
        if (kind !== null && !t.kinds.includes(kind)) return false;
        const hay = `${t.name} ${t.class} ${t.description}`.toLowerCase();
        return words.every(w => hay.includes(w));
    });
}

/** `t` as a template, its files from its archive in `folder` (the catalog's folder, ending in `/`). */
export async function latexTemplate(t: LatexTemplate, folder: string, f: typeof fetch = fetch): Promise<Template> {
    const r = await f(`${folder}${t.archive}`);
    if (!r.ok) throw new TemplateError(`${t.name}: the server answered ${r.status}`);
    const files = await untargz(new Uint8Array(await r.arrayBuffer()));
    if (!files.has(t.root)) throw new TemplateError(`${t.name}: its root file is missing`);
    return {
        info: {
            name: t.name,
            description: t.description,
            category: t.kinds[0] ?? 'paper',
            format: 'latex',
            engine: t.engine,
            root: t.root,
            licence: t.licence,
            fields: t.title ? { title: { text: t.title } } : {},
            seeAlso: [],
        },
        files,
        origin: `TeX Live ${t.name}${t.version ? ` ${t.version}` : ''}`,
    };
}

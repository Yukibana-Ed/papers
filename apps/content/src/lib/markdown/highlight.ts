import type { HighlighterCore } from 'shiki/core';

/** A stretch of highlighted code: its length and the classes that colour it (`hl-keyword`, …), none for plain text. */
interface Run {
    readonly length: number;
    readonly classes: string;
}

const THEME = 'yk';
const ITALIC = 1;
const BOLD = 2;
let highlighter: Promise<HighlighterCore> | null = null;
const cache = new Map<string, readonly Run[] | null>();

/** The one highlighter, made on first use: Shiki with its JavaScript regex engine (no WebAssembly, no eval) and a theme
 *  whose colours are CSS variables, which the `hl-*` classes map to the design system's code tokens. */
function load(): Promise<HighlighterCore> {
    highlighter ??= (async () => {
        const [{ createHighlighterCore, createCssVariablesTheme }, { createJavaScriptRegexEngine }] = await Promise.all([import('shiki/core'), import('shiki/engine/javascript')]);
        const theme = createCssVariablesTheme({ name: THEME, variablePrefix: '--hl-', fontStyle: true });
        return createHighlighterCore({ themes: [theme], langs: [], engine: createJavaScriptRegexEngine({ forgiving: true }) });
    })();
    return highlighter;
}

async function runsOf(code: string, info: string): Promise<readonly Run[] | null> {
    const name = info.toLowerCase();
    const { bundledLanguagesInfo } = await import('shiki/langs');
    const lang = bundledLanguagesInfo.find(l => l.id === name || (l.aliases ?? []).includes(name));
    if (lang === undefined) return null;
    try {
        const hl = await load();
        if (!hl.getLoadedLanguages().includes(lang.id)) await hl.loadLanguage(await lang.import());
        const lines = hl.codeToTokensBase(code, { lang: lang.id, theme: THEME, tokenizeTimeLimit: 0, tokenizeMaxLineLength: 1000 });
        const runs: Run[] = [];
        lines.forEach((line, i) => {
            if (i > 0) runs.push({ length: 1, classes: '' });
            for (const token of line) {
                const kind = /--hl-token-([a-z-]+)/.exec(token.color ?? '')?.[1];
                const style = token.fontStyle ?? 0;
                const classes = [kind === undefined ? '' : `hl-${kind}`, style & ITALIC ? 'hl-i' : '', style & BOLD ? 'hl-b' : ''].filter(c => c !== '').join(' ');
                runs.push({ length: token.content.length, classes });
            }
        });
        return runs;
    } catch {
        return null;
    }
}

/** Replaces `code`'s text with spans of the same text coloured as `runs` say. Text only, never HTML. */
function paint(code: HTMLElement, text: string, runs: readonly Run[]): void {
    let at = 0;
    code.replaceChildren(
        ...runs.map(run => {
            const part = text.slice(at, (at += run.length));
            if (run.classes === '') return document.createTextNode(part);
            const span = document.createElement('span');
            span.className = run.classes;
            span.textContent = part;
            return span;
        }),
    );
}

const languageOf = (code: HTMLElement): string => /(?:^|\s)language-(\S+)/.exec(code.className)?.[1] ?? '';

/** Highlights, at once, every code block under `root` whose highlighting is already known (`pre > code.language-*`),
 *  and returns whether any other block has a language to highlight (`highlightLater` does those). */
export function highlightKnown(root: HTMLElement): boolean {
    let more = false;
    for (const code of root.querySelectorAll<HTMLElement>('pre > code[class*="language-"]')) {
        const text = code.textContent ?? '';
        const key = `${languageOf(code)}\n${text}`;
        const runs = cache.get(key);
        if (runs === undefined) more = true;
        else if (runs !== null) paint(code, text, runs);
    }
    return more;
}

/** Highlights every code block under `root` with a language, loading Shiki and the languages as needed. A block whose
 *  text changed meanwhile is left alone. Resolves once all are done. */
export async function highlightLater(root: HTMLElement): Promise<void> {
    await Promise.all(
        [...root.querySelectorAll<HTMLElement>('pre > code[class*="language-"]')].map(async code => {
            const text = code.textContent ?? '';
            const key = `${languageOf(code)}\n${text}`;
            let runs = cache.get(key);
            if (runs === undefined) {
                runs = await runsOf(text, languageOf(code));
                if (cache.size > 500) cache.clear();
                cache.set(key, runs);
            }
            if (runs !== null && code.textContent === text && code.childElementCount === 0) paint(code, text, runs);
        }),
    );
}

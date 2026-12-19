// Fuzzy and simple search, as Obsidian's quick switcher and plugins' suggesters use them.

/** Obsidian's SearchResult: a score (higher is better, at most 0) and the matched ranges. */
export interface SearchResult {
    score: number;
    matches: [number, number][];
}

/** A matcher for `query`'s characters in order, anywhere in the text, ignoring case and spaces in the query. */
export function prepareFuzzySearch(query: string): (text: string) => SearchResult | null {
    const q = query.toLowerCase().replace(/\s+/g, '');
    return (text: string) => {
        if (q.length === 0) return { score: 0, matches: [] };
        const t = text.toLowerCase();
        const matches: [number, number][] = [];
        let from = 0;
        let score = 0;
        for (const ch of q) {
            const i = t.indexOf(ch, from);
            if (i === -1) return null;
            const last = matches[matches.length - 1];
            if (last && last[1] === i) last[1] = i + 1;
            else {
                matches.push([i, i + 1]);
                score -= i - from + (matches.length > 1 ? 1 : 0);
            }
            from = i + 1;
        }
        score -= (t.length - from) * 0.01;
        return { score, matches };
    };
}

/** A matcher for every space-separated word of `query` as a substring, ignoring case. */
export function prepareSimpleSearch(query: string): (text: string) => SearchResult | null {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (text: string) => {
        const t = text.toLowerCase();
        const matches: [number, number][] = [];
        let score = 0;
        for (const w of words) {
            const i = t.indexOf(w);
            if (i === -1) return null;
            matches.push([i, i + w.length]);
            score -= i;
        }
        matches.sort((a, b) => a[0] - b[0]);
        return { score, matches };
    };
}

/** Runs a prepared search on `text`. */
export function fuzzySearch(q: { query: string; fuzzy?: unknown[] } | ((text: string) => SearchResult | null), text: string): SearchResult | null {
    if (typeof q === 'function') return q(text);
    return prepareFuzzySearch(q.query)(text);
}

/** Sorts results with a `match` by score, best first. */
export function sortSearchResults(results: { match: SearchResult }[]): void {
    results.sort((a, b) => b.match.score - a.match.score);
}

/** Writes `text` into `el` with the matched ranges in `span.suggestion-highlight`. */
export function renderMatches(el: HTMLElement | DocumentFragment, text: string, matches: [number, number][] | null, offset = 0): void {
    let at = 0;
    for (const [s0, e0] of matches ?? []) {
        const s = s0 + offset;
        const e = e0 + offset;
        if (s < at || s >= text.length) continue;
        if (s > at) el.appendChild(document.createTextNode(text.slice(at, s)));
        const span = document.createElement('span');
        span.className = 'suggestion-highlight';
        span.textContent = text.slice(s, Math.min(e, text.length));
        el.appendChild(span);
        at = Math.min(e, text.length);
    }
    if (at < text.length) el.appendChild(document.createTextNode(text.slice(at)));
}

/** Writes `text` into `el` with `result`'s matches highlighted. */
export function renderResults(el: HTMLElement, text: string, result: SearchResult, offset?: number): void {
    renderMatches(el, text, result.matches, offset);
}

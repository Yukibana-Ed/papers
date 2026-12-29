// The libraries Obsidian offers plugins through loaders: Mermaid (MIT), PDF.js (Apache-2.0) and Prism (MIT), each
// fetched when a plugin or a note first needs it, and kept as the global plugins read after the loader resolves.
// Maths is KaTeX (see render.ts), so MathJax's loader has nothing to load; Pixi is not here.

type Mermaid = typeof import('mermaid').default;
type PdfJs = typeof import('pdfjs-dist');

declare global {
    interface Window {
        mermaid?: Mermaid;
        pdfjsLib?: PdfJs;
    }
}

/** Runs `load` once; a load that failed (offline, say) is tried again next time. */
function once<T>(load: () => Promise<T>): () => Promise<T> {
    let loading: Promise<T> | null = null;
    return () => {
        loading ??= load().catch((e: unknown) => {
            loading = null;
            throw e;
        });
        return loading;
    };
}

/** Mermaid, also as `window.mermaid`; diagrams run no scripts and open no links of their own (`strict`). */
export const loadMermaid = once(async () => {
    const { default: mermaid } = await import('mermaid');
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: document.body.hasClass('theme-dark') ? 'dark' : 'default' });
    window.mermaid = mermaid;
    return mermaid;
});

/** PDF.js with its worker, also as `window.pdfjsLib`. */
export const loadPdfJs = once(async () => {
    const pdfjs = await import('pdfjs-dist');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;
    window.pdfjsLib = pdfjs;
    return pdfjs;
});

/** Prism with the grammars of prism-languages.ts, also as `window.Prism`; it highlights only what it is asked to. */
export const loadPrism = once(async () => {
    // Read by Prism as it loads: it would otherwise highlight the whole page at once.
    Object.assign(window, { Prism: { manual: true } });
    const { default: prism } = await import('prismjs');
    Object.assign(window, { Prism: prism });
    await import('./prism-languages.ts');
    return prism;
});

/** Nothing to load: `renderMath` typesets with KaTeX. */
export const loadMathJax = (): Promise<void> => Promise.resolve();

export const loadPixi = (): Promise<never> => Promise.reject(new Error('Pixi is not available in this engine.'));

let diagrams = 0;

/** Draws Mermaid `source` in `el`; when it does not parse, Mermaid's message in its place. */
export async function renderMermaid(source: string, el: HTMLElement): Promise<void> {
    const id = `mermaid-diagram-${++diagrams}`;
    try {
        const { svg } = await (await loadMermaid()).render(id, source);
        el.innerHTML = svg;
    } catch (e) {
        // Mermaid leaves its scratch element behind when a diagram fails.
        document.getElementById(`d${id}`)?.remove();
        el.createEl('pre', { cls: 'mermaid-error', text: e instanceof Error ? e.message : String(e) });
    }
}

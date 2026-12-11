// markdown-it-footnote ships no types, and @types/markdown-it-footnote types it against markdown-it's CommonJS
// declarations, which do not match the ESM ones this package imports.
declare module 'markdown-it-footnote' {
    import type { MarkdownIt } from 'markdown-it';

    /** Adds footnotes (`[^1]` and `[^1]: …`) to `md`. */
    export default function footnote(md: MarkdownIt): void;
}

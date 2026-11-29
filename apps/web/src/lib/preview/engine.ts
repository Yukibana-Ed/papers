/** The programs a document is built with. */
export type Engine = 'pdflatex' | 'xelatex' | 'lualatex' | 'typst';

const DECLARED = /^%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*(pdflatex|xelatex|lualatex)\s*$/i;
/** Packages that load only on LuaTeX, and Lua code in the document. */
const LUA_ONLY = /\\usepackage(\[[^\]]*\])?\{[^}]*\b(luacode|luatexbase|luaotfload|lua-ul|luacolor|lua-visual-debug)\b[^}]*\}|\\directlua\b|\\luaexec\b/;
/** Packages that need a Unicode engine. */
const UNICODE = /\\usepackage(\[[^\]]*\])?\{(fontspec|unicode-math|polyglossia)\}/;

/** The engine that builds the document whose root file is `root`, with the text `text`: Typst for a `.typ` file; the
 *  engine the file names in a `% !TEX program = <engine>` line among its first comment lines (the editors' convention);
 *  LuaLaTeX for a document that runs Lua or loads a package of LuaTeX's only; XeLaTeX for one that loads fontspec,
 *  unicode-math or polyglossia; pdfLaTeX, the fastest, for everything else. */
export function engineOf(root: string, text: string): Engine {
    if (root.endsWith('.typ')) return 'typst';
    for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '') continue;
        if (!trimmed.startsWith('%')) break;
        const declared = DECLARED.exec(trimmed);
        if (declared !== null) return (declared[1] ?? '').toLowerCase() as Engine;
    }
    if (LUA_ONLY.test(text)) return 'lualatex';
    return UNICODE.test(text) ? 'xelatex' : 'pdflatex';
}

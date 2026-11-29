// Records which TeX Live files our pdfTeX reads to load a document class or package (src/lib/tl-follows.json): the
// files a browser fetches together, ahead of the build, for a paper that names that class or package (src/lib/frame/
// tl-ahead.ts). Each is loaded once by the engine against a deployed TeX Live store, as a browser's build loads it, in
// a document with nothing in it, so the record holds what the loading reads and nothing that depends on a paper's
// text (the fonts it uses come when the engine asks).
//
//   node scripts/tl-follows.ts <content origin> [<out.json>]
//
// e.g. `node scripts/tl-follows.ts https://user-content-papers.yukibana.run`. Run it again for a new TeX Live
// snapshot, or to add a class or package to the lists below. A record that is out of date costs a request for a file
// no run reads, or leaves a file to be fetched when the engine reaches it; it never changes what a build makes.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Latex, RemoteTree } from '@yukibana/papers-tex-engine';
import { FORMAT_FILE, FORMAT_PATH } from '../src/lib/pdftex-assets.ts';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = '/texlive';

/** Classes recorded on their own. */
const CLASSES =
    'article report book letter beamer memoir scrartcl scrreprt scrbook amsart amsbook IEEEtran acmart llncs elsarticle revtex4-2 standalone exam moderncv tufte-handout'.split(
        ' ',
    );

/** Packages recorded as what they add to an article. */
const PACKAGES = [
    'amsmath amssymb amsthm amsfonts mathtools bm mathrsfs stmaryrd cancel physics bbm dsfont esint nicefrac units siunitx',
    'inputenc fontenc lmodern textcomp microtype babel csquotes times mathptmx helvet courier palatino newtxtext newtxmath libertine upquote',
    'graphicx xcolor color tikz pgfplots tikz-cd circuitikz pdfpages rotating lscape pdflscape wrapfig float caption subcaption subfig placeins afterpage',
    'booktabs tabularx array multirow longtable threeparttable colortbl makecell hhline dcolumn multicol',
    'hyperref url cleveref natbib cite doi orcidlink bookmark nameref varioref',
    'geometry fancyhdr setspace titlesec parskip indentfirst appendix authblk footmisc ragged2e changepage balance enumitem abstract titling tocloft tocbibind',
    'listings verbatim fancyvrb algorithm algorithmic algpseudocode algorithm2e tcolorbox mdframed framed soul ulem todonotes comment lipsum blindtext',
    'etoolbox xparse calc ifthen xstring xspace acronym nomencl makeidx imakeidx hyphenat subfiles import mhchem chemfig',
].flatMap(line => line.split(' '));

/** A document that only loads what its preamble names. */
const EMPTY = '\\begin{document}\\end{document}\n';
/** The least a bibliography needs. */
const CITING = '\\begin{document}x\\cite{a}\\bibliographystyle{STYLE}\\bibliography{refs}\\end{document}\n';

const store = new Map<string, Uint8Array>();
let origin = '';

/** The bytes the store has at `url` (a path from the content origin's assets), fetched once. */
function get(url: string): Uint8Array {
    let bytes = store.get(url);
    if (bytes === undefined) {
        bytes = execFileSync('curl', ['-fsS', '--compressed', '--retry', '3', `${origin}/r2/${url}`], { maxBuffer: 1 << 28 });
        store.set(url, bytes);
    }
    return bytes;
}

function tlFile(path: string): Uint8Array {
    return get(`tl-file/${path.split('/').map(encodeURIComponent).join('/')}`);
}

/** The TeX Live files, by path from TeX Live's root, that a build of `source` read, apart from those every build is
 *  given; null when the build met an error (a class or package the snapshot does not have, or one that needs more
 *  than this document gives it). */
function reads(pdftex: WebAssembly.Module, bibtex: WebAssembly.Module, source: string, bib: string | null): string[] | null {
    const given = new Map<string, Uint8Array>([
        [`${ROOT}/bin/x86_64-linux/pdftex`, new Uint8Array(0)],
        [`${ROOT}/bin/x86_64-linux/bibtex8`, new Uint8Array(0)],
        [`${ROOT}/texmf-dist/ls-R`, tlFile('texmf-dist/ls-R')],
        [`${ROOT}/texmf-var/ls-R`, tlFile('texmf-var/ls-R')],
        [`${ROOT}/texmf-dist/web2c/texmf.cnf`, tlFile('texmf-dist/web2c/texmf.cnf')],
        [`${ROOT}/${FORMAT_PATH}`, get(`engine/pdftex/${FORMAT_FILE}`)],
    ]);
    const tree = new RemoteTree(given, path => tlFile(path.slice(ROOT.length + 1)));
    const latex = new Latex({ engine: pdftex, bibtex, tree, program: `${ROOT}/bin/x86_64-linux/pdftex`, format: `${ROOT}/${FORMAT_PATH}`, time: 1_700_000_000, zone: 0 });
    const encoder = new TextEncoder();
    const project = new Map<string, Uint8Array>([['main.tex', encoder.encode(source)]]);
    if (bib !== null) project.set('refs.bib', encoder.encode(bib));
    latex.set(project, 'main.tex');
    try {
        while (latex.working) latex.work(performance.now() + 60_000);
    } catch {
        return null;
    }
    const log = latex.result?.log ?? '';
    if (log === '' || /^! /m.test(log)) return null;
    return [...tree.fetched].filter(p => !given.has(p)).map(p => p.slice(ROOT.length + 1));
}

function main(from: string, out: string): void {
    origin = from.replace(/\/$/, '');
    const modules = dirname(fileURLToPath(import.meta.resolve('@yukibana/pdftex-wasm/package.json')));
    const pdftex = new WebAssembly.Module(readFileSync(join(modules, 'pdftex.wasm')));
    const bibtex = new WebAssembly.Module(readFileSync(join(modules, 'bibtex8.wasm')));
    const sets = new Map<string, string[]>();
    const record = (name: string, files: string[] | null): void => {
        console.log(`${name}: ${files === null ? 'no build' : `${files.length} files`}`);
        if (files !== null && files.length > 0) sets.set(name, files.toSorted());
    };

    for (const c of CLASSES) {
        // What the class reads whatever the size of its text: an option chooses among files (size10.clo, size12.clo).
        const plain = reads(pdftex, bibtex, `\\documentclass{${c}}\n${EMPTY}`, null);
        const larger = reads(pdftex, bibtex, `\\documentclass[12pt]{${c}}\n${EMPTY}`, null);
        record(`${c}.cls`, plain === null || larger === null ? plain : plain.filter(f => larger.includes(f)));
    }
    const article = new Set(reads(pdftex, bibtex, `\\documentclass{article}\n${EMPTY}`, null));
    if (article.size === 0) throw new Error('the article class did not load: nothing to compare packages with');
    for (const p of PACKAGES) {
        const files = reads(pdftex, bibtex, `\\documentclass{article}\n\\usepackage{${p}}\n${EMPTY}`, null);
        record(`${p}.sty`, files === null ? null : files.filter(f => !article.has(f)));
    }
    // What a bibliography made by BibTeX with a style adds to the same document without one.
    for (const style of ['plain', 'abbrv', 'alpha', 'unsrt', 'ieeetr', 'acm', 'siam', 'apalike', 'plainnat', 'abbrvnat', 'unsrtnat', 'IEEEtran']) {
        const preamble = `\\documentclass{article}\n${style.endsWith('nat') ? '\\usepackage{natbib}\n' : ''}`;
        const without = reads(pdftex, bibtex, `${preamble}\\begin{document}x\\end{document}\n`, null);
        const files = reads(
            pdftex,
            bibtex,
            preamble + CITING.replace('STYLE', style),
            '@article{a, author = {A. Author}, title = {A title}, journal = {A journal}, year = {2020}}\n',
        );
        // Of that, what BibTeX itself reads: the fonts of the list's heading are the text's.
        record(`${style}.bst`, files === null || without === null ? null : files.filter(f => f.startsWith('texmf-dist/bibtex/') && !without.includes(f)));
    }

    // Paths once, in order; each set as indexes into them.
    const paths = [...new Set([...sets.values()].flat())].toSorted();
    const index = new Map(paths.map((p, i) => [p, i]));
    const follows: Record<string, number[]> = {};
    for (const [name, files] of [...sets].toSorted(([a], [b]) => (a < b ? -1 : 1))) follows[name] = files.map(f => index.get(f) ?? -1);
    writeFileSync(out, `${JSON.stringify({ paths, follows })}\n`);
    console.log(`${out}: ${paths.length} files for ${sets.size} classes, packages and styles`);
}

const [from, out] = process.argv.slice(2);
if (from === undefined) {
    console.error('usage: node scripts/tl-follows.ts <content origin> [<out.json>]');
    process.exit(2);
}
main(from, out ?? join(here, '..', 'src', 'lib', 'tl-follows.json'));

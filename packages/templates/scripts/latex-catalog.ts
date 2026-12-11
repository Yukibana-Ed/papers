// The LaTeX class templates the New paper page lists (`LatexCatalog`): the document classes of TeX Live whose authors
// ship a template, each template's files in one archive. `node scripts/latex-catalog.ts <out-folder>` writes
// <out>/latex.json and <out>/latex/<package>-<hash>.tar.gz; the Templates workflow puts them where the app serves them
// (/catalog/…). Needs xz and GNU tar.
//
// A class is in when TeX Live files it under a kind of document (CTAN's topics, LATEX_TOPIC_KINDS, or EXTRA_KINDS), its
// licence is free, and its documentation or sources hold a .tex file whose \documentclass is one of the package's
// classes, whose \input, \include and graphics are all there, and whose packages TeX Live has. Files named as templates
// or samples are preferred to other documents of the class.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative } from 'node:path';
import { LATEX_KINDS, LATEX_TOPIC_KINDS, type LatexCatalog, type LatexKind, type LatexTemplate } from '../src/latex.ts';
import { TEXLIVE_YEAR } from '../src/plan.ts';

const out = process.argv[2];
if (!out) throw new Error('usage: node scripts/latex-catalog.ts <out-folder>');
const TLNET = process.env['TLNET'] ?? 'https://mirrors.ctan.org/systems/texlive/tlnet';
/** CTAN licence keys that let anyone copy and change a template. */
const FREE = /^(lppl|mit|pd|gpl|lgpl|apache|cc-by(?!-nc|-nd)|cc0|bsd|other-free|fdl|ofl|knuth|artistic|isc|eupl)/;
/** Classes CTAN files under no kind of document. */
const EXTRA_KINDS: Readonly<Record<string, LatexKind[]>> = { amscls: ['paper', 'book'] };
/** The template to take where the package ships several and the first by `rank` is not the usual one. */
const PREFERRED: Readonly<Record<string, string>> = { ieeetran: 'bare_conf.tex' };
/** A file name that says what it is: 0 a template, 1 a sample, 2 any other document, 3 a manual or a test. */
function rank(path: string): number {
    const name = base(path);
    if (/templ|vorlage|plantilla|modelo/i.test(name)) return 0;
    if (/sample|example|exampl|demo|skeleton|muster|beispiel|exemple|minimal|^bare_/i.test(name) || /(^|\/)(samples?|examples?)\//i.test(path)) return 1;
    if (/doc|manual|guide|handbuch|anleitung|test|man\.tex$/i.test(name)) return 3;
    return 2;
}
/** A template bigger than this is a manual, not a template. */
const MAX_BYTES = 4 * 1024 * 1024;

interface Package {
    name: string;
    topics: string[];
    licence: string;
    version: string;
    description: string;
    run: string[];
    doc: string[];
    src: string[];
}

async function get(url: string): Promise<Buffer> {
    for (let attempt = 1; ; attempt++) {
        try {
            const r = await fetch(url, { redirect: 'follow' });
            if (!r.ok) throw new Error(`${url}: ${r.status}`);
            return Buffer.from(await r.arrayBuffer());
        } catch (e) {
            if (attempt === 3) throw e;
            await new Promise(res => setTimeout(res, 2000 * attempt));
        }
    }
}

/** TeX Live's package database: every package, its catalogue data and its files. */
function parseTlpdb(text: string): Map<string, Package> {
    const all = new Map<string, Package>();
    let cur: Package | null = null;
    let list: string[] | null = null;
    for (const line of text.split('\n')) {
        if (line.startsWith(' ')) {
            list?.push(line.trim().split(' ')[0] ?? '');
            continue;
        }
        list = null;
        const space = line.indexOf(' ');
        const key = space < 0 ? line : line.slice(0, space);
        const value = space < 0 ? '' : line.slice(space + 1);
        if (key === 'name') {
            cur = { name: value, topics: [], licence: '', version: '', description: '', run: [], doc: [], src: [] };
            all.set(value, cur);
        } else if (!cur) continue;
        else if (key === 'catalogue-topics') cur.topics = value.split(' ');
        else if (key === 'catalogue-license') cur.licence = value;
        else if (key === 'catalogue-version') cur.version = value;
        else if (key === 'shortdesc') cur.description = value;
        else if (key === 'runfiles') list = cur.run;
        else if (key === 'docfiles') list = cur.doc;
        else if (key === 'srcfiles') list = cur.src;
    }
    return all;
}

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
const stripComments = (s: string): string => s.replace(/(^|[^\\])%.*$/gm, '$1');

/** The files under `dir`, relative to it. */
function walk(dir: string, prefix = ''): string[] {
    return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap(e =>
        e.isDirectory() ? walk(dir, posix.join(prefix, e.name)) : e.isFile() ? [posix.join(prefix, e.name)] : [],
    );
}

/** What `root` needs from beside it: the files its \input, \include, \includegraphics, \bibliography and
 *  \addbibresource name, found relative to its folder (with TeX's default extensions), followed through inputs.
 *  `missing` lists what is neither there nor in TeX Live (`texFiles`). */
function closure(dir: string, root: string, texFiles: Set<string>): { files: Set<string>; missing: string[] } {
    const files = new Set<string>([root]);
    const missing: string[] = [];
    const queue = [root];
    const here = posix.dirname(root);
    const find = (name: string, exts: string[]): string | null => {
        for (const ext of ['', ...exts]) {
            const p = posix.normalize(posix.join(here, name + ext));
            if (!p.startsWith('..') && existsSync(join(dir, p)) && statSync(join(dir, p)).isFile()) return p;
        }
        return null;
    };
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
        if (!file.endsWith('.tex')) continue;
        const src = stripComments(readFileSync(join(dir, file), 'latin1'));
        const refs: [string, string[], boolean][] = [];
        for (const m of src.matchAll(/\\(input|include|subfile)\s*\{([^}#\\]+)\}/g)) refs.push([m[2] ?? '', ['.tex'], true]);
        for (const m of src.matchAll(/\\includegraphics\s*(?:\[[^\]]*\])?\s*\{([^}#\\]+)\}/g)) refs.push([m[1] ?? '', ['.pdf', '.png', '.jpg', '.jpeg', '.eps'], true]);
        for (const m of src.matchAll(/\\(?:bibliography|addbibresource)\s*(?:\[[^\]]*\])?\s*\{([^}#\\]+)\}/g)) {
            for (const b of (m[1] ?? '').split(',')) refs.push([b.trim(), ['.bib'], false]);
        }
        for (const [name, exts, needed] of refs) {
            const p = find(name.trim(), exts);
            if (p) {
                if (!files.has(p)) {
                    files.add(p);
                    queue.push(p);
                }
            } else if (needed && !exts.some(e => texFiles.has(base(name.trim()) + e) || texFiles.has(base(name.trim())))) missing.push(name);
        }
    }
    return { files, missing };
}

const all = parseTlpdb(execFileSync('xz', ['-dc'], { input: await get(`${TLNET}/tlpkg/texlive.tlpdb.xz`), maxBuffer: 1 << 30 }).toString('utf8'));
/** Every file TeX Live installs for TeX to find, by name. */
const texFiles = new Set([...all.values()].flatMap(p => p.run.map(base)));
const work = mkdtempSync(join(tmpdir(), 'latex-catalog-'));
mkdirSync(join(out, 'latex'), { recursive: true });
const templates: LatexTemplate[] = [];
const skipped: string[] = [];

for (const p of [...all.values()].toSorted((a, b) => a.name.localeCompare(b.name))) {
    const kinds = LATEX_KINDS.filter(k => p.topics.some(t => LATEX_TOPIC_KINDS[t] === k) || EXTRA_KINDS[p.name]?.includes(k));
    const classes = new Set(p.run.filter(f => f.endsWith('.cls')).map(f => base(f).slice(0, -4)));
    if (!kinds.length || !classes.size || !p.licence || !p.licence.split(' ').every(l => FREE.test(l))) continue;
    const containers = [p.doc.some(f => f.endsWith('.tex')) ? 'doc' : null, p.src.some(f => f.endsWith('.tex') && rank(f) < 2) ? 'source' : null].filter(c => c !== null);
    if (!containers.length) continue;
    const dir = join(work, p.name);
    mkdirSync(dir);
    for (const c of containers) {
        const tar = join(work, `${p.name}.${c}.tar.xz`);
        writeFileSync(tar, await get(`${TLNET}/archive/${p.name}.${c}.tar.xz`));
        execFileSync('tar', ['-xJf', tar, '-C', dir]);
        rmSync(tar);
    }
    // The best root: a .tex of one of the package's classes, by `rank`, then the shallowest and shortest path.
    const roots = walk(dir)
        .filter(f => f.endsWith('.tex') && rank(f) < 3 && statSync(join(dir, f)).size < MAX_BYTES)
        .map(f => ({ f, cls: /\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/.exec(stripComments(readFileSync(join(dir, f), 'latin1')))?.[1]?.trim() }))
        .filter((r): r is { f: string; cls: string } => r.cls !== undefined && classes.has(r.cls))
        .toSorted(
            (a, b) =>
                Number(base(b.f) === PREFERRED[p.name]) - Number(base(a.f) === PREFERRED[p.name]) ||
                rank(a.f) - rank(b.f) ||
                a.f.split('/').length - b.f.split('/').length ||
                a.f.length - b.f.length ||
                a.f.localeCompare(b.f),
        );
    let chosen: LatexTemplate | null = null;
    for (const { f: root, cls } of roots) {
        const { files, missing } = closure(dir, root, texFiles);
        const sources = [...files].filter(x => x.endsWith('.tex')).map(x => stripComments(readFileSync(join(dir, x), 'latin1')));
        const used = sources.flatMap(s =>
            [...s.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)].flatMap(m => (m[1] ?? '').split(',').map(x => x.trim())),
        );
        const unknown = used.filter(u => u && !texFiles.has(`${u}.sty`) && !existsSync(join(dir, posix.dirname(root), `${u}.sty`)));
        if (missing.length || unknown.length) {
            skipped.push(`${p.name}: ${root} needs ${[...missing, ...unknown.map(u => `${u}.sty`)].join(', ')}`);
            continue;
        }
        // Local .sty, .cls, .bst and .clo files beside the root (a template's own style) go along.
        const folder = posix.dirname(root);
        for (const x of walk(join(dir, folder))) if (/\.(sty|cls|bst|clo|bbx|cbx)$/.test(x) && !x.includes('/')) files.add(posix.join(folder, x));
        const stage = join(work, `${p.name}-stage`);
        for (const x of files) {
            const to = join(stage, relative(folder, x));
            mkdirSync(dirname(to), { recursive: true });
            writeFileSync(to, readFileSync(join(dir, x)));
        }
        const tgz = join(work, `${p.name}.tar.gz`);
        execFileSync('sh', ['-c', 'tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - . | gzip -9n > "$1"', 'sh', tgz], { cwd: stage });
        const bytes = readFileSync(tgz);
        const archive = `latex/${p.name}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.tar.gz`;
        writeFileSync(join(out, archive), bytes);
        const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(readFileSync(join(dir, root)));
        const src = utf8.includes('\uFFFD') ? (sources[0] ?? '') : stripComments(utf8);
        const title = /\\title\s*(?:\[[^\]]*\])?\s*\{([^{}\\$%&#_^~\n]{3,120})\}/.exec(src)?.[1]?.trim() ?? '';
        chosen = {
            name: p.name,
            class: cls,
            description: p.description,
            licence: p.licence,
            version: p.version,
            kinds,
            engine: /\\usepackage\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(fontspec|unicode-math|polyglossia|xeCJK)\b/.test(sources.join('\n')) ? 'xelatex' : 'pdflatex',
            root: posix.relative(folder, root),
            title,
            archive,
            files: files.size,
        };
        break;
    }
    if (chosen) templates.push(chosen);
    else if (!roots.length) skipped.push(`${p.name}: no template of its classes (${[...classes].join(', ')})`);
    rmSync(dir, { recursive: true, force: true });
}
rmSync(work, { recursive: true, force: true });

if (templates.length < 50) throw new Error(`Only ${templates.length} templates: not replacing the catalog`);
const catalog: LatexCatalog = { version: 1, texlive: TEXLIVE_YEAR, generated: Date.now(), templates };
writeFileSync(join(out, 'latex.json'), JSON.stringify(catalog));
console.log(`${templates.length} templates; skipped:\n  ${skipped.join('\n  ')}`);

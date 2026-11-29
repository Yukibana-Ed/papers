// Our LuaTeX's side of the content origin's assets: the module of the engine (packages/luatex-wasm, the
// `@yukibana/luatex-wasm` dependency), and what it makes from a TeX Live installation: the LuaLaTeX format, and
// luaotfload's database of the installation's fonts.
//
//   node scripts/luatex.ts make <texlive root> <out dir>      dumps lualatex.fmt and makes the font names from the
//                                                             installation, into <out dir>
//   node scripts/luatex.ts make-from <content origin> <paths dir> <out dir>
//                                                             the same from the TeX Live the deployed origin serves
//                                                             (its PDFTEX_SNAPSHOT), read as a browser reads it; <paths
//                                                             dir> is the snapshot's path index (`paths/` in the
//                                                             bucket), which gives the length of a file unread
//   node scripts/luatex.ts stage <out> [<made dir> <snapshot>] the module, and what was made for the snapshot when
//                                                             given, brotli-compressed, laid out as the bucket's keys
//
// The font names are made as luaotfload makes them when a first document finds none: by a LuaLaTeX pass, which reads
// every font of the installation. (luaotfload-tool, which also makes them, needs the program to be found on PATH, and
// the files the engine sees have no execute bits.) .github/workflows/assets.yml runs `make` or `make-from`, and
// `stage`, and uploads. The keys name the build of the module (the dependency's version), as for pdfTeX
// (scripts/pdftex.ts). `LUATEX_WASM` names a luahbtex.wasm to use in place of the dependency's.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';
import { dumpFormat, Latex, RemoteTree, treeWith, type Tree } from '@yukibana/papers-tex-engine';
import { DiskTree } from '@yukibana/papers-tex-engine/node';
import { FONT_NAMES_FILE, FONT_NAMES_PATH, LUA_FORMAT_FILE, LUA_FORMAT_PATH, LUATEX_MODULES, luatexAssetKey } from '../src/lib/luatex-assets.ts';
import { TL_FILE_PATH, TL_FILE_TIME } from '../src/lib/pdftex-assets.ts';
import { parsePathShard } from '../src/lib/tl-index.ts';

/** Where the engine sees the installation, as the browser's worker has it. */
const ROOT = '/texlive';
const PROGRAM = `${ROOT}/bin/x86_64-linux/luahbtex`;
/** A document that sets a page of text in LaTeX's default font: luaotfload looks the font up by name, finds no
 *  database, and makes it. */
const DOCUMENT = '\\documentclass{article}\\begin{document}x\\end{document}\n';
/** Fonts that luaotfload reads to make its database: those of the font folders it searches that it indexes. */
const INDEXED = /^texmf-dist\/fonts\/(opentype|truetype)\/.*\.(otf|ttf|ttc|otc)$/i;

/** The folder with the engine's module. */
function modules(): string {
    const named = process.env['LUATEX_WASM'];
    return named !== undefined && named !== '' ? dirname(resolve(named)) : dirname(fileURLToPath(import.meta.resolve('@yukibana/luatex-wasm/package.json')));
}

function engine(): WebAssembly.Module {
    return new WebAssembly.Module(readFileSync(join(modules(), 'luahbtex.wasm')));
}

/** The build of the module: the version of the package it is in. */
function build(): string {
    const pkg: unknown = JSON.parse(readFileSync(join(modules(), 'package.json'), 'utf8'));
    if (typeof pkg !== 'object' || pkg === null || !('version' in pkg) || typeof pkg.version !== 'string') throw new Error(`${modules()} has no package.json with a version`);
    return pkg.version;
}

/** Dumps the format from `tree` and makes the font names with it, into `out`. Throws when either is not made. */
function make(tree: Tree, out: string, time: number): void {
    const module = engine();
    let t0 = Date.now();
    const format = dumpFormat(module, tree, PROGRAM, time, 'lualatex');
    console.log(`${LUA_FORMAT_FILE}: ${format.length} bytes, dumped in ${Date.now() - t0} ms`);
    t0 = Date.now();
    const latex = new Latex({
        flavor: 'lualatex',
        engine: module,
        bibtex: null,
        tree: treeWith(tree, new Map([[`${ROOT}/${LUA_FORMAT_PATH}`, format]])),
        program: PROGRAM,
        format: `${ROOT}/${LUA_FORMAT_PATH}`,
        time,
        zone: 0,
    });
    latex.set(new Map([['main.tex', new TextEncoder().encode(DOCUMENT)]]), 'main.tex');
    while (latex.working) latex.work(Infinity);
    const names = latex.cache.get(FONT_NAMES_PATH);
    if (latex.result?.ok !== true || names === undefined) throw new Error(`no font names were made:\n${(latex.result?.log ?? '').slice(-4000)}`);
    console.log(`${FONT_NAMES_FILE}: ${names.length} bytes, made in ${Date.now() - t0} ms`);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, LUA_FORMAT_FILE), format);
    writeFileSync(join(out, FONT_NAMES_FILE), names);
}

/** The installation at `root` (the folder with texmf-dist), at the place the browser's worker has it. */
function diskTree(root: string): Tree {
    return new DiskTree(new Map([[PROGRAM, new Uint8Array(0)]]), { at: ROOT, dir: resolve(root) });
}

/** The TeX Live the content origin at `origin` serves by path, read as the browser's worker reads it, with the
 *  lengths of its files from the snapshot's path index in `paths`, and the fonts luaotfload reads fetched ahead, many
 *  at a time. */
async function originTree(origin: string, paths: string): Promise<Tree> {
    const url = (path: string): string => `${origin}${TL_FILE_PATH}${path.split('/').map(encodeURIComponent).join('/')}`;
    const fetchNow = (path: string): Uint8Array => execFileSync('curl', ['-fsS', '--compressed', '--retry', '3', url(path)], { maxBuffer: 1 << 28 });
    const given = new Map<string, Uint8Array>([[PROGRAM, new Uint8Array(0)]]);
    for (const path of ['texmf-dist/ls-R', 'texmf-var/ls-R', 'texmf-dist/web2c/texmf.cnf']) given.set(`${ROOT}/${path}`, fetchNow(path));
    const sizes = new Map<string, number>();
    for (const file of readdirSync(paths)) {
        const shard = parsePathShard(readFileSync(join(paths, file), 'utf8'));
        if (shard === null) throw new Error(`${file} is not a path shard`);
        for (const [path, [, size]] of Object.entries(shard)) sizes.set(path, size);
    }
    if (!sizes.has('texmf-dist/ls-R')) throw new Error(`${paths} holds no path index`);
    const fonts = [...sizes.keys()].filter(p => INDEXED.test(p));
    const t0 = Date.now();
    let next = 0;
    const worker = async (): Promise<void> => {
        for (let i = next++; i < fonts.length; i = next++) {
            const path = fonts[i] ?? '';
            // oxlint-disable-next-line no-await-in-loop -- each worker fetches one font after another
            const r = await fetch(url(path));
            if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
            // oxlint-disable-next-line no-await-in-loop -- as above
            given.set(`${ROOT}/${path}`, new Uint8Array(await r.arrayBuffer()));
        }
    };
    await Promise.all(Array.from({ length: 32 }, worker));
    console.log(`${fonts.length} fonts fetched ahead in ${Date.now() - t0} ms`);
    return new RemoteTree(given, path => fetchNow(path.slice(ROOT.length + 1)), {
        size: path => {
            const size = sizes.get(path.slice(ROOT.length + 1));
            if (size === undefined) throw new Error(`${path} is not in the path index`);
            return size;
        },
        time: TL_FILE_TIME,
    });
}

function brotli(bytes: Uint8Array): Buffer {
    return brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } });
}

function stage(out: string, made: string | undefined, snapshot: string | undefined): void {
    const put = (key: string | null, bytes: Uint8Array): void => {
        if (key === null) throw new Error('not a file of the engine');
        const file = join(out, key);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, brotli(bytes));
        console.log(`${key}: ${bytes.length} bytes, ${readFileSync(file).length} compressed`);
    };
    for (const f of LUATEX_MODULES) put(luatexAssetKey(f, '', build()), readFileSync(join(modules(), f)));
    if (made !== undefined && snapshot !== undefined) for (const f of [LUA_FORMAT_FILE, FONT_NAMES_FILE]) put(luatexAssetKey(f, snapshot, build()), readFileSync(join(made, f)));
}

const [command, a, b, c] = process.argv.slice(2);
const now = Math.floor(Date.now() / 1000);
if (command === 'make' && a !== undefined && b !== undefined) make(diskTree(a), b, now);
else if (command === 'make-from' && a !== undefined && b !== undefined && c !== undefined) make(await originTree(a.replace(/\/+$/, ''), b), c, now);
else if (command === 'stage' && a !== undefined) stage(a, b, c);
else {
    console.error('usage: node scripts/luatex.ts make <texlive root> <out dir> | make-from <content origin> <paths dir> <out dir> | stage <out> [<made dir> <snapshot>]');
    process.exit(2);
}

// Our XeTeX's side of the content origin's assets: the modules (packages/xetex-wasm, the `@yukibana/xetex-wasm`
// dependency), and what XeTeX makes from a TeX Live installation: the XeLaTeX format, and the index of the
// installation's fonts that XeTeX finds fonts by name in.
//
//   node scripts/xetex.ts make <texlive root> <out dir>      dumps xelatex.fmt and makes the index of fonts from the
//                                                            installation, into <out dir>
//   node scripts/xetex.ts make-from <content origin> <paths dir> <out dir>
//                                                            the same from the TeX Live the deployed origin serves
//                                                            (its PDFTEX_SNAPSHOT); <paths dir> is the snapshot's path
//                                                            index (`paths/` in the bucket)
//   node scripts/xetex.ts stage <out> [<made dir> <snapshot>] the modules, and what was made for the snapshot when
//                                                            given, brotli-compressed, laid out as the bucket's keys
//
// The index is made as packages/xetex-wasm/README.md says: fontconfig's part by the package's src/fontconfig/list.c,
// built here with this machine's fontconfig (cc and fontconfig's headers are needed), over the font folders of TeX
// Live's own fontconfig configuration; then XeTeX's part, by XeTeX itself. make-from first fetches those fonts (and
// the metrics XeTeX attaches to Type 1 fonts), many at a time. .github/workflows/assets.yml runs `make` or
// `make-from`, and `stage`, and uploads. The keys name the build of the modules (the dependency's version), as for
// pdfTeX (scripts/pdftex.ts). `XETEX_WASM` names an xetex.wasm to use in place of the dependency's (xdvipdfmx.wasm
// beside it).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';
import { dumpFormat, Machine, RemoteTree, Run, treeWith, type Tree } from '@yukibana/papers-tex-engine';
import { DiskTree } from '@yukibana/papers-tex-engine/node';
import { TL_FILE_PATH, TL_FILE_TIME } from '../src/lib/pdftex-assets.ts';
import { parsePathShard } from '../src/lib/tl-index.ts';
import { FONT_INDEX_FILE, XE_FORMAT_FILE, XETEX_MODULES, xetexAssetKey } from '../src/lib/xetex-assets.ts';

/** Where the engine sees the installation, as the browser's worker has it. */
const ROOT = '/texlive';
const PROGRAM = `${ROOT}/bin/x86_64-linux/xetex`;
/** The font folders of TeX Live's own fontconfig configuration (texmf-var/fonts/conf/texlive-fontconfig.conf), in its
 *  order. */
const FONT_DIRS = ['texmf-dist/fonts/opentype', 'texmf-dist/fonts/truetype', 'texmf-dist/fonts/type1'];
/** What is read to make the index: every file of those folders, as fontconfig lists every file of them that FreeType
 *  opens (WOFF and PFM as well as OpenType, TrueType and Type 1), and the metrics of Type 1 fonts, which XeTeX reads. */
const READ = /^texmf-dist\/fonts\/((opentype|truetype|type1)\/.*|afm\/.*\.afm)$/i;
/** Where the run that writes the index is given fontconfig's part, and writes the whole. */
const BASE = '/fonts-base.tsv';
const WRITTEN = '/project/fonts.tsv';

/** The folder with the engine's modules. */
function modules(): string {
    const named = process.env['XETEX_WASM'];
    return named !== undefined && named !== '' ? dirname(resolve(named)) : dirname(fileURLToPath(import.meta.resolve('@yukibana/xetex-wasm/package.json')));
}

function compiled(file: string): WebAssembly.Module {
    return new WebAssembly.Module(readFileSync(join(modules(), file)));
}

/** The build of the modules: the version of the package they are in. */
function build(): string {
    const pkg: unknown = JSON.parse(readFileSync(join(modules(), 'package.json'), 'utf8'));
    if (typeof pkg !== 'object' || pkg === null || !('version' in pkg) || typeof pkg.version !== 'string') throw new Error(`${modules()} has no package.json with a version`);
    return pkg.version;
}

/** fontconfig's part of the index of the fonts under `fonts` (a folder laid out as TeX Live's root), by the package's
 *  list.c, built with this machine's fontconfig. */
function listFonts(fonts: string): Uint8Array {
    const source = join(modules(), 'src', 'fontconfig', 'list.c');
    const work = mkdtempSync(join(tmpdir(), 'xetex-list-'));
    const program = join(work, 'list');
    const flags = execFileSync('pkg-config', ['--cflags', '--libs', 'fontconfig'], { encoding: 'utf8' }).trim().split(/\s+/);
    execFileSync('cc', ['-O2', '-o', program, source, ...flags], { stdio: 'inherit' });
    const root = resolve(fonts);
    return execFileSync(program, [root, ROOT, ...FONT_DIRS.map(d => join(root, d))], { maxBuffer: 1 << 30, env: { ...process.env, XDG_CACHE_HOME: work } });
}

/** Dumps the format from `tree` and makes the index of the fonts under `fonts` (the same installation, on disk), into
 *  `out`. Throws when either is not made. */
function make(tree: Tree, fonts: string, out: string, time: number): void {
    const engine = compiled('xetex.wasm');
    let t0 = Date.now();
    const format = dumpFormat(engine, tree, PROGRAM, time, 'xelatex');
    console.log(`${XE_FORMAT_FILE}: ${format.length} bytes, dumped in ${Date.now() - t0} ms`);
    t0 = Date.now();
    const base = listFonts(fonts);
    const faces = base.reduce((n, b) => n + (b === 10 ? 1 : 0), 0);
    console.log(`fontconfig lists ${faces} faces, in ${Date.now() - t0} ms`);
    t0 = Date.now();
    const run = new Run({
        machine: new Machine(engine),
        job: {
            tree: treeWith(tree, new Map([[BASE, base]])),
            root: '/project',
            cwd: '/project',
            args: [PROGRAM],
            env: { FONTCONFIG_INDEX: BASE, XETEX_FONT_FACTS: WRITTEN },
            time,
            zone: 0,
        },
        project: new Map(),
    });
    run.go();
    const index = run.outputs().get(WRITTEN);
    const lines = index?.reduce((n, b) => n + (b === 10 ? 1 : 0), 0) ?? 0;
    if (run.exitCode !== 0 || index === undefined || lines !== faces)
        throw new Error(`no index of fonts was made (${lines} of ${faces} faces):\n${new TextDecoder().decode(run.outputs().get('<stderr>')).slice(-4000)}`);
    console.log(`${FONT_INDEX_FILE}: ${index.length} bytes, XeTeX's part made in ${Date.now() - t0} ms`);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, XE_FORMAT_FILE), format);
    writeFileSync(join(out, FONT_INDEX_FILE), index);
}

/** The installation at `root` (the folder with texmf-dist), at the place the browser's worker has it. */
function diskTree(root: string): Tree {
    return new DiskTree(new Map([[PROGRAM, new Uint8Array(0)]]), { at: ROOT, dir: resolve(root) });
}

/** The TeX Live the content origin at `origin` serves by path, read as the browser's worker reads it, with the
 *  lengths of its files from the snapshot's path index in `paths`; and the fonts XeTeX reads for the index, fetched
 *  ahead, many at a time, and written under `fonts` too, where list.c reads them. */
async function originTree(origin: string, paths: string, fonts: string): Promise<Tree> {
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
    const read = [...sizes.keys()].filter(p => READ.test(p));
    const t0 = Date.now();
    let next = 0;
    const worker = async (): Promise<void> => {
        for (let i = next++; i < read.length; i = next++) {
            const path = read[i] ?? '';
            // oxlint-disable-next-line no-await-in-loop -- each worker fetches one file after another
            const r = await fetch(url(path));
            if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
            // oxlint-disable-next-line no-await-in-loop -- as above
            const bytes = new Uint8Array(await r.arrayBuffer());
            given.set(`${ROOT}/${path}`, bytes);
            mkdirSync(dirname(join(fonts, path)), { recursive: true });
            writeFileSync(join(fonts, path), bytes);
        }
    };
    await Promise.all(Array.from({ length: 32 }, worker));
    console.log(`${read.length} font files fetched ahead in ${Date.now() - t0} ms`);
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
    for (const f of XETEX_MODULES) put(xetexAssetKey(f, '', build()), readFileSync(join(modules(), f)));
    if (made !== undefined && snapshot !== undefined) for (const f of [XE_FORMAT_FILE, FONT_INDEX_FILE]) put(xetexAssetKey(f, snapshot, build()), readFileSync(join(made, f)));
}

const [command, a, b, c] = process.argv.slice(2);
const now = Math.floor(Date.now() / 1000);
if (command === 'make' && a !== undefined && b !== undefined) make(diskTree(a), a, b, now);
else if (command === 'make-from' && a !== undefined && b !== undefined && c !== undefined) {
    const fonts = mkdtempSync(join(tmpdir(), 'xetex-fonts-'));
    make(await originTree(a.replace(/\/+$/, ''), b, fonts), fonts, c, now);
} else if (command === 'stage' && a !== undefined) stage(a, b, c);
else {
    console.error('usage: node scripts/xetex.ts make <texlive root> <out dir> | make-from <content origin> <paths dir> <out dir> | stage <out> [<made dir> <snapshot>]');
    process.exit(2);
}

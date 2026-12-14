// The LaTeX language server's files (packages/latex-lsp): built, checked, and put where the content origin serves them.
//
//   node scripts/latex-lsp.ts build <out>    builds lsp.wasm (cargo, the crate's pinned Rust) and puts it into <out> with
//                                            the package data and the build's name; prints their sizes, and fails
//                                            above the budget (`BUDGET_BR`)
//   node scripts/latex-lsp.ts smoke <out>    drives <out>'s server as the worker does, on a paper with hostile edits:
//                                            fails unless it answers, reports only a citation key that is in no
//                                            database (once the database parses), and keeps within its time and memory
//   node scripts/latex-lsp.ts seed <out>     puts <out> into the local bucket of `wrangler dev`, for the browser tests
//   node scripts/latex-lsp.ts upload <out>   puts <out> into the bucket, brotli-compressed (the deploy, before the
//                                            content origin that asks for this build), lsp.wasm last: a build whose
//                                            lsp.wasm is in the bucket is there whole
//   node scripts/latex-lsp.ts id             prints the name of the checkout's build (`latexLspBuild`), which the
//                                            deploy looks for in the bucket before building
//
// <out> is .engine/latex-lsp for the development server (dev-assets.ts). Every command but build and id refuses an <out>
// built from other sources than the checkout's.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { LATEX_LSP_FILES } from '../src/lib/latex-lsp-assets.ts';
import { LatexServer, field, lspExports, type LspExports, type Rpc } from '../src/lib/lsp/latex-lsp.ts';
import { LATEX_LSP_DIR, latexLspBuild } from './latex-lsp-build.ts';

const here = import.meta.dirname;
/** The most each file may weigh brotli-compressed, as served. */
const BUDGET_BR: Readonly<Record<string, number>> = { 'lsp.wasm': 600_000, 'package-data.json': 300_000 };

const brotli = (bytes: Uint8Array): Buffer =>
    brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } });

function build(out: string): void {
    execFileSync('cargo', ['build', '--locked', '--release', '--lib', '--target', 'wasm32-unknown-unknown'], { cwd: LATEX_LSP_DIR, stdio: 'inherit' });
    const target = process.env['CARGO_TARGET_DIR'] ?? join(LATEX_LSP_DIR, 'target');
    mkdirSync(out, { recursive: true });
    copyFileSync(join(target, 'wasm32-unknown-unknown', 'release', 'latex_lsp.wasm'), join(out, 'lsp.wasm'));
    copyFileSync(join(LATEX_LSP_DIR, 'data', 'package-data.json'), join(out, 'package-data.json'));
    const id = latexLspBuild();
    writeFileSync(join(out, 'build'), `${id}\n`);
    const rows = LATEX_LSP_FILES.map(f => {
        const bytes = readFileSync(join(out, f));
        return { file: f, raw: bytes.length, br: brotli(bytes).length, gzip: gzipSync(bytes, { level: 9 }).length };
    });
    const table = [
        `LaTeX language server, build ${id}`,
        '',
        '| File | Bytes | Brotli | gzip |',
        '|---|--:|--:|--:|',
        ...rows.map(r => `| ${r.file} | ${r.raw} | ${r.br} | ${r.gzip} |`),
    ];
    console.log(table.join('\n'));
    const summary = process.env['GITHUB_STEP_SUMMARY'];
    if (summary) appendFileSync(summary, `${table.join('\n')}\n`);
    const over = rows.filter(r => r.br > (BUDGET_BR[r.file] ?? 0));
    if (over.length > 0) throw new Error(over.map(r => `${r.file} is ${r.br} bytes brotli-compressed, above its budget of ${BUDGET_BR[r.file]}`).join('; '));
}

/** The build in `out`, which must be the checkout's. */
function checked(out: string): string {
    const id = readFileSync(join(out, 'build'), 'utf8').trim();
    if (id !== latexLspBuild()) throw new Error(`${out} holds build ${id}, not the checkout's ${latexLspBuild()}: build it again`);
    return id;
}

/** The paper of the smoke test: packages, the paper's own command, a label, a citation, an included file, an image,
 *  and what the build reports (an undefined command, a missing argument, an unknown key, a missing label and
 *  citation, a broken database entry). */
const MAIN = String.raw`\documentclass{article}
\usepackage{amsmath}
\usepackage{graphicx}
\usepackage{siunitx}
\newcommand{\mymacro}[1]{\textbf{#1}}
\begin{document}
\section{Intro}\label{sec:intro}
See \ref{sec:intro} and \ref{nolabel}, \cite{key1} and \cite{nokey}.
\input{sections/a}
\mymacro{x} \nope \frac{1} \SI{1}{\metre}
\includegraphics[widht=1cm]{fig}
\bibliography{refs}
\end{document}
`;
const FILES: readonly (readonly [string, string])[] = [
    ['main.tex', MAIN],
    ['sections/a.tex', 'Hello \\undefinedthing.\n'],
    ['refs.bib', '@article{key1, title={T}\n@misc{key1, title={U}}\n'],
];

function smoke(out: string): void {
    checked(out);
    const failures: string[] = [];
    const ms: Record<string, number> = {};
    const module = new WebAssembly.Module(readFileSync(join(out, 'lsp.wasm')));
    // The last instance, and why the server stopped, if it did.
    const seen: { instance: LspExports | null; stopped: string | null } = { instance: null, stopped: null };
    const messages: Rpc[] = [];
    const server = new LatexServer(
        () => (seen.instance = lspExports(new WebAssembly.Instance(module, {}))),
        readFileSync(join(out, 'package-data.json')),
        m => void messages.push(m),
        d => void (seen.stopped = d),
    );
    const run = (): void => {
        while (server.step());
    };
    const timed = (name: string, f: () => void): void => {
        const t = performance.now();
        try {
            f();
        } catch (e) {
            failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
        }
        ms[name] = Math.round(performance.now() - t);
    };
    const root = 'file:///project/';
    let id = 0;
    const send = (message: Rpc): void => server.receive({ kind: 'rpc', message });
    const ask = (method: string, params: unknown): Rpc | undefined => {
        const n = ++id;
        send({ jsonrpc: '2.0', id: n, method, params });
        run();
        return messages.find(m => m.id === n);
    };
    const at = (file: string, line: number, character: number): unknown => ({ textDocument: { uri: root + file }, position: { line, character } });
    let version = 1;
    const edit = (line: number, a: number, z: number, text: string): void =>
        send({
            jsonrpc: '2.0',
            method: 'textDocument/didChange',
            params: {
                textDocument: { uri: `${root}main.tex`, version: ++version },
                contentChanges: [{ range: { start: { line, character: a }, end: { line, character: z } }, text }],
            },
        });
    const labels = (r: Rpc | undefined): string[] => {
        const items: unknown = Array.isArray(r?.result) ? r.result : field(r?.result, 'items');
        return Array.isArray(items) ? items.map(i => String(field(i, 'label'))) : [];
    };

    timed('start', () => {
        server.receive({ kind: 'project', texts: FILES, paths: ['fig.png'], main: 'main.tex' });
        if (!server.running) throw new Error('the server did not start');
        const init = ask('initialize', {
            processId: null,
            rootUri: 'file:///project',
            capabilities: { textDocument: { completion: { completionItem: { snippetSupport: true } } } },
        });
        if (init?.result === undefined) throw new Error(`initialize: ${JSON.stringify(init)}`);
        send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        for (const [path, text] of FILES)
            send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: root + path, languageId: 'latex', version: 1, text } } });
        run();
    });
    timed('answers', () => {
        edit(10, 0, 0, '\\SIr \\mym\n');
        const si = labels(ask('textDocument/completion', at('main.tex', 10, 4)));
        if (!si.includes('\\SIrange')) failures.push(`completion of \\SIr: ${si.join(' ')}`);
        const mine = labels(ask('textDocument/completion', at('main.tex', 10, 9)));
        if (!mine.includes('\\mymacro')) failures.push(`completion of \\mym: ${mine.join(' ')}`);
        edit(10, 0, 10, '');
        const label = JSON.stringify(ask('textDocument/definition', at('main.tex', 7, 11))?.result);
        if (!label.includes('"line":6')) failures.push(`definition of sec:intro: ${label}`);
        const macro = JSON.stringify(ask('textDocument/definition', at('main.tex', 9, 3))?.result);
        if (!macro.includes('"line":4')) failures.push(`definition of \\mymacro: ${macro}`);
        const links = JSON.stringify(ask('textDocument/documentLink', { textDocument: { uri: `${root}main.tex` } })?.result);
        if (!links.includes(`${root}sections/a.tex`) || !links.includes(`${root}fig.png`)) failures.push(`links: ${links}`);
    });
    // A lone UTF-16 surrogate, as JSON.stringify writes it, then an edit after it: the server's text stays the
    // editor's, so `\textbf` made `\textit` is that, not `\textbita`.
    timed('surrogate', () => {
        edit(11, 0, 0, '\\textbf{a}\n');
        edit(11, 0, 0, '\ud83d');
        edit(11, 6, 8, 'it');
        const hover = JSON.stringify(ask('textDocument/hover', at('main.tex', 11, 3))?.result);
        if (!hover.includes('textit')) failures.push(`hover on \\textit after a lone surrogate: ${hover}`);
    });
    timed('links', () => {
        edit(12, 0, 0, 'Zeile \\Über zwei \\é\n');
        if (!Array.isArray(ask('textDocument/documentLink', { textDocument: { uri: `${root}main.tex` } })?.result)) failures.push('links: no answer');
    });
    timed('self-input', () => {
        edit(13, 0, 0, '\\input{main}\\input{main}\n');
        if (!ask('textDocument/hover', at('main.tex', 13, 2))?.result) failures.push('self-input: no hover');
    });
    if ((ms['self-input'] ?? 0) > 20_000) failures.push(`self-input: ${ms['self-input']} ms`);
    const reported = (published: Rpc[]): string[] =>
        published.flatMap(m => {
            const list = field(m.params, 'diagnostics');
            return Array.isArray(list) ? list.map(d => String(field(d, 'message'))) : ['a publish without a list'];
        });
    const published = messages.filter(m => m.method === 'textDocument/publishDiagnostics');
    if (published.length === 0) failures.push('nothing was published');
    if (reported(published).length > 0) failures.push(`reported with a broken database: ${reported(published).join('; ')}`);
    // The database repaired and the paper's input of itself gone: the key in none of its entries is reported, and
    // nothing else.
    timed('citations', () => {
        const before = messages.length;
        edit(13, 0, 24, '');
        send({
            jsonrpc: '2.0',
            method: 'textDocument/didChange',
            params: { textDocument: { uri: `${root}refs.bib`, version: 2 }, contentChanges: [{ text: '@article{key1, title={T}}\n' }] },
        });
        run();
        const now = reported(messages.slice(before).filter(m => m.method === 'textDocument/publishDiagnostics'));
        if (JSON.stringify(now) !== JSON.stringify(['nokey is not in refs.bib'])) failures.push(`reported with a database that parses: ${now.join('; ')}`);
    });
    if (seen.stopped !== null) failures.push(`stopped: ${seen.stopped}`);
    const memMB = Math.round((seen.instance?.memory.buffer.byteLength ?? 0) / 2 ** 20);
    const fresh = lspExports(new WebAssembly.Instance(module, {})).memory;
    try {
        fresh.grow(2 ** 14 - fresh.buffer.byteLength / 2 ** 16 + 1);
        failures.push('memory grows past 1 GiB');
    } catch {
        // The maximum holds.
    }
    console.log(JSON.stringify({ ok: failures.length === 0, failures, ms, memMB }));
    if (failures.length > 0) process.exit(1);
}

function seed(out: string): void {
    const id = checked(out);
    for (const f of LATEX_LSP_FILES)
        execFileSync('pnpm', ['exec', 'wrangler', 'r2', 'object', 'put', `yukibana-papers-assets/latex-lsp/${id}/${f}`, '--local', '--file', join(out, f)], {
            cwd: join(here, '..'),
            stdio: 'inherit',
            shell: process.platform === 'win32',
        });
}

function upload(out: string): void {
    const id = checked(out);
    const tmp = mkdtempSync(join(tmpdir(), 'latex-lsp-'));
    for (const f of [...LATEX_LSP_FILES.filter(name => name !== 'lsp.wasm'), 'lsp.wasm']) {
        const file = join(tmp, f);
        writeFileSync(file, brotli(readFileSync(join(out, f))));
        execFileSync(
            'pnpm',
            [
                'exec',
                'wrangler',
                'r2',
                'object',
                'put',
                `yukibana-papers-assets/latex-lsp/${id}/${f}`,
                '--remote',
                '--file',
                file,
                '--content-type',
                f.endsWith('.wasm') ? 'application/wasm' : 'application/json',
                '--content-encoding',
                'br',
                '--cache-control',
                'public, max-age=31536000, immutable',
            ],
            { cwd: join(here, '..'), stdio: 'inherit' },
        );
    }
}

const [command, out] = process.argv.slice(2);
if (command === 'id' && out === undefined) console.log(latexLspBuild());
else if (command === 'build' && out) build(out);
else if (command === 'smoke' && out) smoke(out);
else if (command === 'seed' && out) seed(out);
else if (command === 'upload' && out) upload(out);
else {
    console.error('usage: node scripts/latex-lsp.ts build|smoke|seed|upload <out>, or node scripts/latex-lsp.ts id');
    process.exit(2);
}

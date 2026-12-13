// The LaTeX language server's sources (packages/latex-lsp: src/ and contracts/) against the lab's at the commit they
// were ported from (`PORTED`), in a checkout of the lab's repository (mainline), which has no remote:
//
//   node scripts/latex-lsp-mainline.ts <mainline checkout> [<commit>]
//
// Prints every file that differs, with its lines added and removed; fails unless the differences are exactly the
// known ones listed below. The paths map as the crate's README says: mainline's lab/src/X is src/X, contracts/X is
// contracts/X. Before comparing, mainline's text gets the rewrites every copied file needs (`rewrite`). Run it after a
// port, with the commit ported, and update `PORTED` and the lists with the port.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { LATEX_LSP_DIR } from './latex-lsp-build.ts';

/** The mainline commit the sources were last ported from. */
const PORTED = '3868ff1f65c079b6e0429376cace64384b95db79';

/** Mainline's files that the server leaves out, by path or folder (ending in `/`): the lab's tools and their data. */
const LAB_ONLY: Readonly<Record<string, string>> = {
    'src/bin/': "the lab's tools",
    'src/db.rs': "builds the package data from the engine's dumps (the lab's dbexport)",
    'src/env.rs': "the lab's folders",
    'src/selftest.rs': "the lab's self-test request",
    'src/lsp/lab.rs': "the lab's measuring requests",
    'contracts/envprobes/': 'environment answers that db.rs reads into the package data',
    'contracts/examples/': "calls the lab's contract check runs",
};

/** The server's files that mainline does not have. */
const PAPERS_ONLY: Readonly<Record<string, string>> = {
    'src/probes.rs': "document probes asked of the host: the lab's doc_probes and doc_purity, without the lab's oracle",
};

/** The files that differ after `rewrite`, with their lines added and removed in Papers, and why. */
const KNOWN: Readonly<Record<string, { readonly added: number; readonly removed: number; readonly why: string }>> = {
    'src/analyze.rs': { added: 1, removed: 11, why: "no test of db.rs's probe exclusions (probes.rs has it); `Analyzer::run` always built" },
    'src/core.rs': { added: 79, removed: 85, why: 'the snapshot key (`SnapshotKey`, `Core::checking`); no lab measurements' },
    'src/driver.rs': { added: 194, removed: 29, why: 'Snapshot{snapshot, key} and Probed{key, answers}, the `papers/probe` exports; no lab settings' },
    'src/engine.rs': { added: 0, removed: 5, why: "no `read_dump`, which reads the lab's dump files" },
    'src/host.rs': { added: 0, removed: 50, why: "no `DiskHost`, the lab's stdio server's host" },
    'src/lib.rs': { added: 2, removed: 40, why: "`probes`; no lab modules or the lab's heap counter; why `aux_file` is named so" },
    'src/lsp.rs': { added: 72, removed: 8, why: '`papers/checking`, `papers/probe` and `probed`; diagnostics only while the key holds' },
    'src/lsp/oracle.rs': { added: 0, removed: 92, why: "no `.aux` read from the disk (the lab's stdio server)" },
    'src/lsp/tests_cite.rs': { added: 0, removed: 28, why: 'no test of databases on the disk (DiskHost)' },
};

/** Mainline's text as the copy has it: tests the lab also runs (`any(test, feature = "lab")`) are tests only, and the
 *  hand contracts are inside the crate, one folder nearer than mainline's `../contracts`. */
function rewrite(path: string, text: string): string {
    if (!path.endsWith('.rs')) return text;
    return text
        .replaceAll('#[cfg(any(test, feature = "lab"))]', '#[cfg(test)]')
        .replaceAll(/((?:\.\.\/)*)\.\.\/contracts\//g, '$1contracts/')
        .replaceAll('"/../contracts"', '"/contracts"');
}

function git(checkout: string, args: readonly string[]): Buffer {
    const r = spawnSync('git', ['-C', checkout, ...args], { maxBuffer: 1 << 28 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
    return r.stdout;
}

/** Every file under `dir`, relative to the crate. */
function files(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? files(path) : [relative(LATEX_LSP_DIR, path).replaceAll('\\', '/')];
    });
}

/** Lines added and removed from `a` to `b`, by git's diff. */
function numstat(a: string, b: string): { added: number; removed: number } {
    const r = spawnSync('git', ['diff', '--no-index', '--numstat', '--', a, b]);
    const [added = '0', removed = '0'] = r.stdout.toString().trim().split(/\s+/);
    return { added: Number(added), removed: Number(removed) };
}

const [checkout, commit = PORTED] = process.argv.slice(2);
if (checkout === undefined) {
    console.error('usage: node scripts/latex-lsp-mainline.ts <mainline checkout> [<commit>]');
    process.exit(2);
}
const ours = new Set([...files(join(LATEX_LSP_DIR, 'src')), ...files(join(LATEX_LSP_DIR, 'contracts'))]);
const theirs = new Map(
    git(checkout, ['ls-tree', '-r', '--name-only', commit, '--', 'lab/src', 'contracts'])
        .toString()
        .split('\n')
        .filter(p => p !== '')
        .map(p => [p.replace(/^lab\//, ''), p] as const),
);
const problems: string[] = [];
const rows: string[] = [];
const scratch = mkdtempSync(join(tmpdir(), 'latex-lsp-mainline-'));
try {
    for (const path of [...new Set([...ours, ...theirs.keys()])].toSorted()) {
        const at = theirs.get(path);
        if (at === undefined) {
            if (PAPERS_ONLY[path] === undefined) problems.push(`${path}: only in Papers, and not listed`);
            else rows.push(`${path}: only in Papers (${PAPERS_ONLY[path]})`);
            continue;
        }
        if (!ours.has(path)) {
            if (!Object.keys(LAB_ONLY).some(p => (p.endsWith('/') ? path.startsWith(p) : path === p))) problems.push(`${path}: only in mainline, and not listed`);
            continue;
        }
        const mine = readFileSync(join(LATEX_LSP_DIR, path));
        const base = Buffer.from(rewrite(path, git(checkout, ['show', `${commit}:${at}`]).toString('latin1')), 'latin1');
        const known = KNOWN[path];
        if (base.equals(mine)) {
            if (known !== undefined) problems.push(`${path}: listed as different, but equal`);
            continue;
        }
        const a = join(scratch, 'mainline');
        writeFileSync(a, base);
        const n = numstat(a, join(LATEX_LSP_DIR, path));
        rows.push(`${path}: +${n.added} -${n.removed}${known === undefined ? '' : ` (${known.why})`}`);
        if (known === undefined) problems.push(`${path}: differs, and not listed`);
        else if (known.added !== n.added || known.removed !== n.removed)
            problems.push(`${path}: differs by +${n.added} -${n.removed}, listed as +${known.added} -${known.removed}`);
    }
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
const lab = Object.keys(LAB_ONLY).length;
console.log(`packages/latex-lsp against mainline ${commit}: ${ours.size} files, ${rows.length} different or only in Papers, ${lab} paths only in mainline (listed)`);
for (const r of rows) console.log(`  ${r}`);
for (const p of problems) console.error(`not as listed: ${p}`);
process.exit(problems.length === 0 ? 0 : 1);

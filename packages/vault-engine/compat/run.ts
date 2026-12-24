// The compatibility suite, without Obsidian: the engine is checked against the documented API (the MIT-licensed
// obsidian.d.ts) and against the plugins themselves, which act as the judge: each must find what its code uses, register
// what its code declares, and load, run its commands, open its settings and views and render without errors, its views
// and code blocks drawing something.
//
//   node compat/run.ts [--set dev|heldout|all] [--only <id,…>] [--cache <dir>] [--update-lock] [--add-heldout <n>]
//                      [--update-baseline] [--check] [--jobs <n>]
//
// The sets are plugins.lock.json's (see plugins.ts). --update-lock re-pins every locked plugin to its current release;
// --add-heldout adds the next n most-downloaded plugins to the held-out set. --check fails on any check that passed in
// baseline.json (written from the development set) and fails now. The report goes to compat/report/ (report.md and
// report.json).

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { STUBS, documentedApi, emptyLayer, pluginUse, record, type LayerResult, type PluginUse } from './compare.ts';
import { addHeldout, pluginSet, updateLock, type CachedPlugin } from './plugins.ts';
import * as probes from './probes.js';
import { engineWorld, type Session, type VaultFiles, type World } from './worlds.ts';

const here = dirname(fileURLToPath(import.meta.url));
const { values: opts } = parseArgs({
    options: {
        set: { type: 'string', default: 'dev' },
        only: { type: 'string' },
        cache: { type: 'string', default: join(here, '..', 'node_modules', '.cache', 'compat') },
        'update-lock': { type: 'boolean', default: false },
        'add-heldout': { type: 'string' },
        'update-baseline': { type: 'boolean', default: false },
        check: { type: 'boolean', default: false },
        port: { type: 'string', default: '5191' },
        jobs: { type: 'string', default: '3' },
    },
});

const PROBE_ID = 'compat-probe';
const FIXTURE = `# Fixture

A paragraph with [[Other]] and #tag.

- [ ] a task
- [x] done

\`\`\`dataview
LIST
\`\`\`

\`\`\`tasks
not done
\`\`\`

\`\`\`ad-note
Admonition body
\`\`\`

\`\`\`button
name Hello
\`\`\`

\`\`\`meta-bind
INPUT[toggle:done]
\`\`\`

\`\`\`kanban
\`\`\`

Last line.
`;

/** The vault every plugin gets: a note with one of each thing, a note it links to, and a home page. */
const NOTES: VaultFiles = { 'fixture.md': FIXTURE, 'Other.md': '# Other\n\nBack to [[fixture]].\n', 'Home.md': '# Home\n' };

/** Where the cursor is when a command runs: in the word of the fixture's task. */
const CURSOR = { line: FIXTURE.split('\n').indexOf('- [ ] a task'), ch: '- [ ] a ta'.length };

/** Commands run per plugin, at most: past this, a plugin's commands are mostly variants of the same few. */
const MAX_COMMANDS = 40;

// ---------------------------------------------------------------------------------------------------------------------
// Vaults

function pluginFiles(id: string, manifest: unknown, code: string, styles?: string): VaultFiles {
    const files: VaultFiles = { [`.obsidian/plugins/${id}/manifest.json`]: JSON.stringify(manifest), [`.obsidian/plugins/${id}/main.js`]: code };
    if (styles !== undefined) files[`.obsidian/plugins/${id}/styles.css`] = styles;
    return files;
}

function vault(notes: VaultFiles, plugins: CachedPlugin[]): VaultFiles {
    const probe = pluginFiles(PROBE_ID, { id: PROBE_ID, name: 'Compat probe', version: '1.0.0', minAppVersion: '1.0.0', description: '', author: '' }, probes.PROBE_PLUGIN);
    const files: VaultFiles = { ...notes, ...probe, '.obsidian/community-plugins.json': JSON.stringify([PROBE_ID, ...plugins.map(p => p.id)]) };
    for (const p of plugins) Object.assign(files, pluginFiles(p.id, p.manifest, p.main, p.styles));
    return files;
}

// ---------------------------------------------------------------------------------------------------------------------
// Running probes

const helpers = ['closeOverlays', 'catchErrors', 'restoreNotes', 'openViews', 'drewSomething'];
const probeSource = readFileSync(join(here, 'probes.js'), 'utf8');

/** A function's source from probes.js, by name. Requires: it is declared there as `[export] [async] function name(`. */
function sourceOf(name: string): string {
    const at = probeSource.indexOf(`function ${name}(`);
    if (at < 0) throw new Error(`probes.js has no function ${name}`);
    const from = probeSource.slice(Math.max(0, at - 6), at) === 'async ' ? at - 6 : at;
    let depth = 0;
    for (let i = probeSource.indexOf('{', at); i < probeSource.length; i++) {
        if (probeSource[i] === '{') depth++;
        else if (probeSource[i] === '}' && --depth === 0) return probeSource.slice(from, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

async function run(session: Session, probe: string, arg: unknown, timeoutMs = 120_000): Promise<unknown> {
    if (process.env['COMPAT_TRACE']) console.log(`  ${probe} ${new Date().toISOString().slice(11, 19)}`);
    const prelude = helpers.map(sourceOf).join('\n');
    const expr = `(async () => { ${prelude}\n return (${sourceOf(probe)})(${JSON.stringify(arg ?? null)}); })()`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([session.page.evaluate(expr), new Promise((_r, reject) => (timer = setTimeout(() => reject(new Error('probe timed out')), timeoutMs)))]);
    } catch (e) {
        return { probeFailed: String(e).slice(0, 300) };
    } finally {
        clearTimeout(timer);
    }
}

interface Outcome {
    threw: string | null;
    errors: string[];
}

/** What a command or a ribbon icon did, and the plugin's views open after it, each with whether it drew anything. */
type CommandOutcome = Outcome & { views?: Record<string, boolean> };

interface PluginAnswers {
    load: { loaded: boolean; commands: string[]; ribbon: string[]; settingTab: boolean; views: string[]; openViews: Record<string, boolean> };
    /** By command id, and `ribbon <label>` for a ribbon icon. */
    behave: { commands: Record<string, CommandOutcome>; settings: (Outcome & { items: number }) | null };
    /** The views no command, ribbon icon or load opened, opened without a state. */
    views: Record<string, Outcome & { drew: boolean }> | ProbeFailed;
    render: Record<string, { blocks?: Record<string, 'drew' | 'empty' | 'not called'>; threw?: string; errors: string[] }> | ProbeFailed;
    errors: string[];
    /** Hosts the plugin tried to reach (the world is offline). */
    offline: string[];
}

interface ProbeFailed {
    probeFailed: string;
}

/** Whether a probe's answer is the failure `run` returns when the probe threw or timed out. */
function probeFailed(v: unknown): v is ProbeFailed {
    return !!v && typeof v === 'object' && typeof (v as Partial<ProbeFailed>).probeFailed === 'string';
}

interface Base {
    ribbon: string[];
    views: string[];
}

async function answerApi(
    world: World,
    paths: string[],
): Promise<{ api: { exports: Record<string, { kind: string; members: string[] }>; paths: Record<string, string> }; base: Base }> {
    const session = await world.open(vault({ 'Welcome.md': '# Welcome\n' }, []));
    try {
        return {
            api: (await run(session, 'probeApi', { paths })) as { exports: Record<string, { kind: string; members: string[] }>; paths: Record<string, string> },
            base: (await run(session, 'probeBase', null)) as Base,
        };
    } finally {
        await session.close();
    }
}

async function answerPlugin(world: World, plugin: CachedPlugin, base: Base): Promise<PluginAnswers> {
    const session: Session = await world.open(vault(NOTES, [plugin]));
    try {
        const load = (await run(session, 'probeLoad', { id: plugin.id, baseRibbon: base.ribbon, baseViews: base.views }, 30_000)) as PluginAnswers['load'];
        const loadErrors = session.errors.slice();
        const render = (await run(session, 'probeRender', { paths: ['fixture.md'] }, 60_000)) as PluginAnswers['render'];
        const ids = await run(session, 'probeCommands', { id: plugin.id }, 10_000);
        const commands: Record<string, CommandOutcome> = {};
        const act = async (name: string, action: { command: string } | { ribbon: string }) => {
            const r = await run(session, 'probeCommand', { ...action, notes: NOTES, note: 'fixture.md', cursor: CURSOR, views: load.views ?? [] }, 20_000);
            commands[name] = probeFailed(r) ? { threw: r.probeFailed, errors: [] } : (r as CommandOutcome);
        };
        for (const command of Array.isArray(ids) ? (ids as string[]).slice(0, MAX_COMMANDS) : []) await act(command, { command });
        for (const ribbon of load.ribbon ?? []) await act(`ribbon ${ribbon}`, { ribbon });
        const settings = await run(session, 'probeSettings', { id: plugin.id }, 20_000);
        const behave: PluginAnswers['behave'] = {
            commands,
            settings: probeFailed(settings) ? { threw: settings.probeFailed, errors: [], items: 0 } : (settings as (Outcome & { items: number }) | null),
        };
        const opened = openedViews(load, commands);
        const views = (await run(session, 'probeViews', { views: (load.views ?? []).filter(v => !(v in opened)) }, 60_000)) as PluginAnswers['views'];
        return { load, behave, views, render, errors: loadErrors.slice(0, 20), offline: [...session.offline].toSorted() };
    } finally {
        await session.close();
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Judging

/** The plugin's views that its load, a command or a ribbon icon opened, each with whether it drew anything. */
function openedViews(load: PluginAnswers['load'], commands: Record<string, CommandOutcome>): Record<string, boolean> {
    const out: Record<string, boolean> = {};
    for (const views of [load.openViews ?? {}, ...Object.values(commands).map(c => c.views ?? {})])
        for (const [type, drew] of Object.entries(views)) out[type] = (out[type] ?? false) || drew;
    return out;
}

type Ladder = 'fails to load' | 'loads' | 'registers' | 'runs' | 'renders';
const LADDER: Ladder[] = ['fails to load', 'loads', 'registers', 'runs', 'renders'];

const failed = (o: Outcome | undefined): string => (o ? (o.threw ?? o.errors[0] ?? '') : 'missing');

/**
 * The highest step a plugin reaches: it loads without errors; it registers what its code declares and finds every
 * name it uses; its commands, ribbon icons and settings run without errors and the views they open draw something; the
 * fixture renders without errors, and each of the plugin's code blocks in it is drawn. A view that nothing opened is
 * opened without a state; what it says then is noted, not judged.
 */
function judgePlugin(use: PluginUse, a: PluginAnswers, exports: Set<string>): { ladder: Ladder; notes: string[] } {
    const notes: string[] = a.offline?.length ? [`offline: tried ${a.offline.join(', ')}`] : [];
    if (!a.load?.loaded || a.errors.length) {
        notes.push(`load: ${a.load?.loaded ? 'errors' : 'not loaded'}`, ...a.errors.slice(0, 3));
        return { ladder: 'fails to load', notes };
    }
    const missingNames = use.exports.filter(n => !exports.has(n));
    const d = use.declares;
    const missingKinds = [
        d.commands && !a.load.commands.length && 'commands',
        d.settingTab && !a.load.settingTab && 'settings tab',
        d.views && !a.load.views.length && 'views',
    ].filter(Boolean);
    if (missingNames.length || missingKinds.length) {
        if (missingNames.length) notes.push(`uses names the module lacks: ${missingNames.join(', ')}`);
        if (missingKinds.length) notes.push(`its code declares, nothing registered: ${missingKinds.join(', ')}`);
        return { ladder: 'loads', notes };
    }
    const problems: string[] = [];
    for (const [cmd, o] of Object.entries(a.behave.commands)) if (failed(o)) problems.push(`command ${cmd}: ${failed(o)}`);
    if (a.behave.settings && failed(a.behave.settings)) problems.push(`settings: ${failed(a.behave.settings)}`);
    for (const [type, drew] of Object.entries(openedViews(a.load, a.behave.commands))) if (!drew) problems.push(`view ${type}: drew nothing`);
    notes.push(...problems);
    if (probeFailed(a.views)) notes.push(`views without a state: ${a.views.probeFailed}`);
    else for (const [type, o] of Object.entries(a.views)) if (failed(o)) notes.push(`view ${type} without a state: ${failed(o)}`);
    const runs = problems.length === 0;
    if (!runs) return { ladder: 'registers', notes };
    const r = probeFailed(a.render) ? { threw: a.render.probeFailed, errors: [] } : a.render['fixture.md'];
    const undrawn = Object.entries(r?.blocks ?? {}).filter(([, state]) => state !== 'drew');
    const rf = !r ? 'missing' : (r.threw ?? r.errors[0] ?? undrawn.map(([lang, state]) => `code block ${lang}: ${state}`).join('; '));
    if (rf) {
        notes.push(`render: ${rf}`);
        return { ladder: 'runs', notes };
    }
    return { ladder: 'renders', notes };
}

/** The api layer: every documented export exists with its kind, every documented method on its class; stubs fail. */
function judgeApi(api: { exports: Record<string, { kind: string; members: string[] }> }, dts: string): LayerResult {
    const layer = emptyLayer();
    for (const [name, doc] of documentedApi(dts)) {
        const e = api.exports[name];
        const want = doc.kind === 'class' || doc.kind === 'function' ? 'function' : null;
        const stub = STUBS.has(name) ? 'stub' : '';
        record(layer, `api:${name}`, !e ? 'missing' : want && e.kind !== want ? `is ${e.kind}, documented as ${doc.kind}` : stub);
        for (const m of doc.methods) record(layer, `api:${name}.${m}`, e?.members.includes(m) ? stub : 'missing');
    }
    return layer;
}

/** The uses layer: every name and `app` path the plugins' code reads exists in the engine. */
function judgeUses(uses: Map<string, PluginUse>, api: { exports: Record<string, unknown>; paths: Record<string, string> }): LayerResult {
    const layer = emptyLayer();
    const names = new Map<string, string[]>();
    const paths = new Map<string, string[]>();
    for (const [id, u] of uses) {
        for (const n of u.exports) names.set(n, [...(names.get(n) ?? []), id]);
        for (const p of u.appPaths) paths.set(p, [...(paths.get(p) ?? []), id]);
    }
    for (const [n, ids] of names) record(layer, `uses:${n}`, n in api.exports ? '' : `missing, used by ${ids.join(', ')}`);
    for (const [p, ids] of paths) record(layer, `uses:${p}`, (api.paths[p] ?? 'undefined') !== 'undefined' ? '' : `undefined, used by ${ids.join(', ')}`);
    return layer;
}

// ---------------------------------------------------------------------------------------------------------------------

async function startServer(port: string): Promise<() => void> {
    const appDir = join(here, '..', '..', '..', 'apps', 'vault');
    const proc = spawn('pnpm', ['exec', 'vite', '--port', port, '--strictPort'], { cwd: appDir, stdio: 'ignore', detached: true });
    for (let i = 0; i < 120; i++) {
        try {
            if ((await fetch(`http://localhost:${port}/`)).ok) break;
        } catch {
            await new Promise(r => setTimeout(r, 500));
        }
    }
    return () => {
        try {
            if (proc.pid) process.kill(-proc.pid, 'SIGTERM');
        } catch {
            /* gone */
        }
    };
}

async function main(): Promise<void> {
    const set = opts.set === 'heldout' || opts.set === 'all' ? opts.set : 'dev';
    const only = opts.only?.split(',');
    const reportDir = join(here, 'report');
    await mkdir(join(reportDir, 'plugins'), { recursive: true });
    const dts = join(here, '..', 'node_modules', 'obsidian', 'obsidian.d.ts');

    if (opts['update-lock']) await updateLock(opts.cache ?? '');
    if (opts['add-heldout']) await addHeldout(opts.cache ?? '', Number(opts['add-heldout']));
    let plugins = await pluginSet(opts.cache ?? '', set);
    if (only) plugins = plugins.filter(p => only.includes(p.id));
    const documented = new Set(documentedApi(dts).keys());
    const uses = new Map(plugins.map(p => [p.id, pluginUse(p.main, documented)]));
    const allPaths = [...new Set([...uses.values()].flatMap(u => u.appPaths))].toSorted();

    const stop = await startServer(opts.port ?? '5191');
    const world = await engineWorld(`http://localhost:${opts.port}/?harness`);
    const report: Report = { core: {}, plugins: {} };
    try {
        console.log('engine: api');
        const { api, base } = await answerApi(world, allPaths);
        report.core['api'] = judgeApi(api, dts);
        report.core['uses'] = judgeUses(uses, api);
        const exports = new Set(Object.keys(api.exports));
        const judge = async (p: CachedPlugin) => {
            console.log(`engine: ${p.id}`);
            const a = await answerPlugin(world, p, base);
            await writeFile(join(reportDir, 'plugins', `${p.id}.json`), JSON.stringify(a, null, 1));
            const ran = Object.values(a.behave.commands);
            const commands = { ran: ran.length, failed: ran.filter(o => failed(o)).length };
            report.plugins[p.id] = { rank: p.rank, commands, ...judgePlugin(uses.get(p.id) ?? pluginUse('', documented), a, exports) };
        };
        // Each plugin has a page of its own, so several are judged at once; the waits in a probe take most of its time.
        const queue = plugins.slice();
        const worker = async () => {
            for (let p = queue.shift(); p; p = queue.shift()) await judge(p);
        };
        await Promise.all(Array.from({ length: Number(opts.jobs) }, worker));
    } finally {
        await world.dispose();
        stop();
    }

    await writeFile(join(reportDir, 'report.json'), JSON.stringify(report, null, 1));
    await writeFile(join(reportDir, 'report.md'), markdownReport(report));
    console.log(markdownReport(report).split('\n## Failures')[0]);

    const baselineFile = join(here, 'baseline.json');
    const passing = passingChecks(report);
    if (opts['update-baseline']) await writeFile(baselineFile, `${JSON.stringify({ ...passing, plugins: passing.plugins.toSorted() }, null, 1)}\n`);
    if (opts.check && existsSync(baselineFile)) {
        const regressed = regressions(JSON.parse(readFileSync(baselineFile, 'utf8')) as Passing, passing);
        if (regressed.length) {
            console.error(`Regressions (${regressed.length}):\n${regressed.join('\n')}`);
            process.exitCode = 1;
        }
    }
}

/** Every check that passes, by key; plugins by each ladder step they reach. */
interface Report {
    core: Record<string, LayerResult>;
    plugins: Record<string, { rank: number; commands: { ran: number; failed: number }; ladder: Ladder; notes: string[] }>;
}

/** What passes: per core layer, each passing check's key; per plugin, each ladder step it reaches. */
interface Passing {
    core: Record<string, string[]>;
    plugins: string[];
}

function passingChecks(report: Report): Passing {
    const core: Record<string, string[]> = {};
    for (const [name, layer] of Object.entries(report.core)) core[name] = layer.passed.toSorted();
    const plugins: string[] = [];
    for (const [id, p] of Object.entries(report.plugins)) for (const step of LADDER.slice(1, LADDER.indexOf(p.ladder) + 1)) plugins.push(`plugin:${id} ${step}`);
    return { core, plugins };
}

/** What passed in `baseline` and does not now: a core check that fails or is no longer made, a plugin step no longer reached. */
function regressions(baseline: Passing, now: Passing): string[] {
    const out: string[] = [];
    for (const [name, keys] of Object.entries(baseline.core)) {
        const passing = new Set(now.core[name] ?? []);
        for (const key of keys) if (!passing.has(key)) out.push(key);
    }
    const reached = new Set(now.plugins);
    for (const key of baseline.plugins) if (!reached.has(key)) out.push(key);
    return out;
}

function markdownReport(report: Report): string {
    const lines = ['# Compatibility report', '', '| Layer | Pass | Fail | Total |', '| --- | ---: | ---: | ---: |'];
    for (const [name, l] of Object.entries(report.core)) lines.push(`| ${name} | ${l.passed.length} | ${Object.keys(l.failed).length} | ${l.total} |`);
    lines.push('', '| Rank | Plugin | Ladder | Commands |', '| ---: | --- | --- | ---: |');
    const works = (c: { ran: number; failed: number }) => `${c.ran - c.failed} of ${c.ran}`;
    for (const [id, p] of Object.entries(report.plugins).toSorted((a, b) => a[1].rank - b[1].rank)) lines.push(`| ${p.rank} | ${id} | ${p.ladder} | ${works(p.commands)} |`);
    const all = Object.values(report.plugins).map(p => p.commands);
    lines.push('', `Commands and ribbon icons that work: ${works({ ran: all.reduce((n, c) => n + c.ran, 0), failed: all.reduce((n, c) => n + c.failed, 0) })}`);
    const counts = LADDER.map(step => `${step}: ${Object.values(report.plugins).filter(p => LADDER.indexOf(p.ladder) >= LADDER.indexOf(step)).length}`);
    lines.push('', `At least: ${counts.slice(1).join(' · ')} (of ${Object.keys(report.plugins).length})`);
    lines.push('', '## Failures');
    for (const [name, l] of Object.entries(report.core)) {
        const d = Object.entries(l.failed);
        if (!d.length) continue;
        lines.push('', `### ${name}`, '');
        for (const [k, v] of d.slice(0, 200)) lines.push(`- \`${k}\` ${v}`);
        if (d.length > 200) lines.push(`- … ${d.length - 200} more`);
    }
    for (const [id, p] of Object.entries(report.plugins)) {
        if (!p.notes.length) continue;
        lines.push('', `### ${id}`, '');
        for (const n of p.notes.slice(0, 15)) lines.push(`- ${n}`);
    }
    return `${lines.join('\n')}\n`;
}

await main();

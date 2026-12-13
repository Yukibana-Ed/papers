import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { changedNames, locate, Machine, PDFTEX_LAYOUTS, PdftexNames, Run, type NameEntry } from '../src/index.ts';
import { built, engine, ENGINE_TIMEOUT, job, project } from './support.ts';

/** The version of the engine the tests run: the build's, else the installed package's. */
const installed: unknown = createRequire(import.meta.url)('@yukibana/pdftex-wasm/package.json');
const version = built('PDFTEX_WASM')?.version ?? (typeof installed === 'object' && installed !== null && 'version' in installed ? String(installed.version) : '');

const PREAMBLE = [
    '\\catcode`\\{=1 \\catcode`\\}=2 \\catcode`\\#=6 \\catcode`\\@=11 \\catcode`\\~=13',
    '\\long\\def\\@firstoftwo#1#2{#1}',
    '\\def\\greet#1{Hello #1\\relax}',
    '\\protected\\def\\prot{x}',
    '\\def\\!{bang}',
    '\\def~{tie}',
    '\\let\\alias\\relax',
    '\\input pause',
    '\\def\\later{y}\\def\\y{z}\\def~{tilde}\\let\\greet\\undefined',
    '\\input again',
    '\\end',
    '',
].join('\n');

/** What a file to pause in holds: the engine asks whether to pause every 256 turns of its main loop. */
const RELAXES = '\\relax\n'.repeat(600);

/** A run of the preamble paused once it opened `pause.tex`. */
function paused(): { run: Run; machine: Machine } {
    if (engine === null) throw new Error('no engine');
    const machine = new Machine(engine);
    const run = new Run({
        machine,
        job: { ...job, args: ['/bin/pdftex', '-ini', '-etex', '-interaction=batchmode', 'main.tex'] },
        project: project({ 'main.tex': PREAMBLE, 'pause.tex': RELAXES, 'again.tex': RELAXES }),
        pauseAfter: '/project/pause.tex',
    });
    expect(run.go()).toBe('paused');
    return { run, machine };
}

function byName(entries: readonly NameEntry[]): Map<string, NameEntry> {
    return new Map(entries.map(e => [e.n, e]));
}

describe.runIf(engine !== null)('the names of pdfTeX', { timeout: ENGINE_TIMEOUT }, () => {
    it('are where the layout pinned for the build says', () => {
        const { machine } = paused();
        expect(PDFTEX_LAYOUTS[version]).toEqual(locate(machine.bytes()));
    });

    it('are every control sequence, control symbol and active character, with meanings and category codes', () => {
        const layout = PDFTEX_LAYOUTS[version];
        if (layout === undefined) throw new Error(`no layout for ${version}`);
        const { machine } = paused();
        const names = byName(new PdftexNames(machine.bytes(), layout).entries());
        expect(names.get('greet')).toEqual({ n: 'greet', c: 'call', p: false, m: '#1->Hello #1\\relax ' });
        expect(names.get('@firstoftwo')).toEqual({ n: '@firstoftwo', c: 'long_call', p: false, m: '#1#2->#1' });
        expect(names.get('prot')).toEqual({ n: 'prot', c: 'call', p: true, m: '->x' });
        expect(names.get('!')).toEqual({ n: '!', c: 'call', p: false, m: '->bang' });
        expect(names.get('￿~')).toEqual({ n: '￿~', c: 'call', p: false, m: '->tie' });
        expect(names.get('alias')?.c).toBe('relax');
        expect(names.get('def')?.c).toBe('def');
        expect(names.get('hbox')?.c).toBe('make_box');
        expect(names.get('expandafter')?.c).toBe('expand_after');
        expect(names.has('later')).toBe(false);
        const reader = new PdftexNames(machine.bytes(), layout);
        expect([reader.defines('greet'), reader.defines('@firstoftwo'), reader.defines('later'), reader.defines('nothere')]).toEqual([true, true, false, false]);
        // \later is not met yet; \undefined is, once the stretch after the pause looked it up.
        expect([reader.entry('greet') > 0, reader.entry('later'), reader.entry('undefined')]).toEqual([true, -1, -1]);
        expect(names.has('undefined')).toBe(false);
        const cats = (names.get(' catcodes')?.m ?? '').split(' ').map(Number);
        expect([cats[92], cats[123], cats[125], cats[35], cats[64], cats[126], cats[65], cats[48], cats[37]]).toEqual([0, 1, 2, 6, 11, 13, 11, 12, 14]);
    });

    it('defined or undefined by a stretch of the run are the names it changed', () => {
        const layout = PDFTEX_LAYOUTS[version];
        if (layout === undefined) throw new Error(`no layout for ${version}`);
        const { run, machine } = paused();
        const before = machine.capture();
        const from = run.last;
        if (from === null) throw new Error('no snapshot');
        const stretch = new Run({ machine, job: run.job, project: run.project, from, pauseAfter: '/project/again.tex' });
        expect(stretch.go()).toBe('paused');
        expect(new PdftexNames(machine.bytes(), layout).entry('undefined')).toBeGreaterThan(0);
        const changed = changedNames(before, machine.capture(), new PdftexNames(machine.bytes(), layout), machine.bytes(), layout);
        expect(changed.toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
            { name: 'greet', defined: false },
            { name: 'later', defined: true },
            // Looking a name up enters it in the hash.
            { name: 'undefined', defined: false },
            // A one-letter name and an active character have only their eqtb entry.
            { name: 'y', defined: true },
            { name: '￿~', defined: true },
        ]);
    });
});

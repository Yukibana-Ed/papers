import { describe, expect, it } from 'vitest';
import { furthest, heldBytes, Machine, Run, Session, type Project, type Snapshot } from '../src/index.ts';
import { built, edited, engine, ENGINE_TIMEOUT, job, outputs, pdfPages, PREAMBLE, project, text, tree } from './support.ts';

const ready = engine !== null;
/** A machine that checks, at every capture and restore, that the engine marked every page it wrote. */
const machine = (): Machine => {
    if (engine === null) throw new Error('no engine');
    return new Machine(engine, { verify: true });
};

/** The outputs of a run of `p` from the start, without snapshots. */
function plain(p: Project): Map<string, Uint8Array> {
    const run = new Run({ machine: machine(), job, project: p });
    expect(run.go()).toBe('done');
    expect(run.exitCode).toBe(0);
    return outputs(run.outputs());
}

const three = project({
    'main.tex': `${PREAMBLE}\\pages{3}\n\\input one\n\\input two\n\\pages{2}\n\\end\n`,
    'one.tex': '\\pages{4}\n\\pages{1}\n\\pages{2}\n',
    'two.tex': '\\pages{5}\n\\pages{2}\n',
});

describe.runIf(ready)('a run', { timeout: ENGINE_TIMEOUT }, () => {
    it.runIf(built('PDFTEX_WASM') !== null)('is of the version and the TeX Live year the build was of', () => {
        const banner = text(plain(three).get('main.log')).split('\n')[0];
        expect(banner).toContain(`-${built('PDFTEX_WASM')?.version} (TeX Live ${built('PDFTEX_WASM')?.year})`);
    });

    it('makes a PDF with the pages shipped out', () => {
        const out = plain(three);
        expect(pdfPages(out.get('main.pdf'))).toBe(19);
        expect(text(out.get('main.log'))).toContain('Output written on main.pdf (19 pages');
    });

    it('puts a destination under a transformation where the transformation puts its point', () => {
        // Upstream's tests/destmatrix.tex (TeX Live r81329): destinations of the five kinds without dimensions, under
        // the identity and under a rotation, each in a node whose memory last held a destination 30bp high. All are
        // at (100bp, 100bp), the origin of the transformation; an engine without the fix moves six of them by 30bp.
        const kinds = String.raw`\d{xyz}\d{fith}\d{fitv}\d{fitbh}\d{fitbv}`;
        const out = plain(
            project({
                'main.tex':
                    String.raw`\catcode` +
                    '`' +
                    String.raw`\{=1 \catcode` +
                    '`' +
                    String.raw`\}=2 \catcode` +
                    '`' +
                    String.raw`\#=6
\pdfoutput=1 \pdfcompresslevel=0 \pdfobjcompresslevel=0
\pdfhorigin=0pt \pdfvorigin=0pt \pdfpagewidth=200bp \pdfpageheight=200bp
\countdef\n=1
\def\leftover{{\setbox0\hbox{\pdfdest num 99 fitr width 10bp height 30bp depth 20bp}}}
\def\d#1{\leftover\advance\n1 \pdfdest num\n #1}
\def\dests#1{\pdfsave\pdfsetmatrix{#1}${kinds}\pdfrestore}
\leftover
\shipout\vbox{\kern100bp \hbox{\kern100bp \dests{1 0 0 1}\dests{0 1 -1 0}}}
\end
`,
            }),
        );
        const destinations = text(out.get('main.pdf'))
            .split('\n')
            .filter(line => line.startsWith('[2 0 R /'));
        const once = ['[2 0 R /XYZ 100 100 null]', '[2 0 R /FitH 100]', '[2 0 R /FitV 100]', '[2 0 R /FitBH 100]', '[2 0 R /FitBV 100]'];
        expect(destinations).toEqual([...once, ...once]);
    });

    it('gives the same bytes when it pauses at every chance', () => {
        const want = plain(three);
        const run = new Run({ machine: machine(), job, project: three, snapshotEvery: 0 });
        expect(run.go()).toBe('done');
        expect(run.snapshots.length).toBeGreaterThan(19);
        expect(outputs(run.outputs())).toEqual(want);
    });

    it('goes on from any of its snapshots to the same bytes, in any order', () => {
        const want = plain(three);
        const m = machine();
        const run = new Run({ machine: m, job, project: three, snapshotEvery: 0 });
        run.go();
        // Backwards, so that a later resumption starts where an earlier one has already written its outputs past.
        for (const from of run.snapshots.toReversed()) {
            const again = new Run({ machine: m, job, project: three, from });
            expect(again.go()).toBe('done');
            expect(outputs(again.outputs())).toEqual(want);
        }
        const first = run.snapshots[0];
        const last = run.snapshots.at(-1);
        if (first === undefined || last === undefined) throw new Error('no snapshots');
        for (const from of [first, last, first]) {
            const again = new Run({ machine: m, job, project: three, from, snapshotEvery: 0 });
            again.go();
            expect(outputs(again.outputs())).toEqual(want);
        }
    });

    it('is told a file of the tree has the length and the time the tree gives it, and a file of the project the time of the job', () => {
        const brought = { ...tree({ '/bin/part.tex': new TextEncoder().encode('12345') }), time: (): number => 1_600_000_000 };
        const asks = String.raw`\message{<\pdffilesize{/bin/part.tex} \pdffilemoddate{/bin/part.tex} \pdffilemoddate{main.tex}>}`;
        const run = new Run({ machine: machine(), job: { ...job, tree: brought }, project: project({ 'main.tex': `${PREAMBLE}${asks}\n\\end\n` }) });
        expect(run.go()).toBe('done');
        // 2020-09-13 12:26:40 and 2023-11-14 22:13:20, UTC.
        expect(text(run.outputs().get('/project/main.log'))).toContain('<5 D:20200913122640Z D:20231114221320Z>');
    });

    it('holds once a page is out, shows what it has, and goes on', () => {
        const want = plain(three);
        const m = machine();
        const run = new Run({ machine: m, job, project: three, snapshotEvery: 0 });
        expect(run.go({ untilPage: 7 })).toBe('held');
        expect(run.pages.at(-1)?.[0]).toBe(7);
        expect(pdfPages(run.preview().get('/project/main.pdf'))).toBe(7);
        expect(run.go({ untilPage: 12 })).toBe('held');
        expect(pdfPages(run.preview().get('/project/main.pdf'))).toBe(12);
        expect(run.go()).toBe('done');
        expect(outputs(run.outputs())).toEqual(want);
    });

    it('pauses when the time is up and goes on after another run used the machine', () => {
        const want = plain(three);
        const m = machine();
        let clock = 0;
        const run = new Run({ machine: m, job, project: three, now: () => clock++ });
        let pauses = 0;
        for (let stop = run.go({ deadline: clock + 4 }); stop !== 'done'; stop = run.go({ deadline: clock + 4 })) {
            expect(stop).toBe('paused');
            pauses++;
            if (pauses % 3 === 0) new Run({ machine: m, job, project: three }).go();
        }
        expect(pauses).toBeGreaterThan(3);
        expect(outputs(run.outputs())).toEqual(want);
    });
});

describe.runIf(ready)('the time of a job', { timeout: ENGINE_TIMEOUT }, () => {
    it('is local in the zone the job names', () => {
        // 22:13:20 UTC on 14 November 2023.
        const p = project({ 'main.tex': `${PREAMBLE}\\message{day \\the\\day, minute \\the\\time, \\pdfcreationdate}\\end\n` });
        const log = (zone: number): string => {
            const run = new Run({ machine: machine(), job: { ...job, zone }, project: p });
            run.go();
            return text(run.outputs().get('/project/main.log'));
        };
        expect(log(0)).toContain('day 14, minute 1333, D:20231114221320Z');
        expect(log(7200)).toContain("day 15, minute 13, D:20231115001320+02'00'");
        expect(log(-34_200)).toContain("day 14, minute 763, D:20231114124320-09'30'");
    });
});

describe.runIf(ready)('a snapshot', { timeout: ENGINE_TIMEOUT }, () => {
    const m = ready ? machine() : null;
    const snapshots = (p: Project): Snapshot[] => {
        if (m === null) throw new Error('no engine');
        const run = new Run({ machine: m, job, project: p, snapshotEvery: 0 });
        run.go();
        return run.snapshots;
    };
    /** A run of `p` that goes on from the furthest of `from` that fits it. */
    const resumed = (from: Snapshot[], p: Project): { at: Snapshot | null; out: Map<string, Uint8Array> } => {
        if (m === null) throw new Error('no engine');
        const at = furthest(from, p);
        const run = new Run({ machine: m, job, project: p, ...(at === null ? {} : { from: at }) });
        run.go();
        return { at, out: outputs(run.outputs()) };
    };

    it('fits an edit after what the run had read, and no edit before', () => {
        const base = snapshots(three);
        const lines = ['\\pages{4}', '\\pages{1}', '\\pages{2}'];
        let before = -1;
        for (let line = 0; line < lines.length; line++) {
            const p = edited(three, 'one.tex', lines.map((l, i) => (i === line ? '\\pages{3}' : l)).join('\n') + '\n');
            const { at, out } = resumed(base, p);
            expect(out).toEqual(plain(p));
            // The later the edited line, the more of the first run is reused: 3 pages before one.tex, then its lines.
            expect(at?.pages).toBeGreaterThanOrEqual(3);
            expect(at?.pages ?? 0).toBeGreaterThan(before);
            before = at?.pages ?? 0;
        }
        const early = edited(three, 'main.tex', text(three.get('main.tex')).replace('\\pdfpagewidth=200pt', '\\pdfpagewidth=201pt'));
        const { at, out } = resumed(base, early);
        expect(at?.pages ?? 0).toBe(0);
        expect(out).toEqual(plain(early));
    });

    it('fits an edit of a file the run reads later, up to where it is read', () => {
        const base = snapshots(three);
        const p = edited(three, 'two.tex', '\\pages{1}\n');
        const { at, out } = resumed(base, p);
        expect(at?.pages).toBe(10);
        expect(out).toEqual(plain(p));
    });

    it('does not fit once a file the run found missing is there, or one it read is gone', () => {
        const asks = project({ 'main.tex': `${PREAMBLE}\\pages{2}\n\\openin1=extra \\ifeof1 \\pages{1}\\else \\pages{3}\\fi\n\\pages{2}\n\\end\n` });
        const base = snapshots(asks);
        const added = edited(asks, 'extra.tex', 'x\n');
        const { at, out } = resumed(base, added);
        expect(at?.pages).toBe(2);
        expect(pdfPages(out.get('main.pdf'))).toBe(7);
        expect(out).toEqual(plain(added));

        const removed: Project = new Map([...three].filter(([path]) => path !== 'two.tex'));
        const gone = furthest(snapshots(three), removed);
        expect(gone?.pages).toBe(10);
    });

    it('says what the run had observed before it: the bytes read of each file, and the paths it asked about', () => {
        const asks = project({
            'main.tex': `${PREAMBLE}\\openin1=extra \\pages{2}\n\\total=\\pdffilesize{data.txt}\n\\input one\n\\end\n`,
            'data.txt': '12345',
            'one.tex': '\\pages{1}\n\\pages{1}\n',
        });
        const at = snapshots(asks).find(s => s.pages === 3);
        if (at === undefined) throw new Error('no snapshot after the third page');
        const { files, paths } = Run.observed(at);
        expect([...files.keys()].toSorted()).toEqual(['main.tex', 'one.tex']);
        expect(text(files.get('one.tex')?.bytes)).toBe('\\pages{1}\n');
        expect(files.get('one.tex')?.whole).toBe(false);
        expect(text(asks.get('main.tex')).startsWith(text(files.get('main.tex')?.bytes))).toBe(true);
        expect(paths).toContainEqual(['kind', 'extra.tex', 0]);
        expect(paths).toContainEqual(['stat', 'data.txt', 1, 5]);
        expect(paths.every(o => !o[1].startsWith('/'))).toBe(true);
    });

    it('depends on the length of a file whose size the document asked for', () => {
        const sized = project({ 'main.tex': `${PREAMBLE}\\pages{2}\n\\total=\\pdffilesize{data.txt}\n\\pages{2}\n\\end\n`, 'data.txt': '12345' });
        const base = snapshots(sized);
        const same = edited(sized, 'data.txt', 'abcde');
        expect(furthest(base, same)?.pages).toBe(4);
        const longer = edited(sized, 'data.txt', '1234567');
        const { at, out } = resumed(base, longer);
        expect(at?.pages).toBe(2);
        expect(out).toEqual(plain(longer));
    });
});

describe.runIf(ready)('a session', { timeout: ENGINE_TIMEOUT }, () => {
    it('gives every edit the bytes of a run from the start, within its budget', () => {
        if (engine === null) throw new Error('no engine');
        const budget = 3 * 2 ** 20;
        const session = new Session({ module: engine, job, snapshotEvery: 0, budget, verify: true });
        let p = three;
        let reused = 0;
        for (let i = 0; i < 12; i++) {
            p = edited(p, 'two.tex', `\\pages{${1 + (i % 4)}}\n\\pages{2}\n`);
            const { pages } = session.edit(p);
            reused += pages;
            expect(session.advance({ untilPage: 12 })).toBe('held');
            expect(pdfPages(session.run.preview().get('/project/main.pdf'))).toBeGreaterThanOrEqual(12);
            if (i % 3 === 2) {
                expect(session.advance()).toBe('done');
                expect(outputs(session.run.outputs())).toEqual(plain(p));
            }
            expect(session.held).toBeLessThanOrEqual(budget + heldBytes([session.run.last?.memory ?? { chunks: [], size: 0 }]));
        }
        expect(reused).toBeGreaterThanOrEqual(11 * 10);
    });
});

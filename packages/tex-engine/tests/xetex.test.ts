import { describe, expect, it } from 'vitest';
import { furthest, Latex, Machine, Run, Session, type JobSettings, type LatexResult, type Project } from '../src/index.ts';
import { bibtex, built, edited, emptyTree, ENGINE_TIMEOUT, outputs, project, text, tree, xdvipdfmx, xetex } from './support.ts';

/** XeTeX's IniTeX on `main.tex` in `/project`, writing XDV, at a fixed time. */
const job: JobSettings = {
    tree: emptyTree,
    root: '/project',
    cwd: '/project',
    args: ['/bin/xetex', '-ini', '-interaction=batchmode', '-no-pdf', 'main.tex'],
    env: {},
    time: 1_700_000_000,
    zone: 0,
};

/** As the pdfTeX tests' preamble, for XeTeX: a small page, and `\pages{n}`, which ships out n pages of one rule each. */
const PREAMBLE =
    String.raw`\catcode` +
    '`' +
    String.raw`\{=1 \catcode` +
    '`' +
    String.raw`\}=2 \catcode` +
    '`' +
    String.raw`\#=6
\pdfpagewidth=200pt \pdfpageheight=100pt \hoffset=0pt \voffset=0pt
\countdef\n=10 \countdef\k=11 \countdef\total=12
\def\work{\advance\k by 1 \ifnum\k<300 \expandafter\work\fi}
\def\page{\global\advance\total by 1 \k=0 \work \shipout\vbox{\hrule width\total pt height 10pt}}
\def\pages#1{\n=#1 \more}
\def\more{\ifnum\n>0 \advance\n by -1 \page \expandafter\more\fi}
`;

const machine = (): Machine => {
    if (xetex === null) throw new Error('no engine');
    return new Machine(xetex, { verify: true });
};

function plain(p: Project): Map<string, Uint8Array> {
    const run = new Run({ machine: machine(), job, project: p });
    expect(run.go()).toBe('done');
    expect(run.exitCode).toBe(0);
    return outputs(run.outputs());
}

/** The PDF xdvipdfmx makes of `xdv`, written without compression. */
function pdfOf(xdv: Uint8Array | undefined): Uint8Array {
    if (xdv === undefined || xdvipdfmx === null) throw new Error('no XDV');
    const run = new Run({ machine: new Machine(xdvipdfmx), job: { ...job, args: ['/bin/xdvipdfmx', '-q', '-z', '0', 'main.xdv'] }, project: new Map([['main.xdv', xdv]]) });
    expect(run.go()).toBe('done');
    const out = run.outputs();
    expect(run.exitCode, text(out.get('<stderr>'))).toBe(0);
    return out.get('/project/main.pdf') ?? new Uint8Array(0);
}

function pages(pdf: Uint8Array): number {
    return text(pdf).match(/\/Type\s*\/Page\b(?!s)/g)?.length ?? 0;
}

const three = project({
    'main.tex': `${PREAMBLE}\\pages{3}\n\\input one\n\\input two\n\\pages{2}\n\\end\n`,
    'one.tex': '\\pages{4}\n\\pages{2}\n',
    'two.tex': '\\pages{5}\n\\pages{2}\n',
});

describe.runIf(xetex !== null)('a run of XeTeX', { timeout: ENGINE_TIMEOUT }, () => {
    it.runIf(built('XETEX_WASM') !== null)('is of the version and the TeX Live year the build was of', () => {
        const banner = text(plain(three).get('main.log')).split('\n')[0];
        expect(banner).toContain(`-${built('XETEX_WASM')?.version} (TeX Live ${built('XETEX_WASM')?.year})`);
    });

    it('makes an XDV file with the pages shipped out', () => {
        const out = plain(three);
        expect(out.get('main.xdv')?.length).toBeGreaterThan(0);
        expect(text(out.get('main.log'))).toContain('Output written on main.xdv (18 pages');
    });

    it('gives the same bytes when it pauses at every chance, and from any of its snapshots', () => {
        const want = plain(three);
        const m = machine();
        const run = new Run({ machine: m, job, project: three, snapshotEvery: 0 });
        expect(run.go()).toBe('done');
        expect(run.snapshots.length).toBeGreaterThan(18);
        expect(outputs(run.outputs())).toEqual(want);
        for (const from of run.snapshots.toReversed()) {
            const again = new Run({ machine: m, job, project: three, from });
            expect(again.go()).toBe('done');
            expect(outputs(again.outputs())).toEqual(want);
        }
    });

    it('goes on after an edit from before it, to the bytes of a run from the start', () => {
        const m = machine();
        const run = new Run({ machine: m, job, project: three, snapshotEvery: 0 });
        run.go();
        const changed = edited(three, 'two.tex', '\\pages{5}\n\\pages{6}\n');
        const from = furthest(run.snapshots, changed);
        expect(from?.pages).toBeGreaterThanOrEqual(9);
        const again = new Run({ machine: m, job, project: changed, ...(from === null ? {} : { from }) });
        expect(again.go()).toBe('done');
        expect(outputs(again.outputs())).toEqual(plain(changed));
    });
});

describe.runIf(xetex !== null && xdvipdfmx !== null)('xdvipdfmx', { timeout: ENGINE_TIMEOUT }, () => {
    it('makes a PDF of the XDV file', () => {
        expect(pages(pdfOf(plain(three).get('main.xdv')))).toBe(18);
    });

    it('makes the same PDF when it goes on from where it read its configuration', () => {
        if (xdvipdfmx === null) throw new Error('no xdvipdfmx');
        const session = new Session({ module: xdvipdfmx, job: { ...job, args: ['/bin/xdvipdfmx', '-q', '-E', '-z', '0', 'main.xdv'] }, snapshotEvery: 0 });
        for (const [i, p] of [three, edited(three, 'two.tex', '\\pages{1}\n'), three].entries()) {
            const xdv = plain(p).get('main.xdv');
            if (xdv === undefined) throw new Error('no XDV');
            const resumed = session.edit(new Map([['main.xdv', xdv]]));
            expect(session.advance()).toBe('done');
            // Every run but the first goes on from the snapshot.
            expect(resumed.from > 0).toBe(i > 0);
            expect(session.run.outputs().get('/project/main.pdf')).toEqual(pdfOf(xdv));
        }
        expect(session.snapshots).toBe(1);
    });

    it('makes a PDF of the pages out when a run of XeTeX holds', () => {
        const run = new Run({ machine: machine(), job, project: three, snapshotEvery: 0 });
        expect(run.go({ untilPage: 7 })).toBe('held');
        expect(pages(pdfOf(run.preview().get('/project/main.xdv')))).toBe(7);
        expect(run.go()).toBe('done');
        expect(outputs(run.outputs())).toEqual(plain(three));
    });
});

/** A document that reads, from its .aux, how many pages the pass before shipped out, and ships out that many and one
 *  more again: it settles on the second pass. */
const DOCUMENT = String.raw`\openin4=main.aux \ifeof4 \def\before{0}\else \read4 to \before \closein4 \fi
\pages{2}\input more
\immediate\openout3=main.aux \immediate\write3{\the\total}\immediate\closeout3
\ifnum\before>0 \pages{1}\fi
\end
`;

describe.runIf(xetex !== null && xdvipdfmx !== null)('a XeLaTeX document', { timeout: ENGINE_TIMEOUT }, () => {
    const format = (): Uint8Array => {
        const run = new Run({ machine: machine(), job, project: project({ 'main.tex': `${PREAMBLE}\\dump\n` }) });
        expect(run.go()).toBe('done');
        const made = run.outputs().get('/project/main.fmt');
        if (made === undefined) throw new Error(text(run.outputs().get('/project/main.log')));
        return made.slice();
    };
    const latex = (): Latex => {
        if (xetex === null || xdvipdfmx === null) throw new Error('no engine');
        return new Latex({
            flavor: 'xelatex',
            engine: xetex,
            bibtex,
            xdvipdfmx,
            tree: tree({ '/fmt/test.fmt': format() }),
            program: '/bin/xetex',
            format: 'test',
            time: job.time,
            zone: 0,
        });
    };
    const settle = (l: Latex): LatexResult => {
        while (l.working) l.work(Infinity);
        if (l.result === null) throw new Error('no pass finished');
        return l.result;
    };
    const sources = project({ 'main.tex': DOCUMENT, 'more.tex': '\\pages{3}\n' });

    it('is made a PDF by xdvipdfmx at every pass, and settles', () => {
        const l = latex();
        l.set(sources, 'main.tex');
        const r = settle(l);
        expect(r.ok, r.terminal).toBe(true);
        expect(r.pass).toBe(2);
        expect(r.log).toContain('Output written on main.xdv (6 pages');
        expect(text(r.pdf?.subarray(0, 5))).toBe('%PDF-');
    });

    it('is, after an edit, what a build from nothing makes', () => {
        const l = latex();
        l.set(sources, 'main.tex');
        settle(l);
        const changed = edited(sources, 'more.tex', '\\pages{5}\n');
        l.set(changed, 'main.tex');
        const after = settle(l);
        const fresh = latex();
        fresh.set(changed, 'main.tex');
        const want = settle(fresh);
        expect(after.log).toContain('Output written on main.xdv (8 pages');
        expect(after.pdf).toEqual(want.pdf);
        expect(after.log).toBe(want.log);
    });
});

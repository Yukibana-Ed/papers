import { describe, expect, it } from 'vitest';
import { furthest, Machine, Run, type JobSettings, type Project } from '../src/index.ts';
import { built, edited, emptyTree, ENGINE_TIMEOUT, luahbtex, outputs, pdfPages, project, text } from './support.ts';

/** LuaTeX's IniTeX on `main.tex` in `/project`, at a fixed time. */
const job: JobSettings = {
    tree: emptyTree,
    root: '/project',
    cwd: '/project',
    args: ['/bin/luahbtex', '-ini', '-interaction=batchmode', 'main.tex'],
    env: {},
    time: 1_700_000_000,
    zone: 0,
};

/** As the pdfTeX tests' preamble, in LuaTeX's terms, with some Lua at every page: PDF output without compression, a
 *  small page, and `\pages{n}`, which ships out n pages of one rule each. */
const PREAMBLE =
    String.raw`\catcode` +
    '`' +
    String.raw`\{=1 \catcode` +
    '`' +
    String.raw`\}=2 \catcode` +
    '`' +
    String.raw`\#=6
\directlua{tex.enableprimitives('', tex.extraprimitives())}
\outputmode=1 \pdfvariable compresslevel=0 \pdfvariable objcompresslevel=0
\pagewidth=200pt \pageheight=100pt \hoffset=0pt \voffset=0pt
\countdef\n=10 \countdef\k=11 \countdef\total=12
\def\work{\advance\k by 1 \ifnum\k<300 \expandafter\work\fi}
\def\page{\global\advance\total by 1 \k=0 \work \shipout\vbox{\hrule width\directlua{tex.sprint(tex.count[12])}pt height 10pt}}
\def\pages#1{\n=#1 \more}
\def\more{\ifnum\n>0 \advance\n by -1 \page \expandafter\more\fi}
`;

const machine = (): Machine => {
    if (luahbtex === null) throw new Error('no engine');
    return new Machine(luahbtex, { verify: true });
};

function plain(p: Project): Map<string, Uint8Array> {
    const run = new Run({ machine: machine(), job, project: p });
    expect(run.go()).toBe('done');
    expect(run.exitCode).toBe(0);
    return outputs(run.outputs());
}

const three = project({
    'main.tex': `${PREAMBLE}\\pages{3}\n\\input one\n\\input two\n\\pages{2}\n\\end\n`,
    'one.tex': '\\pages{4}\n\\directlua{tex.print(string.char(92) .. "pages{1}")}\n\\pages{2}\n',
    'two.tex': '\\pages{5}\n\\pages{2}\n',
});

describe.runIf(luahbtex !== null)('a run of LuaTeX', { timeout: ENGINE_TIMEOUT }, () => {
    it.runIf(built('LUAHBTEX_WASM') !== null)('is of the version and the TeX Live year the build was of', () => {
        const banner = text(plain(three).get('main.log')).split('\n')[0];
        expect(banner).toContain(`Version ${built('LUAHBTEX_WASM')?.version} (TeX Live ${built('LUAHBTEX_WASM')?.year})`);
    });

    it('makes a PDF with the pages shipped out', () => {
        const out = plain(three);
        expect(pdfPages(out.get('main.pdf'))).toBe(19);
        expect(text(out.get('main.log'))).toContain('Output written on main.pdf (19 pages');
    });

    it('gives the same bytes when it pauses at every chance, and from any of its snapshots', () => {
        const want = plain(three);
        const m = machine();
        const run = new Run({ machine: m, job, project: three, snapshotEvery: 0 });
        expect(run.go()).toBe('done');
        expect(run.snapshots.length).toBeGreaterThan(19);
        expect(outputs(run.outputs())).toEqual(want);
        for (const from of run.snapshots.toReversed()) {
            const again = new Run({ machine: m, job, project: three, from });
            expect(again.go()).toBe('done');
            expect(outputs(again.outputs())).toEqual(want);
        }
    });

    it('holds once a page is out and shows what it has', () => {
        const m = machine();
        const run = new Run({ machine: m, job, project: three, snapshotEvery: 0 });
        expect(run.go({ untilPage: 7 })).toBe('held');
        expect(pdfPages(run.preview().get('/project/main.pdf'))).toBe(7);
        expect(run.go()).toBe('done');
        expect(outputs(run.outputs())).toEqual(plain(three));
    });

    it('goes on after an edit from before it, to the bytes of a run from the start', () => {
        const m = machine();
        const run = new Run({ machine: m, job, project: three, snapshotEvery: 0 });
        run.go();
        const changed = edited(three, 'two.tex', '\\pages{5}\n\\pages{6}\n');
        const from = furthest(run.snapshots, changed);
        expect(from?.pages).toBeGreaterThanOrEqual(10);
        const again = new Run({ machine: m, job, project: changed, ...(from === null ? {} : { from }) });
        expect(again.go()).toBe('done');
        expect(outputs(again.outputs())).toEqual(plain(changed));
    });

    it('makes directories where it is let to, and sees them and what it wrote in them', () => {
        const run = new Run({
            machine: machine(),
            job,
            project: project({
                'main.tex':
                    String.raw`\catcode` +
                    '`' +
                    String.raw`\{=1 \catcode` +
                    '`' +
                    String.raw`\}=2
\directlua{
  assert(lfs.mkdir('made'))
  assert(lfs.isdir('made'))
  assert(not lfs.mkdir('made'))
  local f = io.open('made/x.txt', 'w') f:write('x') f:close()
  local names = {} for n in lfs.dir('made') do names[#names + 1] = n end
  texio.write_nl('seen: ' .. table.concat(names, ' '))
  assert(not lfs.mkdir('gone/deeper'))
}\end
`,
            }),
        });
        expect(run.go()).toBe('done');
        expect(text(run.outputs().get('/project/main.log'))).toContain('seen: x.txt');
        expect(run.exitCode).toBe(0);
    });
});

# The pdfTeX the preview runs

The preview keeps a LaTeX document built while it is typed: a run of pdfTeX pauses between two commands of the document,
the host keeps what the engine's memory was there, and after an edit the next run goes on from the last such place
before the edit (`packages/tex-engine`). For that the engine must be a module that can pause and whose every question to
the outside goes through the host, which no published build is. So Papers builds it itself: pdfTeX and BibTeX from TeX
Live's sources, with the patches here.

- `upstream.json`: the Emscripten release, and for each TeX Live year: its sources, pdfTeX's version, and `build`, the
  number of our build of that version (see "Every TeX Live year").
- `patches/0*.patch`: applied to the sources. `MODIFICATIONS.md` says what each changes and why. `patches/<year>/` holds
  a year's own version of a patch that does not apply to that year's sources.
- `sources.sh`: what the build scripts of every engine share: reading `upstream.json` and fetching a year's sources.
- `newer.sh`: whether TeX Live fixed an engine of its current year after the sources pinned (see below).
- `src/`: what is added: the pause (`inc.c`, `inc.h`), the host interface in place of the system's files (`host.c`), the
  entry of a program that does not pause (`plain.c`), and the pass that makes a module mark the pages it writes
  (`dirty.mjs`).
- `build.sh <year> <work> <out>`: builds `pdftex.wasm` and `bibtex8.wasm` of a year, checks them with the tests of
  `packages/tex-engine`, and packs them as `pdftex-wasm-<version>-yb.<build>.tgz` with the patches and `src/` inside.

`.github/workflows/pdftex-wasm.yml` runs it for every year: twice on every pull request that changes this folder (the
two archives must be identical), and, by hand on main, into a release per year (one that exists must be the same
archive).

## Every TeX Live year

A project is locked to a TeX Live snapshot, and a snapshot belongs to the TeX Live year that was current on its date:
TeX Live of year Y is released around March of Y and its packages change until the freeze before Y+1. Packages use an
engine's new primitives a year or two after it gets them, so an older engine cannot run newer packages, while the
newest pdfTeX gives the same pages on every older year's packages (LuaTeX does not: its line breaks change between
releases). So every year from 2020 has its build, from the sources of the programs TeX Live shipped that year:

- 2020 and the current year: the release's source archive, by SHA-256.
- 2021 to 2025: the head of TeX Live's branch of the year, by commit (`branch<year>` of
  https://github.com/TeX-Live/texlive-source). TeX Live fixes a year's programs on that branch after the release and rebuilds them for a serious bug
  (pdfTeX 1.40.23 in 2021 and 1.40.28 in 2025, LuaTeX 1.13.2 and 1.22.0), and its final binaries are that branch's
  versions. A commit's files all get the entry's `time`, so that the build sees none of autotools' inputs newer than its
  outputs.

The modules hold the paths of the sources' assertions, relative to the work directory: a work directory is one year's
(no year in its paths), and a commit's sources may name their directory (`directory`, else `texlive-source-<commit>`).

Every engine's patches apply to every year's sources, with offsets; one hunk of XeTeX's xdvipdfmx patch has its own
version for 2020 (`packages/xetex-wasm/patches/2020/`).

`.github/workflows/engine-updates.yml` runs `newer.sh` for each engine once a month: when the head of the current year's
branch is not the pinned commit, it builds the engine from there with the year's entry otherwise unchanged (the
sources' directory too) and compares the modules with the released ones. When they differ (TeX Live fixed the engine), or when TeX Live's next year has a
branch, it says so in an issue; the new pin is then a new build as below.

The modules are TeX Live's programs and stay under their licences (pdfTeX: GPL 2 or later; BibTeX 8-bit: GPL 2 or
later). What this folder adds is under the same terms.

## A new build

Change a patch, `src/` or a year of `upstream.json`, and raise `build` of every year whose archive changes (or set it to
1 for a new upstream version). Every run checks each year whose build is released already against its release, so a
change that changes an archive fails until its build is raised. After the merge, run the workflow on main with
`release`. A release is never replaced.

A format is only good for the engine that made it: whatever dumps the LaTeX format must run the same build. So the
site moves to a new build in three steps, and has an engine at each:

1. The release becomes the `@yukibana/pdftex-wasm` dependency (the catalog of `pnpm-workspace.yaml`).
2. The Assets workflow, with `pdftex`, uploads that build's modules and the format they dump from the TeX Live the
   site serves, beside the build in use.
3. `PDFTEX_BUILD` (`apps/content/src/lib/pdftex-assets.ts`) names the new build. Pages ask for the engine by build, so
   one that was loaded before keeps the build it has.

## What each change costs and buys

Measured on 22 arXiv papers (pdfLaTeX, 6 to 52 pages) in Node 22 on one machine, with engines built from this recipe
with and without each change. A plain run is one pass from start to end with no snapshots, the least of 6 runs per
paper; the ratio is the geometric mean over the papers. A typing session is 16 words typed at two places of each
paper (301 keystrokes that hold at the page in view); the time is from the keystroke to that page being shipped out.
Every session ended with the bytes of a run from the start.

| Change | Plain run | Typing: page shipped, median (90th percentile) |
| --- | --- | --- |
| Upstream pdfTeX, as built here | 1 | no pausing: a run from the start each time, about 1.6 s median |
| + pause at the main loop (0001) | 1.00 (0.91 to 1.08 per paper: noise) | needed for everything below |
| + kpathsea asks without size and time (0002) | 0.98 (noise) | 34 ms (145 ms); without it 1,595 ms (3,326 ms) |
| + write tracking (`dirty.mjs`) | 1.12 (1.04 to 1.17) | 34 ms (145 ms); without it 124 ms (289 ms) |

- Without 0002, kpathsea's `stat` of the main file hands its length to the run before the first line is read, so
  every edit that changes the length makes every snapshot unusable and each keystroke starts the job again.
- Without write tracking the host compares every page of the memory at each snapshot and each resumption: 68 ms a
  snapshot against 4 ms, 21 ms a resumption against 1.4 ms, and a first pass that takes snapshots 3.5 s against
  1.8 s (medians). Its price is the 12% on a pass.
- Upstream's `\pdfdest` fix (0003) is for correctness: upstream's `destmatrix.tex` has 6 of its 10 destinations 30bp
  off without it and none with it (the host library's tests hold this). Built with and without it, 18 of the 22 papers
  gave the same PDF bytes (none has a destination under a transformation), the full build took 1.005 times as long
  (0.95 to 1.06 per paper: noise), and the two engines dump the same LaTeX format, byte for byte.
- The local time (`host.c`) changes no timing: without it `\today` is the UTC day.


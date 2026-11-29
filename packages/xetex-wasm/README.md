# The XeTeX the preview runs

XeLaTeX documents are kept built while they are typed the way pdfLaTeX and LuaLaTeX documents are
(`packages/pdftex-wasm`, `packages/luatex-wasm`, `packages/tex-engine`): the engine pauses between two commands of the
document, and after an edit the next run goes on from the last such place before the edit. XeTeX writes XDV, and
xdvipdfmx makes the PDF of it, as the `xelatex` command has it do. This folder builds both from TeX Live's sources.

- `upstream.json`: the Emscripten release, and for each TeX Live year: its sources, XeTeX's version, and `build`, the
  number of our build of that version (`packages/pdftex-wasm/README.md`, "Every TeX Live year").
- `patches/0*.patch`: applied to the sources, after the kpathsea patch of `packages/pdftex-wasm`. `MODIFICATIONS.md`
  says what each changes and why.
- `src/inc.c`: the pause, for XeTeX's main loop; `src/drive.c` the one pause of xdvipdfmx, once it has read its
  configuration. The host interface (`host.c`, `inc.h`) and the pass that makes a module mark the pages it writes
  (`dirty.mjs`) are the ones of `packages/pdftex-wasm`: every engine talks to one host.
- `src/fontconfig/`: the fontconfig XeTeX finds fonts by name with. It answers from an index of the installation's
  fonts (`fontconfig.c` says what the index holds), not from the fonts of a machine. `list.c` writes fontconfig's part
  of the index, natively, with the machine's fontconfig; `src/facts.cpp` then has XeTeX add what it reads of each font
  itself, so that finding a font by name never opens (or downloads) the fonts it is not.
- `src/icudata.c`: ICU's data, inside the module, without what XeTeX does not use (`build.sh` says what).
- `build.sh <year> <work> <out>`: has TeX Live's own build of the year make XeTeX's and xdvipdfmx's libraries for
  WebAssembly, links `xetex.wasm` and `xdvipdfmx.wasm`, checks them with the tests of `packages/tex-engine`, and packs
  them as `xetex-wasm-<version>-yb.<build>.tgz` with the patches and `src/` inside.

`.github/workflows/xetex-wasm.yml` runs it: twice on every pull request that changes this folder or what it shares
with `packages/pdftex-wasm` (the two archives must be identical), and, by hand on main, into a release.

## The index of fonts

For a TeX Live installation at `<texlive>`, served to the engine at `/texlive`:

    cc -O2 -o list src/fontconfig/list.c $(pkg-config --cflags --libs fontconfig)
    list <texlive> /texlive <texlive>/texmf-dist/fonts/opentype <texlive>/texmf-dist/fonts/truetype \
        <texlive>/texmf-dist/fonts/type1 >fonts.tsv

(the folders of TeX Live's own fontconfig configuration, in its order), then a run of `xetex.wasm` with
`FONTCONFIG_INDEX=fonts.tsv` and `XETEX_FONT_FACTS=<the index to write>` in its environment, over that installation.
A run of a document is given the index in `FONTCONFIG_INDEX`. For TeX Live 2026's 11,594 outline fonts the index is
2.5 MB; XeTeX's reading of it takes 37 s.

## Licences

XeTeX is under its own permissive licence (`LICENSE`, the X11 licence), xdvipdfmx under the GNU General Public
License, version 2 or later (`LICENSE.xdvipdfmx`). What this folder adds to each is under the same terms as it.

## A new build

As for pdfTeX: change a patch, `src/` or `upstream.json`, and raise `build`. After the merge, run the workflow on main
with `release`. A release is never replaced. A change to the shared host interface is a new build of every engine. An
index of fonts is made by the engine build that reads it: a new build makes its index again.

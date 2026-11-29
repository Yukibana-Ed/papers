# The LuaTeX the preview runs

LuaLaTeX documents are kept built while they are typed the way pdfLaTeX documents are (`packages/pdftex-wasm`,
`packages/tex-engine`): the engine pauses between two commands of the document, and after an edit the next run goes on
from the last such place before the edit. This folder builds that engine: LuaHBTeX from TeX Live's sources.

- `upstream.json`: TeX Live's source archive and its SHA-256, LuaTeX's version, the Emscripten release, and `build`,
  the number of our build of that version.
- `patches/0*.patch`: applied to the sources, after the kpathsea patch of `packages/pdftex-wasm`. `MODIFICATIONS.md`
  says what each changes and why.
- `src/inc.c`: the pause, for LuaTeX's main loop. The host interface (`host.c`, `inc.h`) and the pass that makes a
  module mark the pages it writes (`dirty.mjs`) are the ones of `packages/pdftex-wasm`: both engines talk to one host.
- `build.sh`: has TeX Live's own build make LuaHBTeX's libraries for WebAssembly, links `luahbtex.wasm`, checks it with
  the tests of `packages/tex-engine`, and packs it as `luatex-wasm-<version>-yb.<build>.tgz` with the patches and
  `src/` inside.

`.github/workflows/luatex-wasm.yml` runs it: twice on every pull request that changes this folder or what it shares
with `packages/pdftex-wasm` (the two archives must be identical), and, by hand on main, into a release.

The module is TeX Live's program and stays under its licence (GPL 2 or later). What this folder adds is under the same
terms.

## A new build

As for pdfTeX: change a patch, `src/` or `upstream.json`, and raise `build`. After the merge, run the workflow on main
with `release`. A release is never replaced. A change to the shared host interface is a new build of both engines.

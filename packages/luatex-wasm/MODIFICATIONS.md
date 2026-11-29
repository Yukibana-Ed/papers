# Changes from upstream

This is LuaHBTeX 1.24.0 (TeX Live 2026, https://tug.org/texlive/), built for WebAssembly by Yukibana Papers
(https://github.com/Yukibana-Ed/papers, `packages/luatex-wasm`) from the source archive `BUILDINFO.json` of its release
names, with the patches in `patches/` and the files in `src/`. LuaTeX is under the GNU General Public License, version
2 or later (`LICENSE`); so are these changes.

The purpose: a run of LuaTeX that can pause, be copied, and go on from a copy, so that after an edit the document is
typeset from the last place the edit did not reach, with the same bytes as a run from the start.

- `patches/0001-pause-at-the-main-loop.patch` (`maincontrol.c`, `mainbody.c`, `pdfshipout.c`; 25 lines). At the head
  of its main loop, `main_control` asks the host whether to pause (`inc_tick`, every 256 turns and after each page),
  and when it is entered for a paused run it goes on at the loop head instead of starting the job. Only the main
  control of the job itself pauses (`inc_outer`), not one that Lua or an alignment entered from inside it.
  `ship_out` tells the host the number of each page it ships (`inc_page`). Nothing else of the engine is changed by us:
  what it typesets and writes is upstream's.
- `patches/0002-kpathsea-asks-the-host.patch` (kpathsea, under `INC_HOST`, 2 files), the patch of
  `packages/pdftex-wasm`. Whether a path is a file or a directory is asked from the host without the file's size or
  times (`dir.c`, `readable.c`), so that a run does not depend on the length of a file it only looked for. kpathsea's
  searches are upstream's.
- `src/host.c` (of `packages/pdftex-wasm`) answers the C library's file system calls from the host's imports, and its
  local time is the host's; `src/inc.c` is the pause itself (a `longjmp` out of the main loop to the host's call) and
  the calls `inc_main`, `inc_resume` and `inc_finish`.
- `src/dirty.mjs` (of `packages/pdftex-wasm`) rewrites the linked module so that every instruction that writes memory
  first marks its 4 KiB page in a table: the host then copies and restores only the pages a run wrote.

Lua 5.3, HarfBuzz, Graphite, pplib, zziplib, libpng and zlib are the copies in TeX Live's source tree, unchanged, built
by TeX Live's own build for WebAssembly. LuaJIT and the programs of that build are not made. The module is linked with
Emscripten as standalone WebAssembly, without JavaScript of its own.

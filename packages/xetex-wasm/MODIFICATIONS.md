# Changes from upstream

This is XeTeX 0.999998 and xdvipdfmx (TeX Live 2026, https://tug.org/texlive/), built for WebAssembly by Yukibana
Papers (https://github.com/Yukibana-Ed/papers, `packages/xetex-wasm`) from the source archive `BUILDINFO.json` of its
release names, with the patches in `patches/` and the files in `src/`. XeTeX is under its own licence (`LICENSE`),
xdvipdfmx under the GNU General Public License, version 2 or later (`LICENSE.xdvipdfmx`); the changes to each are
under the same terms as it.

The purpose: a run of XeTeX that can pause, be copied, and go on from a copy, so that after an edit the document is
typeset from the last place the edit did not reach, with the same bytes as a run from the start; and fonts found by
name in a TeX Live installation whose files are downloaded only when a document uses them.

- `patches/0001-pause-at-the-main-loop.patch` (`xetex.web`, `xetex.defines`, `xetex.h`; 15 lines). As in pdfTeX: at
  the head of its main loop, `main_control` asks the host whether to pause (`inc_tick`, every 256 turns and after each
  page), and when it is entered for a paused run it goes on at the loop head instead of starting the job. `ship_out`
  tells the host the number of each page it ships (`inc_page`).
- `patches/0002-kpathsea-asks-the-host.patch` (kpathsea, under `INC_HOST`, 2 files), the patch of
  `packages/pdftex-wasm`. Whether a path is a file or a directory is asked from the host without the file's size or
  times, so that a run does not depend on the length of a file it only looked for.
- `patches/0003-xdvipdfmx-pauses-after-its-configuration.patch` (`dvipdfmx.c`, under `__EMSCRIPTEN__`; 24 lines).
  xdvipdfmx's `main` is cut in two where it has read its configuration and font maps: the rest is `increst`, and
  between the two `incready` lets the host pause the run. What comes before is the same for every DVI file, so the host
  starts each later run from a copy taken there (450 ms to 120 ms a run for a 7-page paper, with the same PDF).
- `patches/0004-fonts-by-name-from-the-index.patch` (`XeTeXFontMgr_FC.cpp`, under `__EMSCRIPTEN__`; 48 lines). When
  XeTeX looks for a font by name it opens fonts to read their names (`readNames`) and their optical size, weight,
  width, slant and style (`getOpSizeRecAndStyleFlags`): the fonts of the family it found, or every font of the
  installation when the name is none of fontconfig's (11,594 fonts, 1.8 GB). For a font of the index that has these,
  the two functions take them from the index instead of opening the font. XeTeX itself wrote them there, with the same
  two functions (`src/facts.cpp`). On 1,664 names (full names, families, PostScript names, family-style, `/B`, `/I`,
  missing names) the log is the same as when every font is opened, with 622 font files read instead of 13,642.
- `src/fontconfig/` replaces the fontconfig library: it lists the fonts of an index, one line a face, which `list.c`
  writes with fontconfig itself (the same pattern and properties XeTeX asks for, the fonts of TeX Live's own fontconfig
  configuration, sorted by path), and `facts.cpp` completes.
- `src/host.c` (of `packages/pdftex-wasm`) answers the C library's file system calls from the host's imports, and its
  local time is the host's; `src/inc.c` is the pause itself (a `longjmp` out of the main loop to the host's call) and
  the calls `inc_main`, `inc_resume` and `inc_finish`; `src/drive.c` is xdvipdfmx's.
- `src/dirty.mjs` (of `packages/pdftex-wasm`) rewrites the linked modules so that every instruction that writes memory
  first marks its 4 KiB page in a table: the host then copies and restores only the pages a run wrote.
- ICU's data is linked into XeTeX (`src/icudata.c`) without collation, transliteration, number spelling, units, the
  character names, confusables, the other normalizations and the locales' top-level data (`src/icu-data-removed.txt`
  lists them): 9.7 MB instead of 27.6 MB. XeTeX uses ICU's converters, line break iterators and bidi, which stay whole.
  Line breaking in 14 locales, 15 input encodings and 22 papers give the same output as with the whole data.

ICU, HarfBuzz, Graphite, TECkit, FreeType, pplib, libpng, libpaper and zlib are the copies in TeX Live's source tree,
unchanged, built by TeX Live's own build for WebAssembly. The modules are linked with Emscripten as standalone
WebAssembly, without JavaScript of their own.

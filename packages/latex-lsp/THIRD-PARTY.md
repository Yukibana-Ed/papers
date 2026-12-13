# Licences and provenance

- **Code** (`src/`, the build files): Apache-2.0, as the repository (`LICENSE`). Its dependencies are serde and
  serde_json (MIT OR Apache-2.0), and toml for the tests only (MIT OR Apache-2.0).
- **`contracts/*.toml`**: written by hand for this server; CC0-1.0.
- **`data/package-data.json`**: CC0-1.0. Facts about the interfaces of LaTeX packages and classes: the names of the
  commands and environments each defines, how many arguments of which kind each takes, and what a command does to the
  definitions (its effects). They were read from the memory of our pdfTeX 1.40.29 (`@yukibana/pdftex-wasm`) on TeX
  Live 2026-11-28 after loading each package, and from the effect and environment probes the lab ran in that engine,
  merged with the hand contracts (the lab's `oracle/wasm/pkgdata.sh` at its commit 3868ff1: `dbexport`, then
  `package-data.py`, which keeps public names and the private commands whose effects are known; the names each
  environment defines are then sorted). No macro meaning,
  documentation or code of any package is in it.
- **`src/testdata/outline-snap.jsonl`** (tests only, not built into the module): an engine snapshot of a test document,
  with the meanings of LaTeX kernel and package macros (LPPL 1.3c, The LaTeX Project and the packages' authors).

Nothing here comes from texlab (GPL-3.0), LaTeX Workshop's package data or TeXstudio's cwl files (GPL-2.0-or-later).
Hover documentation from the LaTeX2e reference manual and from package documentation is not shipped: it would be a
separate asset with its own notices.

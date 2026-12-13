# The LaTeX language server

Completion, hover, go to definition, document links, references, highlights, folding and outline for LaTeX projects,
in Rust, built to one WebAssembly module (`lsp.wasm`). The content frame runs it in a worker
(`apps/content/src/lib/lsp/latex-lsp-worker.ts`, driven by `latex-lsp.ts` beside it); the editor talks to it through
the frame as it talks to tinymist.

- `src/`: the server. It does no I/O: the host gives it the project's files and the package data (`lsp_host`) and the
  editor's JSON-RPC (`lsp_message`), and takes what it answers from `lsp_out_ptr`/`lsp_out_len`. The module imports
  nothing. `src/driver.rs` has the contract of every export, and what a trap means for the host.
- `data/package-data.json`: what the server knows of 186 packages and classes, one per line: their commands and
  environments with argument signatures and effects, as our pdfTeX (1.40.29) on TeX Live 2026-11-28 has them. Required
  input. The diagnostics are for pdfLaTeX papers only, which this data is of; completion uses it for every paper.
- `contracts/`: the hand-written contracts the tests read.

The server reports problems (undefined commands, missing arguments, unknown keys, missing labels and citations) only
while it has a snapshot of what the engine defined at `\begin{document}` whose key the project's text still gives: what
the engine read of each file on its way there, and the paths it found missing or there (`Core::checking`). For any
other text a snapshot says nothing true, so the server then reports nothing for the root, at once, and says so
(`papers/checking`); completion goes on. It asks the host for the document probes it needs (`papers/probe`, `probes.rs`)
and reports with their answers once they come. In Papers the snapshots and probes come from our pdfTeX in a worker
beside the server's (`apps/content/src/lib/lsp/latex-probe-worker.ts`), for pdfLaTeX papers that pdfTeX builds; other
papers get no report.

Copied, without its history, from the language server's lab at commit 16a3ed07aff57cdea47c05cb5e528bc9ad7a333c, with
the lab's own tools, measurements and test corpora left out; the lab's changes up to 3868ff1 were ported since, and the
package data made by the lab at that commit. `node apps/content/scripts/latex-lsp-mainline.ts <lab checkout>` checks
that `src/` and `contracts/` are the lab's at the commit ported but for the differences it lists. Licences and the
data's provenance: `THIRD-PARTY.md`.

    cargo test --release --lib                                        # the tests
    node apps/content/scripts/latex-lsp.ts build apps/content/.engine/latex-lsp   # lsp.wasm, sizes, budget
    node apps/content/scripts/latex-lsp.ts smoke apps/content/.engine/latex-lsp   # the module on hostile edits

CI runs all three (`.github/workflows/ci.yml`, job `latex-lsp`); the deploy uploads the build to the bucket under the
name of its sources (`latex-lsp.ts id`) before the content origin that asks for it, and builds, smoke-tests and uploads
only a build that is not there yet (`deploy.yml`).

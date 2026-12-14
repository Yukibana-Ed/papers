# The LaTeX language server

Completion, hover, go to definition, document links, references, highlights, folding and outline for LaTeX projects,
in Rust, built to one WebAssembly module (`lsp.wasm`). The content frame runs it in a worker
(`apps/content/src/lib/lsp/latex-lsp-worker.ts`, driven by `latex-lsp.ts` beside it); the editor talks to it through
the frame as it talks to tinymist.

- `src/`: the server. It does no I/O: the host gives it the project's files and the package data (`lsp_host`) and the
  editor's JSON-RPC (`lsp_message`), and takes what it answers from `lsp_out_ptr`/`lsp_out_len`. The module imports
  nothing. `src/driver.rs` has the contract of every export, and what a trap means for the host.
- `data/package-data.json`: what the server knows of 186 packages and classes, one per line: their commands and
  environments with argument signatures and effects. Required input.
- `contracts/`: the hand-written contracts the tests read.

The build's log reports the document's problems. The server reports one kind itself, only where the report holds by
construction: a citation key that is in no database, when every database named is a `.bib` file of the project that
parses, nothing else may define a key, and a package's citation command runs the key as written, exactly once
(`cite::missing`, `Server::publish`). It answers `textDocument/codeAction` for the build's problems the editor sends
with the request: an unknown command, environment or citation key gets the nearest name that exists there
(`src/lsp/fixes.rs`).

Completion inserts a command with its arguments as tab stops and an environment whole, with its `\end`, after
`\begin{` or after a backslash (`\itemize`). The arguments the package data leaves open (`\section`) and the bodies of
the environments papers use (`figure`, `tabular`) are in `src/lsp/snippets.rs`.

Copied, without its history, from the language server's lab at commit 16a3ed07aff57cdea47c05cb5e528bc9ad7a333c, with
the lab's own tools, measurements and test corpora left out. Licences and the data's provenance: `THIRD-PARTY.md`.

    cargo test --release --lib                                        # the tests
    node apps/content/scripts/latex-lsp.ts build apps/content/.engine/latex-lsp   # lsp.wasm, sizes, budget
    node apps/content/scripts/latex-lsp.ts smoke apps/content/.engine/latex-lsp   # the module on hostile edits

CI runs all three (`.github/workflows/ci.yml`, job `latex-lsp`); the deploy uploads the build to the bucket under the
name of its sources (`latex-lsp.ts id`) before the content origin that asks for it, and builds, smoke-tests and uploads
only a build that is not there yet (`deploy.yml`).

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** The crate of the LaTeX language server. */
export const LATEX_LSP_DIR = join(import.meta.dirname, '..', '..', '..', 'packages', 'latex-lsp');

/** What a build of the server is made from: the manifest, lockfile, toolchain, linker settings, sources and data. */
const INPUTS = ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', '.cargo', 'src', 'data'];

/** Every file under `path`, sorted. */
function files(path: string): string[] {
    if (!statSync(path).isDirectory()) return [path];
    return readdirSync(path)
        .toSorted()
        .flatMap(name => files(join(path, name)));
}

/** The name of the server's build made from the crate as it is now: the first 16 hex digits of a SHA-256 over every
 *  input's path and bytes. Equal inputs give equal names on every machine, so the deploy uploads the build under the
 *  name that the content origin built from the same commit asks for. Precondition: the crate is checked out. */
export function latexLspBuild(): string {
    const hash = createHash('sha256');
    for (const input of INPUTS)
        for (const file of files(join(LATEX_LSP_DIR, input))) {
            const bytes = readFileSync(file);
            hash.update(`${relative(LATEX_LSP_DIR, file).replaceAll('\\', '/')}\0${bytes.length}\0`);
            hash.update(bytes);
        }
    return hash.digest('hex').slice(0, 16);
}

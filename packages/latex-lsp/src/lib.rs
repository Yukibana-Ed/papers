pub mod analyze;
pub mod contract;
pub mod engine;
pub mod lex;
pub mod sig;
pub mod keys;
pub mod core;
pub mod host;
pub mod driver;
pub mod lsp;
pub mod paths;
pub mod labels;
pub mod names;
/// Named so because `aux` is a name Windows reserves for a device: a file `aux.rs` cannot be checked out there.
pub mod aux_file;
pub mod bib;
pub mod cite;
pub mod outline;
pub mod fold;
pub mod structure;
pub mod probes;

/// Bytes the program holds on the heap, counted in the lab's WebAssembly, where the browser's
/// memory is what is measured; natively nothing is counted, since one counter shared by every
/// thread slows down threads that allocate at once (the evaluation tools analyse documents on all
/// cores), and the product counts nothing.
pub mod heap {

    /// The bytes held on the heap right now: `Some` in the lab's WebAssembly (every allocation
    /// goes through the counter), `None` otherwise.
    pub fn in_use() -> Option<usize> {
        None
    }
}

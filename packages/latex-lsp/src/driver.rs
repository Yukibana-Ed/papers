//! What the drivers share, and the WebAssembly driver itself.
//!
//! A driver moves messages and gives the server idle time. Both drivers (WebAssembly here, the
//! lab's stdio binary in `bin/latex-lsp.rs`) pass the server every message that arrived since the
//! last call as one batch (`Driver::step`), so the one scheduling rule lives here: a request
//! cancelled (`$/cancelRequest`) or overtaken by an edit of its document within the batch is
//! answered without being run. WebAssembly runs on one thread and cannot stop a request half way,
//! so not starting stale ones is the only cancellation there is. The driver knows LSP's method
//! names and error codes for that rule; everything else about LSP is `lsp.rs`'s.
//!
//! The WebAssembly module has no imports and these exports, all called on one thread, never nested:
//! - `lsp_alloc(len) -> ptr`: room for a message, which the call it is passed to frees;
//! - `lsp_host(ptr, len)`: a `HostMessage` as JSON: `Start` first and once, then `Files`,
//!   `Snapshot`, `Probed` whenever the page has them;
//! - `lsp_message(ptr, len)`: one JSON-RPC message or an array of them (a batch), after `Start`;
//! - `lsp_idle(budget) -> more`: idle time, about `budget` work units; 1 when more is wanted;
//! - `lsp_out_ptr()`, `lsp_out_len()`: what the last call answered, a JSON array of JSON-RPC
//!   messages to deliver, valid until the next call.
//!
//! Text in messages is what `JSON.stringify` writes: a lone UTF-16 surrogate (`\ud83d`), which no
//! Rust string can hold, is read as U+FFFD (`well_formed`), what `TextEncoder` saves for it, and one
//! UTF-16 unit as it was, so positions stay the editor's. `exit` is not answered: the page ends the
//! instance itself.
//!
//! A trap (a panic, or memory past the 1 GiB the module may grow to: `.cargo/config.toml`) ends the
//! instance: the page drops it and never calls it again, since its state is whatever the trap left.
//! Right after a trap, `lsp_out_*` hold a panic's message as a `window/logMessage` error, or
//! nothing (`lsp_out_len() == 0`) for any other trap; never an earlier answer. A trap that the text
//! causes comes back when the same text is replayed: a page that starts a new instance replays a
//! document version at most once, and otherwise says the analysis stopped.

use crate::contract::{Contract, Purity};
use crate::core::{OpenError, PackageData, PlaceConfig, Snapshot, SnapshotKey};
use crate::host::{FileChange, Host, MemHost, RelPath};
use crate::lsp::{Docs, Server, READS};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// The page's start message: the project and the engine data, read straight into these types (a
/// `serde_json::Value` of a 13 MB project costs about 130 MB of WebAssembly memory at its peak,
/// which memory never gives back).
#[derive(serde::Deserialize)]
pub struct Start {
    /// The text files (sources, databases), with their stored text.
    #[serde(default)]
    pub files: Vec<(RelPath, String)>,
    /// The project's other paths (images, data).
    #[serde(default)]
    pub paths: Vec<RelPath>,
    /// The file the engine compiles; by default `core::find_main`'s.
    #[serde(default)]
    pub main: Option<RelPath>,
    /// The package data (`PackageData`): the contracts of the packages the project may load.
    pub contracts: Vec<Contract>,
    /// The engine's dump at `\begin{document}` (`Snapshot::new`); empty for a project never compiled.
    #[serde(default)]
    pub snapshot: String,
    /// The document probes' answers (`Snapshot::new`).
    #[serde(default, rename = "docPurity")]
    pub doc_purity: HashMap<String, Purity>,
    /// Documentation, symbols and mined values for hover and completion (`Docs`).
    #[serde(default)]
    pub docs: Docs,
}

/// What the page tells the server outside LSP (`lsp_host`).
#[derive(serde::Deserialize)]
#[serde(tag = "kind")]
pub enum HostMessage {
    /// The project and its engine data: starts the server. Once: a second `Start` is answered
    /// with a `window/logMessage` error and changes nothing.
    Start(Box<Start>),
    /// Files of the project were added, changed or deleted (`FileChange`).
    Files { changes: Vec<FileChange> },
    /// The engine made a new snapshot (`Core::set_snapshot`) of the text its key describes (`SnapshotKey`); an empty
    /// one is none (the analysis then reports nothing). The server asks for its document probes (`Server::set_snapshot`).
    Snapshot { snapshot: String, key: SnapshotKey },
    /// The document probes that `papers/probe` asked for, answered in the snapshot of key `key` (`Server::probed`).
    Probed { key: String, answers: Vec<crate::probes::Answer> },
}

impl Server<MemHost> {
    /// A server on the project `s` holds, opened (`Server::open`) before `initialize`.
    pub fn start(s: Start) -> Result<Server<MemHost>, OpenError> {
        let Start { files, paths, main, contracts, snapshot, doc_purity, docs, .. } = s;
        let place = PlaceConfig::predictive();
        let mut server = Server::new(MemHost::new(files, paths), docs);
        server.open(PackageData::new(contracts), Snapshot::new(&snapshot, doc_purity), main.as_ref().map(RelPath::as_str), place)?;
        Ok(server)
    }
}

/// A server and the one scheduling rule (`step`) and idle time (`idle`) of every driver.
pub struct Driver<H: Host> {
    /// The server, for what a driver does outside LSP (host changes, the lab's tools).
    pub server: Server<H>,
}

impl<H: Host> Driver<H> {
    /// A driver of `server`, which a driver has opened (`Server::open`) or tried to.
    pub fn new(server: Server<H>) -> Self {
        Driver { server }
    }

    /// Handles a batch of client messages, in arrival order (`Err` for bytes that are not JSON),
    /// and returns the messages to send, in order. A request is answered RequestCancelled
    /// (-32800) when the batch also cancels it, and ContentModified (-32801) when a later message
    /// of the batch changes its document; neither is run. Every other message is handled.
    pub fn step(&mut self, batch: Vec<Result<Value, String>>) -> Vec<Value> {
        let cancelled: HashSet<String> = batch.iter().flatten().filter(|m| m["method"] == "$/cancelRequest").map(|m| m["params"]["id"].to_string()).collect();
        let mut out = vec![];
        for (i, m) in batch.iter().enumerate() {
            let m = match m {
                Ok(m) => m,
                Err(e) => {
                    out.push(Server::<H>::parse_error(e));
                    continue;
                }
            };
            let id = m.get("id").filter(|_| m["method"].is_string());
            let stale = || {
                let uri = &m["params"]["textDocument"]["uri"];
                uri.is_string() && READS.contains(&m["method"].as_str().unwrap_or("")) && batch[i + 1..].iter().flatten().any(|n| n["method"] == "textDocument/didChange" && n["params"]["textDocument"]["uri"] == *uri)
            };
            match id {
                Some(id) if cancelled.contains(&id.to_string()) => out.push(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32800, "message": "cancelled"}})),
                Some(id) if stale() => out.push(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32801, "message": "the document changed"}})),
                _ => out.extend(self.server.handle(m)),
            }
        }
        out
    }

    /// The client is quiet: the server works about `budget` work units (the host measures how
    /// long that takes and adapts it). Returns the messages to send (diagnostics once an
    /// analysis is through) and whether more idle time is wanted.
    pub fn idle(&mut self, budget: usize) -> (Vec<Value>, bool) {
        let out = self.server.idle(budget);
        (out, self.server.pending())
    }
}

impl Driver<MemHost> {
    /// Handles what the page says outside LSP; returns the messages to send. `Start` makes the
    /// driver in `this` when there is none (and the project opens); any other message before it,
    /// and `Start` after it, is answered with a `window/logMessage` error and changes nothing.
    pub fn host(this: &mut Option<Self>, m: HostMessage) -> Vec<Value> {
        let log = |m: String| vec![json!({"jsonrpc": "2.0", "method": "window/logMessage", "params": {"type": 1, "message": m}})];
        match (m, this.as_mut()) {
            (HostMessage::Start(_), Some(_)) => log("the project has started already".into()),
            (HostMessage::Start(s), None) => match Server::start(*s) {
                Ok(server) => {
                    *this = Some(Driver::new(server));
                    vec![]
                }
                Err(e) => log(format!("could not open the project: {e}")),
            },
            (_, None) => log("the project has not started".into()),
            (HostMessage::Files { changes }, Some(d)) => {
                let changed = d.server.host_mut().apply(changes);
                d.server.files_changed(&changed)
            }
            (HostMessage::Snapshot { snapshot, key }, Some(d)) => d.server.set_snapshot(Snapshot::new(&snapshot, HashMap::new()).keyed(key)),
            (HostMessage::Probed { key, answers }, Some(d)) => d.server.probed(&key, &answers),
        }
    }
}

/// The JSON text `json` with each `\u` escape of a lone UTF-16 surrogate (which `JSON.stringify`
/// writes for a string holding one, and serde refuses) made `\ufffd`: the replacement character
/// `TextEncoder` writes for it, also one UTF-16 unit. Everything else is unchanged.
pub fn well_formed(mut json: Vec<u8>) -> Vec<u8> {
    let unit = |b: &[u8]| (b.len() >= 6 && b[0] == b'\\' && b[1] == b'u').then(|| std::str::from_utf8(&b[2..6]).ok().and_then(|h| u16::from_str_radix(h, 16).ok())).flatten();
    let mut i = 0;
    // A backslash in JSON starts an escape: of one character, or `\u` and four hex digits.
    while let Some(k) = json[i..].iter().position(|&b| b == b'\\') {
        i += k;
        match unit(&json[i..]) {
            Some(0xD800..=0xDBFF) if matches!(unit(&json[i + 6..]), Some(0xDC00..=0xDFFF)) => i += 12,
            Some(0xD800..=0xDFFF) => {
                json[i + 2..i + 6].copy_from_slice(b"fffd");
                i += 6;
            }
            Some(_) => i += 6,
            None => i += 2,
        }
        i = i.min(json.len());
    }
    json
}

/// The client messages in `bytes` (`well_formed`): one JSON-RPC message, or an array of them, as one
/// batch for `Driver::step`; `Err` when they are not JSON.
pub fn batch_of(bytes: Vec<u8>) -> Vec<Result<Value, String>> {
    match serde_json::from_slice::<Value>(&well_formed(bytes)) {
        Err(e) => vec![Err(e.to_string())],
        Ok(Value::Array(a)) => a.into_iter().map(Ok).collect(),
        Ok(m) => vec![Ok(m)],
    }
}

// ----- WebAssembly driver: messages in through linear memory, one call at a time -----

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::{batch_of, well_formed, Driver, HostMessage};
    use crate::host::MemHost;
    use crate::lsp::Server;
    use serde_json::Value;

    static mut DRIVER: Option<Driver<MemHost>> = None;
    static mut OUT: Vec<u8> = Vec::new();

    /// Before a call's work: `OUT` empty until it answers, and a panic hook that puts the panic's
    /// message there (the module has no imports to log with), for the page to read after the trap.
    #[allow(static_mut_refs)]
    fn begin() {
        static HOOK: std::sync::Once = std::sync::Once::new();
        HOOK.call_once(|| std::panic::set_hook(Box::new(|info| answer(vec![serde_json::json!({"jsonrpc": "2.0", "method": "window/logMessage", "params": {"type": 1, "message": format!("the LaTeX server stopped: {info}")}})]))));
        // Safety: as in `driver`.
        unsafe { OUT.clear() }
    }

    #[allow(static_mut_refs)]
    fn driver() -> &'static mut Option<Driver<MemHost>> {
        // Safety: WebAssembly runs this module on one thread and the exports below do not nest.
        unsafe { &mut DRIVER }
    }

    #[allow(static_mut_refs)]
    fn answer(v: Vec<Value>) {
        // Safety: as in `driver`.
        unsafe { OUT = serde_json::to_vec(&v).unwrap_or_else(|_| b"[]".to_vec()) }
    }

    /// The bytes at `ptr` (from `lsp_alloc(len)`), taken back.
    ///
    /// # Safety
    /// `ptr` and `len` must come from one `lsp_alloc(len)` not passed to another call.
    unsafe fn take(ptr: *mut u8, len: usize) -> Vec<u8> {
        unsafe { Vec::from_raw_parts(ptr, len, len.max(1)) }
    }

    /// Reserves `len` bytes for a message and returns their address.
    #[unsafe(no_mangle)]
    pub extern "C" fn lsp_alloc(len: usize) -> *mut u8 {
        let mut v = Vec::<u8>::with_capacity(len.max(1));
        let p = v.as_mut_ptr();
        std::mem::forget(v);
        p
    }

    /// Handles the `HostMessage` at `ptr` (from `lsp_alloc(len)`, freed here).
    ///
    /// # Safety
    /// As `take`; calls must not overlap.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn lsp_host(ptr: *mut u8, len: usize) {
        begin();
        let bytes = well_formed(unsafe { take(ptr, len) });
        let m = serde_json::from_slice::<HostMessage>(&bytes);
        drop(bytes);
        answer(match m {
            Ok(m) => Driver::host(driver(), m),
            Err(e) => vec![serde_json::json!({"jsonrpc": "2.0", "method": "window/logMessage", "params": {"type": 1, "message": format!("not a host message: {e}")}})],
        });
    }

    /// Handles the JSON-RPC message, or array of messages (one batch, `Driver::step`), at `ptr`
    /// (from `lsp_alloc(len)`, freed here). Precondition: `Start` came first. Before it, nothing is
    /// handled and every request, `initialize` too, is answered ServerNotInitialized (-32002),
    /// which a client takes as fatal.
    ///
    /// # Safety
    /// As `take`; calls must not overlap.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn lsp_message(ptr: *mut u8, len: usize) {
        begin();
        let batch = batch_of(unsafe { take(ptr, len) });
        answer(match driver().as_mut() {
            Some(d) => d.step(batch),
            None => batch.into_iter().filter_map(|m| match m {
                Err(e) => Some(Server::<MemHost>::parse_error(&e)),
                Ok(m) => m.get("id").filter(|_| m["method"].is_string()).map(|id| serde_json::json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32002, "message": "the project has not started"}})),
            }).collect(),
        });
    }

    /// Idle time, about `budget` work units: the page calls this while it has no message to pass,
    /// and adapts `budget` to how long the calls take. Returns 1 when more idle time is wanted.
    #[unsafe(no_mangle)]
    pub extern "C" fn lsp_idle(budget: u32) -> u32 {
        begin();
        let (out, more) = driver().as_mut().map(|d| d.idle(budget as usize)).unwrap_or_default();
        answer(out);
        more as u32
    }

    /// Where the answer of the last call is: a JSON array of JSON-RPC messages, `lsp_out_len()`
    /// bytes, valid until the next call.
    #[unsafe(no_mangle)]
    pub extern "C" fn lsp_out_ptr() -> *const u8 {
        #[allow(static_mut_refs)]
        unsafe {
            OUT.as_ptr()
        }
    }

    /// The length of the last call's answer (`lsp_out_ptr`), at least 2 (`[]`) when it returned.
    #[unsafe(no_mangle)]
    pub extern "C" fn lsp_out_len() -> usize {
        #[allow(static_mut_refs)]
        unsafe {
            OUT.len()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kernel() -> Value {
        let c = crate::contract::parse_toml(include_str!("../contracts/latex.toml")).unwrap();
        serde_json::to_value(vec![c]).unwrap()
    }

    fn driver() -> Driver<MemHost> {
        let start = json!({"kind": "Start", "files": [["main.tex", "\\documentclass{article}\n\\begin{document}\nx\n\\end{document}\n"]], "contracts": kernel()});
        let mut d = None;
        assert!(Driver::host(&mut d, serde_json::from_value(start).unwrap()).is_empty());
        let mut d = d.unwrap();
        d.step(vec![Ok(json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"rootUri": "file:///w/", "capabilities": {}}}))]);
        d
    }

    /// The snapshot a build of `files` would give, from the kernel's contract (`engine::stand_in_snapshot`).
    fn stand_in(files: &[(&str, &str)]) -> Snapshot {
        let files: Vec<(String, String)> = files.iter().map(|(p, t)| (p.to_string(), t.to_string())).collect();
        let contracts: Vec<Contract> = serde_json::from_value(kernel()).unwrap();
        Snapshot::new(&crate::engine::stand_in_snapshot(&contracts, &files), HashMap::new())
    }

    fn hover(id: u64) -> Result<Value, String> {
        Ok(json!({"jsonrpc": "2.0", "id": id, "method": "textDocument/hover", "params": {"textDocument": {"uri": "file:///w/main.tex"}, "position": {"line": 0, "character": 2}}}))
    }

    #[test]
    fn cancelled_and_stale_requests_are_answered_without_running() {
        let mut d = driver();
        let change = Ok(json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 2}, "contentChanges": [{"text": "%\n"}]}}));
        let cancel = Ok(json!({"jsonrpc": "2.0", "method": "$/cancelRequest", "params": {"id": 1}}));
        let out = d.step(vec![hover(1), cancel, hover(2), change, hover(3), Err("x".into())]);
        let code = |id: u64| out.iter().find(|m| m["id"] == id).map(|m| m["error"]["code"].clone());
        assert_eq!(code(1), Some(json!(-32800)));
        assert_eq!(code(2), Some(json!(-32801)));
        assert_eq!(code(3), Some(Value::Null));
        assert!(out.iter().any(|m| m["error"]["code"] == -32700));
    }

    /// A lone surrogate, as `JSON.stringify` writes it, is U+FFFD (review 2026-12-11, product 5:
    /// the edit was dropped, and the server reported `\nope` the user had deleted). Positions after
    /// it stay the editor's: it is one UTF-16 unit, as U+FFFD is.
    #[test]
    fn a_lone_surrogate_is_read_as_the_replacement_character() {
        let mut d = driver();
        let uri = "file:///w/main.tex";
        let open = json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {"uri": uri, "languageId": "latex", "version": 1,
            "text": "\\documentclass{article}\n\\begin{document}\nHallo \\nope\n\\end{document}\n"}}});
        d.step(vec![Ok(open)]);
        let change = |v: i64, line: u64, a: u64, z: u64, text: &str| {
            let m = json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": uri, "version": v},
                "contentChanges": [{"range": {"start": {"line": line, "character": a}, "end": {"line": line, "character": z}}, "text": text}]}});
            serde_json::to_vec(&m).unwrap()
        };
        // What JSON.stringify writes for "\ud83d" (one high surrogate) and for an emoji pair.
        let lone = String::from_utf8(change(2, 2, 0, 0, "@")).unwrap().replace('@', "\\ud83d\\u00e9\\ude00");
        let pair = String::from_utf8(change(3, 2, 0, 0, "@")).unwrap().replace('@', "\\ud83d\\ude00");
        let mut out = d.step(batch_of(lone.into_bytes()));
        out.extend(d.step(batch_of(pair.into_bytes())));
        // `\nope` is at UTF-16 column 3 + 2 + 6 = 11 now; delete it.
        out.extend(d.step(batch_of(change(4, 2, 11, 16, ""))));
        while d.idle(30000).1 {}
        assert!(out.iter().all(|m| m.get("error").is_none()), "{out:?}");
        assert_eq!(d.server.core().unwrap().file_text("main.tex"), Some("\\documentclass{article}\n\\begin{document}\n😀\u{fffd}é\u{fffd}Hallo \n\\end{document}\n"));
        assert_eq!(well_formed(br#"["\\ud83d", "\ud83d\ude00", "\udc00x", "\u12"]"#.to_vec()), br#"["\\ud83d", "\ud83d\ude00", "\ufffdx", "\u12"]"#.to_vec());
    }

    /// Diagnostics carry the version of the editor's text they are of (review 2026-12-11, product 6).
    #[test]
    fn diagnostics_carry_the_version() {
        let mut d = driver();
        d.server.set_snapshot(stand_in(&[("main.tex", "\\documentclass{article}\n")]));
        let open = json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {"uri": "file:///w/main.tex", "languageId": "latex", "version": 7, "text": "\\nope\n"}}});
        let mut out = d.step(vec![Ok(open)]);
        while d.idle(30000).1 {}
        let change = json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 9}, "contentChanges": [{"text": "\\nix\n"}]}});
        out.extend(d.step(vec![Ok(change)]));
        loop {
            let (o, more) = d.idle(30000);
            out.extend(o);
            if !more {
                break;
            }
        }
        let versions: Vec<&Value> = out.iter().filter(|m| m["method"] == "textDocument/publishDiagnostics").map(|m| &m["params"]["version"]).collect();
        assert_eq!(versions, [&json!(7), &json!(9)], "{out:#?}");
    }

    /// Without an engine snapshot nothing is reported (the product's start: no build has measured the
    /// document): no undefined names, missing arguments, unknown keys, labels, citations or database
    /// errors. A snapshot brings them.
    #[test]
    fn nothing_is_reported_without_a_snapshot() {
        let main = "\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\nope \\frac{1}\n\\includegraphics[widht=1cm]{fig}\n\\ref{nolabel} \\cite{nokey}\n\\bibliography{refs}\n\\end{document}\n";
        let bib = "@article{k, title={T}\n@misc{k, title={U}}\n";
        let files = [("main.tex", main), ("refs.bib", bib)];
        let start = json!({"kind": "Start", "files": files, "contracts": kernel()});
        let mut d = None;
        assert!(Driver::host(&mut d, serde_json::from_value(start).unwrap()).is_empty());
        let d = d.as_mut().unwrap();
        let mut out = d.step(vec![Ok(json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"rootUri": "file:///w/", "capabilities": {"experimental": {"papers": true}}}}))]);
        out.extend(d.step(vec![Ok(json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}))]));
        for (f, t) in files {
            out.extend(d.step(vec![Ok(json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {"uri": format!("file:///w/{f}"), "languageId": "latex", "version": 1, "text": t}}}))]));
        }
        let edit = json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 2}, "contentChanges": [{"range": {"start": {"line": 3, "character": 0}, "end": {"line": 3, "character": 0}}, "text": "\\nix "}]}});
        out.extend(d.step(vec![Ok(edit)]));
        loop {
            let (o, more) = d.idle(30000);
            out.extend(o);
            if !more {
                break;
            }
        }
        let published: Vec<&Value> = out.iter().filter(|m| m["method"] == "textDocument/publishDiagnostics").collect();
        assert!(!published.is_empty());
        assert!(published.iter().all(|m| m["params"]["diagnostics"] == json!([])), "{published:#?}");
        assert!(out.iter().filter(|m| m["method"] == "papers/checkedLines").all(|m| m["params"]["lines"] == json!([])), "{out:#?}");
        let out = d.server.set_snapshot(stand_in(&files));
        let reported: Vec<&str> = out.iter().filter(|m| m["method"] == "textDocument/publishDiagnostics").flat_map(|m| m["params"]["diagnostics"].as_array().unwrap()).map(|x| x["message"].as_str().unwrap()).collect();
        assert!(reported.iter().any(|m| m.contains("\\nope")), "{reported:?}");
    }

    /// A started, initialized driver on `files` (main.tex first) and the other paths `others`, every file open in the
    /// editor at version 1, its analysis through.
    fn opened(files: &[(&str, &str)], others: &[&str]) -> Option<Driver<MemHost>> {
        let start = json!({"kind": "Start", "files": files, "paths": others, "contracts": kernel()});
        let mut d = None;
        Driver::host(&mut d, serde_json::from_value(start).unwrap());
        let x = d.as_mut().unwrap();
        x.step(vec![Ok(json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"rootUri": "file:///w/", "capabilities": {}}}))]);
        x.step(vec![Ok(json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}))]);
        for (f, t) in files {
            x.step(vec![Ok(json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {"uri": format!("file:///w/{f}"), "languageId": "latex", "version": 1, "text": t}}}))]);
        }
        settle(x);
        d
    }

    /// Idle time until the server wants none; what it sent meanwhile.
    fn settle(d: &mut Driver<MemHost>) -> Vec<Value> {
        let mut out = vec![];
        loop {
            let (o, more) = d.idle(30000);
            out.extend(o);
            if !more {
                return out;
            }
        }
    }

    /// The keyed snapshot of `files` (stand-in names), as the engine would have read them up to the end of the line
    /// of `\begin{document}`, and the other files whole; with `absent` and `present` as given.
    fn keyed(files: &[(&str, &str)], absent: &[&str], present: &[&str]) -> HostMessage {
        let texts: Vec<(String, String)> = files.iter().map(|(p, t)| (p.to_string(), t.to_string())).collect();
        let contracts: Vec<Contract> = serde_json::from_value(kernel()).unwrap();
        let dump = crate::engine::stand_in_snapshot(&contracts, &texts);
        let read: Vec<Value> = files
            .iter()
            .map(|(p, t)| match t.find("\\begin{document}") {
                Some(at) => json!([p, &t[..at + t[at..].find('\n').map_or(t.len() - at, |n| n + 1)], false]),
                None => json!([p, t, true]),
            })
            .collect();
        serde_json::from_value(json!({"kind": "Snapshot", "snapshot": dump, "key": {"id": "k1", "main": "main.tex", "files": read, "absent": absent, "present": present}})).unwrap()
    }

    /// `didChange` of `file` to `version`: `text` put in place of the lines `from` to `to` (end excluded).
    fn change(file: &str, version: i64, from: u64, to: u64, text: &str) -> Result<Value, String> {
        let range = json!({"start": {"line": from, "character": 0}, "end": {"line": to, "character": 0}});
        Ok(json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": format!("file:///w/{file}"), "version": version}, "contentChanges": [{"range": range, "text": text}]}}))
    }

    /// The messages of `out` of one method.
    fn of<'a>(out: &'a [Value], method: &str) -> Vec<&'a Value> {
        out.iter().filter(|m| m["method"] == method).collect()
    }

    /// Every diagnostic's message published in `out`.
    fn messages(out: &[Value]) -> Vec<String> {
        of(out, "textDocument/publishDiagnostics").iter().flat_map(|m| m["params"]["diagnostics"].as_array().unwrap()).map(|x| x["message"].as_str().unwrap().to_string()).collect()
    }

    const PAPER: &str = "\\documentclass{article}\n\\newcommand\\mine{x}\n\\begin{document}\n\\mine \\nope\n\\end{document}\n";

    /// A keyed snapshot reports while the text says what it read. An edit of the preamble (here a definition of the
    /// name reported) empties every list at once, before the analysis is through, and `papers/checking` says so; an
    /// edit of the body keeps the key; the preamble as it was brings the reports back.
    #[test]
    fn reports_only_while_the_key_holds() {
        let files = [("main.tex", PAPER)];
        let mut d = opened(&files, &[]);
        let mut out = Driver::host(&mut d, keyed(&files, &[], &[]));
        let x = d.as_mut().unwrap();
        out.extend(settle(x));
        assert_eq!(messages(&out), ["\\nope is not defined here"], "{out:#?}");
        assert_eq!(of(&out, "papers/checking")[0]["params"]["on"], true);
        let out = [x.step(vec![change("main.tex", 2, 4, 4, "\\nix\n")]), settle(x)].concat();
        assert!(messages(&out).contains(&"\\nix is not defined here".to_string()), "{out:#?}");
        let mut out = x.step(vec![change("main.tex", 3, 1, 1, "\\newcommand\\nope{y}\n")]);
        assert!(!of(&out, "textDocument/publishDiagnostics").is_empty() && messages(&out).is_empty(), "{out:#?}");
        assert_eq!(of(&out, "papers/checking")[0]["params"]["on"], false);
        out.extend(settle(x));
        assert!(messages(&out).is_empty(), "{out:#?}");
        let out = [x.step(vec![change("main.tex", 4, 1, 2, "")]), settle(x)].concat();
        assert_eq!(of(&out, "papers/checking")[0]["params"]["on"], true, "{out:#?}");
        assert!(messages(&out).contains(&"\\nope is not defined here".to_string()), "{out:#?}");
    }

    /// The key fails for a file it read that the server holds only as a path (its text cannot be compared), for a path
    /// it found absent that is there now, and for one it found there that is gone; and for another main file.
    #[test]
    fn what_the_key_cannot_compare_fails_it() {
        let files = [("main.tex", PAPER)];
        let core = |d: &Option<Driver<MemHost>>| d.as_ref().unwrap().server.core().unwrap().checking();
        let mut d = opened(&files, &["fig.png", "sty/local.cfg"]);
        Driver::host(&mut d, keyed(&files, &["main.aux", "article.cls"], &["fig.png", "sty"]));
        assert!(core(&d));
        Driver::host(&mut d, keyed(&[("main.tex", PAPER), ("sty/local.cfg", "x")], &[], &[]));
        assert!(!core(&d), "a file held as a path");
        Driver::host(&mut d, keyed(&files, &["fig.png"], &[]));
        assert!(!core(&d), "a path found absent that is there");
        Driver::host(&mut d, keyed(&files, &["sty"], &[]));
        assert!(!core(&d), "a folder found absent that is there");
        Driver::host(&mut d, keyed(&files, &[], &["other.png"]));
        assert!(!core(&d), "a path found there that is not");
        let mut m = keyed(&files, &[], &[]);
        if let HostMessage::Snapshot { key, .. } = &mut m {
            key.main = "other.tex".into();
        }
        Driver::host(&mut d, m);
        assert!(!core(&d), "another main file");
    }

    /// With a keyed snapshot whose key holds, the server asks once for the document probes of the commands the body
    /// runs whose effects nobody stated; answers for another key are dropped, and answers for its own make what they
    /// measured known: a command that defines a name lets the body use it.
    #[test]
    fn asks_for_probes_and_takes_their_answers() {
        let paper = "\\documentclass{article}\n\\input{setup}\n\\begin{document}\n\\setup \\made \\nope\n\\end{document}\n";
        let files = [("main.tex", paper)];
        let mut d = opened(&files, &["setup.tex"]);
        // What \\setup does is not in its meaning: the meaning may have been cut.
        let cut = format!("->{}", "\\relax ".repeat(57)).chars().take(400).collect::<String>();
        let mut m = keyed(&files, &[], &[]);
        if let HostMessage::Snapshot { snapshot, .. } = &mut m {
            snapshot.push_str(&format!("\n{}", json!({"n": "setup", "c": "call", "p": false, "m": cut})));
        }
        let mut out = Driver::host(&mut d, m);
        let x = d.as_mut().unwrap();
        out.extend(settle(x));
        let asked = of(&out, "papers/probe");
        assert_eq!(asked.len(), 1, "{out:#?}");
        assert_eq!(asked[0]["params"]["key"], "k1");
        let probes = asked[0]["params"]["probes"].as_array().unwrap();
        assert!(probes.iter().any(|p| p["name"] == "setup" && p["variant"] == "A" && p["call"] == "\\setup"), "{probes:#?}");
        assert!(messages(&out).iter().all(|m| !m.contains("\\nope")), "the world is open after \\setup: {out:#?}");
        let answers = json!({"kind": "Probed", "key": "k1", "answers": [{"name": "setup", "variant": "A", "ok": true, "defined": ["made"]}]});
        let stale = json!({"kind": "Probed", "key": "k0", "answers": [{"name": "setup", "variant": "A", "ok": true, "defined": []}]});
        assert!(Driver::host(&mut d, serde_json::from_value(stale).unwrap()).is_empty());
        let mut out = Driver::host(&mut d, serde_json::from_value(answers).unwrap());
        out.extend(settle(d.as_mut().unwrap()));
        assert_eq!(messages(&out), ["\\nope is not defined here"], "{out:#?}");
        assert!(of(&out, "papers/probe").is_empty());
    }

    /// `initialize` comes once, and after `shutdown` requests are refused (review 2026-12-11,
    /// product 7: a second `initialize` moved the root, and the editor's later edits were lost).
    #[test]
    fn initialize_once_and_nothing_after_shutdown() {
        let mut d = driver();
        let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"rootUri": "file:///other/", "capabilities": {}}});
        assert_eq!(d.step(vec![Ok(init)])[0]["error"]["code"], -32600);
        let change = json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 2}, "contentChanges": [{"text": "%x\n"}]}});
        d.step(vec![Ok(change)]);
        assert_eq!(d.server.core().unwrap().file_text("main.tex"), Some("%x\n"));
        d.step(vec![Ok(json!({"jsonrpc": "2.0", "id": 2, "method": "shutdown"}))]);
        assert_eq!(d.step(vec![hover(3)])[0]["error"]["code"], -32600);
    }

    /// A second `Start` changes nothing: the server stays initialized and keeps the editor's text.
    #[test]
    fn a_second_start_is_logged_and_ignored() {
        let mut d = Some(driver());
        let change = Ok(json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 2}, "contentChanges": [{"text": "%x\n"}]}}));
        d.as_mut().unwrap().step(vec![change]);
        let start = json!({"kind": "Start", "files": [["main.tex", "\\documentclass{article}\n"]], "contracts": kernel()});
        let out = Driver::host(&mut d, serde_json::from_value(start).unwrap());
        assert_eq!(out[0]["method"], "window/logMessage");
        let d = d.as_mut().unwrap();
        assert_eq!(d.server.core().unwrap().file_text("main.tex"), Some("%x\n"));
        let out = d.step(vec![hover(1)]);
        assert!(out[0].get("error").is_none(), "{out:?}");
    }

    /// Only documents under the root, named one way, are the project's: others are ignored. With
    /// `rootUri` null, the root is the first workspace folder.
    #[test]
    fn documents_outside_the_root_are_ignored() {
        let start = json!({"kind": "Start", "files": [["main.tex", "\\documentclass{article}\n\\begin{document}\nx\n\\end{document}\n"]], "contracts": kernel()});
        let mut d = None;
        Driver::host(&mut d, serde_json::from_value(start).unwrap());
        let d = d.as_mut().unwrap();
        d.step(vec![Ok(json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"rootUri": null, "workspaceFolders": [{"uri": "file:///w", "name": "w"}], "capabilities": {}}}))]);
        let open = |uri: &str| Ok(json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {"uri": uri, "languageId": "latex", "version": 1, "text": "\\nope\n"}}}));
        let uris = ["file:///other/x.tex", "file:///W/main.tex", "file:///w/./main.tex", "file:///w//main.tex", "file:///w/../x.tex", "inmemory://model/1"];
        let mut out = d.step(uris.iter().map(|u| open(u)).collect());
        out.extend(d.step(vec![open("file:///w/main.tex")]));
        while d.idle(30000).1 {}
        let published: Vec<&str> = out.iter().filter(|m| m["method"] == "textDocument/publishDiagnostics").map(|m| m["params"]["uri"].as_str().unwrap()).collect();
        assert_eq!(published, ["file:///w/main.tex"], "{out:#?}");
        let names: Vec<&str> = d.server.core().unwrap().file_names();
        assert_eq!(names, ["main.tex"]);
    }

    #[test]
    fn host_messages_before_start_and_bad_starts_are_logged() {
        let mut d = None;
        let out = Driver::host(&mut d, HostMessage::Files { changes: vec![] });
        assert_eq!(out[0]["method"], "window/logMessage");
        let out = Driver::host(&mut d, serde_json::from_value(json!({"kind": "Start", "files": [["a.tex", "x"]], "contracts": []})).unwrap());
        assert!(out[0]["params"]["message"].as_str().unwrap().contains("\\documentclass"));
        assert!(d.is_none());
    }

    /// The page starts the server the way Papers' `client.ts` drives it: the frame's files in
    /// `Start`, then `initialize` with the client's capabilities, `initialized`, and a `didOpen`
    /// for every source (Monaco model) with the same text. The server answers, and publishes
    /// the diagnostics of every file once, before any edit.
    #[test]
    fn starts_like_papers_client() {
        let main = "\\documentclass{article}\n\\begin{document}\n\\input{sections/a}\n\\nope\n\\end{document}\n";
        let a = "\\footnote{A}\n";
        let files = [("main.tex".to_string(), main.to_string()), ("sections/a.tex".into(), a.into()), ("refs.bib".into(), "@misc{k, title={T}}\n".into())];
        let snapshot = crate::engine::stand_in_snapshot(&serde_json::from_value::<Vec<Contract>>(kernel()).unwrap(), &files);
        let start = json!({"kind": "Start", "files": files, "paths": ["fig.png"], "contracts": kernel(), "snapshot": snapshot});
        let mut d = None;
        assert!(Driver::host(&mut d, serde_json::from_value(start).unwrap()).is_empty());
        let d = d.as_mut().unwrap();
        let root = "file:///project";
        let caps = json!({"textDocument": {"synchronization": {"didSave": false, "dynamicRegistration": false}, "completion": {"completionItem": {"snippetSupport": true, "documentationFormat": ["markdown", "plaintext"]}},
            "hover": {"contentFormat": ["markdown", "plaintext"]}, "definition": {"linkSupport": true}, "documentSymbol": {"hierarchicalDocumentSymbolSupport": true}, "publishDiagnostics": {}},
            "workspace": {"configuration": true, "workspaceFolders": true}});
        let mut out = d.step(vec![Ok(json!({"jsonrpc": "2.0", "id": "c1", "method": "initialize", "params": {"processId": null, "rootUri": root, "initializationOptions": {}, "workspaceFolders": [{"uri": root, "name": "project"}], "capabilities": caps}}))]);
        assert!(out[0]["result"]["capabilities"]["hoverProvider"] == true);
        let open = |f: &str, t: &str| Ok(json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {"uri": format!("{root}/{f}"), "languageId": "latex", "version": 1, "text": t}}}));
        out.extend(d.step(vec![Ok(json!({"jsonrpc": "2.0", "method": "initialized", "params": {}})), open("main.tex", main), open("sections/a.tex", a)]));
        while d.idle(30000).1 {}
        let published: Vec<&Value> = out.iter().filter(|m| m["method"] == "textDocument/publishDiagnostics").collect();
        let uris: Vec<&str> = published.iter().map(|m| m["params"]["uri"].as_str().unwrap()).collect();
        assert_eq!(uris, ["file:///project/refs.bib", "file:///project/main.tex", "file:///project/sections/a.tex"], "{out:#?}");
        let msgs: Vec<&str> = published[1]["params"]["diagnostics"].as_array().unwrap().iter().map(|x| x["message"].as_str().unwrap()).collect();
        assert_eq!(msgs, ["\\nope is not defined here"]);
        assert_eq!(published[2]["params"]["diagnostics"], json!([]), "{out:#?}");
        let ask = |d: &mut Driver<MemHost>, id: &str, method: &str, params: Value| d.step(vec![Ok(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))]).into_iter().find(|m| m["id"] == id).unwrap();
        let h = ask(d, "c2", "textDocument/hover", json!({"textDocument": {"uri": "file:///project/sections/a.tex"}, "position": {"line": 0, "character": 3}}));
        let h = h["result"]["contents"]["value"].as_str().unwrap();
        assert!(h.contains("\\footnote") && !h.contains("not defined"), "{h}");
        let l = ask(d, "c3", "textDocument/documentLink", json!({"textDocument": {"uri": "file:///project/main.tex"}}));
        assert_eq!(l["result"][0]["target"], "file:///project/sections/a.tex");
    }
}

//! A Language Server Protocol front for the analysis core: JSON-RPC messages in, JSON-RPC
//! messages out. The only place that turns the core's typed answers into LSP.
//!
//! The transport is not here: `driver.rs` batches messages and gives idle time, for the
//! WebAssembly build (`lsp_message`) and the lab's stdio binary (`bin/latex-lsp.rs`). Positions
//! are LSP's (line, UTF-16 column); the core works in byte offsets, converted here.
//!
//! Files: the host (`host.rs`) holds the project; `textDocument/didOpen` hands a file to the
//! editor until `didClose`, and `workspace/didChangeWatchedFiles` means "read these paths from the
//! host again". A host that does not watch a disk (`MemHost`) is told of changes by its driver.
//!
//! Documentation and symbols come from `docs.json` (`mine/docs.py`): `{docs: {name: {syn, text, src}},
//! sym: {name: {u, d}}}`. A symbol is shown as its Unicode character in the editor's own font: LSP has
//! no way to pick a font or draw a picture that every client honours.

use crate::core::{self, Core, DefOrigin, Described, Effects, KeySource, MarkClass, OpenError, PackageData, PlaceConfig, Severity, Snapshot};
use crate::host::Host;
use crate::paths;
use crate::sig::Arg;

mod cite;
mod oracle;
mod outline;
mod refs;
#[cfg(test)]
mod tests_refs;
#[cfg(test)]
mod tests_cite;
#[cfg(test)]
mod tests_outline;
use serde_json::{json, Map, Value};
use std::collections::HashMap;

/// LSP's `DiagnosticSeverity` values.
const ERROR: u8 = 1;
const WARNING: u8 = 2;
const HINT: u8 = 4;

/// Requests that only read the analysis: they keep what was built from it (the label index), and
/// a later edit of their document in the same batch makes them stale (`Driver::step`).
pub const READS: [&str; 13] = [
    "textDocument/hover",
    "textDocument/completion",
    "completionItem/resolve",
    "textDocument/definition",
    "textDocument/references",
    "textDocument/documentHighlight",
    "textDocument/prepareRename",
    "textDocument/rename",
    "textDocument/documentLink",
    "textDocument/codeAction",
    "textDocument/documentSymbol",
    "textDocument/foldingRange",
    "papers/stats",
];

#[derive(Default, serde::Deserialize)]
#[serde(default)]
pub struct Docs {
    pub docs: Map<String, Value>,
    pub sym: Map<String, Value>,
    /// Mined values: `{env: {figure: [placements]}, keys: {includegraphics: {width: [values]}}}`.
    pub values: Value,
    /// Mined environment bodies, as snippets.
    pub mined: Map<String, Value>,
    /// Keyval family to the command whose mined values it uses (`Gin` to `includegraphics`).
    pub families: HashMap<String, String>,
}

impl Docs {
    /// Reads `docs.json`; anything missing reads as empty.
    #[cfg(test)]
    pub fn parse(text: &str) -> Docs {
        serde_json::from_str(text).unwrap_or_default()
    }
}

pub struct Server<H: Host> {
    /// Where the project's files come from.
    host: H,
    /// The open project: none until `open`.
    core: Option<Core>,
    docs: Docs,
    /// The workspace root URI, ending in `/`: a file's name in the core is its URI without it.
    root: String,
    snippets: bool,
    markdown: bool,
    /// Messages to send: answers and notifications (diagnostics).
    out: Vec<Value>,
    /// Per file, a fingerprint of what was last published: unchanged files are not sent again.
    published: HashMap<String, u64>,
    /// The client asked for the Papers extension (`capabilities.experimental.papers`): checked lines.
    papers: bool,
    /// The client registers file watchers on request (`workspace.didChangeWatchedFiles.dynamicRegistration`).
    watch: bool,
    lengths: Option<Vec<String>>,
    pub shutdown: bool,
    initialized: bool,
    /// The client applies `documentChanges` and change annotations (`workspace.workspaceEdit`).
    document_changes: bool,
    annotations: bool,
    /// The version of each open file, as the client last said: the files the editor owns.
    versions: HashMap<String, i64>,
    /// What the last compile said about labels (see `oracle.rs`).
    oracle: oracle::Oracle,
    /// The label index of the current analysis, once asked for.
    index: Option<std::rc::Rc<refs::Index>>,
    /// Where the last edit of a TeX file ended (file, byte offset): a citation key there is being
    /// typed, and is not reported missing.
    typing: Option<(String, usize)>,
    /// What `papers/checking` last said; none before the first keyed snapshot.
    checking: Option<bool>,
    /// The key of the snapshot whose document probes were asked for (`papers/probe`).
    asked: Option<String>,
}

/// Byte offset of an LSP position in `text` (a column past the line's end is the line's end).
pub fn offset_of(text: &str, line: u64, character: u64) -> usize {
    let mut start = 0;
    for _ in 0..line {
        match text[start..].find('\n') {
            Some(i) => start += i + 1,
            None => return text.len(),
        }
    }
    let end = text[start..].find('\n').map_or(text.len(), |i| start + i);
    let mut units = 0u64;
    for (i, ch) in text[start..end].char_indices() {
        if units >= character {
            return start + i;
        }
        units += ch.len_utf16() as u64;
    }
    end
}

/// The LSP position of byte offset `pos` (clamped to a character boundary).
pub fn position_of(text: &str, pos: usize) -> Value {
    let mut pos = pos.min(text.len());
    while !text.is_char_boundary(pos) {
        pos -= 1;
    }
    let line_start = text[..pos].rfind('\n').map_or(0, |i| i + 1);
    let line = text[..line_start].bytes().filter(|b| *b == b'\n').count();
    let character: usize = text[line_start..pos].chars().map(char::len_utf16).sum();
    json!({"line": line, "character": character})
}

fn range_of(text: &str, a: usize, b: usize) -> Value {
    json!({"start": position_of(text, a), "end": position_of(text, b)})
}

/// The command or environment name at byte `col` of `line`: (name, is environment, start, end) in bytes.
fn token_at(line: &str, col: usize) -> Option<(String, bool, usize, usize)> {
    let b = line.as_bytes();
    for kw in ["\\begin{", "\\end{"] {
        let mut from = 0;
        while let Some(i) = line[from..].find(kw) {
            let a = from + i + kw.len();
            let z = line[a..].find('}').map_or(line.len(), |j| a + j);
            if col >= a && col <= z {
                return Some((line[a..z].to_string(), true, a, z));
            }
            from = a;
        }
    }
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' {
            let mut j = i + 1;
            while j < b.len() && (b[j].is_ascii_alphabetic() || b[j] == b'@') {
                j += 1;
            }
            if j == i + 1 && j < b.len() {
                j += line[j..].chars().next().map_or(1, char::len_utf8);
            }
            if col >= i && col <= j && j > i + 1 {
                return Some((line[i + 1..j].to_string(), false, i, j));
            }
            i = j;
        } else {
            i += 1;
        }
    }
    None
}

fn arg_text(a: &Arg) -> String {
    let ty = format!("{:?}", a.ty);
    let ty = if ty.starts_with("LabelRefWith") { "label-ref" } else if ty.starts_with("LabelDefWith") { "label-def" } else { ty.as_str() };
    let t = if ty == "Unknown" || ty == "Text" { String::new() } else if let Some(f) = ty.strip_prefix("Keys(\"").and_then(|s| s.strip_suffix("\")")) { format!(":keys {f}") } else { format!(":{ty}") };
    match a.kind.to_string().as_str() {
        "m" => format!("{{…{t}}}"),
        "s" => "*".into(),
        k if k.starts_with('o') || k.starts_with('O') => format!("[…{t}]"),
        k => format!(" {k} "),
    }
}

fn where_from(d: &Described) -> String {
    match &d.origin {
        DefOrigin::Source { file, line, .. } => format!("{file}:{line}"),
        DefOrigin::Package(p) => p.replace("class:", "class "),
        DefOrigin::Engine => "engine".into(),
    }
}

/// How many of `d`'s arguments are of a kind in `kinds` (`"m"`, `"v"`).
fn args_of_kind(d: &Described, kinds: &[&str]) -> usize {
    d.args.iter().flatten().filter(|a| kinds.contains(&a.kind.to_string().as_str())).count()
}

impl<H: Host> Server<H> {
    /// A server on the project files `host` holds, documented by `docs`; no project is open until
    /// `open`, and requests about files answer nothing until then.
    pub fn new(host: H, docs: Docs) -> Server<H> {
        Server { host, core: None, docs, root: String::new(), snippets: false, markdown: true, out: vec![], published: HashMap::new(), papers: false, watch: false, lengths: None, shutdown: false, initialized: false, document_changes: false, annotations: false, versions: HashMap::new(), oracle: Default::default(), index: None, typing: None, checking: None, asked: None }
    }

    /// Opens the project the host holds (see `Core::open`).
    ///
    /// Precondition: no project is open yet (a driver opens one once, before the editor opens files).
    pub fn open(&mut self, package: PackageData, snapshot: Snapshot, main: Option<&str>, place: PlaceConfig) -> Result<(), OpenError> {
        debug_assert!(self.core.is_none(), "a project is open already");
        self.core = Some(Core::open(&self.host, package, snapshot, main, place)?);
        self.changed();
        Ok(())
    }

    /// The host, for a driver that changes what it holds; it then calls `files_changed`.
    pub fn host_mut(&mut self) -> &mut H {
        &mut self.host
    }

    /// The core, once a project is open.
    #[cfg(test)]
    pub fn core(&self) -> Option<&Core> {
        self.core.as_ref()
    }

    /// The core, once a project is open, to change.
    #[cfg(test)]
    pub fn core_mut(&mut self) -> Option<&mut Core> {
        self.core.as_mut()
    }

    /// The host's copy of `paths` changed (added, changed, deleted): the core reads them again
    /// (`Core::files_changed`). Returns the messages this causes (diagnostics).
    pub fn files_changed(&mut self, paths: &[String]) -> Vec<Value> {
        if let Some(c) = self.core.as_mut() {
            c.files_changed(&self.host, paths);
        }
        self.changed();
        std::mem::take(&mut self.out)
    }

    /// A build made new measurements (`Core::set_snapshot`). Returns the messages this causes: with a keyed snapshot,
    /// once its key holds and the analysis is through, `papers/probe` asks the host for the document probes
    /// (`probes::wanted`) as `{key, probes: [{name, variant, call}]}`, to be answered with `probed`.
    pub fn set_snapshot(&mut self, snapshot: Snapshot) -> Vec<Value> {
        if let Some(c) = self.core.as_mut() {
            c.set_snapshot(snapshot);
        }
        self.asked = None;
        self.lengths = None;
        self.changed();
        std::mem::take(&mut self.out)
    }

    /// The document probes that `papers/probe` asked for answered, in the state of the snapshot whose key is `key`
    /// (`probes::purity`, `Core::set_doc_purity`); answers for another snapshot than the core's are dropped. Returns
    /// the messages this causes.
    pub fn probed(&mut self, key: &str, answers: &[crate::probes::Answer]) -> Vec<Value> {
        if let Some(c) = self.core.as_mut().filter(|c| c.key().is_some_and(|k| k.id == key)) {
            c.set_doc_purity(crate::probes::purity(answers));
            self.changed();
        }
        std::mem::take(&mut self.out)
    }

    /// The document probes answered (`Core::set_doc_purity`). Returns the messages this causes.
    #[cfg(test)]
    pub fn set_doc_purity(&mut self, doc_purity: HashMap<String, crate::contract::Purity>) -> Vec<Value> {
        if let Some(c) = self.core.as_mut() {
            c.set_doc_purity(doc_purity);
        }
        self.changed();
        std::mem::take(&mut self.out)
    }

    /// The analysis changed outside an LSP message: what was built from it goes, and the
    /// diagnostics are published (once the analysis is through).
    fn changed(&mut self) {
        self.index = None;
        if self.initialized {
            self.publish();
        }
    }

    /// Time with no message to handle: the core works about `budget` work units (`Core::idle`).
    /// Returns the messages to send (diagnostics once an analysis is through).
    pub fn idle(&mut self, budget: usize) -> Vec<Value> {
        let Some(c) = self.core.as_mut() else { return vec![] };
        if c.idle(budget).finished {
            self.index = None;
            self.publish();
        }
        std::mem::take(&mut self.out)
    }

    /// The project path that `uri` names: `None` unless it is under the workspace root and its
    /// decoded rest is a project path (`host::is_project_path`), so that a document outside the
    /// project, or another spelling of a project file, never joins the project.
    fn file_of(&self, uri: &str) -> Option<String> {
        let p = percent_decode(uri.strip_prefix(&self.root).filter(|_| !self.root.is_empty())?);
        crate::host::is_project_path(&p).then_some(p)
    }

    fn uri_of(&self, file: &str) -> String {
        format!("{}{}", self.root, file)
    }

    fn text(&self, file: &str) -> Option<String> {
        self.core.as_ref()?.file_text(file).map(str::to_string)
    }

    /// For tools: the marks of the analysis of the current text (empty without a project).
    #[cfg(test)]
    pub fn marks(&mut self) -> Vec<crate::analyze::Mark> {
        self.core.as_mut().map(|s| s.analysis().0.marks.clone()).unwrap_or_default()
    }

    /// Analysis is left to do in idle time (a stopped run to finish).
    pub fn pending(&self) -> bool {
        self.core.as_ref().is_some_and(|s| s.pending())
    }

    /// The answer to bytes that are not JSON: a parse error, as JSON-RPC says.
    pub fn parse_error(e: &str) -> Value {
        json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": format!("not JSON: {e}")}})
    }

    /// Handles one message from the client; returns the messages to send back, in order.
    pub fn handle(&mut self, msg: &Value) -> Vec<Value> {
        let Some(method) = msg["method"].as_str() else {
            // The client's answer to a request of ours (registering watchers): nothing to do.
            return vec![];
        };
        let id = msg.get("id").cloned();
        let p = &msg["params"];
        if !self.initialized && !matches!(method, "initialize" | "exit") {
            if let Some(id) = id {
                return vec![json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32002, "message": "the server is not initialized yet"}})];
            }
            return vec![];
        }
        // After `shutdown` only `exit` is handled; `initialize` comes once (a second would move the root).
        if (self.shutdown && method != "exit") || (self.initialized && method == "initialize") {
            if let Some(id) = id {
                return vec![json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32600, "message": format!("{method} after {}", if self.shutdown { "shutdown" } else { "initialize" })}})];
            }
            return vec![];
        }
        if !READS.contains(&method) {
            // The analysis may change.
            self.index = None;
        }
        let result: Option<Value> = match method {
            "initialize" => {
                self.initialized = true;
                // `rootUri` is null when the client gives `workspaceFolders` instead: the first is the project.
                let root = p["rootUri"].as_str().or_else(|| p["workspaceFolders"][0]["uri"].as_str());
                self.root = root.map(|r| if r.ends_with('/') { r.to_string() } else { format!("{r}/") }).unwrap_or_default();
                let c = &p["capabilities"]["textDocument"];
                self.snippets = c["completion"]["completionItem"]["snippetSupport"].as_bool().unwrap_or(false);
                self.markdown = c["hover"]["contentFormat"].as_array().is_none_or(|f| f.iter().any(|x| x == "markdown"));
                self.papers = p["capabilities"]["experimental"]["papers"].as_bool().unwrap_or(false);
                self.watch = p["capabilities"]["workspace"]["didChangeWatchedFiles"]["dynamicRegistration"].as_bool().unwrap_or(false);
                let we = &p["capabilities"]["workspace"]["workspaceEdit"];
                self.document_changes = we["documentChanges"].as_bool().unwrap_or(false);
                self.annotations = self.document_changes && we["changeAnnotationSupport"].is_object();
                Some(json!({
                    "capabilities": {
                        "positionEncoding": "utf-16",
                        "textDocumentSync": {"openClose": true, "change": 2},
                        "hoverProvider": true,
                        "definitionProvider": true,
                        // Digits too: editors never offer completion on their own for a word that is a number
                        // (`02` in `\\input{sections/02}`), and paths and keys often are.
                        "completionProvider": {"triggerCharacters": ["\\", "{", ",", "[", "/", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"], "resolveProvider": true},
                        "documentLinkProvider": {"resolveProvider": false},
                        "codeActionProvider": {"codeActionKinds": ["quickfix", "refactor.rewrite"]},
                        "referencesProvider": true,
                        "documentHighlightProvider": true,
                        "renameProvider": {"prepareProvider": true},
                        "documentSymbolProvider": true,
                        "foldingRangeProvider": true,
                        "workspaceSymbolProvider": true,
                    },
                    "serverInfo": {"name": "papers-latex-lab", "version": "0.1"},
                }))
            }
            "initialized" => {
                // The text on disk may be the text the project started with: a compile there made its `.aux`.
                self.saw_disk();
                self.aux_from_disk();
                if self.watch {
                    // Files added, changed and deleted (sources, images, databases), and every
                    // write of an `.aux` (each compile), for the labels.
                    self.out.push(json!({"jsonrpc": "2.0", "id": "papers/watch", "method": "client/registerCapability", "params": {"registrations": [
                        {"id": "papers/files", "method": "workspace/didChangeWatchedFiles", "registerOptions": {"watchers": [{"globPattern": "**/*", "kind": 7}]}}]}}));
                }
                self.publish();
                None
            }
            // Files created, changed or deleted on the host: the core reads them again; a file the
            // editor has open keeps the editor's text. A written `.aux`: the last compile's labels.
            "workspace/didChangeWatchedFiles" => {
                let mut aux = false;
                let mut changed = vec![];
                for c in p["changes"].as_array().into_iter().flatten() {
                    let Some(file) = self.file_of(c["uri"].as_str().unwrap_or("")) else { continue };
                    if file.ends_with(".aux") && c["type"] != 3 {
                        aux = true;
                    }
                    changed.push(file);
                }
                if let Some(c) = self.core.as_mut() {
                    c.files_changed(&self.host, &changed);
                }
                self.publish();
                if aux {
                    self.aux_from_disk();
                }
                None
            }
            "textDocument/documentLink" => Some(self.document_links(p)),
            "shutdown" => {
                self.shutdown = true;
                Some(Value::Null)
            }
            "textDocument/didOpen" => {
                let Some(file) = self.file_of(p["textDocument"]["uri"].as_str().unwrap_or("")) else { return std::mem::take(&mut self.out) };
                self.versions.insert(file.clone(), p["textDocument"]["version"].as_i64().unwrap_or(0));
                if let Some(c) = self.core.as_mut() {
                    c.open_file(&file, p["textDocument"]["text"].as_str().unwrap_or(""));
                }
                self.publish();
                None
            }
            "textDocument/didChange" => {
                let Some(file) = self.file_of(p["textDocument"]["uri"].as_str().unwrap_or("")) else { return std::mem::take(&mut self.out) };
                if let Some(v) = p["textDocument"]["version"].as_i64() {
                    self.versions.insert(file.clone(), v);
                }
                for c in p["contentChanges"].as_array().into_iter().flatten() {
                    let Some(core) = self.core.as_mut() else { break };
                    let Some(old) = core.file_text(&file) else { break };
                    let (start, old_len) = match c.get("range") {
                        Some(r) => {
                            let a = offset_of(old, r["start"]["line"].as_u64().unwrap_or(0), r["start"]["character"].as_u64().unwrap_or(0));
                            let z = offset_of(old, r["end"]["line"].as_u64().unwrap_or(0), r["end"]["character"].as_u64().unwrap_or(0));
                            (a, z.saturating_sub(a))
                        }
                        None => (0, old.len()),
                    };
                    let text = c["text"].as_str().unwrap_or("");
                    let _ = core.edit(&file, start, old_len, text);
                    if !core::is_bib(&file) {
                        self.typing = Some((file.clone(), start + text.len()));
                    }
                }
                self.publish();
                None
            }
            "textDocument/hover" => Some(match self.label_hover(p).or_else(|| self.cite_hover(p)) {
                Some(h) => h,
                None => self.hover(p),
            }),
            "textDocument/references" => Some(self.key_references(p)),
            "textDocument/documentHighlight" => Some(self.key_highlight(p)),
            "textDocument/prepareRename" | "textDocument/rename" => {
                let r = if method == "textDocument/rename" { self.rename(p) } else { self.prepare_rename(p) };
                match r {
                    Ok(v) => Some(v),
                    Err(m) => {
                        if let Some(id) = id {
                            self.out.insert(0, json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32803, "message": m}}));
                        }
                        return std::mem::take(&mut self.out);
                    }
                }
            }
            "textDocument/codeAction" => Some(self.code_actions(p)),
            "textDocument/documentSymbol" => Some(self.document_symbols(p)),
            "textDocument/foldingRange" => Some(self.folding_ranges(p)),
            "workspace/symbol" => Some(self.workspace_symbols(p)),
            // The whole document's outline across `\input`s: document symbols that carry their `uri`.
            "papers/outline" if self.papers => Some(self.outline()),
            "textDocument/definition" => Some(match self.key_definition(p) {
                Some(d) => d,
                None => self.definition(p),
            }),
            "textDocument/completion" => Some(self.completion(p)),
            "completionItem/resolve" => Some(self.resolve(p)),
            "textDocument/didSave" => {
                self.saw_disk();
                None
            }
            // The editor no longer owns the file: the host's text again.
            "textDocument/didClose" => {
                let Some(file) = self.file_of(p["textDocument"]["uri"].as_str().unwrap_or("")) else { return std::mem::take(&mut self.out) };
                self.versions.remove(&file);
                if let Some(c) = self.core.as_mut() {
                    c.close_file(&self.host, &file);
                }
                self.publish();
                None
            }
            "exit" | "$/cancelRequest" => None,
            _ => match self.lab_request(method, p) {
                Some(r) => r,
                None => {
                    if let Some(id) = id {
                        self.out.push(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("{method} is not handled")}}));
                    }
                    return std::mem::take(&mut self.out);
                }
            },
        };
        if let (Some(id), Some(r)) = (id, result) {
            // Answers go before the notifications the same message caused.
            self.out.insert(0, json!({"jsonrpc": "2.0", "id": id, "result": r}));
        }
        std::mem::take(&mut self.out)
    }

    /// The lab's own requests and settings (`lsp/lab.rs`): `Some(result)` when `method` is one.
    fn lab_request(&mut self, _method: &str, _p: &Value) -> Option<Option<Value>> {
        None
    }
    /// Where the request points: (file, file text, byte offset, line text, byte column).
    fn at(&mut self, p: &Value) -> Option<(String, String, usize, String, usize)> {
        let file = self.file_of(p["textDocument"]["uri"].as_str()?)?;
        let text = self.text(&file)?;
        let off = offset_of(&text, p["position"]["line"].as_u64()?, p["position"]["character"].as_u64()?);
        let ls = text[..off].rfind('\n').map_or(0, |i| i + 1);
        let le = text[off..].find('\n').map_or(text.len(), |i| off + i);
        Some((file, text.clone(), off, text[ls..le].to_string(), off - ls))
    }

    /// The markdown shown for a definition: what it looks like, what it is, where it comes from.
    fn markdown_for(&self, d: &Described) -> String {
        let name = d.name.as_str();
        let env = d.env;
        let mut out = vec![];
        out.push(format!("```latex\n{}{}\n```", if env { format!("\\begin{{{name}}}") } else { format!("\\{name}") }, args_of(d)));
        // A project's own definition may reuse a package name (`\\Im` as an operator): the tables describe
        // the package's meaning only.
        let own = d.is_own();
        let looks = self.looks(d);
        if !env {
            if let Some(u) = looks.as_deref() {
                let cps: Vec<String> = u.chars().map(|c| format!("U+{:04X}", c as u32)).collect();
                out.push(format!("# {u}\n\n{}", cps.join(" ")));
            }
            let doc = if own { None } else { self.docs.docs.get(name) };
            if let Some(doc) = doc {
                let syn: Vec<&str> = doc["syn"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
                if !syn.is_empty() {
                    out.push(format!("```latex\n{}\n```", syn.join("\n")));
                }
                let src = doc["src"].as_str().unwrap_or("");
                let mut t = doc["text"].as_str().unwrap_or("").to_string();
                if src.ends_with("Math symbols") {
                    // The manual's table starts each entry with the symbol itself, shown above already.
                    if let Some((first, rest)) = t.split_once(' ') {
                        if first.chars().count() == 1 {
                            t = rest.trim_start().to_string();
                        }
                    }
                }
                out.push(t);
                out.push(format!("*{src}*"));
            } else if let Some(s) = self.docs.sym.get(name).filter(|_| !own) {
                out.push(s["d"].as_str().unwrap_or("").to_string());
            }
        }
        out.push(format!("From `{}`", where_from(d)));
        out.push(match &d.effects {
            Effects::Nothing => "Running it defines nothing.".to_string(),
            Effects::Unknown => "What running it defines was not measured.".to_string(),
            Effects::Defines(e) => format!("Running it defines {}.", e.iter().map(|x| format!("`{x}`")).collect::<Vec<_>>().join(", ")),
        });
        if d.certainty == crate::analyze::Certainty::Possible {
            out.push("Defined on some paths to this point only.".into());
        }
        if !d.only_in.is_empty() {
            out.push(format!("Exists only inside {}.", d.only_in.iter().map(|x| format!("`{x}`")).collect::<Vec<_>>().join(", ")));
        }
        if let Some(m) = &d.meaning {
            let cut: String = m.chars().take(300).collect();
            out.push(format!("Engine meaning:\n```\n{cut}{}\n```", if cut.len() < m.len() { " …" } else { "" }));
        }
        out.join("\n\n")
    }

    /// How a command looks, as text the editor draws in its own font, when the tables or its expansion say.
    fn looks(&self, d: &Described) -> Option<String> {
        if d.env {
            return None;
        }
        let table = if d.is_own() { None } else { self.docs.sym.get(&d.name).and_then(|s| s["u"].as_str()).map(str::to_string) };
        table.or_else(|| d.meaning.as_deref().and_then(|m| self.looks_of(m)))
    }

    /// The character a macro's expansion shows, when it is a single symbol: `->\\mathbb {R}` is ℝ,
    /// `->\\leq ` is ≤. Only what the font tables can say for certain; anything else is `None`.
    fn looks_of(&self, meaning: &str) -> Option<String> {
        let body = meaning.split_once("->")?.1.trim();
        let toks: Vec<&str> = body.split(|c: char| c == ' ' || c == '{' || c == '}').filter(|t| !t.is_empty()).collect();
        match toks.as_slice() {
            [cs] => self.docs.sym.get(cs.strip_prefix('\\')?).and_then(|s| s["u"].as_str()).map(str::to_string),
            [alpha, letter] if letter.chars().count() == 1 => math_alphabet(alpha.strip_prefix('\\')?, letter.chars().next()?).map(String::from),
            _ => None,
        }
    }

    fn hover(&mut self, p: &Value) -> Value {
        let Some((file, text, off, line, col)) = self.at(p) else { return Value::Null };
        let Some((name, env, a, z)) = token_at(&line, col) else { return Value::Null };
        let Some(r) = self.core.as_mut().and_then(|c| c.lookup(&file, off - col + a, &name, env)) else { return Value::Null };
        let value = match &r.def {
            Some(d) => self.markdown_for(d),
            None => format!("`{}{name}` is not defined here.{}", if env { "" } else { "\\" }, if r.closed { "" } else { " Not reported: the analysis lost track before this point." }),
        };
        let value = if self.markdown { value } else { value.replace('`', "") };
        json!({"contents": {"kind": if self.markdown { "markdown" } else { "plaintext" }, "value": value}, "range": range_of(&text, off - col + a, off - col + z)})
    }

    fn definition(&mut self, p: &Value) -> Value {
        let Some((file, _, off, line, col)) = self.at(p) else { return Value::Null };
        let Some((name, env, a, _)) = token_at(&line, col) else { return Value::Null };
        let def = self.core.as_mut().and_then(|c| c.lookup(&file, off - col + a, &name, env)).and_then(|r| r.def);
        let Some(DefOrigin::Source { file: target, start, end, .. }) = def.map(|d| d.origin) else { return Value::Null };
        let Some(t) = self.text(&target) else { return Value::Null };
        json!({"uri": self.uri_of(&target), "range": range_of(&t, start, end)})
    }

    /// The main file, and the folders `\graphicspath` names anywhere in the project.
    fn place(&self) -> Option<(String, Vec<String>)> {
        let s = self.core.as_ref()?;
        let main = s.main_name().to_string();
        let dir = paths::folder_of(&main).to_string();
        let mut graphics = vec![];
        for f in s.file_names() {
            for g in paths::graphics_folders(s.file_text(f).unwrap_or(""), &dir) {
                if !graphics.contains(&g) {
                    graphics.push(g);
                }
            }
        }
        Some((main, graphics))
    }

    /// Links on the file and folder names that path arguments give (`\input{sections/intro}`,
    /// `\includegraphics{plot}`, `\graphicspath{{figures/}}`), to what TeX reads there: a click opens
    /// the file, or the folder (its URI ends in `/`), however the client opens folders.
    fn document_links(&mut self, p: &Value) -> Value {
        let Some(file) = self.file_of(p["textDocument"]["uri"].as_str().unwrap_or("")) else { return json!([]) };
        let (Some(text), Some((main, graphics))) = (self.text(&file), self.place()) else { return json!([]) };
        let Some(s) = self.core.as_ref() else { return json!([]) };
        let links = paths::links(&text, &paths::Place { file: &file, main: &main, graphics: &graphics }, s.paths());
        Value::Array(links.into_iter().map(|l| json!({"range": range_of(&text, l.start, l.end), "target": format!("{}{}", self.root, percent_encode(&l.target)), "tooltip": l.target})).collect())
    }

    fn completion(&mut self, p: &Value) -> Value {
        let Some((file, text, off, line, col)) = self.at(p) else { return Value::Null };
        let before = line[..col].to_string();
        // A path argument: the folders and files of the folder typed so far, as TeX finds them.
        if let Some(arg) = paths::path_arg_at(&before) {
            let (Some((main, graphics)), Some(s)) = (self.place(), self.core.as_ref()) else { return Value::Null };
            let found = paths::offers(&arg, &paths::Place { file: &file, main: &main, graphics: &graphics }, s.paths());
            let (typed, dir) = (arg.typed.as_str(), paths::folder_of(&arg.typed));
            let from = off - typed.len();
            // The server ranks and filters (deeper paths match what is typed anywhere in them). Each
            // item replaces the whole typed path, so the client's word runs on across a `/`, and its
            // filter text starts with that word, so the client keeps the server's order; the list is
            // asked for again at each keystroke.
            let items: Vec<Value> = found.into_iter().enumerate().map(|(i, o)| {
                let mut item = json!({"label": o.name, "kind": if o.folder { 19 } else { 17 }, "sortText": format!("{i:04}"), "filterText": format!("{typed}{}", o.name),
                    "textEdit": {"range": range_of(&text, from, off), "newText": format!("{dir}{}", o.name)}});
                if o.folder {
                    // Into the folder: its entries at once (VS Code's command id, which Monaco shares).
                    item["command"] = json!({"title": "", "command": "editor.action.triggerSuggest"});
                }
                item
            }).collect();
            return json!({"isIncomplete": true, "items": items});
        }
        let after = &line[col..];
        let ls = off - col;
        let snip = self.snippets;
        let edit = |from: usize, to: usize, new: String| json!({"range": range_of(&text, from, to), "newText": if snip { new } else { snippet_to_plain(&new) }});
        let fmt = if snip { 2 } else { 1 };
        let list = |items: Vec<Value>, incomplete: bool, note: String| json!({"isIncomplete": incomplete, "items": items, "papers": {"note": note}});

        // \begin{ and \end{: environment names, or the whole environment after a \begin that has no \end yet.
        if let Some(i) = before.rfind("\\begin{").into_iter().chain(before.rfind("\\end{")).max() {
            let is_begin = before[i..].starts_with("\\begin");
            let prefix_at = before[i..].find('{').unwrap() + i + 1;
            let prefix = before[prefix_at..].to_string();
            if !prefix.contains('}') {
                let Some(r) = self.core.as_mut().and_then(|c| c.names(&file, ls + i, &prefix, true, 300, usize::MAX)) else { return list(vec![], false, String::new()) };
                let closes = after.starts_with('}');
                let whole = is_begin && count_open(&text, "\\begin") > count_open(&text, "\\end");
                let open = r.at.envs.last().cloned().unwrap_or_default();
                let to = off + if closes && whole { 1 } else { 0 };
                let mut items = vec![];
                for (k, d) in r.items.iter().enumerate() {
                    let n = d.name.clone();
                    let insert = if whole { self.env_body(&file, ls + i, d) } else if closes { n.clone() } else { format!("{n}}}") };
                    let first = if !is_begin && n == open { "0" } else { "1" };
                    items.push(json!({"label": n, "kind": 22, "sortText": format!("{first}{k:04}"), "insertTextFormat": fmt, "labelDetails": {"description": where_from(d)}, "detail": where_from(d),
                        "textEdit": edit(ls + prefix_at, to, insert), "data": {"file": file, "offset": ls + i, "name": n, "env": true}}));
                }
                return list(items, false, String::new());
            }
        }
        // An argument the command's signature types as a label reference (`\\ref{`, `\\crefrange{a}{`,
        // a wrapper of the document's own): the labels; as citation keys (`\\cite{`, `\\parencites[p]{a}{`):
        // the entries. A key may be on a line of its own.
        if before.contains(['{', '[', ',']) || !before.contains('\\') {
            let r = match self.key_arg_at(&file, &text, off) {
                Some((crate::analyze::Ns::Label, cmd, prefix, start)) => self.label_completion(&file, &text, off, &cmd, &prefix, start),
                Some((crate::analyze::Ns::Cite, _, _, start)) => self.cite_completion(&text, off, start),
                None => None,
            };
            if let Some(r) = r {
                return r;
            }
        }
        // \name: whole environments (by their name or by \beg), then the commands.
        let b = before.as_bytes();
        let mut j = b.len();
        while j > 0 && (b[j - 1].is_ascii_alphabetic() || b[j - 1] == b'@') {
            j -= 1;
        }
        if j > 0 && b[j - 1] == b'\\' {
            let prefix = before[j..].to_string();
            let bs = ls + j - 1;
            let Some(r) = self.core.as_mut().and_then(|c| c.names(&file, bs, &prefix, false, 100, 120)) else { return list(vec![], false, format!("0 names start with \\{prefix} at this point")) };
            let mut items = vec![];
            let bodies = self.env_bodies(&file, bs, &r.snippets);
            for (i, (d, b)) in r.snippets.iter().zip(bodies).enumerate() {
                let n = d.name.clone();
                let body = format!("\\begin{{{b}");
                items.push(json!({"label": format!("\\begin{{{n}}}"), "kind": 15, "filterText": if n.starts_with(&prefix) { format!("\\{n}") } else { format!("\\begin{{{n}}}") }, "sortText": format!("0{i:04}"), "insertTextFormat": fmt,
                    "labelDetails": {"detail": args_of(d), "description": where_from(d)}, "detail": where_from(d), "textEdit": edit(bs, off, body), "data": {"file": file, "offset": bs, "name": n, "env": true}}));
            }
            for (i, d) in r.items.iter().enumerate() {
                let n = d.name.as_str();
                // A verbatim argument: `\verb` and its kin read any delimiter, papers write `|` (158 of 205
                // `\verb` uses); a new-style `v` argument also takes braces.
                let tail: String = if matches!(n, "verb" | "lstinline" | "Verb") {
                    "|${1}|".to_string()
                } else {
                    (1..=args_of_kind(d, &["m", "v"])).map(|k| format!("{{${k}}}")).collect()
                };
                let symbol = self.looks(d).map(|u| format!("{u}  ")).unwrap_or_default();
                items.push(json!({"label": format!("\\{n}"), "kind": if d.is_own() { 6 } else { 3 }, "sortText": format!("1{i:04}"), "insertTextFormat": fmt,
                    "labelDetails": {"detail": args_of(d), "description": format!("{symbol}{}", where_from(d))},
                    // Clients before LSP 3.17 show `detail` instead of `labelDetails`.
                    "detail": format!("{symbol}{}", where_from(d)),
                    "textEdit": edit(bs, off, format!("\\{}{tail}", n.replace('$', "\\$"))), "data": {"file": file, "offset": bs, "name": n, "env": false}}));
            }
            let total = r.total;
            let envs: Vec<&str> = r.at.envs.iter().skip(1).map(String::as_str).collect();
            let note = format!("{total} names start with \\{prefix} at this point{}", if envs.is_empty() { String::new() } else { format!(", inside {}", envs.join(" › ")) });
            return list(items, total > r.items.len(), note);
        }
        // After \begin{env}[: the placements papers write there.
        if let Some((env, typed)) = placement_at(&before) {
            if let Some(vals) = self.docs.values["env"][&env].as_array().cloned() {
                let float = !self.defined(&file, ls, &["floatstyle"]).is_empty();
                let items: Vec<Value> = vals.iter().filter_map(|v| v.as_str()).filter(|v| float || !v.contains('H') || !(env.starts_with("figure") || env.starts_with("table"))).enumerate()
                    .map(|(i, v)| json!({"label": v, "kind": 12, "labelDetails": {"description": "common use"}, "filterText": format!("{typed}{v}"), "sortText": format!("{i:03}"), "textEdit": edit(off - typed.len(), off, v.to_string())})).collect();
                return list(items, false, format!("what papers write after \\begin{{{env}}}, commonest first"));
            }
        }
        // In a key list: key=value, the values; otherwise the keys.
        if let Some((key, value)) = key_value_at(&before) {
            let r = self.core.as_mut().and_then(|c| c.keys(&file, off, &key));
            if let Some((family, k)) = r.and_then(|r| Some((r.family, r.items.into_iter().find(|k| k.name == key)?))) {
                let cmd = self.docs.families.get(&family).cloned().unwrap_or_default();
                let mined: Vec<String> = self.docs.values["keys"][&cmd][&key].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect();
                let mined = self.known(&file, off, mined);
                let is_length = mined.iter().any(|v| is_length_value(v));
                let mut rows: Vec<(String, String, &str)> = mined.iter().map(|v| (v.clone(), as_snippet(v), "common use")).collect();
                if is_length {
                    for n in self.lengths() {
                        if !mined.contains(&format!("\\{n}")) && (n.contains("width") || n.contains("height") || n.ends_with("size")) {
                            rows.push((format!("\\{n}"), esc(&format!("\\{n}")), "length"));
                        }
                    }
                }
                if mined.is_empty() && matches!(k.source, KeySource::Engine { has_default: true, .. }) && !family.starts_with('/') {
                    rows.push(("true".into(), "true".into(), ""));
                    rows.push(("false".into(), "false".into(), ""));
                }
                let items: Vec<Value> = rows.into_iter().enumerate().map(|(i, (v, ins, d))| json!({"label": v.replace('N', "…"), "kind": 12, "labelDetails": {"description": d}, "filterText": format!("{value}{v}"),
                    "sortText": format!("{i:03}"), "insertTextFormat": fmt, "textEdit": edit(off - value.len(), off, ins)})).collect();
                return list(items, false, format!("values of {key}: from use, then the engine’s length registers"));
            }
        }
        if let Some(prefix) = key_prefix_at(&before) {
            let Some(r) = self.core.as_mut().and_then(|c| c.keys(&file, off, &prefix)) else { return list(vec![], false, String::new()) };
            let family = r.family;
            let cmd = self.docs.families.get(&family).cloned().unwrap_or_default();
            let common: Vec<String> = self.docs.values["keys"][&cmd].as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
            let items: Vec<Value> = r.items.iter().map(|k| {
                let n = k.name.as_str();
                let (project, needs, desc) = match &k.source {
                    KeySource::Project { file, line } => (true, false, format!("style, {file}:{line}")),
                    KeySource::Engine { value_required: true, .. } => (false, true, format!("{family} · needs a value")),
                    KeySource::Engine { .. } => (false, false, family.clone()),
                };
                let rank = if project { "0".to_string() } else if let Some(i) = common.iter().position(|c| c == n) { format!("1{i:03}") } else { "2".into() };
                let mut item = json!({"label": n, "kind": if project { 6 } else { 10 }, "labelDetails": {"description": desc}, "detail": desc, "sortText": format!("{rank}{n}"),
                    "textEdit": edit(off - prefix.len(), off, format!("{n}{}", if needs { "=" } else { "" }))});
                if needs {
                    // A value comes next: ask the editor for completion again (VS Code's command id, which Monaco shares).
                    item["command"] = json!({"title": "", "command": "editor.action.triggerSuggest"});
                }
                item
            }).collect();
            return list(items, false, format!("keys of {family}, from the engine’s key tree and this project’s styles"));
        }
        Value::Null
    }

    /// Standard code actions for a range, so any editor offers them (VS Code's light bulb, Neovim's
    /// `vim.lsp.buf.code_action`), of the kinds in `context.only` when the client names some:
    /// - quick fixes, recomputed here from the current analysis (nothing depends on the client
    ///   sending a diagnostic back): a missing citation key's near miss, and an unknown key's
    ///   nearest key in its family;
    /// - wrapping the selection in `\verb` with a delimiter the text does not contain; not for an
    ///   empty or multi-line selection (`\verb` ends at the line's end) or text that holds every
    ///   candidate delimiter.
    fn code_actions(&mut self, p: &Value) -> Value {
        let uri = p["textDocument"]["uri"].as_str().unwrap_or("").to_string();
        let Some(text) = self.file_of(&uri).and_then(|f| self.text(&f)) else { return json!([]) };
        let r = &p["range"];
        let a = offset_of(&text, r["start"]["line"].as_u64().unwrap_or(0), r["start"]["character"].as_u64().unwrap_or(0));
        let z = offset_of(&text, r["end"]["line"].as_u64().unwrap_or(0), r["end"]["character"].as_u64().unwrap_or(0));
        let (a, z) = (a.min(z), z.max(a));
        let mut actions = self.key_fixes(&uri, &text, a, z, p);
        actions.extend(self.unknown_key_fixes(&uri, &text, a, z, p));
        let sel = &text[a..z];
        if let Some(d) = ['|', '+', '!', '/', '=', '"', '@', ':', ';', '-'].into_iter().find(|c| !sel.contains(*c)).filter(|_| !sel.is_empty() && !sel.contains('\n')) {
            actions.push(json!({"title": format!("Wrap in \\verb{d}…{d}"), "kind": "refactor.rewrite",
                "edit": {"changes": {uri: [{"range": range_of(&text, a, z), "newText": format!("\\verb{d}{sel}{d}")}]}}}));
        }
        // A kind asked for covers its sub-kinds (`refactor` covers `refactor.rewrite`).
        if let Some(only) = p["context"]["only"].as_array() {
            let wanted = |kind: &str| only.iter().filter_map(Value::as_str).any(|k| kind == k || kind.strip_prefix(k).is_some_and(|r| r.starts_with('.')));
            actions.retain(|x| wanted(x["kind"].as_str().unwrap_or("")));
        }
        Value::Array(actions)
    }

    /// Quick fixes for the unknown keys of the current analysis (`Session::unknown_keys`) that
    /// meet the byte range `a..z` of the file at `uri` (text `text`): each writes the family's
    /// nearest key instead, and names the diagnostics of `p`'s context at that key.
    fn unknown_key_fixes(&mut self, uri: &str, text: &str, a: usize, z: usize, p: &Value) -> Vec<Value> {
        let Some(file) = self.file_of(uri) else { return vec![] };
        let Some(s) = self.core.as_ref() else { return vec![] };
        let Some(fi) = s.file_index(&file) else { return vec![] };
        let given: Vec<Value> = p["context"]["diagnostics"].as_array().cloned().unwrap_or_default();
        s.unknown_keys().into_iter().filter(|k| k.file == fi && k.span.start <= z && a <= k.span.end).filter_map(|k| {
            let n = k.nearest?;
            let range = range_of(text, k.span.start, k.span.end);
            let diags: Vec<&Value> = given.iter().filter(|d| d["range"] == range).collect();
            Some(json!({"title": format!("Replace with {n}"), "kind": "quickfix", "isPreferred": true, "diagnostics": diags,
                "edit": {"changes": {uri: [{"range": range, "newText": n}]}}}))
        }).collect()
    }

    /// The names among `names` that are commands defined at byte `offset` of `file`.
    fn defined(&mut self, file: &str, offset: usize, names: &[&str]) -> Vec<String> {
        self.core.as_mut().map(|c| c.defined(file, offset, names)).unwrap_or_default()
    }

    fn lengths(&mut self) -> Vec<String> {
        if self.lengths.is_none() {
            self.lengths = self.core.as_ref().map(Core::lengths);
        }
        self.lengths.clone().unwrap_or_default()
    }

    /// The mined values whose commands are all defined here (`\linewidth`, a length register).
    fn known(&mut self, file: &str, offset: usize, vals: Vec<String>) -> Vec<String> {
        let names: Vec<String> = vals.iter().flat_map(|v| cs_names(v)).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
        if names.is_empty() {
            return vals;
        }
        let mut ok = self.defined(file, offset, &names.iter().map(String::as_str).collect::<Vec<_>>());
        ok.extend(self.lengths());
        vals.into_iter().filter(|v| cs_names(v).iter().all(|n| ok.contains(n))).collect()
    }

    /// A whole environment from just after `\begin{`, as a snippet: name, mandatory arguments, a body,
    /// `\end`. Bodies mined from 449 projects (`mine/snippets.py`); a line whose command is not defined
    /// here is left out; the placement argument is a choice of what papers write.
    fn env_body(&mut self, file: &str, at: usize, d: &Described) -> String {
        self.env_bodies(file, at, std::slice::from_ref(d)).pop().unwrap_or_default()
    }

    /// The commands that start the lines of an environment's mined body.
    fn mined_uses(&self, d: &Described) -> Vec<String> {
        let Some(mined) = self.docs.mined.get(&d.name).and_then(|m| m.as_str()) else { return vec![] };
        mined.split('\n').filter_map(|l| l.strip_prefix("\t\\\\")).map(|l| l.chars().take_while(|c| c.is_ascii_alphabetic()).collect::<String>()).collect()
    }

    /// `env_body` for several environments at one position, with one question to the analysis for
    /// which of their lines' commands are defined there.
    fn env_bodies(&mut self, file: &str, at: usize, ds: &[Described]) -> Vec<String> {
        let mut ask: Vec<String> = ds.iter().flat_map(|d| self.mined_uses(d)).collect();
        ask.push("floatstyle".into());
        ask.sort();
        ask.dedup();
        let ask: Vec<&str> = ask.iter().map(String::as_str).collect();
        let ok = self.defined(file, at, &ask);
        ds.iter().map(|d| self.env_body_with(d, &ok)).collect()
    }

    fn env_body_with(&self, d: &Described, ok: &[String]) -> String {
        let name = d.name.clone();
        let Some(mined) = self.docs.mined.get(&name).and_then(|m| m.as_str()).map(str::to_string) else {
            let args: String = (1..=args_of_kind(d, &["m"])).map(|k| format!("{{${k}}}")).collect();
            let item = if d.needs_item { "\\\\item " } else { "" };
            return format!("{name}}}{args}\n\t{item}$0\n\\\\end{{{name}}}");
        };
        let mut body: String = mined.split('\n').filter(|l| match l.strip_prefix("\t\\\\") {
            Some(rest) => ok.iter().any(|n| rest.starts_with(n.as_str()) && !rest[n.len()..].starts_with(|c: char| c.is_ascii_alphabetic())),
            None => true,
        }).collect::<Vec<_>>().join("\n");
        if !body.contains("$0") && body.trim().split('\n').count() < 2 {
            body = format!("{}\n\t$0\n", body.trim_end_matches('\n'));
        }
        let float = ok.iter().any(|n| n == "floatstyle");
        let vals: Vec<String> = self.docs.values["env"][&name].as_array().into_iter().flatten().filter_map(|v| v.as_str())
            .filter(|v| !v.contains('H') || float || !(name.starts_with("figure") || name.starts_with("table"))).map(str::to_string).collect();
        if !vals.is_empty() && body.starts_with("[${1}]") {
            body = format!("[${{1|{}|}}]{}", vals.join(","), &body["[${1}]".len()..]);
        }
        format!("{name}}}{body}\\\\end{{{name}}}")
    }

    /// Fills in an item's documentation only when the editor shows it.
    fn resolve(&mut self, item: &Value) -> Value {
        let mut item = item.clone();
        let d = &item["data"];
        if d.is_null() {
            return item;
        }
        if let Some(key) = d["cite"].as_str() {
            if let Some(doc) = self.cite_resolve(key) {
                item["documentation"] = doc;
            }
            return item;
        }
        let (Some(file), Some(offset), Some(name)) = (d["file"].as_str(), d["offset"].as_u64(), d["name"].as_str()) else { return item };
        let env = d["env"].as_bool().unwrap_or(false);
        if let Some(def) = self.core.as_mut().and_then(|c| c.lookup(file, offset as usize, name, env)).and_then(|r| r.def) {
            item["documentation"] = json!({"kind": "markdown", "value": self.markdown_for(&def)});
        }
        item
    }

    /// Reports for every file whose results changed since the last time: errors for names the analysis
    /// proved undefined, for missing arguments and for unknown keys of closed families, warnings for
    /// structural problems, hints for names defined on some paths only.
    /// A client that asked for the Papers extension also gets the lines whose every use was checked.
    ///
    /// Promise: unless the engine's snapshot is of the text as it is now (`Core::checking`: there is one, and its key
    /// holds), every list is empty, and is sent at once, before the analysis is through. Without a snapshot the
    /// analysis reads the preamble from package data alone, and with one of another text it reads what that text
    /// defined: either way it would report names the document defines as undefined, and miss what it lacks. With a
    /// keyed snapshot, `papers/checking` (`{on}`) says whenever that changes.
    fn publish(&mut self) {
        let Some(s) = self.core.as_ref() else { return };
        let reporting = s.checking();
        let keyed = s.key().map(|k| k.id.clone());
        if (keyed.is_some() || self.checking.is_some()) && self.checking != Some(reporting) {
            self.checking = Some(reporting);
            self.out.push(json!({"jsonrpc": "2.0", "method": "papers/checking", "params": {"on": reporting}}));
        }
        if !reporting {
            return self.publish_nothing();
        }
        if s.pending() {
            // Part of the text is not analysed again yet: the editor keeps the marks it has (they move
            // with its text) until the analysis is through.
            return;
        }
        if let Some(key) = keyed.filter(|k| self.asked.as_ref() != Some(k)) {
            let probes = s.probes_wanted().unwrap_or_default();
            self.out.push(json!({"jsonrpc": "2.0", "method": "papers/probe", "params": {"key": key, "probes": probes}}));
            self.asked = Some(key);
        }
        let (mut label_diags, (cite_diags, bib_diags)) = (self.label_diagnostics(), self.cite_diagnostics());
        for (f, list) in cite_diags {
            label_diags.entry(f).or_default().extend(list);
        }
        let Some(s) = self.core.as_ref() else { return };
        let marks = s.marks_all();
        let names: Vec<String> = s.file_names().into_iter().map(str::to_string).collect();
        let mut out = vec![];
        // The databases: syntax errors (BibTeX's errors) and keys defined again.
        for (f, list) in bib_diags {
            use std::hash::{Hash, Hasher};
            let mut fp = std::collections::hash_map::DefaultHasher::new();
            list.hash(&mut fp);
            let fp = fp.finish();
            if self.published.get(&f) == Some(&fp) {
                continue;
            }
            self.published.insert(f.clone(), fp);
            let idx = LineIndex::new(s.file_text(&f).unwrap_or(""));
            let diagnostics: Vec<Value> = list.iter().map(|(a, z, sev, m)| json!({"range": idx.range(*a, *z), "severity": sev, "source": "papers-latex", "message": m})).collect();
            out.push(self.diagnostics_message(&f, diagnostics));
        }
        for (f, (uses, diags)) in names.iter().zip(marks) {
            let text = s.file_text(f).unwrap_or("");
            // What would be sent (range in bytes, severity, message), messages formatted: compared
            // with what was last published before any line and column is computed.
            let mut list: Vec<(usize, usize, u8, String)> = vec![];
            for &(a, z, class, _) in &uses {
                match class {
                    MarkClass::Undefined => list.push((a, z, ERROR, format!("{} is not defined here", &text[a..z]))),
                    MarkClass::Possible => list.push((a, z, HINT, format!("{} is defined on some paths to here only", &text[a..z]))),
                    MarkClass::Defined | MarkClass::Unchecked => {}
                }
            }
            let labels = s.file_index(f).and_then(|i| label_diags.remove(&i)).unwrap_or_default();
            let diags = diags.into_iter().map(|(a, z, sev, m)| (a, z, match sev { Severity::Error => ERROR, Severity::Warning => WARNING }, m));
            for (a, z, sev, m) in diags.chain(labels.into_iter().map(|(a, z, m)| (a, z, WARNING, m))) {
                if !list.iter().any(|x| x.0 == a && x.1 == z) {
                    list.push((a, z, sev, m));
                }
            }
            let mut lines_checked: Vec<(usize, bool)> = vec![];
            let mut fp = std::collections::hash_map::DefaultHasher::new();
            use std::hash::{Hash, Hasher};
            list.hash(&mut fp);
            if self.papers {
                for &(a, _, _, checked) in &uses {
                    lines_checked.push((a, checked));
                }
                lines_checked.hash(&mut fp);
            }
            let fp = fp.finish();
            if self.published.get(f) == Some(&fp) {
                continue;
            }
            self.published.insert(f.clone(), fp);
            let idx = LineIndex::new(text);
            let diagnostics: Vec<Value> = list.iter().map(|(a, z, sev, m)| json!({"range": idx.range(*a, *z), "severity": sev, "source": "papers-latex", "message": m})).collect();
            out.push(self.diagnostics_message(f, diagnostics));
            if self.papers {
                let mut by_line: std::collections::BTreeMap<usize, bool> = Default::default();
                for (a, checked) in lines_checked {
                    let l = idx.line(a);
                    let e = by_line.entry(l).or_insert(true);
                    *e = *e && checked;
                }
                let lines: Vec<usize> = by_line.into_iter().filter(|(_, ok)| *ok).map(|(l, _)| l).collect();
                out.push(json!({"jsonrpc": "2.0", "method": "papers/checkedLines", "params": {"uri": self.uri_of(f), "lines": lines}}));
            }
        }
        self.out.extend(out);
    }

    /// Empty lists for every file whose last published list was not empty or that was never published.
    fn publish_nothing(&mut self) {
        let Some(s) = self.core.as_ref() else { return };
        let mut files: Vec<String> = s.file_names().into_iter().map(str::to_string).collect();
        let tex = files.len();
        files.extend(s.bibs().iter().map(|b| b.name.clone()));
        let mut out = vec![];
        for (i, f) in files.iter().enumerate() {
            use std::hash::{Hash, Hasher};
            let mut fp = std::collections::hash_map::DefaultHasher::new();
            let none: Vec<(usize, usize, u8, String)> = vec![];
            none.hash(&mut fp);
            if self.papers && i < tex {
                Vec::<(usize, bool)>::new().hash(&mut fp);
            }
            let fp = fp.finish();
            if self.published.get(f) == Some(&fp) {
                continue;
            }
            self.published.insert(f.clone(), fp);
            out.push(self.diagnostics_message(f, vec![]));
            if self.papers && i < tex {
                out.push(json!({"jsonrpc": "2.0", "method": "papers/checkedLines", "params": {"uri": self.uri_of(f), "lines": []}}));
            }
        }
        self.out.extend(out);
    }

    /// `publishDiagnostics` of `file`, with the version of the editor's text when the editor owns
    /// the file: diagnostics are of the text as it is now, which may be later than they arrive.
    fn diagnostics_message(&self, file: &str, diagnostics: Vec<Value>) -> Value {
        let mut params = json!({"uri": self.uri_of(file), "diagnostics": diagnostics});
        if let Some(v) = self.versions.get(file) {
            params["version"] = json!(v);
        }
        json!({"jsonrpc": "2.0", "method": "textDocument/publishDiagnostics", "params": params})
    }
}

/// Line starts of a text, for many offset to position conversions.
struct LineIndex<'a> {
    text: &'a str,
    starts: Vec<usize>,
}

impl<'a> LineIndex<'a> {
    fn new(text: &'a str) -> Self {
        let mut starts = vec![0];
        starts.extend(text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1));
        LineIndex { text, starts }
    }
    fn line(&self, pos: usize) -> usize {
        self.starts.partition_point(|&s| s <= pos) - 1
    }
    fn position(&self, pos: usize) -> Value {
        let mut pos = pos.min(self.text.len());
        while !self.text.is_char_boundary(pos) {
            pos -= 1;
        }
        let l = self.line(pos);
        let character: usize = self.text[self.starts[l]..pos].chars().map(char::len_utf16).sum();
        json!({"line": l, "character": character})
    }
    fn range(&self, a: usize, z: usize) -> Value {
        json!({"start": self.position(a), "end": self.position(z)})
    }
}

/// How many `\begin{` (or `\end{`) a text has, a space allowed before the brace.
fn count_open(text: &str, kw: &str) -> usize {
    text.match_indices(kw).filter(|(i, _)| text[i + kw.len()..].trim_start_matches([' ', '\t']).starts_with('{')).count()
}

fn args_of(d: &Described) -> String {
    d.args.iter().flatten().map(arg_text).collect()
}

/// `\begin{env}[typed` at the end of `before`: (env, typed).
fn placement_at(before: &str) -> Option<(String, String)> {
    let i = before.rfind("\\begin{")?;
    let rest = &before[i + 7..];
    let (env, tail) = rest.split_once("}[")?;
    let ok_env = !env.is_empty() && env.trim_end_matches('*').chars().all(|c| c.is_ascii_alphabetic()) && env.matches('*').count() <= 1 && (!env.contains('*') || env.ends_with('*'));
    if !ok_env || tail.contains(']') {
        return None;
    }
    Some((env.to_string(), tail.to_string()))
}

/// `[`, `,` or `{`, then `key = value` at the end of `before`: (key, value typed so far).
fn key_value_at(before: &str) -> Option<(String, String)> {
    let i = before.rfind(['[', ',', '{'])?;
    let t = &before[i + 1..];
    let (k, v) = t.split_once('=')?;
    let key = k.trim();
    if key.is_empty() || !key.starts_with(|c: char| c.is_ascii_alphabetic()) || !key.chars().all(|c| c.is_ascii_alphabetic() || c == ' ') {
        return None;
    }
    let value = v.trim_start();
    if value.contains(['[', ']', ',', '=', '{', '}']) {
        return None;
    }
    Some((key.to_string(), value.to_string()))
}

/// `[`, `,` or `{`, then a key being typed: the prefix.
fn key_prefix_at(before: &str) -> Option<String> {
    let i = before.rfind(['[', ',', '{'])?;
    let t = before[i + 1..].trim_start();
    if t.contains(['[', ']', ',', '=', '{', '}']) {
        return None;
    }
    Some(t.to_string())
}

fn cs_names(v: &str) -> Vec<String> {
    let mut out = vec![];
    let mut it = v.split('\\').skip(1);
    for p in it.by_ref() {
        let n: String = p.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
        if !n.is_empty() {
            out.push(n);
        }
    }
    out
}

fn is_length_value(v: &str) -> bool {
    let w = v.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    let unit = &v[w.len()..];
    (v.contains('\\') && (unit.ends_with("width") || unit.ends_with("height"))) || ["Ncm", "Nmm", "Nin", "Npt", "Nem"].iter().any(|u| v.ends_with(u))
}

/// Escapes text for a snippet.
fn esc(v: &str) -> String {
    v.chars().flat_map(|c| if matches!(c, '\\' | '$' | '}') { vec!['\\', c] } else { vec![c] }).collect()
}

/// A mined value as a snippet: each `N` (a number) becomes a placeholder, 0.5 before a width or height.
fn as_snippet(v: &str) -> String {
    let parts: Vec<&str> = v.split('N').collect();
    let mut out = esc(parts[0]);
    for (k, b) in parts[1..].iter().enumerate() {
        let half = b.strip_prefix('\\').is_some_and(|r| { let n: String = r.chars().take_while(|c| c.is_ascii_lowercase()).collect(); n.ends_with("width") || n.ends_with("height") });
        out.push_str(&format!("${{{}:{}}}{}", k + 1, if half { "0.5" } else { "1" }, esc(b)));
    }
    out
}

/// The text a snippet inserts for a client without snippets: defaults kept, tab stops dropped.
fn snippet_to_plain(s: &str) -> String {
    let b: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            '\\' if i + 1 < b.len() && matches!(b[i + 1], '\\' | '$' | '}') => {
                out.push(b[i + 1]);
                i += 2;
            }
            '$' if i + 1 < b.len() && b[i + 1].is_ascii_digit() => {
                i += 1;
                while i < b.len() && b[i].is_ascii_digit() {
                    i += 1;
                }
            }
            '$' if i + 1 < b.len() && b[i + 1] == '{' => {
                let mut j = i + 2;
                while j < b.len() && b[j].is_ascii_digit() {
                    j += 1;
                }
                let end = b[j..].iter().position(|c| *c == '}').map_or(b.len(), |k| j + k);
                let inner: String = b[j..end].iter().collect();
                if let Some(d) = inner.strip_prefix(':') {
                    out.push_str(&snippet_to_plain(d));
                } else if let Some(c) = inner.strip_prefix('|') {
                    out.push_str(c.trim_end_matches('|').split(',').next().unwrap_or(""));
                }
                i = end + 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

/// `\\mathbb{R}` and friends as Unicode mathematical alphanumerics (with the letters Unicode keeps elsewhere).
fn math_alphabet(alpha: &str, c: char) -> Option<char> {
    let holes: &[(char, char)] = match alpha {
        "mathbb" => &[('C', 'ℂ'), ('H', 'ℍ'), ('N', 'ℕ'), ('P', 'ℙ'), ('Q', 'ℚ'), ('R', 'ℝ'), ('Z', 'ℤ')],
        "mathcal" | "mathscr" => &[('B', 'ℬ'), ('E', 'ℰ'), ('F', 'ℱ'), ('H', 'ℋ'), ('I', 'ℐ'), ('L', 'ℒ'), ('M', 'ℳ'), ('R', 'ℛ'), ('e', 'ℯ'), ('g', 'ℊ'), ('o', 'ℴ')],
        "mathfrak" => &[('C', 'ℭ'), ('H', 'ℌ'), ('I', 'ℑ'), ('R', 'ℜ'), ('Z', 'ℨ')],
        _ => &[],
    };
    if let Some((_, h)) = holes.iter().find(|(a, _)| *a == c) {
        return Some(*h);
    }
    let (upper, lower, digit) = match alpha {
        "mathbf" => (0x1D400, Some(0x1D41A), Some(0x1D7CE)),
        "mathit" => (0x1D434, Some(0x1D44E), None),
        "bm" | "boldsymbol" => (0x1D468, Some(0x1D482), Some(0x1D7CE)),
        "mathcal" | "mathscr" => (0x1D49C, Some(0x1D4B6), None),
        "mathfrak" => (0x1D504, Some(0x1D51E), None),
        "mathbb" => (0x1D538, Some(0x1D552), Some(0x1D7D8)),
        "mathsf" => (0x1D5A0, Some(0x1D5BA), Some(0x1D7E2)),
        "mathtt" => (0x1D670, Some(0x1D68A), Some(0x1D7F6)),
        "mathrm" => return Some(c),
        _ => return None,
    };
    let code = match c {
        'A'..='Z' => upper + (c as u32 - 'A' as u32),
        'a'..='z' => lower? + (c as u32 - 'a' as u32),
        '0'..='9' => digit? + (c as u32 - '0' as u32),
        _ => return None,
    };
    if alpha == "mathit" && c == 'h' {
        return Some('ℎ');
    }
    char::from_u32(code)
}

/// `path` as a URI path: bytes other than letters, digits and `/-._~` percent-encoded.
fn percent_encode(path: &str) -> String {
    path.bytes().map(|b| if b.is_ascii_alphanumeric() || b"/-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// `s` with `%XX` escapes decoded (bytes that are not UTF-8 replaced).
pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if let Some(v) = b.get(i + 1..i + 3).filter(|_| b[i] == b'%').and_then(|h| u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok()) {
            out.push(v);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A server on the start message `init` (`driver::Start`), for tests.
#[cfg(test)]
pub(crate) fn test_server(init: Value) -> Server<crate::host::MemHost> {
    Server::start(serde_json::from_value(init).unwrap()).unwrap()
}

#[cfg(test)]
mod path_tests {
    use super::*;

    #[test]
    fn percent_decode_keeps_what_is_not_an_escape() {
        assert_eq!(percent_decode("a%20b%41"), "a bA");
        assert_eq!(percent_decode("50%a\u{e9}.tex%"), "50%a\u{e9}.tex%");
    }

    type Server = super::Server<crate::host::MemHost>;

    /// A server on a small project: `paper/main.tex` inputs a section; images and data are listed only.
    fn server() -> Server {
        let main = "\\documentclass{article}\n\\graphicspath{{figures/}}\n\\begin{document}\n\\input{sections/intro}\n\\includegraphics{plot}\n\\end{document}\n";
        let mut srv = test_server(json!({
            "files": [["paper/main.tex", main], ["paper/sections/intro.tex", "Intro\n"], ["paper/sections/method.tex", ""]],
            "main": "paper/main.tex", "contracts": [], "snapshot": "",
            "paths": ["paper/figures/plot.pdf", "paper/figures/my plot.png", "paper/refs.bib"],
        }));
        srv.handle(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"rootUri": "file:///w", "capabilities": {"workspace": {"didChangeWatchedFiles": {"dynamicRegistration": true}}}}}));
        srv
    }

    fn ask(srv: &mut Server, method: &str, params: Value) -> Value {
        let out = srv.handle(&json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params}));
        out.into_iter().find(|m| m["id"] == 7).map(|m| m["result"].clone()).unwrap_or(Value::Null)
    }

    /// Types `typed` on a new line at the end of `file` and asks for completion there: the labels.
    fn complete_after(srv: &mut Server, file: &str, typed: &str) -> Vec<String> {
        let uri = format!("file:///w/{file}");
        let text = srv.text(file).unwrap();
        let line = text.lines().count() as u64;
        srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": uri, "version": 2},
            "contentChanges": [{"range": {"start": {"line": line, "character": 0}, "end": {"line": line, "character": 0}}, "text": typed}]}}));
        let r = ask(srv, "textDocument/completion", json!({"textDocument": {"uri": uri}, "position": {"line": line, "character": typed.encode_utf16().count()}}));
        r["items"].as_array().into_iter().flatten().map(|i| i["label"].as_str().unwrap_or("").to_string()).collect()
    }

    #[test]
    fn completes_paths_from_the_main_files_folder() {
        let mut srv = server();
        assert_eq!(complete_after(&mut srv, "paper/sections/intro.tex", "\\input{"), vec!["sections/"]);
        let mut srv = server();
        assert_eq!(complete_after(&mut srv, "paper/sections/intro.tex", "\\include{sections/"), vec!["method"]);
        let mut srv = server();
        assert_eq!(complete_after(&mut srv, "paper/sections/intro.tex", "\\includegraphics{"), vec!["figures/", "my plot.png", "plot.pdf"]);
    }

    #[test]
    fn registers_watchers_and_follows_added_and_deleted_files() {
        let mut srv = server();
        let out = srv.handle(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}));
        assert!(out.iter().any(|m| m["method"] == "client/registerCapability"));
        // The client's answer to that request is not a request of its own.
        assert!(srv.handle(&json!({"jsonrpc": "2.0", "id": "papers/watch", "result": null})).is_empty());
        // The notification means: read these paths from the host again.
        srv.host_mut().apply(serde_json::from_value(json!([{"other": "paper/figures/new.png"}, {"gone": "paper/figures/plot.pdf"}])).unwrap());
        srv.handle(&json!({"jsonrpc": "2.0", "method": "workspace/didChangeWatchedFiles", "params": {"changes": [
            {"uri": "file:///w/paper/figures/new.png", "type": 1}, {"uri": "file:///w/paper/figures/plot.pdf", "type": 3}]}}));
        assert_eq!(complete_after(&mut srv, "paper/main.tex", "\\includegraphics{figures/"), vec!["my plot.png", "new.png"]);
    }

    #[test]
    fn links_open_files_and_folders() {
        let mut srv = server();
        let r = ask(&mut srv, "textDocument/documentLink", json!({"textDocument": {"uri": "file:///w/paper/main.tex"}}));
        let got: Vec<(u64, u64, String)> = r.as_array().unwrap().iter().map(|l| (l["range"]["start"]["line"].as_u64().unwrap(), l["range"]["start"]["character"].as_u64().unwrap(), l["target"].as_str().unwrap().to_string())).collect();
        assert_eq!(got, vec![
            (1, 15, "file:///w/paper/figures/".to_string()),
            (3, 7, "file:///w/paper/sections/intro.tex".to_string()),
            (4, 17, "file:///w/paper/figures/plot.pdf".to_string()),
        ]);
    }
}

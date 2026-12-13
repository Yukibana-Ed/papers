//! The document's structure in the language server: document symbols (one file's headings),
//! `papers/outline` (the whole document's, across `\input`s), folding ranges (from the text alone)
//! and workspace symbols (headings, labels, the project's own commands and environments, and the
//! entries of the databases the document reads).
//!
//! Document symbols and the outline answer from the marks as they stand (`Run::marks_now`): they
//! never wait for the analysis of the last edit, and never shrink while it runs.

use super::{LineIndex, Server};
use crate::analyze::{Mark, MarkKind, Ns};
use crate::outline::{self, Head, Kind, Node};
use crate::core::Core;
use crate::{fold, structure};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// The headings of the document in document order, from `marks` of the project's files and the
/// names of the project's own commands `defs` (a wrapper counts only where the project defines
/// it). A title that is one command whose meaning is plain text shows that text.
fn heads(s: &Core, marks: &[&Mark], defs: &HashSet<&str>) -> Vec<Head> {
    let (_, files) = s.analysis_now();
    let mut heads = structure::heads(marks, files, s.tables(), &|n| defs.contains(n).then(|| s.wrapper(n)).flatten());
    for h in heads.iter_mut().filter(|h| matches!(h.kind, Kind::Section(_))) {
        let cs = h.name.strip_prefix('\\').filter(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_alphabetic()));
        if let Some(t) = cs.and_then(|n| s.text_macro(n)) {
            h.name = outline::title(t, 120);
        }
    }
    heads
}

/// The headings as they stand now, without finishing the analysis.
fn heads_now(s: &Core) -> Vec<Head> {
    let (run, _) = s.analysis_now();
    let defs = run.defs_now().into_iter().filter(|d| !d.env).map(|d| d.name.as_str()).collect();
    heads(s, &run.marks_now(), &defs)
}

/// The query matches when it is empty or a part of `name` or `container`, ASCII case aside.
fn matches(query: &str, name: &str, container: Option<&str>) -> bool {
    let has = |hay: &str| hay.len() >= query.len() && hay.as_bytes().windows(query.len()).any(|w| w.eq_ignore_ascii_case(query.as_bytes()));
    query.is_empty() || has(name) || container.is_some_and(has)
}

/// LSP's symbol kind for a head: sections Namespace, floats Object, theorems Struct.
fn symbol_kind(k: &Kind) -> u8 {
    match k {
        Kind::Section(_) | Kind::Appendix | Kind::End => 3,
        Kind::Float => 19,
        Kind::Theorem => 23,
    }
}

impl<H: crate::host::Host> Server<H> {
    /// A heading as a `DocumentSymbol`; with `uri`, it also carries its file's URI (`papers/outline`).
    fn symbol<'a>(&self, n: &Node, files: &'a [(String, String)], idx: &mut HashMap<usize, LineIndex<'a>>, uri: bool) -> Value {
        let li = idx.entry(n.head.file).or_insert_with(|| LineIndex::new(&files[n.head.file].1));
        let range = li.range(n.head.sel.start, n.end.max(n.head.sel.end));
        let sel = li.range(n.head.sel.start, n.head.sel.end);
        let mut v = json!({"name": n.head.name, "detail": n.head.detail, "kind": symbol_kind(&n.head.kind), "range": range, "selectionRange": sel});
        if uri {
            v["uri"] = json!(self.uri_of(&files[n.head.file].0));
        }
        v["children"] = Value::Array(n.children.iter().map(|c| self.symbol(c, files, idx, uri)).collect());
        v
    }

    /// The outline's tree as LSP symbols: of the file `only`, or of the whole document with URIs.
    fn tree(&self, only: Option<usize>) -> Value {
        let Some(s) = self.core.as_ref() else { return json!([]) };
        let heads = heads_now(s);
        let (_, files) = s.analysis_now();
        let texts: Vec<&str> = files.iter().map(|x| x.1.as_str()).collect();
        let mut idx = HashMap::new();
        Value::Array(outline::tree(&heads, &texts, only).iter().map(|n| self.symbol(n, files, &mut idx, only.is_none())).collect())
    }

    /// `textDocument/documentSymbol`: the file's own headings, nested among themselves (a
    /// subsection first in a file stands at its top level).
    pub(super) fn document_symbols(&mut self, p: &Value) -> Value {
        let file = self.file_of(p["textDocument"]["uri"].as_str().unwrap_or(""));
        match self.core.as_ref().zip(file).and_then(|(s, file)| s.file_index(&file)) {
            Some(f) => self.tree(Some(f)),
            None => json!([]),
        }
    }

    /// `papers/outline`: every heading of the document in document order, each with its file's URI
    /// (LSP ranges cannot point into other files).
    pub(super) fn outline(&mut self) -> Value {
        self.tree(None)
    }

    /// `textDocument/foldingRange`, from the text alone (lines only: `lineFoldingOnly` holds).
    pub(super) fn folding_ranges(&mut self, p: &Value) -> Value {
        let Some(file) = self.file_of(p["textDocument"]["uri"].as_str().unwrap_or("")) else { return json!([]) };
        let Some(s) = self.core.as_ref() else { return json!([]) };
        let Some(text) = s.file_text(&file).filter(|_| !crate::core::is_bib(&file)) else { return json!([]) };
        let verbatim = s.verbatim_envs();
        let folds = fold::folds(text, &|n| fold::VERBATIM.contains(&n) || verbatim.contains(&n));
        Value::Array(folds.into_iter().map(|f| match f.kind {
            Some(k) => json!({"startLine": f.start, "endLine": f.end, "kind": k}),
            None => json!({"startLine": f.start, "endLine": f.end}),
        }).collect())
    }

    /// `workspace/symbol`: sections (Namespace), labels (Constant), the project's commands
    /// (Function) and environments (Class), from the analysis of the files the main file reads
    /// (finished first), and the entries of the databases the document reads (Field, the title as
    /// container). The query is a part of the name or container, ASCII case aside; empty lists all.
    pub(super) fn workspace_symbols(&mut self, p: &Value) -> Value {
        let query = p["query"].as_str().unwrap_or("");
        let Some(s) = self.core.as_mut() else { return json!([]) };
        // The key set finishes the analysis.
        let ks = super::cite::keyset(s);
        let s = self.core.as_ref().unwrap();
        let (run, files) = s.analysis_now();
        let a = &run.analysis;
        // (name, kind, file, span, container); a file index past `files` is a database.
        let mut syms: Vec<(String, u8, usize, std::ops::Range<usize>, Option<String>)> = vec![];
        let defs: HashSet<&str> = a.defs.iter().filter(|d| !d.env).map(|d| d.name.as_str()).collect();
        let marks: Vec<&Mark> = a.marks.iter().collect();
        for h in heads(s, &marks, &defs).into_iter().filter(|h| matches!(h.kind, Kind::Section(_))) {
            syms.push((h.name, 3, h.file, h.sel, None));
        }
        for m in a.marks.iter().filter(|m| m.kind == MarkKind::Def(Ns::Label) && !m.skipped && !m.span.is_empty() && !crate::names::built(&m.name)) {
            syms.push((m.name.clone(), 14, m.file, m.span.clone(), None));
        }
        // Written in the source (the name follows the defining command), not made by a command run
        // there (hyperref's `\section`); each name once. The window after the command holds the
        // name in every defining syntax (`\newcommand*{\x}`, `\newenvironment{x}`, `\def\x`)
        // and stops short of the same name written later in the text.
        let mut names = HashSet::new();
        let written = |d: &crate::analyze::DefRec| {
            let t = &files[d.file].1;
            let z = crate::lex::floor(t, (d.span.end + 2 * d.name.len() + 8).min(t.len()));
            t.get(d.span.start..z).is_some_and(|w| w.contains(d.name.as_str()))
        };
        for d in a.defs.iter().filter(|d| !d.name.contains('@') && written(d) && names.insert((d.env, d.name.as_str()))) {
            syms.push((if d.env { d.name.clone() } else { format!("\\{}", d.name) }, if d.env { 5 } else { 12 }, d.file, d.span.clone(), None));
        }
        let bibs = s.bibs();
        for &i in &ks.read {
            for e in &bibs[i].parsed.bib.entries {
                syms.push((e.key.clone(), 8, files.len() + i, e.key_span.clone(), e.get("title").map(crate::bib::plain)));
            }
        }
        let mut idx: HashMap<usize, (LineIndex, String)> = HashMap::new();
        let mut out = vec![];
        for (name, kind, f, span, container) in syms.into_iter().filter(|x| matches(query, &x.0, x.4.as_deref())) {
            let (li, uri) = idx.entry(f).or_insert_with(|| match files.get(f) {
                Some((n, t)) => (LineIndex::new(t), self.uri_of(n)),
                None => (LineIndex::new(&bibs[f - files.len()].text), self.uri_of(&bibs[f - files.len()].name)),
            });
            let mut v = json!({"name": name, "kind": kind, "location": {"uri": uri, "range": li.range(span.start, span.end)}});
            if let Some(c) = container {
                v["containerName"] = json!(c);
            }
            out.push(v);
        }
        Value::Array(out)
    }
}

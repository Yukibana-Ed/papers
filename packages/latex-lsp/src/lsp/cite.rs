//! Citations in the language server: completion of citation keys (by argument type), hover on a
//! key, the entry as its definition, references from an entry in a database, the reports (missing
//! keys, problems in the databases) and the quick fix for a near miss.
//!
//! Every answer is computed from the analysis' marks (namespace `Cite`), its `bib` regions and the
//! project's databases at the time of the request (`cite.rs`).

use super::{range_of, Server};
use crate::analyze::{MarkKind, Ns};
use crate::cite;
use crate::core::Core;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::rc::Rc;

/// At most this many entries in one completion list.
const LIMIT: usize = 100;

/// At most this many missing keys get a quick fix in one code action request.
const FIXED_KEYS: usize = 20;

/// The key set of the document as analysed now (the analysis finished first).
pub(super) fn keyset(s: &mut Core) -> Rc<cite::KeySet> {
    let res = s.resources();
    let defines = s.analysis().0.marks.iter().any(|m| m.kind == MarkKind::Def(Ns::Cite) && !crate::names::built(&m.name));
    s.keyset(&res, defines)
}

impl<H: crate::host::Host> Server<H> {
    /// The entry `key` names in the databases the document reads: its location.
    pub(super) fn entry_location(&mut self, key: &str) -> Option<Value> {
        let ks = keyset(self.core.as_mut()?);
        let s = self.core.as_ref()?;
        let dbs = s.dbs();
        let (i, e) = cite::entry(&ks, &dbs, key)?;
        Some(json!({"uri": self.uri_of(dbs[i].name), "range": range_of(dbs[i].text, e.key_span.start, e.key_span.end)}))
    }

    /// The key of the entry whose head (`@type{key`) holds a request's position in a database.
    pub(super) fn entry_key_at(&mut self, p: &Value) -> Option<String> {
        let file = self.file_of(p["textDocument"]["uri"].as_str()?)?;
        let b = self.core.as_ref()?.bibs().iter().find(|b| b.name == file)?;
        let off = super::offset_of(&b.text, p["position"]["line"].as_u64()?, p["position"]["character"].as_u64()?);
        b.parsed.bib.entries.iter().find(|e| e.span.start <= off && off <= e.key_span.end).map(|e| e.key.clone())
    }

    /// Hover on a citation key (in a citation, a `\bibitem` or an entry's head): the entry as
    /// people read it, with where it is.
    pub(super) fn cite_hover(&mut self, p: &Value) -> Option<Value> {
        let (key, range) = match self.mark_at_request(p) {
            Some((m, idx)) if m.kind.key()?.0 == Ns::Cite => (m.name.clone(), range_of(&idx.files[m.file].1, m.span.start, m.span.end)),
            Some(_) => return None,
            None => (self.entry_key_at(p)?, Value::Null),
        };
        let s = self.core.as_mut()?;
        let ks = keyset(s);
        let md = cite::hover(&ks, &s.dbs(), &key)?;
        let value = if self.markdown { md } else { md.replace(['*', '`'], "") };
        let mut h = json!({"contents": {"kind": if self.markdown { "markdown" } else { "plaintext" }, "value": value}});
        if !range.is_null() {
            h["range"] = range;
        }
        Some(h)
    }

    /// Completion at byte `off` of `text` in a citation argument starting at `arg_start`
    /// (`key_arg_at`): the entries whose key, surname, year or title word starts with what is typed
    /// of the key, best first; keys already in the list are left out.
    pub(super) fn cite_completion(&mut self, text: &str, off: usize, arg_start: usize) -> Option<Value> {
        let from = arg_start + text[arg_start..off].rfind([',', '\n']).map_or(0, |k| k + 1);
        let from = from + (text[from..off].len() - text[from..off].trim_start().len());
        let typed = &text[from..off];
        let to = off + text[off..].find([',', '}', ' ', '\n', '%']).unwrap_or(text.len() - off);
        // The other keys of this argument (up to its end, or the paragraph's).
        let arg_end = crate::labels::group_end(text.as_bytes(), arg_start - 1, b'{', b'}').unwrap_or_else(|| text[off..].find("\n\n").map_or(text.len(), |k| off + k));
        let mut at = arg_start;
        let mut skip: Vec<&str> = vec![];
        for k in text[arg_start..arg_end.max(arg_start)].split(',') {
            if !(at <= off && off <= at + k.len()) {
                skip.push(k.trim());
            }
            at += k.len() + 1;
        }
        let s = self.core.as_mut()?;
        // While the analysis of the last edit is not finished, the key set as it was.
        let ks = match s.keyset_now().filter(|_| s.pending()) {
            Some(ks) => ks,
            None => keyset(s),
        };
        let dbs = s.dbs();
        let (found, total) = cite::candidates(&ks, &dbs, typed, &skip, LIMIT);
        let range = range_of(text, from, to);
        let items: Vec<Value> = found.iter().enumerate().map(|(i, it)| json!({
            "label": it.key, "kind": 18, "sortText": format!("{i:04}"),
            // What is typed first keeps the server's order in clients that filter again; then
            // everything an entry is found by.
            "filterText": format!("{typed} {}", it.search),
            "labelDetails": {"description": it.detail}, "detail": it.detail,
            "textEdit": {"range": range, "newText": it.key}, "data": {"cite": it.key}})).collect();
        let mut items = items;
        // `\bibitem` keys of a thebibliography.
        if !s.pending() {
            let folded = crate::bib::fold(typed);
            let marks = &s.analysis().0.marks;
            let mut seen = std::collections::HashSet::new();
            for m in marks.iter().filter(|m| m.kind == MarkKind::Def(Ns::Cite) && !crate::names::built(&m.name)) {
                if crate::bib::fold(&m.name).contains(&folded) && !skip.contains(&m.name.as_str()) && !ks.keys.contains_key(&m.name) && seen.insert(m.name.clone()) {
                    items.push(json!({"label": m.name, "kind": 18, "sortText": format!("{:04}", items.len()), "filterText": format!("{typed} {}", m.name), "textEdit": {"range": range, "newText": m.name}}));
                }
            }
        }
        Some(json!({"isIncomplete": true, "items": items, "papers": {"note": format!("{total} entries")}}))
    }

    /// Documentation of a citation completion item: the entry.
    pub(super) fn cite_resolve(&mut self, key: &str) -> Option<Value> {
        let s = self.core.as_mut()?;
        let ks = keyset(s);
        let md = cite::hover(&ks, &s.dbs(), key)?;
        Some(json!({"kind": "markdown", "value": md}))
    }

    /// The citation reports for every TeX file (missing keys), as `(start, end, message)` per file
    /// index, and the problems of each database (start, end,
    /// severity, message) per database name.
    #[allow(clippy::type_complexity)]
    pub(super) fn cite_diagnostics(&mut self) -> (HashMap<usize, Vec<(usize, usize, String)>>, Vec<(String, Vec<(usize, usize, u8, String)>)>) {
        let mut out: HashMap<usize, Vec<(usize, usize, String)>> = HashMap::new();
        let typing = self.typing.clone();
        let Some(s) = self.core.as_mut() else { return (out, vec![]) };
        let ks = keyset(s);
        let typing = typing.and_then(|(f, o)| s.file_index(&f).map(|i| (i, o)));
        let marks = &s.analysis_now().0.analysis.marks;
        let dbs = s.dbs();
        for m in cite::missing(marks, &ks, &dbs, typing) {
            out.entry(m.file).or_default().push((m.span.start, m.span.end, m.message));
        }
        let bibs = dbs.iter().enumerate().filter(|(_, d)| d.name.ends_with(".bib")).map(|(i, d)| {
            let list = ks.problems.get(&i).into_iter().flatten().map(|(r, sev, m)| (r.start, r.end, *sev, m.clone())).collect();
            (d.name.to_string(), list)
        }).collect();
        (out, bibs)
    }

    /// Quick fixes for the missing keys in `a..z` of `uri` (whose text is `text`): the key each was
    /// probably meant to be (`cite::near_miss`, for the first `FIXED_KEYS` in the range only, so a
    /// request over a whole file stays cheap). Worked out again here, not taken from the client's
    /// diagnostics.
    pub(super) fn key_fixes(&mut self, uri: &str, text: &str, a: usize, z: usize, p: &Value) -> Vec<Value> {
        let Some(file) = self.file_of(uri) else { return vec![] };
        let Some(s) = self.core.as_mut() else { return vec![] };
        let Some(fi) = s.file_index(&file) else { return vec![] };
        let ks = keyset(s);
        let marks = &s.analysis_now().0.analysis.marks;
        let given: Vec<Value> = p["context"]["diagnostics"].as_array().cloned().unwrap_or_default();
        cite::missing(marks, &ks, &s.dbs(), None).into_iter().filter(|m| m.file == fi && m.span.start <= z && a <= m.span.end).take(FIXED_KEYS).filter_map(|m| {
            let k = cite::near_miss(&ks, &m.key)?;
            let range = range_of(text, m.span.start, m.span.end);
            let diags: Vec<&Value> = given.iter().filter(|d| d["range"] == range).collect();
            Some(json!({"title": format!("Replace with {k}"), "kind": "quickfix", "isPreferred": true, "diagnostics": diags,
                "edit": {"changes": {uri: [{"range": range, "newText": k}]}}}))
        }).collect()
    }
}

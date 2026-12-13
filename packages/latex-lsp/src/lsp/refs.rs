//! Labels and references in the language server: completion of label arguments (by argument type),
//! go to definition, find references, document highlight, hover, the label reports, and rename of
//! labels and of the document's own macros.
//!
//! Every answer is computed from the analysis' marks (`labels.rs`) at the time of the request.

use super::{range_of, token_at, LineIndex, Server};
use crate::analyze::{Mark, MarkKind, Ns, Origin, Status};
use crate::labels::{self, Label};
use crate::names;
use crate::sig::{KeyArg, Kind, Signature};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// At most this many labels in one completion list.
const LIMIT: usize = 200;

/// Labels with what they are on, the marks and the texts, for one state of the analysis.
pub struct Index {
    pub labels: Vec<Label>,
    pub marks: Vec<Mark>,
    pub files: Vec<(String, String)>,
    /// The structure fingerprint (`labels::fingerprint`).
    pub print: u64,
}

/// The command whose argument holds byte `off` of `text`: its name, where the name ends, and where
/// the argument opens (`{` or `[`). Only within about 3,000 bytes and the paragraph.
fn enclosing_arg(text: &str, off: usize) -> Option<(String, usize, usize)> {
    let b = text.as_bytes();
    let lo = off.saturating_sub(3000);
    let (mut braces, mut brackets) = (0i32, 0i32);
    let mut j = off;
    let open = loop {
        if j <= lo {
            return None;
        }
        j -= 1;
        if j > 0 && b[j - 1] == b'\\' && b[j] != b'\\' {
            continue;
        }
        match b[j] {
            b'}' => braces += 1,
            b'{' if braces == 0 => break j,
            b'{' => braces -= 1,
            b']' if braces == 0 => brackets += 1,
            b'[' if braces == 0 && brackets == 0 => break j,
            b'[' if braces == 0 => brackets -= 1,
            b'\n' if text[..j].ends_with('\n') || text[..j].trim_end_matches([' ', '\t']).ends_with('\n') => return None,
            _ => {}
        }
    };
    // Back over the arguments before it to the command.
    let mut k = open;
    loop {
        while k > lo && matches!(b[k - 1], b' ' | b'\t' | b'\n') {
            k -= 1;
        }
        if k <= lo {
            return None;
        }
        match b[k - 1] {
            b'}' | b']' | b')' => {
                let (o, c) = match b[k - 1] {
                    b'}' => (b'{', b'}'),
                    b']' => (b'[', b']'),
                    _ => (b'(', b')'),
                };
                let mut depth = 0;
                let mut q = k - 1;
                loop {
                    if b[q] == c {
                        depth += 1;
                    } else if b[q] == o {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    if q <= lo {
                        return None;
                    }
                    q -= 1;
                }
                k = q;
            }
            b'*' => k -= 1,
            c if c.is_ascii_alphabetic() || c == b'@' => {
                let end = k;
                while k > lo && (b[k - 1].is_ascii_alphabetic() || b[k - 1] == b'@') {
                    k -= 1;
                }
                if k == 0 || b[k - 1] != b'\\' {
                    return None;
                }
                return Some((text[k..end].to_string(), end, open));
            }
            _ => return None,
        }
    }
}

/// Which argument of `sig`, read from `from`, opens at `open` (a repeated argument, `@n`, by its
/// index in `sig`).
fn arg_index(text: &str, from: usize, open: usize, sig: &Signature) -> Option<usize> {
    let b = text.as_bytes();
    let mut i = from;
    let mut k = 0;
    while let Some(a) = sig.args.get(k) {
        k += 1;
        while i < open && matches!(b[i], b' ' | b'\t' | b'\n') {
            i += 1;
        }
        match &a.kind {
            Kind::Repeat(n) => {
                // Again while the next character opens one of the n arguments before.
                let opens = |r: &crate::sig::Arg| match r.kind {
                    Kind::Mandatory => b.get(i) == Some(&b'{'),
                    Kind::Optional { open: o, .. } => b.get(i) == Some(&(o as u8)),
                    _ => false,
                };
                if i <= open && sig.args[k - 1 - n..k - 1].iter().any(opens) {
                    k -= n + 1;
                }
                continue;
            }
            Kind::Flag(c) => {
                if i < open && b[i] as char == *c {
                    i += 1;
                }
            }
            Kind::Optional { open: o, close, .. } => {
                if b.get(i) == Some(&(*o as u8)) {
                    if i == open {
                        return Some(k - 1);
                    }
                    i = labels::group_end(b, i, *o as u8, *close as u8)? + 1;
                }
            }
            Kind::Mandatory | Kind::Delimited { .. } => {
                if i == open {
                    return Some(k - 1);
                }
                if b.get(i) == Some(&b'{') {
                    i = labels::group_end(b, i, b'{', b'}')? + 1;
                } else {
                    i += 1;
                }
            }
            _ => return None,
        }
        if i > open {
            return None;
        }
    }
    None
}

impl<H: crate::host::Host> Server<H> {
    /// The reference argument holding byte `off` of `text` (file `file`): its namespace, the
    /// command's name, the prefix the argument adds (`""` for `\ref`, `"fig:"` for a wrapper), and
    /// where the argument's text starts; `None` when `off` is not in a reference argument.
    pub(super) fn key_arg_at(&mut self, file: &str, text: &str, off: usize) -> Option<(Ns, String, String, usize)> {
        let line = text[..off].rfind('\n').map_or(0, |k| k + 1);
        if !names::comments(&text[line..off]).is_empty() {
            return None;
        }
        let (cmd, end, open) = enclosing_arg(text, off)?;
        let f = self.core.as_ref()?.file_index(file)?;
        let def = self.core.as_mut()?.def_at(f, end - cmd.len() - 1, &cmd)?;
        let sig = def.sig?;
        let k = arg_index(text, end, open, &sig)?;
        match sig.args[k].ty.key()? {
            KeyArg { ns, def: false, prefix } => Some((ns, cmd, prefix.to_string(), open + 1)),
            _ => None,
        }
    }

    /// The labels of the document with what they are on, the marks and the texts, worked out once
    /// per analysis (`handle` drops it when a message may change the analysis).
    pub(super) fn label_index(&mut self) -> Option<Rc<Index>> {
        if let Some(i) = &self.index {
            return Some(i.clone());
        }
        let s = self.core.as_mut()?;
        let (a, files) = s.analysis();
        let i = Rc::new(Index { labels: labels::labels(files, &a.marks), marks: a.marks.clone(), files: files.to_vec(), print: labels::fingerprint(files, a) });
        self.index = Some(i.clone());
        Some(i)
    }

    /// Completion at byte `off` of `text` (file `file`) in a label argument of `\cmd` that adds
    /// `prefix` and starts at `arg_start` (`key_arg_at`): the labels with the prefix, the prefix
    /// left out.
    pub(super) fn label_completion(&mut self, file: &str, text: &str, off: usize, cmd: &str, prefix: &str, arg_start: usize) -> Option<Value> {
        let prefix = prefix.to_string();
        let key_start = arg_start + text[arg_start..off].rfind(',').map_or(0, |j| j + 1);
        let key_start = key_start + (text[key_start..off].len() - text[key_start..off].trim_start().len());
        let typed = &text[key_start..off];
        let f = self.core.as_ref()?.file_index(file)?;
        // The index as it stands: completion does not wait for the analysis of the last edit.
        let idx = if self.core.as_ref()?.pending() {
            let (run, files) = self.core.as_ref()?.analysis_now();
            let marks: Vec<Mark> = run.marks_now().into_iter().cloned().collect();
            Rc::new(Index { labels: labels::labels(files, &marks), marks, files: vec![], print: 0 })
        } else {
            self.label_index()?
        };
        let cur = idx.marks.iter().rposition(|m| m.file == f && m.span.start <= off).or_else(|| idx.marks.iter().position(|m| m.file == f)).unwrap_or(0);
        let all = &idx.labels;
        let eq_first = cmd == "eqref";
        let mut seen = HashSet::new();
        let mut rows: Vec<(String, &Label)> = vec![];
        for l in all {
            if l.built || !l.name.starts_with(&prefix) || !seen.insert(l.name.as_str()) {
                continue;
            }
            rows.push((l.name[prefix.len()..].to_string(), l));
        }
        let range = range_of(text, key_start, off);
        // The best `LIMIT` of those that hold what is typed; the client asks again as it grows.
        let lower = typed.to_lowercase();
        let mut extra = self.aux_only_labels(&prefix, &seen);
        extra.retain(|(n, _)| lower.is_empty() || n.to_lowercase().contains(&lower));
        let mut rows: Vec<(String, &Label, (u8, usize))> = rows.into_iter().filter(|(n, _)| lower.is_empty() || n.to_lowercase().contains(&lower)).map(|(n, l)| {
            let rank = (!n.starts_with(typed)) as u8 * 2 + (eq_first && l.kind != "Equation") as u8;
            (n, l, (rank, l.order.abs_diff(cur)))
        }).collect();
        rows.sort_unstable_by_key(|r| r.2);
        let cut = rows.len() + extra.len() > LIMIT;
        rows.truncate(LIMIT);
        extra.truncate(LIMIT - rows.len());
        let mut items: Vec<Value> = rows.iter().map(|(n, l, sort)| {
            let what = match (l.kind.as_str(), l.title.as_str()) {
                ("", "") => String::new(),
                ("", t) => t.to_string(),
                (k, "") => k.to_string(),
                (k, t) => format!("{k} · {t}"),
            };
            json!({"label": n, "kind": 18, "labelDetails": {"description": what}, "detail": what, "sortText": format!("{}{:08}", sort.0, sort.1), "filterText": n,
                "textEdit": {"range": range, "newText": n}})
        }).collect();
        for (n, what) in extra {
            items.push(json!({"label": n, "kind": 18, "labelDetails": {"description": what}, "detail": what, "sortText": format!("3{n}"), "filterText": n,
                "textEdit": {"range": range, "newText": n}}));
        }
        Some(json!({"isIncomplete": cut, "items": items}))
    }

    /// The label or reference key at a request's position: the mark and the file's index.
    pub(super) fn mark_at_request(&mut self, p: &Value) -> Option<(Mark, Rc<Index>)> {
        let (file, _, off, _, _) = self.at(p)?;
        let f = self.core.as_ref()?.file_index(&file)?;
        let idx = self.label_index()?;
        let m = names::mark_at(&idx.marks, f, off)?.clone();
        Some((m, idx))
    }

    fn location(&self, files: &[(String, String)], file: usize, span: &std::ops::Range<usize>) -> Value {
        json!({"uri": self.uri_of(&files[file].0), "range": range_of(&files[file].1, span.start, span.end)})
    }

    /// Go to definition on a key: every definition of that name in its namespace (a citation key's
    /// entry in the databases first).
    pub(super) fn key_definition(&mut self, p: &Value) -> Option<Value> {
        let (m, idx) = self.mark_at_request(p)?;
        let (ns, _) = m.kind.key()?;
        let (marks, files) = (&idx.marks, &idx.files);
        let mut locs: Vec<Value> = if ns == Ns::Cite { self.entry_location(&m.name).into_iter().collect() } else { vec![] };
        locs.extend(marks.iter().filter(|x| x.kind == MarkKind::Def(ns) && x.name == m.name && !x.span.is_empty()).map(|x| self.location(files, x.file, &x.span)));
        Some(if locs.is_empty() { Value::Null } else { Value::Array(locs) })
    }

    /// Find references on a definition or reference key: every reference to the name in its
    /// namespace, per key, in the files the main file reaches (comments are not read); the
    /// definitions too when asked.
    pub(super) fn key_references(&mut self, p: &Value) -> Value {
        let decl = p["context"]["includeDeclaration"].as_bool().unwrap_or(true);
        // On an entry's key in a database: the citations of that key.
        let (name, ns) = match self.mark_at_request(p) {
            Some((m, _)) => match m.kind.key() {
                Some((ns, _)) => (m.name, ns),
                None => return Value::Null,
            },
            None => match self.entry_key_at(p) {
                Some(k) => (k, Ns::Cite),
                None => return Value::Null,
            },
        };
        let Some(idx) = self.label_index() else { return Value::Null };
        let (marks, files) = (&idx.marks, &idx.files);
        let mut out = if ns == Ns::Cite && decl { self.entry_location(&name).into_iter().collect() } else { vec![] };
        let mut idx: HashMap<usize, LineIndex> = HashMap::new();
        for x in marks.iter().filter(|x| x.name == name && !x.span.is_empty() && (x.kind == MarkKind::Ref(ns) || (decl && x.kind == MarkKind::Def(ns)))) {
            let li = idx.entry(x.file).or_insert_with(|| LineIndex::new(&files[x.file].1));
            out.push(json!({"uri": self.uri_of(&files[x.file].0), "range": li.range(x.span.start, x.span.end)}));
        }
        Value::Array(out)
    }

    /// Document highlight: the name's definitions (write) and references (read) in this file.
    pub(super) fn key_highlight(&mut self, p: &Value) -> Value {
        let Some((m, idx)) = self.mark_at_request(p) else { return Value::Null };
        let Some((ns, _)) = m.kind.key() else { return Value::Null };
        let (marks, files) = (&idx.marks, &idx.files);
        let text = &files[m.file].1;
        let li = LineIndex::new(text);
        Value::Array(marks.iter().filter(|x| x.file == m.file && x.name == m.name && x.kind.key().is_some_and(|k| k.0 == ns))
            .map(|x| json!({"range": li.range(x.span.start, x.span.end), "kind": if x.kind == MarkKind::Def(ns) { 3 } else { 2 }})).collect())
    }

    /// Hover on a label key: what the label is on, and its number when it is known to be current.
    pub(super) fn label_hover(&mut self, p: &Value) -> Option<Value> {
        let (m, idx) = self.mark_at_request(p)?;
        if m.kind.key()?.0 != Ns::Label {
            return None;
        }
        let (labels, files) = (&idx.labels, &idx.files);
        let text = &files[m.file].1;
        // Numbers only for labels a `\\label` of the source defines: what changes the number of a
        // label only the `.aux` has (a line number, a listing's) is not in the fingerprint.
        let l = labels.iter().find(|l| l.name == m.name && !l.built)?;
        let mut lines = vec![];
        let head = self.label_number(&m.name).unwrap_or_else(|| l.kind.clone());
        lines.push(if head.is_empty() { format!("`{}`", l.name) } else { format!("**{head}** `{}`", l.name) });
        if !l.title.is_empty() {
            lines.push(if l.kind == "Equation" { format!("```latex\n{}\n```", l.title) } else { l.title.clone() });
        }
        lines.push(format!("{}:{}", files[l.file].0, crate::lex::line_of(&files[l.file].1, l.span.start) + 1));
        let value = lines.join("\n\n");
        let value = if self.markdown { value } else { value.replace(['`', '*'], "") };
        Some(json!({"contents": {"kind": if self.markdown { "markdown" } else { "plaintext" }, "value": value}, "range": range_of(text, m.span.start, m.span.end)}))
    }

    /// The label reports for every file: undefined references and duplicate labels, as warnings
    /// (LaTeX warns on both and still typesets). `(start, end, message)` per file index. Worked
    /// out from the marks alone: no texts, no titles.
    pub(super) fn label_diagnostics(&mut self) -> HashMap<usize, Vec<(usize, usize, String)>> {
        let mut out: HashMap<usize, Vec<(usize, usize, String)>> = HashMap::new();
        let undefined = self.undefined_labels().unwrap_or_default();
        let Some(s) = self.core.as_mut() else { return out };
        let marks = &s.analysis().0.marks;
        for m in names::duplicates(marks, Ns::Label) {
            out.entry(m.file).or_default().push((m.span.start, m.span.end, format!("Label `{}' multiply defined", m.name)));
        }
        if !undefined.is_empty() {
            let built = names::built_prefixes(marks, Ns::Label);
            for m in marks.iter().filter(|m| m.kind == MarkKind::Ref(Ns::Label) && m.sure && undefined.contains(&m.name)) {
                if built.iter().any(|b| m.name.starts_with(b)) {
                    continue;
                }
                out.entry(m.file).or_default().push((m.span.start, m.span.end, format!("Reference `{}' undefined", m.name)));
            }
        }
        out
    }
}

// ----- rename -----

/// A rename's answer: the edit, or why there is none.
pub(super) type Renamed = Result<Value, String>;

impl<H: crate::host::Host> Server<H> {
    /// `textDocument/prepareRename`: the range a rename at this position changes, with its text,
    /// or why the name there cannot be renamed.
    pub(super) fn prepare_rename(&mut self, p: &Value) -> Renamed {
        if let Some((m, idx)) = self.mark_at_request(p) {
            Self::key_rename_check(&m, &idx.marks)?;
            let text = &idx.files[m.file].1;
            return Ok(json!({"range": range_of(text, m.span.start, m.span.end), "placeholder": &text[m.span.clone()]}));
        }
        let (f, name, cs) = self.macro_at(p).ok_or("nothing to rename here")?;
        let bind = self.macro_binding(f, &name, cs.start)?;
        self.macro_uses(&name, bind)?;
        let idx = self.label_index().ok_or("no project")?;
        Ok(json!({"range": range_of(&idx.files[f].1, cs.start + 1, cs.end), "placeholder": name}))
    }

    /// The namespace of the name at `m`, when a rename of it can be exact: not a name built by
    /// macros, not one a built name may equal, and one a definition in the source makes.
    fn key_rename_check(m: &Mark, marks: &[Mark]) -> Result<Ns, String> {
        let (ns, _) = m.kind.key().ok_or("nothing to rename here")?;
        if ns == Ns::Cite {
            // The key is defined in a database too, which the rename would have to change exactly.
            return Err("citation keys are renamed in their database".into());
        }
        if names::built(&m.name) {
            return Err(format!("`{}` is built by macros", m.name));
        }
        if names::built_prefixes(marks, ns).iter().any(|b| m.name.starts_with(b)) {
            return Err(format!("a name built by macros may be `{}`", m.name));
        }
        if !marks.iter().any(|x| x.kind == MarkKind::Def(ns) && x.name == m.name) {
            let def = match ns {
                Ns::Label => "\\label",
                Ns::Cite => "\\bibitem",
            };
            return Err(format!("no {def} of the source defines `{}`", m.name));
        }
        Ok(ns)
    }

    /// `textDocument/rename`: one workspace edit over every file, or a refusal; never part of one.
    pub(super) fn rename(&mut self, p: &Value) -> Renamed {
        let new = p["newName"].as_str().unwrap_or("").to_string();
        if let Some((m, idx)) = self.mark_at_request(p) {
            let (marks, files) = (&idx.marks, &idx.files);
            let ns = Self::key_rename_check(&m, marks)?;
            // The new name is what is written at this place: a wrapper's prefix comes with it.
            let prefix = &m.name[..m.name.len() - (m.span.end - m.span.start)];
            let full = format!("{prefix}{new}");
            if !names::valid(ns, &new) {
                return Err(format!("`{new}` cannot be a name here"));
            }
            if full == m.name {
                return Err("the name is the same".into());
            }
            if marks.iter().any(|x| x.kind == MarkKind::Def(ns) && x.name == full) || self.compiled_has(ns, &full) {
                return Err(format!("`{full}` exists already"));
            }
            if names::built_prefixes(marks, ns).iter().any(|b| full.starts_with(b)) {
                return Err(format!("a name built by macros may be `{full}`"));
            }
            let mut edits: Vec<(usize, std::ops::Range<usize>, String, bool)> = vec![];
            for x in marks.iter().filter(|x| x.name == m.name && x.kind.key().is_some_and(|k| k.0 == ns)) {
                let q = &x.name[..x.name.len() - (x.span.end - x.span.start)];
                let Some(rest) = full.strip_prefix(q) else {
                    let by = enclosing_arg(&files[x.file].1, x.span.start).map_or(String::new(), |c| c.0);
                    return Err(format!("\\{by} adds `{q}`, which `{full}` does not start with"));
                };
                edits.push((x.file, x.span.clone(), rest.to_string(), false));
            }
            // Exact or refused: the name written where no mark was read (an alias of `\\ref`, a
            // command without a contract), or what a wrapper of the document writes of it in any
            // group not read with its type (`\\thmref{x}` for `thm:x`, where the snapshot hides the
            // wrapper's arguments; `{x}` after an alias of the wrapper), would be left behind.
            // Arguments read as something else than a key-value list (verbatim, a citation, a file)
            // cannot hold a label's name.
            let mut written: Vec<(bool, &str)> = vec![(false, m.name.as_str())];
            let s = self.core.as_mut().ok_or("no project")?;
            let a = s.analysis().0;
            let other: Vec<(usize, std::ops::Range<usize>)> = a.regions.iter().filter(|r| !matches!(r.lang, crate::sig::Ty::Keys(_))).map(|r| (r.file, r.span.clone())).chain(a.typed.iter().cloned()).collect();
            for d in &a.defs {
                for a in d.sig.iter().flat_map(|s| &s.args) {
                    if let Some(rest) = a.ty.key().filter(|k| k.ns == ns && !k.prefix.is_empty()).and_then(|k| m.name.strip_prefix(k.prefix)) {
                        written.push((true, rest));
                    }
                }
            }
            for f in self.reached_files() {
                let read: Vec<_> = marks.iter().filter(|x| x.file == f && x.kind.key().is_some()).map(|x| x.span.clone()).chain(other.iter().filter(|r| r.0 == f).map(|r| r.1.clone())).collect();
                if let Some(at) = written.iter().find_map(|&(part, w)| names::stray(&files[f].1, w, part, &read)) {
                    return Err(format!("`{}` may be written at {}:{} where no reference is read", m.name, files[f].0, crate::lex::line_of(&files[f].1, at) + 1));
                }
            }
            // References and labels in comments: only when the client lets the writer confirm them.
            if self.annotations {
                let mut cmds: HashMap<String, String> = HashMap::new();
                for x in marks.iter().filter(|x| x.kind.key().is_some_and(|k| k.0 == ns)) {
                    let Some((by, ..)) = enclosing_arg(&files[x.file].1, x.span.start) else { continue };
                    cmds.entry(by).or_insert_with(|| x.name[..x.name.len() - (x.span.end - x.span.start)].to_string());
                }
                let reached: HashSet<usize> = self.reached_files();
                for f in reached {
                    for (cmd, q) in &cmds {
                        let (Some(key), Some(rest)) = (m.name.strip_prefix(q.as_str()), full.strip_prefix(q.as_str())) else { continue };
                        for r in names::in_comments(&files[f].1, std::slice::from_ref(cmd), key) {
                            edits.push((f, r, rest.to_string(), true));
                        }
                    }
                }
            }
            return Ok(self.workspace_edit(files, edits));
        }
        let (f, name, cs) = self.macro_at(p).ok_or("nothing to rename here")?;
        let new = new.trim_start_matches('\\').to_string();
        let bind = self.macro_binding(f, &name, cs.start)?;
        let (sites, files) = self.macro_uses(&name, bind)?;
        let at_ok = name.contains('@');
        if new.is_empty() || !new.chars().all(|c| c.is_ascii_alphabetic() || (at_ok && c == '@')) {
            return Err(format!("\\{new} is not one control word under the catcodes where \\{name} is used"));
        }
        let s = self.core.as_mut().ok_or("no project")?;
        let defined = s.outside_name(&new) || s.in_snapshot(&new) || {
            let (a, _) = s.analysis();
            a.defs.iter().any(|d| d.name == new) || a.uses.iter().any(|u| u.name == new && !u.env)
        };
        if defined {
            return Err(format!("\\{new} exists already"));
        }
        let edits = sites.into_iter().map(|(file, span)| (file, span.start + 1..span.end, new.clone(), false)).collect();
        Ok(self.workspace_edit(&files, edits))
    }

    fn workspace_edit(&self, files: &[(String, String)], mut edits: Vec<(usize, std::ops::Range<usize>, String, bool)>) -> Value {
        edits.sort_by_key(|e| (e.0, e.1.start));
        edits.dedup_by_key(|e| (e.0, e.1.start));
        let mut by_file: Vec<(usize, Vec<Value>)> = vec![];
        for (f, span, text, comment) in edits {
            let mut e = json!({"range": range_of(&files[f].1, span.start, span.end), "newText": text});
            if comment {
                e["annotationId"] = json!("comments");
            }
            match by_file.last_mut() {
                Some((g, v)) if *g == f => v.push(e),
                _ => by_file.push((f, vec![e])),
            }
        }
        if self.document_changes {
            let changes: Vec<Value> = by_file.into_iter().map(|(f, es)| {
                let uri = self.uri_of(&files[f].0);
                json!({"textDocument": {"uri": uri, "version": self.versions.get(&files[f].0)}, "edits": es})
            }).collect();
            let mut w = json!({"documentChanges": changes});
            if self.annotations {
                w["changeAnnotations"] = json!({"comments": {"label": "in comments", "needsConfirmation": true}});
            }
            w
        } else {
            let changes: serde_json::Map<String, Value> = by_file.into_iter().map(|(f, es)| (self.uri_of(&files[f].0), Value::Array(es))).collect();
            json!({"changes": changes})
        }
    }

    fn reached_files(&mut self) -> HashSet<usize> {
        let Some(s) = self.core.as_mut() else { return HashSet::new() };
        let (a, _) = s.analysis();
        a.uses.iter().map(|u| u.file).chain(a.marks.iter().map(|m| m.file)).collect()
    }

    /// The control sequence at a request's position: (file index, name, span with the backslash).
    fn macro_at(&mut self, p: &Value) -> Option<(usize, String, std::ops::Range<usize>)> {
        let (file, _, off, line, col) = self.at(p)?;
        let (name, env, a, z) = token_at(&line, col)?;
        if env {
            return None;
        }
        let f = self.core.as_ref()?.file_index(&file)?;
        Some((f, name, off - col + a..off - col + z))
    }

    /// The definition a rename of `\name` at `at` of file `f` is about: (file, start) of the
    /// definition's origin. The definition itself, or the one the use there is bound to; only the
    /// document's own definitions are renamed.
    fn macro_binding(&mut self, f: usize, name: &str, at: usize) -> Result<(usize, usize), String> {
        let s = self.core.as_mut().ok_or("no project")?;
        if s.outside_name(name) {
            return Err(format!("\\{name} comes from a package or the engine"));
        }
        let (a, files) = s.analysis();
        // On the name in its definition.
        for d in a.defs.iter().filter(|d| d.name == name && !d.env) {
            if name_site(&files[d.file].1, d.span.start, name) == Some(at) && d.file == f {
                return Ok((d.file, d.span.start));
            }
        }
        match s.def_at(f, at, name).map(|d| d.origin) {
            Some(Origin::Source { file, span }) => Ok((file, span.start)),
            Some(_) => Err(format!("\\{name} comes from a package or the engine")),
            None => Err(format!("\\{name} is not defined here")),
        }
    }

    /// Every place a rename of the definition `bind` of `\name` changes: the name in the definition
    /// and every use bound to it. Refuses what it cannot change exactly.
    #[allow(clippy::type_complexity)]
    fn macro_uses(&mut self, name: &str, bind: (usize, usize)) -> Result<(Vec<(usize, std::ops::Range<usize>)>, Vec<(String, String)>), String> {
        let s = self.core.as_mut().ok_or("no project")?;
        let (a, files) = s.analysis();
        let files = files.to_vec();
        let defs: Vec<_> = a.defs.iter().filter(|d| d.name == name && !d.env).cloned().collect();
        let uses: Vec<_> = a.uses.iter().filter(|u| u.name == name && !u.env).cloned().collect();
        let at = |f: usize, p: usize| format!("{}:{}", files[f].0, crate::lex::line_of(&files[f].1, p) + 1);
        if let Some(u) = uses.iter().find(|u| u.deferred) {
            return Err(format!("\\{name} is used inside a definition at {}", at(u.file, u.span.start)));
        }
        for (f, (_, text)) in files.iter().enumerate() {
            if in_csname(text, name) {
                return Err(format!("\\{name} is named in \\csname or \\@namedef in {}", at(f, 0).split(':').next().unwrap_or("")));
            }
        }
        let k = defs.iter().position(|d| (d.file, d.span.start) == bind).ok_or("the definition was not found")?;
        if let Some(d) = defs[..k].first() {
            return Err(format!("\\{name} is defined before, at {}", at(d.file, d.span.start)));
        }
        if let Some(d) = defs[k + 1..].iter().find(|d| files[d.file].1[d.span.start..].starts_with("\\renew")) {
            return Err(format!("\\renewcommand at {} needs \\{name}", at(d.file, d.span.start)));
        }
        let site = name_site(&files[bind.0].1, bind.1, name).ok_or("the definition's name was not found")?;
        let mut out = vec![(bind.0, site..site + 1 + name.len())];
        for u in &uses {
            if u.span.start == site && u.file == bind.0 {
                continue;
            }
            let d = if defs.len() == 1 && u.status == Status::Defined(crate::analyze::Certainty::Definite) {
                Some(Origin::Source { file: bind.0, span: bind.1..bind.1 })
            } else {
                s.def_at(u.file, u.span.start, name).map(|d| {
                    if d.certainty == crate::analyze::Certainty::Possible { Origin::Primitive } else { d.origin }
                })
            };
            match d {
                Some(Origin::Source { file, span }) if (file, span.start) == bind => out.push((u.file, u.span.clone())),
                Some(Origin::Source { .. }) | None => {}
                Some(_) => return Err(format!("\\{name} at {} may be bound to it on some paths only", at(u.file, u.span.start))),
            }
        }
        Ok((out, files))
    }
}

/// Where `\name` is written in the definition starting at `start`: the backslash's position.
fn name_site(text: &str, start: usize, name: &str) -> Option<usize> {
    let pat = format!("\\{name}");
    let window = &text[start..crate::lex::floor(text, start + 300)];
    let mut from = 0;
    while let Some(k) = window[from..].find(&pat) {
        let at = from + k;
        let after = window[at + pat.len()..].chars().next();
        if !after.is_some_and(|c| c.is_ascii_alphabetic() || (c == '@' && name.contains('@'))) {
            return Some(start + at);
        }
        from = at + 1;
    }
    None
}

/// `text` names `name` without its backslash where TeX makes a name from characters:
/// `\csname name\endcsname`, `\@namedef{name}`, `\@nameuse{name}`, `\@ifundefined{name}`.
fn in_csname(text: &str, name: &str) -> bool {
    let word = |s: &str| s.split(|c: char| !(c.is_ascii_alphabetic() || c == '@')).any(|w| w == name);
    let mut from = 0;
    while let Some(k) = text[from..].find("\\csname") {
        let a = from + k + 7;
        let z = text[a..].find("\\endcsname").map_or(text.len(), |j| a + j);
        if word(&text[a..crate::lex::floor(text, z.min(a + 200))]) {
            return true;
        }
        from = a;
    }
    for cmd in ["\\@namedef{", "\\@nameuse{", "\\@ifundefined{", "\\@namelet{", "\\ifcsname", "\\cs_new", "\\NewCommandCopy"] {
        let mut from = 0;
        while let Some(k) = text[from..].find(cmd) {
            let a = from + k + cmd.len();
            if word(text[a..crate::lex::floor(text, a + 100)].split('}').next().unwrap_or("")) {
                return true;
            }
            from = a;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finds_the_argument() {
        let t = "see \\crefrange{a}{b";
        let (c, end, open) = enclosing_arg(t, t.len()).unwrap();
        assert_eq!((c.as_str(), end, open), ("crefrange", 14, 17));
        let sig = crate::sig::parse("s m:label-ref m:label-ref").unwrap();
        assert_eq!(arg_index(t, end, open, &sig), Some(2));
        let t = "\\cref*{a,";
        let (c, end, open) = enclosing_arg(t, t.len()).unwrap();
        assert_eq!(arg_index(t, end, open, &sig), Some(1));
        assert_eq!(c, "cref");
        assert!(enclosing_arg("plain text", 5).is_none());
        assert!(in_csname("\\expandafter\\def\\csname method\\endcsname{}", "method"));
        assert!(!in_csname("\\csname methodname\\endcsname", "method"));
    }
}

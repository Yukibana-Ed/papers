//! Quick fixes for the problems the editor shows: a build's (TeX's errors and warnings, which the
//! server does not compute) and this server's own (keys in no database). A problem that names an
//! unknown command, environment or citation key gets the nearest name that exists where it is
//! written (`keys::closest`, `cite::near_miss`) in its place.
//!
//! The problems come from the client, in `context.diagnostics` of `textDocument/codeAction`: what
//! is unknown is read from the message, in the build's readable words (`Unknown command \x`) or in
//! TeX's own (`LaTeX Error: Environment x undefined.`), and the name is looked for on the lines of
//! the problem's range, where a build places it.

use super::{offset_of, range_of, Server};
use crate::analyze::{MarkKind, Ns};
use serde_json::{json, Value};

/// At most this many problems get a quick fix in one request, so that a request over a whole file
/// stays cheap.
const FIXED: usize = 20;

/// What a problem says is unknown.
#[derive(Debug, PartialEq)]
enum Unknown {
    Command(String),
    Environment(String),
    Citation(String),
}

/// The unknown name in a problem's `message`: `Unknown command \x`, `Unknown environment x`,
/// `Undefined citation x` (a build's readable words), `LaTeX Error: Environment x undefined`,
/// "Citation `x' on page n undefined" (TeX's), `x is not in refs.bib` (this server's). `None` for
/// any other message, and for a name that is not one word.
fn unknown(message: &str) -> Option<Unknown> {
    let m = message.trim().trim_end_matches('.');
    let word = |s: &str| Some(s.to_string()).filter(|w| !w.is_empty() && !w.contains(char::is_whitespace));
    if let Some(n) = m.strip_prefix("Unknown command \\") {
        return word(n).map(Unknown::Command);
    }
    if let Some(n) = m.strip_prefix("Unknown environment ").or_else(|| m.strip_prefix("LaTeX Error: Environment ").and_then(|r| r.strip_suffix(" undefined"))) {
        return word(n).map(Unknown::Environment);
    }
    if let Some(n) = m.strip_prefix("Undefined citation ") {
        return word(n).map(Unknown::Citation);
    }
    if let Some((_, rest)) = m.split_once("Citation `") {
        return word(rest.split_once('\'')?.0).map(Unknown::Citation);
    }
    word(m.split_once(" is not in ")?.0).map(Unknown::Citation)
}

/// The byte offsets in `text[a..z]` where `pat` starts and is not followed by a letter (a control
/// word goes on while letters do).
fn occurrences(text: &str, a: usize, z: usize, pat: &str) -> Vec<usize> {
    let word = pat.ends_with(|c: char| c.is_ascii_alphabetic() || c == '@');
    text[a..z].match_indices(pat).map(|(i, _)| a + i).filter(|&i| !word || !text[i + pat.len()..].starts_with(|c: char| c.is_ascii_alphabetic() || c == '@')).collect()
}

impl<H: crate::host::Host> Server<H> {
    /// The quick fixes for the problems in `p`'s `context.diagnostics` (the first `FIXED`) in the
    /// file at `uri`, whose text is `text`. A fix replaces the unknown name wherever it is written
    /// on the problem's lines (an environment's name also in the first `\end` of it after the last),
    /// and names the problem it fixes. None for a name that is not written there, or that has no
    /// one nearest name.
    pub(super) fn quick_fixes(&mut self, uri: &str, text: &str, p: &Value) -> Vec<Value> {
        let Some(file) = self.file_of(uri) else { return vec![] };
        let mut out = vec![];
        for d in p["context"]["diagnostics"].as_array().into_iter().flatten().take(FIXED) {
            let Some(what) = d["message"].as_str().and_then(unknown) else { continue };
            let r = &d["range"];
            let a = offset_of(text, r["start"]["line"].as_u64().unwrap_or(0), 0);
            let z = offset_of(text, r["end"]["line"].as_u64().unwrap_or(0), u64::MAX);
            let Some((new, edits)) = self.fix(&file, text, a, z, &what) else { continue };
            let edits: Vec<Value> = edits.into_iter().map(|(s, e)| json!({"range": range_of(text, s, e), "newText": new})).collect();
            let title = if matches!(what, Unknown::Command(_)) { format!("Replace with \\{new}") } else { format!("Replace with {new}") };
            out.push(json!({"title": title, "kind": "quickfix", "isPreferred": true, "diagnostics": [d], "edit": {"changes": {uri: edits}}}));
        }
        out
    }

    /// The name nearest to `what` and the byte ranges of `text` (of `file`) to write it in, for an
    /// unknown name written in `a..z`.
    fn fix(&mut self, file: &str, text: &str, a: usize, z: usize, what: &Unknown) -> Option<(String, Vec<(usize, usize)>)> {
        match what {
            Unknown::Command(n) => {
                let at = occurrences(text, a, z, &format!("\\{n}"));
                let names = self.core.as_mut()?.names_at(file, *at.first()?, false)?;
                let new = crate::keys::closest(n, names.iter().map(String::as_str).filter(|c| c != n))?.to_string();
                Some((new, at.into_iter().map(|i| (i + 1, i + 1 + n.len())).collect()))
            }
            Unknown::Environment(n) => {
                let at = occurrences(text, a, z, &format!("\\begin{{{n}}}"));
                let first = *at.first()?;
                let names = self.core.as_mut()?.names_at(file, first, true)?;
                let new = crate::keys::closest(n, names.iter().map(String::as_str).filter(|c| c != n))?.to_string();
                let mut edits: Vec<(usize, usize)> = at.iter().map(|&i| (i + 7, i + 7 + n.len())).collect();
                let end = format!("\\end{{{n}}}");
                let after = at.last().map_or(z, |&i| i + 7 + n.len());
                if let Some(e) = text[after..].find(&end).map(|k| after + k) {
                    edits.push((e + 5, e + 5 + n.len()));
                }
                Some((new, edits))
            }
            Unknown::Citation(k) => {
                let s = self.core.as_mut()?;
                let f = s.file_index(file)?;
                let ks = super::cite::keyset(s);
                let new = crate::cite::near_miss(&ks, k)?;
                let marks = &s.analysis_now().0.analysis.marks;
                let edits: Vec<(usize, usize)> = marks.iter().filter(|m| m.kind == MarkKind::Ref(Ns::Cite) && m.file == f && &m.name == k && a <= m.span.start && m.span.end <= z).map(|m| (m.span.start, m.span.end)).collect();
                (!edits.is_empty()).then_some((new, edits))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_is_unknown_from_the_message() {
        assert_eq!(unknown("Unknown command \\secton"), Some(Unknown::Command("secton".into())));
        assert_eq!(unknown("Unknown environment figur"), Some(Unknown::Environment("figur".into())));
        assert_eq!(unknown("LaTeX Error: Environment figur undefined."), Some(Unknown::Environment("figur".into())));
        assert_eq!(unknown("Undefined citation smith2019"), Some(Unknown::Citation("smith2019".into())));
        assert_eq!(unknown("Citation `smith2019' on page 1 undefined"), Some(Unknown::Citation("smith2019".into())));
        assert_eq!(unknown("Package natbib Warning: Citation `smith2019' on page 1 undefined on input line 4."), Some(Unknown::Citation("smith2019".into())));
        assert_eq!(unknown("smith2019 is not in refs.bib"), Some(Unknown::Citation("smith2019".into())));
        assert_eq!(unknown("Unknown command"), None);
        assert_eq!(unknown("Missing $ inserted."), None);
        assert_eq!(unknown("An extra }"), None);
    }

    /// The build's problems, as the editor sends them with `textDocument/codeAction` (whole lines),
    /// get the nearest name that exists there; a problem with no near name, or of another kind, gets none.
    #[test]
    fn the_builds_problems_get_the_nearest_name() {
        let main = "\\documentclass{article}\n\\begin{document}\n\\secton{A} \\secton{B}\n\\begin{figur}x\\end{figur}\n\\cite{Smitt2019} \\cite{zzzzzz}\n\\bibliography{refs}\n\\end{document}\n";
        let files = json!([["main.tex", main], ["refs.bib", "@article{Smith2019, title={T}}\n"]]);
        let mut srv = super::super::tests_refs::server_with(files);
        let fix = |srv: &mut super::super::tests_refs::Server, line: u64, message: &str| {
            let d = json!({"range": {"start": {"line": line, "character": 0}, "end": {"line": line, "character": 30}}, "message": message, "source": "tex"});
            let r = srv.handle(&json!({"jsonrpc": "2.0", "id": 5, "method": "textDocument/codeAction", "params": {"textDocument": {"uri": "file:///w/main.tex"},
                "range": {"start": {"line": line, "character": 0}, "end": {"line": line, "character": 0}}, "context": {"diagnostics": [d]}}}));
            r.into_iter().find(|m| m["id"] == 5).unwrap()["result"].as_array().cloned().unwrap_or_default().into_iter().filter(|a| a["kind"] == "quickfix").collect::<Vec<Value>>()
        };
        let edits = |a: &Value| a["edit"]["changes"]["file:///w/main.tex"].as_array().unwrap().iter().map(|e| (e["range"]["start"]["character"].as_u64().unwrap(), e["newText"].as_str().unwrap().to_string())).collect::<Vec<_>>();
        let a = fix(&mut srv, 2, "Unknown command \\secton");
        assert_eq!(a[0]["title"], "Replace with \\section");
        assert_eq!(edits(&a[0]), [(1, "section".to_string()), (12, "section".to_string())]);
        assert_eq!(a[0]["diagnostics"][0]["message"], "Unknown command \\secton");
        let a = fix(&mut srv, 3, "LaTeX Error: Environment figur undefined.");
        assert_eq!(a[0]["title"], "Replace with figure");
        assert_eq!(edits(&a[0]), [(7, "figure".to_string()), (19, "figure".to_string())]);
        let a = fix(&mut srv, 4, "Undefined citation Smitt2019");
        assert_eq!(a[0]["title"], "Replace with Smith2019");
        assert_eq!(edits(&a[0]), [(6, "Smith2019".to_string())]);
        assert!(fix(&mut srv, 4, "Undefined citation zzzzzz").is_empty());
        assert!(fix(&mut srv, 2, "Overfull \\hbox (1.0pt too wide)").is_empty());
    }

    #[test]
    fn finds_a_control_word_only_where_it_ends() {
        let t = "\\secton{a} \\sectonx \\secton";
        assert_eq!(occurrences(t, 0, t.len(), "\\secton"), [0, 20]);
    }
}

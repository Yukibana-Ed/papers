//! Labels and references over the analysis' marks: what each label is on (kind and title), where
//! it is referred to, the document's structure fingerprint, and the reports about labels.
//!
//! Everything here is a function of the marks (in reading order, across the files the main file
//! reaches) and the texts: nothing is kept between requests, so nothing can go stale.

use crate::analyze::{Mark, MarkKind, Ns};
use std::ops::Range;

/// A label with what it is on.
#[derive(Clone, Debug)]
pub struct Label {
    pub name: String,
    pub file: usize,
    pub span: Range<usize>,
    /// Its place among the marks: document order.
    pub order: usize,
    /// `Figure`, `Table`, `Equation`, `Section`, `Lemma`, … (empty when nothing numbered encloses it).
    pub kind: String,
    /// The caption, section title, theorem title or equation source, on one line.
    pub title: String,
    /// The name is built by macros (`eq:\thesection`): its value is not known from the source.
    pub built: bool,
    pub sure: bool,
}

/// Environments that number nothing themselves: a label in them belongs to an outer one.
const LAYOUT: &[&str] = &[
    "center", "flushleft", "flushright", "minipage", "tabular", "tabular*", "tabularx", "tabulary", "small", "footnotesize", "scriptsize", "itemize",
    "description", "quote", "quotation", "document", "adjustbox", "spacing", "singlespace", "cases", "array", "matrix", "pmatrix", "bmatrix", "split",
    "aligned", "gathered", "tikzpicture", "abstract", "landscape", "threeparttable", "tablenotes", "proof", "frame", "block", "columns", "column",
    "verse", "titlepage", "multicols",
];

fn kind_of_env(env: &str) -> Option<String> {
    let base = env.trim_end_matches('*');
    let k = match base {
        _ if LAYOUT.contains(&env) || LAYOUT.contains(&base) => return None,
        "figure" | "subfigure" | "wrapfigure" | "SCfigure" => "Figure",
        "table" | "subtable" | "wraptable" | "longtable" | "SCtable" => "Table",
        "equation" | "align" | "gather" | "multline" | "flalign" | "alignat" | "eqnarray" | "subequations" | "dmath" | "IEEEeqnarray" => "Equation",
        "enumerate" => "Item",
        "lstlisting" | "listing" | "minted" => "Listing",
        "algorithm" | "algorithmic" => "Algorithm",
        _ => {
            let mut c = base.chars();
            return c.next().map(|f| f.to_uppercase().chain(c).collect());
        }
    };
    Some(k.to_string())
}

/// Whether a `\\\\` in `env` (its innermost environment) is known not to number a row: `env` is
/// one of the environments that number nothing (`LAYOUT`: tabular, array, aligned, cases, …) or a
/// table whose rows are not numbered (`longtable`). Every other environment may number its rows
/// (numcases, `empheq`, xalignat, a document's own), so a line break there changes the structure.
pub fn rows_quiet(env: &str) -> bool {
    kind_of_env(env).is_none() || matches!(env, "longtable" | "longtable*")
}

const SECTIONS: &[&str] = &["part", "chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph"];

/// The text of the braced group starting at or after `at` (after white space, an optional `*` and
/// optional `[…]`s), on one line and at most about 90 characters; `None` when there is none.
pub fn title_after(text: &str, at: usize) -> Option<String> {
    let b = text.as_bytes();
    let mut i = at;
    let skip_ws = |i: &mut usize| {
        while *i < b.len() && (b[*i] == b' ' || b[*i] == b'\t' || b[*i] == b'\n' || b[*i] == b'\r') {
            *i += 1;
        }
    };
    skip_ws(&mut i);
    if b.get(i) == Some(&b'*') {
        i += 1;
    }
    skip_ws(&mut i);
    while b.get(i) == Some(&b'[') {
        let z = group_end(b, i, b'[', b']')?;
        i = z + 1;
        skip_ws(&mut i);
    }
    if b.get(i) != Some(&b'{') {
        return None;
    }
    let z = group_end(b, i, b'{', b'}')?;
    Some(one_line(&text[i + 1..z]))
}

/// The optional `[…]` right after `at` (a theorem's title after `\begin{lemma}`).
fn bracket_after(text: &str, at: usize) -> Option<String> {
    let b = text.as_bytes();
    let mut i = at;
    if b.get(i) == Some(&b'}') {
        i += 1;
    }
    while i < b.len() && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }
    if b.get(i) != Some(&b'[') {
        return None;
    }
    let z = group_end(b, i, b'[', b']')?;
    Some(one_line(&text[i + 1..z]))
}

/// The index of the character closing the group opened at `i` (braces nest inside; `\{` is not one).
pub fn group_end(b: &[u8], i: usize, open: u8, close: u8) -> Option<usize> {
    let brace = open == b'{';
    let mut depth = i32::from(brace);
    let mut j = i + 1;
    while j < b.len() && j < i + 4000 {
        match b[j] {
            b'\\' => j += 1,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if brace && depth == 0 {
                    return Some(j);
                }
            }
            c if c == close && !brace && depth == 0 => return Some(j),
            _ => {}
        }
        j += 1;
    }
    None
}

fn one_line(s: &str) -> String {
    let mut out = String::new();
    for w in s.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(w);
        if out.chars().count() > 90 {
            let cut: String = out.chars().take(88).collect();
            return format!("{cut}…");
        }
    }
    out
}

/// Every label with its kind and title, in document order.
pub fn labels(files: &[(String, String)], marks: &[Mark]) -> Vec<Label> {
    let mut out = vec![];
    // Open environments: (name, index of the Begin mark).
    let mut envs: Vec<(String, usize)> = vec![];
    let mut heading: Option<(String, String)> = None;
    for (i, m) in marks.iter().enumerate() {
        match m.kind {
            MarkKind::Begin => envs.push((m.name.clone(), i)),
            MarkKind::End => {
                if let Some(k) = envs.iter().rposition(|e| e.0 == m.name) {
                    envs.truncate(k);
                }
            }
            MarkKind::Heading if SECTIONS.contains(&m.name.as_str()) => {
                let text = &files[m.file].1;
                let mut c = m.name.chars();
                let kind: String = c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default();
                heading = Some((kind, title_after(text, m.span.end).unwrap_or_default()));
            }
            MarkKind::Def(Ns::Label) => {
                let inner = envs.iter().rev().find_map(|(e, b)| kind_of_env(e).map(|k| (k, e.clone(), *b)));
                let (kind, title) = match inner {
                    Some((k, env, b)) => {
                        let title = env_title(files, marks, &env, b, &k);
                        (k, title)
                    }
                    None => heading.clone().unwrap_or_default(),
                };
                out.push(Label { name: m.name.clone(), file: m.file, span: m.span.clone(), order: i, kind, title, built: crate::names::built(&m.name), sure: m.sure });
            }
            _ => {}
        }
    }
    out
}

/// What an environment opened at mark `b` is titled by: its caption, its optional title, or (an
/// equation) its source.
fn env_title(files: &[(String, String)], marks: &[Mark], env: &str, b: usize, kind: &str) -> String {
    let begin = &marks[b];
    let text = &files[begin.file].1;
    if kind == "Figure" || kind == "Table" || kind == "Listing" || kind == "Algorithm" {
        let mut depth = 0;
        for m in &marks[b + 1..] {
            match m.kind {
                MarkKind::Begin if m.name == env => depth += 1,
                MarkKind::End if m.name == env => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                }
                MarkKind::Heading if depth == 0 && matches!(m.name.as_str(), "caption" | "captionof" | "subcaption" | "subcaptionbox" | "subfloat") => {
                    return title_after(&files[m.file].1, m.span.end).unwrap_or_default();
                }
                _ => {}
            }
        }
        return String::new();
    }
    if kind == "Equation" {
        // The source up to `\end{env}`, labels left out.
        let start = crate::lex::floor(text, begin.span.end + 1);
        let mut depth = 0;
        let end = marks[b + 1..].iter().find(|m| {
            if m.name == env && m.kind == MarkKind::Begin {
                depth += 1;
            }
            m.name == env && m.kind == MarkKind::End && {
                depth -= 1;
                depth < 0
            }
        });
        let end = match end {
            Some(m) if m.file == begin.file && m.span.start >= start + 5 => text[..m.span.start].rfind("\\end").unwrap_or(start).max(start),
            _ => crate::lex::floor(text, start + 200),
        };
        let mut src = text[start..crate::lex::floor(text, end.min(start + 400))].to_string();
        while let Some(k) = src.find("\\label{") {
            let z = src[k..].find('}').map_or(src.len(), |j| k + j + 1);
            src.replace_range(k..z, "");
        }
        return one_line(&src);
    }
    bracket_after(text, begin.span.end).unwrap_or_default()
}

/// The document's structure fingerprint: the preamble's text, and the body's sequence of
/// environments, labels and calls that may change a number (`Heading` marks, with their star and
/// the arguments that may decide one, `Args`), each with whether an `\\iffalse` skips it. Prose
/// edits keep it; whatever may change a number LaTeX prints changes it (see `Analyzer::steps`).
/// Precondition: `a` is the analysis of `files`.
pub fn fingerprint(files: &[(String, String)], a: &crate::analyze::Analysis) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    // The preamble: the main file up to `\\begin{document}`, and every file read before it.
    let doc = a.marks.iter().find(|m| m.kind == MarkKind::Begin && m.name == "document");
    let mut pre: Vec<usize> = a.uses.iter().filter(|u| !u.in_body).map(|u| u.file).collect();
    pre.sort_unstable();
    pre.dedup();
    for f in pre {
        match doc {
            Some(d) if d.file == f => files[f].1[..d.span.start].hash(&mut h),
            _ => files[f].1.hash(&mut h),
        }
    }
    for m in &a.marks {
        // Text an `\\iffalse` skips is not typeset: wrapping a section in one renumbers.
        if m.kind.key().is_none_or(|(_, def)| def) {
            m.skipped.hash(&mut h);
        }
        match m.kind {
            MarkKind::Begin => (0u8, &m.name).hash(&mut h),
            MarkKind::End => (1u8, &m.name).hash(&mut h),
            MarkKind::Heading => {
                let star = files[m.file].1[m.span.end..].trim_start().starts_with('*');
                (2u8, &m.name, star).hash(&mut h);
            }
            MarkKind::Args => (4u8, files[m.file].1.get(m.span.clone())).hash(&mut h),
            MarkKind::Def(ns) => (3u8, ns as u8, &m.name).hash(&mut h),
            MarkKind::Ref(_) => {}
        }
    }
    h.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles() {
        assert_eq!(title_after("\\section*[short]{A  long\n title} x", 8).as_deref(), Some("A long title"));
        assert_eq!(title_after("\\caption{Set {up} \\{x}", 8).as_deref(), Some("Set {up} \\{x"));
    }
}

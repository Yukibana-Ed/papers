//! Names a document defines and refers to by key, in any namespace (`Ns`): where they are
//! defined and referred to, which are duplicated, which may be built by macros, and where comments
//! name them. Everything is a function of the analysis' marks and the texts.

use crate::analyze::{Mark, MarkKind, Ns};
use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};
use std::ops::Range;

/// The name is built by macros (`eq:\\thesection`, `#1`): its value is not known from the source.
pub fn built(name: &str) -> bool {
    name.contains(['\\', '#'])
}

/// The definition or reference whose span holds `offset` of `file`, in any namespace. A mark with
/// an empty span writes nothing there (a missing input that may define any citation key) and is
/// never found.
pub fn mark_at(marks: &[Mark], file: usize, offset: usize) -> Option<&Mark> {
    marks.iter().find(|m| m.kind.key().is_some() && m.file == file && m.span.start <= offset && offset <= m.span.end && !m.span.is_empty())
}

/// Where a name of `ns` may lie that no literal definition or reference names: the literal starts
/// of names built by macros (`eq:` of `\\label{eq:\\thesection}`, `thm:` of a wrapper's
/// `\\ref{thm:#1:a}`). A reference starting with one is never reported, and a rename never
/// changes or makes one.
pub fn built_prefixes(marks: &[Mark], ns: Ns) -> Vec<&str> {
    marks.iter().filter(|m| m.kind.key().is_some_and(|k| k.0 == ns)).filter_map(|m| m.name.find(['\\', '#']).map(|k| &m.name[..k])).collect()
}

/// Duplicate definitions in `ns`: every site of a literal name defined more than once, outside
/// conditionals.
pub fn duplicates(marks: &[Mark], ns: Ns) -> Vec<&Mark> {
    // Run after every analysis, over every label: one pass, a hash map with a fast hasher.
    let defs: Vec<&Mark> = marks.iter().filter(|m| m.kind == MarkKind::Def(ns) && m.sure).collect();
    let mut count: HashMap<&str, u32, BuildHasherDefault<Fx>> = HashMap::with_capacity_and_hasher(defs.len(), Default::default());
    let mut any = false;
    for m in &defs {
        let n = count.entry(&m.name).or_default();
        *n += 1;
        any |= *n == 2;
    }
    if !any {
        return vec![];
    }
    defs.into_iter().filter(|m| count[m.name.as_str()] > 1 && !built(&m.name)).collect()
}

/// A fast non-cryptographic hasher (FNV-1a) for short keys from the document's own text.
pub struct Fx(u64);

impl Default for Fx {
    fn default() -> Self {
        Fx(0xcbf2_9ce4_8422_2325)
    }
}

impl Hasher for Fx {
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = (self.0 ^ u64::from(b)).wrapping_mul(0x100_0000_01b3);
        }
    }
    fn finish(&self) -> u64 {
        self.0
    }
}

/// A name a rename may write in `ns`: not empty, and none of the characters that end or split a
/// key or change how TeX reads it.
pub fn valid(ns: Ns, name: &str) -> bool {
    match ns {
        Ns::Label => !name.is_empty() && !name.contains(['{', '}', ',', '%', '#', '\\', '~', '\n', '\r', '\t', ' ', '$', '&', '^', '_']),
        // What both BibTeX and biber read as one key.
        Ns::Cite => !name.is_empty() && !name.contains(['{', '}', ',', '%', '#', '\\', '~', '\n', '\r', '\t', ' ', '"', '=', '(', ')']),
    }
}

/// The comment parts of a text: (start, end) byte ranges after an unescaped `%`.
pub fn comments(text: &str) -> Vec<Range<usize>> {
    let mut out = vec![];
    let mut start = 0;
    for line in text.split_inclusive('\n') {
        let b = line.as_bytes();
        let mut i = 0;
        while i < b.len() {
            match b[i] {
                b'\\' => i += 2,
                b'%' => {
                    out.push(start + i..start + line.trim_end_matches(['\n', '\r']).len());
                    break;
                }
                _ => i += 1,
            }
        }
        start += line.len();
    }
    out
}

/// In the comments of `text`, the keys `name` written as an argument of one of `cmds`
/// (`% see \ref{sec:x}`): their spans. Free words are never found.
pub fn in_comments(text: &str, cmds: &[String], name: &str) -> Vec<Range<usize>> {
    let mut out = vec![];
    for c in comments(text) {
        let t = &text[c.clone()];
        for cmd in cmds {
            let pat = format!("\\{cmd}");
            let mut from = 0;
            while let Some(k) = t[from..].find(&pat) {
                let mut j = from + k + pat.len();
                from = j;
                if t[j..].starts_with(|ch: char| ch.is_ascii_alphabetic()) {
                    continue;
                }
                if t[j..].starts_with('*') {
                    j += 1;
                }
                if t[j..].starts_with('[') {
                    let Some(z) = t[j..].find(']') else { continue };
                    j += z + 1;
                }
                if !t[j..].starts_with('{') {
                    continue;
                }
                let Some(z) = t[j..].find('}') else { continue };
                let mut at = j + 1;
                for key in t[j + 1..j + z].split(',') {
                    let lead = key.len() - key.trim_start().len();
                    if key.trim() == name {
                        out.push(c.start + at + lead..c.start + at + lead + name.len());
                    }
                    at += key.len() + 1;
                }
            }
        }
    }
    out
}

/// The first place outside comments where `text` writes `name` whole as a key (after `{`, `[`,
/// `,` or `=` and before `}`, `]` or `,`, white space allowed between), or, unless `part`, as the
/// name of its `\\r@` macro (`\\csname r@name\\endcsname`), outside every span of `read` (the places
/// the analysis read a name at, or an argument with its type: `Analyzer::note_typed`). `part` says
/// `name` is what a wrapper of the document writes of a label in a call (`a` of `\\figref{a}` for
/// `fig:a`): it is searched in every group, since an alias of the wrapper or `\\expandafter` may
/// hand it any group that is not an argument read with its type. `None` promises that no argument
/// of any command writes the key `name` but at those places, whatever its command means.
pub fn stray(text: &str, name: &str, part: bool, read: &[Range<usize>]) -> Option<usize> {
    if name.is_empty() {
        return None;
    }
    let comments = comments(text);
    let b = text.as_bytes();
    let blank = |c: &u8| matches!(c, b' ' | b'\t' | b'\n' | b'\r');
    text.match_indices(name).map(|(at, _)| at).find(|&at| {
        let z = at + name.len();
        let before = b[..at].iter().rev().find(|c| !blank(c));
        let next = b[z..].iter().find(|c| !blank(c));
        let key = matches!(before, Some(b'{' | b'[' | b',' | b'=')) && matches!(next, Some(b'}' | b']' | b','));
        let macro_name = !part && text[..at].ends_with("r@") && b.get(z).is_none_or(|c| blank(c) || matches!(c, b'\\' | b'}'));
        (key || macro_name) && !read.iter().any(|r| r.start <= at && z <= r.end) && !comments.iter().any(|c| c.start <= at && at < c.end)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comments_and_valid_names() {
        let t = "a % see \\ref{x} and x\n\\% not \\ref{x}\n% \\cref{y, x}\n";
        let r = in_comments(t, &["ref".into(), "cref".into()], "x");
        assert_eq!(r.len(), 2);
        assert!(r.iter().all(|s| &t[s.clone()] == "x"));
        assert!(valid(Ns::Label, "fig:a-b.2") && !valid(Ns::Label, "a,b") && !valid(Ns::Label, ""));
        let t = "\\ref{sec:a} \\hyperref[ sec:a ]{x} % \\R{sec:a}\n\\cite{sec:ab}";
        assert_eq!(stray(t, "sec:a", false, &[5..10]), Some(23));
        assert_eq!(stray(t, "sec:a", false, &[5..10, 23..28]), None);
        assert_eq!(stray("\\csname r@sec:a\\endcsname", "sec:a", false, &[]), Some(10));
        let t = "\\setcounter{x}{1} \\textbf{1} \\eqnref*[p]{q}{1, 2}";
        assert_eq!(stray(t, "1", true, &[12..13, 15..16, 25..28]), Some(t.len() - 5));
        assert_eq!(stray("\\csname r@1\\endcsname", "1", true, &[]), None);
    }
}

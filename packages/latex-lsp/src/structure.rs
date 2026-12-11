//! Which commands section the document and which environments are floats and theorem-like, by
//! what the engine says they do; and the outline's heads from the analyzer's marks in document
//! order (`analyze::Mark`: `Heading`, `Begin`, `End`).
//!
//! A sectioning command is a standard one (`\section`, …, KOMA's `\addsec`) that the document
//! defines, one whose meaning starts a section (`\@startsection{name}{level}`, `\secdef\@name\@sname`,
//! KOMA's `\scr@startsection{name}` and `\SecDef`, memoir's chapter, titlesec's classes), or a macro
//! whose body runs one (`\chap{#1}` → `\chapter{#1}`, `\section*{Acknowledgments}`).

use crate::analyze::{Mark, MarkKind};
use crate::engine::Dump;
use crate::outline::{self, read_args, standard_level, Head, Kind, Template};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq)]
pub struct Sect {
    /// A lower level is a higher heading (`part` -1, `chapter` 0, `section` 1).
    pub level: i8,
    /// Unnumbered whatever is typed, but in the table of contents (`\addsec`).
    pub add: bool,
    /// How a wrapper's call gives the title (see `wrapper`); `None`: as the sectioning command reads it.
    pub tmpl: Option<Template>,
}

/// What `classify` found, by command or environment name: the sectioning commands that are not
/// wrappers, the floats and the theorem-like environments.
#[derive(Default, Debug)]
pub struct Tables {
    pub sects: HashMap<String, Sect>,
    pub floats: HashSet<String>,
    /// Environment to (name shown, the title is the first mandatory argument rather than the optional one).
    pub theorems: HashMap<String, (String, bool)>,
}

fn body(m: &str) -> &str {
    m.find("->").map_or(m, |i| &m[i + 2..])
}

/// The contents of the group that starts at `s` (`{…}`), balanced.
fn braced(s: &str) -> Option<&str> {
    read_args(s, 0, false, "m").get(0).map(|r| &s[r])
}

/// A meaning's body (after `->`) that starts a section itself: (level, add).
fn direct(b: &str) -> Option<(i8, bool)> {
    const STARTS: &[&str] = &["\\@startsection ", "\\scr@startsection ", "\\scr@startchapter ", "\\scr@startpart ", "\\ttl@straightclass ", "\\ttl@topclass ", "\\ttl@pageclass ", "\\ttl@partclass "];
    // One pass over the commands of the meaning: most hold none of these.
    let t = b.as_bytes();
    for i in (0..t.len().saturating_sub(1)).filter(|&i| t[i] == b'\\' && matches!(t[i + 1], b'@' | b's' | b't' | b'S')) {
        let rest = &b[i..];
        if let Some(k) = STARTS.iter().find(|k| rest.starts_with(**k)) {
            let rest = &rest[k.len()..];
            let name = braced(rest)?;
            let after = &rest[name.len() + 2..];
            let level = braced(after).and_then(|l| l.trim().parse::<i8>().ok()).or_else(|| standard_level(name))?;
            return Some((level, false));
        }
        if let Some(r) = rest.strip_prefix("\\secdef \\@").or_else(|| rest.strip_prefix("\\SecDef \\@")) {
            let name: String = r.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
            return Some((standard_level(&name)?, name.starts_with("add")));
        }
        if rest.starts_with("\\@m@mchapter ") {
            return Some((0, false));
        }
    }
    None
}

/// The argument shape of a parameter text: `[#1]#2` is `om`.
fn shape(m: &str) -> String {
    let params = m.find("->").map_or("", |i| &m[..i]);
    let mut out = String::new();
    let mut prev = ' ';
    for c in params.chars() {
        if c == '#' {
            out.push(if prev == '[' { 'o' } else { 'm' });
        }
        prev = c;
    }
    out
}

/// The tables for an engine dump (empty before the document ever compiled).
///
/// The standard sectioning commands and floats are always in them, unless the dump is not empty and
/// does not hold the name (a class without `\chapter`); what the meanings say overrides and extends
/// that (a class's `\subsubsubsection`, theorem names). A package that redefines a standard command
/// (titlesec, beamer) so keeps it a sectioning command.
pub fn classify(snap: &Dump) -> Tables {
    let mut t = Tables::default();
    let defined = |n: &str| snap.is_empty() || snap.contains_key(n);
    for &(n, level) in outline::STANDARD.iter().filter(|s| defined(s.0)) {
        t.sects.insert(n.into(), Sect { level, add: n.starts_with("add"), tmpl: None });
    }
    t.floats.extend(["figure", "figure*", "table", "table*"].into_iter().filter(|f| defined(f)).map(String::from));
    for (n, e) in snap.iter().filter(|(_, e)| e.c.ends_with("call")) {
        let b = body(&e.m);
        if let Some((level, add)) = (b.len() < 4000).then(|| direct(b)).flatten() {
            t.sects.insert(n.clone(), Sect { level, add, tmpl: None });
        }
        if b.starts_with("\\@float {") || b.starts_with("\\@dblfloat {") {
            t.floats.insert(n.clone());
        }
        let thm = if b.starts_with("\\thmt@parsetheoremargs ") { snap.get(&format!("thmt@original@{n}")).map_or("", |o| body(&o.m)) } else { b };
        if let Some(mut rest) = thm.strip_prefix("\\@thm ") {
            // `\@thm {…}{counter}{Lemma}`: the last group is the name.
            let mut last = None;
            while let Some(i) = rest.find('{') {
                let Some(g) = braced(&rest[i..]) else { break };
                last = Some(g);
                rest = &rest[i + g.len() + 2..];
            }
            if let Some(name) = last {
                t.theorems.insert(n.clone(), (outline::title(name, 40), false));
            }
        }
        // `\newtcbtheorem`: the name is the first argument of the title it builds.
        let tcb = n.strip_prefix("environment ").and_then(|x| x.strip_suffix(" code")).and_then(|env| Some((env, b.find("\\__tcobox_theo_title:nnn ")?)));
        if let Some((env, name)) = tcb.and_then(|(env, i)| braced(&b[i + 25..]).map(|name| (env, name))) {
            t.theorems.insert(env.to_string(), (outline::title(name, 40), true));
        }
    }
    t
}

/// The sectioning command the macro `\name` amounts to: one of `t` that the engine's meaning of
/// it runs (the body after an optional argument is in `\\name`), on a title of its own
/// (`\section*{Acknowledgments}`) or on its arguments (`\chapter{#1}`, `\section{Experiment: #2}`),
/// with that title as its template. `None` for any other macro.
pub fn wrapper(snap: &Dump, t: &Tables, name: &str) -> Option<Sect> {
    let e = snap.get(name).filter(|e| e.c.ends_with("call") && e.m.len() < 1000)?;
    let inner = snap.get(&format!("\\{name}")).filter(|_| body(&e.m).contains(&format!("\\\\{name}")));
    let m = inner.map_or(e.m.as_str(), |i| i.m.as_str());
    let b = body(m);
    let (at, s) = outline::commands(b, 0..b.len()).find_map(|(i, e)| t.sects.get(&b[i + 1..e]).map(|s| (e, s)))?;
    let a = read_args(b, at, true, "om");
    let tmpl = a.get(1).map(|r| Template { shape: shape(m), star: a.star, title: b[r].to_string() });
    if tmpl.is_none() && !b[at..].trim().is_empty() {
        return None;
    }
    Some(Sect { tmpl, ..s.clone() })
}

/// The outline's heads from the analyzer's marks of `files`, in document order. `wrapper(name)`:
/// the sectioning command a macro `\name` the project defines amounts to (see `wrapper`); a
/// package's macro is never one (`\tableofcontents` runs `\section*` too, and is not listed).
///
/// Marks need not be of the current text (the part of a run not read again yet): a mark whose
/// text no longer reads as what it records is passed over, so a head always points at its command.
pub fn heads(marks: &[&Mark], files: &[(String, String)], t: &Tables, wrapper: &dyn Fn(&str) -> Option<Sect>) -> Vec<Head> {
    let mut wrappers: HashMap<&str, Option<Sect>> = HashMap::new();
    let mut appendix = false;
    let mut out = vec![];
    for m in marks.iter().filter(|m| !m.skipped) {
        let text = files[m.file].1.as_str();
        let Some(at) = text.get(m.span.clone()) else { continue };
        match m.kind {
            MarkKind::Heading if at.strip_prefix('\\') == Some(m.name.as_str()) => {
                if m.name == "appendix" {
                    appendix = true;
                    out.push(Head { kind: Kind::Appendix, file: m.file, span: m.span.clone(), sel: m.span.clone(), name: "Appendix".into(), detail: String::new() });
                } else if let Some(s) = t.sects.get(&m.name).or_else(|| wrappers.entry(&m.name).or_insert_with(|| wrapper(&m.name)).as_ref()) {
                    out.push(outline::section_head(text, m.file, m.span.clone(), s.level, s.add, appendix, s.tmpl.as_ref()));
                }
            }
            MarkKind::End if m.name == "document" && at.trim() == m.name => {
                // `span` is the name: the head starts at the `\\end` before it.
                let Some(end) = text[..m.span.start].strip_suffix('{').map(str::trim_end).and_then(|b| b.strip_suffix("\\end")).map(str::len) else { continue };
                out.push(Head { kind: Kind::End, file: m.file, span: end..m.span.end, sel: end..m.span.end, name: m.name.clone(), detail: String::new() })
            }
            MarkKind::Begin if at.trim() == m.name && text.as_bytes().get(m.span.end) == Some(&b'}') => {
                let th = t.theorems.get(&m.name);
                if th.is_none() && !t.floats.contains(&m.name) {
                    continue;
                }
                // `span` is the name: `\begin{` before it.
                let Some(begin) = text[..m.span.start].strip_suffix('{').map(str::trim_end).and_then(|b| b.strip_suffix("\\begin")).map(str::len) else { continue };
                out.push(outline::env_head(text, m.file, begin, m.span.end + 1, &m.name, th.map(|x| (x.0.as_str(), x.1))));
            }
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::Entry;

    fn snap(entries: &[(&str, &str)]) -> Dump {
        entries.iter().map(|(n, m)| (n.to_string(), Entry { n: n.to_string(), c: "long_call".into(), p: false, m: m.to_string() })).collect()
    }

    #[test]
    fn classifies_by_meaning() {
        let d = snap(&[
            ("section", "->\\@startsection {section}{1}{\\z@ }{-3.5ex}{2.3ex}{\\bfseries }"),
            ("chapter", "->\\if@openright \\cleardoublepage \\fi \\secdef \\@chapter \\@schapter "),
            ("book", "->\\@setupbook \\secdef \\@book \\@sbook "),
            ("addsec", "->\\SecDef \\@addsec \\@saddsec "),
            ("subsection", "->\\scr@startsection {subsection}{\\csname subsectionnumdepth\\endcsname }{}"),
            ("chap", "#1->\\chapter {#1}"),
            ("acknowledgments", "->\\section *{Acknowledgments}"),
            ("sec", "->\\section "),
            ("experiment", "->\\@protected@testopt \\experiment \\\\experiment {}"),
            ("\\experiment", "[#1]#2->\\section {Experiment: #2}"),
            ("tableofcontents", "->\\section *{\\contentsname }\\@starttoc {toc}"),
            ("lemma", "->\\@thm {\\let \\thm@swap \\@gobble \\th@plain }{theorem}{Lemma}"),
            ("defn", "->\\thmt@parsetheoremargs {defn}"),
            ("thmt@original@defn", "->\\@thm {\\th@plain }{defn}{Definition}"),
            ("environment prop code", "#1#2#3#4->\\tcolorbox [{,title={\\__tcobox_theo_title:nnn {Proposition}{\\thetcbcounter }{#3}}}]"),
            ("figure*", "->\\@dblfloat {figure}"),
            ("paragraph", "->\\@startsection {paragraph}{4}{\\z@ }{3.25ex}{-1em}{\\bfseries }"),
        ]);
        let t = classify(&d);
        let s = |n: &str| t.sects.get(n).cloned().or_else(|| wrapper(&d, &t, n)).map(|s| (s.level, s.add, s.tmpl.map(|t| (t.shape, t.star, t.title))));
        assert_eq!(s("section"), Some((1, false, None)));
        assert_eq!(s("chapter"), Some((0, false, None)));
        assert_eq!(s("book"), Some((-2, false, None)));
        assert_eq!(s("addsec"), Some((1, true, None)));
        assert_eq!(s("subsection"), Some((2, false, None)));
        assert_eq!(s("paragraph"), Some((4, false, None)));
        assert_eq!(s("chap"), Some((0, false, Some(("m".into(), false, "#1".into())))));
        assert_eq!(s("acknowledgments"), Some((1, false, Some(("".into(), true, "Acknowledgments".into())))));
        assert_eq!(s("sec"), Some((1, false, None)));
        assert_eq!(s("experiment"), Some((1, false, Some(("om".into(), false, "Experiment: #2".into())))));
        // A package's is one too: `heads` lists only the project's.
        assert_eq!(s("tableofcontents"), Some((1, false, Some(("".into(), true, "\\contentsname ".into())))));
        assert!(!t.sects.contains_key("chap"));
        // Not defined by this dump: not a sectioning command.
        assert_eq!(s("subsubsection"), None);
        assert_eq!(t.theorems["lemma"], ("Lemma".to_string(), false));
        assert_eq!(t.theorems["defn"], ("Definition".to_string(), false));
        assert_eq!(t.theorems["prop"], ("Proposition".to_string(), true));
        assert_eq!(t.floats, HashSet::from(["figure*".to_string()]));
    }

    /// Real meanings (pdfTeX, TeX Live 2023): titlesec and beamer redefine the standard commands.
    #[test]
    fn keeps_standard_commands_a_package_redefines() {
        let t = classify(&snap(&[
            ("part", "->\\ttl@partclass {part}"),
            ("section", "->\\ttl@straightclass {section}"),
            ("subsection", "->\\ttl@straightclass {subsection}"),
            ("paragraph", "->\\ttl@straightclass {paragraph}"),
            ("subsubsection", "->\\beamer@sortzero \\beamerx@\\subsubsection "),
        ]));
        let l = |n: &str| t.sects.get(n).map(|s| s.level);
        assert_eq!((l("part"), l("section"), l("subsection"), l("subsubsection"), l("paragraph")), (Some(-1), Some(1), Some(2), Some(3), Some(4)));
        // Before the document ever compiled: the standard ones.
        let t = classify(&Dump::new());
        assert_eq!(t.sects["chapter"].level, 0);
        assert!(t.floats.contains("table*"));
    }
}

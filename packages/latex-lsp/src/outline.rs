//! The document's structure: sections, floats and theorem-like environments in document order, as
//! a tree for `textDocument/documentSymbol` (one file) and `papers/outline` (the whole document).
//!
//! Where the headings come from is not decided here: a provider lists them in document order as
//! `Head`s (see `structure` for the analyzer's). This module reads their titles from the source,
//! nests them and computes their ranges.

use std::ops::Range;

/// What a heading is. A lower section level is a higher heading (`part` -1, `chapter` 0, `section` 1).
#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Section(i8),
    Float,
    Theorem,
    /// `\appendix`: closes every open section; the sections after it are marked.
    Appendix,
    /// `\end{document}`: closes every open section; never listed.
    End,
}

/// One heading, in document order.
#[derive(Clone, Debug, PartialEq)]
pub struct Head {
    pub kind: Kind,
    pub file: usize,
    /// The command through its last argument, or the environment from `\begin` through `\end`.
    pub span: Range<usize>,
    /// The command or the environment's `\begin`.
    pub sel: Range<usize>,
    /// Never empty.
    pub name: String,
    /// The short title, `unnumbered`, `appendix`, the label: joined by ` · `.
    pub detail: String,
}

/// A heading with the headings under it; `end` is where its range ends in its own file.
#[derive(Clone, Debug, PartialEq)]
pub struct Node {
    pub head: Head,
    pub end: usize,
    pub children: Vec<Node>,
}

/// The standard sectioning commands, LaTeX's and KOMA's, with their fixed scale.
pub const STANDARD: &[(&str, i8)] = &[
    ("book", -2), ("part", -1), ("addpart", -1), ("chapter", 0), ("addchap", 0), ("section", 1), ("addsec", 1),
    ("subsection", 2), ("subsubsection", 3), ("paragraph", 4), ("subparagraph", 5),
];

/// The level of a standard sectioning command (`STANDARD`); `None` for anything else.
pub fn standard_level(name: &str) -> Option<i8> {
    STANDARD.iter().find(|s| s.0 == name).map(|s| s.1)
}

/// The arguments read after a command: `*`, then optional and mandatory arguments as the shape
/// says (`o`, `m`); `end` is past the last one read. An argument that does not close is not read.
#[derive(Debug, Default)]
pub struct Args {
    pub star: bool,
    /// The arguments in order (`None`: an optional one that is absent), contents only; it stops
    /// before a mandatory one that is missing.
    pub all: Vec<Option<Range<usize>>>,
    pub end: usize,
}

impl Args {
    /// The contents of argument `i`, when it was read.
    pub fn get(&self, i: usize) -> Option<Range<usize>> {
        self.all.get(i).cloned().flatten()
    }
}

/// Skips spaces, one line end and comments (not a blank line: a paragraph ends the arguments).
fn skip_space(t: &[u8], mut i: usize) -> usize {
    let mut newlines = 0;
    while i < t.len() {
        match t[i] {
            b' ' | b'\t' | b'\r' => i += 1,
            b'\n' if newlines == 0 => {
                newlines += 1;
                i += 1
            }
            b'%' => {
                while i < t.len() && t[i] != b'\n' {
                    i += 1;
                }
            }
            _ => break,
        }
    }
    i
}

/// The group opened by `open` at `i` (balanced braces, `\` escapes, comments skipped): its contents
/// and where it ends. A blank line inside means it is not closed yet (being typed).
fn group(t: &[u8], i: usize, open: u8, close: u8) -> Option<(Range<usize>, usize)> {
    if t.get(i) != Some(&open) {
        return None;
    }
    let mut depth = 0i32;
    let mut j = i + 1;
    while j < t.len() {
        match t[j] {
            b'\\' => j += 1,
            b'%' => {
                while j + 1 < t.len() && t[j + 1] != b'\n' {
                    j += 1;
                }
            }
            b'{' => depth += 1,
            b'}' if depth > 0 => depth -= 1,
            b'}' if close != b'}' => return None,
            c if c == close && depth == 0 => return Some((i + 1..j, j + 1)),
            b'\n' if t.get(j + 1) == Some(&b'\n') => return None,
            _ => {}
        }
        j += 1;
    }
    None
}

/// Reads `*` (when `star`), then arguments of `shape` (`o` optional, `m` mandatory) from `i`.
pub fn read_args(text: &str, i: usize, star: bool, shape: &str) -> Args {
    let t = text.as_bytes();
    let mut a = Args { end: i, ..Default::default() };
    let mut j = i;
    if star {
        let k = skip_space(t, j);
        if t.get(k) == Some(&b'*') {
            a.star = true;
            j = k + 1;
            a.end = j;
        }
    }
    for c in shape.chars() {
        let k = skip_space(t, j);
        let (open, close) = if c == 'o' { (b'[', b']') } else { (b'{', b'}') };
        match group(t, k, open, close) {
            Some((r, e)) => {
                a.all.push(Some(r));
                j = e;
                a.end = e;
            }
            None if c == 'o' => a.all.push(None),
            None => break,
        }
    }
    a
}

/// A title as plain text: commands dropped and their arguments kept, math kept as written,
/// `\texorpdfstring{a}{b}` as `b`, accents applied. Empty when the title is only commands.
pub fn plain(src: &str) -> String {
    let t = src.as_bytes();
    let mut out = String::new();
    let mut i = 0;
    while i < t.len() {
        let c = t[i];
        match c {
            b'\\' => {
                let s = i + 1;
                let mut e = s;
                while e < t.len() && (t[e].is_ascii_alphabetic() || t[e] == b'@') {
                    e += 1;
                }
                if e == s {
                    // A control symbol.
                    let Some(ch) = src[s..].chars().next() else { break };
                    e = s + ch.len_utf8();
                    let accent = match ch {
                        '\'' => Some('\u{301}'),
                        '`' => Some('\u{300}'),
                        '^' => Some('\u{302}'),
                        '"' => Some('\u{308}'),
                        '~' => Some('\u{303}'),
                        '=' => Some('\u{304}'),
                        '.' => Some('\u{307}'),
                        _ => None,
                    };
                    if let Some(acc) = accent {
                        // `\'e`, `\'{e}`
                        let mut k = e;
                        let braced = t.get(k) == Some(&b'{');
                        if braced {
                            k += 1;
                        }
                        if let Some(base) = src[k..].chars().next().filter(|b| b.is_alphabetic()) {
                            out.push(base);
                            out.push(acc);
                            k += base.len_utf8();
                            if braced && t.get(k) == Some(&b'}') {
                                k += 1;
                            }
                            i = k;
                            continue;
                        }
                    } else if ch == '\\' || ch == ',' || ch == ';' || ch == ' ' {
                        out.push(' ');
                    } else if !ch.is_alphanumeric() {
                        out.push(ch);
                    }
                    i = e;
                    continue;
                }
                let name = &src[s..e];
                if name == "texorpdfstring" {
                    let a = read_args(src, e, false, "mm");
                    if let Some(pdf) = a.get(1) {
                        out.push_str(&plain(&src[pdf]));
                        i = a.end;
                        continue;
                    }
                }
                // Commands whose argument is not shown.
                if matches!(name, "label" | "index" | "footnote" | "cite" | "ref" | "thanks" | "hspace" | "vspace") {
                    let a = read_args(src, e, true, "om");
                    i = a.end.max(e);
                    continue;
                }
                i = e;
                while i < t.len() && t[i] == b' ' {
                    i += 1;
                }
            }
            b'$' => {
                // Math as written, up to the matching `$` (or `$$`).
                let open = if t.get(i + 1) == Some(&b'$') { 2 } else { 1 };
                let mut j = i + open;
                while j < t.len() && !(t[j] == b'$' && t[j - 1] != b'\\') {
                    j += 1;
                }
                let close = if open == 2 && t.get(j + 1) == Some(&b'$') { 2 } else { 1 };
                let z = (j + close).min(t.len());
                out.push_str(&src[i..z]);
                i = z;
            }
            b'{' | b'}' => i += 1,
            b'~' => {
                out.push(' ');
                i += 1
            }
            b'%' => {
                while i < t.len() && t[i] != b'\n' {
                    i += 1;
                }
            }
            _ => {
                let ch = src[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `plain`, or the source itself (spaces collapsed) when that is empty; cut to `max` characters.
pub fn title(src: &str, max: usize) -> String {
    let p = plain(src);
    let p = if p.is_empty() { src.split_whitespace().collect::<Vec<_>>().join(" ") } else { p };
    if p.chars().count() > max {
        let mut s: String = p.chars().take(max - 1).collect();
        s.push('…');
        s
    } else {
        p
    }
}

/// Every `\name` (letters) in `text[range]` outside comments, in order: (start, end of name).
pub fn commands(text: &str, range: Range<usize>) -> impl Iterator<Item = (usize, usize)> + '_ {
    let t = text.as_bytes();
    let end = range.end.min(t.len());
    let mut i = range.start;
    std::iter::from_fn(move || {
        while i < end {
            match t[i] {
                b'%' => {
                    while i < t.len() && t[i] != b'\n' {
                        i += 1;
                    }
                }
                b'\\' => {
                    let mut e = i + 1;
                    while e < t.len() && t[e].is_ascii_alphabetic() {
                        e += 1;
                    }
                    if e > i + 1 {
                        let a = i;
                        i = e;
                        return Some((a, e));
                    }
                    i += 2;
                }
                _ => i += 1,
            }
        }
        None
    })
}

/// The first `\label{x}` in `text[range]`, outside comments.
fn first_label(text: &str, range: Range<usize>) -> Option<String> {
    commands(text, range).find(|&(a, e)| &text[a + 1..e] == "label").and_then(|(_, e)| {
        read_args(text, e, false, "m").get(0).map(|m| text[m].trim().to_string())
    })
}

/// A float's name: its caption outside nested environments when there is one, else the first.
fn caption(text: &str, body: Range<usize>) -> Option<String> {
    let mut depth = 0;
    let mut first = None;
    for (a, e) in commands(text, body) {
        match &text[a + 1..e] {
            "begin" => depth += 1,
            "end" => depth -= 1,
            "caption" => {
                let Some(m) = read_args(text, e, true, "om").get(1) else { continue };
                let t = title(&text[m], 60);
                if depth <= 0 {
                    return Some(t);
                }
                first.get_or_insert(t);
            }
            _ => {}
        }
    }
    first
}

/// Where `\end{name}` matching the `\begin{name}` before `from` ends, and where it starts.
fn env_end(text: &str, from: usize, name: &str) -> Option<(usize, usize)> {
    let mut depth = 0;
    for (a, e) in commands(text, from..text.len()) {
        let cs = &text[a + 1..e];
        if cs != "begin" && cs != "end" {
            continue;
        }
        let r = read_args(text, e, false, "m");
        let Some(m) = r.get(0) else { continue };
        if text[m].trim() != name {
            continue;
        }
        if cs == "begin" {
            depth += 1;
        } else if depth == 0 {
            return Some((a, r.end));
        } else {
            depth -= 1;
        }
    }
    None
}

/// Fills a section head's name and detail from its arguments (`short`, `long`) and marks.
fn section_text(text: &str, short: Option<Range<usize>>, long: Option<&str>, unnumbered: bool, appendix: bool, label: Option<String>) -> (String, String) {
    let name = long.map(|l| title(l, 120)).filter(|n| !n.is_empty());
    let mut detail = vec![];
    if let Some(s) = short {
        detail.push(title(&text[s], 80));
    }
    if unnumbered {
        detail.push("unnumbered".into());
    }
    if appendix {
        detail.push("appendix".into());
    }
    if let Some(l) = label {
        detail.push(l);
    }
    (name.unwrap_or_default(), detail.join(" · "))
}

/// A float or theorem-like environment `env` begun at `begin` (the `\begin`), whose name ends at
/// `name_end` (after its `}`), as a head. `theorem`: the name shown (`Lemma`) and whether the title is
/// the first mandatory argument (`\newtcbtheorem`) rather than the optional one; `None` for a float.
pub fn env_head(text: &str, file: usize, begin: usize, name_end: usize, env: &str, theorem: Option<(&str, bool)>) -> Head {
    let (body_end, end) = env_end(text, name_end, env).unwrap_or((text.len(), text.len()));
    let body = name_end..body_end;
    let label = first_label(text, body.clone());
    let (kind, name, detail) = match theorem {
        None => {
            let cap = caption(text, body);
            (Kind::Float, cap.unwrap_or_else(|| env.trim_end_matches('*').to_string()), [Some(env.to_string()), label].into_iter().flatten().collect::<Vec<_>>().join(" · "))
        }
        Some((d, tcb)) => {
            let a = read_args(text, name_end, false, if tcb { "omm" } else { "o" });
            let t = a.get(if tcb { 1 } else { 0 }).map(|r| title(&text[r], 80)).filter(|t| !t.is_empty());
            let label = if tcb { a.get(2).map(|r| text[r].trim().to_string()).filter(|l| !l.is_empty()).map(|l| format!("{env}:{l}")).or(label) } else { label };
            (Kind::Theorem, t.map_or(d.to_string(), |t| format!("{d} · {t}")), label.unwrap_or_default())
        }
    };
    Head { kind, file, span: begin..end, sel: begin..name_end, name, detail }
}

/// A label written right after `pos` (spaces, one line end and comments between).
fn label_after(text: &str, pos: usize) -> Option<String> {
    let k = skip_space(text.as_bytes(), pos);
    let rest = text[k..].strip_prefix("\\label")?;
    read_args(text, text.len() - rest.len(), false, "m").get(0).map(|m| text[m].trim().to_string())
}

/// What a section call reads after the command: `*`, `[short]`, `{long}`; or, for a wrapper whose
/// body runs the sectioning command on a title of its own (`\section*{Acknowledgments}`,
/// `\section{Experiment: #2}`), the wrapper's arguments (`shape`) put into that title.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Template {
    pub shape: String,
    pub star: bool,
    pub title: String,
}

/// A section head for the command at `sel` of `text`. `add`: unnumbered whatever is typed (KOMA's
/// `\addsec`) but in the table of contents. A title that is not closed yet is read to the line end.
pub fn section_head(text: &str, file: usize, sel: Range<usize>, level: i8, add: bool, appendix: bool, tmpl: Option<&Template>) -> Head {
    let (star, short, long, end) = match tmpl {
        None => {
            let a = read_args(text, sel.end, true, "om");
            let long = a.get(1).map(|m| text[m].to_string()).or_else(|| {
                // Being typed: `\section{Intro` with no `}` yet.
                let k = skip_space(text.as_bytes(), a.end);
                let line = &text[k..text[k..].find('\n').map_or(text.len(), |i| k + i)];
                line.strip_prefix('{').map(str::to_string)
            });
            (a.star, a.get(0), long, a.end)
        }
        Some(t) => {
            let a = read_args(text, sel.end, false, &t.shape);
            let mut title = t.title.clone();
            for (i, arg) in a.all.iter().enumerate().rev() {
                title = title.replace(&format!("#{}", i + 1), arg.as_ref().map_or("", |r| &text[r.clone()]));
            }
            (t.star, None, Some(title), a.end)
        }
    };
    let label = label_after(text, end);
    let (name, detail) = section_text(text, short, long.as_deref(), star || add, appendix, label);
    let name = if name.is_empty() { text[sel.clone()].to_string() } else { name };
    Head { kind: Kind::Section(level), file, span: sel.start..end.max(sel.end), sel, name, detail }
}

/// Where a section's range ends: before the next head that closes it in the same file, without
/// the blank lines before that head; at the end of its file otherwise.
fn ends(heads: &[Head], texts: &[&str]) -> Vec<usize> {
    let mut out = vec![0; heads.len()];
    for (i, h) in heads.iter().enumerate() {
        let text = texts[h.file];
        out[i] = match h.kind {
            Kind::Section(l) => {
                let next = heads[i + 1..].iter().filter(|n| n.file == h.file).find(|n| match n.kind {
                    Kind::Section(m) => m <= l,
                    Kind::Appendix | Kind::End => true,
                    _ => false,
                });
                match next.and_then(|n| text.get(..n.sel.start)) {
                    Some(before) => {
                        let line_start = before.rfind('\n').map_or(0, |i| i + 1);
                        // The closing head's line belongs to it, then blank lines go too.
                        let z = if before[line_start..].trim().is_empty() { line_start } else { before.len() };
                        text[..z].trim_end().len().max(h.span.end)
                    }
                    _ => text.trim_end().len().max(h.span.end),
                }
            }
            _ => h.span.end,
        };
    }
    out
}

/// The heads nested: floats and theorems under the innermost open section, sections under the
/// nearest higher one before them; `\appendix` closes every section and is listed itself.
/// With `only`, the heads of that file alone, nested among themselves.
pub fn tree(heads: &[Head], texts: &[&str], only: Option<usize>) -> Vec<Node> {
    let ends = ends(heads, texts);
    let mut root: Vec<Node> = vec![];
    // The levels of the open sections, outermost first: the path to where the next head goes.
    let mut open: Vec<i8> = vec![];
    fn at(root: &mut Vec<Node>, depth: usize) -> &mut Vec<Node> {
        let mut v = root;
        for _ in 0..depth {
            v = &mut v.last_mut().unwrap().children;
        }
        v
    }
    for (h, end) in heads.iter().zip(ends) {
        if only.is_some_and(|f| f != h.file) {
            continue;
        }
        let node = Node { head: h.clone(), end, children: vec![] };
        match h.kind {
            Kind::Section(l) => {
                while open.last().is_some_and(|&m| m >= l) {
                    open.pop();
                }
                at(&mut root, open.len()).push(node);
                open.push(l);
            }
            Kind::Appendix => {
                open.clear();
                root.push(node);
            }
            Kind::End => open.clear(),
            Kind::Float | Kind::Theorem => at(&mut root, open.len()).push(node),
        }
    }
    root
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_titles() {
        assert_eq!(plain("Long $x$ \\emph{y}"), "Long $x$ y");
        assert_eq!(plain("\\texorpdfstring{$\\alpha$}{alpha} decay"), "alpha decay");
        assert_eq!(plain("R\\'enyi entropy\\label{s}"), "Re\u{301}nyi entropy");
        assert_eq!(plain("\\evalsys"), "");
        assert_eq!(title("\\evalsys", 60), "\\evalsys");
        assert_eq!(title(&"x".repeat(80), 10).chars().count(), 10);
        // A `$$` closed by one `$` before a letter outside ASCII.
        assert_eq!(plain("$$a$é"), "$$a$é");
    }

    #[test]
    fn reads_star_short_and_long() {
        let t = "\\section*[Short]{Long {nested} x}\nrest";
        let a = read_args(t, 8, true, "om");
        assert!(a.star);
        assert_eq!(&t[a.get(0).unwrap()], "Short");
        assert_eq!(&t[a.get(1).unwrap()], "Long {nested} x");
        // Half-typed: the group does not close.
        let a = read_args("\\section{Intro", 8, true, "om");
        assert_eq!(a.get(1), None);
    }

    #[test]
    fn floats_and_theorems() {
        let t = "\\begin{figure}\\begin{subfigure}\\caption{sub}\\end{subfigure}\\caption{Main one}\\label{fig:a}\\end{figure}";
        let h = env_head(t, 0, 0, 14, "figure", None);
        assert_eq!((h.name.as_str(), h.detail.as_str(), h.span.end), ("Main one", "figure · fig:a", t.len()));
        let t = "\\begin{lemma}[Flat base change]\\label{lem:x} text \\end{lemma}";
        let h = env_head(t, 0, 0, 13, "lemma", Some(("Lemma", false)));
        assert_eq!((h.name.as_str(), h.detail.as_str()), ("Lemma · Flat base change", "lem:x"));
        let t = "\\begin{prop}{Bound}{b} text \\end{prop}";
        let h = env_head(t, 0, 0, 12, "prop", Some(("Proposition", true)));
        assert_eq!((h.name.as_str(), h.detail.as_str()), ("Proposition · Bound", "prop:b"));
    }
}

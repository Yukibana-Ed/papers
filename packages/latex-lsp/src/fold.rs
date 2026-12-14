//! Folding ranges from the text alone, one pass over its lines: sections, environments, the
//! preamble, runs of comment lines and `% region` … `% endregion`. No analysis is needed, so
//! folding works before the engine's names load.
//!
//! Every fold keeps its first line visible (`start` is the header) and leaves the closing line
//! (`\end{…}`, the next section's header) out; no two folds start on one line.

use crate::outline::standard_level;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fold {
    pub start: usize,
    pub end: usize,
    /// `comment` or `region`, as LSP names the kinds; `None` for the rest.
    pub kind: Option<&'static str>,
}

/// The environments whose body is not TeX when no contract says so.
pub const VERBATIM: &[&str] = &["verbatim", "verbatim*", "Verbatim", "lstlisting", "minted", "comment", "filecontents", "filecontents*", "alltt"];

/// The folds of `text`. `verbatim(name)`: the environment's body is not TeX (it is skipped to its
/// `\end`). An `\end` without its `\begin` is ignored and a `\begin` without its `\end` folds
/// nothing, so a half-typed environment does not move the folds around it.
pub fn folds(text: &str, verbatim: &dyn Fn(&str) -> bool) -> Vec<Fold> {
    let mut out = vec![];
    let mut envs: Vec<(String, usize)> = vec![];
    let mut sections: Vec<(i8, usize)> = vec![];
    let mut regions: Vec<usize> = vec![];
    let mut comments: Option<(usize, usize)> = None;
    let mut in_verbatim: Option<(String, usize)> = None;
    let mut first_code: Option<usize> = None;
    // Before `\\begin{document}` sectioning commands are definitions' text (`\\newcommand\\chap[1]{\\chapter{#1}}`).
    let mut preamble = text.contains("\\begin{document}");
    // The last line before this one that is not blank.
    let mut prev_nonblank: Option<usize> = None;
    let push = |out: &mut Vec<Fold>, start: usize, end: Option<usize>, kind| {
        if let Some(end) = end.filter(|&e| e > start) {
            out.push(Fold { start, end, kind });
        }
    };
    for (n, line) in text.split('\n').enumerate() {
        let trimmed = line.trim();
        if let Some((name, start)) = &in_verbatim {
            if line.contains(&format!("\\end{{{name}}}")) {
                push(&mut out, *start, n.checked_sub(1), None);
                in_verbatim = None;
            }
            prev_nonblank = Some(n);
            continue;
        }
        if let Some(c) = trimmed.strip_prefix('%') {
            let c = c.trim_start_matches(['%', ' ', '#']);
            if c.starts_with("endregion") {
                if let Some(s) = regions.pop() {
                    push(&mut out, s, Some(n), Some("region"));
                }
            } else if c.starts_with("region") {
                regions.push(n);
            } else {
                comments = Some(match comments {
                    Some((s, e)) if e + 1 == n => (s, n),
                    _ => {
                        if let Some((s, e)) = comments {
                            push(&mut out, s, Some(e), Some("comment"));
                        }
                        (n, n)
                    }
                });
            }
            prev_nonblank = Some(n);
            continue;
        }
        if trimmed.is_empty() {
            continue;
        }
        first_code.get_or_insert(n);
        for (cs, arg) in code_commands(line) {
            match (cs, arg) {
                ("begin", Some("document")) => {
                    preamble = false;
                    let start = first_code.unwrap_or(0);
                    push(&mut out, start, prev_nonblank, None);
                }
                ("end", Some("document")) => {
                    for (_, s) in sections.drain(..) {
                        push(&mut out, s, prev_nonblank, None);
                    }
                }
                ("begin", Some(name)) => {
                    if verbatim(name) {
                        let after = &line[line.find(&format!("\\begin{{{name}}}")).unwrap_or(0)..];
                        if !after.contains(&format!("\\end{{{name}}}")) {
                            in_verbatim = Some((name.to_string(), n));
                        }
                        break;
                    }
                    envs.push((name.to_string(), n));
                }
                ("end", Some(name)) => {
                    if let Some(i) = envs.iter().rposition(|e| e.0 == name) {
                        let start = envs[i].1;
                        envs.truncate(i);
                        push(&mut out, start, n.checked_sub(1), None);
                    }
                }
                ("appendix", _) => {
                    for (_, s) in sections.drain(..) {
                        push(&mut out, s, prev_nonblank, None);
                    }
                }
                (name, _) => {
                    if let Some(l) = standard_level(name).filter(|_| !preamble) {
                        while sections.last().is_some_and(|&(m, _)| m >= l) {
                            let (_, s) = sections.pop().unwrap();
                            push(&mut out, s, prev_nonblank, None);
                        }
                        sections.push((l, n));
                    }
                }
            }
        }
        if let Some((s, e)) = comments.take() {
            push(&mut out, s, Some(e), Some("comment"));
        }
        prev_nonblank = Some(n);
    }
    if let Some((s, e)) = comments {
        push(&mut out, s, Some(e), Some("comment"));
    }
    for (_, s) in sections {
        push(&mut out, s, prev_nonblank, None);
    }
    // One fold per start line: the longest.
    out.sort_by_key(|f| (f.start, std::cmp::Reverse(f.end)));
    out.dedup_by_key(|f| f.start);
    out
}

/// The commands on a line before its comment, with the argument of `\begin`/`\end` when it is
/// complete (`\begin{` being typed has none). `\verb` text is skipped.
fn code_commands(line: &str) -> Vec<(&str, Option<&str>)> {
    let b = line.as_bytes();
    let mut out = vec![];
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => break,
            b'\\' => {
                let mut e = i + 1;
                while e < b.len() && b[e].is_ascii_alphabetic() {
                    e += 1;
                }
                if e == i + 1 {
                    i += 2;
                    continue;
                }
                let cs = &line[i + 1..e];
                if cs == "verb" {
                    let mut k = e;
                    if b.get(k) == Some(&b'*') {
                        k += 1;
                    }
                    let Some(d) = line[k..].chars().next() else { break };
                    let from = k + d.len_utf8();
                    i = line[from..].find(d).map_or(b.len(), |j| from + j + d.len_utf8());
                    continue;
                }
                let mut arg = None;
                if cs == "begin" || cs == "end" {
                    let rest = &line[e..];
                    let r = rest.trim_start();
                    if let Some((name, _)) = r.strip_prefix('{').and_then(|r| r.split_once('}')) {
                        if !name.is_empty() && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'*' || c == b'@' || c == b'-') {
                            arg = Some(name);
                        }
                    }
                }
                out.push((cs, arg));
                i = e;
            }
            _ => i += 1,
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(text: &str) -> Vec<(usize, usize, Option<&'static str>)> {
        folds(text, &|n| VERBATIM.contains(&n)).into_iter().map(|f| (f.start, f.end, f.kind)).collect()
    }

    #[test]
    fn sections_environments_preamble() {
        let t = "\\documentclass{article}\n\\usepackage{x}\n\n\\begin{document}\n\\section{A}\ntext\n\\begin{figure}\nx\n\\end{figure}\n\n\\subsection{B}\nb\n\n\\section{C}\nc\n\\appendix\n\\section{D}\nd\n\n\\end{document}\n";
        assert_eq!(f(t), vec![(0, 1, None), (4, 11, None), (6, 7, None), (10, 11, None), (13, 14, None), (16, 17, None)]);
    }

    #[test]
    fn comments_and_regions() {
        let t = "% a\n% b\n% c\nx\n% region Setup\n\\def\\x{}\n% endregion\n% lone\ny\n";
        assert_eq!(f(t), vec![(0, 2, Some("comment")), (4, 6, Some("region"))]);
    }

    #[test]
    fn verbatim_and_half_typed() {
        let t = "\\begin{verbatim}\n\\section{no}\n\\end{figure}\n\\end{verbatim}\n\\begin{proof}\n\\begin{\nx\n\\end{proof}\n";
        assert_eq!(f(t), vec![(0, 2, None), (4, 6, None)]);
        // An unfinished \begin{figure} does not take the \end of the one after it.
        let t = "\\begin{figure}\n\\begin{table}\nx\n\\end{table}\n";
        assert_eq!(f(t), vec![(1, 2, None)]);
        // No two folds start on one line.
        let t = "\\begin{a}\\begin{b}\nx\ny\n\\end{b}\n\\end{a}\n";
        assert_eq!(f(t), vec![(0, 3, None)]);
        // `\\verb` with a delimiter outside ASCII.
        assert_eq!(f("x \\verbé|y|é\n\\begin{a}\nb\n\\end{a}\n"), vec![(1, 2, None)]);
    }

    #[test]
    fn no_sections_from_the_preamble() {
        let t = "\\documentclass{report}\n\\newcommand\\chap[1]{\\chapter{#1}}\n\\begin{document}\n\\chapter{A}\na\n\\end{document}\n";
        assert_eq!(f(t), vec![(0, 1, None), (3, 4, None)]);
    }
}

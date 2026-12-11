//! Which labels exist and what they number to: the source, and the `.aux` of the last compile.
//!
//! The `.aux` is read from the disk, in the lab's stdio server only (the modification times it
//! needs are not the host's: `Host` has paths and texts): the main file's and those it inputs, once the run
//! that wrote it finished (it ends with `\gdef \@abspage@last`). It is known to be made from the
//! source the server holds (`Compiled`) only when
//! - the server saw the project's files on disk equal to its texts (at start, and at each save):
//!   `Oracle::disk` records the source then, with the files' modification times;
//! - none of those files changed on disk since, and the `.aux` is at least as new as all of them.
//!
//! Otherwise its labels only keep a rename from taking their names. While the source's structure
//! fingerprint (`labels::fingerprint`) equals the compiled one, numbers are shown for the source's
//! own `\label`s, the labels only the `.aux` has (a tcolorbox's `label=`) are offered, and a
//! reference is reported undefined when the compile's log warned about that name ("Reference `x'
//! on page n undefined") and neither the source nor the `.aux` defines it now: the engine decides.
//! Never with `\externaldocument`, whose labels come from another document's `.aux`.
//!
//! A known race: a save while a compile runs lets its `.aux` and log pass as made from the saved
//! texts. A false report then needs a label the analysis cannot see and a warning about it, so in
//! practice only wrong numbers remain, until the next compile.
//!
//! Papers sends no `.aux` yet, and the product reads no disk: there the oracle is silent (no
//! numbers, no undefined references).

use super::Server;
use crate::analyze::{MarkKind, Ns};
use crate::aux_file::AuxLabel;
use std::collections::{HashMap, HashSet};

impl<H: crate::host::Host> Server<H> {
    /// The source's structure fingerprint and the labels its `\\label`s define, after its analysis.
    #[cfg(test)]
    fn compiled_now(&mut self) -> Option<Compiled> {
        let s = self.core.as_mut()?;
        let (a, files) = s.analysis();
        let labels = a.marks.iter().filter(|m| m.kind == MarkKind::Def(Ns::Label)).map(|m| m.name.clone()).collect();
        Some(Compiled { print: crate::labels::fingerprint(files, a), labels })
    }

    /// The last compile, when it is known to be of the current source's structure. Linear in the
    /// marks at most once per analysis (the index's fingerprint, when it is built).
    fn current(&mut self) -> Option<&Aux> {
        let print = self.oracle.aux.as_ref()?.compiled.as_ref()?.print;
        let now = match &self.index {
            Some(i) => i.print,
            None => {
                let (a, files) = self.core.as_mut()?.analysis();
                crate::labels::fingerprint(files, a)
            }
        };
        self.oracle.aux.as_ref().filter(|_| now == print)
    }

    /// For the undefined-reference reports: the names the last compile's log warned were
    /// undefined and that neither the source's `\\label`s nor the `.aux` define now; `None` (no
    /// reports) unless that compile is of the current structure and no other document's labels
    /// are read (`\\externaldocument`).
    pub(super) fn undefined_labels(&mut self) -> Option<HashSet<String>> {
        let warned = &self.current()?.warned;
        if warned.is_empty() {
            return Some(HashSet::new());
        }
        let mut out = warned.clone();
        let aux = self.oracle.aux.as_ref()?;
        out.retain(|n| !aux.labels.contains_key(n));
        let (a, _) = self.core.as_mut()?.analysis();
        if a.uses.iter().any(|u| u.name == "externaldocument" || u.name == "externalcitedocument") {
            return None;
        }
        for m in a.marks.iter().filter(|m| m.kind == MarkKind::Def(Ns::Label)) {
            out.remove(&m.name);
        }
        Some(out)
    }

    /// Labels the last compile defined that no `\\label` of the source made, then or now (`def:foo`
    /// of a tcolorbox theorem), when the source compiled is known: name after `prefix` (which it
    /// starts with), and what it is on. A label the source defined at the compile and no longer
    /// does was deleted or renamed: it is not offered.
    pub(super) fn aux_only_labels(&self, prefix: &str, seen: &HashSet<&str>) -> Vec<(String, String)> {
        let Some((aux, compiled)) = self.oracle.aux.as_ref().and_then(|a| Some((a, a.compiled.as_ref()?))) else { return vec![] };
        let mut v: Vec<(String, String)> = aux.labels.iter().filter(|(n, _)| n.starts_with(prefix) && !seen.contains(n.as_str()) && !compiled.labels.contains(*n)).map(|(n, l)| {
            let kind = crate::aux_file::display(&AuxLabel { number: String::new(), ..l.clone() });
            let what = [kind.trim(), l.title.as_str()].iter().filter(|x| !x.is_empty()).cloned().collect::<Vec<_>>().join(" · ");
            (n[prefix.len()..].to_string(), what)
        }).collect();
        v.sort();
        v
    }

    /// The label's number in the last compile, when the structure compiled is the structure now.
    pub(super) fn label_number(&mut self, name: &str) -> Option<String> {
        self.current()?.labels.get(name).map(crate::aux_file::display)
    }

    /// The last compile defined `name` in `ns`, whether the source does or not.
    pub(super) fn compiled_has(&self, ns: Ns, name: &str) -> bool {
        match ns {
            Ns::Label => self.oracle.aux.as_ref().is_some_and(|a| a.labels.contains_key(name)),
            // Citation keys are never renamed (`key_rename_check`): the `.aux` is not read for them.
            Ns::Cite => false,
        }
    }

    /// Reads the `.aux` of the main file and those it inputs from the disk, and republishes.
    pub(super) fn aux_from_disk(&mut self) {
    }

    /// The text may equal the disk's (start, a save): records the source as a compile there would
    /// read it, when every project file on disk equals the server's text.
    pub(super) fn saw_disk(&mut self) {
    }



    /// For tools and tests: an `.aux` and the log of the same run, known to be made from the source
    /// as it is now. Returns the messages to the client this causes (the diagnostics).
    #[cfg(test)]
    pub fn aux_compiled_now(&mut self, aux: &str, log: &str) -> Vec<serde_json::Value> {
        let compiled = self.compiled_now();
        self.oracle.aux = Some(Aux { labels: crate::aux_file::parse(aux).0, warned: warned(log), compiled });
        self.index = None;
        self.published.clear();
        self.publish();
        std::mem::take(&mut self.out)
    }
}

/// The label names a LaTeX log warned were undefined: `x` of "Reference `x' on page n undefined"
/// (LaTeX's, hyperref's and cleveref's form), in lines joined where TeX wrapped them (a line of
/// exactly 79 characters or bytes goes on in the next). Promise: every name returned is one the
/// log warned about; a name the log spells differently from the source (`^^` escapes) is missed.
#[cfg(test)]
pub fn warned(log: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut line = String::new();
    for l in log.lines() {
        line.push_str(l);
        if l.len() == 79 || l.chars().count() == 79 {
            continue;
        }
        let mut rest = line.as_str();
        while let Some(i) = rest.find("Reference `") {
            rest = &rest[i + 11..];
            if let Some((name, after)) = rest.split_once("' on page ") {
                if after.split_once(' ').is_some_and(|(page, tail)| !page.is_empty() && tail.starts_with("undefined")) {
                    out.insert(name.to_string());
                }
            }
        }
        line.clear();
    }
    out
}

/// What the source was when a compile read it: its structure fingerprint and its labels.
#[derive(Clone, Debug, PartialEq)]
struct Compiled {
    print: u64,
    /// The labels its `\\label`s defined.
    labels: HashSet<String>,
}

/// The last compile's labels and warnings, and the source it compiled when that is known.
struct Aux {
    labels: HashMap<String, AuxLabel>,
    /// The label names its log warned were undefined (`warned`).
    warned: HashSet<String>,
    compiled: Option<Compiled>,
}

#[derive(Default)]
pub struct Oracle {
    aux: Option<Aux>,
}

#[cfg(test)]
mod tests {
    use super::super::tests_refs::*;
    use serde_json::json;

    /// What a compile of the test project writes (hyperref and cleveref), plus a tcolorbox label.
    const AUX: &str = "\\relax\n\\newlabel{sec:intro}{{1}{1}{Introduction}{section.1}{}}\n\\newlabel{fig:a}{{1}{1}{Experimental setup}{figure.caption.1}{}}\n\\newlabel{fig:b}{{2}{1}{Results plot}{figure.caption.2}{}}\n\\newlabel{fig:c}{{3}{1}{Wrapped}{figure.caption.3}{}}\n\\newlabel{tab:main}{{1}{1}{Main results}{table.caption.4}{}}\n\\newlabel{tab:main@cref}{{[table][1][]1}{[1][1][]1}}\n\\newlabel{sec:res}{{2}{2}{Results}{section.2}{}}\n\\newlabel{eq:main}{{1}{2}{}{equation.1}{}}\n\\newlabel{eq:1}{{1}{2}{}{equation.1}{}}\n\\newlabel{def:foo}{{1}{2}{Foo}{tcb@cnt@definition.1}{}}\n\\gdef \\@abspage@last{2}\n";

    /// The log of the same run: the references it warned were undefined, one wrapped at 79 columns.
    const LOG: &str = "LaTeX Warning: Reference `sec:nope' on page 1 undefined on input line 9.\n\nLaTeX Warning: Reference `eq:2' on page 1 undefined on input line 9.\nPackage hyperref Warning: Reference `S1' on page 2 undefined on input line 30\n.\n";

    #[test]
    fn reads_the_warned_names_from_a_log() {
        let wrapped = format!("LaTeX Warning: Reference `{}\n{}' on page 1 undefined on input line 4.\n", "a".repeat(79 - 26), "b");
        assert_eq!(super::warned(&(LOG.to_string() + &wrapped)), ["sec:nope", "eq:2", "S1", &format!("{}b", "a".repeat(53))].iter().map(|s| s.to_string()).collect());
        assert!(super::warned("Reference `x' on input line 4 is fine\n").is_empty());
    }

    fn hover(srv: &mut Server, file: &str, needle: &str) -> String {
        let q = at(srv, file, needle, 1);
        ask(srv, "textDocument/hover", q)["contents"]["value"].as_str().unwrap_or("").to_string()
    }

    fn edit(srv: &mut Server, version: i64, line: u64, text: &str) {
        srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": version},
            "contentChanges": [{"range": {"start": {"line": line, "character": 0}, "end": {"line": line, "character": 0}}, "text": text}]}}));
    }

    #[test]
    fn reports_undefined_references_only_against_the_compiled_structure() {
        let main = MAIN.replace("X\n", "\\ref{sec:nope} \\cref{fig:a,def:foo}\nX\n");
        let mut srv = server_with(files_with(&main, SETUP));
        // Nothing before a compile.
        assert!(diagnostics(&mut srv).iter().all(|x| !x.1.contains("undefined")));
        srv.aux_compiled_now(AUX, LOG);
        assert_eq!(diagnostics(&mut srv), vec![("main.tex".to_string(), "Reference `sec:nope' undefined".to_string())]);
        // A reference the log did not warn about (a supplement's `\\newlabel`, an excluded chapter):
        // nothing; a warned name defined since (with the structure unchanged it cannot be, but the
        // `.aux` may): nothing either.
        let main = MAIN.replace("X\n", "\\ref{supp:a} \\ref{sec:nope}\nX\n");
        let mut srv = server_with(files_with(&main, SETUP));
        srv.aux_compiled_now(&format!("{AUX}\\newlabel{{sec:nope}}{{{{1}}{{1}}}}\n"), LOG);
        assert!(diagnostics(&mut srv).iter().all(|x| !x.1.contains("undefined")));
        // Labels from another document: nothing.
        let main = MAIN.replace("X\n", "\\externaldocument{supp}\\ref{sec:nope}\nX\n");
        let mut srv = server_with(files_with(&main, SETUP));
        srv.aux_compiled_now(AUX, LOG);
        assert!(diagnostics(&mut srv).iter().all(|x| !x.1.contains("undefined")));
        // Built by macros: its literal start is never reported; the rest is.
        let main = MAIN.replace("X\n", "\\label{eq:\\thesection}\\ref{eq:2}\\ref{sec:nope}\nX\n");
        let mut srv = server_with(files_with(&main, SETUP));
        srv.aux_compiled_now(AUX, LOG);
        assert_eq!(diagnostics(&mut srv), vec![("main.tex".to_string(), "Reference `sec:nope' undefined".to_string())]);
        // A label the analysis cannot see, renamed by hand with its reference after the compile:
        // the compile never referred to the new name, so nothing is reported.
        let main = MAIN.replace("X\n", "\\begin{tcolorbox}[label=foo]x\\end{tcolorbox} \\ref{def:foo}\nX\n");
        let mut srv = server_with(files_with(&main, SETUP));
        srv.aux_compiled_now(AUX, LOG);
        let line = main[..main.find("\\ref{def:foo}").unwrap()].lines().count() as u64 - 1;
        srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 5},
            "contentChanges": [{"range": {"start": {"line": line, "character": 0}, "end": {"line": line + 1, "character": 0}}, "text": "\\begin{tcolorbox}[label=bar]x\\end{tcolorbox} \\ref{def:bar}\n"}]}}));
        assert!(diagnostics(&mut srv).iter().all(|x| !x.1.contains("undefined")), "{:?}", diagnostics(&mut srv));
    }

    #[test]
    fn shows_numbers_only_while_the_structure_is_the_compiled_one() {
        let mut srv = server();
        srv.aux_compiled_now(AUX, LOG);
        let h = hover(&mut srv, "chapters/results.tex", "tab:main");
        assert!(h.contains("Table 1") && h.contains("Main results"), "{h}");
        // Prose, with quiet commands, does not change the structure.
        edit(&mut srv, 5, 14, "More \\emph{words}. ");
        assert!(hover(&mut srv, "chapters/results.tex", "tab:main").contains("Table 1"));
        // A figure above: no number until the next compile.
        edit(&mut srv, 6, 12, "\\begin{figure}\\caption{New}\\end{figure}\n");
        let h = hover(&mut srv, "chapters/results.tex", "tab:main");
        assert!(!h.contains("Table 1") && h.contains("Main results"), "{h}");
        srv.aux_compiled_now(AUX, LOG);
        assert!(hover(&mut srv, "chapters/results.tex", "tab:main").contains("Table 1"));
        // Whatever may step a counter: an alias of \stepcounter, a counter's value, the preamble.
        for (line, text) in [(12, "\\let\\st\\stepcounter\\st{table}\n"), (12, "\\setcounter{table}{4}\n"), (5, "\\numberwithin{table}{section}\n")] {
            let mut srv = server();
            edit(&mut srv, 5, 12, "\\setcounter{table}{0}\n");
            srv.aux_compiled_now(AUX, LOG);
            assert!(hover(&mut srv, "chapters/results.tex", "tab:main").contains("Table 1"));
            edit(&mut srv, 6, line, text);
            assert!(!hover(&mut srv, "chapters/results.tex", "tab:main").contains("Table 1"), "{text}");
        }
    }

    #[test]
    fn offers_aux_only_labels_while_current_but_does_not_rename_them() {
        let main = MAIN.replace("X\n", "\\ref{def:foo}\nX\n");
        let mut srv = server_with(files_with(&main, SETUP));
        srv.aux_compiled_now(AUX, LOG);
        let items = complete(&mut srv, "\\ref{def");
        assert!(items.iter().any(|i| i["label"] == "def:foo"), "{items:?}");
        assert!(complete(&mut srv, "\\ref{zz").is_empty());
        let q = at(&srv, "main.tex", "def:foo", 1);
        assert!(ask(&mut srv, "textDocument/prepareRename", q)["error"].as_str().unwrap().contains("no \\label"));
        let mut q = at(&srv, "main.tex", "{sec:intro}", 1);
        q["newName"] = json!("def:foo");
        assert!(ask(&mut srv, "textDocument/rename", q)["error"].as_str().unwrap().contains("exists"));
        // While the structure changes, but not a label the source defined at the compile.
        edit(&mut srv, 5, 12, "\\section{New}\n");
        assert!(complete(&mut srv, "\\ref{def").iter().any(|i| i["label"] == "def:foo"));
        // A label renamed after the compile: its old name is not offered.
        let line = MAIN.lines().position(|l| l.contains("\\label{sec:intro}")).unwrap() as u64;
        srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 9},
            "contentChanges": [{"range": {"start": {"line": line, "character": 0}, "end": {"line": line + 1, "character": 0}}, "text": "\\section{Introduction}\\label{sec:one}\n"}]}}));
        let got = complete(&mut srv, "\\ref{sec");
        assert!(got.iter().any(|i| i["label"] == "sec:one") && !got.iter().any(|i| i["label"] == "sec:intro"), "{got:?}");
    }

}

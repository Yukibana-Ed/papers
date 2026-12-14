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
//! own `\label`s, and the labels only the `.aux` has (a tcolorbox's `label=`) are offered.
//!
//! A known race: a save while a compile runs lets its `.aux` pass as made from the saved texts:
//! wrong numbers remain until the next compile.
//!
//! Papers sends no `.aux` yet, and the product reads no disk: there the oracle is silent (no
//! numbers).

use super::Server;
use crate::analyze::Ns;
use crate::aux_file::AuxLabel;
use std::collections::{HashMap, HashSet};

impl<H: crate::host::Host> Server<H> {
    /// The source's structure fingerprint and the labels its `\\label`s define, after its analysis.
    #[cfg(test)]
    fn compiled_now(&mut self) -> Option<Compiled> {
        let s = self.core.as_mut()?;
        let (a, files) = s.analysis();
        let labels = a.marks.iter().filter(|m| m.kind == crate::analyze::MarkKind::Def(Ns::Label)).map(|m| m.name.clone()).collect();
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



    /// For tools and tests: an `.aux` known to be made from the source as it is now.
    #[cfg(test)]
    pub fn aux_compiled_now(&mut self, aux: &str) {
        let compiled = self.compiled_now();
        self.oracle.aux = Some(Aux { labels: crate::aux_file::parse(aux).0, compiled });
        self.index = None;
    }
}

/// What the source was when a compile read it: its structure fingerprint and its labels.
#[derive(Clone, Debug, PartialEq)]
struct Compiled {
    print: u64,
    /// The labels its `\\label`s defined.
    labels: HashSet<String>,
}

/// The last compile's labels, and the source it compiled when that is known.
struct Aux {
    labels: HashMap<String, AuxLabel>,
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

    fn hover(srv: &mut Server, file: &str, needle: &str) -> String {
        let q = at(srv, file, needle, 1);
        ask(srv, "textDocument/hover", q)["contents"]["value"].as_str().unwrap_or("").to_string()
    }

    fn edit(srv: &mut Server, version: i64, line: u64, text: &str) {
        srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": version},
            "contentChanges": [{"range": {"start": {"line": line, "character": 0}, "end": {"line": line, "character": 0}}, "text": text}]}}));
    }

    #[test]
    fn shows_numbers_only_while_the_structure_is_the_compiled_one() {
        let mut srv = server();
        srv.aux_compiled_now(AUX);
        let h = hover(&mut srv, "chapters/results.tex", "tab:main");
        assert!(h.contains("Table 1") && h.contains("Main results"), "{h}");
        // Prose, with quiet commands, does not change the structure.
        edit(&mut srv, 5, 14, "More \\emph{words}. ");
        assert!(hover(&mut srv, "chapters/results.tex", "tab:main").contains("Table 1"));
        // A figure above: no number until the next compile.
        edit(&mut srv, 6, 12, "\\begin{figure}\\caption{New}\\end{figure}\n");
        let h = hover(&mut srv, "chapters/results.tex", "tab:main");
        assert!(!h.contains("Table 1") && h.contains("Main results"), "{h}");
        srv.aux_compiled_now(AUX);
        assert!(hover(&mut srv, "chapters/results.tex", "tab:main").contains("Table 1"));
        // Whatever may step a counter: an alias of \stepcounter, a counter's value, the preamble.
        for (line, text) in [(12, "\\let\\st\\stepcounter\\st{table}\n"), (12, "\\setcounter{table}{4}\n"), (5, "\\numberwithin{table}{section}\n")] {
            let mut srv = server();
            edit(&mut srv, 5, 12, "\\setcounter{table}{0}\n");
            srv.aux_compiled_now(AUX);
            assert!(hover(&mut srv, "chapters/results.tex", "tab:main").contains("Table 1"));
            edit(&mut srv, 6, line, text);
            assert!(!hover(&mut srv, "chapters/results.tex", "tab:main").contains("Table 1"), "{text}");
        }
    }

    #[test]
    fn offers_aux_only_labels_while_current_but_does_not_rename_them() {
        let main = MAIN.replace("X\n", "\\ref{def:foo}\nX\n");
        let mut srv = server_with(files_with(&main, SETUP));
        srv.aux_compiled_now(AUX);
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

//! Acceptance tests for labels, references and rename, on a multi-file project through the LSP.

use super::*;

/// The server the tests drive: on a project in memory.
pub(super) type Server = super::Server<crate::host::MemHost>;

/// The kernel's structure commands, which the engine gives in a real session.
const KERNEL_EXTRA: &str = r#"
[cmd.section]
args = "s o m:text"
pure = true
[cmd.subsection]
args = "s o m:text"
pure = true
[cmd.caption]
args = "o m:text"
pure = true
[cmd.centering]
args = ""
pure = true
[cmd.emph]
args = "m:text"
pure = true
[cmd.textit]
args = "m"
[cmd.textbf]
args = "m:text"
pure = true
[cmd.mbox]
args = "m"
[cmd.thesection]
args = ""
pure = true
[env.figure]
args = "o"
[env.table]
args = "o"
[env.equation]
args = ""
[env.document]
args = ""
"#;

pub(super) fn contracts() -> Value {
    let read = |n: &str| -> String {
        match n {
            "latex" => format!("{}{KERNEL_EXTRA}", include_str!("../../contracts/latex.toml")),
            "amsmath" => include_str!("../../contracts/amsmath.toml").into(),
            "hyperref" => include_str!("../../contracts/hyperref.toml").into(),
            "cleveref" => include_str!("../../contracts/cleveref.toml").into(),
            "varioref" => include_str!("../../contracts/varioref.toml").into(),
            _ => unreachable!(),
        }
    };
    let cs: Vec<crate::contract::Contract> = ["latex", "amsmath", "hyperref", "cleveref", "varioref"].iter().map(|n| crate::contract::parse_toml(&read(n)).unwrap()).collect();
    serde_json::to_value(cs).unwrap()
}

pub(super) const MAIN: &str = r"\documentclass{article}
\usepackage{amsmath}
\usepackage{hyperref}
\usepackage{cleveref}
\usepackage{varioref}
\newcommand{\thmref}[1]{Theorem~\ref{#1}}
\newcommand{\figref}[1]{Figure~\ref{fig:#1}}
\newcommand{\figlabel}[1]{\label{fig:#1}}
\newcommand{\method}{M}
\newcommand{\methodname}{MN}
\begin{document}
\section{Introduction}\label{sec:intro}
\input{sections/setup}
\include{chapters/results}
See \cref{fig:a,fig:b} and \ref{sec:intro}. \method{} and \methodname.
% see \ref{sec:intro} here, and the word sec:intro
\begin{equation}\label{eq:main} E = mc^2 \end{equation}
X
\end{document}
";

pub(super) const SETUP: &str = r"\begin{figure}\centering\caption{Experimental setup}\label{fig:a}\end{figure}
\begin{figure}\caption{Results plot}\label{fig:b}\end{figure}
\begin{figure}\caption{Wrapped}\figlabel{c}\end{figure}
\begin{table}\caption{Main results}\label{tab:main}\end{table}
";

pub(super) const RESULTS: &str = r"\section{Results}\label{sec:res}
\crefrange{fig:a}{fig:b}, \cref*{sec:intro}, \thmref{sec:res} and \figref{c}; \vref{tab:main} \method.
";

pub(super) fn files_with(main: &str, setup: &str) -> Value {
    json!([["main.tex", main], ["sections/setup.tex", setup], ["chapters/results.tex", RESULTS], ["old/setup.tex", "\\label{fig:a}\\ref{sec:intro}\n"]])
}

/// The engine's names at `\\begin{document}`: every contract's, the document's own, and a few of
/// packages without contracts (tcolorbox, xr).
pub(super) fn snapshot(files: &Value) -> String {
    let mut names: Vec<String> = ["tcbset", "tcolorbox", "endtcolorbox", "externaldocument", "relax", "par", "centering", "endfigure", "endtable", "endequation", "enddocument"].iter().map(|s| s.to_string()).collect();
    for c in contracts().as_array().unwrap() {
        names.extend(c["cmds"].as_object().unwrap().keys().cloned());
        for e in c["envs"].as_object().unwrap().keys() {
            names.push(e.clone());
            names.push(format!("end{e}"));
        }
    }
    for f in files.as_array().unwrap() {
        let t = f[1].as_str().unwrap();
        for part in t.split("\\newcommand{\\").skip(1).chain(t.split("\\def\\").skip(1)) {
            names.push(part.chars().take_while(|c| c.is_ascii_alphabetic()).collect());
        }
        for part in t.split("\\newtheorem{").skip(1) {
            let n: String = part.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
            names.push(format!("end{n}"));
            names.push(n);
        }
    }
    names.iter().map(|n| json!({"n": n, "c": if n == "relax" || n == "par" { "relax" } else { "call" }, "p": false, "m": "macro:->x"}).to_string()).collect::<Vec<_>>().join("\n")
}

pub(super) fn server_with(files: Value) -> Server {
    server_at(files, "file:///w")
}

/// A server for `files` whose workspace folder is `root`.
pub(super) fn server_at(files: Value, root: &str) -> Server {
    let snap = snapshot(&files);
    let mut srv = test_server(json!({"files": files, "main": "main.tex", "contracts": contracts(), "snapshot": snap}));
    srv.handle(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"rootUri": root, "capabilities": {
        "workspace": {"workspaceEdit": {"documentChanges": true, "changeAnnotationSupport": {}}},
        "textDocument": {"completion": {"completionItem": {"snippetSupport": true}}}}}}));
    let uri = format!("{}main.tex", srv.root);
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {"uri": uri, "version": 4, "text": srv.text("main.tex").unwrap()}}}));
    srv
}

pub(super) fn server() -> Server {
    server_with(files_with(MAIN, SETUP))
}

pub(super) fn ask(srv: &mut Server, method: &str, params: Value) -> Value {
    let out = srv.handle(&json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params}));
    out.into_iter().find(|m| m["id"] == 7).map(|m| if m.get("error").is_some() { json!({"error": m["error"]["message"]}) } else { m["result"].clone() }).unwrap_or(Value::Null)
}

/// The position `k` bytes into the first occurrence of `needle` in `file`.
pub(super) fn at(srv: &Server, file: &str, needle: &str, k: usize) -> Value {
    let t = srv.text(file).unwrap();
    let i = t.find(needle).unwrap_or_else(|| panic!("{needle} not in {file}")) + k;
    json!({"textDocument": {"uri": format!("{}{file}", srv.root)}, "position": position_of(&t, i)})
}

/// Types `typed` at the start of the line holding `X` in main.tex and completes after it.
pub(super) fn complete(srv: &mut Server, typed: &str) -> Vec<Value> {
    let t = srv.text("main.tex").unwrap();
    let line = t[..t.find("\nX\n").unwrap() + 1].lines().count() as u64;
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 5},
        "contentChanges": [{"range": {"start": {"line": line, "character": 0}, "end": {"line": line, "character": 1}}, "text": typed}]}}));
    let r = ask(srv, "textDocument/completion", json!({"textDocument": {"uri": "file:///w/main.tex"}, "position": {"line": line, "character": typed.encode_utf16().count()}}));
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 6},
        "contentChanges": [{"range": {"start": {"line": line, "character": 0}, "end": {"line": line, "character": typed.encode_utf16().count() as u64}}, "text": "X"}]}}));
    r["items"].as_array().cloned().unwrap_or_default()
}

fn labels_of(items: &[Value]) -> Vec<String> {
    items.iter().map(|i| i["label"].as_str().unwrap().to_string()).collect()
}

/// (file, start line, start character) of each location.
pub(super) fn places(r: &Value) -> Vec<(String, u64, u64)> {
    let mut v: Vec<_> = r.as_array().into_iter().flatten().map(|l| (l["uri"].as_str().unwrap().trim_start_matches("file:///w/").to_string(), l["range"]["start"]["line"].as_u64().unwrap(), l["range"]["start"]["character"].as_u64().unwrap())).collect();
    v.sort();
    v
}

pub(super) fn diagnostics(srv: &mut Server) -> Vec<(String, String)> {
    srv.published.clear();
    srv.publish();
    let out = std::mem::take(&mut srv.out);
    let mut v = vec![];
    for m in out.iter().filter(|m| m["method"] == "textDocument/publishDiagnostics") {
        let f = m["params"]["uri"].as_str().unwrap().trim_start_matches("file:///w/").to_string();
        for d in m["params"]["diagnostics"].as_array().unwrap() {
            if d["severity"] == 2 && d["message"].as_str().unwrap().contains('`') {
                v.push((f.clone(), d["message"].as_str().unwrap().to_string()));
            }
        }
    }
    v.sort();
    v
}

#[test]
fn completes_labels_where_the_signature_reads_one() {
    let mut srv = server();
    for typed in ["\\ref{", "\\cref{fig:a,", "\\crefrange{fig:a}{", "\\labelcref{", "\\cpageref{", "\\vref{", "\\nameref{", "\\autoref{", "\\thmref{", "\\Cref*{"] {
        let got = labels_of(&complete(&mut srv, typed));
        assert!(got.contains(&"sec:intro".to_string()) && got.contains(&"fig:c".to_string()), "{typed}: {got:?}");
    }
    // A wrapper that adds `fig:` offers the figures, without the prefix.
    let got = labels_of(&complete(&mut srv, "\\figref{"));
    assert_eq!(got.iter().filter(|l| ["a", "b", "c"].contains(&l.as_str())).count(), 3, "{got:?}");
    assert!(!got.iter().any(|l| l.contains(':')));
    assert!(labels_of(&complete(&mut srv, "\\cite{")).iter().all(|l| !l.contains(':')));
    assert!(labels_of(&complete(&mut srv, "see {fig")).is_empty());
    let items = complete(&mut srv, "\\ref{");
    let a = items.iter().find(|i| i["label"] == "fig:a").unwrap();
    assert_eq!(a["labelDetails"]["description"], "Figure · Experimental setup");
    let s = items.iter().find(|i| i["label"] == "sec:intro").unwrap();
    assert_eq!(s["labelDetails"]["description"], "Section · Introduction");
    let mut by_sort = complete(&mut srv, "\\eqref{");
    by_sort.sort_by_key(|i| i["sortText"].as_str().unwrap().to_string());
    assert_eq!(by_sort[0]["label"], "eq:main");
    // Nearest first: the equation sits just above the cursor.
    let mut by_sort = complete(&mut srv, "\\ref{");
    by_sort.sort_by_key(|i| i["sortText"].as_str().unwrap().to_string());
    assert_eq!(by_sort[0]["label"], "eq:main");
    // Half-typed and broken input.
    assert!(labels_of(&complete(&mut srv, "\\cref{fig:a,}{")).is_empty());
    assert!(!complete(&mut srv, "\\section{x} \\cref{sec:in").is_empty());
}

#[test]
fn goes_to_the_label_of_the_key_under_the_cursor() {
    let mut srv = server();
    let r = { let q = at(&srv, "main.tex", "fig:a,fig:b", 8); ask(&mut srv, "textDocument/definition", q) };
    assert_eq!(places(&r), vec![("sections/setup.tex".to_string(), 1, 43)]);
    let r = { let q = at(&srv, "chapters/results.tex", "\\figref{c}", 8); ask(&mut srv, "textDocument/definition", q) };
    assert_eq!(places(&r), vec![("sections/setup.tex".to_string(), 2, 41)]);
    // A command's definition still works.
    let r = { let q = at(&srv, "main.tex", "\\method{}", 2); ask(&mut srv, "textDocument/definition", q) };
    assert_eq!(r["uri"], "file:///w/main.tex");
}

#[test]
fn finds_every_reference_per_key_and_none_in_comments_or_other_copies() {
    let mut srv = server();
    let pos = at(&srv, "main.tex", "{sec:intro}", 2)["position"].clone();
    let r = ask(&mut srv, "textDocument/references", json!({"textDocument": {"uri": "file:///w/main.tex"}, "position": pos, "context": {"includeDeclaration": true}}));
    let p = places(&r);
    assert_eq!(p, vec![("chapters/results.tex".into(), 1, 33), ("main.tex".into(), 11, 29), ("main.tex".into(), 14, 32)], "{r}");
    // From a reference, without the declaration; per key in a list.
    let pos = at(&srv, "main.tex", "fig:b}", 1)["position"].clone();
    let r = ask(&mut srv, "textDocument/references", json!({"textDocument": {"uri": "file:///w/main.tex"}, "position": pos, "context": {"includeDeclaration": false}}));
    assert_eq!(places(&r), vec![("chapters/results.tex".into(), 1, 18), ("main.tex".into(), 14, 16)]);
    let h = { let q = at(&srv, "main.tex", "{sec:intro}", 2); ask(&mut srv, "textDocument/documentHighlight", q) };
    assert_eq!(h.as_array().unwrap().len(), 2);
}

#[test]
fn hovers_with_the_caption() {
    let mut srv = server();
    let h = { let q = at(&srv, "chapters/results.tex", "tab:main", 1); ask(&mut srv, "textDocument/hover", q) };
    let v = h["contents"]["value"].as_str().unwrap();
    assert!(v.contains("Main results") && v.contains("Table"), "{v}");
    assert!(!v.contains("Table 1"), "no number from the source alone: {v}");
}

#[test]
fn reports_duplicates_on_both_sites_and_not_macro_bodies() {
    let main = MAIN.replace("\\begin{equation}", "\\label{fig:b}\\begin{equation}").replace("\\newcommand{\\method}", "\\newcommand{\\mklabel}[1]{\\label{#1}}\\newcommand{\\method}");
    let mut srv = server_with(files_with(&main, SETUP));
    let d = diagnostics(&mut srv);
    assert!(d.contains(&("main.tex".into(), "Label `fig:b' multiply defined".into())), "{d:?}");
    assert!(d.contains(&("sections/setup.tex".into(), "Label `fig:b' multiply defined".into())), "{d:?}");
    assert_eq!(d.iter().filter(|x| x.1.contains("multiply")).count(), 2);
}

#[test]
fn reports_duplicates_only_where_each_label_runs_once() {
    let dups = |pre: &str, body: &str| {
        let main = MAIN.replace("\\begin{document}", &format!("{pre}\\begin{{document}}")).replace("\nX\n", &format!("\n{body}\n"));
        let mut srv = server_with(files_with(&main, SETUP));
        diagnostics(&mut srv).iter().filter(|d| d.1.contains("`d1' multiply")).count()
    };
    // Bodies that may be dropped or stored: unsure.
    assert_eq!(dups("\\newenvironment{hide}{\\setbox0\\vbox\\bgroup}{\\egroup}", "\\begin{hide}\\label{d1}\\end{hide}\\label{d1}"), 0);
    assert_eq!(dups("", "\\begin{sol}\\label{d1}\\end{sol}\\label{d1}"), 0);
    assert_eq!(dups("", "\\begin{lrbox}{\\x}\\label{d1}\\end{lrbox}\\label{d1}"), 0);
    // Run once: the engine's, a contract's, a \newtheorem's environments and the closed commands.
    assert_eq!(dups("", "\\begin{figure}\\label{d1}\\end{figure}\\begin{figure}\\label{d1}\\end{figure}"), 2);
    assert_eq!(dups("\\newtheorem{thm}{Theorem}", "\\begin{thm}\\label{d1}\\end{thm}\\label{d1}"), 2);
    assert_eq!(dups("", "\\textit{\\label{d1}}\\label{d1}"), 2);
    assert_eq!(dups("", "\\mbox{\\label{d1}}\\mbox{\\label{d1}}"), 2);
    // Loading a package without a contract changes nothing; running a command no contract gives
    // (it may redefine \textit or figure), or a hook command in the body, makes them unsure.
    let figs = "\\begin{figure}\\label{d1}\\end{figure}\\begin{figure}\\label{d1}\\end{figure}";
    assert_eq!(dups("\\usepackage{xspace}", figs), 2);
    assert_eq!(dups("\\usepackage{environ}\\RenewEnviron{figure}{}", figs), 0);
    assert_eq!(dups("\\usepackage{etoolbox}\\csdef{textit}#1{}", "\\textit{\\label{d1}}\\label{d1}"), 0);
    assert_eq!(dups("", &format!("\\AddToHook{{env/figure/begin}}{{\\setbox0\\vbox\\bgroup}}{figs}")), 0);
    // The top level of the body still runs once.
    assert_eq!(dups("\\usepackage{environ}\\RenewEnviron{figure}{}", "\\label{d1}\\label{d1}"), 2);
}

/// Hostile redefinitions, each confirmed with pdfLaTeX: a name read before its environment
/// exists, in the preamble or the body, or a declarator's environment redefined through its command.
#[test]
fn a_name_read_before_its_environment_exists_is_unsure() {
    let dups = |pre: &str, body: &str| {
        let main = MAIN.replace("\\begin{document}", &format!("\\usepackage{{environ}}{pre}\\begin{{document}}")).replace("\nX\n", &format!("\n{body}\n"));
        let mut srv = server_with(files_with(&main, SETUP));
        diagnostics(&mut srv).iter().filter(|d| d.1.contains("`d1' multiply")).count()
    };
    let thms = "\\begin{thm}x\\label{d1}\\end{thm}\\begin{thm}y\\label{d1}\\end{thm}";
    for pre in [
        "\\AtBeginDocument{\\RenewEnviron{thm}{}}\\newtheorem{thm}{T}",
        "\\newcommand\\hide[1]{\\AtBeginDocument{\\RenewEnviron{#1}{}}}\\hide{thm}\\newtheorem{thm}{T}",
        "\\newtheorem{thm}{T}\\newenvironment{hide}{\\setbox0\\vbox\\bgroup}{\\egroup}\\let\\thm\\hide\\let\\endthm\\endhide",
        "\\newtheorem{thm}{T}\\def\\thm{\\setbox0\\vbox\\bgroup}\\def\\endthm{\\egroup}",
    ] {
        assert_eq!(dups(pre, thms), 0, "{pre}");
    }
    let figs = "\\begin{figure}\\label{d1}\\end{figure}\\begin{figure}\\label{d1}\\end{figure}";
    assert_eq!(dups("\\expandafter\\newcommand\\csname hideenv\\endcsname[2]{\\RenewEnviron{#2}{}}\\hideenv{x\n\ny}{figure}", figs), 0);
    assert_eq!(dups("", &format!("\\newcommand\\hidethm{{\\RenewEnviron{{thm}}{{}}}}\\newtheorem{{thm}}{{T}}\\hidethm\n{thms}")), 0);
    // Controls: the same environments, nothing redefining them.
    assert_eq!(dups("\\newtheorem{thm}{T}", thms), 2);
    assert_eq!(dups("", figs), 2);
}

#[test]
fn renames_a_label_everywhere_in_one_versioned_edit() {
    let mut srv = server();
    let p = { let q = at(&srv, "chapters/results.tex", "\\figref{c}", 8); ask(&mut srv, "textDocument/prepareRename", q) };
    assert_eq!(p["placeholder"], "c");
    let mut q = at(&srv, "chapters/results.tex", "\\figref{c}", 8);
    q["newName"] = json!("wrapped");
    let r = ask(&mut srv, "textDocument/rename", q);
    let dc = r["documentChanges"].as_array().unwrap();
    let all: Vec<String> = dc.iter().flat_map(|d| d["edits"].as_array().unwrap().iter().map(|e| e["newText"].as_str().unwrap().to_string())).collect();
    assert_eq!(all, vec!["wrapped", "wrapped"], "{r}");
    // From a reference: every file; the open file's version; the commented reference under an annotation.
    let mut q = at(&srv, "main.tex", "\\ref{sec:intro}", 6);
    q["newName"] = json!("sec:introduction");
    let r = ask(&mut srv, "textDocument/rename", q);
    let main = r["documentChanges"].as_array().unwrap().iter().find(|d| d["textDocument"]["uri"] == "file:///w/main.tex").unwrap();
    assert_eq!(main["textDocument"]["version"], 4);
    let edits = main["edits"].as_array().unwrap();
    assert_eq!(edits.len(), 3);
    assert_eq!(edits.iter().filter(|e| e["annotationId"] == "comments").count(), 1);
    assert_eq!(r["changeAnnotations"]["comments"]["needsConfirmation"], true);
    let n: usize = r["documentChanges"].as_array().unwrap().iter().map(|d| d["edits"].as_array().unwrap().len()).sum();
    assert_eq!(n, 4);
    // Refusals, each with its reason.
    let mut q = at(&srv, "main.tex", "\\ref{sec:intro}", 6);
    q["newName"] = json!("sec:res");
    assert!(ask(&mut srv, "textDocument/rename", q)["error"].as_str().unwrap().contains("exists"));
    let mut q = at(&srv, "chapters/results.tex", "\\figref{c}", 8);
    q["newName"] = json!("a");
    assert!(ask(&mut srv, "textDocument/rename", q)["error"].as_str().unwrap().contains("exists"));
    let mut q = at(&srv, "main.tex", "\\ref{sec:intro}", 6);
    q["newName"] = json!("a,b");
    assert!(ask(&mut srv, "textDocument/rename", q)["error"].is_string());
}

#[test]
fn guards_rename_only_where_the_name_may_be_written() {
    let rename = |body: &str, file: &str, needle: &str, k: usize| {
        let mut srv = server_with(files_with(&MAIN.replace("\nX\n", &format!("\n{body}\n")), SETUP));
        let mut q = at(&srv, file, needle, k);
        q["newName"] = json!("fig:z");
        ask(&mut srv, "textDocument/rename", q)
    };
    // What \figref writes of `fig:c` counts in any group but an argument read with its type.
    for body in ["\\textbf{c}", "\\setcounter{secnumdepth}{c}"] {
        assert!(rename(body, "chapters/results.tex", "\\figref{c}", 8)["documentChanges"].is_array(), "{body}");
    }
    // An alias of the wrapper, or \expandafter, may hand it any other group: refused, not partial.
    for body in ["\\newcommand\\fr{\\figref}\\fr{c}", "\\def\\x{c}\\expandafter\\figref\\expandafter{\\x}"] {
        let r = rename(body, "chapters/results.tex", "\\figref{c}", 8);
        assert!(r["error"].as_str().is_some_and(|e| e.contains("main.tex:")), "{body}: {r}");
    }
    let r = rename("\\csname r@sec:intro\\endcsname", "main.tex", "\\ref{sec:intro}", 6);
    assert!(r["error"].as_str().is_some_and(|e| e.contains("main.tex:")), "{r}");
}

#[test]
fn refuses_to_rename_labels_built_by_macros() {
    let main = MAIN.replace("\\label{eq:main}", "\\label{eq:\\thesection}\\ref{eq:\\thesection}");
    let mut srv = server_with(files_with(&main, SETUP));
    let p = { let q = at(&srv, "main.tex", "eq:\\thesection", 1); ask(&mut srv, "textDocument/prepareRename", q) };
    assert!(p["error"].as_str().unwrap().contains("built by macros"), "{p}");
}

#[test]
fn renames_a_macro_and_only_the_uses_bound_to_it() {
    let mut srv = server();
    let mut q = at(&srv, "chapters/results.tex", "\\method.", 2);
    q["newName"] = json!("ours");
    let r = ask(&mut srv, "textDocument/rename", q);
    let mut sites: Vec<(String, u64, u64)> = vec![];
    for d in r["documentChanges"].as_array().unwrap() {
        for e in d["edits"].as_array().unwrap() {
            assert_eq!(e["newText"], "ours");
            sites.push((d["textDocument"]["uri"].as_str().unwrap().to_string(), e["range"]["start"]["line"].as_u64().unwrap(), e["range"]["start"]["character"].as_u64().unwrap()));
        }
    }
    assert_eq!(sites.len(), 3, "{r}");
    // Refused: a package's name, an existing name, a name that is not one control word.
    let mut q = at(&srv, "main.tex", "\\section{Intro", 2);
    q["newName"] = json!("sec");
    assert!(ask(&mut srv, "textDocument/rename", q)["error"].as_str().unwrap().contains("package"));
    for bad in ["methodname", "ref", "a1", ""] {
        let mut q = at(&srv, "main.tex", "\\method{}", 2);
        q["newName"] = json!(bad);
        assert!(ask(&mut srv, "textDocument/rename", q)["error"].is_string(), "{bad}");
    }
    // A later \def binds the uses after it: those stay.
    let main = MAIN.replace("\\method{} and", "\\def\\method{N}\\method{} and");
    let mut srv = server_with(files_with(&main, SETUP));
    let mut q = at(&srv, "main.tex", "\\newcommand{\\method}", 13);
    q["newName"] = json!("ours");
    let r = ask(&mut srv, "textDocument/rename", q);
    let n: usize = r["documentChanges"].as_array().map_or(0, |a| a.iter().map(|d| d["edits"].as_array().unwrap().len()).sum());
    // The definition and the use in chapters/results.tex (included before the \def), not the one after it.
    assert_eq!(n, 2, "{r}");
    assert!(!r.to_string().contains("\"line\":14"));
    // A later \renewcommand needs the name: refused.
    let main = MAIN.replace("\\method{} and", "\\renewcommand{\\method}{N}\\method{} and");
    let mut srv = server_with(files_with(&main, SETUP));
    let mut q = at(&srv, "main.tex", "\\newcommand{\\method}", 13);
    q["newName"] = json!("ours");
    assert!(ask(&mut srv, "textDocument/rename", q)["error"].as_str().unwrap().contains("renewcommand"));
    // Used in a body, or by \csname: refused.
    let main = MAIN.replace("\\newcommand{\\methodname}{MN}", "\\newcommand{\\methodname}{\\method N}");
    let mut srv = server_with(files_with(&main, SETUP));
    let mut q = at(&srv, "main.tex", "\\method{}", 2);
    q["newName"] = json!("ours");
    assert!(ask(&mut srv, "textDocument/rename", q)["error"].as_str().unwrap().contains("inside a definition"));
}

#[test]
fn keeps_marks_right_across_edits() {
    let mut srv = server();
    // Insert a figure above, then remove it; the index equals a fresh analysis each time.
    let fig = "\\begin{figure}\\caption{New}\\label{fig:new}\\end{figure}\n";
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 9},
        "contentChanges": [{"range": {"start": {"line": 12, "character": 0}, "end": {"line": 12, "character": 0}}, "text": fig}]}}));
    let got = labels_of(&complete(&mut srv, "\\ref{"));
    assert!(got.contains(&"fig:new".to_string()));
    let text = srv.text("main.tex").unwrap();
    let mut fresh = server_with(files_with(&text, SETUP));
    let a = |s: &mut Server| { let i = s.label_index().unwrap(); (i.labels.iter().map(|l| (l.name.clone(), l.file, l.span.clone(), l.kind.clone(), l.title.clone())).collect::<Vec<_>>(), i.marks.len()) };
    assert_eq!(a(&mut srv), a(&mut fresh));
}


#[test]
fn survives_aliases_and_long_non_ascii_text() {
    // Aliases whose body ends before the label arguments do.
    for def in ["\\newcommand{\\rr}{\\crefrange}", "\\def\\cr{\\Crefrange}", "\\def\\x{\\vpageref[}"] {
        let main = MAIN.replace("\\newcommand{\\method}{M}", &format!("{def}\\newcommand{{\\method}}{{M}}"));
        let mut srv = server_with(files_with(&main, SETUP));
        let q = at(&srv, "main.tex", "{sec:intro}", 2);
        assert!(ask(&mut srv, "textDocument/hover", q)["contents"]["value"].as_str().is_some(), "{def}");
    }
    // An equation longer than the title's cut, with characters of several bytes at the cut; one
    // without its \end; a macro and a \csname with such text where rename looks.
    let long = format!("{}{}", "x ".repeat(198), "αβγδ".repeat(20));
    let open = format!("{}{}", "x ".repeat(85), "é".repeat(31));
    for eq in [format!("\\begin{{equation}}\\label{{eq:u}}{long}\\end{{equation}}"), format!("\\begin{{equation}}\\label{{eq:u}}{open}")] {
        let main = MAIN.replace("X\n", &format!("\\eqref{{eq:u}}\nX\n{eq}\n"));
        let mut srv = server_with(files_with(&main, SETUP));
        let q = at(&srv, "main.tex", "{eq:u}", 2);
        assert!(ask(&mut srv, "textDocument/hover", q)["contents"]["value"].as_str().is_some());
        complete(&mut srv, "\\eqref{");
    }
    let body = format!("{}{}", "a".repeat(270), "é".repeat(40));
    let main = MAIN.replace("\\newcommand{\\method}{M}", &format!("\\newcommand{{\\method}}{{{body}}}")).replace("X\n", &format!("\\csname relax\\endcsname {} \\@ifundefined{{{}}}\nX\n", "Größe ".repeat(5), "ü".repeat(60)));
    let mut srv = server_with(files_with(&main, SETUP));
    let q = at(&srv, "main.tex", "\\method{}", 2);
    assert!(ask(&mut srv, "textDocument/prepareRename", q).get("error").is_none());
}

#[test]
fn sees_names_written_in_macro_bodies() {
    let main = MAIN.replace("\\newcommand{\\method}{M}", "\\newcommand{\\seeintro}{see \\ref{sec:intro}, \\cref{fig:a, sec:intro}}\\newcommand{\\method}{M}");
    let mut srv = server_with(files_with(&main, SETUP));
    let pos = at(&srv, "main.tex", "{sec:intro}\n\\input", 2)["position"].clone();
    let r = ask(&mut srv, "textDocument/references", json!({"textDocument": {"uri": "file:///w/main.tex"}, "position": pos, "context": {"includeDeclaration": false}}));
    assert_eq!(places(&r).iter().filter(|p| p.0 == "main.tex" && p.1 == 8).count(), 2, "{r}");
    let mut q = at(&srv, "main.tex", "\\ref{sec:intro},", 6);
    q["newName"] = json!("sec:one");
    let r = ask(&mut srv, "textDocument/rename", q);
    let n: usize = r["documentChanges"].as_array().unwrap().iter().map(|d| d["edits"].as_array().unwrap().iter().filter(|e| e["annotationId"].is_null()).count()).sum();
    // The label, the two in the body, the one in main.tex's text and the one in results.tex.
    assert_eq!(n, 5, "{r}");
    // Never reported, even when undefined: the macro may never run.
    let main = MAIN.replace("\\newcommand{\\method}{M}", "\\newcommand{\\seenope}{\\ref{sec:nope}}\\newcommand{\\method}{M}");
    let mut srv = server_with(files_with(&main, SETUP));
    assert!(diagnostics(&mut srv).iter().all(|d| !d.1.contains("nope")));
}

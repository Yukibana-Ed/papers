//! Acceptance tests of the outline, folding and workspace symbols through LSP messages, on a
//! project of ten `\input` files whose engine names are real meanings dumped from pdfTeX (report,
//! amsthm, thmtools, tcolorbox: `testdata/outline-snap.jsonl`).

use super::*;

type Server = super::Server<crate::host::MemHost>;

const MAIN: &str = "\\documentclass{report}\n\\usepackage{amsthm}\n\\usepackage{thmtools}\n\\newtheorem{lemma}{Lemma}\n\\declaretheorem[name=Definition]{defn}\n\\newtcbtheorem{prop}{Proposition}{}{prop}\n\\newcommand\\chap[1]{\\chapter{#1}}\n\\newcommand\\experiment[2][]{\\section{Experiment: #2}}\n\\newcommand\\evalsys{EvalSys}\n\\newcommand\\acknowledgments{\\section*{Acknowledgments}}\n\\newenvironment{evalbox}{}{}\n\\begin{document}\n\\input{sections/01}\n\\input{sections/02}\n\\input{sections/03}\n\\input{sections/04}\n\\input{sections/05}\n\\input{sections/06}\n\\input{sections/07}\n\\input{sections/08}\n\\input{sections/09}\n\\input{sections/10}\n\\end{document}\n\\section{After the end}\n";

fn files() -> Vec<(String, String)> {
    let s = |n: &str, t: &str| (format!("paper/sections/{n}.tex"), t.to_string());
    vec![
        ("paper/main.tex".into(), MAIN.into()),
        s("01", "\\chap{Introduction}\\label{chap:intro}\nText.\n\\section[Short]{Long $x$ \\emph{y}}\n\\subsection{Sub}\n\\paragraph{Para}\nText.\n"),
        s("02", "\\section*{Acknowledgements}\n% \\section{Commented}\n\\iffalse\n\\section{Hidden}\n\\else\n\\section{Shown}\n\\fi\n\\iffalse\n\\section{Hidden too}\n\\fi\n\\acknowledgments\n"),
        s("03", "\\subsection{Orphan}\n\\begin{figure}\n\\caption{A plot of the evaluation results over many runs, long enough to be cut somewhere}\\label{fig:plot}\n\\end{figure}\n\n\\section{Evaluation}\\label{sec:eval}\n\\begin{lemma}[Flat base change]\\label{lem:x}\nx\n\\end{lemma}\n\\begin{equation}x\\end{equation}\n\\subsection{More}\n\\begin{table}\\caption{Numbers}\\end{table}\n\\subsubsubsection{Deep}\n\\begin{claim}\\end{claim}\n"),
        s("04", "\\experiment{Speed}\n\\begin{defn}[Graph]\\end{defn}\n\\begin{prop}{Bound}{b}\\end{prop}\n\\newcommand\\foo{\\section{InBody}}\n"),
        s("05", "\\section{\\evalsys}\n\\section{\\texorpdfstring{$\\alpha$}{alpha} decay}\n"),
        s("06", "\\chapter{Second}\n"),
        s("07", "\\section{Verb}\n\\begin{verbatim}\n\\section{Not}\n\\end{verbatim}\n"),
        s("08", "\\appendix\n\\chap{Proofs}\n\\section{Details}\n"),
        s("09", "\\section{Half\n\nText.\n"),
        s("10", "\\bibliography{refs}\n"),
        ("paper/refs.bib".into(), "@article{knuth84, title = {Literate Evaluation of Programs}}\n@book{lamport94, title = {LaTeX}}\n".into()),
        ("paper/old/refs.bib".into(), "@article{wrong1, title = {Evaluation, old}}\n".into()),
        ("paper/old/draft.tex".into(), "\\section{Evaluation, old}\\label{sec:evalold}\n".into()),
    ]
}

fn server_with(files: Vec<(String, String)>, placement: Value) -> Server {
    let init = json!({"files": files, "main": "paper/main.tex", "contracts": super::tests_refs::contracts(), "snapshot": include_str!("../testdata/outline-snap.jsonl"), "placement": placement});
    let mut srv = test_server(init);
    srv.handle(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"rootUri": "file:///w", "capabilities": {"experimental": {"papers": true}}}}));
    srv
}

fn server() -> Server {
    server_with(files(), Value::Null)
}

fn ask(srv: &mut Server, method: &str, params: Value) -> Value {
    let out = srv.handle(&json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params}));
    out.into_iter().find(|m| m["id"] == 7).map(|m| m["result"].clone()).unwrap_or(Value::Null)
}

fn edit(srv: &mut Server, file: &str, (sl, sc): (usize, usize), (el, ec): (usize, usize), text: &str) {
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": format!("file:///w/paper/{file}"), "version": 2},
        "contentChanges": [{"range": {"start": {"line": sl, "character": sc}, "end": {"line": el, "character": ec}}, "text": text}]}}));
}

/// The tree as indented lines: `name [detail]`.
fn lines(v: &Value, depth: usize, out: &mut Vec<String>) {
    for s in v.as_array().unwrap() {
        let d = s["detail"].as_str().unwrap_or("");
        out.push(format!("{}{}{}", "  ".repeat(depth), s["name"].as_str().unwrap(), if d.is_empty() { String::new() } else { format!(" [{d}]") }));
        lines(&s["children"], depth + 1, out);
    }
}

fn outline(srv: &mut Server) -> Vec<String> {
    let mut out = vec![];
    lines(&ask(srv, "papers/outline", json!({})), 0, &mut out);
    out
}

fn doc_symbols(srv: &mut Server, file: &str) -> Value {
    ask(srv, "textDocument/documentSymbol", json!({"textDocument": {"uri": format!("file:///w/paper/{file}")}}))
}

fn folds(srv: &mut Server, file: &str) -> Vec<(u64, u64)> {
    let r = ask(srv, "textDocument/foldingRange", json!({"textDocument": {"uri": format!("file:///w/paper/{file}")}}));
    r.as_array().unwrap().iter().map(|f| (f["startLine"].as_u64().unwrap(), f["endLine"].as_u64().unwrap())).collect()
}

#[test]
fn t1_whole_outline_in_document_order_with_uris() {
    let mut srv = server();
    let r = ask(&mut srv, "papers/outline", json!({}));
    assert_eq!(r[0]["uri"], "file:///w/paper/sections/01.tex");
    let got = outline(&mut srv);
    let names: Vec<&str> = got.iter().map(|l| l.trim_start()).collect();
    let pos = |n: &str| names.iter().position(|x| x.starts_with(n)).unwrap_or_else(|| panic!("{n} missing in {got:#?}"));
    assert!(pos("Long $x$ y") < pos("Evaluation") && pos("Evaluation") < pos("alpha decay") && pos("alpha decay") < pos("Details"));
}

#[test]
fn t1_document_symbols_of_one_file() {
    let mut srv = server();
    let mut out = vec![];
    lines(&doc_symbols(&mut srv, "sections/03.tex"), 0, &mut out);
    assert_eq!(out, [
        "Orphan",
        "  A plot of the evaluation results over many runs, long enoug… [figure · fig:plot]",
        "Evaluation [sec:eval]",
        "  Lemma · Flat base change [lem:x]",
        "  More",
        "    Numbers [table]",
        "    Deep",
        "      Claim",
    ]);
    // Ranges: a section ends before the next of its level, without the blank line.
    let r = doc_symbols(&mut srv, "sections/03.tex");
    assert_eq!(r[0]["range"]["end"]["line"], 3);
    assert_eq!(r[0]["selectionRange"], json!({"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 11}}));
    assert!(doc_symbols(&mut srv, "main.tex").as_array().unwrap().is_empty());
}

#[test]
fn t2_starred_appendix_short_titles() {
    let mut srv = server();
    let got = outline(&mut srv);
    for want in ["Acknowledgements [unnumbered]", "Long $x$ y [Short]", "Para", "alpha decay", "EvalSys", "Details [appendix]"] {
        assert!(got.iter().any(|l| l.trim() == want), "{want} missing in {got:#?}");
    }
    assert!(got.iter().any(|l| l == "Appendix"));
}

#[test]
fn t3_floats_and_theorems() {
    let mut srv = server();
    let got = outline(&mut srv);
    for want in ["Lemma · Flat base change [lem:x]", "Definition · Graph", "Proposition · Bound [prop:b]", "Numbers [table]", "Claim"] {
        assert!(got.iter().any(|l| l.trim() == want), "{want} missing in {got:#?}");
    }
    assert!(!got.iter().any(|l| l.contains("equation")));
}

#[test]
fn t4_user_and_class_sectioning() {
    let mut srv = server();
    let got = outline(&mut srv);
    assert!(got.contains(&"Introduction [chap:intro]".to_string()), "{got:#?}");
    assert!(got.contains(&"  Long $x$ y [Short]".to_string()));
    assert!(got.iter().any(|l| l.trim() == "Experiment: Speed"));
    assert!(got.iter().any(|l| l.trim() == "Acknowledgments [unnumbered]"));
    assert!(got.iter().any(|l| l.trim() == "Deep"));
    assert!(got.contains(&"Proofs [appendix]".to_string()));
}

#[test]
fn t4_excluded_text() {
    let mut srv = server();
    let got = outline(&mut srv);
    for gone in ["Hidden", "Hidden too", "Commented", "After the end", "Not", "InBody"] {
        assert!(!got.iter().any(|l| l.trim() == gone), "{gone} listed: {got:#?}");
    }
    // The `\else` branch of an `\iffalse` runs.
    assert!(got.iter().any(|l| l.trim() == "Shown"), "{got:#?}");
}

#[test]
fn t5_half_typed_and_stable_while_typing() {
    // A small budget: most keystrokes leave the analysis unfinished.
    let mut srv = server_with(files(), json!({"sparse": 50, "dense": 50, "budget": 100}));
    let before = outline(&mut srv);
    assert!(before.iter().any(|l| l.trim().starts_with("Half")), "{before:#?}");
    // Type a new section letter by letter in 05: the outline never loses what it had.
    for (i, c) in "\\section{New}".chars().enumerate() {
        edit(&mut srv, "sections/05.tex", (2, i), (2, i), &c.to_string());
        let now = outline(&mut srv);
        assert!(now.len() + 1 >= before.len(), "outline shrank at {i}: {now:#?}");
    }
    while srv.pending() {
        srv.handle(&json!({"jsonrpc": "2.0", "id": "i", "method": "papers/idle", "params": {"budget": 1000000}}));
    }
    assert!(outline(&mut srv).iter().any(|l| l.trim() == "New"));
}

/// While an edit's analysis is unfinished, the outline comes from marks of older text: an edit in
/// another file meanwhile never makes it point outside the text or at the wrong place.
#[test]
fn t5_stale_marks_while_pending() {
    for text in ["", "Ünïcödé prose. Ünïcödé prose.\n\n"] {
        let mut srv = server_with(files(), json!({"sparse": 20, "dense": 20, "budget": 20}));
        edit(&mut srv, "main.tex", (10, 0), (10, 0), "\\newcommand{\\zz}{z}");
        assert!(srv.pending());
        let n = files()[3].1.lines().count();
        if text.is_empty() {
            edit(&mut srv, "sections/03.tex", (0, 0), (n - 2, 0), "");
        } else {
            edit(&mut srv, "sections/03.tex", (0, 0), (0, 0), text);
        }
        let r = doc_symbols(&mut srv, "sections/03.tex");
        let names: Vec<&str> = r.as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap()).collect();
        if text.is_empty() {
            assert_eq!(names, ["Deep"]);
            assert_eq!(r[0]["selectionRange"]["start"], json!({"line": 0, "character": 0}));
            assert_eq!(r[0]["children"][0]["name"], "Claim");
        } else {
            assert_eq!(names.first(), Some(&"Orphan"));
            assert_eq!(r[0]["selectionRange"]["start"]["line"], 2);
        }
        outline(&mut srv);
    }
}

#[test]
fn t6_folding() {
    let mut srv = server();
    assert_eq!(folds(&mut srv, "sections/03.tex"), vec![(0, 3), (1, 2), (5, 13), (6, 7), (10, 13)]);
    // The preamble; definitions there make no section folds.
    assert_eq!(folds(&mut srv, "main.tex"), vec![(0, 10)]);
    assert!(folds(&mut srv, "refs.bib").is_empty());
}

fn wsym(srv: &mut Server, q: &str) -> Vec<(String, u64, String)> {
    let r = ask(srv, "workspace/symbol", json!({"query": q}));
    let mut v: Vec<_> = r.as_array().unwrap().iter().map(|s| (s["name"].as_str().unwrap().to_string(), s["kind"].as_u64().unwrap(), s["location"]["uri"].as_str().unwrap().to_string())).collect();
    v.sort();
    v
}

#[test]
fn t7_workspace_symbols() {
    let mut srv = server();
    let all = wsym(&mut srv, "");
    assert!(all.len() > 25, "{all:?}");
    let eval: Vec<(String, u64)> = wsym(&mut srv, "eval").into_iter().map(|x| (x.0, x.1)).collect();
    assert_eq!(eval, [("EvalSys", 3), ("Evaluation", 3), ("\\evalsys", 12), ("evalbox", 5), ("knuth84", 8), ("sec:eval", 14)].map(|(n, k)| (n.to_string(), k)));
    // The database the document names, from the main file's folder; not old/.
    assert!(wsym(&mut srv, "knuth").iter().all(|x| x.2 == "file:///w/paper/refs.bib"));
    assert!(wsym(&mut srv, "wrong1").is_empty());
    assert!(wsym(&mut srv, "old").is_empty());
}

#[test]
fn t8_capabilities_and_papers_only() {
    let mut srv = Server::new(crate::host::MemHost::default(), Docs::default());
    let out = srv.handle(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"rootUri": "file:///w", "capabilities": {}}}));
    let c = &out[0]["result"]["capabilities"];
    assert!(c["documentSymbolProvider"] == true && c["foldingRangeProvider"] == true && c["workspaceSymbolProvider"] == true);
    let out = srv.handle(&json!({"jsonrpc": "2.0", "id": 2, "method": "papers/outline", "params": {}}));
    assert_eq!(out[0]["error"]["code"], -32601);
}

/// Hostile titles and text: nothing panics.
#[test]
fn t9_nasty_text() {
    let mut f = files();
    f[5].1 = "\\section{$$a$é}\n\\section{\\verb|x|}\n\\section{é\\'{}}\n\\section\nx \\verbé|y|é\n\\begin{figure}\\caption{\n".into();
    let mut srv = server_with(f, Value::Null);
    let got = outline(&mut srv);
    assert!(got.iter().any(|l| l.trim() == "$$a$é"), "{got:#?}");
    folds(&mut srv, "sections/05.tex");
    doc_symbols(&mut srv, "sections/05.tex");
}

fn small(main: &str, extra: &[(&str, &str)]) -> Server {
    let mut files = vec![("paper/main.tex".to_string(), main.to_string())];
    files.extend(extra.iter().map(|(n, t)| (n.to_string(), t.to_string())));
    server_with(files, Value::Null)
}

/// TeX ends an `\iffalse` that its file leaves open (it inserts `\fi`, "Incomplete \iffalse"):
/// the headings after the `\input` are typeset.
#[test]
fn t10_unclosed_iffalse_ends_with_its_file() {
    let main = "\\documentclass{report}\n\\begin{document}\n\\section{M1}\n\\input{sec/a}\n\\section{M2}\n\\end{document}\n";
    let mut srv = small(main, &[("paper/sec/a.tex", "\\section{A1}\n\\iffalse\n\\section{A2}\n")]);
    assert_eq!(outline(&mut srv), ["M1", "A1", "M2"]);
}

/// A section of main.tex followed by an `\input` whose file starts a section ends before the
/// next section of main.tex, and the last one ends before `\end{document}`.
#[test]
fn t10_section_range_stops_at_next_section_of_its_file() {
    let main = "\\documentclass{report}\n\\begin{document}\n\\section{Intro}\nx\n\\input{sec/m}\n\\section{Concl}\ny\n\\end{document}\n";
    let mut srv = small(main, &[("paper/sec/m.tex", "\\section{Method}\n")]);
    let r = doc_symbols(&mut srv, "main.tex");
    assert_eq!(r[1]["name"], "Concl");
    assert_eq!(r[0]["range"]["end"]["line"], 4, "{r:#}");
    assert_eq!(r[1]["range"]["end"]["line"], 6, "{r:#}");
}

/// Wrapping a section in `\iffalse … \fi` renumbers what follows: the fingerprint changes.
#[test]
fn t10_fingerprint_sees_iffalse_around_a_section() {
    let print = |main: &str| {
        let init = json!({"files": [["paper/main.tex", main]], "main": "paper/main.tex", "contracts": super::tests_refs::contracts(), "snapshot": include_str!("../testdata/outline-snap.jsonl")});
        let mut srv = test_server(init);
        let (a, f) = srv.core_mut().unwrap().analysis();
        crate::labels::fingerprint(f, a)
    };
    let a = print("\\documentclass{report}\n\\begin{document}\n\\section{A}\\label{a}\n\\section{B}\\label{b}\n\\end{document}\n");
    let b = print("\\documentclass{report}\n\\begin{document}\n\\iffalse\n\\section{A}\\label{a}\n\\fi\n\\section{B}\\label{b}\n\\end{document}\n");
    assert_ne!(a, b);
}

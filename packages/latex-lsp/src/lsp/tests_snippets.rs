//! Acceptance tests for what completion inserts after a backslash and after `\begin{`, with the
//! package data Papers ships, as an editor with snippets asks for it.

use super::tests_refs::{ask, Server};
use super::*;

const MAIN: &str = r"\documentclass{article}
\usepackage{amsmath}
\usepackage{graphicx}
\newcommand{\foo}[2]{#1#2}
\newenvironment{myenv}[1]{\textbf{#1}}{}
\newtheorem{theorem}{Theorem}
\begin{document}
X
\end{document}
";

fn server_on(main: &str) -> Server {
    let contracts: Value = serde_json::from_str(include_str!("../../data/package-data.json")).unwrap();
    let mut srv = test_server(json!({"files": [["main.tex", main]], "main": "main.tex", "contracts": contracts}));
    srv.handle(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"rootUri": "file:///w", "capabilities": {
        "textDocument": {"completion": {"completionItem": {"snippetSupport": true}}}}}}));
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {"uri": "file:///w/main.tex", "version": 1, "text": main}}}));
    srv
}

/// Puts `line` in place of the line `X` of `main` (the cursor at its `|`) and completes there:
/// each item's label, the text its edit inserts, the columns the edit replaces and its command, in
/// the server's order (`sortText`).
fn complete_in(main: &str, line: &str) -> Vec<(String, String, u64, u64, Value)> {
    let (a, b) = line.split_once('|').unwrap();
    let text = main.replacen("\nX\n", &format!("\n{a}{b}\n"), 1);
    let mut srv = server_on(&text);
    let n = text[..text.find(&format!("\n{a}{b}\n")).unwrap() + 1].lines().count() as u64;
    let r = ask(&mut srv, "textDocument/completion", json!({"textDocument": {"uri": "file:///w/main.tex"}, "position": {"line": n, "character": a.encode_utf16().count()}}));
    let mut items = r["items"].as_array().cloned().unwrap_or_default();
    items.sort_by_key(|i| i["sortText"].as_str().unwrap_or("").to_string());
    items.iter().map(|i| {
        let e = &i["textEdit"];
        (i["label"].as_str().unwrap().to_string(), e["newText"].as_str().unwrap().to_string(), e["range"]["start"]["character"].as_u64().unwrap(), e["range"]["end"]["character"].as_u64().unwrap(), i["command"].clone())
    }).collect()
}

fn complete(line: &str) -> Vec<(String, String, u64, u64, Value)> {
    complete_in(MAIN, line)
}

/// The item labelled `label` (its text, range and command).
fn item(items: &[(String, String, u64, u64, Value)], label: &str) -> (String, String, u64, u64, Value) {
    items.iter().find(|i| i.0 == label).cloned().unwrap_or_else(|| panic!("no {label} in {:?}", items.iter().map(|i| &i.0).collect::<Vec<_>>()))
}

fn labels(items: &[(String, String, u64, u64, Value)]) -> Vec<&str> {
    items.iter().map(|i| i.0.as_str()).collect()
}

#[test]
fn a_list_by_its_name_is_the_whole_environment_with_an_item() {
    let items = complete(r"\itemize|");
    assert_eq!(labels(&items), vec![r"\begin{itemize}"]);
    assert_eq!(items[0].1, "\\begin{itemize}\n\t\\\\item $0\n\\\\end{itemize}");
    assert_eq!((items[0].2, items[0].3), (0, 8));
    assert_eq!(item(&complete(r"\enumerate|"), r"\begin{enumerate}").1, "\\begin{enumerate}\n\t\\\\item $0\n\\\\end{enumerate}");
    let d = complete(r"\description|");
    assert_eq!(d[0].1, "\\begin{description}\n\t\\\\item[$1] $0\n\\\\end{description}");
    // The environment's own commands are not offered beside it.
    assert!(!labels(&complete(r"\enditem|")).contains(&r"\enditemize"));
}

#[test]
fn an_item_comes_before_the_list_and_ends_with_a_space() {
    let items = complete(r"\ite|");
    let l = labels(&items);
    assert_eq!(&l[..2], &[r"\item", r"\begin{itemize}"]);
    assert!(!l.contains(&r"\itemize"));
    assert_eq!(items[0].1, "\\item ");
}

#[test]
fn begin_comes_before_the_environments_it_finds_and_those_papers_use_first() {
    assert_eq!(labels(&complete(r"\beg|"))[0], r"\begin");
    let envs = labels(&complete(r"\begin{|")).iter().take(3).map(|s| s.to_string()).collect::<Vec<_>>();
    assert!(envs.iter().all(|e| snippets::is_offered(e) || e == "myenv" || e == "theorem"), "{envs:?}");
}

#[test]
fn environments_after_begin_have_their_arguments_and_their_end() {
    let body = |line: &str, env: &str| item(&complete(line), env).1;
    assert_eq!(body(r"\begin{tabul|", "tabular"), "tabular}{${1:lcr}}\n\t$0\n\\\\end{tabular}");
    assert_eq!(body(r"\begin{minip|", "minipage"), "minipage}{${1:0.5\\\\linewidth}}\n\t$0\n\\\\end{minipage}");
    assert_eq!(body(r"\begin{equation|", "equation"), "equation}\n\t$0\n\\\\end{equation}");
    assert_eq!(body(r"\begin{alig|", "align"), "align}\n\t$0\n\\\\end{align}");
    assert_eq!(body(r"\begin{theor|", "theorem"), "theorem}\n\t$0\n\\\\end{theorem}");
    assert_eq!(body(r"\begin{myen|", "myenv"), "myenv}{$1}\n\t$0\n\\\\end{myenv}");
    let figure = body(r"\begin{figu|", "figure");
    assert!(figure.starts_with("figure}[${1:htbp}]\n\t\\\\centering\n\t\\\\includegraphics[width=${2:\\\\linewidth}]{$3}\n"), "{figure}");
    // Without graphicx, no \includegraphics line.
    let bare = complete_in(&MAIN.replace("\\usepackage{graphicx}\n", ""), r"\begin{figu|");
    assert!(!item(&bare, "figure").1.contains("includegraphics"));
}

#[test]
fn an_auto_closed_brace_is_replaced_not_doubled() {
    // `\begin{ite}`, the editor having closed the brace: the edit runs to after it.
    let (_, text, from, to, _) = item(&complete(r"\begin{ite|}"), "itemize");
    assert_eq!(text, "itemize}\n\t\\\\item $0\n\\\\end{itemize}");
    assert_eq!((from, to), (7, 11));
    // Renaming an environment that has its \end: the name alone, the whole name replaced.
    let main = MAIN.replace("\nX\n", "\nX\nA\n\\end{itemize}\n");
    let (_, text, from, to, _) = item(&complete_in(&main, r"\begin{enu|mize}"), "enumerate");
    assert_eq!((text.as_str(), from, to), ("enumerate", 7, 14));
}

#[test]
fn commands_take_their_arguments_as_tab_stops() {
    let text = |line: &str, label: &str| item(&complete(line), label).1;
    assert_eq!(text(r"\fra|", r"\frac"), "\\frac{$1}{$2}");
    assert_eq!(text(r"\sectio|", r"\section"), "\\section{$1}");
    assert_eq!(text(r"\textb|", r"\textbf"), "\\textbf{$1}");
    assert_eq!(text(r"\includegr|", r"\includegraphics"), "\\includegraphics[width=${1:\\\\linewidth}]{$2}");
    assert_eq!(text(r"\fo|", r"\foo"), "\\foo{$1}{$2}");
    assert_eq!(text(r"\ver|", r"\verb"), "\\verb|${1}|");
    assert_eq!(text(r"$\mathb|$", r"\mathbf"), "\\mathbf{$1}");
}

#[test]
fn an_argument_with_a_list_opens_it() {
    let trigger = json!({"title": "", "command": "editor.action.triggerSuggest"});
    for (line, label) in [(r"\cit|", r"\cite"), (r"\re|", r"\ref"), (r"\beg|", r"\begin"), (r"\inpu|", r"\input")] {
        let (_, text, _, _, command) = item(&complete(line), label);
        assert!(text.ends_with("{$1}"), "{label}: {text}");
        assert_eq!(command, trigger, "{label}");
    }
    assert_eq!(item(&complete(r"\labe|"), r"\label").4, Value::Null);
}

#[test]
fn a_name_the_cursor_is_in_is_replaced_whole() {
    let (_, text, from, to, _) = item(&complete(r"\sec|tion{Intro}"), r"\section");
    assert_eq!((text.as_str(), from, to), ("\\section", 0, 8));
    let (_, text, _, to, _) = item(&complete(r"\fr|ac"), r"\frac");
    assert_eq!((text.as_str(), to), ("\\frac{$1}{$2}", 5));
}

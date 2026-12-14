//! Acceptance tests for citations: multi-file projects through `\input` and `\include`, databases
//! opened in the editor or read from the disk, through the LSP.

use super::*;

type Server = super::Server<crate::host::MemHost>;
use crate::contract::parse_toml;

const REFS: &str = r#"@string{nips = "Advances in Neural Information Processing Systems"}
@inproceedings{vaswani2017attention,
  title = {Attention Is All You Need},
  author = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki},
  booktitle = nips # " 30", year = 2017, doi = {10.5555/3295222.3295349},
}
@article{ozturk2020, author = {{\"O}zt{\"u}rk, Ay{\c{s}}e}, title = {{\'E}tale Covers}, journal = {Math. Ann.}, year = {2020}}
@inproceedings{DBLP:conf/nsdi/OusterhoutFSB19, author = {Amy Ousterhout and others}, title = {Shenango: Achieving High {CPU} Efficiency}, crossref = {DBLP:conf/nsdi/2019}}
@proceedings{DBLP:conf/nsdi/2019, title = {16th {USENIX} Symposium on Networked Systems Design and Implementation}, year = {2019}}
@article{Smith2019, author = {Smith, J.}, title = {Lower Case Keys}, year = {2019}, ids = {smith-old}}
"#;
/// A second database whose entries all parse.
const EXTRA_OK: &str = "@article{extra1, author = {Lee, K.}, title = {Extra}, year = {2001}}\n";
const EXTRA: &str = "@article{extra1, author = {Lee, K.}, title = {Extra}, year = {2001}}\n@article{Smith2019, author = {Smith, J.}, title = {Again}, year = {2019}}\n@article{broken, title = {Unbalanced {brace}, year = {1999}\n\n@article{afterbroken, title = {Still Here}, year = {2000}}\n";

fn contracts(names: &[&str]) -> Vec<crate::contract::Contract> {
    let all = [("latex", include_str!("../../contracts/latex.toml")), ("natbib", include_str!("../../contracts/natbib.toml")), ("biblatex", include_str!("../../contracts/biblatex.toml"))];
    all.iter().filter(|(n, _)| names.contains(n)).map(|(_, t)| parse_toml(t).unwrap()).map(|c| if c.name == "latex" { crate::contract::with_conditionals(c) } else { c }).collect()
}

/// The start of a server on `files`, as the frame sends it.
fn session(files: &[(String, String)], contracts: &[crate::contract::Contract], paths: &[&str]) -> Value {
    json!({"files": files, "main": "main.tex", "contracts": contracts, "paths": paths})
}

/// A natbib paper: main.tex inputs a section and includes a chapter; two databases.
fn natbib(main_extra: &str, files: &[(&str, &str)]) -> Server {
    let main = format!("\\documentclass{{article}}\n\\usepackage{{natbib}}\n\\newcommand{{\\citeA}}[1]{{\\cite{{#1}}}}\n\\def\\dcite#1{{\\citep{{#1}}}}\n{main_extra}\\begin{{document}}\n\\input{{sections/intro}}\n\\include{{chapters/one}}\n\\bibliography{{refs,extra}}\n\\end{{document}}\n");
    let mut all: Vec<(String, String)> = vec![("main.tex".into(), main), ("sections/intro.tex".into(), "As shown \\citep{vaswani2017attention}.\n".into()), ("chapters/one.tex".into(), "Again \\citet{vaswani2017attention, ozturk2020}.\n".into())];
    for (n, t) in files {
        match all.iter_mut().find(|f| f.0 == *n) {
            Some(f) => f.1 = t.to_string(),
            None => all.push((n.to_string(), t.to_string())),
        }
    }
    start(all, contracts(&["latex", "natbib"]), "file:///w")
}

fn start(files: Vec<(String, String)>, contracts: Vec<crate::contract::Contract>, root: &str) -> Server {
    let mut srv = test_server(session(&files, &contracts, &["refs.bib", "extra.bib"]));
    srv.handle(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"rootUri": root, "capabilities": {}}}));
    srv
}

fn ask(srv: &mut Server, method: &str, params: Value) -> Value {
    let out = srv.handle(&json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params}));
    out.into_iter().find(|m| m["id"] == 7).map(|m| m["result"].clone()).unwrap_or(Value::Null)
}

/// Types `typed` at the end of `file` (a new last line), with `after` right of the cursor; the
/// completion items there.
fn complete(srv: &mut Server, file: &str, typed: &str, after: &str) -> Vec<Value> {
    let uri = format!("file:///w/{file}");
    let text = srv.text(file).unwrap();
    let line = text.lines().count() as u64;
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": uri, "version": 2},
        "contentChanges": [{"range": {"start": {"line": line, "character": 0}, "end": {"line": line, "character": 0}}, "text": format!("{typed}{after}\n")}]}}));
    let last = typed.rsplit('\n').next().unwrap_or("");
    let pos = json!({"line": line + typed.matches('\n').count() as u64, "character": last.encode_utf16().count()});
    let r = ask(srv, "textDocument/completion", json!({"textDocument": {"uri": uri}, "position": pos}));
    r["items"].as_array().cloned().unwrap_or_default()
}

fn labels(items: &[Value]) -> Vec<String> {
    items.iter().map(|i| i["label"].as_str().unwrap_or("").to_string()).collect()
}

fn open(srv: &mut Server, name: &str, text: &str) -> Vec<Value> {
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {"uri": format!("file:///w/{name}"), "languageId": "bibtex", "version": 1, "text": text}}}))
}

fn with_bibs(srv: &mut Server) -> Vec<Value> {
    let mut out = open(srv, "refs.bib", REFS);
    out.extend(open(srv, "extra.bib", EXTRA));
    out
}

/// Every diagnostic published, by file name (the last list for each): (line, message).
fn diagnostics(out: &[Value]) -> HashMap<String, Vec<(u64, String)>> {
    let mut m = HashMap::new();
    for n in out.iter().filter(|n| n["method"] == "textDocument/publishDiagnostics") {
        let uri = n["params"]["uri"].as_str().unwrap();
        let f = uri.strip_prefix("file:///w/").unwrap_or_else(|| uri.rsplit('/').next().unwrap()).to_string();
        m.insert(f, n["params"]["diagnostics"].as_array().unwrap().iter().map(|d| (d["range"]["start"]["line"].as_u64().unwrap(), d["message"].as_str().unwrap().to_string())).collect());
    }
    m
}

/// The "is not in" reports among `out`.
fn missing(out: &[Value]) -> Vec<String> {
    diagnostics(out).into_values().flatten().map(|x| x.1).filter(|m| m.contains(" is not in ")).collect()
}

/// Inserts `typed` at the start of the line after the last of `file`.
fn append(srv: &mut Server, file: &str, typed: &str) -> Vec<Value> {
    let uri = format!("file:///w/{file}");
    let line = srv.text(file).unwrap().lines().count() as u64;
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": uri, "version": 3},
        "contentChanges": [{"range": {"start": {"line": line, "character": 0}, "end": {"line": line, "character": 0}}, "text": typed}]}}))
}

#[test]
fn completes_by_author_title_and_year() {
    let mut srv = natbib("", &[]);
    with_bibs(&mut srv);
    let items = complete(&mut srv, "sections/intro.tex", "\\citep{attention", "}");
    assert_eq!(labels(&items)[0], "vaswani2017attention");
    assert_eq!(items[0]["labelDetails"]["description"], "Vaswani et al. 2017 · Attention Is All You Need");
    let f = items[0]["filterText"].as_str().unwrap();
    assert!(f.contains("vaswani2017attention") && f.contains("shazeer") && f.contains("2017") && f.contains("attention is all you need"), "{f}");
    assert_eq!(labels(&complete(&mut srv, "sections/intro.tex", "\\cite{ozt", "}")), ["ozturk2020"]);
    assert_eq!(labels(&complete(&mut srv, "sections/intro.tex", "\\cite{Shenango", "}")), ["DBLP:conf/nsdi/OusterhoutFSB19"]);
    assert_eq!(labels(&complete(&mut srv, "sections/intro.tex", "\\cite{2019", "}")), ["DBLP:conf/nsdi/OusterhoutFSB19", "DBLP:conf/nsdi/2019", "Smith2019"]);
    // After a comma: the keys already in the list are left out.
    let l = labels(&complete(&mut srv, "chapters/one.tex", "\\citet{vaswani2017attention, ", "}"));
    assert!(!l.contains(&"vaswani2017attention".to_string()) && l.contains(&"ozturk2020".to_string()), "{l:?}");
    let l = labels(&complete(&mut srv, "chapters/one.tex", "\\citet{ozturk2020,va", ", Smith2019}"));
    assert_eq!(l, ["vaswani2017attention"]);
    // The documentation is the entry.
    let item = items[0].clone();
    let r = srv.handle(&json!({"jsonrpc": "2.0", "id": 9, "method": "completionItem/resolve", "params": item}));
    assert!(r[0]["result"]["documentation"]["value"].as_str().unwrap().contains("**Attention Is All You Need**"), "{r:?}");
}

#[test]
fn completes_wherever_an_argument_holds_keys() {
    let mut srv = natbib("", &[]);
    with_bibs(&mut srv);
    for typed in ["\\citep[see][Sec.~3]{att", "\\citep*{att", "\\citeA{att", "\\dcite{att", "\\Citeauthor{att", "\\nocite{att", "\\citep{%\n  att"] {
        assert_eq!(labels(&complete(&mut srv, "sections/intro.tex", typed, "}")).first().map(String::as_str), Some("vaswani2017attention"), "{typed}");
    }
    for typed in ["\\ref{att", "attention", "\\textbf{att", "% \\cite{att"] {
        assert!(labels(&complete(&mut srv, "sections/intro.tex", typed, "}")).iter().all(|l| l != "vaswani2017attention"), "{typed}");
    }
    // Inside an environment the paper defines.
    let mut srv = natbib("\\newenvironment{myquote}{\\begin{quote}}{\\end{quote}}\n", &[("sections/intro.tex", "\\begin{myquote}\n\n\\end{myquote}\n")]);
    with_bibs(&mut srv);
    let uri = "file:///w/sections/intro.tex";
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": uri, "version": 2},
        "contentChanges": [{"range": {"start": {"line": 1, "character": 0}, "end": {"line": 1, "character": 0}}, "text": "\\citet{att}"}]}}));
    let r = ask(&mut srv, "textDocument/completion", json!({"textDocument": {"uri": uri}, "position": {"line": 1, "character": 10}}));
    assert_eq!(r["items"][0]["label"], "vaswani2017attention");
    // Half-typed: no closing brace yet.
    assert_eq!(labels(&complete(&mut srv, "chapters/one.tex", "\\citep{vas", "")), ["vaswani2017attention"]);
}

#[test]
fn completes_biblatex_commands_and_multicites() {
    let main = "\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{refs.bib}\n\\DeclareCiteCommand{\\mycite}{}{\\printfield{title}}{}{}\n\\begin{document}\n\\input{body}\n\\end{document}\n";
    let mut srv = start(vec![("main.tex".into(), main.into()), ("body.tex".into(), "Text.\n".into()), ("refs.bib".into(), REFS.into())], contracts(&["latex", "biblatex"]), "file:///w");
    for typed in ["\\parencites(a)(b)[p]{ozturk2020}[q]{att", "\\textcite{att", "\\Textcite*[p.~3]{att", "\\mycite{att", "\\volcite{2}[p]{att", "\\cites{ozturk2020}{att"] {
        assert_eq!(labels(&complete(&mut srv, "body.tex", typed, "}")).first().map(String::as_str), Some("vaswani2017attention"), "{typed}");
    }
    let l = labels(&complete(&mut srv, "body.tex", "\\parencites[p]{vaswani2017attention}[q]{", "}"));
    assert!(l.len() > 3, "{l:?}");
}

/// A key is reported only when every database named is a project `.bib` file that parses: here
/// both do, then one has an entry that is never closed.
#[test]
fn missing_keys_only_when_sound() {
    // `smith2019` is no error: BibTeX finds keys in any case; `smith-old` is an `ids` alias biber resolves.
    let mut srv = natbib("", &[("sections/intro.tex", "As shown \\citep{Smitt2019, vaswani2017attention}, and \\cite{nokey, smith2019, smith-old}.\n")]);
    // Before the databases are loaded: nothing.
    let out = srv.handle(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}));
    assert!(missing(&out).is_empty(), "{:?}", missing(&out));
    open(&mut srv, "refs.bib", REFS);
    let d = diagnostics(&open(&mut srv, "extra.bib", EXTRA_OK));
    assert_eq!(d["sections/intro.tex"], [(0, "Smitt2019 is not in refs.bib or extra.bib".to_string()), (0, "nokey is not in refs.bib or extra.bib".to_string())]);
    assert!(d.get("refs.bib").is_none_or(|v| v.is_empty()));
    // A key being typed (no closing brace, or the cursor in it) is not reported.
    let out = append(&mut srv, "chapters/one.tex", "\\cite{typing\n");
    assert!(missing(&out).iter().all(|m| !m.contains("typing")), "{:?}", missing(&out));
    let uri = "file:///w/sections/intro.tex";
    srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": uri, "version": 4},
        "contentChanges": [{"range": {"start": {"line": 1, "character": 0}, "end": {"line": 1, "character": 0}}, "text": "\\cite{}\n"}]}}));
    let out = srv.handle(&json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": uri, "version": 5},
        "contentChanges": [{"range": {"start": {"line": 1, "character": 6}, "end": {"line": 1, "character": 6}}, "text": "typing2"}]}}));
    assert!(missing(&out).iter().all(|m| !m.contains("typing2")), "{:?}", missing(&out));
    // Typing elsewhere: now it is.
    let d = diagnostics(&append(&mut srv, "chapters/one.tex", "x"));
    assert!(d["sections/intro.tex"].iter().any(|x| x.1.starts_with("typing2 is not in")), "{d:?}");
    // A database with an entry that is never closed: nothing is reported, and the entry after it still completes.
    let d = diagnostics(&open(&mut srv, "extra.bib", EXTRA));
    assert_eq!(d["sections/intro.tex"], []);
    assert_eq!(labels(&complete(&mut srv, "sections/intro.tex", "\\cite{still", "}")), ["afterbroken"]);
}

#[test]
fn prose_after_an_unclosed_citation_is_no_key() {
    let mut srv = natbib("", &[]);
    with_bibs(&mut srv);
    let out = append(&mut srv, "sections/intro.tex", "We \\cite{vas\nshow, in this paper, that it works, and more.\n\nNext paragraph.\n");
    assert!(missing(&out).is_empty(), "{:?}", missing(&out));
    let d = diagnostics(&append(&mut srv, "chapters/one.tex", "x"));
    assert!(d.values().flatten().all(|x| !x.1.contains(" is not in ")), "{d:?}");
}

#[test]
fn entry_sets_define_their_key() {
    let main = "\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{refs.bib}\n\\defbibentryset{myset}{ozturk2020,Smith2019}\n\\begin{document}\n\\cite{myset} \\cite{nokey}\n\\end{document}\n";
    let mut srv = start(vec![("main.tex".into(), main.into()), ("refs.bib".into(), REFS.into())], contracts(&["latex", "biblatex"]), "file:///w");
    let out = srv.handle(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}));
    // The document defines a key: another source of keys than the database, so nothing is said.
    assert!(missing(&out).is_empty(), "{:?}", missing(&out));
}

#[test]
fn open_key_sets_report_nothing() {
    // A remote resource, a computed one, a database named in a macro, an input that is not there: open.
    for extra in ["\\addbibresource[location=remote]{http://x.org/refs.bib}\n", "\\nocite{*}\n\\bibliography{\\jobname}\n", "\\newcommand{\\later}{\\bibliography{other}}\n", "\\input{gone}\n"] {
        let mut srv = natbib(extra, &[("sections/intro.tex", "\\cite{nokey} \\cite{other}\n")]);
        with_bibs(&mut srv);
        let out = append(&mut srv, "main.tex", "%\n");
        assert!(missing(&out).is_empty(), "{extra}: {:?}", missing(&out));
    }
    // A database that is not in the project (TeX may find it: `IEEEabrv.bib` is in TeX Live), and
    // a package that reads databases of its own: open, and nothing is said about them.
    for (pre, bib) in [("", "refs,IEEEabrv"), ("", "../shared/refs"), ("\\usepackage{bibunits}\n", "refs")] {
        let main = format!("\\documentclass{{article}}\n\\usepackage{{natbib}}\n{pre}\\begin{{document}}\n\\cite{{a}}\\cite{{b}}\n\\bibliography{{{bib}}}\n\\end{{document}}\n");
        let mut srv = start(vec![("main.tex".into(), main), ("refs.bib".into(), REFS.into())], contracts(&["latex", "natbib"]), "file:///w");
        let d = diagnostics(&srv.handle(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}})));
        assert!(d.values().flatten().next().is_none(), "{bib}: {d:?}");
    }
}

#[test]
fn thebibliography_and_bbl_only_projects() {
    let main = "\\documentclass{article}\n\\begin{document}\n\\cite{knuth} \\cite{lamport}\n\\begin{thebibliography}{9}\n\\bibitem{knuth} D. Knuth.\n\\end{thebibliography}\n\\input{body}\n\\end{document}\n";
    let mut srv = start(vec![("main.tex".into(), main.into()), ("body.tex".into(), "\n".into())], contracts(&["latex"]), "file:///w");
    // `\bibitem`s are no database: nothing is reported.
    let d = diagnostics(&srv.handle(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}})));
    assert!(d.values().flatten().next().is_none(), "{d:?}");
    let def = ask(&mut srv, "textDocument/definition", json!({"textDocument": {"uri": "file:///w/main.tex"}, "position": {"line": 2, "character": 8}}));
    assert_eq!(def[0]["range"]["start"], json!({"line": 4, "character": 9}));
    assert_eq!(labels(&complete(&mut srv, "body.tex", "\\cite{kn", "}")), ["knuth"]);
    // Citation keys are not renamed: their database would have to change too.
    let r = srv.handle(&json!({"jsonrpc": "2.0", "id": 8, "method": "textDocument/prepareRename", "params": {"textDocument": {"uri": "file:///w/main.tex"}, "position": {"line": 2, "character": 8}}}));
    assert!(r[0]["error"].is_object(), "{r:?}");
    // A .bbl stands in for a database that is not there: its keys complete, nothing is reported.
    let main = "\\documentclass{article}\n\\usepackage{natbib}\n\\begin{document}\n\\cite{x}\n\\input{body}\n\\bibliography{refs}\n\\end{document}\n";
    let bbl = "\\begin{thebibliography}{1}\n\\bibitem[Knuth(1984)]{knuth84}\nD. Knuth.\n\\end{thebibliography}\n";
    let mut srv = start(vec![("main.tex".into(), main.into()), ("body.tex".into(), "\n".into()), ("main.bbl".into(), bbl.into())], contracts(&["latex", "natbib"]), "file:///w");
    let d = diagnostics(&srv.handle(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}})));
    assert!(d.values().flatten().next().is_none(), "{d:?}");
    assert_eq!(labels(&complete(&mut srv, "body.tex", "\\citep{kn", "}")), ["knuth84"]);
}

#[test]
fn hover_definition_and_references() {
    let mut srv = natbib("", &[("sections/intro.tex", "As shown \\citep{vaswani2017attention} and \\cite{DBLP:conf/nsdi/OusterhoutFSB19}, \\cite{ozturk2020}.\n")]);
    with_bibs(&mut srv);
    let at = |line: u64, ch: u64, f: &str| json!({"textDocument": {"uri": format!("file:///w/{f}")}, "position": {"line": line, "character": ch}});
    let h = ask(&mut srv, "textDocument/hover", at(0, 20, "sections/intro.tex"));
    let v = h["contents"]["value"].as_str().unwrap();
    for want in ["Ashish Vaswani, Noam Shazeer, Niki Parmar", "**Attention Is All You Need**", "*Advances in Neural Information Processing Systems 30*", "2017", "[doi:10.5555/3295222.3295349](https://doi.org/10.5555/3295222.3295349)", "`refs.bib:2`"] {
        assert!(v.contains(want), "{want} in {v}");
    }
    let h = ask(&mut srv, "textDocument/hover", at(0, 50, "sections/intro.tex"));
    assert!(h["contents"]["value"].as_str().unwrap().contains("*16th USENIX Symposium on Networked Systems Design and Implementation* 2019"), "{h}");
    let h = ask(&mut srv, "textDocument/hover", at(0, 90, "sections/intro.tex"));
    assert!(h["contents"]["value"].as_str().unwrap().contains("Ayşe Öztürk\n\n**Étale Covers**"), "{h}");
    let d = ask(&mut srv, "textDocument/definition", at(0, 20, "sections/intro.tex"));
    assert_eq!(d[0], json!({"uri": "file:///w/refs.bib", "range": {"start": {"line": 1, "character": 15}, "end": {"line": 1, "character": 35}}}));
    // From the entry in the database: every citation, in every file.
    let mut p = at(1, 3, "refs.bib");
    p["context"] = json!({"includeDeclaration": false});
    let r = ask(&mut srv, "textDocument/references", p);
    let got: Vec<(String, u64)> = r.as_array().unwrap().iter().map(|l| (l["uri"].as_str().unwrap().trim_start_matches("file:///w/").to_string(), l["range"]["start"]["character"].as_u64().unwrap())).collect();
    assert_eq!(got, [("sections/intro.tex".to_string(), 16), ("chapters/one.tex".to_string(), 13)]);
    let mut p = at(0, 20, "sections/intro.tex");
    p["context"] = json!({"includeDeclaration": true});
    assert_eq!(ask(&mut srv, "textDocument/references", p).as_array().unwrap().len(), 3);
    assert!(ask(&mut srv, "textDocument/hover", at(1, 3, "refs.bib"))["contents"]["value"].as_str().unwrap().contains("Attention"));
}

#[test]
fn editing_tex_never_reparses_the_database() {
    let mut srv = natbib("", &[]);
    with_bibs(&mut srv);
    let ks = |srv: &Server| srv.core.as_ref().unwrap().keyset_now().unwrap();
    let a = ks(&srv);
    append(&mut srv, "sections/intro.tex", "Some \\cite{vaswani2017attention} text.\n");
    assert!(std::rc::Rc::ptr_eq(&a, &ks(&srv)));
    append(&mut srv, "refs.bib", "@misc{new2024, title = {New}}\n");
    let b = ks(&srv);
    assert!(!std::rc::Rc::ptr_eq(&a, &b) && b.keys.contains_key("new2024"));
}


/// A repeat marker is a contract's only: a document's own specification with one is not read, and
/// typing calls of it neither hangs nor panics.
#[test]
fn a_repeat_marker_in_a_document_is_no_signature() {
    for spec in ["m @0", "@9", "m @1"] {
        let main = format!("\\documentclass{{article}}\n\\NewDocumentCommand{{\\foo}}{{{spec}}}{{}}\n\\begin{{document}}\n\\foo{{x}}{{y}}[z]\n\\end{{document}}\n");
        let mut srv = start(vec![("main.tex".into(), main)], contracts(&["latex"]), "file:///w");
        srv.handle(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}));
    }
}

/// The diagnostics of a project as published when the editor opens it.
fn opened(files: &[(&str, &str)], cs: &[&str]) -> HashMap<String, Vec<(u64, String)>> {
    let mut srv = start(files.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(), contracts(cs), "file:///w");
    diagnostics(&srv.handle(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}})))
}

/// Citations TeX never writes to the `.aux`, or writes otherwise than they look, are not reported;
/// in each case `\cite{nokey}` is, so the key set is closed.
#[test]
fn only_citations_that_run_as_written_are_reported() {
    let nb = |pre: &str, body: &str| format!("\\documentclass{{article}}\n\\usepackage{{natbib}}\n{pre}\\begin{{document}}\n\\cite{{nokey}}\n{body}\n\\bibliography{{refs}}\n\\end{{document}}\n");
    for (pre, body) in [
        // A `%` ends the line inside a list: both keys exist.
        ("", "\\cite{ozturk2020,%\n  vaswani2017attention} \\citep{ozturk2020% first\n}"),
        // May never run: an argument a macro drops, a conditional, a wrapper that cites conditionally.
        ("\\newcommand\\drop[1]{}\n", "\\drop{\\cite{gone1}}"),
        ("", "\\iffalse\\cite{gone2}\\fi"),
        ("\\newif\\ifcites\n\\newcommand\\maybecite[1]{\\ifcites\\cite{#1}\\fi}\n", "\\maybecite{gone3}"),
        ("\\newcommand\\opn{\\iffalse}\n", "\\opn\\cite{gone6}\\fi"),
        // An unknown `\if…` is a conditional; an unknown command may take what follows as its argument.
        ("\\makeatletter\n", "\\if@twocolumn\\cite{gone8}\\fi\\makeatother"),
        ("", "\\gobblenext\\cite{gone9}"),
        // An optional argument with braces is read again by the kernel: `\cite[{]}]{x}` cites `]`.
        ("", "\\cite[{]}]{gone12}"),
        // A definition's name is not run, `*` or not.
        ("\\newcommand\\recite[1]{\\renewcommand*\\cite{#1}}\n", "\\recite{gone5}"),
        // After `\endinput`: the rest of its line only.
        ("", "\\input{tail}"),
    ] {
        let main = nb(pre, body);
        let d = opened(&[("main.tex", &main), ("tail.tex", "\\endinput \\cite{Smith2019}\n\\cite{gone4}\n"), ("refs.bib", REFS)], &["latex", "natbib"]);
        let got: Vec<&String> = d.values().flatten().map(|x| &x.1).collect();
        assert_eq!(got, ["nokey is not in refs.bib"], "{body}");
    }
    // `\endinput` that may run (in a branch, an argument of an unknown command, a document
    // macro): what follows it in its file may not be read; what follows the file is.
    for (pre, tail) in [("", "\\IfFileExists{nofile.tex}{\\endinput}{}"), ("", "\\maybe{\\endinput}"), ("\\newcommand\\stop{\\endinput}\n", "\\stop")] {
        let main = nb(pre, "\\input{tail}\n\n\\cite{nokey2}");
        let d = opened(&[("main.tex", &main), ("tail.tex", &format!("{tail}\n\\cite{{gone7}}\n")), ("refs.bib", REFS)], &["latex", "natbib"]);
        let got: Vec<&String> = d.values().flatten().map(|x| &x.1).collect();
        assert_eq!(got, ["nokey is not in refs.bib", "nokey2 is not in refs.bib"], "{tail}");
    }
    // A `\fi` that closes no conditional we saw, and `\includeonly`, which leaves files unread:
    // nothing is said.
    for (pre, body) in [("", "\\cite{gone10}\\fi"), ("\\includeonly{tail}\n", "\\include{tail}")] {
        let d = opened(&[("main.tex", &nb(pre, body)), ("tail.tex", "\\cite{gone11}\n"), ("refs.bib", REFS)], &["latex", "natbib"]);
        assert!(d.values().flatten().next().is_none(), "{body}: {d:?}");
    }
    // A document macro's arguments are not reported, even where it always cites them (it may be
    // redefined, or drop or store them); a name a definition copies is not run.
    let main = nb("\\newcommand\\mycite[1]{see \\cite{#1}}\n\\newcommand\\setup{\\let\\oldbibitem\\bibitem\\def\\bibitem{\\oldbibitem}}\n", "\\mycite{nokey2}");
    let d = opened(&[("main.tex", &main), ("refs.bib", REFS)], &["latex", "natbib"]);
    assert_eq!(d["main.tex"].len(), 1, "{d:?}");
    // A loop in a body macro closes its conditional at `\repeat`: what follows its call still runs.
    let main = nb("", "\\newcommand\\myrule{\\count255=0 \\loop\\advance\\count255 by 1 \\ifnum\\count255<3 \\repeat}\n\\myrule\n\\cite{nokey3}");
    let d = opened(&[("main.tex", &main), ("refs.bib", REFS)], &["latex", "natbib"]);
    assert_eq!(d["main.tex"].len(), 2, "{d:?}");
}

/// biblatex's reference sections read their own databases.
#[test]
fn refsections_read_their_databases() {
    for sec in ["\\begin{refsection}[extra.bib]\n\\cite{extra1}\n\\end{refsection}", "\\newrefsection[extra.bib]\n\\cite{extra1}"] {
        let main = format!("\\documentclass{{article}}\n\\usepackage{{biblatex}}\n\\addbibresource{{refs.bib}}\n\\begin{{document}}\n\\cite{{nokey}}\n{sec}\n\\end{{document}}\n");
        let d = opened(&[("main.tex", &main), ("refs.bib", REFS), ("extra.bib", EXTRA_OK)], &["latex", "biblatex"]);
        assert_eq!(d["main.tex"], [(4, "nokey is not in refs.bib or extra.bib".to_string())], "{sec}");
    }
}

/// An arXiv-style `\input{main.bbl}` is read, and what follows it is too; a `.bbl` is no
/// database, so nothing is reported.
#[test]
fn an_input_bbl_is_read() {
    let main = "\\documentclass{article}\n\\usepackage{natbib}\n\\begin{document}\n\\cite{knuth84}\\cite{nokey}\\ref{after}\n\\input{main.bbl}\n\\section{After}\\label{after}\n\\end{document}\n";
    let bbl = "\\begin{thebibliography}{1}\n\\bibitem[Knuth(1984)]{knuth84}\nD. Knuth.\n\\end{thebibliography}\n";
    let mut srv = start(vec![("main.tex".into(), main.into()), ("main.bbl".into(), bbl.into())], contracts(&["latex", "natbib"]), "file:///w");
    let d = diagnostics(&srv.handle(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}})));
    assert!(d.values().flatten().next().is_none(), "{d:?}");
    let def = ask(&mut srv, "textDocument/definition", json!({"textDocument": {"uri": "file:///w/main.tex"}, "position": {"line": 3, "character": 33}}));
    assert_eq!(def[0]["range"]["start"]["line"], 5, "{def}");
}

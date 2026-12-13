//! Document probes: what the server asks the engine to run in the document's own state at `\begin{document}`, and
//! what their answers say about the document's commands.
//!
//! A command the document runs in its body whose effects no contract states may define anything: the analysis then
//! stops reporting after it. A probe runs one call of it in the engine, from the state the snapshot was read in, and
//! reports the names the call defined; a call that ran to its end in every way it was tried is known
//! (`Purity::Pure` or its `Effects`). The host runs the calls (`Probe`) and gives the answers back (`Answer`) for the
//! snapshot whose key it read them in. Ported from the lab's `db::doc_probes` and `db::doc_purity`.

use crate::analyze::{Analyzer, Db, Options, Project};
use crate::contract::{Effect, Purity, Verb};
use crate::engine::Dump;
use crate::sig::{Kind, Signature};
use std::collections::{BTreeMap, HashMap};

/// One call the host is asked to run: the command (or `env:NAME`) it measures, how it is called (`A`: arguments are
/// fresh words; `C`: fresh control sequences; `L1`, `L2`: one and two braced arguments after a command whose
/// arguments are unknown), and the TeX of the call. The host runs every `A` and `C` call, and an `L1` or `L2` call
/// only for a name none of the calls before it answered `ok`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Probe {
    pub name: String,
    pub variant: &'static str,
    pub call: String,
}

/// What one call did, as the host saw it: whether it ran to its end with the text after it read as text (`ok`), and
/// the names with letters only that it defined which were not defined before it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct Answer {
    pub name: String,
    pub variant: String,
    pub ok: bool,
    #[serde(default)]
    pub defined: Vec<String>,
}

/// Commands never run in a probe, and whose answers are not taken: they end the run, read the rest of the file, open
/// groups, or run code their argument holds (a bare `\\directlua` defines nothing, `\\directlua{...}` may).
pub fn excluded(name: &str) -> bool {
    const NO: &[&str] = &[
        "end", "stop", "bye", "endinput", "dump", "input", "include", "documentclass", "usepackage", "RequirePackage", "begin", "verb",
        "csname", "endcsname", "read", "batchmode", "nonstopmode", "scrollmode", "errorstopmode", "LoadClass", "LoadClassWithOptions",
        "RequirePackageWithOptions", "ProcessOptions", "endgroup", "begingroup", "bgroup", "egroup", "document", "enddocument", "lstinline",
        "Verb", "url", "path", "nolinkurl", "href", "mintinline", "AtEndDocument", "AtBeginDocument", "tracingall", "loggingall", "showlists",
        "show", "showbox", "showthe", "errmessage", "PackageError", "ClassError", "GenericError", "makeatletter", "makeatother",
        "ExplSyntaxOn", "ExplSyntaxOff", "endlinechar", "catcode", "everypar", "everymath", "output", "shipout", "special", "pdfliteral",
        "openin", "openout", "immediate", "write", "message", "typeout", "wlog", "filecontents", "DocumentMetadata",
        "iffalse", "iftrue", "else", "fi", "or", "if", "ifx", "ifcase",
        "ifnum", "ifdim", "ifcat", "ifmmode", "ifvmode", "ifhmode", "ifinner", "ifvoid", "ifhbox", "ifvbox", "ifeof", "ifodd", "ifdefined",
        "ifcsname", "iffontchar", "unless", "loop", "repeat", "uppercase", "lowercase", "afterassignment", "aftergroup", "futurelet",
        "expandafter", "noexpand", "romannumeral", "string", "number", "the", "detokenize", "unexpanded", "scantokens", "everyeof",
        "global", "long", "outer", "protected", "relax", "lspprobe",
    ];
    const CODE_RUNNERS: &[&str] = &["directlua", "latelua", "luafunction", "luadef", "scantokens", "scantextokens"];
    NO.contains(&name) || name.starts_with("end") || name.starts_with("if") || name.starts_with("lsp") || CODE_RUNNERS.contains(&name)
}

/// One call of `name` with signature `sig`: fresh names (`lsp<id>z<letter>`) for its arguments; with `cs`, the first
/// mandatory argument is a control sequence. None when the signature has no call a probe can write.
fn call(name: &str, id: &str, sig: &Signature, cs: bool) -> Option<String> {
    let mut s = format!("\\{name}");
    let mut first = true;
    for (i, a) in sig.args.iter().enumerate() {
        let fresh = format!("lsp{id}z{}", (b'a' + i as u8) as char);
        match &a.kind {
            Kind::Mandatory => {
                if cs && first {
                    s.push_str(&format!("{{\\{fresh}}}"));
                } else {
                    s.push_str(&format!("{{{fresh}}}"));
                }
                first = false;
            }
            Kind::Optional { .. } | Kind::Flag(_) | Kind::Embellish(_) | Kind::Repeat(_) => {}
            Kind::Delimited { open, close } => s.push_str(&format!("{open}{fresh}{close}")),
            Kind::Verbatim => s.push_str("{x}"),
            Kind::Until(d) => {
                if d.contains('#') || d.contains('{') {
                    return None;
                }
                s.push_str(&format!("{fresh}{d}"));
            }
        }
        if i > 8 {
            return None;
        }
    }
    if cs && first {
        return None;
    }
    Some(s)
}

/// A short letter-only id for probe number `n` (no `z`, which separates the argument letter).
fn id(mut n: usize) -> String {
    let mut s = String::new();
    loop {
        s.push((b'a' + (n % 25) as u8) as char);
        n /= 25;
        if n == 0 {
            break;
        }
    }
    s
}

/// The calls that measure the commands the document of `main` runs in its body, or that macros run there call, whose
/// effects no contract states, and the environments it begins whose code may define what lives on after them
/// (`Analysis::unknown_cmds`), read with the snapshot `snapshot`. The same inputs give the same calls, in the same
/// order: `A` and `C` calls first, then `L1`, then `L2`.
pub fn wanted(project: &Project, main: usize, db: &Db, snapshot: &Dump) -> Vec<Probe> {
    let a = Analyzer::new(project, db, Options { snapshot: Some(snapshot), assume_pure: true, ..Default::default() }).run(main);
    let mut names: BTreeMap<String, Option<Signature>> = BTreeMap::new();
    let mut envs: Vec<String> = vec![];
    for (n, s) in a.unknown_cmds {
        if let Some(e) = n.strip_prefix("env:") {
            if e.chars().all(|c| c.is_ascii_alphabetic() || c == '*') && !excluded(e) {
                envs.push(e.to_string());
            }
            continue;
        }
        if n.chars().all(|c| c.is_ascii_alphabetic()) && !excluded(&n) {
            names.entry(n).or_insert(s);
        }
    }
    let (mut first, mut l1, mut l2) = (vec![], vec![], vec![]);
    let probe = |name: &str, variant: &'static str, call: String| Probe { name: name.to_string(), variant, call };
    let none = Signature::default();
    for (i, (name, sig)) in names.iter().enumerate() {
        let id = id(i + 1);
        let Some(a) = call(name, &id, sig.as_ref().unwrap_or(&none), false) else { continue };
        if !a.contains('{') {
            // Arguments unknown: tried again with one and two.
            l1.push(probe(name, "L1", format!("{a}{{lsp{id}za}}")));
            l2.push(probe(name, "L2", format!("{a}{{lsp{id}za}}{{lsp{id}zb}}")));
        }
        let c = a.replace("{lsp", "{\\lsp");
        let cs = c != a;
        first.push(probe(name, "A", a));
        if cs {
            first.push(probe(name, "C", c));
        }
    }
    envs.sort();
    envs.dedup();
    for (i, e) in envs.iter().enumerate() {
        let id = id(names.len() + i + 1);
        let name = format!("env:{e}");
        first.push(probe(&name, "A", format!("\\begin{{{e}}}\\end{{{e}}}")));
        l1.push(probe(&name, "L1", format!("\\begin{{{e}}}{{lsp{id}za}}\\end{{{e}}}")));
        l2.push(probe(&name, "L2", format!("\\begin{{{e}}}{{lsp{id}za}}{{lsp{id}zb}}\\end{{{e}}}")));
    }
    first.extend(l1);
    first.extend(l2);
    first
}

/// What `answers` measured: the commands that ran to their end in every way tried (`A`, `L1` and `L2` being the same
/// question with 0, 1 and 2 arguments, one of which running to its end answers it; `C` a question of its own), with
/// what they defined. A fresh argument name in what a call defined stands for that argument (`#1`, ...). A command
/// that is not answered stays unknown.
pub fn purity(answers: &[Answer]) -> HashMap<String, Purity> {
    let mut eff: HashMap<String, Vec<Effect>> = HashMap::new();
    let mut failed: HashMap<String, bool> = HashMap::new();
    for (variants, cs) in [(&["A", "L1", "L2"][..], false), (&["C"][..], true)] {
        let mut f: HashMap<String, bool> = HashMap::new();
        for a in answers.iter().filter(|a| variants.contains(&a.variant.as_str())) {
            if !a.ok {
                f.entry(a.name.clone()).or_insert(true);
                continue;
            }
            f.insert(a.name.clone(), false);
            add_effects(eff.entry(a.name.clone()).or_default(), &a.defined, cs);
        }
        for (n, died) in f {
            *failed.entry(n).or_insert(false) |= died;
        }
    }
    eff.into_iter().filter(|(n, _)| failed.get(n) == Some(&false) && !excluded(n)).map(|(n, e)| (n, if e.is_empty() { Purity::Pure } else { Purity::Effects(e) })).collect()
}

/// Adds to `effects` what one call that ran to its end defined (`names`); `cs`: its arguments were control sequences.
fn add_effects(effects: &mut Vec<Effect>, names: &[String], cs: bool) {
    let mut push = |e: Effect| {
        if !effects.contains(&e) {
            effects.push(e);
        }
    };
    for n in names {
        // lsp<id>z<letter> → #position
        let templ = match n.find("lsp").and_then(|i| n[i..].find('z').map(|j| (i, i + j))) {
            Some((i, j)) if j + 1 < n.len() => {
                let k = (n.as_bytes()[j + 1] - b'a') as usize + 1;
                format!("{}#{}{}", &n[..i], k, &n[j + 2..])
            }
            _ => n.to_string(),
        };
        if let Some(base) = templ.strip_prefix("end") {
            if names.iter().any(|m| m.len() + 3 == n.len() && n.ends_with(m.as_str())) {
                push(Effect::new(Verb::Env, base));
                continue;
            }
        }
        if names.iter().any(|m| *m == format!("end{n}")) {
            continue;
        }
        push(Effect::new(if templ.starts_with('#') && cs { Verb::Def } else { Verb::Name }, &templ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(name: &str, variant: &str, ok: bool, defined: &[&str]) -> Answer {
        Answer { name: name.into(), variant: variant.into(), ok, defined: defined.iter().map(|s| s.to_string()).collect() }
    }

    /// A primitive that runs code its argument holds is never known by a probe of its bare call (`\\directlua` alone
    /// defines nothing): its probe results are not taken.
    #[test]
    fn primitive_definers_are_not_probed() {
        for n in ["directlua", "latelua", "scantokens"] {
            assert!(excluded(n), "{n}");
        }
        assert!(!excluded("textbf"));
    }

    /// A command is known only when every way it was tried that matters ran to its end; one of A, L1, L2 is enough.
    #[test]
    fn known_only_when_it_ran_to_its_end() {
        let p = purity(&[
            answer("pure", "A", true, &[]),
            answer("later", "A", false, &[]),
            answer("later", "L1", true, &["lspbzaone"]),
            answer("lost", "A", true, &[]),
            answer("lost", "C", false, &[]),
            answer("makes", "A", true, &["made"]),
        ]);
        assert_eq!(p.get("pure"), Some(&Purity::Pure));
        assert!(matches!(p.get("later"), Some(Purity::Effects(e)) if e == &vec![Effect::new(Verb::Name, "#1one")]));
        assert_eq!(p.get("lost"), None);
        assert!(matches!(p.get("makes"), Some(Purity::Effects(e)) if e == &vec![Effect::new(Verb::Name, "made")]));
    }

    /// A name defined with its `end` twin is an environment; a fresh control sequence argument defined is a definition
    /// of that argument.
    #[test]
    fn environments_and_definitions_of_arguments() {
        let p = purity(&[answer("newthing", "A", true, &["thing", "endthing"]), answer("define", "C", true, &["lspcza"])]);
        assert!(matches!(p.get("newthing"), Some(Purity::Effects(e)) if e == &vec![Effect::new(Verb::Env, "thing")]));
        assert!(matches!(p.get("define"), Some(Purity::Effects(e)) if e == &vec![Effect::new(Verb::Def, "#1")]));
    }
}

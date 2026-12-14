//! Package contracts: what loading a package defines, and what its commands do when run.
//!
//! A contract is TOML, written by hand or generated from the engine:
//!
//! ```toml
//! [package]
//! name = "amsthm"
//! complete = true            # every name the package defines is listed: a closed world may assume it
//! loads = ["amsgen"]
//! closed_keys = ["Gm"]       # key families whose code stops with an error on a key they do not define
//! options = "Gm"             # the key family that reads the package's options
//!
//! [cmd.newtheorem]
//! args = "s m:envname o m:text o"
//! effect = ["env #2", "cmd the#2"]
//!
//! [cmd.qedhere]
//! args = ""
//! pure = true                # running it defines no public name
//!
//! [env.proof]
//! args = "o"
//! ```
//!
//! Effects (`Effect`) name arguments by position (`#2`). Each is a verb, its target, and options
//! `key=value`; an unknown verb or option, or an option the verb does not take, is an error:
//!
//! - `cmd NAME [nargs=#i] [default=#j] [body=#k] [short=#i]`: a `\newcommand`. `short=#i`: the
//!   signature is exactly what the engine reads, and with argument i present (`\newcommand*`) the
//!   arguments are not `\long`.
//! - `xcmd NAME spec=#i [body=#k] [exact=1]` or `xcmd NAME args=SIG`: a `\NewDocumentCommand`, or a
//!   command with the signature SIG (`|` for spaces). `exact=1`: the specification is the
//!   definition (not `\ProvideDocumentCommand`, which may leave an existing one in force).
//! - `def NAME [body=#k]`: any other definition; `name NAME`: a name defined by what it holds.
//! - `env NAME [nargs=#i] [default=#j] [begin=#k] [end=#l] [closed=1]` and `xenv NAME spec=#i
//!   [begin=#k] [end=#l] [closed=1]`: `\newenvironment` and `\NewDocumentEnvironment`. `closed=1`:
//!   the declarator's author says nothing is bound inside (`\newtheorem`).
//! - `newif NAME`: `\newif`, which defines NAME, NAMEtrue and NAMEfalse.
//! - `within ENV`: the names of environment ENV exist up to the end of the paragraph or group.
//! - `load #i [options=#j] [prefix=P]`, `class #i [options=#j]`: loads the packages or class named.
//! - `input #i`: reads the file named.
//! - `bind #i`: every control sequence in the argument is defined from here on (a loop variable).
//! - `defer #i`: runs the argument at `\begin{document}`.
//! - `verbatim`: set from an environment's `verbatim = true`, not written in an `effect`.
//!
//! The definers take `global=1` or `local=1` where it is known where the definition lives, and
//! `keep=1` (`cmd`, `xcmd`, `env`, `xenv`) for a definer that leaves an existing name as it is
//! (`\newcommand`, `\providecommand`, `\newenvironment`). NAME may be written out (`ifzz`) or
//! built of an argument (`#2`, `the#2`).
//!
//! An environment's `effect` is what its `\begin` does with the arguments, as a command's.

use crate::sig::Signature;
use serde::Deserialize;
use std::collections::HashMap;

/// A primitive's effects are fixed by the engine: only the ones listed define a name or read
/// tokens in a way we cannot follow. Every other primitive defines nothing.
pub const PRIM_DEFINERS: &[&str] = &[
        "def", "edef", "gdef", "xdef", "let", "futurelet", "chardef", "mathchardef", "Umathchardef", "Umathcharnumdef", "countdef",
        "dimendef", "skipdef", "muskipdef", "toksdef", "attributedef", "font", "fontspec", "read", "readline", "csname",
        "begincsname", "lastnamedcs", "input", "endinput", "catcode", "scantokens", "scantextokens", "directlua", "latelua",
        "luafunction", "luadef", "uppercase", "lowercase", "letcharcode", "glet", "everyjob", "aftergroup", "afterassignment",
        "expandafter", "noexpand", "csstring", "ifcsname", "write", "openin", "immediate", "expanded",
];

#[derive(Clone, Debug, PartialEq, serde::Serialize, Deserialize)]
pub enum Purity {
    /// Running it defines no public name.
    Pure,
    /// It defines exactly what its effects say.
    Effects(Vec<Effect>),
    /// Nobody said: running it may define anything.
    Unknown,
}

impl Purity {
    /// An environment whose body is not TeX (verbatim, lstlisting).
    pub fn verbatim() -> Purity {
        Purity::Effects(vec![Effect { verb: Verb::Verbatim, target: String::new(), opts: vec![] }])
    }

    pub fn is_verbatim(&self) -> bool {
        matches!(self, Purity::Effects(es) if matches!(es.as_slice(), [e] if e.verb == Verb::Verbatim))
    }
}

/// One effect of running a command, read once from its text (see the module's documentation),
/// which is also its form in JSON. Promise: the verb takes every option it holds, and every
/// option's value has the option's form (`#i` for an argument, `1` for a switch).
#[derive(Clone, Debug, PartialEq, serde::Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Effect {
    pub verb: Verb,
    /// The name it defines, the argument it reads (`#i`), or the environment it enters (`within`);
    /// empty for `verbatim`.
    pub target: String,
    pub opts: Vec<(Opt, String)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verb {
    Cmd,
    Xcmd,
    Def,
    Name,
    Env,
    Xenv,
    Newif,
    Within,
    Load,
    Class,
    Input,
    Bind,
    Defer,
    Verbatim,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Opt {
    Global,
    Local,
    Keep,
    Exact,
    Closed,
    Nargs,
    Default,
    Body,
    Short,
    Spec,
    Begin,
    End,
    Options,
    Args,
    Prefix,
}

/// What a verb's target is.
#[derive(PartialEq)]
enum Target {
    Name,
    Arg,
    None,
}

const VERBS: &[(&str, Verb, Target, &[Opt])] = &[
    ("cmd", Verb::Cmd, Target::Name, &[Opt::Global, Opt::Local, Opt::Keep, Opt::Nargs, Opt::Default, Opt::Body, Opt::Short]),
    ("xcmd", Verb::Xcmd, Target::Name, &[Opt::Global, Opt::Local, Opt::Keep, Opt::Spec, Opt::Exact, Opt::Args, Opt::Body]),
    ("def", Verb::Def, Target::Name, &[Opt::Global, Opt::Local, Opt::Body]),
    ("name", Verb::Name, Target::Name, &[Opt::Global, Opt::Local, Opt::Body]),
    ("env", Verb::Env, Target::Name, &[Opt::Global, Opt::Local, Opt::Keep, Opt::Nargs, Opt::Default, Opt::Begin, Opt::End, Opt::Closed]),
    ("xenv", Verb::Xenv, Target::Name, &[Opt::Global, Opt::Local, Opt::Keep, Opt::Spec, Opt::Begin, Opt::End, Opt::Closed]),
    ("newif", Verb::Newif, Target::Name, &[Opt::Global, Opt::Local]),
    ("within", Verb::Within, Target::Name, &[]),
    ("load", Verb::Load, Target::Arg, &[Opt::Options, Opt::Prefix]),
    ("class", Verb::Class, Target::Arg, &[Opt::Options]),
    ("input", Verb::Input, Target::Arg, &[]),
    ("bind", Verb::Bind, Target::Arg, &[]),
    ("defer", Verb::Defer, Target::Arg, &[]),
    ("verbatim", Verb::Verbatim, Target::None, &[]),
];
const OPTS: &[(&str, Opt)] = &[
    ("global", Opt::Global), ("local", Opt::Local), ("keep", Opt::Keep), ("exact", Opt::Exact), ("closed", Opt::Closed), ("nargs", Opt::Nargs), ("default", Opt::Default), ("body", Opt::Body),
    ("short", Opt::Short), ("spec", Opt::Spec), ("begin", Opt::Begin), ("end", Opt::End), ("options", Opt::Options), ("args", Opt::Args), ("prefix", Opt::Prefix),
];

/// `#i` with i a positive number.
fn is_arg(s: &str) -> bool {
    s.strip_prefix('#').is_some_and(|i| i.parse::<usize>().is_ok_and(|i| i > 0))
}

impl Effect {
    /// An effect without options.
    pub fn new(verb: Verb, target: &str) -> Effect {
        Effect { verb, target: target.to_string(), opts: vec![] }
    }

    /// The value of option `o`, when given.
    pub fn opt(&self, o: Opt) -> Option<&str> {
        self.opts.iter().find(|(k, _)| *k == o).map(|(_, v)| v.as_str())
    }

    /// Whether the target or an option's value contains `s` (`#2`: the effect reads argument 2).
    pub fn mentions(&self, s: &str) -> bool {
        self.target.contains(s) || self.opts.iter().any(|(_, v)| v.contains(s))
    }
}

impl TryFrom<String> for Effect {
    type Error = String;
    fn try_from(text: String) -> Result<Effect, String> {
        let mut parts = text.split_whitespace();
        let v = parts.next().unwrap_or("");
        let Some((_, verb, target, takes)) = VERBS.iter().find(|x| x.0 == v) else { return Err(format!("unknown effect verb in `{text}`")) };
        let target = match target {
            Target::None => String::new(),
            t => match parts.next() {
                Some(n) if *t == Target::Name || is_arg(n) => n.to_string(),
                _ => return Err(format!("`{text}`: {v} takes {}", if *t == Target::Arg { "an argument #i" } else { "a name" })),
            },
        };
        let mut opts = vec![];
        for p in parts {
            let Some((k, val)) = p.split_once('=') else { return Err(format!("`{text}`: `{p}` is not key=value")) };
            let Some(&(_, o)) = OPTS.iter().find(|x| x.0 == k).filter(|x| takes.contains(&x.1)) else { return Err(format!("`{text}`: {v} takes no option {k}")) };
            let ok = match o {
                Opt::Global | Opt::Local | Opt::Keep | Opt::Exact | Opt::Closed => val == "1",
                Opt::Args => crate::sig::parse_contract(&val.replace('|', " ")).is_some(),
                Opt::Prefix => !val.is_empty(),
                _ => is_arg(val),
            };
            if !ok {
                return Err(format!("`{text}`: bad value for {k}"));
            }
            opts.push((o, val.to_string()));
        }
        Ok(Effect { verb: *verb, target, opts })
    }
}

impl std::str::FromStr for Effect {
    type Err = String;
    fn from_str(s: &str) -> Result<Effect, String> {
        Effect::try_from(s.to_string())
    }
}

impl std::fmt::Display for Effect {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        let verb = VERBS.iter().find(|x| x.1 == self.verb).map_or("", |x| x.0);
        write!(f, "{verb}")?;
        if !self.target.is_empty() {
            write!(f, " {}", self.target)?;
        }
        for (o, v) in &self.opts {
            write!(f, " {}={v}", OPTS.iter().find(|x| x.1 == *o).map_or("", |x| x.0))?;
        }
        Ok(())
    }
}

impl From<Effect> for String {
    fn from(e: Effect) -> String {
        e.to_string()
    }
}

#[derive(Clone, Debug, serde::Serialize, Deserialize)]
pub struct Cmd {
    /// `None` when the arguments are not known.
    pub sig: Option<Signature>,
    /// After these arguments the command may read more: what follows it may not be run.
    pub more: bool,
    pub purity: Purity,
    /// Defined only inside these environments (TikZ's `\draw` inside `tikzpicture`).
    pub only_in: Vec<String>,
    /// +1 for a conditional (`\ifx`, `\ifdefined`, a `\newif` switch), -1 for `\fi`, else 0.
    pub cond: i8,
}

#[derive(Clone, Debug, serde::Serialize, Deserialize)]
pub struct Env {
    pub sig: Option<Signature>,
    /// The body is not TeX: skip it to `\end{name}` (verbatim, lstlisting, minted, comment).
    pub verbatim: bool,
    /// Names defined only inside the environment (TikZ's `\x` in a plot, `\draw`).
    pub binds: Vec<String>,
    /// Environments that exist only inside this one (TikZ's `scope`).
    pub inner_envs: Vec<String>,
    /// `binds` and `inner_envs` are everything it defines inside: the engine was asked, or the author says so.
    pub closed: bool,
    /// The engine ran its body only when it began with `\\item` (a list the writer fills with items).
    #[serde(default)]
    pub needs_item: bool,
    /// What the engine found inside an inner environment begun inside this one: name, binds, inner environments.
    #[serde(default)]
    pub nested: Vec<(String, Vec<String>, Vec<String>)>,
    /// What `\\begin` does with the arguments, as a command's effects (thm-restate's `restatable`
    /// defines the command its third argument names, globally).
    #[serde(default)]
    pub effects: Vec<Effect>,
}

#[derive(Clone, Debug, Default, serde::Serialize, Deserialize)]
pub struct Contract {
    pub name: String,
    pub complete: bool,
    pub loads: Vec<String>,
    pub cmds: HashMap<String, Cmd>,
    pub envs: HashMap<String, Env>,
    /// Where it came from: "hand" or "engine".
    #[serde(skip)]
    pub source: &'static str,
    /// Key families whose code stops with an error on a key it does not define (keyval's
    /// `\KV@errx`, a pgfkeys path without an `.unknown` handler). Any other family may take any key.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub closed_keys: Vec<String>,
    /// The key family that reads the package's options (`\usepackage[margin=2cm]{geometry}`).
    /// Requires: every option the package accepts is still a key of this family at
    /// `\begin{document}` (caption's legacy options are removed once read, so caption has none).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<String>,
}

#[cfg(test)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TomlPackage {
    name: String,
    #[serde(default)]
    complete: bool,
    #[serde(default)]
    loads: Vec<String>,
    #[serde(default)]
    closed_keys: Vec<String>,
    #[serde(default)]
    options: Option<String>,
}
#[cfg(test)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TomlCmd {
    args: Option<String>,
    #[serde(default)]
    pure: bool,
    #[serde(default)]
    effect: Vec<Effect>,
    #[serde(default)]
    only_in: Vec<String>,
}
#[cfg(test)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TomlEnv {
    args: Option<String>,
    #[serde(default)]
    verbatim: bool,
    #[serde(default)]
    binds: Vec<String>,
    #[serde(default)]
    closed: bool,
    #[serde(default)]
    effect: Vec<Effect>,
}
#[cfg(test)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TomlContract {
    package: TomlPackage,
    #[serde(default)]
    cmd: std::collections::BTreeMap<String, TomlCmd>,
    #[serde(default)]
    env: std::collections::BTreeMap<String, TomlEnv>,
}

#[cfg(test)]
pub fn parse_toml(text: &str) -> Result<Contract, String> {
    let t: TomlContract = toml::from_str(text).map_err(|e| e.to_string())?;
    let p = t.package;
    let mut c = Contract { name: p.name, complete: p.complete, loads: p.loads, source: "hand", closed_keys: p.closed_keys, options: p.options, ..Default::default() };
    for (name, tc) in t.cmd {
        let sig = match &tc.args {
            Some(a) => Some(crate::sig::parse_contract(a).ok_or_else(|| format!("bad args for \\{name}: {a}"))?),
            None => None,
        };
        let purity = if !tc.effect.is_empty() {
            Purity::Effects(tc.effect)
        } else if tc.pure {
            Purity::Pure
        } else {
            Purity::Unknown
        };
        c.cmds.insert(name, Cmd { sig, more: false, purity, only_in: tc.only_in, cond: 0 });
    }
    for (name, te) in t.env {
        let sig = match &te.args {
            Some(a) => Some(crate::sig::parse_contract(a).ok_or_else(|| format!("bad args for {name}: {a}"))?),
            None => None,
        };
        c.envs.insert(name, Env { sig, verbatim: te.verbatim, binds: te.binds, inner_envs: vec![], closed: te.closed, needs_item: false, nested: vec![], effects: te.effect });
    }
    Ok(c)
}

/// `c` with the kernel's conditionals as the package data has them: `\iffalse` and `\iftrue` open
/// one, `\fi` closes it (a TOML contract cannot say so).
#[cfg(test)]
pub fn with_conditionals(mut c: Contract) -> Contract {
    for (name, cond) in [("iffalse", 1), ("iftrue", 1), ("else", 0), ("fi", -1)] {
        c.cmds.insert(name.to_string(), Cmd { sig: Some(crate::sig::Signature::mandatory(0)), more: false, purity: Purity::Pure, only_in: vec![], cond });
    }
    c
}

#[cfg(test)]
mod tests {
    /// Every hand contract reads: eval and adv only print one that does not, and drop it.
    #[test]
    fn every_contract_parses() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/contracts");
        let mut n = 0;
        for e in std::fs::read_dir(dir).unwrap().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "toml")) {
            if let Err(err) = super::parse_toml(&std::fs::read_to_string(e.path()).unwrap()) {
                panic!("{}: {err}", e.path().display());
            }
            n += 1;
        }
        assert!(n >= 27, "{n} contracts");
    }

    /// The review's contract typos (complexity finding 1): a misspelled field (`bind` for `binds`
    /// on a closed environment), an effect verb no code implements (`catcode-letter @`) and a
    /// misspelled one (`defn`) were read without a word, and closed the world on names the engine
    /// defines. They are refused, as are an unknown option and a target of the wrong kind; and in
    /// JSON (a host's `docPurity`) too.
    #[test]
    fn contract_typos_are_refused() {
        let head = "[package]\nname = \"box\"\ncomplete = true\n";
        for bad in [
            "[env.box]\nbind = [\"inbox\"]\nclosed = true\n",
            "[cmd.mk]\nargs = \"\"\neffect = [\"catcode-letter @\"]\n",
            "[cmd.mkx]\nargs = \"m\"\neffect = [\"defn #1\"]\n",
            "[cmd.mkx]\nargs = \"m m\"\neffect = [\"cmd #1 nargz=#2\"]\n",
            "[cmd.mkx]\nargs = \"m\"\neffect = [\"def #1 nargs=#2\"]\n",
            "[cmd.mkx]\nargs = \"m\"\neffect = [\"input inbox\"]\n",
            "[cmd.mkx]\nargs = \"m\"\neffect = [\"def #1 global=yes\"]\n",
            "[cmd.mkx]\nargs = \"m\"\npur = true\n",
        ] {
            assert!(super::parse_toml(&format!("{head}{bad}")).is_err(), "{bad}");
        }
        let text = "cmd #2 nargs=#3 default=#4 body=#5 local=1 short=#1 keep=1";
        let e: super::Effect = text.parse().unwrap();
        assert_eq!((e.verb, e.opt(super::Opt::Body)), (super::Verb::Cmd, Some("#5")));
        assert_eq!(serde_json::to_string(&e).unwrap(), format!("\"{text}\""));
        assert!(serde_json::from_str::<super::Purity>("{\"Effects\":[\"opaque\"]}").is_err());
    }

    #[test]
    fn key_families() {
        let c = super::parse_toml("[package]\nname = \"geometry\"\nclosed_keys = [\"Gm\"]\noptions = \"Gm\"\n").unwrap();
        assert_eq!((c.closed_keys, c.options.as_deref()), (vec!["Gm".to_string()], Some("Gm")));
        let plain = super::parse_toml("[package]\nname = \"x\"\n").unwrap();
        assert!(plain.closed_keys.is_empty() && plain.options.is_none());
    }
}

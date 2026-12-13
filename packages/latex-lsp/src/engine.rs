//! Reading what the real engine knows: hash dumps written by `oracle/dump.lua`, signatures inferred from
//! `\meaning`, and contracts generated as the difference between two dumps.

use crate::sig::{self, Arg, Kind, Signature, Ty};
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize, Clone, Debug)]
pub struct Entry {
    pub n: String,
    /// LuaTeX's command name: `call`, `long_call`, `char_given`, `math_given`, a primitive's command, …
    pub c: String,
    pub p: bool,
    pub m: String,
}

pub type Dump = HashMap<String, Entry>;

/// The length in bytes the dump cuts a meaning to (`oracle/dump.lua`, unless `lspdump_full`).
pub const MEANING_CUT: usize = 400;

/// Whether meaning `m` (`Entry::m`) may have been cut by the dump, so that its end is unknown.
/// A cut meaning is `MEANING_CUT` bytes, or up to 2 more when the cut split a UTF-8 character and
/// reading the dump replaced the bytes left with U+FFFD (3 bytes); any other length is the whole
/// meaning, so `false` promises that `m` is complete.
pub fn may_be_cut(m: &str) -> bool {
    (MEANING_CUT..=MEANING_CUT + 2).contains(&m.len())
}


/// A stand-in for the engine's dump at `\begin{document}` (JSONL), for tests: every name the
/// `contracts` define and the `files`' own `\newcommand{\x}`, `\DeclareCiteCommand{\x}`, `\def\x`
/// and `\newtheorem{x}` as plain macros (not robust ones, whose meaning differs); their `\newif`
/// switches, the engine's conditionals, `\endinput` and the `document` environment with the
/// engine's meanings.
#[cfg(not(target_arch = "wasm32"))]
pub fn stand_in_snapshot(contracts: &[crate::contract::Contract], files: &[(String, String)]) -> String {
    let mut names: Vec<String> = ["relax", "par", "centering", "tcbset", "tcolorbox", "endtcolorbox", "externaldocument", "thesection", "document", "enddocument", "thebibliography", "endthebibliography"].iter().map(|s| s.to_string()).collect();
    let mut switches: Vec<String> = vec![];
    for c in contracts {
        names.extend(c.cmds.keys().cloned());
        for e in c.envs.keys() {
            names.push(e.clone());
            names.push(format!("end{e}"));
        }
    }
    for (_, t) in files {
        for part in ["newcommand{\\", "newcommand\\", "DeclareCiteCommand{\\", "\\def\\"].iter().flat_map(|d| t.split(d).skip(1)) {
            names.push(part.chars().take_while(|c| c.is_ascii_alphabetic()).collect());
        }
        for part in t.split("\\newif\\").skip(1) {
            switches.push(part.chars().take_while(|c| c.is_ascii_alphabetic()).collect());
        }
        for part in t.split("\\newtheorem{").skip(1) {
            let n: String = part.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
            names.push(format!("end{n}"));
            names.push(n);
        }
    }
    // The conditionals, with the engine's meanings: what is in their branches may not run.
    let class = |n: &str| match n {
        "relax" | "par" => "relax",
        _ if switches.iter().any(|s| s == n) => "if_test",
        "iffalse" | "iftrue" | "ifdefined" | "ifx" | "ifnum" | "ifcsname" => "if_test",
        "else" | "fi" | "or" => "fi_or_else",
        "endinput" => "input",
        _ => "call",
    };
    names.extend(["iffalse", "iftrue", "ifdefined", "ifx", "ifnum", "ifcsname", "else", "fi", "or", "endinput"].iter().map(|s| s.to_string()));
    names.extend(switches.iter().cloned());
    let lines: Vec<String> = names.iter().map(|n| serde_json::json!({"n": n, "c": class(n), "p": false, "m": if class(n) == "call" { "macro:->x" } else { "" }}).to_string()).collect();
    lines.join("\n")
}

/// How much we learned about a command's arguments from the engine.
#[derive(Clone, Debug, PartialEq)]
pub enum Inferred {
    /// Read exactly from the macro's parameter text or its ltcmd specification.
    Exact(Signature),
    /// These arguments are read first, exactly; then the macro ends in a call that may read more.
    Prefix(Signature),
    /// Defined, but its arguments are read by code we do not model (`\@ifstar`, a primitive, …).
    Opaque,
}

fn is_macro(c: &str) -> bool {
    matches!(c, "call" | "long_call" | "outer_call" | "long_outer_call")
}

/// Splits a meaning into parameter text and body.
fn split(m: &str) -> (&str, &str) {
    match m.find("->") {
        Some(i) => (&m[..i], &m[i + 2..]),
        None => ("", m),
    }
}

/// Signature of TeX parameter text such as `#1#2`, `[#1]#2`, `#1.#2\par`.
pub fn sig_from_params(params: &str) -> Signature {
    let mut args = Vec::new();
    let mut rest = params;
    // Text before #1 is a required prefix; we ignore it (rare).
    if let Some(i) = rest.find('#') {
        rest = &rest[i..];
    } else {
        return Signature::default();
    }
    while let Some(stripped) = rest.strip_prefix('#') {
        let digit_len = stripped.chars().next().map(|c| c.len_utf8()).unwrap_or(0);
        let after = &stripped[digit_len..];
        let next = after.find('#').unwrap_or(after.len());
        let delim = after[..next].trim();
        let kind = if delim.is_empty() { Kind::Mandatory } else { Kind::Until(delim.to_string()) };
        args.push(Arg { kind, ty: Ty::Unknown, long: false });
        rest = &after[next..];
    }
    Signature { args, exact: false }
}

/// Infers the signature of `name` from the dump.
pub fn infer(d: &Dump, name: &str) -> Option<Inferred> {
    infer_depth(d, name, 0)
}

fn infer_depth(d: &Dump, name: &str, depth: u32) -> Option<Inferred> {
    let e = d.get(name)?;
    if depth > 4 {
        return Some(Inferred::Opaque);
    }
    if !is_macro(&e.c) {
        return Some(match e.c.as_str() {
            "char_given" | "math_given" | "xmath_given" | "assign_int" | "assign_dimen" | "assign_glue" | "assign_mu_glue" | "assign_toks"
            | "assign_box_dimen" | "register" | "assign_attr" | "letter" | "other_char" => Inferred::Exact(Signature::default()),
            // Primitives that read nothing a document would write after the command.
            "relax" | "end_group" | "right_brace" | "left_brace" | "begin_group" | "ignore_spaces" | "ital_corr" | "ex_space" | "remove_item"
            | "end_cs_name" | "par_end" | "no_indent" | "indent" | "math_shift_cs" | "end_local" | "kern" | "penalty" | "break_penalty" => Inferred::Exact(Signature::default()),
            // A body that ends in \fi: the call before it gets \fi, not the document's tokens.
            "fi_or_else" | "if_test" => Inferred::Exact(Signature::default()),
            _ => {
                if std::env::var("LSP_WHY").is_ok() { eprintln!("WHY prim {} {}", name, e.c); }
                Inferred::Opaque
            }
        });
    }
    let (params, body) = split(&e.m);
    if params.is_empty() {
        let b = body.trim_start();
        if let Some(inner) = b.strip_prefix("\\protect \\") {
            // \DeclareRobustCommand and ltcmd: the work is in "\name " (with a space).
            let inner_name = format!("{} ", name);
            if inner.starts_with(&inner_name) || inner.trim_end() == name {
                return infer_depth(d, &inner_name, depth + 1);
            }
        }
        // ltcmd of TeX Live 2026: a command whose arguments are all `m` (or all `+m`) is
        // `\__cmd_start_optimized: \NAME code `, and `\NAME code` takes them as #1..#n.
        if let Some(code) = b.strip_prefix("\\__cmd_start_optimized: \\").and_then(|r| r.strip_suffix(' ')) {
            let Some(c) = d.get(code).filter(|c| is_macro(&c.c)) else { return Some(Inferred::Opaque) };
            let (params, _) = split(&c.m);
            let n = params.len() / 2;
            if params != (1..=n).map(|i| format!("#{i}")).collect::<String>() {
                return Some(Inferred::Opaque);
            }
            let spec = if c.c == "long_call" { "+m " } else { "m " }.repeat(n);
            return Some(sig::parse(spec.trim_end()).map_or(Inferred::Opaque, Inferred::Exact));
        }
        if let Some(n) = encoding_command_args(d, name, b) {
            return Some(n.map_or(Inferred::Opaque, |(n, long)| Inferred::Exact(Signature { args: vec![Arg { kind: Kind::Mandatory, ty: Ty::Unknown, long }; n], exact: false })));
        }
        for head in ["\\__cmd_start:nNNnnn {", "\\__cmd_start_expandable:nNNNNn {", "\\__cmd_start_optimized:nNNnnn {"] {
            if let Some(spec) = b.strip_prefix(head) {
                if let Some(end) = spec.find('}') {
                    return Some(match sig::parse(&spec[..end]) {
                        Some(s) => Inferred::Exact(s),
                        None => Inferred::Opaque,
                    });
                }
            }
        }
        for head in ["\\@protected@testopt ", "\\@testopt "] {
            if let Some(rest) = b.strip_prefix(head) {
                // \@protected@testopt \foo \\foo {default}   or   \@testopt \\foo {default}
                let inner = format!("\\{}", name);
                let after = rest.find(&format!("\\{} ", inner)).map(|i| &rest[i + inner.len() + 2..]);
                if let Some(after) = after {
                    let default = after.trim_start().strip_prefix('{').and_then(|s| s.rfind('}').map(|j| s[..j].to_string()));
                    let (mut s, exact) = match infer_depth(d, &inner, depth + 1) {
                        Some(Inferred::Exact(s)) => (s, true),
                        Some(Inferred::Prefix(s)) => (s, false),
                        _ => return Some(Inferred::Opaque),
                    };
                    if let Some(first) = s.args.first_mut() {
                        if matches!(&first.kind, Kind::Until(x) if x == "]") || matches!(first.kind, Kind::Mandatory) {
                            first.kind = Kind::Optional { open: '[', close: ']', default };
                        }
                    }
                    return Some(if exact { Inferred::Exact(s) } else { Inferred::Prefix(s) });
                }
                return Some(Inferred::Opaque);
            }
        }
        return Some(tail(d, body, Signature::default(), may_be_cut(&e.m), depth));
    }
    // "[#1]#2" style: the first parameter delimited by "]" after a "[": an optional argument read by \@testopt.
    let p = params.trim_start();
    let mut s = if let Some(rest) = p.strip_prefix('[') { sig_from_params(rest) } else { sig_from_params(p) };
    for a in &mut s.args {
        a.long = e.c == "long_call";
    }
    Some(tail(d, body, s, may_be_cut(&e.m), depth))
}

/// LaTeX's encoding-specific commands (`\DeclareTextAccent`, `\DeclareTextSymbol`, `\DeclareTextCommand`): `\NAME` is
/// `\ENC-cmd \NAME\ENC\NAME `, which runs the command of the current encoding, `\E\NAME` (the name `E\NAME`), else
/// the default `\?\NAME`. `None` when `body` is not this; else the number of mandatory arguments every such command
/// of the dump takes (`\UseTextAccent {E}\NAME`, a default, takes one; `\UseTextSymbol {E}\NAME` and a character none),
/// and whether one is `\long`; or `Some(None)` when they differ, one is not of these forms, or there is none.
fn encoding_command_args(d: &Dump, name: &str, body: &str) -> Option<Option<(usize, bool)>> {
    let enc = body.strip_prefix('\\')?.split_once("-cmd \\")?.0;
    let word = name.chars().all(|c| c.is_alphabetic());
    let sp = if word { " " } else { "" };
    if body != format!("\\{enc}-cmd \\{name}{sp}\\{enc}\\{name} ") {
        return None;
    }
    let suffix = format!("\\{name}");
    let (mut n, mut long) = (None, false);
    for (k, e) in d.iter() {
        let Some(e_enc) = k.strip_suffix(&suffix) else { continue };
        if e_enc.is_empty() || e_enc.contains('\\') || e_enc.contains(' ') {
            continue;
        }
        let args = if is_macro(&e.c) {
            let (params, b) = split(&e.m);
            let b = b.trim_start();
            if params.is_empty() && b.starts_with("\\UseTextAccent ") {
                Some(1)
            } else if params.is_empty() && (b.starts_with("\\UseTextSymbol ") || b.starts_with("\\TextSymbolUnavailable ")) {
                Some(0)
            } else {
                let m = params.len() / 2;
                (!params.is_empty() && params == (1..=m).map(|i| format!("#{i}")).collect::<String>()).then_some(m)
            }
        } else {
            matches!(e.c.as_str(), "char_given" | "letter" | "other_char").then_some(0)
        };
        long |= e.c.starts_with("long");
        match (args, n) {
            (None, _) => return Some(None),
            (Some(a), Some(b)) if a != b => return Some(None),
            (Some(a), _) => n = Some(a),
        }
    }
    Some(n.map(|n| (n, long)))
}

/// What a macro with parameters `own` and this body reads in all: a body that ends in a call hands
/// the following tokens to that call, and a body that looks ahead reads we cannot say what.
fn tail(d: &Dump, body: &str, own: Signature, truncated: bool, depth: u32) -> Inferred {
    const READS_AHEAD: &[&str] = &["\\@ifstar", "\\@ifnextchar", "\\kernel@ifnextchar", "\\futurelet", "\\@dblarg", "\\@ifnextcharacter", "\\afterassignment", "\\peek_", "\\new@ifnextchar", "\\@testopt", "\\@protected@testopt", "\\pgfutil@ifnextchar", "\\@ifundefined", "\\ltx@ifnextchar", "\\@xdblarg", "\\aftergroup"];
    let partial = |own: Signature| if own.args.is_empty() { Inferred::Opaque } else { Inferred::Prefix(own) };
    if truncated || body.contains("\\expandafter") || READS_AHEAD.iter().any(|h| body.contains(h)) {
        if std::env::var("LSP_WHY").is_ok() { eprintln!("WHY {}", if truncated { "truncated" } else { "ahead" }); }
        return partial(own);
    }
    // A body that ends in braced arguments of a call (`\AddToHook {env/#2/before}[#1]`) hands the
    // following tokens to that call when it takes more, and to whatever ends the group it runs
    // last: a command that reads past it, or a name it builds (`\iftoggle`, whose branch
    // `{\csname etb@tgl@#1\endcsname}` is `\@firstoftwo`).
    let (b, groups) = trailing_groups(body);
    if !groups.is_empty() {
        let reads_past = |g: &str| g.contains("\\csname") || !matches!(tail(d, g, Signature::default(), false, depth + 1), Inferred::Exact(s) if s.args.is_empty());
        let braces = groups.iter().filter(|g| g.1).count();
        let name_len: usize = b.chars().rev().take_while(|c| c.is_alphabetic() || *c == '@' || *c == '_' || *c == ':').map(char::len_utf8).sum();
        // A primitive takes the group; a call reads more when it takes more mandatory arguments
        // than the body gives it, or may peek after them, or is one we cannot read.
        let reads_more = name_len > 0 && b[..b.len() - name_len].ends_with('\\') && {
            let callee = &b[b.len() - name_len..];
            d.get(callee).is_none_or(|e| is_macro(&e.c)) && !matches!(infer_depth(d, callee, depth + 1), Some(Inferred::Exact(t)) if t.args.iter().filter(|a| a.kind == Kind::Mandatory).count() <= braces && t.args.last().is_none_or(|a| a.kind == Kind::Mandatory))
        };
        if reads_more || groups.iter().any(|g| reads_past(g.0)) {
            return partial(own);
        }
        return Inferred::Exact(own);
    }
    // The last token of the body: a control word is printed with a space after it.
    let b = body.trim_end_matches(' ');
    let name_len: usize = b.chars().rev().take_while(|c| c.is_alphabetic() || *c == '@' || *c == '_' || *c == ':').map(char::len_utf8).sum();
    if name_len == 0 || !b[..b.len() - name_len].ends_with('\\') {
        return Inferred::Exact(own);
    }
    let name = &b[b.len() - name_len..];
    // A scratch name the body itself assigns (\let\next\a ... \next): its meaning in the dump says nothing.
    let head = &b[..b.len() - name_len];
    let pat = format!("\\{name} ");
    if head.match_indices(&pat).any(|(i, _)| ["let ", "def ", "futurelet ", ":Npn ", ":Nn ", ":NN "].iter().any(|k| head[..i].ends_with(k))) {
        if std::env::var("LSP_WHY").is_ok() { eprintln!("WHY scratch"); }
        return partial(own);
    }
    // The robust inner macro is stored under "name ".
    let callee = if body.ends_with("  ") && d.contains_key(&format!("{name} ")) { format!("{name} ") } else { name.to_string() };
    match infer_depth(d, &callee, depth + 1) {
        None | Some(Inferred::Exact(_)) if false => unreachable!(),
        // A callee the dump does not hold (defined later, or by the body itself) may read anything.
        None if !d.contains_key(&callee) => partial(own),
        None => Inferred::Exact(own),
        Some(Inferred::Exact(t)) => {
            let mut all = own;
            all.args.extend(t.args);
            Inferred::Exact(all)
        }
        Some(Inferred::Prefix(t)) => {
            let mut all = own;
            all.args.extend(t.args);
            Inferred::Prefix(all)
        }
        Some(Inferred::Opaque) => partial(own),
    }
}

/// `body` without the balanced `{…}` and `[…]` groups at its end, and how many braced groups
/// there were.
fn trailing_groups(body: &str) -> (&str, Vec<(&str, bool)>) {
    let mut b = body.trim_end();
    let mut groups = vec![];
    loop {
        let close = match b.chars().last() {
            Some(c @ ('}' | ']')) if !b[..b.len() - 1].ends_with('\\') => c,
            _ => return (b, groups),
        };
        let mut depth = 0i32;
        let mut start = None;
        for (i, c) in b.char_indices().rev() {
            match c {
                '}' => depth += 1,
                '{' => depth -= 1,
                '[' if close == ']' && depth == 0 => {
                    start = Some(i);
                    break;
                }
                _ => {}
            }
            if close == '}' && depth == 0 {
                start = Some(i);
                break;
            }
        }
        let Some(i) = start else { return (b, groups) };
        groups.push((&b[i + 1..b.len() - 1], close == '}'));
        b = b[..i].trim_end();
    }
}

/// Is this a name a document can write without `\makeatletter` or `\ExplSyntaxOn`?
pub fn is_public(name: &str) -> bool {
    let mut it = name.chars();
    match (it.next(), it.next()) {
        (Some(c), None) => !c.is_alphabetic() || c.is_ascii_alphabetic(),
        _ => name.chars().all(|c| c.is_alphabetic()),
    }
}

/// Environments in a dump: a macro `X` with `endX`, or one that collects its body with collectbox
/// (`\\begin{adjustbox}` collects up to `\\end{adjustbox}` and has no `\\endadjustbox`).
#[cfg(test)]
pub fn environments<'a>(d: &'a Dump, names: impl Iterator<Item = &'a String>) -> Vec<String> {
    names
        .filter(|n| !n.starts_with("end") || d.contains_key(&n[3..]))
        .filter(|n| is_macro(&d[*n].c) && (d.contains_key(&format!("end{n}")) || d[*n].m.contains(&format!("\\collectboxcheckenv {{{n}}}"))))
        .cloned()
        .collect()
}

/// An error in a LuaLaTeX log, as `oracle/truth.sh` writes it (`nonstopmode`, and `max_print_line`
/// so long that no line of the log is broken).
#[derive(Debug, Clone, PartialEq)]
#[cfg(test)]
pub struct LogError {
    /// The source line the error names (1-based): the `l.N` of its context, the `input line N` of an
    /// environment ended by another, or the `entered at line N` of a group still open at the end.
    pub line: usize,
    /// For `l.N`, the text of that line up to where the engine stopped reading, as the log shows it
    /// (a leading `...` of a cut line removed): it tells which file the line is in. None for the other two.
    pub context: Option<String>,
    /// The control sequence (`name`) or environment (`env:name`) the error says is undefined.
    pub undefined: Option<String>,
    /// A structural error: braces, groups, environments, runaway arguments.
    pub structural: bool,
}

#[cfg(test)]
impl LogError {
    /// Whether the error is at line `line` (1-based) of a file whose text is `text`: the same line
    /// number, and the line holds the error's context, if it has one (LuaTeX prints the characters of
    /// the line as they are). A line with no context matches that line of any file.
    pub fn at(&self, text: &str, line: usize) -> bool {
        self.line == line && self.context.as_ref().is_none_or(|c| line.checked_sub(1).and_then(|k| text.lines().nth(k)).is_some_and(|l| l.contains(c.trim_end())))
    }
}

/// Every error in a LuaLaTeX log (see `LogError`), in order: each `! ` error with its `l.N`, and the
/// lines a structural error names besides.
#[cfg(test)]
pub fn log_errors(log: &str) -> Vec<LogError> {
    const STRUCTURAL: [&str; 9] = ["Extra }", "Too many }'s", "Missing } inserted", "Extra \\endgroup", "Paragraph ended before", "File ended while scanning", "Argument of", "LaTeX Error: \\begin{", "LaTeX Error: \\end{"];
    let num = |r: &str| r.split(|c: char| !c.is_ascii_digit()).next()?.parse::<usize>().ok();
    let lines: Vec<&str> = log.lines().collect();
    let mut out = vec![];
    let mut i = 0;
    while i < lines.len() {
        let l = lines[i];
        if let Some(r) = l.strip_prefix("### ") {
            out.extend(r.split_once("entered at line ").and_then(|(_, r)| num(r)).map(|line| LogError { line, context: None, undefined: None, structural: true }));
        }
        let Some(m) = l.strip_prefix("! ") else {
            i += 1;
            continue;
        };
        let structural = STRUCTURAL.iter().any(|p| m.starts_with(p));
        if structural {
            out.extend(m.split_once("input line ").and_then(|(_, r)| num(r)).map(|line| LogError { line, context: None, undefined: None, structural }));
        }
        let env = m.strip_prefix("LaTeX Error: Environment ").and_then(|r| r.strip_suffix(" undefined.")).map(|e| format!("env:{e}"));
        let cs = m.starts_with("Undefined control sequence");
        // The context, up to its `l.N`; an undefined control sequence is the last one of its first line.
        let mut name = env;
        let mut j = i + 1;
        while j < lines.len() && !lines[j].starts_with("l.") && !lines[j].starts_with("! ") {
            if cs && name.is_none() {
                name = lines[j].trim_end().rsplit_once('\\').map(|(_, n)| n.to_string());
            }
            j += 1;
        }
        if let Some((n, rest)) = lines.get(j).and_then(|l| l.strip_prefix("l.")).and_then(|r| Some((num(r)?, r.split_once(' ').map_or("", |x| x.1)))) {
            if cs && name.is_none() {
                name = rest.trim_end().rsplit_once('\\').map(|(_, n)| n.to_string());
            }
            let context = rest.strip_prefix("...").unwrap_or(rest).to_string();
            out.push(LogError { line: n, context: Some(context), undefined: name, structural });
            i = j + 1;
        } else {
            i = j;
        }
    }
    out
}

/// Whether the hooks of `key` (`env/quote`, `cmd/footnote`) in `snap` hold code
/// (`\\AtBeginEnvironment{quote}{\\setbox0\\vbox\\bgroup}`) but `harmless_hook` code.
pub fn hook_code(snap: &Dump, key: &str) -> bool {
    ["before", "begin", "end", "after"].iter().any(|w| {
        let h = format!("{key}/{w}");
        ["__hook", "__hook_toplevel", "__hook_next"].iter().any(|p| {
            snap.get(&format!("{p} {h}")).is_some_and(|e| {
                // A hook of a command with parameters has a meaning `#1->...`; a meaning that is not a macro's is code we cannot read.
                let Some((_, body)) = e.m.split_once("->") else { return true };
                let code = body.replace(&format!("\\__hook_toplevel {h} "), "").replace(&format!("\\__hook_next {h} "), "");
                !harmless_hook(snap, &code)
            })
        })
    })
}

/// Whether hook code `code` (a meaning's text in `snap`) surely runs no more than assignments
/// to the kernel's and packages' own names and warnings: each control sequence is `\\let` of one
/// `@` name to another, a `\\newif` switch (`\\@Description@presentfalse`, by its meaning), a
/// warning, or a conditional, balanced within the code (acmart's float hooks); characters are text.
pub fn harmless_hook(snap: &Dump, code: &str) -> bool {
    let mut names = code.split('\\').skip(1).map(|t| t.split([' ', '{', '}']).next().unwrap_or(""));
    let mut depth = 0i32;
    while let Some(n) = names.next() {
        let switch = ["true", "false"].iter().any(|v| n.strip_suffix(v).is_some_and(|b| snap.get(n).is_some_and(|e| e.m == format!("->\\let \\if{b} \\if{v} "))));
        match n {
            "let" => {
                if !names.by_ref().take(2).all(|x| x.contains('@')) {
                    return false;
                }
            }
            "global" | "relax" | "else" | "ClassWarning" | "PackageWarning" | "ClassWarningNoLine" | "PackageWarningNoLine" | "@classname" => {}
            "fi" => depth -= 1,
            _ if switch => {}
            _ if n.starts_with("if") => depth += 1,
            _ => return false,
        }
        if depth < 0 {
            return false;
        }
    }
    depth == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An environment is a macro `X` with `endX`, or one that collects its body with collectbox
    /// (adjustbox's meanings in TeX Live 2023); `endX` alone and a primitive are none.
    #[test]
    fn environments_collectbox() {
        let e = |n: &str, c: &str, m: &str| (n.to_string(), Entry { n: n.into(), c: c.into(), p: false, m: m.into() });
        let d: Dump = [
            e("adjustbox", "long_call", "->\\begingroup \\collectboxcheckenv {adjustbox}\\@adjustbox "),
            e("clipbox", "long_call", "->\\collectboxcheckenv {clipbox}\\@ifstar \\clipbox@s \\clipbox@ "),
            e("other", "call", "->\\collectboxcheckenv {clipbox}"),
            e("table", "call", "->\\@float {table}"),
            e("endtable", "call", "->\\end@float "),
            e("endlonely", "call", "->"),
            e("relaxed", "relax", "\\relax"),
            e("endrelaxed", "call", "->"),
        ]
        .into_iter()
        .collect();
        let mut names: Vec<String> = d.keys().cloned().collect();
        names.sort();
        let mut got = environments(&d, names.iter());
        got.sort();
        assert_eq!(got, ["adjustbox", "clipbox", "table"]);
    }

    /// An error in the log backs a report at its own site only: the line, and the file whose line
    /// holds the error's context (the review's namematch document, its LuaLaTeX log cut to the errors).
    #[test]
    fn log_errors_by_site() {
        let doc = "\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\zzzrb\n\\resizebox{\\gdef\\zzzrb{}1cm}{!}{x}\n\\zzzrb\n\\end{document}\n";
        let log = "(./nm1.tex\n! Undefined control sequence.\nl.4 \\zzzrb\n        \nThe control sequence at the end of the top line\n\n! Missing number, treated as zero.\n<to be read again> \n\\gdef \nl.5 \\resizebox{\\gdef\\zzzrb{}1cm}{!}{x}\n                                    \nA number should have been here; I inserted `0'.\n\n! Undefined control sequence.\n<argument> \\pdfpagewidth \n                          \nl.2 ...\t\\setlength{\\pdfpagewidth}{8.5in}\n\n! LaTeX Error: \\begin{figure} on input line 3 ended by \\end{table}.\n\nl.9 \\end{table}\n\n### simple group (level 1) entered at line 7 ({)\n";
        let e = log_errors(log);
        let undefined = |text: &str, line: usize, name: &str| e.iter().any(|e| e.undefined.as_deref() == Some(name) && e.at(text, line));
        assert!(undefined(doc, 4, "zzzrb"));
        assert!(!undefined(doc, 6, "zzzrb"), "the name is in the log, but at line 4");
        // The context names the file: line 2 of a file that does not hold it is another site.
        assert!(undefined("\\documentclass{article}\n\t\\setlength{\\pdfpagewidth}{8.5in}\n", 2, "pdfpagewidth"));
        assert!(!undefined("\\documentclass{article}\n\\setlength{\\textwidth}{8.5in}\n", 2, "pdfpagewidth"));
        let structural: Vec<usize> = e.iter().filter(|e| e.structural).map(|e| e.line).collect();
        assert_eq!(structural, [3, 9, 7]);
        assert!(!e[1].structural && e[1].at(doc, 5) && e[1].undefined.is_none());
    }

    /// acmart's float hooks run nothing that could drop a float's body; boxing code or an
    /// unbalanced conditional could.
    #[test]
    fn harmless_hooks() {
        let e = |m: &str| Entry { n: String::new(), c: "call".into(), p: false, m: m.into() };
        let snap: Dump = [("@Description@presentfalse", "->\\let \\if@Description@present \\iffalse "), ("@undescribed@imagestrue", "->\\let \\if@undescribed@images \\iftrue ")].into_iter().map(|(n, m)| (n.to_string(), e(m))).collect();
        for code in ["", "\\@Description@presentfalse \\let \\@vspace \\@vspace@orig ", "\\if@Description@present \\else \\global \\@undescribed@imagestrue \\ClassWarning {\\@classname }{A possible image}\\fi "] {
            assert!(harmless_hook(&snap, code), "{code}");
        }
        for code in ["\\setbox 0\\vbox \\bgroup ", "\\iffalse ", "\\let \\figure \\comment ", "\\fi ", "\\@other@switchtrue "] {
            assert!(!harmless_hook(&snap, code), "{code}");
        }
    }

    /// A hook of a command with parameters (`#1->...`) holds code as much as one without.
    #[test]
    fn hooks_with_parameters_hold_code() {
        let e = |m: &str| Entry { n: String::new(), c: "long_call".into(), p: false, m: m.into() };
        let snap: Dump = [("__hook cmd/mbox/before", "#1->\\setbox 0\\hbox \\bgroup \\__hook_toplevel cmd/mbox/before {#1}\\__hook_next cmd/mbox/before {#1}"), ("__hook cmd/footnote/before", "->\\setbox 0\\hbox \\bgroup \\__hook_toplevel cmd/footnote/before \\__hook_next cmd/footnote/before ")].into_iter().map(|(n, m)| (n.to_string(), e(m))).collect();
        assert!(hook_code(&snap, "cmd/footnote") && hook_code(&snap, "cmd/mbox"));
    }

    fn dump(entries: &[(&str, &str, &str)]) -> Dump {
        entries.iter().map(|(n, c, m)| (n.to_string(), Entry { n: n.to_string(), c: c.to_string(), p: false, m: m.to_string() })).collect()
    }

    /// TeX Live 2026's ltcmd: a command of `m` arguments only calls `\NAME code` with them
    /// (`\__cmd_start_optimized: \NAME code `); the code's long or short parameters say `+m` or `m`.
    #[test]
    fn optimized_document_commands_of_2026() {
        let d = dump(&[
            ("NewReversedHook", "call", "->\\__cmd_start_optimized: \\NewReversedHook code "),
            ("NewReversedHook code", "call", "#1->\\hook_new_reversed:n {#1}"),
            ("two", "call", "->\\__cmd_start_optimized: \\two code "),
            ("two code", "long_call", "#1#2->\\relax"),
            ("none", "call", "->\\__cmd_start_optimized: \\none code "),
            ("odd", "call", "->\\__cmd_start_optimized: \\odd code "),
            ("odd code", "call", "#1.#2->\\relax"),
        ]);
        let exact = |n: &str| match infer(&d, n) {
            Some(Inferred::Exact(s)) => Some(s.args.iter().map(|a| (a.kind == Kind::Mandatory, a.long)).collect::<Vec<_>>()),
            _ => None,
        };
        assert_eq!(exact("NewReversedHook"), Some(vec![(true, false)]));
        assert_eq!(exact("two"), Some(vec![(true, true), (true, true)]));
        assert_eq!(exact("none"), None, "no code macro: unknown");
        assert_eq!(exact("odd"), None, "delimited parameters are not ltcmd's");
    }

    /// LaTeX's encoding-specific commands take what the command of every encoding takes: an accent one argument, a
    /// symbol none; an encoding whose command takes other arguments makes the command opaque.
    #[test]
    fn encoding_specific_commands() {
        let d = dump(&[
            ("`", "call", "->\\T1-cmd \\`\\T1\\` "),
            ("T1\\`", "call", "#1->\\@text@composite \\T1\\` #1\\@empty \\@text@composite {\\add@accent {0}{#1}}"),
            ("OT1\\`", "call", "#1->\\@text@composite \\OT1\\` #1\\@empty \\@text@composite {\\add@accent {18}{#1}}"),
            ("?\\`", "call", "->\\UseTextAccent {OT1}\\`"),
            ("textquoteleft", "call", "->\\T1-cmd \\textquoteleft \\T1\\textquoteleft "),
            ("T1\\textquoteleft", "char_given", "\\char\"60"),
            ("?\\textquoteleft", "call", "->\\UseTextSymbol {OT1}\\textquoteleft "),
            ("odd", "call", "->\\T1-cmd \\odd \\T1\\odd "),
            ("T1\\odd", "call", "#1->#1"),
            ("X2\\odd", "call", "#1#2->#1#2"),
            ("none", "call", "->\\T1-cmd \\none \\T1\\none "),
        ]);
        let args = |n: &str| match infer(&d, n) {
            Some(Inferred::Exact(s)) => Some(s.args.len()),
            _ => None,
        };
        assert_eq!(args("`"), Some(1));
        assert_eq!(args("textquoteleft"), Some(0));
        assert_eq!(args("odd"), None, "encodings disagree: opaque");
        assert_eq!(args("none"), None, "no command of an encoding: opaque");
    }

    /// A body that ends in braced arguments of a call that takes more (`\AddToHook` here) reads more
    /// than its own parameters; one whose last call has all its arguments reads exactly them.
    #[test]
    fn a_body_ending_in_a_short_call_reads_more() {
        let d = dump(&[
            ("BeforeBeginEnvironment", "call", "->\\@protected@testopt \\BeforeBeginEnvironment \\\\BeforeBeginEnvironment {.}"),
            ("\\BeforeBeginEnvironment", "long_call", "[#1]#2->\\AddToHook {env/#2/before}[#1]"),
            ("AddToHook", "long_call", "#1#2->\\relax"),
            ("bold", "long_call", "#1->\\textbf {#1}"),
            ("textbf", "long_call", "#1->\\relax"),
            ("relax", "relax", ""),
        ]);
        assert!(matches!(infer(&d, "BeforeBeginEnvironment"), Some(Inferred::Prefix(s)) if s.args.len() == 2));
        assert!(matches!(infer(&d, "bold"), Some(Inferred::Exact(s)) if s.args.len() == 1));
        assert_eq!(trailing_groups("\\a {x}[y] {z}"), ("\\a", vec![("z", true), ("y", false), ("x", true)]));
        assert_eq!(trailing_groups("\\a \\}"), ("\\a \\}", vec![]));
    }
}

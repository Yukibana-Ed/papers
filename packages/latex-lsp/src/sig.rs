//! Argument signatures: the xparse/ltcmd argument specification (`s o m O{x} d() v`), each argument
//! optionally typed with the language its text is written in (`m:label-def`, `O{}:keys=/tikz`).

use std::fmt;

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum Kind {
    /// `m`: one token or a braced group.
    Mandatory,
    /// `o`, `O{default}`, `d<>`, `D<>{default}`: an optional argument between two characters.
    Optional { open: char, close: char, default: Option<String> },
    /// `s` (`*`) or `t<c>`: an optional single character.
    Flag(char),
    /// `r<>`: a required argument between two characters.
    Delimited { open: char, close: char },
    /// `v`: verbatim, between braces or two equal characters.
    Verbatim,
    /// `\def` parameter text: everything up to the given characters/control sequence.
    Until(String),
    /// `e{^_}`: embellishments, each an optional `^`/`_` followed by an argument.
    Embellish(Vec<char>),
    /// `@3` (contracts only, never ltcmd): the 3 arguments before it are read again while the next
    /// token opens one of them, as biblatex's multicite commands do (`\\cites[p]{a}[q]{b}`).
    /// `parse_contract` makes it the last argument, with at least one of the 3 mandatory, so that
    /// every round reads input; so does deserialising a `Signature`.
    Repeat(usize),
}

/// What the text of an argument is.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum Ty {
    Text,
    Math,
    /// The body of a definition: code run later, with `#1` parameters.
    Code,
    /// The control sequence being defined (`\newcommand{\foo}`).
    CsName,
    EnvName,
    Number,
    Dimen,
    LabelDef,
    LabelRef,
    /// A wrapper's label argument, with the prefix its body adds (`\\figref{x}` = `\\ref{fig:x}`:
    /// `LabelRefWith("fig:")`). Separate variants keep bundles written before them readable.
    LabelDefWith(String),
    LabelRefWith(String),
    /// Citation keys, a comma-separated list (`\\cite{a,b}`).
    Cite,
    File,
    /// A file name as TeX's `\input` reads it: braced, or without braces up to a space
    /// (`\input sections/intro`).
    InputFile,
    Package,
    Color,
    /// A key=value list in the given pgfkeys path or keyval family.
    Keys(String),
    /// A TikZ path (`\draw ... ;`).
    TikzPath,
    /// Read with every character but braces as other (`\url{a%20b}`): from the source when the
    /// argument comes straight from it, otherwise as the tokens already read.
    Verbatim,
    Unknown,
    /// A citation key being defined (`\\bibitem{key}`).
    CiteDef,
    /// Bibliography databases, a comma-separated list (`\\bibliography{a,b}`, `\\addbibresource{x.bib}`).
    Bib,
}

/// A namespace of names that a document defines in one place and refers to by key in others.
/// Everything built on marks (`names.rs`, the language server's navigation and rename) takes the
/// namespace from the mark. Citation keys are defined in databases too (`cite.rs`); marks hold
/// only the `\\bibitem`s of the source.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Ns {
    Label,
    Cite,
}

/// An argument that defines or names a key: its namespace, whether it defines the name, and the
/// prefix the command adds (`fig:` for `\\figref{x}` = `\\ref{fig:x}`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KeyArg<'a> {
    pub ns: Ns,
    pub def: bool,
    pub prefix: &'a str,
}

impl Ty {
    /// What the argument does with a key, when it is a key argument.
    pub fn key(&self) -> Option<KeyArg<'_>> {
        let (def, prefix) = match self {
            Ty::LabelDef => (true, ""),
            Ty::LabelRef => (false, ""),
            Ty::LabelDefWith(p) => (true, p.as_str()),
            Ty::LabelRefWith(p) => (false, p.as_str()),
            Ty::CiteDef => return Some(KeyArg { ns: Ns::Cite, def: true, prefix: "" }),
            Ty::Cite => return Some(KeyArg { ns: Ns::Cite, def: false, prefix: "" }),
            _ => return None,
        };
        Some(KeyArg { ns: Ns::Label, def, prefix })
    }

    /// Text that is read, never counted or stored: a title, a citation or reference key, a file, a
    /// color, a URL. What a command does with such an argument does not depend on it.
    pub fn is_prose(&self) -> bool {
        matches!(self, Ty::Text | Ty::Math | Ty::Cite | Ty::LabelRef | Ty::LabelRefWith(_) | Ty::File | Ty::InputFile | Ty::Color | Ty::Verbatim | Ty::TikzPath | Ty::Bib)
    }

    /// The type of a wrapper's argument that `k` reads with `prefix` added (the whole prefix,
    /// `k.prefix` included); `None` when the namespace has no such type (a citation key with a
    /// prefix: the wrapper's argument stays untyped).
    pub fn key_with(k: KeyArg<'_>, prefix: String) -> Option<Ty> {
        Some(match (k.ns, k.def) {
            (Ns::Label, true) => Ty::LabelDefWith(prefix),
            (Ns::Label, false) => Ty::LabelRefWith(prefix),
            (Ns::Cite, def) if prefix.is_empty() => if def { Ty::CiteDef } else { Ty::Cite },
            (Ns::Cite, _) => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Arg {
    pub kind: Kind,
    pub ty: Ty,
    /// `\\long` (`+m` in ltcmd): the argument may hold `\\par`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub long: bool,
}

/// Invariant: a `Kind::Repeat(n)` is the last argument, with `1 <= n` arguments before it of
/// which one is mandatory (checked when a signature is deserialised, as `parse_contract` makes it).
#[derive(Clone, Debug, PartialEq, Default, serde::Serialize, serde::Deserialize)]
#[serde(try_from = "SignatureData")]
pub struct Signature {
    pub args: Vec<Arg>,
    /// The engine reads exactly these arguments, each with its `long`, and nothing after them: read
    /// from the engine's meaning (`engine::Inferred::Exact`), a `\\newcommand`, an ltcmd
    /// specification or an undelimited `\\def`. A missing mandatory argument is then an error in the
    /// engine too. False for a contract's or a guessed signature.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub exact: bool,
}

/// A signature as serialised, before its invariant is checked.
#[derive(serde::Deserialize)]
struct SignatureData {
    args: Vec<Arg>,
    #[serde(default)]
    exact: bool,
}

impl TryFrom<SignatureData> for Signature {
    type Error = String;
    fn try_from(d: SignatureData) -> Result<Self, String> {
        for (i, a) in d.args.iter().enumerate() {
            if let Kind::Repeat(n) = a.kind {
                if i + 1 != d.args.len() || n == 0 || n > i || !d.args[i - n..i].iter().any(|r| r.kind == Kind::Mandatory) {
                    return Err(format!("a repeat of {n} arguments at argument {}", i + 1));
                }
            }
        }
        Ok(Signature { args: d.args, exact: d.exact })
    }
}

impl Signature {
    pub fn mandatory(n: usize) -> Self {
        Signature { args: (0..n).map(|_| Arg { kind: Kind::Mandatory, ty: Ty::Unknown, long: false }).collect(), exact: false }
    }
    /// The number of brace arguments, ignoring optional ones: what a `{` completion inserts.
    pub fn mandatory_count(&self) -> usize {
        self.args.iter().filter(|a| matches!(a.kind, Kind::Mandatory | Kind::Delimited { .. } | Kind::Verbatim)).count()
    }
    /// The ltcmd specification string, without types.
    pub fn spec(&self) -> String {
        self.args.iter().map(|a| a.kind.to_string()).collect::<Vec<_>>().join(" ")
    }
}

impl fmt::Display for Kind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Kind::Mandatory => write!(f, "m"),
            Kind::Optional { open: '[', close: ']', default: None } => write!(f, "o"),
            Kind::Optional { open: '[', close: ']', default: Some(d) } => write!(f, "O{{{d}}}"),
            Kind::Optional { open, close, default: None } => write!(f, "d{open}{close}"),
            Kind::Optional { open, close, default: Some(d) } => write!(f, "D{open}{close}{{{d}}}"),
            Kind::Flag('*') => write!(f, "s"),
            Kind::Flag(c) => write!(f, "t{c}"),
            Kind::Delimited { open, close } => write!(f, "r{open}{close}"),
            Kind::Verbatim => write!(f, "v"),
            Kind::Until(s) => write!(f, "u{{{s}}}"),
            Kind::Embellish(cs) => write!(f, "e{{{}}}", cs.iter().collect::<String>()),
            Kind::Repeat(n) => write!(f, "@{n}"),
        }
    }
}

fn parse_ty(s: &str) -> Ty {
    match s {
        "text" => Ty::Text,
        "math" => Ty::Math,
        "code" => Ty::Code,
        "cs" | "csname" => Ty::CsName,
        "envname" => Ty::EnvName,
        "number" => Ty::Number,
        "dimen" => Ty::Dimen,
        "label-def" => Ty::LabelDef,
        "label-ref" => Ty::LabelRef,
        "cite" => Ty::Cite,
        "cite-def" => Ty::CiteDef,
        "bib" => Ty::Bib,
        "file" => Ty::File,
        "input-file" => Ty::InputFile,
        "package" => Ty::Package,
        "color" => Ty::Color,
        "tikzpath" => Ty::TikzPath,
        "verbatim" => Ty::Verbatim,
        _ => match s.strip_prefix("keys=") {
            Some(p) => Ty::Keys(p.to_string()),
            None => Ty::Unknown,
        },
    }
}

/// Parses an argument specification such as `s O{}:keys=/tikz m:label-def`, as ltcmd reads it
/// (a document's `\\NewDocumentCommand`).
/// Returns `None` for a specification it does not understand (`>{...}` processors are skipped).
pub fn parse(spec: &str) -> Option<Signature> {
    parse_with(spec, false)
}

/// Parses a contract's specification: `parse`'s, plus a final repeat marker `@n` (`d() d() o o
/// m:cite @3`). Returns `None` unless the marker is last, `1 <= n <=` the arguments before it, and
/// one of the `n` arguments it repeats is mandatory (so every round reads input).
pub fn parse_contract(spec: &str) -> Option<Signature> {
    parse_with(spec, true)
}

fn parse_with(spec: &str, contract: bool) -> Option<Signature> {
    let cs: Vec<char> = spec.chars().collect();
    let mut i = 0;
    let mut args = Vec::new();
    let mut long = false;
    // Reads a braced group starting at cs[i] == '{'.
    fn group(cs: &[char], i: &mut usize) -> Option<String> {
        if cs.get(*i) != Some(&'{') {
            return None;
        }
        let mut depth = 0;
        let start = *i + 1;
        while *i < cs.len() {
            match cs[*i] {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        let s: String = cs[start..*i].iter().collect();
                        *i += 1;
                        return Some(s);
                    }
                }
                _ => {}
            }
            *i += 1;
        }
        None
    }
    while i < cs.len() {
        let c = cs[i];
        i += 1;
        let kind = match c {
            ' ' | '\t' | '\n' | '!' => continue,
            '+' => {
                long = true;
                continue;
            }
            '>' | '=' => {
                group(&cs, &mut i)?;
                continue;
            }
            'm' => Kind::Mandatory,
            '@' if contract => {
                let n = cs.get(i)?.to_digit(10)? as usize;
                i += 1;
                let repeated = args.len().checked_sub(n).filter(|_| n >= 1).map(|k| &args[k..])?;
                if !repeated.iter().any(|a: &Arg| a.kind == Kind::Mandatory) || cs[i..].iter().any(|c| !c.is_whitespace()) {
                    return None;
                }
                Kind::Repeat(n)
            }
            'o' => Kind::Optional { open: '[', close: ']', default: None },
            'O' => Kind::Optional { open: '[', close: ']', default: Some(group(&cs, &mut i)?) },
            's' => Kind::Flag('*'),
            'v' => Kind::Verbatim,
            'b' => continue,
            't' => {
                let c = *cs.get(i)?;
                i += 1;
                Kind::Flag(c)
            }
            'd' | 'r' | 'R' | 'D' => {
                let open = *cs.get(i)?;
                let close = *cs.get(i + 1)?;
                i += 2;
                match c {
                    'd' => Kind::Optional { open, close, default: None },
                    'D' => Kind::Optional { open, close, default: Some(group(&cs, &mut i)?) },
                    'R' => {
                        group(&cs, &mut i)?;
                        Kind::Delimited { open, close }
                    }
                    _ => Kind::Delimited { open, close },
                }
            }
            'u' | 'l' => Kind::Until(if c == 'u' { group(&cs, &mut i)? } else { "{".into() }),
            'e' | 'E' => {
                let g = group(&cs, &mut i)?;
                if c == 'E' {
                    group(&cs, &mut i)?;
                }
                Kind::Embellish(g.chars().filter(|c| !c.is_whitespace()).collect())
            }
            _ => return None,
        };
        let mut ty = Ty::Unknown;
        if cs.get(i) == Some(&':') {
            i += 1;
            let start = i;
            while i < cs.len() && !cs[i].is_whitespace() {
                i += 1;
            }
            ty = parse_ty(&cs[start..i].iter().collect::<String>());
        }
        args.push(Arg { kind, ty, long: std::mem::take(&mut long) });
    }
    Some(Signature { args, exact: false })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trip() {
        let s = parse("s o m O{x y} d() m:label-def").unwrap();
        assert_eq!(s.spec(), "s o m O{x y} d() m");
        assert_eq!(s.args[5].ty, Ty::LabelDef);
        assert_eq!(s.mandatory_count(), 2);
        assert_eq!(parse(">{\\SplitList{;}} m").unwrap().spec(), "m");
        let l = parse("+m m").unwrap();
        assert!(l.args[0].long && !l.args[1].long);
        let s = parse_contract("d() d() o o m:cite @3").unwrap();
        assert_eq!(s.spec(), "d() d() o o m @3");
        assert_eq!(s.args[4].ty, Ty::Cite);
        // Never in a document's own specification; only last, over a mandatory argument.
        for bad in ["m @0", "@1", "o @1", "m @2", "m @1 m"] {
            assert!(parse_contract(bad).is_none(), "{bad}");
        }
        assert!(parse("m @1").is_none());
        // Nor from a bundle: deserialising checks the same.
        let good = serde_json::to_value(parse_contract("o m @2").unwrap()).unwrap();
        assert!(serde_json::from_value::<Signature>(good.clone()).is_ok());
        let mut bad = good;
        bad["args"][2]["kind"] = serde_json::json!({"Repeat": 9});
        assert!(serde_json::from_value::<Signature>(bad).is_err());
    }
}

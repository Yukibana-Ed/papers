//! A document-order abstract interpreter for LaTeX.
//!
//! It reads the project as TeX would, from the main file through `\input`s, keeping the set of
//! defined names in scopes. Each name is *definite* (defined on every run), *possible* (defined
//! on some reading, e.g. inside a group whose extent we could not be sure of) or absent. An absent
//! name may still be defined by what the analysis does not follow (a package without data, code it
//! does not run): the analysis serves completion, navigation and the outline, and reports nothing
//! itself. What it marks *sure* (`Mark::sure`) runs, as written, exactly once whenever the
//! document does: only such a citation is checked against the databases (`cite::missing`).

use crate::contract::{Contract, Effect, Opt, Purity, Verb};
use crate::lex::{Cat, Catcodes, Lexer, Tok, Token};
use crate::sig::{self, KeyArg, Kind, Signature, Ty};
pub use crate::sig::Ns;
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::rc::Rc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Certainty {
    Definite,
    Possible,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Origin {
    Package(String),
    Source { file: usize, span: Range<usize> },
    Primitive,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Def {
    pub sig: Option<Signature>,
    pub certainty: Certainty,
    pub origin: Origin,
    pub purity: Purity,
    pub only_in: Vec<String>,
    /// For a user macro: its body defines something when run.
    pub effectful: bool,
    /// For a user macro: the names its body defines by writing them out (`\def\tmp{...}`).
    pub body_defs: Vec<String>,
    pub cond: i8,
    /// It may read more arguments than its signature says.
    pub more: bool,
    /// Known to be an assignment local to its group: gone when an environment or `\begingroup` ends.
    /// When false and not made in the outermost scope, it may be global: it survives as *possible*.
    pub local: bool,
    /// For a user macro: its body runs a command that changes numbering (`\\section`, `\\caption`,
    /// `\\refstepcounter`, …): a call is a structure mark (see `Mark`).
    pub numbers: bool,
    /// For a user macro: what it runs, from which the analysis works out what a body that calls it
    /// defines (`Analyzer::effects_of`). `None` when the body is not these tokens (`\\edef`, a body
    /// `\\expandafter` computes) or the definition has none.
    pub body: Option<Rc<MacroBody>>,
    /// For a user macro: made in a conditional over another definition, so either may be in force.
    pub ambiguous: bool,
}

/// What a macro runs: its body and, for an optional first argument, the default. Token spans are
/// not kept (they are 0..0): a body is compared by its tokens.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct MacroBody {
    pub toks: Vec<Token>,
    pub default: Option<Vec<Token>>,
}

impl Def {
    /// A definition with signature `sig`, `certainty`, `origin` and `purity`, and nothing else
    /// known: no `only_in`, body, body effects or conditional, not local, reading its signature.
    pub fn new(sig: Option<Signature>, certainty: Certainty, origin: Origin, purity: Purity) -> Def {
        Def { sig, certainty, origin, purity, only_in: vec![], effectful: false, body_defs: vec![], cond: 0, more: false, local: false, numbers: false, body: None, ambiguous: false }
    }
}

impl MacroBody {
    /// A body of `toks` (spans dropped), with `default` as given.
    fn new(toks: &[Token], default: Option<&[Token]>) -> MacroBody {
        let strip = |ts: &[Token]| ts.iter().map(|t| Token { tok: t.tok.clone(), span: 0..0 }).collect();
        MacroBody { toks: strip(toks), default: default.map(strip) }
    }
}

/// Whether a name used is defined where it is used, as far as the analysis follows the document.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Defined(Certainty),
    /// Not defined by what the analysis followed: the document may still define it by means the
    /// analysis does not follow.
    Undefined,
}

#[derive(Clone, Debug)]
pub struct Use {
    pub file: usize,
    pub span: Range<usize>,
    pub name: String,
    pub env: bool,
    pub status: Status,
    pub in_body: bool,
    /// Inside a definition's body: run later.
    pub deferred: bool,
}

#[derive(Clone, Debug)]
pub struct DefRec {
    pub name: String,
    pub env: bool,
    pub file: usize,
    pub span: Range<usize>,
    pub sig: Option<Signature>,
}

/// What a `Mark` records.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MarkKind {
    /// A name defined in a namespace (`\\label{x}`): `name` is the whole name, `span` the text
    /// written at this place (a wrapper such as `\\figlabel{x}` adds `fig:`: the name is longer than
    /// the span by that prefix). A name holding `\\` or `#` is built by macros: its value is not
    /// known from the source.
    Def(Ns),
    /// A name referred to, one per key of `\\cref{a,b}`: name and span as for `Def`.
    Ref(Ns),
    /// `\\begin{name}` / `\\end{name}`: `span` is the environment's name.
    Begin,
    End,
    /// A command that changes numbering or titles something (`name`: `section`, `caption`, `\\\\`,
    /// a user macro whose body does): `span` is the control sequence.
    Heading,
    /// The arguments of a `Heading` that may decide a number (`5` of `\\setcounter{page}{5}`,
    /// `start=3` of an enumerate): `span` is the argument with its delimiters. Prose arguments of
    /// the engine's and packages' commands (a title, a caption) have none.
    Args,
}

impl MarkKind {
    /// The namespace of a definition or reference, and whether it is the definition.
    pub fn key(self) -> Option<(Ns, bool)> {
        match self {
            MarkKind::Def(ns) => Some((ns, true)),
            MarkKind::Ref(ns) => Some((ns, false)),
            _ => None,
        }
    }
}

/// A fact about the document's labels and structure, in reading order (one vector, so that the
/// incremental machinery keeps one list: checkpoints' `Lens`, `Tail`, the splice in `finish`).
#[derive(Clone, Debug)]
pub struct Mark {
    pub kind: MarkKind,
    pub name: String,
    pub file: usize,
    pub span: Range<usize>,
    /// Read outside any TeX conditional: it is run whenever the document is. A definition also
    /// only where it runs once (`Analyzer::runs_once`), and a citation only where it is run as
    /// written, exactly once, by a package's citation command (`Analyzer::sure`, `read_args`).
    pub sure: bool,
    /// Read in the text an `\\iffalse` skips (up to its `\\else` or `\\fi`): never run.
    pub skipped: bool,
}

#[derive(Clone, Debug)]
pub struct Region {
    pub file: usize,
    pub span: Range<usize>,
    pub lang: Ty,
    /// The text is run here as written, exactly once whenever the document is (`Analyzer::sure`).
    pub sure: bool,
}

#[derive(PartialEq, Clone, Debug)]
enum GroupKind {
    Brace,
    Semi,
    Env(String),
}

#[derive(Clone, PartialEq)]
struct Scope {
    kind: GroupKind,
    cmds: HashMap<String, Def>,
    envs: HashMap<String, Def>,
    /// The `{` or `\begin` that opened it.
    open: (usize, Range<usize>),
    /// The names of this environment exist here although no `\begin` opened it (`\tikz ...;`,
    /// `\tikzpicture`); with `true`, only up to the end of the paragraph.
    as_env: Option<(String, bool)>,
    after: After,
    /// Its body is run exactly once where it stands. True for a brace group or `\\begingroup`, and
    /// for an environment of a contract, of a `closed` declarator such as `\\newtheorem`, or of
    /// the engine in `RUNS_ONCE_ENVS`, with no code in its hooks (`Analyzer::hooked`); false for
    /// any other (`\\NewEnviron`, `\\excludecomment`, a `\\newenvironment` that boxes its body,
    /// `lrbox`, an unknown one).
    once: bool,
    /// Environments and `\begingroup`s whose opening and end are on different sides of the
    /// braces of an argument inside this scope: a later `\end` of one with no opening is passed over.
    crossed: Vec<Crossed>,
    /// A brace group whose `{` no command can be reading as an argument (`free_brace`), so its
    /// `}` ends whatever command comes right before it. False for any other scope.
    free: bool,
    /// Opened inside a conditional: the other branch may open another or none, so its end, or its
    /// lack of one, says nothing about the text's structure (`\\ifx..\\begin{figure}[t]\\else
    /// \\begin{figure}[h]\\fi` is one figure).
    cond: bool,
}

/// A scope whose opening and end are on different sides of an argument's braces (`Scope::crossed`).
#[derive(Clone, PartialEq)]
struct Crossed {
    kind: GroupKind,
    /// Drained by the braces while still open, with its `once`: the text up to its `\end` is still in it.
    once: bool,
}

impl Scope {
    fn new(kind: GroupKind, open: (usize, Range<usize>)) -> Self {
        Scope { kind, cmds: HashMap::new(), envs: HashMap::new(), open, as_env: None, after: After::Nothing, once: true, crossed: vec![], free: false, cond: false }
    }

    /// Is it the braces of an argument (possibly) run in place?
    fn is_arg(&self) -> bool {
        !matches!(self.after, After::Nothing)
    }
}

#[derive(Clone)]
pub struct Project {
    pub files: Vec<(String, String)>,
}

impl Project {
    /// The file the engine reads for the file name `name`, given in a file whose outermost reader
    /// is the main file `main`: `name` as a path from the main file's folder (where the engine
    /// runs), with `.tex` added first unless it ends in `.tex`, as kpathsea tries.
    ///
    /// Returns `None` when no project file has exactly that path (a file of the TeX tree, one
    /// outside the project, an absolute path, or an empty name): the caller does not know what is
    /// read and must not guess.
    pub fn find(&self, main: usize, name: &str) -> Option<usize> {
        let name = name.trim();
        if name.is_empty() || name.ends_with('/') {
            return None;
        }
        let path = crate::paths::join(crate::paths::folder_of(&self.files[main].0), name)?;
        let path = path.trim_end_matches('/');
        let with_tex = (!path.ends_with(".tex")).then(|| format!("{path}.tex"));
        with_tex.iter().map(String::as_str).chain([path]).find_map(|c| self.files.iter().position(|(p, _)| p == c))
    }
}

thread_local! {
    static STEPS_TAKEN: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// The steps one run takes at most: it stops there with the world open (`Analyzer::step`).
const MAX_STEPS: usize = 5_000_000;
/// The files one run starts reading at most: it stops at the next with the world open
/// (`Analyzer::push_file`). Each file read keeps memory that its steps do not bound (a tree of 12
/// files, each input four times by the one above, filled 700 MB within the step cap).
const MAX_FILE_READS: usize = 1000;
/// The groups open at once at most (the engine's limit is 255): a run stops at a deeper one with
/// the world open (`Analyzer::open_group`).
const MAX_SCOPES: usize = 1000;

/// The analyzer steps (tokens processed) this thread has taken so far, for any purpose: runs,
/// probes, checkpoints taken while idle. Promise: never decreases, and depends only on what was
/// analysed, never on time or machine; so its growth across a request is that request's analyzer
/// work. It counts `Analyzer::step` only: building the reference index, parsing `.bib` files,
/// assembling completions and writing diagnostics take no steps (the first `references` request on
/// the demo paper takes about 8 ms and 0 steps), so a change to that work is measured by time.
#[cfg(test)]
pub fn steps_taken() -> u64 {
    STEPS_TAKEN.with(|n| n.get())
}

pub struct Db {
    pub contracts: HashMap<String, Contract>,
}

pub struct Analysis {
    pub uses: Vec<Use>,
    pub defs: Vec<DefRec>,
    pub marks: Vec<Mark>,
    pub regions: Vec<Region>,
    /// Arguments read with the type the engine or a contract gives them that hold one item of
    /// nothing but characters (`Analyzer::note_typed`): file and span, braces included. A word there
    /// is no key, and no wrapper of the document reads it.
    pub typed: Vec<(usize, Range<usize>)>,
    pub loaded: Vec<String>,
}

struct Source<'a> {
    file: usize,
    lex: Lexer<'a>,
    /// Tokens already read from the source below and put back (the token \usepackage looked at for
    /// its trailing `[`): TeX reads them after this file, not before it.
    after: Vec<(usize, Token)>,
}

pub struct Analyzer<'a> {
    project: &'a Project,
    db: &'a Db,
    sources: Vec<Source<'a>>,
    /// Tokens put back, to be read next (the last first).
    pushback: Vec<(usize, Token)>,
    scopes: Vec<Scope>,
    in_body: bool,
    /// A `\\catcode` change the analysis does not follow was read: what the text lexes to is
    /// unknown from here on, so nothing read after it is sure (`Analyzer::sure`).
    cat_unknown: bool,
    /// The depth of the source stack at an `\\endinput` that may run (in a conditional, in an
    /// argument that may not run, in a document macro's body): the rest of that file may be left
    /// unread, so nothing read until it ends is sure (0: none).
    ended_maybe: usize,
    expl: bool,
    deferred: Vec<(usize, Vec<Token>)>,
    out: Analysis,
    /// Catcodes carried across \input.
    cat: Catcodes,
    steps: usize,
    /// Files this run started reading (`MAX_FILE_READS`).
    file_reads: usize,
    /// Source depths of project packages being read: @ goes back to other when they end.
    local_pkg_depth: Vec<usize>,
    /// The main file: input and package file names are found from its folder.
    main: usize,
    /// Per environment: names bound inside, environments that exist inside, and whether that is all.
    env_info: Rc<HashMap<String, (Vec<String>, Vec<String>, bool)>>,
    /// Contract definitions of commands that exist only inside an environment, whose name the engine
    /// holds with another meaning outside (url's \\path beside TikZ's): bound when the environment begins.
    env_only: Rc<HashMap<String, Def>>,
    /// Depth of TeX conditionals we are inside: code here may be skipped.
    cond_depth: u32,
    /// The depth of the `\\iffalse` whose skipped text we are in (0: none; see `Mark::skipped`).
    dead: u32,
    /// How many files were being read when that `\\iffalse` was: when its file ends, TeX inserts
    /// the `\\fi` ("Incomplete \\iffalse") and reads on.
    dead_src: usize,
    /// Names the body scanned last defines literally; taken by the definition being made.
    last_body_defs: std::cell::RefCell<Vec<String>>,
    /// The body scanned last opens more TeX conditionals than it closes; taken by the definition
    /// being made, which then opens one where it runs.
    last_opens: std::cell::Cell<bool>,
    /// The last command may read more arguments than we know: the groups that follow may be them.
    maybe_args: bool,
    /// The names at \begin{document}, shared by every checkpoint; looked up after the scopes.
    base: Rc<Base>,
    /// Stop reading when this file is at or past this position.
    halt_at: Option<(usize, usize)>,
    halted: bool,
    /// The command read last (for statistics).
    cur_cmd: String,
    /// The last `read_arg` opened a group to be run in place instead of reading the argument.
    arg_opened: bool,
    /// `\global` was read: the next assignment is global.
    global_next: bool,
    /// `\long` was read: the next definition's arguments may hold `\par`.
    long_next: bool,
    /// The next command may not read what follows it: it comes after `\expandafter`, or after a
    /// command that may read more than we know (and so may take it and what follows as arguments).
    next_borrowed: bool,
    /// The command read now comes right after a borrowed one (`next_borrowed`), which may expand it
    /// first (`\\expandafter\\figref\\@firstofone{a}`).
    next_expanded: bool,
    /// The command token read last was `\\expandafter`, which expands the one after the next first
    /// (comments and spaces between them are no tokens).
    after_expandafter: bool,
    /// Names of the engine's commands and environments that may have been redefined by means the
    /// analysis does not follow, so that `runs_once` no longer trusts them: the words (runs of
    /// ASCII letters) written in the arguments of commands whose effects it does not know, of a
    /// document macro whose body defines something, and of deferred code; after a command it does
    /// not know, and after a hook command; in the bodies of definitions
    /// that may define something (`scan_body`); the names a definition redefines, with the
    /// environment whose command it defines (`\\def\\endfigure`); and an environment made in the
    /// body.
    /// Known deviations: a name built from pieces, and what a class or package does with an
    /// environment internally, are not seen (so `abstract`, which classes store, is not in
    /// `RUNS_ONCE_ENVS`).
    mentioned: Rc<HashSet<String>>,
    /// The document defined an active character or a control sequence whose name is not letters
    /// (`\\def~`, `\\expandafter\\def\\csname a b\\endcsname`): a macro's code may run one where
    /// the body scan, which reads text with the usual catcodes, sees nothing (an active character
    /// in a body is then code we do not know).
    odd_defs: bool,
    /// Per file, the bytes that `mention_after` last read there, every word of them mentioned.
    /// Emptied on `restore`, which goes back to a `mentioned` from before them.
    scanned: Vec<Range<usize>>,
    /// Per file, the end of the furthest bytes `mention_after` read into `mentioned` (ahead of the
    /// position read): the state depends on the text up to there (`Checkpoint::unaffected`).
    reach: Vec<usize>,
    /// An active character was read in this paragraph: we do not know what it did with the text
    /// after it (a short verbatim, a shorthand), so nothing up to the paragraph's end is sure.
    quiet_par: bool,
    /// Files that have been entered.
    visited: Vec<bool>,
    last_cp_step: usize,
    last_anchor_step: usize,
    /// Steps plus names loaded from contracts: what checkpoints are spaced by.
    work: usize,
    /// The body's first checkpoint has been taken.
    body_anchored: bool,
}

/// Names that no longer change, newest layer first: the preamble's definitions frozen at each of its
/// checkpoints (shared by every later checkpoint), and in the body the names at `\begin{document}`
/// (a layer with `body` set, over the preamble's layers and the engine's own names).
#[derive(Default)]
pub struct Base {
    cmds: HashMap<String, Def>,
    envs: HashMap<String, Def>,
    parent: Option<Rc<Base>>,
    depth: usize,
}

/// Whether running what `d` defines may define a name: effects other than verbatim,
/// unknown effects of an engine or package command, or a document macro whose body defines.
fn may_define(d: &Def) -> bool {
    match &d.purity {
        Purity::Pure => false,
        Purity::Effects(es) => es.iter().any(|e| e.verb != Verb::Verbatim),
        Purity::Unknown => !matches!(d.origin, Origin::Source { .. }) || d.effectful || !d.body_defs.is_empty(),
    }
}

/// What running a body defines (`Analyzer::effects_of`).
#[derive(Default, Clone)]
struct BodyEffects {
    /// It may define a name we cannot name from the body alone.
    opaque: bool,
    /// The names it defines by writing them out.
    names: Vec<String>,
}

impl BodyEffects {
    fn add(&mut self, o: BodyEffects) {
        self.opaque |= o.opaque;
        self.names.extend(o.names);
    }
}

impl Base {
    fn get(&self, name: &str, env: bool) -> Option<&Def> {
        let mut p = Some(self);
        while let Some(x) = p {
            if let Some(d) = if env { x.envs.get(name) } else { x.cmds.get(name) } {
                return Some(d);
            }
            p = x.parent.as_deref();
        }
        None
    }

    /// Every visible definition by name (for tests).
    #[cfg(test)]
    fn view(&self, env: bool) -> HashMap<&str, &Def> {
        let mut m = HashMap::new();
        self.each(env, &mut |n, d| {
            m.entry(n.as_str()).or_insert(d);
        });
        m
    }

    /// The layers, newest first.
    fn layers(&self) -> Vec<&Base> {
        let mut out = vec![];
        let mut b = Some(self);
        while let Some(x) = b {
            out.push(x);
            b = x.parent.as_deref();
        }
        out
    }

    /// Calls `f` on every visible definition, nearest first; a name may come more than once (the
    /// first is the one that counts).
    fn each<'b>(&'b self, env: bool, f: &mut dyn FnMut(&'b String, &'b Def)) {
        for l in self.layers() {
            for (n, d) in if env { &l.envs } else { &l.cmds } {
                f(n, d);
            }
        }
    }

    /// The same names with the same definitions.
    /// (Sufficient, not necessary: the layers above the newest layer both share must hold the same.)
    fn same(a: &Rc<Base>, b: &Rc<Base>) -> bool {
        if Rc::ptr_eq(a, b) {
            return true;
        }
        let bl: Vec<*const Base> = b.layers().iter().map(|l| *l as *const Base).collect();
        let al = a.layers();
        let common = al.iter().map(|l| *l as *const Base).find(|p| bl.contains(p));
        fn above(layers: Vec<&Base>, common: Option<*const Base>) -> Vec<&Base> {
            layers.into_iter().take_while(|l| Some(*l as *const Base) != common).collect()
        }
        fn flat<'b>(ls: &[&'b Base], env: bool) -> HashMap<&'b str, &'b Def> {
            let mut m = HashMap::new();
            for l in ls.iter().rev() {
                for (n, d) in if env { &l.envs } else { &l.cmds } {
                    m.insert(n.as_str(), d);
                }
            }
            m
        }
        let (x, y) = (above(al, common), above(b.layers(), common));
        if common.is_none() && (x.last().is_some_and(|l| l.parent.is_some()) || y.last().is_some_and(|l| l.parent.is_some())) {
            return false;
        }
        if x.len() == 1 && y.len() == 1 {
            return x[0].cmds == y[0].cmds && x[0].envs == y[0].envs;
        }
        flat(&x, false) == flat(&y, false) && flat(&x, true) == flat(&y, true)
    }

    /// One layer holding what all of them hold (preamble layers only).
    fn merged(&self) -> Base {
        let mut cmds = HashMap::new();
        let mut envs = HashMap::new();
        for l in self.layers().into_iter().rev() {
            cmds.extend(l.cmds.iter().map(|(n, d)| (n.clone(), d.clone())));
            envs.extend(l.envs.iter().map(|(n, d)| (n.clone(), d.clone())));
        }
        Base { cmds, envs, ..Default::default() }
    }

    /// This base as it reads after `e`: definitions in the text after the edit move with it.
    /// Layers that need no change stay shared; `memo` maps old layers to moved ones for one edit.
    fn moved(self: &Rc<Base>, e: &Edit, memo: &mut Vec<(Rc<Base>, Rc<Base>)>) -> Rc<Base> {
        if let Some((_, m)) = memo.iter().find(|(o, _)| Rc::ptr_eq(o, self)) {
            return m.clone();
        }
        let parent = self.parent.as_ref().map(|p| p.moved(e, memo));
        let after = |d: &Def| matches!(&d.origin, Origin::Source { file, span } if *file == e.file && span.start >= e.start + e.old_len);
        let same_parent = match (&parent, &self.parent) {
            (Some(a), Some(b)) => Rc::ptr_eq(a, b),
            _ => true,
        };
        let out = if same_parent && !self.cmds.values().chain(self.envs.values()).any(after) {
            self.clone()
        } else {
            let mut cmds = self.cmds.clone();
            let mut envs = self.envs.clone();
            for d in cmds.values_mut().chain(envs.values_mut()) {
                shift_def(d, e);
            }
            Rc::new(Base { cmds, envs, parent, depth: self.depth })
        };
        memo.push((self.clone(), out.clone()));
        out
    }
}

/// What happens when a group closes.
#[derive(Clone, PartialEq)]
enum After {
    Nothing,
    /// The group came after a command that may read more arguments: the next group may be one too.
    MaybeArgs,
    /// The group is an argument run in place: the command goes on reading its arguments.
    Args(Box<Pending>),
}

/// A command whose arguments are being read. It lives in the scope of the argument being run in
/// place, not on the call stack, so that the main loop can stop and continue between any two tokens.
#[derive(Clone, PartialEq)]
struct Pending {
    name: String,
    def: Def,
    args: Vec<ArgVal>,
    /// The argument of the signature to read next.
    next: usize,
    file: usize,
    span: Range<usize>,
    global: bool,
    /// A call in the body that may change a number: its arguments get `Args` marks.
    steps: bool,
    /// The engine's or a contract's command, reading what follows it as written (not right after
    /// a command that `\\expandafter` or an unknown signature borrows): its arguments are read
    /// with their types (`Analyzer::note_typed`).
    typed: bool,
}

/// The control sequence a definer defines (`read_defined_cs`).
struct Defined {
    file: usize,
    tok: Token,
    /// It came after `\\expandafter`: the token after it is expanded once before the definer reads on.
    then_expanded: bool,
}

#[derive(Clone, PartialEq)]
struct ArgVal {
    file: usize,
    tokens: Vec<Token>,
    span: Range<usize>,
    present: bool,
}

impl ArgVal {
    /// The argument's text, trimmed: the source's at `span`.
    fn text(&self, project: &Project) -> String {
        let src = &project.files[self.file].1;
        src.get(self.span.clone()).unwrap_or("").trim().to_string()
    }
    /// The control sequence named by a `\newcommand{\foo}` or `\newcommand\foo` argument.
    /// `None` when the argument holds anything else than one control sequence and spaces (`{\\csname
    /// a\\endcsname}`, `{\\a\\b}`): a name we cannot read.
    fn cs(&self) -> Option<String> {
        let mut it = self.tokens.iter().filter(|t| t.cat() != Some(Cat::Space));
        match (it.next().map(|t| &t.tok), it.next()) {
            (Some(Tok::Cs(n)), None) if n != "csname" => Some(n.clone()),
            _ => None,
        }
    }
}

/// Commands that add code to a hook (`\\AddToHook{env/table/begin}{…}`), which runs where the hook does.
/// The names `Analyzer::command` runs by name with behaviour no `Def` states: a `\\let` copy of one
/// is a token we know nothing of (`let_copy`). The grouping and cell commands it also matches are
/// not here: a copy does what their `Def` says, but opens or closes no group of ours.
const RUN_BY_NAME: &[&str] = &[
    "string", "meaning", "noexpand", "show", "fontname", "detokenize", "makeatletter", "makeatother", "ExplSyntaxOn", "ExplSyntaxOff", "verb", "lstinline", "mintinline",
    "Verb", "csname", "def", "edef", "gdef", "xdef", "global", "let", "futurelet", "chardef", "mathchardef", "Umathchardef", "Umathcharnumdef", "countdef", "dimendef",
    "skipdef", "muskipdef", "toksdef", "attributedef", "luadef", "font", "begin", "end", "expandafter", "long", "outer", "protected", "catcode", "endinput",
    "@namedef", "NewCommandCopy", "RenewCommandCopy", "DeclareCommandCopy", "NewEnvironmentCopy", "RenewEnvironmentCopy", "DeclareEnvironmentCopy",
];

const HOOK_CMDS: &[&str] = &["AddToHook", "AddToHookNext", "AddToHookWithArguments", "AtBeginEnvironment", "AtEndEnvironment", "BeforeBeginEnvironment", "AfterEndEnvironment"];

/// Whether environment `name` is open in `scopes`, as a group or run in place (`Scope::as_env`).
fn env_open(scopes: &[Scope], name: &str) -> bool {
    scopes.iter().any(|s| matches!(&s.kind, GroupKind::Env(n) if n == name) || matches!(&s.as_env, Some((n, _)) if n == name))
}

/// Whether `d` defines its name inside `scopes`: it is not limited to environments (`only_in`),
/// or one of them is open. Where it is not, the name is absent.
fn in_force(d: &Def, scopes: &[Scope]) -> bool {
    d.only_in.is_empty() || d.only_in.iter().any(|e| env_open(scopes, e))
}

const DEFINERS: &[&str] = &[
    "def", "edef", "gdef", "xdef", "let", "futurelet", "newcommand", "renewcommand", "providecommand", "DeclareRobustCommand",
    "NewDocumentCommand", "RenewDocumentCommand", "ProvideDocumentCommand", "DeclareDocumentCommand", "newenvironment",
    "renewenvironment", "NewDocumentEnvironment", "newtheorem", "DeclareMathOperator", "newcounter", "newlength", "newif",
    "chardef", "mathchardef", "countdef", "dimendef", "skipdef", "toksdef", "csname", "global", "catcode", "makeatletter",
];

impl<'a> Analyzer<'a> {
    pub fn new(project: &'a Project, db: &'a Db) -> Self {
        let mut a = Self::bare(project, db);
        // TeX's primitives and the LaTeX kernel are always there.
        for k in ["latex"] {
            a.load(k, 0, 0..0);
        }
        a
    }

    /// An analyzer that knows nothing yet: to be filled by `restore`.
    fn bare(project: &'a Project, db: &'a Db) -> Self {
        let a = Analyzer {
            project,
            db,
            sources: vec![],
            pushback: vec![],
            scopes: vec![Scope::new(GroupKind::Semi, (0, 0..0))],
            in_body: false,
            cat_unknown: false,
            ended_maybe: 0,
            expl: false,
            deferred: vec![],
            out: Analysis { uses: vec![], defs: vec![], marks: vec![], regions: vec![], typed: vec![], loaded: vec![] },
            cat: Catcodes::latex(),
            steps: 0,
            file_reads: 0,
            local_pkg_depth: vec![],
            main: 0,
            env_info: Rc::new(HashMap::new()),
            env_only: Rc::new(HashMap::new()),
            cond_depth: 0,
            dead: 0,
            dead_src: 0,
            last_body_defs: std::cell::RefCell::new(vec![]),
            last_opens: std::cell::Cell::new(false),
            maybe_args: false,
            base: Rc::new(Base::default()),
            halt_at: None,
            halted: false,
            cur_cmd: String::new(),
            arg_opened: false,
            global_next: false,
            long_next: false,
            next_borrowed: false,
            next_expanded: false,
            after_expandafter: false,
            mentioned: Rc::default(),
            odd_defs: false,
            scanned: vec![0..0; project.files.len()],
            reach: vec![0; project.files.len()],
            quiet_par: false,
            visited: vec![false; project.files.len()],
            last_cp_step: 0,
            last_anchor_step: 0,
            work: 0,
            body_anchored: false,
        };
        a
    }

    #[cfg(test)]
    pub fn run(mut self, main: usize) -> Analysis {
        self.start(main);
        while self.step() {}
        self.out
    }

    // ----- token source -----

    /// Starts reading at the main file `main`, which names of input and package files are found from.
    /// Requires: nothing has been read yet.
    fn start(&mut self, main: usize) {
        self.main = main;
        self.push_file(main);
    }

    fn push_file(&mut self, file: usize) {
        if self.sources.len() > 20 {
            return;
        }
        self.file_reads += 1;
        if self.file_reads > MAX_FILE_READS {
            self.stop();
            return;
        }
        let mut lex = Lexer::new(&self.project.files[file].1);
        lex.cat = self.cat.clone();
        self.visited[file] = true;
        let after = std::mem::take(&mut self.pushback);
        self.sources.push(Source { file, lex, after });
    }

    /// The next token and the file it is read from: from `pushback` first, then from the innermost
    /// source, going back to the one that read it at a source's end. `None` once halted
    /// (`halt_at`) or at the end of every source.
    fn next(&mut self) -> Option<(usize, Token)> {
        if self.halted {
            return None;
        }
        if let Some(t) = self.pushback.pop() {
            return Some(t);
        }
        loop {
            let s = self.sources.last_mut()?;
            if let Some((f, o)) = self.halt_at {
                if s.file == f && s.lex.pos >= o {
                    self.halted = true;
                    return None;
                }
            }
            s.lex.cat = self.cat.clone();
            match s.lex.next() {
                Some(t) => return Some((s.file, t)),
                None => {
                    if self.local_pkg_depth.last() == Some(&self.sources.len()) {
                        self.local_pkg_depth.pop();
                        // Back in a project package (the next of a list, or the one that loaded this): @ stays a letter.
                        let in_pkg = self.local_pkg_depth.last() == Some(&(self.sources.len() - 1));
                        self.cat.set('@', if in_pkg { Cat::Letter } else { Cat::Other });
                    }
                    if let Some(s) = self.sources.pop() {
                        if self.sources.len() < self.dead_src {
                            self.dead = 0;
                            self.dead_src = 0;
                        }
                        if self.sources.len() < self.ended_maybe {
                            self.ended_maybe = 0;
                        }
                        // No argument goes on past the end of its file.
                        self.maybe_args = false;
                        self.pushback = s.after;
                        if let Some(t) = self.pushback.pop() {
                            return Some(t);
                        }
                    }
                }
            }
        }
    }

    /// At `\\endinput` read from `file`: when it surely means the primitive and runs (outside
    /// conditionals, read from the file itself, in no argument that may not run: `runs_once`),
    /// TeX reads that file to the end of the line only. Otherwise the rest of the file may be left
    /// unread (`ended_maybe`).
    fn end_input(&mut self, file: usize) {
        let primitive = self.lookup("endinput", false).is_some_and(|d| !matches!(d.origin, Origin::Source { .. }));
        if !primitive || self.cond_depth > 0 || !self.pushback.is_empty() || !self.runs_once() {
            self.may_end_input();
            return;
        }
        if let Some(s) = self.sources.last_mut().filter(|s| s.file == file) {
            // Without the line's end: no line starts after it, so no checkpoint resumes past it.
            let end = s.lex.src[s.lex.pos..].find('\n').map_or(s.lex.src.len(), |k| s.lex.pos + k);
            s.lex.src = &s.lex.src[..end];
        }
    }

    /// Notes that the file being read may end here (`ended_maybe`).
    fn may_end_input(&mut self) {
        if self.ended_maybe == 0 {
            self.ended_maybe = self.sources.len();
        }
    }

    /// Puts `t` back to be read next.
    fn unread(&mut self, t: (usize, Token)) {
        self.pushback.push(t);
    }

    fn skip_spaces(&mut self) {
        while let Some(t) = self.next() {
            if t.1.cat() != Some(Cat::Space) {
                self.unread(t);
                break;
            }
        }
    }

    fn file(&self) -> usize {
        self.sources.last().map(|s| s.file).unwrap_or(0)
    }

    // ----- scopes -----

    fn lookup(&self, name: &str, env: bool) -> Option<&Def> {
        self.scopes.iter().rev().find_map(|s| if env { s.envs.get(name) } else { s.cmds.get(name) }).or_else(|| self.base.get(name, env))
    }

    /// The definition of `name` in force here: `lookup`'s, unless that one exists only inside
    /// environments (`only_in`) none of which is open, where the name is absent.
    fn lookup_here(&self, name: &str, env: bool) -> Option<&Def> {
        self.lookup(name, env).filter(|d| in_force(d, &self.scopes))
    }

    fn define(&mut self, name: String, env: bool, mut def: Def, global: bool) {
        // A redefinition, or a definition of a command an environment runs: one of
        // `RUNS_ONCE_ENVS` (`\\def\\figure`; the engine's environments are not all in the package
        // data), or one that exists
        // (`\\let\\endthm` after `\\newtheorem{thm}`).
        let base = name.strip_prefix("end").unwrap_or(&name).to_string();
        if self.lookup(&name, env).is_some() || (!env && (RUNS_ONCE.contains(&name.as_str()) || RUNS_ONCE_ENVS.contains(&base.as_str()) || self.lookup(&base, true).is_some())) {
            self.mention(&format!("{name} {base}"));
        }
        // What the engine found inside an environment holds for its own begin and end commands:
        // given others (`\\let\\itemize\\mylist`), its inside is open.
        if !env && self.env_info.get(&base).is_some_and(|i| i.2) {
            Rc::make_mut(&mut self.env_info).insert(base.clone(), (vec![], vec![], false));
        }
        // An environment made in the body, where `mention_after` keeps only the names that exist
        // when it reads them: a word written before may name it.
        let star = name.trim_end_matches('*');
        if env && self.in_body && !self.mentioned.contains(star) {
            Rc::make_mut(&mut self.mentioned).insert(star.to_string());
        }
        if self.cond_depth > 0 {
            def.certainty = Certainty::Possible;
            def.ambiguous = self.lookup(&name, env).is_some();
        }
        if let Origin::Source { file, span } = &def.origin {
            self.out.defs.push(DefRec { name: name.clone(), env, file: *file, span: span.clone(), sig: def.sig.clone() });
        }
        let scope = if global { &mut self.scopes[0] } else { self.scopes.last_mut().unwrap() };
        if env {
            scope.envs.insert(name, def);
        } else {
            scope.cmds.insert(name, def);
        }
    }

    fn user_def(&self, sig: Option<Signature>, file: usize, span: Range<usize>, effectful: bool) -> Def {
        let sig_missing = sig.is_none();
        Def {
            effectful,
            body_defs: std::mem::take(&mut *self.last_body_defs.borrow_mut()),
            cond: self.last_opens.take().into(),
            more: sig_missing,
            ..Def::new(sig, Certainty::Definite, Origin::Source { file, span }, Purity::Unknown)
        }
    }

    fn open_group(&mut self, kind: GroupKind, file: usize, span: Range<usize>) {
        let free = kind == GroupKind::Brace && span.len() == 1 && free_brace(&self.project.files[file].1, span.start);
        self.scopes.push(Scope { free, cond: self.cond_depth > 0, ..Scope::new(kind, (file, span)) });
        if self.scopes.len() > MAX_SCOPES {
            // Scopes are searched from the innermost out: deeper, each token would cost more.
            self.stop();
        }
    }

    /// Closes the innermost group of this kind.
    ///
    /// A `}` closes only a brace group that is the innermost group; any other `}` is ignored, as TeX
    /// ignores it after reporting it. Definitions leave a brace group as *possible* (we cannot always
    /// tell a TeX group from an argument's braces). They leave an environment or `\begingroup` as
    /// *possible* too, unless known to be local.
    /// Inside the braces of an argument, environments and `\begingroup` are not balanced against
    /// the text around: the argument may be run in place with no group (`\keep{\begin{center}}`)
    /// or stored and run elsewhere (hook code). An end there ends a scope opened before the braces,
    /// the closing brace ends what was opened in them, and either scope's later `\end` with no
    /// opening is passed over (`Scope::crossed`).
    fn close_group(&mut self, kind: &GroupKind, file: usize, span: Range<usize>) {
        let arg = self.scopes.iter().rposition(|s| s.is_arg());
        if *kind == GroupKind::Brace {
            if let Some(i) = arg.filter(|&i| i + 1 < self.scopes.len() && !self.scopes[i + 1..].iter().any(|s| s.kind == GroupKind::Brace)) {
                // Run in place, the braces are no group: what was opened in them stays open and its
                // names stay defined. Its end may come after them.
                let inner: Vec<Scope> = self.scopes.drain(i + 1..).collect();
                let kinds: Vec<Crossed> = inner.iter().map(|s| Crossed { kind: s.kind.clone(), once: s.once }).collect();
                self.leave(inner, true);
                self.scopes[i].crossed.extend(kinds);
            }
            if self.scopes.len() > 1 && self.scopes.last().unwrap().kind == GroupKind::Brace {
                let mut s = self.scopes.pop().unwrap();
                let after = std::mem::replace(&mut s.after, After::Nothing);
                let open = s.open.clone();
                self.leave(vec![s], true);
                match after {
                    After::Nothing => {}
                    After::MaybeArgs => self.maybe_args = true,
                    After::Args(mut p) => {
                        // The argument run in place ends here: it is the whole group.
                        if let Some(a) = p.args.last_mut().filter(|a| a.file == open.0 && open.0 == file && a.span.start == open.1.start) {
                            a.span = open.1.start..span.end;
                        }
                        self.read_args(*p)
                    }
                }
            }
            return;
        }
        let floor = arg.map_or(0, |i| i + 1);
        let Some(i) = self.scopes[floor..].iter().rposition(|s| &s.kind == kind).map(|i| i + floor) else {
            if arg.is_some() {
                // Run in place, it ends a scope opened before the braces: that scope's end may already
                // have come, and its own `\end` that follows the braces is passed over.
                if let Some(j) = self.scopes[1..floor].iter().rposition(|s| &s.kind == kind).map(|j| j + 1) {
                    let above = self.scopes.split_off(j + 1);
                    let s = self.scopes.pop().unwrap();
                    self.leave(vec![s], true);
                    self.scopes.extend(above);
                    self.scopes[j - 1].crossed.push(Crossed { kind: kind.clone(), once: true });
                }
                return;
            }
            if let Some((s, k)) = self.scopes.iter_mut().rev().find_map(|s| s.crossed.iter().position(|k| &k.kind == kind).map(|k| (s, k))) {
                s.crossed.remove(k);
            }
            return;
        };
        if i == 0 {
            return;
        }
        // Unclosed groups inside: TeX would report an error; recover by closing them too.
        let closed: Vec<Scope> = self.scopes.drain(i..).collect();
        self.leave(closed, false);
    }

    /// Moves what survives the closed scopes into the scope around them: a name defined there
    /// becomes possible around.
    ///
    /// Where a definition in force around (`lookup`) differs from it, the one made inside is gone
    /// only when it is local and the scope surely a TeX group (an environment, `\\begingroup`, free
    /// braces). Otherwise either may be in force (`\\@ifundefined{x}{\\renewcommand\\emph..}{}`, whose
    /// braces are no group): the command becomes one whose arguments we do not know, pure where
    /// neither may define (`may_define`), else of unknown effects.
    fn leave(&mut self, closed: Vec<Scope>, keep_local: bool) {
        for s in closed {
            self.scopes.last_mut().unwrap().crossed.extend(s.crossed);
            let group = !keep_local || s.free;
            for (env, defs) in [(false, s.cmds), (true, s.envs)] {
                for (n, mut d) in defs {
                    if !keep_local && d.local {
                        continue;
                    }
                    let old = self.lookup(&n, env).filter(|o| in_force(o, &self.scopes)).map(|o| (*o == d, may_define(o) || may_define(&d)));
                    match old {
                        Some((same, _)) if same || (group && d.local) => continue,
                        Some(_) if env => {}
                        Some((_, defines)) => d = Def { more: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, if defines { Purity::Unknown } else { Purity::Pure }) },
                        None => {}
                    }
                    d.certainty = Certainty::Possible;
                    let parent = self.scopes.last_mut().unwrap();
                    if env { parent.envs.insert(n, d) } else { parent.cmds.insert(n, d) };
                }
            }
        }
    }

    /// Stops the run where it reads (no token is read after): any citation key or label may be
    /// defined in what is not read, which a mark `#` of each namespace there says.
    fn stop(&mut self) {
        if let Some((f, pos)) = self.sources.last().map(|s| (s.file, s.lex.pos)).filter(|_| !self.halted) {
            for ns in [Ns::Cite, Ns::Label] {
                self.out.marks.push(Mark { kind: MarkKind::Def(ns), name: "#".into(), file: f, span: pos..pos, sure: false, skipped: false });
            }
        }
        self.halted = true;
    }

    /// Notes, at `at` of `file`, that the analysis does not follow what may define or cite any
    /// citation key here: a built name defined (`names::built`), which leaves the key set open.
    fn unfollowed_keys(&mut self, file: usize, at: usize) {
        self.out.marks.push(Mark { kind: MarkKind::Def(Ns::Cite), name: "#".into(), file, span: at..at, sure: false, skipped: self.dead != 0 });
    }

    /// The project file read for the file name `name`, from the main file's folder; see `Project::find`.
    fn find_file(&self, name: &str) -> Option<usize> {
        self.project.find(self.main, name)
    }

    // ----- packages -----

    /// Loads the package or class `name` (`class:` prefixed) named at `span` of `file`: a contract
    /// takes effect at once (a known deviation: TeX reads a list in order, contracts and project
    /// packages mixed); a package of the project itself is returned, for `read_packages`.
    ///
    /// The engine reads the project's own `NAME.sty` (`NAME.cls` for a class) before any other
    /// copy. Where a contract describes another copy, the contract gives the arguments only, and
    /// its commands have unknown effects.
    fn load(&mut self, name: &str, file: usize, span: Range<usize>) -> Option<usize> {
        if self.out.loaded.iter().any(|l| l == name) {
            return None;
        }
        self.out.loaded.push(name.to_string());
        let local = match name.strip_prefix("class:") {
            Some(c) => self.find_file(&format!("{c}.cls")),
            None => self.find_file(&format!("{name}.sty")),
        };
        let Some(c) = self.db.contracts.get(name) else { return local };
        let own = local.is_some();
        let locals: Vec<usize> = c.loads.iter().filter_map(|l| self.load(l, file, span.clone())).collect();
        self.read_packages(locals);
        // Loading a contract costs about as much per name as a step.
        self.work += c.cmds.len() + c.envs.len();
        for (n, cmd) in &c.cmds {
            let purity = if own { Purity::Unknown } else { cmd.purity.clone() };
            let def = Def { only_in: cmd.only_in.clone(), cond: cmd.cond, more: cmd.more, ..Def::new(cmd.sig.clone(), Certainty::Definite, Origin::Package(name.to_string()), purity) };
            // Packages define globally.
            self.scopes[0].cmds.insert(n.clone(), def);
        }
        for (n, env) in &c.envs {
            let def = Def::new(env.sig.clone(), Certainty::Definite, Origin::Package(name.to_string()), if env.verbatim { Purity::verbatim() } else if !env.effects.is_empty() { Purity::Effects(env.effects.clone()) } else { Purity::Pure });
            self.scopes[0].envs.insert(n.clone(), def);
            Rc::make_mut(&mut self.env_info).insert(n.clone(), (env.binds.clone(), env.inner_envs.clone(), env.closed || env.verbatim));
            // An inner environment the engine was asked about, begun inside this one.
            for (i, binds, inner) in &env.nested {
                Rc::make_mut(&mut self.env_info).insert(i.clone(), (binds.clone(), inner.clone(), true));
            }
        }
        None
    }

    /// Reads the project's own packages `files`, in their order, with @ a letter: the first is read
    /// first, and what was read ahead comes after the last.
    fn read_packages(&mut self, files: Vec<usize>) {
        for f in files.into_iter().rev() {
            self.cat.set('@', Cat::Letter);
            self.push_file(f);
            self.local_pkg_depth.push(self.sources.len());
        }
    }

    // ----- arguments -----

    /// Reads a balanced group whose `{` was just read. Recovers a runaway group at the first empty
    /// line, as TeX does for a non-\long argument, and reports it.
    fn read_group(&mut self, file: usize, open: Range<usize>) -> (Vec<Token>, Range<usize>) {
        let mut toks: Vec<Token> = vec![];
        let mut depth = 1;
        let mut end = open.end;
        while let Some((f, t)) = self.next() {
            if f != file {
                self.unread((f, t));
                break;
            }
            match t.cat() {
                Some(Cat::BeginGroup) => depth += 1,
                Some(Cat::EndGroup) => {
                    depth -= 1;
                    if depth == 0 {
                        // Not reversed where the braces are a body's, which have the call's span.
                        return (toks, open.end..t.span.start.max(open.end));
                    }
                }
                _ => {}
            }
            end = t.span.end;
            toks.push(t);
        }
        // Runaway: cut at the first empty line, give the rest back.
        if let Some(i) = toks.iter().position(|t| t.tok == Tok::Par) {
            let rest: Vec<Token> = toks.drain(i..).collect();
            for t in rest.into_iter().rev() {
                self.unread((file, t));
            }
            end = toks.last().map(|t| t.span.end).unwrap_or(open.end);
        }
        (toks, open.end..end)
    }

    /// Reads one argument of the given kind. Arguments whose text is TeX run now (`Text`, `Math`,
    /// `Unknown`) are not read: they are left to the main loop, which returns here once the group closes.
    /// The argument of `kind` read as `ty` from the input, or one not `present` (with an empty span
    /// where it would start).
    fn read_arg(&mut self, kind: &Kind, ty: &Ty) -> ArgVal {
        self.arg_opened = false;
        let file = self.file();
        let empty = |p: usize| ArgVal { file, tokens: vec![], span: p..p, present: false };
        match kind {
            Kind::Flag(c) => {
                self.skip_spaces();
                match self.next() {
                    Some((f, t)) if t.is_char(*c) => ArgVal { file: f, span: t.span.clone(), tokens: vec![t], present: true },
                    Some(t) => {
                        let p = t.1.span.start;
                        self.unread(t);
                        empty(p)
                    }
                    None => empty(0),
                }
            }
            Kind::Optional { open, close, .. } | Kind::Delimited { open, close } => {
                self.skip_spaces();
                match self.next() {
                    Some((f, t)) if t.is_char(*open) => {
                        let start = t.span.end;
                        let mut toks = vec![];
                        let mut depth = 0;
                        let mut end = start;
                        while let Some((g, u)) = self.next() {
                            // The engine stops at a `\\par` and at a `}` that closes nothing in it.
                            if g != f || u.tok == Tok::Par || (depth == 0 && u.cat() == Some(Cat::EndGroup)) {
                                self.unread((g, u));
                                break;
                            }
                            match u.cat() {
                                Some(Cat::BeginGroup) => depth += 1,
                                Some(Cat::EndGroup) => depth -= 1,
                                _ => {}
                            }
                            if depth == 0 && u.is_char(*close) {
                                end = u.span.start;
                                break;
                            }
                            end = u.span.end;
                            toks.push(u);
                        }
                        self.note_region(f, start..end, ty);
                        ArgVal { file: f, tokens: toks, span: start..end, present: true }
                    }
                    Some(t) => {
                        let p = t.1.span.start;
                        self.unread(t);
                        empty(p)
                    }
                    None => empty(0),
                }
            }
            Kind::Mandatory | Kind::Verbatim | Kind::Until(_) | Kind::Embellish(_) | Kind::Repeat(_) => {
                if matches!(kind, Kind::Embellish(_) | Kind::Repeat(_)) {
                    return empty(0);
                }
                self.skip_spaces();
                let Some((f, t)) = self.next() else { return empty(0) };
                // No argument begins with `}`: the engine stops with an error there. Where it did
                // not, the command in force reads fewer arguments than we know of (a definition we
                // could not follow, `\\csname` code in a hook), and the `}` closes its group.
                if t.cat() == Some(Cat::EndGroup) && *kind == Kind::Mandatory {
                    let p = t.span.start;
                    self.unread((f, t));
                    return empty(p);
                }
                if t.cat() == Some(Cat::BeginGroup) {
                    if (*ty == Ty::Verbatim || *kind == Kind::Verbatim) && self.pushback.is_empty() {
                        if let Some(span) = self.sources.last_mut().filter(|s| s.file == f && s.lex.pos == t.span.end).and_then(|s| s.lex.skip_raw_group()) {
                            self.note_region(f, span.clone(), ty);
                            return ArgVal { file: f, tokens: vec![], span, present: true };
                        }
                    }
                    if matches!(ty, Ty::Text | Ty::Math | Ty::Unknown) && matches!(kind, Kind::Mandatory) {
                        // Run it in place: the main loop reads it, and the caller continues when it closes.
                        self.open_group(GroupKind::Brace, f, t.span.clone());
                        self.arg_opened = true;
                        return ArgVal { file: f, tokens: vec![], span: t.span.clone(), present: true };
                    }
                    let (toks, span) = self.read_group(f, t.span.clone());
                    self.note_region(f, span.clone(), ty);
                    ArgVal { file: f, tokens: toks, span, present: true }
                } else if let Kind::Until(delim) = kind {
                    // Everything up to the delimiter, at brace depth 0, within the paragraph.
                    let delim: String = delim.chars().filter(|c| !c.is_whitespace()).collect();
                    let start = t.span.start;
                    let mut end = t.span.end;
                    let mut toks = vec![];
                    let mut seen = String::new();
                    let mut depth = 0;
                    let mut cur = Some((f, t));
                    while let Some((g, u)) = cur {
                        if u.tok == Tok::Par || g != f {
                            self.unread((g, u));
                            break;
                        }
                        match &u.tok {
                            Tok::Char(c, cat) => {
                                match cat {
                                    Cat::BeginGroup => depth += 1,
                                    Cat::EndGroup => depth -= 1,
                                    _ => {}
                                }
                                if !c.is_whitespace() {
                                    seen.push(*c);
                                }
                            }
                            Tok::Cs(n) => {
                                seen.push('\\');
                                seen.push_str(n);
                            }
                            Tok::Par => {}
                        }
                        end = u.span.end;
                        toks.push(u);
                        if depth == 0 && seen.ends_with(&delim) {
                            break;
                        }
                        if depth < 0 {
                            break;
                        }
                        cur = self.next();
                    }
                    ArgVal { file: f, tokens: toks, span: start..end, present: true }
                } else if *ty == Ty::InputFile && *kind == Kind::Mandatory && t.cat().is_some_and(name_char) {
                    // \input without braces: the engine reads the file name up to a space (read with
                    // it), a \par or the end of the file. tex.web's scan_file_name takes every character
                    // token but braces, spaces and active characters.
                    let start = t.span.start;
                    let mut end = t.span.end;
                    let mut known = true;
                    while let Some((g, u)) = self.next() {
                        match u.cat() {
                            Some(c) if g == f && name_char(c) => end = u.span.end,
                            Some(Cat::Space) if g == f => break,
                            _ => {
                                // A command may expand to more of the name, and the engines differ on
                                // other characters: the name is not known.
                                known = g != f || u.tok == Tok::Par;
                                self.unread((g, u));
                                break;
                            }
                        }
                    }
                    self.note_region(f, start..end, ty);
                    // An argument that is not present names no file.
                    ArgVal { file: f, tokens: vec![], span: start..end, present: known }
                } else {
                    // A single token.
                    let span = t.span.clone();
                    if matches!(ty, Ty::Text | Ty::Math | Ty::Unknown) {
                        // One token as the argument. A command is looked up, not run: what it would
                        // read lies in the body of the command we are reading arguments for.
                        if let Tok::Cs(n) = &t.tok {
                            let status = Self::status(self.lookup(n, false).map(|d| d.certainty));
                            self.push_use(Use { file: f, span: span.clone(), name: n.clone(), env: false, status, in_body: self.in_body, deferred: false });
                        }
                        return ArgVal { file: f, tokens: vec![], span, present: true };
                    }
                    ArgVal { file: f, tokens: vec![t], span, present: true }
                }
            }
        }
    }

    /// Records what an argument of type `ty` at `span` of `file` holds: the keys of a key argument
    /// (marks), or the region of a typed one. A key argument that is never closed (TeX runs away
    /// at the paragraph's end) names no key: what follows its brace is prose being written. Nor does
    /// a bracketed key list before another `[` (spaces and comments between): two optional arguments are the
    /// coordinates of `\\includegraphics[llx,lly][urx,ury]`, not keys.
    fn note_region(&mut self, file: usize, span: Range<usize>, ty: &Ty) {
        let text = &self.project.files[file].1;
        if matches!(ty, Ty::Keys(_)) && text.as_bytes().get(span.end) == Some(&b']') {
            // What the engine skips looking for the next `[`: spaces, and comments with their line ends.
            let mut rest = text[span.end + 1..].trim_start();
            while let Some(r) = rest.strip_prefix('%') {
                rest = r.split_once('\n').map_or("", |x| x.1).trim_start();
            }
            if rest.starts_with('[') {
                return;
            }
        }
        match ty {
            _ if ty.key().is_some() => {
                let KeyArg { ns, def, prefix } = ty.key().unwrap();
                let text = &self.project.files[file].1;
                if !text.as_bytes().get(span.end).is_some_and(|c| matches!(c, b'}' | b']' | b')' | b'>')) {
                    return;
                }
                if def {
                    let (a, z) = trimmed(text, span);
                    self.mark(MarkKind::Def(ns), format!("{prefix}{}", &text[a..z]), file, a..z);
                    return;
                }
                // One mark per key, each with its own span.
                for (key, r) in crate::cite::split_list(text, span) {
                    self.mark(MarkKind::Ref(ns), format!("{prefix}{key}"), file, r);
                }
            }
            Ty::Keys(_) | Ty::TikzPath | Ty::Bib | Ty::File | Ty::InputFile | Ty::Color => {
                self.out.regions.push(Region { file, span, lang: ty.clone(), sure: self.sure() });
            }
            _ => {}
        }
    }

    /// Whether what is read here runs exactly once whenever the document does, conditionals aside:
    /// in no brace group but the arguments of `RUNS_ONCE` (an argument of `\\ifthenelse`,
    /// `\\iftoggle`, a document macro or a command whose signature is not known may run 0 or 2
    /// times), and in no environment that is not `Scope::once` (`\\excludecomment`, `\\NewEnviron`
    /// and `lrbox` may drop or store a body), nor the rest of one an argument's braces drained.
    /// An engine's command or environment that may have been redefined (`mentioned`) may no longer
    /// mean what `RUNS_ONCE` and `RUNS_ONCE_ENVS` say.
    fn runs_once(&self) -> bool {
        self.scopes.iter().all(|s| {
            s.crossed.iter().all(|c| c.once)
                && match (&s.kind, &s.after) {
                    (GroupKind::Brace, After::Args(p)) => RUNS_ONCE.contains(&p.name.as_str()) && !matches!(p.def.origin, Origin::Source { .. }) && !self.mentioned.contains(&p.name),
                    (GroupKind::Brace, _) => false,
                    _ => s.once,
                }
        })
    }

    /// Whether what is read here runs, as written, exactly once whenever the document does: outside
    /// TeX conditionals, where `runs_once`, and not where the analysis does not know how the text
    /// reads (after an active character in the same paragraph, after a `\\catcode` change) or
    /// whether it is read (`ended_maybe`).
    fn sure(&self) -> bool {
        self.cond_depth == 0 && !self.quiet_par && !self.cat_unknown && self.ended_maybe == 0 && self.runs_once()
    }

    /// Adds the words of `text` (runs of ASCII letters) to `mentioned`. In the preamble, every word:
    /// what is read there may name an environment defined only later in it. In the body, only those
    /// that name a command of `RUNS_ONCE`, an environment of `RUNS_ONCE_ENVS`, or an existing
    /// environment that runs its body as written (with or without its `*`), the only ones
    /// `runs_once` and `begin` ask about, so that a keystroke there changes `mentioned`, which
    /// checkpoints compare, only with such names; a name left out because it does not exist yet is
    /// an environment made later in the body, which `define` takes as mentioned.
    fn mention(&mut self, text: &str) {
        let pure = |a: &Self, n: &str| a.lookup(n, true).is_some_and(|d| d.purity == Purity::Pure);
        for w in text.split(|c: char| !c.is_ascii_alphabetic()).filter(|w| !w.is_empty()) {
            if !self.mentioned.contains(w) && (!self.in_body || RUNS_ONCE.contains(&w) || RUNS_ONCE_ENVS.contains(&w) || pure(self, w) || pure(self, &format!("{w}*"))) {
                Rc::make_mut(&mut self.mentioned).insert(w.to_string());
            }
        }
    }

    /// Adds to `mentioned` the words (runs of ASCII letters) that follow byte `at` of `file` as
    /// arguments may: the groups (`{..}`, `[..]`), stars, control sequences and parameters (`#1`)
    /// written right after it across spaces and comments, each group read to its close as TeX
    /// reads an argument (`group_end`), or to the file's end.
    ///
    /// The words go through `mention`, so what a scan added never needs taking back: a later call
    /// that starts in the bytes the last scan of that file read (`scanned`) reads nothing more, and
    /// a run of nested or unclosed groups costs time linear in its length.
    fn mention_after(&mut self, file: usize, at: usize) {
        if self.scanned[file].contains(&at) {
            return;
        }
        let text = &self.project.files[file].1;
        let b = text.as_bytes();
        let start = at.min(b.len());
        let mut i = start;
        loop {
            while i < b.len() && (b[i].is_ascii_whitespace() || b[i] == b'%') {
                i += if b[i] == b'%' { b[i..].iter().position(|&c| c == b'\n').unwrap_or(b.len() - i) } else { 1 };
            }
            match b.get(i) {
                Some(&open @ (b'{' | b'[')) => i = group_end(b, i, open),
                Some(b'*') => i += 1,
                Some(b'\\' | b'#') => {
                    i += 1;
                    let letters = b[i..].iter().take_while(|c| c.is_ascii_alphabetic() || **c == b'@').count();
                    i = (i + letters.max(1)).min(b.len());
                }
                _ => break,
            }
        }
        self.scanned[file] = start..i;
        self.reach[file] = self.reach[file].max(i);
        let words = String::from_utf8_lossy(&b[start..i]).into_owned();
        self.mention(&words);
    }

    /// Records in `Analysis::typed` the arguments in `args` of a command defined by `def` that
    /// are read as the engine or a contract types them and hold one item of nothing but characters
    /// (`\\setcounter{x}{1}`, `\\textbf{a}`; not a list such as `[label=a]`): a word there is no key,
    /// and no wrapper of the document reads it (rename's
    /// guard, `names::stray`). Arguments of code, a control sequence's name, or a key list are not
    /// recorded, nor those already a region (`note_region`).
    /// Requires: `def` is not the document's own and its call reads what follows as written.
    fn note_typed(&mut self, def: &Def, args: &[ArgVal]) {
        let tys = def.sig.iter().flat_map(|s| s.args.iter().map(|a| &a.ty));
        for (a, ty) in args.iter().zip(tys) {
            if !a.present || !matches!(ty, Ty::Text | Ty::Math | Ty::Unknown | Ty::Number | Ty::Dimen | Ty::EnvName | Ty::Package) {
                continue;
            }
            let text = &self.project.files[a.file].1[a.span.clone()];
            let inner = text.strip_prefix('{').and_then(|t| t.strip_suffix('}')).unwrap_or(text);
            if !inner.trim().is_empty() && !inner.contains(['\\', '{', '}', '%', '#', '=', ',']) {
                self.out.typed.push((a.file, a.span.clone()));
            }
        }
    }

    /// Records a mark here, sure outside TeX conditionals. A definition is sure only where it is run
    /// exactly once whenever the document is (`runs_once`), and a citation (reported missing from
    /// the source alone) only where what is read is `sure` (`read_args` makes it unsure unless a
    /// package's citation command that prints it reads it).
    fn mark(&mut self, kind: MarkKind, name: String, file: usize, span: Range<usize>) {
        let sure = match kind {
            MarkKind::Ref(Ns::Cite) => self.sure(),
            MarkKind::Def(_) => self.cond_depth == 0 && self.runs_once(),
            _ => self.cond_depth == 0,
        };
        self.out.marks.push(Mark { kind, name, file, span, sure, skipped: self.dead != 0 });
    }

    /// Records the uses in a definition body (run later) and says whether running it may define
    /// something we cannot name (`effects_of`): `false` only when every command in it is known to
    /// define nothing, or defines names written out in it (those are kept for the definition being
    /// made, with whether it computes a name and whether it leaves a conditional open).
    fn scan_body(&mut self, file: usize, toks: &[Token]) -> bool {
        let e = self.effects_of(toks, 0, &mut HashMap::new());
        // TeX conditionals opened minus `\\fi`s: what follows a call of a body that leaves one open may be skipped.
        let mut opens = 0i32;
        for t in toks {
            if let Tok::Cs(n) = &t.tok {
                opens += match self.lookup(n, false) {
                    // `\repeat` is `\let` to `\fi` (plain and LaTeX), unless the document redefines it.
                    _ if n == "fi" => -1,
                    Some(d) if n == "repeat" && !matches!(d.origin, Origin::Source { .. }) => -1,
                    None if n == "repeat" => -1,
                    Some(d) => (d.cond == 1).into(),
                    None => n.starts_with("if").into(),
                };
                let status = Self::status(self.lookup(n, false).map(|d| d.certainty));
                self.out.uses.push(Use { file, span: t.span.clone(), name: n.clone(), env: false, status, in_body: self.in_body, deferred: true });
            }
        }
        if e.opaque || !e.names.is_empty() {
            // What the body writes is what running it may redefine (see `mentioned`).
            let mut text = String::new();
            for t in toks {
                match &t.tok {
                    Tok::Cs(n) => text.extend([" ", n, " "]),
                    Tok::Char(c, _) => text.push(*c),
                    Tok::Par => {}
                }
            }
            // Every word, not only the names defined now: the body may run after a declarator
            // made one (`\\newtheorem{thm}` after `\\newcommand\\hide{\\RenewEnviron{thm}{}}`).
            for w in text.split(|c: char| !c.is_ascii_alphabetic()).filter(|w| !w.is_empty()) {
                if !self.mentioned.contains(w) {
                    Rc::make_mut(&mut self.mentioned).insert(w.to_string());
                }
            }
        }
        *self.last_body_defs.borrow_mut() = e.names;
        self.last_opens.set(opens > 0);
        e.opaque
    }

    /// What running `toks` defines, with the meanings in force now: the names it writes out,
    /// whether it may define something else (`opaque`), and whether that is a name it computes.
    /// A document macro it calls is worked out in turn, from the body that macro runs now
    /// (`call_body`), to depth 8 (opaque past it); `memo` holds those already worked out at each
    /// depth (the caller gives an empty one).
    /// Promises: `opaque` is false only when every command run is known to define nothing but the
    /// names in `names`.
    fn effects_of(&self, toks: &[Token], depth: u32, memo: &mut HashMap<(String, u32), BodyEffects>) -> BodyEffects {
        // Definers whose first argument is the control sequence they define.
        const CS_DEFINERS: &[&str] = &[
            "def", "edef", "gdef", "xdef", "let", "newcommand", "renewcommand", "providecommand", "DeclareRobustCommand", "NewDocumentCommand",
            "RenewDocumentCommand", "ProvideDocumentCommand", "DeclareDocumentCommand", "DeclareMathOperator", "newlength", "chardef",
            "mathchardef", "countdef", "dimendef", "skipdef", "toksdef",
        ];
        // Run natively by the main loop, and define nothing.
        const HARMLESS: &[&str] = &["begingroup", "endgroup", "bgroup", "egroup", "relax", "expandafter", "noexpand", "protect", "long", "outer", "protected", "string", "meaning", "detokenize", "end", "par", "\\", "global"];
        let mut e = BodyEffects::default();
        for (i, t) in toks.iter().enumerate() {
            // An active character the document defined may define anything, from its arguments too.
            if self.odd_defs && matches!(t.tok, Tok::Char(_, Cat::Active)) {
                e.opaque = true;
            }
            let Tok::Cs(n) = &t.tok else { continue };
            if CS_DEFINERS.contains(&n.as_str()) {
                // \def\name, \newcommand{\name}, \newcommand*\name: a name written out; #1 or \csname: computed,
                // as is a name that an `\expandafter` before the definer or a token in the name's place expands.
                let target = toks[i + 1..].iter().find(|u| !(u.cat() == Some(Cat::Space) || u.cat() == Some(Cat::BeginGroup) || u.is_char('*')));
                let after_expandafter = toks[..i].iter().rev().find(|u| u.cat() != Some(Cat::Space)).is_some_and(|u| u.is_cs("expandafter"));
                match target.map(|u| &u.tok) {
                    Some(Tok::Cs(name)) if !after_expandafter && !matches!(name.as_str(), "csname" | "expandafter" | "noexpand" | "unexpanded" | "string" | "the") => e.names.push(name.clone()),
                    _ => e.opaque = true,
                }
            } else if DEFINERS.contains(&n.as_str()) && n != "global" {
                e.opaque = true;
            } else if n == "begin" {
                // \begin{name}: what the environment binds inside is then bound where the macro is used.
                let name: String = toks[i + 1..].iter().skip_while(|u| u.cat() == Some(Cat::Space) || u.cat() == Some(Cat::BeginGroup)).map_while(|u| match &u.tok {
                    Tok::Char(c, cat) if *cat != Cat::EndGroup => Some(*c),
                    _ => None,
                }).collect();
                e.opaque |= self.env_defines(&name);
            } else if !HARMLESS.contains(&n.as_str()) {
                match self.lookup(n, false) {
                    // Not defined yet: we cannot say what it will do.
                    None => e.opaque = true,
                    Some(d) => match &d.purity {
                        Purity::Pure => {}
                        Purity::Effects(es) => {
                            for ef in es {
                                match ef.verb {
                                    Verb::Cmd | Verb::Def | Verb::Name if !ef.target.contains('#') => e.names.push(ef.target.clone()),
                                    _ => e.opaque = true,
                                }
                            }
                        }
                        // A document macro does what the body it runs now does.
                        Purity::Unknown if matches!(d.origin, Origin::Source { .. }) => match self.call_body(d) {
                            Some(b) if depth < 8 => {
                                let key = (n.clone(), depth);
                                let inner = match memo.get(&key) {
                                    Some(x) => x.clone(),
                                    None => {
                                        let x = self.call_effects(&b, depth + 1, memo);
                                        memo.insert(key, x.clone());
                                        x
                                    }
                                };
                                // A callee that may define what we cannot name makes this body opaque;
                                // what it computes is a name of its own call, not of this body's.
                                if inner.opaque {
                                    e.opaque = true;
                                } else {
                                    e.names.extend(inner.names);
                                }
                            }
                            None if d.body.is_none() && !d.ambiguous && !d.effectful => e.names.extend(d.body_defs.iter().cloned()),
                            _ => e.opaque = true,
                        },
                        Purity::Unknown => e.opaque = true,
                    },
                }
                // An environment's own command (\tikzpicture) starts it.
                e.opaque |= self.lookup(n, true).is_some() && self.env_defines(n);
            }
        }
        // An `\\expandafter` before a parameter or the body's end expands a token the call is given or
        // that follows it: a definer there defines a name we do not see.
        let solid: Vec<&Token> = toks.iter().filter(|u| u.cat() != Some(Cat::Space)).collect();
        if solid.iter().enumerate().any(|(i, u)| u.is_cs("expandafter") && solid.get(i + 1).is_none_or(|v| v.cat() == Some(Cat::Param))) {
            e.opaque = true;
        }
        e
    }

    /// What a call of a macro running `b` defines: its body's effects and its default's
    /// (`effects_of`, at `depth`).
    fn call_effects(&self, b: &MacroBody, depth: u32, memo: &mut HashMap<(String, u32), BodyEffects>) -> BodyEffects {
        let mut e = self.effects_of(&b.toks, depth, memo);
        if let Some(d) = &b.default {
            e.add(self.effects_of(d, depth, memo));
        }
        e
    }

    /// The body a call of document macro `name`, defined by `def`, runs: `None` when we cannot know
    /// it (a definition made in a conditional over another one).
    fn call_body(&self, def: &Def) -> Option<Rc<MacroBody>> {
        if def.ambiguous { None } else { def.body.clone() }
    }

    /// May names exist inside environment `name` that do not exist around it?
    fn env_defines(&self, name: &str) -> bool {
        match self.env_info.get(name) {
            Some((binds, inner, closed)) => !closed || !binds.is_empty() || !inner.is_empty(),
            None => match self.lookup(name, true) {
                Some(d) if matches!(d.origin, Origin::Source { .. }) => d.effectful,
                _ => true,
            },
        }
    }

    /// Binds what environment `name` binds inside, as far as we know, in the current scope.
    fn env_names(&mut self, name: &str) {
        if let Some((binds, inner, _)) = self.env_info.get(name).cloned() {
            for b in binds {
                // A contract that already types this command inside the environment wins.
                if self.lookup(&b, false).map(|d| !d.only_in.is_empty()).unwrap_or(false) {
                    continue;
                }
                let d = match self.env_only.get(&b).filter(|d| d.only_in.iter().any(|e| e == name)) {
                    Some(d) => Def { only_in: vec![], local: true, ..d.clone() },
                    None => Def { local: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, Purity::Pure) },
                };
                self.scopes.last_mut().unwrap().cmds.entry(b).or_insert(d);
            }
            for e in inner {
                let d = Def { local: true, ..Def::new(None, Certainty::Definite, Origin::Primitive, Purity::Pure) };
                self.scopes.last_mut().unwrap().envs.entry(e.clone()).or_insert(d);
                // What an inner environment binds is known only when the engine was asked about it
                // (pgfplots' axis in a tikzpicture binds \\addplot): otherwise its inside is open.
                Rc::make_mut(&mut self.env_info).entry(e).or_insert((vec![], vec![], false));
            }
        }
    }

    /// The names of environment `name` exist from here to the end of the group (`par`: or paragraph).
    fn enter_env(&mut self, name: &str, par: bool) {
        if !self.env_defines(name) {
            return;
        }
        self.scopes.last_mut().unwrap().as_env = Some((name.to_string(), par));
        self.env_names(name);
    }

    /// The end of a table cell: what was defined in the cell is gone, unless it was global.
    fn end_cell(&mut self) {
        let Some(i) = self.scopes.iter().rposition(|s| s.kind != GroupKind::Brace) else { return };
        if !matches!(&self.scopes[i].kind, GroupKind::Env(n) if n != "document") {
            return;
        }
        for s in &mut self.scopes[i..] {
            for d in s.cmds.values_mut().chain(s.envs.values_mut()) {
                d.certainty = Certainty::Possible;
            }
        }
    }

    /// Types the mandatory parameters of a macro by what its body does with them: *text* when every
    /// `#n` stands where the body runs it (bare, or in an argument that a command runs), else unknown.
    /// A body with a conditional or a definition (or an active character, where the document
    /// defined one: `odd_defs`) types nothing.
    fn type_params(&self, sig: &mut Signature, body: &[Token]) {
        let risky = body.iter().any(|t| match &t.tok {
            Tok::Cs(n) => DEFINERS.contains(&n.as_str()) || self.may_be_conditional(n),
            Tok::Char(_, Cat::Active) => self.odd_defs,
            _ => false,
        });
        let mut seen = vec![false; sig.args.len()];
        let mut run = vec![!risky; sig.args.len()];
        for p in 0..body.len().saturating_sub(1) {
            if body[p].cat() != Some(Cat::Param) {
                continue;
            }
            let Tok::Char(c, _) = &body[p + 1].tok else { continue };
            let Some(k) = c.to_digit(10).map(|d| d as usize).filter(|d| (1..=sig.args.len()).contains(d)) else { continue };
            seen[k - 1] = true;
            run[k - 1] &= self.param_runs(body, p);
        }
        for (i, a) in sig.args.iter_mut().enumerate() {
            if a.kind == Kind::Mandatory && a.ty == Ty::Unknown && seen[i] && run[i] {
                a.ty = Ty::Text;
            }
        }
    }

    /// Whether `\\name` may be a TeX conditional or its end: named like one, or meaning one now.
    fn may_be_conditional(&self, n: &str) -> bool {
        n.starts_with("if") || n.starts_with("@if") || self.lookup(n, false).is_some_and(|d| d.cond != 0)
    }

    /// Whether running `\\name`, defined by `d`, may change a number LaTeX prints: a command that
    /// numbers or steps a counter (`HEADINGS`), a document macro whose body runs one, and every
    /// other command except the closed family known to print without counting (`QUIET`).
    /// Unknown commands step. Promise: a body whose `steps` calls and their arguments are the same
    /// prints the same numbers, given the same preamble.
    fn steps(&self, name: &str, d: Option<&Def>) -> bool {
        if HEADINGS.contains(&name) {
            return true;
        }
        match d {
            None => true,
            Some(d) if matches!(d.origin, Origin::Source { .. }) => d.numbers,
            Some(d) if d.certainty != Certainty::Definite => true,
            Some(_) => QUIET.binary_search(&name).is_err(),
        }
    }

    /// Types the parameters a macro body passes whole to a key argument (`\\ref{fig:#1}` makes `#1`
    /// a `label-ref` with the prefix `fig:`) and marks the keys the body writes out (`\\ref{sec:x}`,
    /// not sure). Returns whether a call may change what the structure fingerprint stands for: the
    /// body runs a command that changes numbering (`HEADINGS`, or a macro that does), or defines
    /// names it neither takes whole from its parameters nor writes out (`\\label{x#1y}`), so that
    /// every call is a `Heading` with its arguments.
    fn label_params(&mut self, mut sig: Option<&mut Signature>, body: &[Token], file: usize) -> bool {
        let mut numbers = false;
        let mut opaque = false;
        // Whether the command at `i` runs whenever the body does: in no brace group, after no conditional.
        let (mut depth, mut cond) = (0i32, false);
        let mut i = 0;
        while i < body.len() {
            let Tok::Cs(n) = &body[i].tok else {
                match body[i].cat() {
                    Some(Cat::BeginGroup) => depth += 1,
                    Some(Cat::EndGroup) => depth -= 1,
                    _ => {}
                }
                i += 1;
                continue;
            };
            // The name a definition makes or copies (`\\let\\x\\bibitem`, `\\def\\bibitem{…}`, `\\renewcommand*\\cite`) is not run.
            let before: Vec<&Tok> = body[..i].iter().rev().filter(|t| !matches!(t.cat(), Some(Cat::Space | Cat::BeginGroup)) && t.tok != Tok::Char('*', Cat::Other)).take(2).map(|t| &t.tok).collect();
            i += 1;
            match before.as_slice() {
                [Tok::Cs(d), ..] if DEFINERS.contains(&d.as_str()) => continue,
                [Tok::Cs(_), Tok::Cs(d)] if d == "let" || d == "futurelet" => continue,
                _ => {}
            }
            cond |= self.may_be_conditional(n);
            let runs = depth == 0 && !cond;
            numbers |= self.steps(n, self.lookup(n, false));
            let Some(d) = self.lookup(n, false) else { continue };
            let Some(s) = d.sig.clone() else { continue };
            if !s.args.iter().any(|a| a.ty.key().is_some() || a.ty == Ty::Bib) {
                continue;
            }
            for a in &s.args {
                while body.get(i).is_some_and(|t| t.cat() == Some(Cat::Space)) {
                    i += 1;
                }
                // The body ends before the arguments do (`\\newcommand{\\rr}{\\crefrange}`): they come from the call.
                if i >= body.len() {
                    break;
                }
                let group: &[Token] = match &a.kind {
                    Kind::Flag(c) => {
                        if body.get(i).is_some_and(|t| t.is_char(*c)) {
                            i += 1;
                        }
                        continue;
                    }
                    Kind::Optional { open, close, .. } if body.get(i).is_some_and(|t| t.is_char(*open)) => {
                        let start = i + 1;
                        let mut depth = 0;
                        while i + 1 < body.len() && !(depth == 0 && body[i + 1].is_char(*close)) {
                            i += 1;
                            match body[i].cat() {
                                Some(Cat::BeginGroup) => depth += 1,
                                Some(Cat::EndGroup) => depth -= 1,
                                _ => {}
                            }
                        }
                        i += 2;
                        &body[start.min(body.len())..(i - 1).min(body.len())]
                    }
                    Kind::Optional { .. } => continue,
                    Kind::Mandatory if body.get(i).is_some_and(|t| t.cat() == Some(Cat::BeginGroup)) => {
                        let start = i + 1;
                        let mut depth = 1;
                        i += 1;
                        while i < body.len() {
                            match body[i].cat() {
                                Some(Cat::BeginGroup) => depth += 1,
                                Some(Cat::EndGroup) => depth -= 1,
                                _ => {}
                            }
                            if depth == 0 {
                                break;
                            }
                            i += 1;
                        }
                        i += 1;
                        &body[start.min(body.len())..(i - 1).min(body.len())]
                    }
                    Kind::Mandatory => {
                        i += 1;
                        &body[i - 1..i.min(body.len())]
                    }
                    _ => break,
                };
                if a.ty == Ty::Bib && !group.is_empty() {
                    // Databases a macro names (`\\addbibresource{x.bib}` in a body): read by `cite.rs`,
                    // which takes a name it cannot read (`#1`, `\\x`) as one it cannot follow.
                    self.out.regions.push(Region { file, span: group[0].span.start..group[group.len() - 1].span.end, lang: Ty::Bib, sure: self.sure() });
                }
                let Some(key) = a.ty.key() else { continue };
                // Literal characters, then `#k`, and nothing else.
                let k = group.len();
                let param = (k >= 2 && group[k - 2].cat() == Some(Cat::Param)).then(|| match &group[k - 1].tok {
                    Tok::Char(c, _) => c.to_digit(10),
                    _ => None,
                }).flatten();
                let literal: Option<String> = group[..k.saturating_sub(2)].iter().map(|t| match &t.tok {
                    Tok::Char(c, Cat::Letter | Cat::Other) => Some(*c),
                    _ => None,
                }).collect();
                // A citation key is reported missing from the source alone: its parameter is typed only
                // where the body surely cites it (not `\\ifcites\\cite{#1}\\fi`, not in `\\drop{…}`).
                let sure = runs || key.def || key.ns != Ns::Cite;
                let typed = match (param.filter(|_| sure), literal, sig.as_deref_mut()) {
                    (Some(p), Some(lit), Some(sig)) => match (sig.args.get_mut((p as usize).wrapping_sub(1)).filter(|a| a.kind == Kind::Mandatory && matches!(a.ty, Ty::Unknown | Ty::Text)), Ty::key_with(key, format!("{}{lit}", key.prefix))) {
                        (Some(arg), Some(ty)) => {
                            arg.ty = ty;
                            true
                        }
                        _ => false,
                    },
                    _ => false,
                };
                // A group of characters only (`\\ref{sec:intro}`): the names written in the body, each
                // a mark that is not sure (the macro may run any number of times), so that references
                // and rename see them; anything else that defines leaves the namespace open.
                if !typed && !self.body_keys(key, group, file) {
                    opaque |= key.def;
                    // A citation key defined from what we cannot read (`\\bibitem{x#1}`): a built
                    // name, so that no key it may be is reported missing (`names::built_prefixes`).
                    if key.def && key.ns == Ns::Cite && !group.is_empty() {
                        let lit: String = group.iter().map_while(|t| match &t.tok {
                            Tok::Char(c, Cat::Letter | Cat::Other) => Some(*c),
                            _ => None,
                        }).collect();
                        let span = group[0].span.start..group[group.len() - 1].span.end;
                        self.out.marks.push(Mark { kind: MarkKind::Def(key.ns), name: format!("{lit}#"), file, span, sure: false, skipped: self.dead != 0 });
                    }
                    // A reference built from a parameter we could not type (`\\ref{thm:#1:a}`, a
                    // robust command): a reference whose name is built, so that
                    // no rename of a name it may be takes place (`names::built_prefixes`).
                    if !key.def && group.iter().any(|t| t.cat() == Some(Cat::Param)) {
                        let lit: String = group.iter().map_while(|t| match &t.tok {
                            Tok::Char(c, Cat::Letter | Cat::Other) => Some(*c),
                            _ => None,
                        }).collect();
                        let span = group[0].span.start..group[group.len() - 1].span.end;
                        self.out.marks.push(Mark { kind: MarkKind::Ref(key.ns), name: format!("{}{lit}#", key.prefix), file, span, sure: false, skipped: self.dead != 0 });
                    }
                }
            }
        }
        numbers || opaque
    }

    /// Marks the keys a body writes out in the argument `group` (`a, b` of `\\cref{a, b}`,
    /// one for a definition), when the group is characters only and each key reads the same in the
    /// source text; says whether it did.
    fn body_keys(&mut self, key: KeyArg<'_>, group: &[Token], file: usize) -> bool {
        let chars: Option<Vec<(char, Range<usize>)>> = group.iter().map(|t| match &t.tok {
            Tok::Char(c, Cat::Letter | Cat::Other | Cat::Space) => Some((*c, t.span.clone())),
            _ => None,
        }).collect();
        let Some(chars) = chars.filter(|c| !c.is_empty()) else { return false };
        let text = &self.project.files[file].1;
        let mut keys = vec![];
        for part in chars.split(|c| c.0 == ',' && !key.def) {
            let part: Vec<_> = part.iter().skip_while(|c| c.0 == ' ').collect();
            let Some(end) = part.iter().rposition(|c| c.0 != ' ') else { continue };
            let word: String = part[..=end].iter().map(|c| c.0).collect();
            let span = part[0].1.start..part[end].1.end;
            if text.get(span.clone()) != Some(word.as_str()) {
                return false;
            }
            keys.push((format!("{}{word}", key.prefix), span));
        }
        let kind = if key.def { MarkKind::Def(key.ns) } else { MarkKind::Ref(key.ns) };
        for (name, span) in keys {
            self.out.marks.push(Mark { kind, name, file, span, sure: false, skipped: self.dead != 0 });
        }
        true
    }

    /// Is the token at `p` of a macro body run when the macro is?
    fn param_runs(&self, toks: &[Token], p: usize) -> bool {
        let before = |q: usize| toks[..q].iter().rposition(|t| t.cat() != Some(Cat::Space));
        // The k-th braced argument of command `n` is run.
        let arg_runs = |n: &str, k: usize| -> bool {
            if matches!(n, "string" | "meaning" | "noexpand" | "detokenize" | "unexpanded" | "csname" | "begin" | "end" | "expandafter" | "show") {
                return false;
            }
            let Some(d) = self.lookup(n, false) else { return false };
            let Some(s) = &d.sig else { return false };
            match s.args.iter().filter(|a| a.kind == Kind::Mandatory).nth(k) {
                Some(a) => matches!(a.ty, Ty::Text | Ty::Math),
                None => !d.more && s.args.iter().all(|a| a.kind == Kind::Mandatory),
            }
        };
        if let Some(q) = before(p) {
            if let Tok::Cs(n) = &toks[q].tok {
                return arg_runs(n, 0);
            }
        }
        let mut i = p;
        loop {
            // The brace that encloses position i.
            let mut depth = 0;
            let mut brackets = 0i32;
            let mut open = None;
            for q in (0..i).rev() {
                match toks[q].cat() {
                    Some(Cat::EndGroup) => depth += 1,
                    Some(Cat::BeginGroup) => {
                        if depth == 0 {
                            open = Some(q);
                            break;
                        }
                        depth -= 1;
                    }
                    _ if depth == 0 && toks[q].is_char('[') => brackets += 1,
                    _ if depth == 0 && toks[q].is_char(']') => brackets -= 1,
                    _ => {}
                }
            }
            if brackets > 0 {
                return false;
            }
            let Some(o) = open else { return true };
            // The command this brace is an argument of, over the groups between them.
            let mut k = 0;
            let mut q = o;
            while let Some(r) = before(q) {
                match &toks[r].tok {
                    Tok::Char(_, Cat::EndGroup) => {
                        let mut d = 0;
                        let Some(m) = (0..r).rev().find(|&m| match toks[m].cat() {
                            Some(Cat::EndGroup) => {
                                d += 1;
                                false
                            }
                            Some(Cat::BeginGroup) => {
                                if d == 0 {
                                    true
                                } else {
                                    d -= 1;
                                    false
                                }
                            }
                            _ => false,
                        }) else { return false };
                        k += 1;
                        q = m;
                    }
                    Tok::Char(']', _) => {
                        let Some(m) = (0..r).rev().find(|&m| toks[m].is_char('[')) else { return false };
                        q = m;
                    }
                    Tok::Char('*', _) => q = r,
                    Tok::Cs(n) => {
                        if !arg_runs(n, k) {
                            return false;
                        }
                        break;
                    }
                    _ => break,
                }
            }
            i = o;
        }
    }

    // ----- the main loop -----

    /// Processes one token; `false` at the end of the input.
    fn step(&mut self) -> bool {
        self.steps += 1;
        STEPS_TAKEN.with(|n| n.set(n.get() + 1));
        self.work += 1;
        if self.steps > MAX_STEPS {
            // A cap on one run's work (a tree of inputs reads files 2^depth times).
            self.stop();
            return false;
        }
        let Some((file, t)) = self.next() else { return false };
        // Only the command right after a borrowed one may be expanded first (`next_expanded`).
        if !matches!(t.tok, Tok::Cs(_) | Tok::Char(_, Cat::Space)) {
            self.next_expanded = false;
        }
        match &t.tok {
            Tok::Char(_, Cat::BeginGroup) => {
                self.open_group(GroupKind::Brace, file, t.span.clone());
                if self.maybe_args {
                    // Possibly an argument of the command before it: run it for its definitions, but
                    // it may be stored, not run.
                    self.scopes.last_mut().unwrap().after = After::MaybeArgs;
                    self.maybe_args = false;
                }
            }
            Tok::Char(_, Cat::EndGroup) => self.close_group(&GroupKind::Brace, file, t.span.clone()),
            Tok::Char(c, Cat::Active) if *c != '~' => {
                self.quiet_par = true;
                self.maybe_args = false;
            }
            Tok::Char(_, Cat::AlignTab) => {
                self.end_cell();
                self.maybe_args = false;
            }
            Tok::Par => {
                self.quiet_par = false;
                self.maybe_args = false;
                if let Some(s) = self.scopes.last_mut() {
                    if matches!(s.as_env, Some((_, true))) {
                        s.as_env = None;
                    }
                }
            }
            Tok::Cs(name) => {
                let name = name.clone();
                self.next_borrowed |= self.maybe_args;
                self.maybe_args = false;
                self.command(file, t, &name);
            }
            Tok::Char(_, Cat::Space) => {}
            Tok::Char('[', _) | Tok::Char(']', _) | Tok::Char('*', _) => {}
            _ => self.maybe_args = false,
        }
        true
    }

    fn command(&mut self, file: usize, t: Token, name: &str) {
        let span = t.span.clone();
        // \global and \long reach the assignment through prefixes and \expandafter.
        let prefix = matches!(name, "global" | "long" | "outer" | "protected" | "expandafter" | "csname" | "relax");
        let global = self.global_next && !prefix;
        let long = self.long_next && !prefix;
        if !prefix {
            self.global_next = false;
            self.long_next = false;
        }
        self.long_next |= name == "long";
        let borrowed = std::mem::replace(&mut self.next_borrowed, name == "expandafter");
        let after_ea = std::mem::replace(&mut self.after_expandafter, name == "expandafter");
        let expanded = std::mem::replace(&mut self.next_expanded, borrowed && name != "expandafter");
        // Hook code may run anything it names.
        if HOOK_CMDS.contains(&name) {
            self.mention_after(file, span.end);
        }
        // Primitives and kernel commands with behaviour we model natively.
        match name {
            "begingroup" => return self.open_group(GroupKind::Semi, file, span),
            "endgroup" => return self.close_group(&GroupKind::Semi, file, span),
            "bgroup" => return self.open_group(GroupKind::Brace, file, span),
            "egroup" => return self.close_group(&GroupKind::Brace, file, span),
            // The token after these is written or looked at, not run.
            "string" | "meaning" | "noexpand" | "show" | "fontname" => {
                let _ = self.next();
                return;
            }
            "detokenize" => {
                self.skip_spaces();
                match self.next() {
                    Some((f, u)) if u.cat() == Some(Cat::BeginGroup) => {
                        let _ = self.read_group(f, u.span.clone());
                    }
                    Some(u) => self.unread(u),
                    None => {}
                }
                return;
            }
            "\\" | "cr" | "tabularnewline" | "crcr" => self.end_cell(),
            "makeatletter" => return self.cat.set('@', Cat::Letter),
            "makeatother" => return self.cat.set('@', Cat::Other),
            "ExplSyntaxOn" => {
                self.expl = true;
                self.cat.set('_', Cat::Letter);
                self.cat.set(':', Cat::Letter);
                return;
            }
            "ExplSyntaxOff" => {
                self.expl = false;
                self.cat.set('_', Cat::Subscript);
                self.cat.set(':', Cat::Other);
                return;
            }
            "verb" | "lstinline" | "mintinline" | "Verb" => {
                self.use_cs(file, span, name, false);
                if name == "mintinline" {
                    let a = self.read_arg(&Kind::Mandatory, &Ty::Verbatim);
                    let _ = a;
                }
                if let Some(s) = self.sources.last_mut() {
                    let _ = s.lex.next_star_if_any();
                    s.lex.skip_raw_char();
                }
                return;
            }
            "csname" => return self.csname(file, span),
            "def" | "edef" | "gdef" | "xdef" => return self.tex_def(global || name.starts_with('g') || name.starts_with('x'), long, after_ea, matches!(name, "edef" | "xdef")),
            "global" => {
                self.global_next = true;
                return;
            }
            // `\\expandafter\\def\\csname NAME\\endcsname`: the parameters and body follow.
            "@namedef" => {
                let a = self.read_arg(&Kind::Mandatory, &Ty::Code);
                if !a.present || !a.tokens.iter().all(|t| matches!(t.tok, Tok::Char(..))) {
                    return;
                }
                let n = a.tokens.iter().filter_map(|t| match t.tok { Tok::Char(c, _) => Some(c), _ => None }).collect();
                self.unread((a.file, Token { tok: Tok::Cs(n), span: a.span.clone() }));
                return self.tex_def(global, long, false, false);
            }
            "let" | "futurelet" => return self.tex_let(global, after_ea, name == "futurelet"),
            "NewCommandCopy" | "RenewCommandCopy" | "DeclareCommandCopy" | "NewEnvironmentCopy" | "RenewEnvironmentCopy" | "DeclareEnvironmentCopy" => return self.command_copy(file, span, name),
            "chardef" | "mathchardef" | "Umathchardef" | "Umathcharnumdef" | "countdef" | "dimendef" | "skipdef" | "muskipdef" | "toksdef" | "attributedef" | "luadef" | "font" => {
                return self.tex_shorthand(global, name == "font", after_ea);
            }
            "begin" => return self.begin(file, span),
            "end" => return self.end(file, span),
            "expandafter" | "relax" | "protect" | "long" | "outer" | "protected" => return,
            "catcode" => {
                // \catcode`\x=n with literals; anything else is opaque.
                self.cat_unknown = true;
                return;
            }
            // Every name above but the grouping and cell commands is in `RUN_BY_NAME`.
            _ => debug_assert!(name == "endinput" || !RUN_BY_NAME.contains(&name), "\\{name} is in RUN_BY_NAME but not run by name"),
        }
        if name == "endinput" {
            self.end_input(file);
        }
        self.cur_cmd.clear();
        self.cur_cmd.push_str(name);
        let def = self.lookup(name, false).cloned();
        let only_in_ok = def.as_ref().is_some_and(|d| in_force(d, &self.scopes));
        // An unknown `\\if…` is taken for a conditional (what `\\newif` and packages name so), and a
        // `\\fi` that closes none we saw for one whose opening we missed: what was read since may
        // not have run, so no citation key is said to be missing (`unfollowed_keys`).
        let cond = def.as_ref().map(|d| d.cond).or_else(|| name.starts_with("if").then_some(1));
        if cond == Some(-1) && self.cond_depth == 0 {
            self.unfollowed_keys(file, span.start);
        }
        // `\\includeonly`: an `\\include`d file it does not name is not read.
        if name == "includeonly" {
            self.unfollowed_keys(file, span.start);
        }
        match cond {
            Some(1) => {
                self.cond_depth += 1;
                if self.dead == 0 && name == "iffalse" {
                    self.dead = self.cond_depth;
                    self.dead_src = self.sources.len();
                }
            }
            Some(-1) => {
                if self.dead == self.cond_depth {
                    self.dead = 0;
                }
                self.cond_depth = self.cond_depth.saturating_sub(1);
            }
            _ if name == "else" && self.dead == self.cond_depth => self.dead = 0,
            _ => {}
        }
        // An environment's command used without \begin (\tikzpicture ... \endtikzpicture): what the
        // environment binds exists up to the end of the group around it.
        // (\input and \endinput are a pair by name only.)
        if only_in_ok && name != "input" && self.env_info.contains_key(name) && self.lookup(name, true).is_some() {
            self.enter_env(name, false);
        }
        let status = Self::status(def.as_ref().filter(|_| only_in_ok).map(|d| d.certainty));
        self.push_use(Use { file, span: span.clone(), name: name.to_string(), env: false, status, in_body: self.in_body, deferred: false });
        // A line break may number a row anywhere but in the closed family of environments that
        // number nothing (`labels::rows_quiet`) and outside every environment.
        let display = || self.scopes.iter().rev().find_map(|s| match &s.kind {
            GroupKind::Env(e) => Some(!crate::labels::rows_quiet(e)),
            _ => None,
        }) == Some(true);
        let steps = self.in_body && self.steps(name, def.as_ref()) && (name != "\\" || display());
        if steps {
            self.mark(MarkKind::Heading, name.to_string(), file, span.clone());
        }
        // A name the analysis does not know may redefine what it names.
        if def.is_none() {
            self.mention_after(file, span.end);
        }
        let Some(def) = def.filter(|_| only_in_ok) else {
            self.maybe_args = true;
            return;
        };
        let typed = !borrowed && !expanded && !matches!(def.origin, Origin::Source { .. });
        self.read_args(Pending { name: name.to_string(), def, args: vec![], next: 0, file, span, global, steps, typed });
    }

    /// Reads the arguments of the command in `p` from the one at `p.next` on, then runs its effects.
    /// When an argument is to be run in place, `p` is left in the scope opened for it and this
    /// continues when that scope closes.
    fn read_args(&mut self, mut p: Pending) {
        if let Some(s) = p.def.sig.clone() {
            while p.next < s.args.len() {
                let a = &s.args[p.next];
                p.next += 1;
                if let Kind::Repeat(n) = a.kind {
                    // Again while the next token opens one of the n arguments before (`sig::parse_contract`
                    // makes one of them mandatory, so each round reads a token).
                    let repeated = &s.args[p.next - 1 - n..p.next - 1];
                    self.skip_spaces();
                    if let Some(t) = self.next() {
                        let opens = t.1.cat() == Some(Cat::BeginGroup) || repeated.iter().any(|r| matches!(r.kind, Kind::Optional { open, .. } if t.1.is_char(open)));
                        self.unread(t);
                        if opens {
                            p.next -= n + 1;
                        }
                    }
                    continue;
                }
                // An argument an effect names is data (a name being defined), not text to run now.
                let named = matches!(&p.def.purity, Purity::Effects(es) if es.iter().any(|e| e.mentions(&format!("#{}", p.next))));
                let ty = if named && matches!(a.ty, Ty::Unknown | Ty::Text) { Ty::Code } else { a.ty.clone() };
                let marks = self.out.marks.len();
                let v = self.read_arg(&a.kind, &ty);
                // A citation is reported missing only where a package's citation command prints it:
                // not a document macro's (which may drop or store it), not one an unknown command
                // or `\\expandafter` before it may take as its argument (`Pending::typed`), nor
                // `\\nocite`; nor after an optional argument with braces, which the kernel strips
                // and reads again (`\\cite[{]}]{x}` cites `]`).
                let braced = s.args[..p.next - 1].iter().zip(&p.args).any(|(a, v)| matches!(a.kind, Kind::Optional { .. }) && v.tokens.iter().any(|t| t.cat() == Some(Cat::BeginGroup)));
                if !p.typed || p.name == "nocite" || braced {
                    for m in self.out.marks[marks..].iter_mut().filter(|m| m.kind == MarkKind::Ref(Ns::Cite)) {
                        m.sure = false;
                    }
                }
                p.args.push(v);
                if self.arg_opened {
                    self.arg_opened = false;
                    self.scopes.last_mut().unwrap().after = After::Args(Box::new(p));
                    return;
                }
            }
        }
        self.finish(p);
    }

    /// Runs the effects of a command whose arguments have all been read.
    fn finish(&mut self, p: Pending) {
        let Pending { def, args, file, span, global, steps, typed, .. } = p;
        if typed {
            self.note_typed(&def, &args);
        }
        if steps {
            // A document macro may use any argument as a number; the others' prose arguments are prose.
            let user = matches!(def.origin, Origin::Source { .. });
            let tys = def.sig.iter().flat_map(|s| s.args.iter().map(|a| &a.ty));
            for (a, ty) in args.iter().zip(tys) {
                if a.present && (user || !ty.is_prose()) {
                    let n = std::mem::take(&mut self.cur_cmd);
                    self.mark(MarkKind::Args, String::new(), a.file, a.span.clone());
                    self.cur_cmd = n;
                }
            }
        }
        // A document macro that runs `\\endinput` (the analysis does not run its body).
        if def.body.as_ref().is_some_and(|b| b.toks.iter().any(|t| matches!(&t.tok, Tok::Cs(n) if n == "endinput"))) {
            self.may_end_input();
        }
        let more = def.more || def.sig.is_none();
        self.maybe_args = more;
        match &def.purity {
            Purity::Pure => {}
            Purity::Effects(effects) => {
                let effects = effects.clone();
                for e in effects {
                    self.effect(&e, &args, file, span.clone(), global);
                }
            }
            Purity::Unknown => {
                let user = matches!(def.origin, Origin::Source { .. });
                if !user {
                    for a in args.iter().filter(|a| a.present) {
                        let t = a.text(self.project);
                        self.mention(&t);
                    }
                    return;
                }
                // What a document macro's body defines, as its definition's scan said.
                let (effectful, names) = (def.effectful || def.ambiguous, def.body_defs.clone());
                // `\hide{figure}` with `\newcommand\hide[1]{\RenewEnviron{#1}{}}`.
                if effectful || !names.is_empty() {
                    for a in args.iter().filter(|a| a.present) {
                        let t = a.text(self.project);
                        self.mention(&t);
                    }
                }
                // A body that runs nothing unknown (not `effectful`) gives them code that defines
                // at most the names it writes out, each defined here as possible already; the
                // meaning before, which may still be in force, must define nothing too.
                for n in &names {
                    let pure = !effectful && self.lookup(n, false).is_none_or(|o| o.purity == Purity::Pure);
                    let purity = if pure { Purity::Pure } else { Purity::Unknown };
                    let d = Def { more: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, purity) };
                    self.define(n.clone(), false, d, true);
                }
            }
        }
    }

    fn use_cs(&mut self, file: usize, span: Range<usize>, name: &str, env: bool) {
        let status = Self::status(self.lookup(name, env).map(|d| d.certainty));
        self.push_use(Use { file, span, name: name.to_string(), env, status, in_body: self.in_body, deferred: false });
    }

    /// The status of a use whose name has a definition of `found` certainty here, if any.
    fn status(found: Option<Certainty>) -> Status {
        found.map_or(Status::Undefined, Status::Defined)
    }

    /// Records use `u`.
    fn push_use(&mut self, u: Use) {
        self.out.uses.push(u);
    }

    fn arg_ref<'b>(args: &'b [ArgVal], r: &str) -> Option<&'b ArgVal> {
        let i: usize = r.strip_prefix('#')?.parse().ok()?;
        args.get(i.checked_sub(1)?)
    }

    fn effect(&mut self, ef: &Effect, args: &[ArgVal], file: usize, span: Range<usize>, global: bool) {
        let target = ef.target.as_str();
        let opt = |o: Opt| ef.opt(o);
        // Where the definition lives: `global=1` and `local=1` say what the command does; without
        // either, we do not know.
        let global = global || opt(Opt::Global).is_some();
        let local = !global && opt(Opt::Local).is_some();
        // NAME may be "#2", "the#2", or "#2", resolved to a cs name or an env name. `Err`: the
        // argument is given but its name is computed (a control sequence in an environment's or
        // counter's name, which the engine expands; not one control sequence where one is due),
        // so that the world opens; `Ok(None)`: the argument is not given.
        let resolve = |s: &str, as_cs: bool| -> Result<Option<String>, ()> {
            let (prefix, r) = match s.find('#') {
                Some(i) => (&s[..i], &s[i..]),
                None => return Ok(Some(s.to_string())),
            };
            let Some(a) = Self::arg_ref(args, r).filter(|a| a.present) else { return Ok(None) };
            let n = if as_cs && prefix.is_empty() {
                a.cs().ok_or(())?
            } else {
                let t = a.text(self.project);
                if t.contains(['\\', '#', '{', '}', '~']) {
                    return Err(());
                }
                t
            };
            Ok(Some(format!("{prefix}{n}")))
        };
        // What `user_def` takes from a body scan is this effect's own (none when it has no body).
        self.last_body_defs.borrow_mut().clear();
        self.last_opens.set(false);
        let body_effectful = |me: &mut Self, idx: Option<&str>| -> bool {
            match idx.and_then(|r| Self::arg_ref(args, r)) {
                Some(a) => {
                    let toks = a.tokens.clone();
                    me.scan_body(a.file, &toks)
                }
                None => false,
            }
        };
        match ef.verb {
            Verb::Cmd | Verb::Def | Verb::Name => {
                let n = match resolve(target, ef.verb != Verb::Name) {
                    Ok(Some(n)) => n,
                    Ok(None) => return,
                    Err(()) => return,
                };
                if ef.verb == Verb::Cmd && self.kept(&n, false, ef, file, &span) {
                    return;
                }
                let sig = if ef.verb != Verb::Cmd {
                    None
                } else {
                    let nargs = opt(Opt::Nargs).and_then(|r| Self::arg_ref(args, r)).filter(|a| a.present).map(|a| a.text(self.project).parse::<usize>().unwrap_or(0)).unwrap_or(0);
                    let mut s = Signature::mandatory(nargs);
                    if let Some(d) = opt(Opt::Default).and_then(|r| Self::arg_ref(args, r)).filter(|a| a.present) {
                        if let Some(first) = s.args.first_mut() {
                            first.kind = Kind::Optional { open: '[', close: ']', default: Some(d.text(self.project)) };
                        }
                    }
                    Some(s)
                };
                let eff = match opt(Opt::Body) {
                    // An optional argument's default runs where the argument is left out.
                    Some(b) if opt(Opt::Default).and_then(|r| Self::arg_ref(args, r)).is_some_and(|a| a.present) => {
                        let e1 = body_effectful(self, opt(Opt::Default));
                        let names = std::mem::take(&mut *self.last_body_defs.borrow_mut());
                        let opens = self.last_opens.get();
                        let e2 = body_effectful(self, Some(b));
                        self.last_body_defs.borrow_mut().extend(names);
                        self.last_opens.set(opens || self.last_opens.get());
                        e1 || e2
                    }
                    Some(b) => body_effectful(self, Some(b)),
                    // Without a body the definition holds what the command made of its arguments
                    // (`\\g@addto@macro\\x{code}`): code there that may define makes it define. The
                    // argument that names it (`\\newsavebox{\\x}`) is no code.
                    None => {
                        let mut eff = false;
                        let named = target.strip_prefix('#').and_then(|i| i.parse::<usize>().ok());
                        for (_, a) in args.iter().enumerate().filter(|(i, a)| a.present && named != Some(i + 1)) {
                            let toks = a.tokens.clone();
                            eff |= self.scan_body(a.file, &toks) || !self.last_body_defs.borrow().is_empty();
                        }
                        self.last_body_defs.borrow_mut().clear();
                        self.last_opens.set(false);
                        eff
                    }
                };
                let mut d = self.user_def(sig, file, span.clone(), eff);
                if let Some(body) = opt(Opt::Body).and_then(|r| Self::arg_ref(args, r)) {
                    if let Some(sig) = d.sig.as_mut() {
                        self.type_params(sig, &body.tokens);
                    }
                    d.numbers = self.label_params(d.sig.as_mut(), &body.tokens, file);
                    // `\\newcommand\\x[n][default]{body}`: the parameters are #1…#n, the first optional.
                    let default = opt(Opt::Default).and_then(|r| Self::arg_ref(args, r)).filter(|a| a.present);
                    if ef.verb == Verb::Cmd && d.sig.is_some() {
                        d.body = Some(Rc::new(MacroBody::new(&body.tokens, default.map(|a| a.tokens.as_slice()))));
                    }
                }
                // `short=#i`: the definition is exactly this one (`\\newcommand`), and not `\\long`
                // when argument i is given (`\\newcommand*`). Only for a name undefined before: the
                // engine keeps an existing definition where `\\newcommand` stops on it.
                let fresh = self.lookup(&n, false).is_none();
                if let (Some(short), Some(sig)) = (opt(Opt::Short).filter(|_| fresh).map(|r| Self::arg_ref(args, r).is_some_and(|a| a.present)), d.sig.as_mut()) {
                    for a in &mut sig.args {
                        a.long = !short;
                    }
                }
                d.local = local;
                self.define(n, false, d, global);
            }
            Verb::Xcmd => {
                let n = match resolve(target, true) {
                    Ok(Some(n)) => n,
                    Ok(None) => return,
                    Err(()) => return,
                };
                if self.kept(&n, false, ef, file, &span) {
                    return;
                }
                // `args=s|o|m:cite`: the signature is the contract's (`\\DeclareCiteCommand`), not an argument.
                let sig = match opt(Opt::Args) {
                    Some(a) => sig::parse_contract(&a.replace('|', " ")),
                    None => opt(Opt::Spec).and_then(|r| Self::arg_ref(args, r)).and_then(|a| sig::parse(&a.text(self.project))),
                };
                let eff = body_effectful(self, opt(Opt::Body));
                let mut d = self.user_def(sig, file, span.clone(), eff);
                if let Some(body) = opt(Opt::Body).and_then(|r| Self::arg_ref(args, r)) {
                    if let Some(sig) = d.sig.as_mut() {
                        self.type_params(sig, &body.tokens);
                    }
                    d.numbers = self.label_params(d.sig.as_mut(), &body.tokens, file);
                    d.body = Some(Rc::new(MacroBody::new(&body.tokens, None)));
                }
                d.local = local;
                self.define(n, false, d, global);
            }
            Verb::Env | Verb::Xenv => {
                let n = match resolve(target, false) {
                    Ok(Some(n)) => n,
                    Ok(None) => return,
                    Err(()) => return,
                };
                if self.kept(&n, true, ef, file, &span) {
                    return;
                }
                let sig = if ef.verb == Verb::Xenv {
                    opt(Opt::Spec).and_then(|r| Self::arg_ref(args, r)).and_then(|a| sig::parse(&a.text(self.project)))
                } else {
                    let nargs = opt(Opt::Nargs).and_then(|r| Self::arg_ref(args, r)).filter(|a| a.present).map(|a| a.text(self.project).parse::<usize>().unwrap_or(0)).unwrap_or(0);
                    let mut s = Signature::mandatory(nargs);
                    // \newenvironment{name}[n][default]: the first argument is optional, as for \newcommand.
                    if let Some(d) = opt(Opt::Default).and_then(|r| Self::arg_ref(args, r)).filter(|a| a.present) {
                        if let Some(first) = s.args.first_mut() {
                            first.kind = Kind::Optional { open: '[', close: ']', default: Some(d.text(self.project)) };
                        }
                    }
                    Some(s)
                };
                // The code run at \begin decides what exists inside: an environment that only starts
                // commands that define nothing binds nothing; one that starts a verbatim is one.
                let begin = opt(Opt::Begin).and_then(|r| Self::arg_ref(args, r));
                let verbatim = begin.is_some_and(|b| b.tokens.iter().any(|t| matches!(&t.tok, Tok::Cs(c) if self.lookup(c, true).is_some_and(|e| e.purity.is_verbatim()))));
                let mut eff = match begin {
                    // `closed=1`: the command's author says nothing is bound inside (\newtheorem).
                    _ if opt(Opt::Closed).is_some() => false,
                    Some(_) => body_effectful(self, opt(Opt::Begin)),
                    None => true,
                };
                // The names the code at \begin and at \end writes out (`begin` defines them where
                // the environment starts).
                if let Some(e) = opt(Opt::End).filter(|_| !opt(Opt::Closed).is_some()) {
                    let names = std::mem::take(&mut *self.last_body_defs.borrow_mut());
                    let opens = self.last_opens.get();
                    eff |= body_effectful(self, Some(e));
                    self.last_body_defs.borrow_mut().extend(names);
                    self.last_opens.set(opens || self.last_opens.get());
                }
                let mut d = self.user_def(sig, file, span, eff);
                if opt(Opt::Closed).is_some() {
                    // The declarator's author says its body runs once, in place (see `Scope::once`).
                    d.purity = Purity::Pure;
                }
                if verbatim {
                    d.purity = Purity::verbatim();
                }
                d.local = local;
                self.define(n, true, d, global);
            }
            Verb::Within => {
                // `\tikz ...;`: the environment's names exist up to the end of the paragraph or group.
                self.enter_env(target, true);
            }
            Verb::Newif => {
                let n = match resolve(target, true) {
                    Ok(Some(n)) => n,
                    Ok(None) => return,
                    Err(()) => return,
                };
                if let Some(base) = n.strip_prefix("if") {
                    for m in [n.clone(), format!("{base}true"), format!("{base}false")] {
                        let mut d = self.user_def(Some(Signature::default()), file, span.clone(), false);
                        d.cond = if m == n { 1 } else { 0 };
                        d.purity = Purity::Pure;
                        d.local = local;
                        self.define(m, false, d, global);
                    }
                }
            }
            Verb::Load | Verb::Class => {
                let Some(a) = Self::arg_ref(args, target) else { return };
                let names = a.text(self.project);
                // The options of one package are keys of the family its contract says reads them.
                let family = (ef.verb == Verb::Load && !opt(Opt::Prefix).is_some()).then(|| self.db.contracts.get(names.as_str())?.options.clone()).flatten();
                if let (Some(fam), Some(o)) = (family, opt(Opt::Options).and_then(|r| Self::arg_ref(args, r))) {
                    if let Some(r) = self.out.regions.iter_mut().rev().find(|r| r.file == o.file && r.span == o.span) {
                        r.lang = Ty::Keys(fam);
                    }
                }
                let mut locals = vec![];
                for n in names.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()) {
                    if !n.chars().all(|c| c.is_alphanumeric() || "-_./".contains(c)) {
                        continue;
                    }
                    let key = if ef.verb == Verb::Class { format!("class:{n}") } else { format!("{}{n}", opt(Opt::Prefix).unwrap_or("")) };
                    locals.extend(self.load(&key, file, span.clone()));
                }
                self.read_packages(locals);
            }
            Verb::Input => {
                let Some(a) = Self::arg_ref(args, target) else { return };
                let n = a.text(self.project);
                match self.find_file(&n).filter(|_| a.present) {
                    Some(f) if !self.sources.iter().any(|s| s.file == f) => self.push_file(f),
                    // Not read: a file read again inside itself (the engine stops when it runs out of
                    // input levels, or a conditional stops the recursion where we may not follow; each
                    // file is on the stack once, which bounds the reading, 2^depth reads otherwise),
                    // or one not in the project. What it holds may define any citation key
                    // (`\\bibitem`s): a built name.
                    _ => self.unfollowed_keys(file, span.start),
                }
            }
            Verb::Bind => {
                let Some(a) = Self::arg_ref(args, target) else { return };
                let names: Vec<String> = a.tokens.iter().filter_map(|t| match &t.tok { Tok::Cs(n) => Some(n.clone()), _ => None }).collect();
                for n in names {
                    let mut d = self.user_def(Some(Signature::default()), file, span.clone(), false);
                    d.certainty = Certainty::Possible;
                    d.purity = Purity::Pure;
                    d.local = true;
                    self.define(n, false, d, false);
                }
            }
            Verb::Defer => {
                // Code deferred from a place that may not run is not read.
                if let Some(a) = Self::arg_ref(args, target).filter(|_| self.cond_depth == 0) {
                    // Read at \\begin{document}; what it names may have been redefined there.
                    let t = a.text(self.project);
                    self.mention(&t);
                    let toks = a.tokens.clone();
                    self.deferred.push((a.file, toks));
                }
            }
            Verb::Verbatim => {}
        }
    }

    /// For a definer that leaves an existing name as it is (`keep=1`: `\\newcommand`, which stops
    /// with an error, and `\\providecommand`), whether `name` (`env`: an environment, which
    /// `\\newenvironment` refuses for an existing command too) exists, so that the definition is
    /// not made. Where the name only may exist, it becomes a command we know nothing of: either
    /// meaning may be in force.
    fn kept(&mut self, name: &str, env: bool, ef: &Effect, file: usize, span: &Range<usize>) -> bool {
        if ef.opt(Opt::Keep).is_none() {
            return false;
        }
        let old = if env { self.lookup_here(name, true).or_else(|| self.lookup_here(name, false)) } else { self.lookup_here(name, false) };
        match old.map(|d| d.certainty) {
            None => false,
            Some(Certainty::Definite) => true,
            Some(Certainty::Possible) => {
                let d = Def { more: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, Purity::Unknown) };
                self.out.defs.push(DefRec { name: name.to_string(), env, file, span: span.clone(), sig: None });
                self.define(name.to_string(), env, d, false);
                true
            }
        }
    }

    fn csname(&mut self, file: usize, span: Range<usize>) {
        // \csname letters\endcsname is a name we can read; anything else is not.
        let mut name = String::new();
        let mut end = span.end;
        let mut simple = true;
        while let Some((f, t)) = self.next() {
            end = t.span.end;
            match &t.tok {
                Tok::Cs(n) if n == "endcsname" => break,
                Tok::Char(c, _) => name.push(*c),
                _ => {
                    simple = false;
                }
            }
            if f != file {
                simple = false;
                break;
            }
        }
        if simple {
            // \csname makes an undefined name \relax, locally: it is never an error.
            if self.lookup(&name, false).is_none() {
                let d = Def { local: true, ..Def::new(Some(Signature::default()), Certainty::Definite, Origin::Primitive, Purity::Pure) };
                self.scopes.last_mut().unwrap().cmds.insert(name.clone(), d);
            }
            self.unread((file, Token { tok: Tok::Cs(name), span: span.start..end.max(span.start) }));
        }
    }

    /// The control sequence a definer defines, read as the engine reads it: `\\csname…\\endcsname`
    /// is the name it builds; `\\expandafter` there leaves the name after it as written and expands
    /// what follows that name (`Defined::then_expanded`). `borrowed`: the definer came after an
    /// `\\expandafter`, which expands the name's token first.
    /// Returns `None` at the end of the input or when the name is computed by means the analysis
    /// does not follow.
    fn read_defined_cs(&mut self, borrowed: bool) -> Option<Defined> {
        self.skip_spaces();
        let (f, t) = self.next()?;
        if t.is_cs("csname") {
            self.csname(f, t.span.clone());
            let (f, t) = self.next()?;
            return Some(Defined { file: f, tok: t, then_expanded: false });
        }
        if t.is_cs("expandafter") {
            self.skip_spaces();
            let (f, t) = self.next()?;
            return Some(Defined { file: f, tok: t, then_expanded: true });
        }
        if borrowed && matches!(t.tok, Tok::Cs(_)) {
            // `\\expandafter\\def\\x`: the name is what `\\x` expands to.
            return None;
        }
        Some(Defined { file: f, tok: t, then_expanded: false })
    }

    /// `\\def` and its kin after the prefixes `global` and `long`; `borrowed`: after `\\expandafter`;
    /// `edef`: the body is expanded first (`\\edef`, `\\xdef`), so the definition keeps no body.
    fn tex_def(&mut self, global: bool, long: bool, borrowed: bool, edef: bool) {
        let Some(Defined { file: f, tok: t, then_expanded }) = self.read_defined_cs(borrowed) else { return };
        if matches!(&t.tok, Tok::Cs(n) if !n.chars().all(|c| c.is_alphabetic() || "@_:".contains(c)) && n.chars().count() > 1) {
            self.odd_defs = true;
        }
        let Tok::Cs(name) = t.tok.clone() else {
            self.odd_defs = true;
            return;
        };
        // Parameter text up to the body's {. `expand_in`: how many tokens on one is expanded first
        // (an `\\expandafter` chain); an expanded `{` or character is itself, and the first token of
        // the body runs, expanded or not, when the macro runs (what `scan_body` reads it for).
        let mut params = String::new();
        let mut expand_in = then_expanded.then_some(0u8);
        // The body as written is what runs: not after `\\edef` or an `\\expandafter` chain.
        let as_written = !edef && !then_expanded;
        loop {
            let Some((g, u)) = self.next() else { return };
            if expand_in == Some(0) {
                if u.is_cs("expandafter") {
                    expand_in = Some(1);
                    continue;
                }
                if matches!(u.tok, Tok::Cs(_)) {
                    return;
                }
            }
            expand_in = expand_in.and_then(|k| k.checked_sub(1));
            if u.cat() == Some(Cat::BeginGroup) {
                let (body, _) = self.read_group(g, u.span.clone());
                let eff = self.scan_body(g, &body);
                let mut sig = crate::engine::sig_from_params(&params);
                for a in &mut sig.args {
                    a.long = long;
                }
                self.type_params(&mut sig, &body);
                let numbers = self.label_params(Some(&mut sig), &body, f);
                let mut d = self.user_def(Some(sig), f, t.span.clone(), eff);
                d.numbers = numbers;
                d.body = as_written.then(|| Rc::new(MacroBody::new(&body, None)));
                d.local = !global;
                self.define(name, false, d, global);
                return;
            }
            match &u.tok {
                Tok::Char(c, _) => params.push(*c),
                Tok::Cs(n) => {
                    params.push('\\');
                    params.push_str(n);
                    params.push(' ');
                }
                Tok::Par => return,
            }
        }
    }

    /// `\\let\\a\\b` (and `\\let\\a=\\b`): `\\a` becomes a copy of what `\\b` is now, effects and all.
    /// A document macro stays one, its definition moved to the `\\let`; an engine or package
    /// command keeps its origin, so what is unknown about it stays unknown. When `\\b` does not
    /// exist, `\\a` is undefined too, which we keep as possible so that it is neither promised nor
    /// reported, and whose call opens the world while it may exist after all (`unsure`).
    /// `\\futurelet\\a\\b\\c` gives `\\a` the meaning of `\\c` and leaves `\\b\\c` to run: `\\a`
    /// is a token we know nothing of. A source computed by `\\expandafter` is one too.
    fn tex_let(&mut self, global: bool, borrowed: bool, future: bool) {
        let Some(Defined { file: f, tok: t, then_expanded }) = self.read_defined_cs(borrowed) else { return };
        if matches!(&t.tok, Tok::Cs(n) if !n.chars().all(|c| c.is_alphabetic() || "@_:".contains(c)) && n.chars().count() > 1) {
            self.odd_defs = true;
        }
        // `\\let~\\x`: an active character, run where the body scan reads it (`odd_defs`).
        let name = match t.tok.clone() {
            Tok::Cs(n) => Some(n),
            _ => {
                self.odd_defs = true;
                None
            }
        };
        let unknown = Def { more: true, local: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, Purity::Unknown) };
        let mut d = if future {
            unknown
        } else {
            self.skip_spaces();
            let mut next = self.next();
            if matches!(&next, Some((_, u)) if u.is_char('=')) {
                self.skip_spaces();
                next = self.next();
            }
            let Some((_, src)) = next else { return };
            match &src.tok {
                Tok::Cs(s) if then_expanded && s != "csname" => unknown,
                Tok::Cs(_) if then_expanded => {
                    self.csname(f, src.span.clone());
                    match self.next() {
                        Some((_, Token { tok: Tok::Cs(s), .. })) => self.let_copy(&s, f, &t.span),
                        _ => unknown,
                    }
                }
                Tok::Cs(s) => self.let_copy(s, f, &t.span),
                _ => Def { sig: Some(Signature::default()), purity: Purity::Pure, certainty: Certainty::Definite, more: false, ..unknown },
            }
        };
        let Some(name) = name else { return };
        d.local = !global;
        if !matches!(d.origin, Origin::Source { .. }) {
            self.out.defs.push(DefRec { name: name.clone(), env: false, file: f, span: t.span.clone(), sig: d.sig.clone() });
        }
        self.define(name, false, d, global);
    }

    /// `\\NewCommandCopy\\a\\b` and its kin (braces optional): a local `\\let\\a\\b` (`tex_let`),
    /// which is what the kernel runs. `\\NewEnvironmentCopy{a}{b}` and its kin copy `\\b` and
    /// `\\endb` so, and environment `a` gets `b`'s definition. A name not written out is not followed.
    fn command_copy(&mut self, file: usize, span: Range<usize>, cmd: &str) {
        self.use_cs(file, span.clone(), cmd, false);
        let env = cmd.contains("Environment");
        let (a, b) = (self.read_arg(&Kind::Mandatory, &Ty::Code), self.read_arg(&Kind::Mandatory, &Ty::Code));
        let name_of = |me: &Self, x: &ArgVal| if env { Some(x.text(me.project)).filter(|t| !t.is_empty() && !t.contains(['\\', '#', '{', '}', '~'])) } else { x.cs() };
        let (Some(name), Some(src)) = (name_of(self, &a), name_of(self, &b)) else { return };
        let pairs = if env { vec![(format!("end{name}"), format!("end{src}")), (name.clone(), src.clone())] } else { vec![(name.clone(), src.clone())] };
        if env {
            let d = self.lookup(&src, true).cloned().unwrap_or_else(|| Def::new(None, Certainty::Possible, Origin::Primitive, Purity::Unknown));
            self.define(name.clone(), true, Def { local: true, ..d }, false);
        }
        for (n, s) in pairs {
            let d = Def { local: true, ..self.let_copy(&s, a.file, &a.span) };
            if !matches!(d.origin, Origin::Source { .. }) {
                self.out.defs.push(DefRec { name: n.clone(), env: false, file: a.file, span: a.span.clone(), sig: d.sig.clone() });
            }
            self.define(n, false, d, false);
        }
    }

    /// What `\\let` copies from `\\src` (see `tex_let`), for a copy written at `span` of `file`.
    fn let_copy(&self, src: &str, file: usize, span: &Range<usize>) -> Def {
        if RUN_BY_NAME.contains(&src) || HOOK_CMDS.contains(&src) {
            return Def { more: true, local: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, Purity::Unknown) };
        }
        match self.lookup(src, false) {
            Some(d) => {
                let mut d = d.clone();
                if matches!(d.origin, Origin::Source { .. }) {
                    d.origin = Origin::Source { file, span: span.clone() };
                }
                d.numbers = self.steps(src, Some(&d));
                d
            }
            // An environment's begin or end command (`\\let\\itemize\\zzl` after
            // `\\newenvironment{zzl}`), which we keep as the environment's: code we do not know here.
            None if self.lookup(src, true).is_some() || src.strip_prefix("end").is_some_and(|e| self.lookup(e, true).is_some()) => {
                Def { more: true, local: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, Purity::Unknown) }
            }
            None => Def { local: true, ..Def::new(Some(Signature::default()), Certainty::Possible, Origin::Primitive, Purity::Pure) },
        }
    }

    /// `\chardef\x=…`, the register definers (`\countdef\x=…`) and `\font\x=…`: `\x` becomes a
    /// token that takes no argument and defines nothing; the value after it is left to the main loop.
    /// `\font` not followed by a name (`\fontdimen2\font=…`) defines nothing; `\fontname` reads the
    /// `\font` after it, so it never gets here.
    fn tex_shorthand(&mut self, global: bool, font: bool, borrowed: bool) {
        let Some(Defined { file: f, tok: t, .. }) = self.read_defined_cs(borrowed) else { return };
        let Tok::Cs(name) = t.tok.clone() else {
            self.unread((f, t));
            return;
        };
        self.last_body_defs.borrow_mut().clear();
        self.last_opens.set(false);
        let mut d = self.user_def(Some(Signature::default()), f, t.span.clone(), false);
        d.purity = Purity::Pure;
        // A register (`\\countdef\\x=…`) may be a counter.
        d.numbers = !font;
        d.local = !global;
        self.define(name, false, d, global);
    }

    fn read_env_name(&mut self) -> Option<(usize, String, Range<usize>)> {
        self.skip_spaces();
        let (f, t) = self.next()?;
        if t.cat() != Some(Cat::BeginGroup) {
            self.unread((f, t));
            return None;
        }
        let (_, span) = self.read_group(f, t.span.clone());
        let name = self.project.files[f].1[span.clone()].trim().to_string();
        Some((f, name, span))
    }

    fn begin(&mut self, file: usize, span: Range<usize>) {
        let Some((f, name, nspan)) = self.read_env_name() else { return };
        if name == "document" {
            self.in_body = true;
            let deferred = std::mem::take(&mut self.deferred);
            for (df, toks) in deferred.into_iter().rev() {
                for t in toks.into_iter().rev() {
                    self.unread((df, t));
                }
            }
        }
        // LaTeX needs only \name for \begin{name}; \endname is optional (\begin{small}).
        let def = self.lookup(&name, true).cloned().or_else(|| {
            self.lookup(&name, false).map(|d| Def { sig: None, purity: Purity::Pure, body_defs: vec![], effectful: true, cond: 0, more: false, ..d.clone() })
        });
        let status = Self::status(def.as_ref().map(|d| d.certainty));
        self.push_use(Use { file: f, span: nspan.clone(), name: name.clone(), env: true, status, in_body: self.in_body, deferred: false });
        if self.in_body {
            self.cur_cmd.clear();
            self.cur_cmd.push_str("begin");
            self.mark(MarkKind::Begin, name.clone(), f, nspan.clone());
        }
        self.open_group(GroupKind::Env(name.clone()), file, span.clone());
        let once = match self.lookup(&name, true) {
            _ if self.mentioned.contains(name.trim_end_matches('*')) => false,
            Some(e) if e.origin == Origin::Primitive => RUNS_ONCE_ENVS.contains(&name.as_str()),
            Some(e) => e.purity == Purity::Pure,
            None => false,
        };
        self.scopes.last_mut().unwrap().once = once;
        // The code of a document's environment may define what lives on after the environment: the
        // names it writes out exist from here on, as possible.
        let source = def.as_ref().is_some_and(|d| matches!(d.origin, Origin::Source { .. }));
        if let Some(d) = def.as_ref().filter(|_| source) {
            for n in d.body_defs.clone() {
                let pure = !d.effectful && self.lookup(&n, false).is_none_or(|o| o.purity == Purity::Pure);
                let purity = if pure { Purity::Pure } else { Purity::Unknown };
                let u = Def { more: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, purity) };
                self.define(n, false, u, true);
            }
        }
        self.env_names(&name);
        let verbatim = def.as_ref().is_some_and(|d| d.purity.is_verbatim())
            || matches!(name.as_str(), "verbatim" | "verbatim*" | "lstlisting" | "minted" | "comment" | "Verbatim" | "filecontents" | "filecontents*");
        if verbatim {
            let end = format!("\\end{{{name}}}");
            if let Some(s) = self.sources.last_mut() {
                let r = s.lex.skip_raw_until(&end);
                let fid = s.file;
                self.out.regions.push(Region { file: fid, span: r, lang: Ty::Verbatim, sure: false });
            }
            self.close_group(&GroupKind::Env(name), file, span);
            return;
        }
        if let Some(d) = def.filter(|d| d.sig.is_some()) {
            // The environment's arguments are read like a command's; then its contract's effects run
            // (none for a document's own environment, whose code ran above).
            let purity = match d.purity {
                Purity::Effects(e) if !matches!(d.origin, Origin::Source { .. }) && e.iter().all(|x| x.verb != Verb::Verbatim) => Purity::Effects(e),
                _ => Purity::Pure,
            };
            let d = Def { purity, more: false, ..d };
            let steps = self.in_body;
            let typed = !matches!(d.origin, Origin::Source { .. });
            self.read_args(Pending { name, def: d, args: vec![], next: 0, file, span, global: false, steps, typed });
        }
    }

    fn end(&mut self, file: usize, span: Range<usize>) {
        let Some((f, name, nspan)) = self.read_env_name() else { return };
        if self.in_body {
            self.cur_cmd.clear();
            self.cur_cmd.push_str("end");
            self.mark(MarkKind::End, name.clone(), f, nspan);
        }
        self.close_group(&GroupKind::Env(name.clone()), file, span);
        if name == "document" {
            // TeX stops reading here.
            self.sources.clear();
            self.pushback.clear();
        }
    }
}

impl<'a> Lexer<'a> {
    /// After `\verb`, an optional `*`.
    pub fn next_star_if_any(&mut self) -> Option<()> {
        if self.src[self.pos..].starts_with('*') {
            self.pos += 1;
        }
        Some(())
    }
}

// ----- incremental runs -----
//
// A checkpoint is the analyzer's whole state at the start of a source line, taken in the outermost
// loop only (so nothing lives on the call stack). After an edit the run resumes from the last
// checkpoint that read nothing at or after the edit, and stops as soon as its state at an old
// checkpoint's position equals that checkpoint's state: from there on the old results hold, moved
// by the length of the edit.

#[derive(Clone, PartialEq)]
struct State {
    scopes: Vec<Scope>,
    in_body: bool,
    cat_unknown: bool,
    ended_maybe: usize,
    expl: bool,
    cat: Catcodes,
    local_pkg_depth: Vec<usize>,
    cond_depth: u32,
    dead: u32,
    dead_src: usize,
    maybe_args: bool,
    global_next: bool,
    long_next: bool,
    next_borrowed: bool,
    next_expanded: bool,
    after_expandafter: bool,
    mentioned: Rc<HashSet<String>>,
    odd_defs: bool,
    quiet_par: bool,
    cur_cmd: String,
    env_info: Rc<HashMap<String, (Vec<String>, Vec<String>, bool)>>,
    env_only: Rc<HashMap<String, Def>>,
}

#[derive(Clone, Copy, PartialEq, Default, Debug)]
struct Lens {
    uses: usize,
    defs: usize,
    marks: usize,
    regions: usize,
    typed: usize,
    loaded: usize,
}

impl Lens {
    fn plus(self, now: Lens, then: Lens) -> Lens {
        macro_rules! f {
            ($($x:ident),*) => { Lens { $($x: self.$x + now.$x - then.$x),* } };
        }
        f!(uses, defs, marks, regions, typed, loaded)
    }
}

#[derive(Clone)]
pub struct Checkpoint {
    /// The files being read, outermost first: file, position, line state.
    stack: Vec<(usize, usize, crate::lex::LineState)>,
    state: State,
    lens: Lens,
    visited: Vec<bool>,
    /// `Analyzer::reach` here.
    reach: Vec<usize>,
    base: Rc<Base>,
    deferred: Vec<(usize, Vec<Token>)>,
    /// Taken for the sparse lattice that bounds every replay; the others may be dropped.
    pub anchor: bool,
    /// When a run or a probe last started from or rejoined at it (the session's clock).
    pub used: std::cell::Cell<u64>,
}

/// Where a run takes checkpoints: one at least every `sparse` steps everywhere, and one every
/// `dense` steps inside the `hot` ranges (file, start, end) where edits and requests are expected.
#[derive(Clone, Debug)]
pub struct Placement {
    pub sparse: usize,
    pub dense: usize,
    pub hot: Vec<(usize, usize, usize)>,
}

impl Default for Placement {
    fn default() -> Self {
        Placement { sparse: 400, dense: 400, hot: vec![] }
    }
}

impl Placement {
    fn interval(&self, file: usize, pos: usize) -> usize {
        if self.hot.iter().any(|&(f, a, b)| f == file && a <= pos && pos < b) { self.dense } else { self.sparse }
    }
}

/// One text replacement: `old_len` bytes at `start` of `file` became `new_len` bytes.
#[derive(Clone, Copy, Debug)]
pub struct Edit {
    pub file: usize,
    pub start: usize,
    pub old_len: usize,
    pub new_len: usize,
}

/// The result of a run, with what the next run needs to continue from it.
pub struct Run {
    pub analysis: Analysis,
    pub checkpoints: Vec<Checkpoint>,
    /// Where this run started reading again (file, position); `None` for a run from the start.
    pub resumed_at: Option<(usize, usize)>,
    /// Where it met the previous run's state and stopped (file, position in the new text).
    pub rejoined_at: Option<(usize, usize)>,
    /// Tokens stepped in this run.
    pub steps: usize,
    pub checkpoint_count: usize,
    /// The run reached `\begin{document}`.
    pub body: bool,
    /// The run stopped before the end (`continue_run` goes on).
    pending: Option<Box<Unfinished>>,
}

/// Whether no command can be reading the `{` at byte `at` of `text` as its argument, judged from
/// the source alone (a command's signature in the analyzer may be wrong).
///
/// Returns true only when, skipping spaces back from `at`, the `{` is at the start of the text,
/// after a blank line (a paragraph end), or after a character that ends neither a control
/// sequence nor an argument-like piece of syntax (`]`, `}`, `*`, `)`, `>`, `\\`); false whenever a
/// single line end is crossed back to a line with a comment, whose end is not seen from here.
fn free_brace(text: &str, at: usize) -> bool {
    let b = text.as_bytes();
    let mut i = at;
    let mut ends = 0;
    while i > 0 && matches!(b[i - 1], b' ' | b'\t' | b'\n' | b'\r') {
        i -= 1;
        ends += usize::from(b[i] == b'\n' || (b[i] == b'\r' && b.get(i + 1) != Some(&b'\n')));
    }
    if i == 0 || ends > 1 {
        return true;
    }
    if ends == 1 && b[text[..i].rfind(['\n', '\r']).map_or(0, |l| l + 1)..i].contains(&b'%') {
        return false;
    }
    // Non-ASCII counts as a letter (it is one for LuaLaTeX and XeLaTeX).
    let letter = |c: u8| c.is_ascii_alphabetic() || c == b'@' || c >= 0x80;
    let mut k = i - 1;
    if matches!(b[k], b']' | b'}' | b'*' | b')' | b'>' | b'\\') {
        return false;
    }
    if letter(b[k]) {
        while k > 0 && letter(b[k - 1]) {
            k -= 1;
        }
    }
    // A control sequence when an odd run of backslashes comes before.
    b[..k].iter().rev().take_while(|&&c| c == b'\\').count() % 2 == 0
}

/// Returns the end of the group that `open` (`{` or `[`) starts at byte `at` of `b`, as TeX reads
/// an argument: braces nest, a `[..]` ends at the first `]` outside braces, `\\x` and comments
/// (`%` to the line's end) hide what they hold. An unclosed group ends at the end of `b`; a `[..]`
/// also ends before a `}` that closes a brace opened before it.
/// Promises: a group that starts inside the one returned ends inside it, so a scan that starts
/// inside a group reads no further than a scan of the whole group.
fn group_end(b: &[u8], at: usize, open: u8) -> usize {
    let mut depth = 0i32;
    let mut i = at + 1;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 1,
            b'%' => i += b[i..].iter().position(|&c| c == b'\n').unwrap_or(b.len() - i),
            b'{' => depth += 1,
            b'}' if depth == 0 && open == b'{' => return i + 1,
            b'}' if depth == 0 => return i,
            b'}' => depth -= 1,
            b']' if depth == 0 && open == b'[' => return i + 1,
            _ => {}
        }
        i += 1;
    }
    b.len()
}

/// `span` of `text` without the white space at its ends.
fn trimmed(text: &str, span: Range<usize>) -> (usize, usize) {
    let t = &text[span.clone()];
    let a = span.start + (t.len() - t.trim_start().len());
    (a, (span.end - (t.len() - t.trim_end().len())).max(a))
}

/// Commands that number or title something: a call is a `Heading` mark.
pub const HEADINGS: &[&str] = &[
    "part", "chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph", "caption", "captionof", "subcaption", "subcaptionbox", "subfloat",
    "appendix", "item", "\\", "nonumber", "notag", "tag", "setcounter", "addtocounter", "stepcounter", "refstepcounter", "footnote", "bibitem",
];

/// Commands of the engine known to run each argument they run in place exactly once, with
/// `\\label` in it (`\\caption` and sectioning write their titles out with `\\label` gobbled,
/// and a page's head gobbles it too). Only where the engine or a contract gives the command's
/// signature is its argument a group of `After::Args`, so `\\makebox`, `\\framebox` and
/// `\\parbox`, whose signatures cannot be read from their meanings, are not here.
const RUNS_ONCE: &[&str] = &[
    "part", "chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph", "caption", "captionof", "subcaption", "footnote", "footnotetext", "emph",
    "textbf", "textit", "textsc", "textsf", "texttt", "textrm", "textsl", "textup", "textnormal", "mbox", "fbox", "raisebox",
    "underline", "textcolor", "colorbox", "multicolumn",
];

/// Environments the engine gives that run their body exactly once where they stand (not
/// `lrbox`, which stores it, nor `tabularx` or beamer's `frame`, which may run it several times,
/// nor `abstract`, which classes store and may drop: acmart after `\\maketitle`).
const RUNS_ONCE_ENVS: &[&str] = &[
    "align", "align*", "alignat", "alignat*", "array", "center", "description", "enumerate", "eqnarray", "eqnarray*", "equation", "equation*", "figure",
    "figure*", "flalign", "flalign*", "flushleft", "flushright", "gather", "gather*", "itemize", "longtable", "minipage", "multline", "multline*", "proof", "quotation",
    "quote", "subequations", "table", "table*", "tabular", "tabular*", "thebibliography", "verse",
];

/// Commands of the kernel and common packages that print without stepping or setting a counter,
/// whatever their arguments (sorted, for `binary_search`). A document's own definition of one of
/// these names is judged by its body instead.
pub const QUIET: &[&str] = &[
    " ", "!", "\"", "'", "(", ")", ",", ".", ":", ";", "=", "Big", "Bigg", "Biggl", "Biggr", "Bigl", "Bigr", "Cref", "Huge", "Im", "LARGE", "LaTeX",
    "Large", "Leftarrow", "Longleftarrow", "Longrightarrow", "P", "Pr", "Re", "Rightarrow", "S", "TeX", "[", "]", "^", "`", "acute", "arccos",
    "arcsin", "arctan", "arg", "autoref", "bar", "bf", "bfseries", "big", "bigcap", "bigcup", "bigg", "biggl", "biggr", "bigl", "bigoplus",
    "bigotimes", "bigr", "bigskip", "bigvee", "bigwedge", "binom", "bm", "bmod", "boldsymbol", "bottomrule", "breve", "cdots", "centering", "check",
    "cite", "citealp", "citealt", "citeauthor", "citep", "citet", "citeyear", "cline", "colon", "coloneqq", "color", "columnwidth", "coprod", "cos",
    "cosh", "cot", "coth", "cpageref", "cref", "csc", "dagger", "ddagger", "ddot", "ddots", "deg", "det", "dfrac", "dim", "displaystyle", "dot",
    "dots", "dotsb", "dotsc", "dotsi", "dotsm", "ell", "em", "emph", "enspace", "ensuremath", "eqqcolon", "eqref", "exp", "footnotesize", "frac",
    "gcd", "ge", "geq", "gets", "grave", "hat", "hbar", "hfill", "hline", "hom", "hphantom", "href", "hspace", "huge", "iff", "iiint", "iint",
    "impliedby", "implies", "includegraphics", "inf", "int", "it", "itshape", "ker", "lVert", "label", "labelcref", "langle", "large", "lceil",
    "ldots", "le", "leq", "lfloor", "lg", "lim", "liminf", "limsup", "linewidth", "ln", "log", "longleftarrow", "longmapsto", "longrightarrow",
    "lvert", "mapsto", "mathbb", "mathbf", "mathbin", "mathcal", "mathclose", "mathfrak", "mathit", "mathnormal", "mathop", "mathopen", "mathord",
    "mathpunct", "mathrel", "mathring", "mathrm", "mathscr", "mathsf", "mathtt", "max", "mbox", "medskip", "medspace", "midrule", "min", "mod",
    "multicolumn", "multirow", "nameref", "ne", "negthinspace", "neq", "newline", "noindent", "nolinebreak", "normalfont", "normalsize", "not",
    "notin", "oint", "operatorname", "overbrace", "overleftarrow", "overline", "overrightarrow", "overset", "pageref", "par", "phantom", "pmod",
    "prod", "qquad", "quad", "rVert", "rangle", "rceil", "ref", "rfloor", "rm", "rmfamily", "rvert", "scriptsize", "scriptstyle", "scshape", "sec",
    "sf", "sffamily", "sin", "sinh", "sl", "small", "smallskip", "smash", "sqrt", "stackrel", "strut", "substack", "sum", "sup", "tan", "tanh",
    "text", "textasciitilde", "textbackslash", "textbf", "textcolor", "textemdash", "textendash", "textit", "textmd", "textnormal", "textquoteleft",
    "textquoteright", "textrm", "textsc", "textsf", "textsl", "textstyle", "texttt", "textup", "textwidth", "tfrac", "thickspace", "thinspace",
    "tilde", "tiny", "to", "toprule", "tt", "ttfamily", "underbrace", "underline", "underset", "upshape", "url", "vdots", "vec", "vfill", "vphantom",
    "vref", "vspace", "widehat", "widetilde", "xspace", "{", "|", "}", "~",
];

fn shift(file: usize, span: &mut Range<usize>, e: &Edit) {
    if file == e.file && span.start >= e.start + e.old_len {
        span.start = span.start + e.new_len - e.old_len;
        span.end = span.end + e.new_len - e.old_len;
    }
}

fn shift_def(d: &mut Def, e: &Edit) {
    if let Origin::Source { file, span } = &mut d.origin {
        shift(*file, span, e);
    }
}

impl Checkpoint {
    /// The file and position it was taken at (the innermost file being read).
    pub fn at(&self) -> (usize, usize) {
        self.stack.last().map(|t| (t.0, t.1)).unwrap_or((0, 0))
    }

    /// This checkpoint of the old text, as it reads in the new text; `None` if it lies inside the edit.
    fn moved(&self, e: &Edit, bases: &mut Vec<(Rc<Base>, Rc<Base>)>) -> Option<Checkpoint> {
        let mut c = self.clone();
        c.base = self.base.moved(e, bases);
        for (f, toks) in &mut c.deferred {
            for t in toks {
                shift(*f, &mut t.span, e);
            }
        }
        if let Some(r) = c.reach.get_mut(e.file).filter(|r| **r > e.start) {
            *r = (*r + e.new_len).saturating_sub(e.old_len).max(e.start + e.new_len);
        }
        for (f, pos, _) in &mut c.stack {
            if *f == e.file {
                if *pos >= e.start + e.old_len {
                    *pos = *pos + e.new_len - e.old_len;
                } else if *pos > e.start {
                    return None;
                }
            }
        }
        for s in &mut c.state.scopes {
            shift(s.open.0, &mut s.open.1, e);
            for d in s.cmds.values_mut().chain(s.envs.values_mut()) {
                shift_def(d, e);
            }
            if let After::Args(p) = &mut s.after {
                shift(p.file, &mut p.span, e);
                shift_def(&mut p.def, e);
                for a in &mut p.args {
                    shift(a.file, &mut a.span, e);
                    for t in &mut a.tokens {
                        shift(a.file, &mut t.span, e);
                    }
                }
            }
        }
        Some(c)
    }

    /// It read past the edit only: what it read of the edited file lies after the new text.
    fn past(&self, e: &Edit) -> bool {
        match self.stack.iter().filter(|(f, _, _)| *f == e.file).map(|(_, p, _)| *p).min() {
            Some(p) => p >= e.start + e.new_len,
            None => self.visited[e.file],
        }
    }

    /// Nothing this checkpoint's state depends on is touched by the edit: it read only text before
    /// it (`before`), and so did `mention_after` (`reach`). Where a run may start again after `e`.
    fn unaffected(&self, e: &Edit) -> bool {
        self.before(e) && self.reach.get(e.file).is_none_or(|&r| r <= e.start)
    }

    /// Nothing this checkpoint has read as its position is touched by the edit.
    fn before(&self, e: &Edit) -> bool {
        match self.stack.iter().filter(|(f, _, _)| *f == e.file).map(|(_, p, _)| *p).max() {
            Some(p) => p <= e.start,
            None => !self.visited[e.file],
        }
    }
}

impl<'a> Analyzer<'a> {
    fn state(&self) -> State {
        State {
            scopes: self.scopes.clone(),
            in_body: self.in_body,
            cat_unknown: self.cat_unknown,
            ended_maybe: self.ended_maybe,
            expl: self.expl,
            cat: self.cat.clone(),
            local_pkg_depth: self.local_pkg_depth.clone(),
            cond_depth: self.cond_depth,
            dead: self.dead,
            dead_src: self.dead_src,
            maybe_args: self.maybe_args,
            global_next: self.global_next,
            long_next: self.long_next,
            next_borrowed: self.next_borrowed,
            next_expanded: self.next_expanded,
            after_expandafter: self.after_expandafter,
            mentioned: self.mentioned.clone(),
            odd_defs: self.odd_defs,
            quiet_par: self.quiet_par,
            cur_cmd: self.cur_cmd.clone(),
            env_info: self.env_info.clone(),
            env_only: self.env_only.clone(),
        }
    }

    fn lens(&self) -> Lens {
        let o = &self.out;
        Lens {
            uses: o.uses.len(),
            defs: o.defs.len(),
            marks: o.marks.len(),
            regions: o.regions.len(),
            typed: o.typed.len(),
            loaded: o.loaded.len(),
        }
    }

    /// The state here as a checkpoint. In the preamble the outermost scope's names are first frozen
    /// into a new layer of the base, so that checkpoints share them instead of copying them.
    fn checkpoint(&mut self, anchor: bool) -> Checkpoint {
        self.freeze();
        Checkpoint {
            stack: self.sources.iter().map(|s| (s.file, s.lex.pos, s.lex.line_state())).collect(),
            state: self.state(),
            lens: self.lens(),
            visited: self.visited.clone(),
            reach: self.reach.clone(),
            base: self.base.clone(),
            deferred: self.deferred.clone(),
            anchor,
            used: std::cell::Cell::new(0),
        }
    }

    /// In the preamble, moves the outermost scope's names into a new layer of the base.
    fn freeze(&mut self) {
        if !self.in_body && !(self.scopes[0].cmds.is_empty() && self.scopes[0].envs.is_empty()) {
            let s = &mut self.scopes[0];
            let (cmds, envs) = (std::mem::take(&mut s.cmds), std::mem::take(&mut s.envs));
            let depth = self.base.depth + 1;
            self.base = if depth > 24 {
                // Keep lookups short: fold the layers into one now and then.
                let mut m = self.base.merged();
                m.cmds.extend(cmds);
                m.envs.extend(envs);
                Rc::new(m)
            } else {
                Rc::new(Base { cmds, envs, parent: Some(self.base.clone()), depth })
            };
        }
    }

    /// At the start of a line in the outermost loop, with nothing read ahead: a checkpoint may be taken.
    fn at_checkpoint_place(&self) -> Option<(usize, usize)> {
        if !self.pushback.is_empty() || self.sources.iter().any(|s| !s.after.is_empty()) || (self.in_body && !self.deferred.is_empty()) {
            return None;
        }
        let s = self.sources.last()?;
        s.lex.at_line_start().then_some((s.file, s.lex.pos))
    }

    /// Before looking for a checkpoint place: lines that are whole comments are read past first, so
    /// that the line after them is a place too (`\begin{document}` after a comment line).
    fn skip_comment_lines(&mut self) {
        if self.pushback.is_empty() {
            if let Some(s) = self.sources.last_mut() {
                s.lex.skip_comment_lines();
            }
        }
    }

    /// Takes a checkpoint here if the placement asks for one.
    fn maybe_checkpoint(&mut self, place: &Placement, at: (usize, usize), force_anchor: bool, force: bool) -> Option<Checkpoint> {
        let anchor = force_anchor || self.work - self.last_anchor_step >= place.sparse;
        if anchor || force || self.work - self.last_cp_step >= place.interval(at.0, at.1) {
            self.last_cp_step = self.work;
            if anchor {
                self.last_anchor_step = self.work;
            }
            return Some(self.checkpoint(anchor));
        }
        None
    }

    fn restore(&mut self, c: &Checkpoint) {
        self.sources = c
            .stack
            .iter()
            .map(|&(file, pos, st)| {
                let src: &'a str = &self.project.files[file].1;
                Source { file, lex: Lexer::resume(src, pos.min(src.len()), st), after: vec![] }
            })
            .collect();
        let s = c.state.clone();
        self.scopes = s.scopes;
        self.in_body = s.in_body;
        self.cat_unknown = s.cat_unknown;
        self.ended_maybe = s.ended_maybe;
        self.expl = s.expl;
        self.cat = s.cat;
        self.local_pkg_depth = s.local_pkg_depth;
        self.cond_depth = s.cond_depth;
        self.dead = s.dead;
        self.dead_src = s.dead_src;
        self.maybe_args = s.maybe_args;
        self.global_next = s.global_next;
        self.long_next = s.long_next;
        self.next_borrowed = s.next_borrowed;
        self.next_expanded = s.next_expanded;
        self.after_expandafter = s.after_expandafter;
        self.mentioned = s.mentioned;
        self.odd_defs = s.odd_defs;
        self.scanned.iter_mut().for_each(|r| *r = 0..0);
        self.reach = c.reach.clone();
        self.quiet_par = s.quiet_par;
        self.cur_cmd = s.cur_cmd.clone();
        self.env_info = s.env_info;
        self.env_only = s.env_only;
        self.base = c.base.clone();
        self.body_anchored = c.state.in_body;
        self.visited = c.visited.clone();
        self.pushback.clear();
        self.deferred = c.deferred.clone();
    }

    /// Runs to the end, taking checkpoints; stops early at the first of `old` whose position and
    /// state the run meets, and returns its index.
    fn drive(&mut self, old: &HashMap<(usize, usize), usize>, cands: &[Option<Checkpoint>], cps: &mut Vec<Checkpoint>, place: &Placement, budget: usize) -> Stop {
        // Whether this run's base equals the base of an old checkpoint, by the old base's address.
        let mut same_base: Vec<(*const Base, Rc<Base>, bool)> = vec![];
        let start = self.work;
        loop {
            self.skip_comment_lines();
            if let Some(key) = self.at_checkpoint_place() {
                let hit = old.get(&key).and_then(|&i| cands[i].as_ref().map(|c| (i, c)));
                if let Some((i, c)) = hit {
                    if !self.in_body {
                        // Compare like with like: the old checkpoint froze its names here too.
                        self.freeze();
                    }
                    if c.stack.len() == self.sources.len()
                        && c.stack.iter().zip(&self.sources).all(|(a, b)| a.0 == b.file && a.1 == b.lex.pos && a.2 == b.lex.line_state())
                        && c.visited == self.visited
                        && c.deferred == self.deferred
                        && c.state == self.state()
                        && {
                            let p = Rc::as_ptr(&self.base);
                            match same_base.iter().find(|(q, b, _)| *q == p && Rc::ptr_eq(b, &c.base)) {
                                Some(&(_, _, r)) => r,
                                None => {
                                    let r = Base::same(&self.base, &c.base);
                                    same_base.push((p, c.base.clone(), r));
                                    r
                                }
                            }
                        }
                    {
                        return Stop::Rejoin(i);
                    }
                }
                // Before \begin{document} always: a preamble edit that changes nothing rejoins there,
                // before the body's names are worked out again. And at the first line of the body,
                // so that no body edit resumes in the preamble.
                let first_in_body = self.in_body && !self.body_anchored;
                self.body_anchored |= self.in_body;
                let before_body = first_in_body || (!self.in_body && self.project.files[key.0].1[key.1..].trim_start().starts_with("\\begin{document}"));
                if self.work - start >= budget && hit.is_none() {
                    let c = self.checkpoint(false);
                    cps.push(c.clone());
                    return Stop::Budget(c);
                }
                // Working out the body's names at \begin{document} costs more than a budget (about
                // 100 ms): a limited run that got here stops before it, unless it started here.
                if budget != usize::MAX && before_body && !self.in_body && self.work > start {
                    self.last_cp_step = self.work;
                    self.last_anchor_step = self.work;
                    let c = self.checkpoint(true);
                    cps.push(c.clone());
                    return Stop::Budget(c);
                }
                if let Some(c) = self.maybe_checkpoint(place, key, before_body, hit.is_some()) {
                    cps.push(c);
                }
            }
            if !self.step() {
                return Stop::End;
            }
        }
    }
}

/// Why `drive` stopped.
enum Stop {
    End,
    /// It met the state of this old checkpoint.
    Rejoin(usize),
    /// Its budget ran out here.
    Budget(Checkpoint),
}

/// Where a checkpoint of run `a` differs from the checkpoint of `b` at the same place (for tests): a
/// description, or `None` when none does. Both runs are of the same text.
#[cfg(test)]
pub fn checkpoint_diff(a: &Run, b: &Run) -> Option<String> {
    let mut seen: HashSet<(*const Base, *const Base)> = HashSet::new();
    for (i, x) in a.checkpoints.iter().enumerate() {
        // The two runs need not stop at the same places: compare where both did.
        let Some(y) = b.checkpoints.iter().find(|y| y.stack == x.stack) else { continue };
        if x.state != y.state {
            let what = if x.state.scopes != y.state.scopes { "scopes" } else if x.state.cur_cmd != y.state.cur_cmd { "cur_cmd" } else if x.state.env_info != y.state.env_info { "env_info" } else { "flags" };
            return Some(format!("checkpoint {i} at {:?}: {what} differ", x.stack));
        }
        if x.lens != y.lens {
            return Some(format!("checkpoint {i} at {:?}: lens {:?} vs {:?}", x.stack, x.lens, y.lens));
        }
        for env in [false, true] {
            if Rc::ptr_eq(&x.base, &y.base) || seen.contains(&(Rc::as_ptr(&x.base), Rc::as_ptr(&y.base))) {
                break;
            }
            let (fx, fy) = (x.base.view(env), y.base.view(env));
            if fx != fy {
                let mut names: Vec<&str> = fx.keys().chain(fy.keys()).copied().filter(|n| fx.get(n) != fy.get(n)).collect();
                names.sort();
                names.dedup();
                let n = names[0];
                return Some(format!("checkpoint {i} at {:?}: base differs in {} names, first {n}: {:?} vs {:?}", x.stack, names.len(), fx.get(n), fy.get(n)));
            }
        }
        seen.insert((Rc::as_ptr(&x.base), Rc::as_ptr(&y.base)));
        if x.deferred.len() != y.deferred.len() {
            return Some(format!("checkpoint {i} at {:?}: deferred differ", x.stack));
        }
    }
    None
}

/// One line per checkpoint (for tests): where, and whether in the body.
#[cfg(test)]
pub fn checkpoint_lines(r: &Run) -> Vec<String> {
    r.checkpoints.iter().map(|c| format!("{:?} body {}", c.at(), c.state.in_body)).collect()
}

/// Analyses the project from the start of `main`, taking checkpoints where `place` says.
#[cfg(test)]
pub fn run_full(project: &Project, db: &Db, main: usize) -> Run {
    run_full_at(project, db, main, &Placement::default())
}

/// `run_full` with a placement of checkpoints.
pub fn run_full_at(project: &Project, db: &Db, main: usize, place: &Placement) -> Run {
    let mut a = Analyzer::new(project, db);
    a.start(main);
    let mut cps = vec![];
    a.drive(&HashMap::new(), &[], &mut cps, place, usize::MAX);
    Run { checkpoint_count: cps.len(), checkpoints: cps, resumed_at: None, rejoined_at: None, steps: a.steps, body: a.in_body, analysis: a.out, pending: None }
}

/// Analyses `project`, which is the project of `prev` after `edit`, reusing what `prev` found.
/// The result equals `run_full` on the new text.
#[cfg(test)]
pub fn run_edit(prev: Run, project: &Project, db: &Db, main: usize, edit: Edit) -> Run {
    run_edit_at(prev, project, db, main, edit, &Placement::default(), 0, usize::MAX)
}

/// What an earlier run found after the place a newer run resumed at: if the newer run meets one of
/// these checkpoints in the same state, the rest of the old results hold from there.
pub struct Tail {
    /// The old checkpoints after the resume point, in the current text; `None`: not one to rejoin at
    /// (it read text that changed since).
    cps: Vec<Option<Checkpoint>>,
    /// The old run's lengths where the vectors below start.
    l: Lens,
    uses: Vec<Use>,
    defs: Vec<DefRec>,
    marks: Vec<Mark>,
    regions: Vec<Region>,
    typed: Vec<(usize, Range<usize>)>,
    loaded: Vec<String>,
    /// The old run reached `\begin{document}`.
    body: bool,
}

/// A run that stopped before the end to stay within its budget: the text from `resume` on is not
/// analysed yet. The run's analysis and checkpoints hold everything before it.
pub struct Unfinished {
    resume: Checkpoint,
    tail: Tail,
}

impl Tail {
    /// The tail as it reads after `e`: results move with the text, and checkpoints that read the
    /// edited text are no longer ones to rejoin at.
    fn moved(&mut self, e: &Edit) {
        let mut bases = vec![];
        for c in self.cps.iter_mut() {
            let past = c.as_ref().is_some_and(|c| c.past(e));
            *c = if past { c.as_ref().and_then(|c| c.moved(e, &mut bases)) } else { None };
        }
        for u in &mut self.uses {
            shift(u.file, &mut u.span, e);
        }
        for d in &mut self.defs {
            shift(d.file, &mut d.span, e);
        }
        for m in &mut self.marks {
            shift(m.file, &mut m.span, e);
        }
        for r in &mut self.regions {
            shift(r.file, &mut r.span, e);
        }
        for (f, span) in &mut self.typed {
            shift(*f, span, e);
        }
    }
}

impl Run {
    /// The run stopped before the end of the text (see `Unfinished`).
    pub fn pending(&self) -> bool {
        self.pending.is_some()
    }

    /// The marks as they stand without finishing the run: this run's, then the earlier run's for
    /// the text not read again yet (moved with the edits since). For answers that may lag behind
    /// an edit being analysed (completion); reports wait for the finished run.
    pub fn marks_now(&self) -> Vec<&Mark> {
        let mut v: Vec<&Mark> = self.analysis.marks.iter().collect();
        if let Some(p) = &self.pending {
            v.extend(p.tail.marks.iter().filter(|m| p.resume.before(&Edit { file: m.file, start: m.span.start, old_len: 0, new_len: 0 })));
        }
        v
    }

    /// The definitions as they stand without finishing the run, as `marks_now` gives the marks.
    pub fn defs_now(&self) -> Vec<&DefRec> {
        let mut v: Vec<&DefRec> = self.analysis.defs.iter().collect();
        if let Some(p) = &self.pending {
            v.extend(p.tail.defs.iter().filter(|d| p.resume.before(&Edit { file: d.file, start: d.span.start, old_len: 0, new_len: 0 })));
        }
        v
    }
}

/// `run_edit` with a placement of checkpoints for the new stretch, a budget of work after which the
/// run stops at the next checkpoint place (`continue_run` goes on), and `now` to stamp the
/// checkpoints it starts from and rejoins at as used.
#[allow(clippy::too_many_arguments)]
pub fn run_edit_at(prev: Run, project: &Project, db: &Db, main: usize, edit: Edit, place: &Placement, now: u64, budget: usize) -> Run {
    let Run { mut analysis, mut checkpoints, pending, steps, body, .. } = prev;
    let (resume_i, tail) = match pending {
        Some(p) => {
            let Unfinished { resume, mut tail } = *p;
            tail.moved(&edit);
            if resume.unaffected(&edit) {
                // The edit lies in text not analysed yet: go on from where the run stopped.
                let run = Run { checkpoint_count: checkpoints.len(), analysis, checkpoints, resumed_at: None, rejoined_at: None, steps, body, pending: Some(Box::new(Unfinished { resume, tail })) };
                return continue_run(run, project, db, main, place, now, budget);
            }
            let Some(ri) = checkpoints.iter().rposition(|c| c.unaffected(&edit)) else {
                return run_full_budget(project, db, main, place, budget);
            };
            (ri, tail)
        }
        None => {
            let Some(ri) = checkpoints.iter().rposition(|c| c.unaffected(&edit)) else {
                return run_full_budget(project, db, main, place, budget);
            };
            let l = checkpoints[ri].lens;
            let tail_cps = checkpoints.split_off(ri + 1);
            let mut tail = Tail {
                cps: tail_cps.into_iter().map(Some).collect(),
                l,
                uses: analysis.uses.split_off(l.uses),
                defs: analysis.defs.split_off(l.defs),
                marks: analysis.marks.split_off(l.marks),
                regions: analysis.regions.split_off(l.regions),
                typed: analysis.typed.split_off(l.typed),
                loaded: analysis.loaded.split_off(l.loaded),
                body,
            };
            tail.moved(&edit);
            (ri, tail)
        }
    };
    // Back to the checkpoint before the edit: the results and checkpoints before it hold.
    checkpoints.truncate(resume_i + 1);
    let resume = checkpoints[resume_i].clone();
    checkpoints[resume_i].used.set(now);
    let l = resume.lens;
    analysis.uses.truncate(l.uses);
    analysis.defs.truncate(l.defs);
    analysis.marks.truncate(l.marks);
    analysis.regions.truncate(l.regions);
    analysis.typed.truncate(l.typed);
    analysis.loaded.truncate(l.loaded);
    let resumed_at = Some(resume.at());
    let run = Run { checkpoint_count: checkpoints.len(), analysis, checkpoints, resumed_at, rejoined_at: None, steps: 0, body: tail.body, pending: Some(Box::new(Unfinished { resume, tail })) };
    continue_run(run, project, db, main, place, now, budget)
}

fn run_full_budget(project: &Project, db: &Db, main: usize, place: &Placement, budget: usize) -> Run {
    if budget == usize::MAX {
        return run_full_at(project, db, main, place);
    }
    // A run from the start that may stop: the same as a resumed run with nothing to rejoin.
    let mut a = Analyzer::new(project, db);
    a.start(main);
    let mut cps = vec![];
    let stop = a.drive(&HashMap::new(), &[], &mut cps, place, budget);
    finish(a, cps, stop, None, 0, None)
}

/// Goes on with a run that stopped before the end, for at most about `budget` work.
#[allow(clippy::too_many_arguments)]
pub fn continue_run(run: Run, project: &Project, db: &Db, main: usize, place: &Placement, now: u64, budget: usize) -> Run {
    let Run { analysis, checkpoints, pending, steps, resumed_at, .. } = run;
    let Some(p) = pending else {
        return Run { checkpoint_count: checkpoints.len(), analysis, checkpoints, pending: None, steps, resumed_at, rejoined_at: None, body: true };
    };
    let Unfinished { resume, tail } = *p;
    let mut index: HashMap<(usize, usize), usize> = HashMap::new();
    for (i, c) in tail.cps.iter().enumerate() {
        if let Some(c) = c {
            index.entry(c.at()).or_insert(i);
        }
    }
    let mut a = Analyzer::bare(project, db);
    a.main = main;
    a.out = analysis;
    a.restore(&resume);
    let mut cps = checkpoints;
    let stop = a.drive(&index, &tail.cps, &mut cps, place, budget);
    finish(a, cps, stop, Some(tail), steps, resumed_at.or(Some(resume.at()))).with_used(now)
}

impl Run {
    /// The analysis holds at `offset` of `file`: the run is finished, or stopped after reading past it.
    pub fn holds_at(&self, file: usize, offset: usize) -> bool {
        self.pending.as_ref().is_none_or(|p| !p.resume.before(&Edit { file, start: offset, old_len: 0, new_len: 0 }))
    }

    fn with_used(self, now: u64) -> Run {
        if let Some(p) = &self.pending {
            p.resume.used.set(now);
        }
        self
    }
}

/// The run after `drive` stopped: rejoined (splice the old results), out of budget (pending), or at
/// the end.
fn finish(mut a: Analyzer, mut cps: Vec<Checkpoint>, stop: Stop, tail: Option<Tail>, steps: usize, resumed_at: Option<(usize, usize)>) -> Run {
    let steps = steps + a.steps;
    let mut rejoined_at = None;
    let mut pending = None;
    let mut body = a.in_body;
    match (stop, tail) {
        (Stop::Budget(c), Some(tail)) => pending = Some(Box::new(Unfinished { resume: c, tail })),
        (Stop::Budget(c), None) => {
            let empty = Tail { cps: vec![], l: Lens::default(), uses: vec![], defs: vec![], marks: vec![], regions: vec![], typed: vec![], loaded: vec![], body: false };
            pending = Some(Box::new(Unfinished { resume: c, tail: empty }));
        }
        (Stop::Rejoin(i), Some(mut t)) => {
            rejoined_at = a.sources.last().map(|s| (s.file, s.lex.pos));
            let at_cp = t.cps[i].take().unwrap();
            let at = at_cp.lens;
            let now_l = a.lens();
            macro_rules! splice {
                ($t:ident, $f:ident, $lf:ident) => {{
                    let mut rest = t.$t.split_off(at.$lf - t.l.$lf);
                    a.out.$f.append(&mut rest);
                }};
            }
            splice!(uses, uses, uses);
            splice!(defs, defs, defs);
            splice!(marks, marks, marks);
            splice!(regions, regions, regions);
            splice!(typed, typed, typed);
            splice!(loaded, loaded, loaded);
            body = t.body;
            let mut rest: Vec<Checkpoint> = t.cps.into_iter().skip(i + 1).flatten().collect();
            for c in &mut rest {
                // Checkpoints after the rejoin all lie after every edit since the old run.
                c.lens = c.lens.plus(now_l, at);
            }
            let mut at_cp = at_cp;
            at_cp.lens = at_cp.lens.plus(now_l, at);
            cps.push(at_cp);
            cps.extend(rest);
        }
        (Stop::Rejoin(_), None) | (Stop::End, _) => {}
    }
    Run { checkpoint_count: cps.len(), checkpoints: cps, resumed_at, rejoined_at, steps, analysis: a.out, body, pending }
}

/// The analyzer's knowledge at one position of a file, for completion, hover and go to definition.
pub struct Probe<'a> {
    a: Analyzer<'a>,
    /// Checkpoints taken on the way, to go right after `from` in the run's list (`None`: first).
    pub taken: Vec<Checkpoint>,
    pub from: Option<usize>,
    pub steps: usize,
}

/// The state just before `offset` of `file` is read. Starts from the last checkpoint of `run` taken
/// before that position is first read.
pub fn probe<'a>(run: &Run, project: &'a Project, db: &'a Db, main: usize, file: usize, offset: usize) -> Probe<'a> {
    probe_at(run, project, db, main, file, offset, None, 0)
}

/// `probe`, also taking checkpoints on the way where `place` says (in `Probe::taken`), and
/// stamping the checkpoint it starts from as used at `now`.
#[allow(clippy::too_many_arguments)]
pub fn probe_at<'a>(run: &Run, project: &'a Project, db: &'a Db, main: usize, file: usize, offset: usize, place: Option<&Placement>, now: u64) -> Probe<'a> {
    let e = Edit { file, start: offset, old_len: 0, new_len: 0 };
    let from = run.checkpoints.iter().rposition(|c| c.before(&e));
    let (mut a, l0, cl) = match from {
        Some(i) => {
            let c = &run.checkpoints[i];
            c.used.set(now);
            let mut a = Analyzer::bare(project, db);
            a.main = main;
            // Loading a package twice is skipped: the run so far knows which are loaded.
            a.out.loaded = run.analysis.loaded[..c.lens.loaded.min(run.analysis.loaded.len())].to_vec();
            a.restore(c);
            a.last_cp_step = 0;
            a.last_anchor_step = 0;
            let l0 = a.lens();
            (a, l0, c.lens)
        }
        None => {
            let mut a = Analyzer::new(project, db);
            a.start(main);
            (a, Lens::default(), Lens::default())
        }
    };
    a.halt_at = Some((file, offset));
    let mut taken = vec![];
    loop {
        if let Some(place) = place {
            if let Some(at) = a.at_checkpoint_place() {
                if a.work > 0 && !(at.0 == file && at.1 >= offset) {
                    // A probe adds only dense checkpoints: the run's own lattice stays as it is.
                    let iv = place.interval(at.0, at.1);
                    if iv < place.sparse && a.work - a.last_cp_step >= iv {
                        a.last_cp_step = a.work;
                        let mut c = a.checkpoint(false);
                        c.lens = cl.plus(c.lens, l0);
                        c.used.set(now);
                        taken.push(c);
                    }
                }
            }
        }
        if !a.step() {
            break;
        }
    }
    let steps = a.steps;
    Probe { a, taken, from, steps }
}

impl<'a> Probe<'a> {
    /// The position was reached (false: the file is not read from the main file before its end).
    pub fn reached(&self) -> bool {
        self.a.halted
    }
    pub fn lookup(&self, name: &str, env: bool) -> Option<&Def> {
        self.a.lookup(name, env)
    }
    pub fn in_body(&self) -> bool {
        self.a.in_body
    }
    /// The environments around the position, outermost first.
    pub fn envs(&self) -> Vec<String> {
        self.a.scopes.iter().filter_map(|s| match &s.kind {
            GroupKind::Env(e) => Some(e.clone()),
            _ => None,
        }).collect()
    }
    /// Every visible command (or environment) whose name starts with `prefix`, innermost definition first.
    pub fn names<'b>(&'b self, prefix: &str, env: bool) -> Vec<(&'b String, &'b Def)> {
        let mut seen = std::collections::HashSet::new();
        let mut out = vec![];
        let a = &self.a;
        let mut take = |n: &'b String, d: &'b Def| {
            if n.starts_with(prefix) && seen.insert(n) && in_force(d, &a.scopes) {
                out.push((n, d));
            }
        };
        for s in a.scopes.iter().rev() {
            for (n, d) in if env { &s.envs } else { &s.cmds } {
                take(n, d);
            }
        }
        a.base.each(env, &mut take);
        out
    }
}

/// Does a character token of category `c` belong to a file name read without braces?
fn name_char(c: Cat) -> bool {
    matches!(c, Cat::Letter | Cat::Other | Cat::MathShift | Cat::AlignTab | Cat::Param | Cat::Superscript | Cat::Subscript)
}

#[cfg(test)]
mod project_file_tests {
    use super::*;

    const LATEX: &str = r#"
[package]
name = "latex"
complete = true
[cmd.newcommand]
args = "s m:cs o:number o:code m:code"
effect = ["cmd #2 nargs=#3 default=#4 body=#5 local=1"]
[cmd.newenvironment]
args = "s m:envname o:number o:code m:code m:code"
effect = ["env #2 nargs=#3 default=#4 begin=#5 local=1"]
[cmd.usepackage]
args = "o:keys=options m:package o"
effect = ["load #2 options=#1"]
[cmd.RequirePackage]
args = "o:keys=options m:package o"
effect = ["load #2 options=#1"]
[cmd.documentclass]
args = "o:keys=options m:package o"
effect = ["class #2 options=#1"]
[cmd.input]
args = "m:input-file"
effect = ["input #1"]
[cmd.include]
args = "m:file"
effect = ["input #1"]
[cmd.section]
args = "s o m"
pure = true
[cmd.textbf]
args = "m"
pure = true
[cmd.fontname]
args = ""
pure = true
[cmd.url]
args = "m:verbatim"
pure = true
[env.document]
"#;

    fn run(files: &[(&str, &str)]) -> Analysis {
        let latex = crate::contract::parse_toml(LATEX).unwrap();
        let db = Db { contracts: [("latex".to_string(), latex)].into_iter().collect() };
        let project = Project { files: files.iter().map(|(p, t)| (p.to_string(), t.to_string())).collect() };
        Analyzer::new(&project, &db).run(0)
    }

    /// A group runs across blank lines (a `\long` argument), hides what escapes and comments hold,
    /// and a group that starts inside another ends inside it (`mention_after`'s scan bound).
    #[test]
    fn group_end_reads_an_argument_as_tex_does() {
        let end = |t: &str| group_end(t.as_bytes(), 0, t.as_bytes()[0]);
        assert_eq!(end("{x\n\ny}{figure}"), 6);
        assert_eq!(end("{a\\}b % }\n}c"), 11);
        assert_eq!(end("[a{]}b]c"), 7);
        assert_eq!(end("[a}b]"), 2);
        assert_eq!(end("{a{b"), 4);
        for t in ["{a[b{c}]d}e", "[a{b]c}[d]e]f", "{x[y}z]", "[{a}[b]c]"] {
            let b = t.as_bytes();
            let outer = group_end(b, 0, b[0]);
            for i in 1..outer {
                if matches!(b[i], b'{' | b'[') {
                    assert!(group_end(b, i, b[i]) <= outer, "{t} at {i}");
                }
            }
        }
    }

    /// The token \usepackage looked at for its trailing [...] comes after the package's text, as in
    /// TeX: the package file is read first, then the rest of the main file.
    #[test]
    fn local_package_is_read_before_the_token_after_usepackage() {
        let main = "\\documentclass{article}\n\\usepackage{mymacros}\n\\begin{document}\n\\mine{x} \\section{A}\n\\end{document}\n";
        let sty = "\\newcommand{\\mine}[1]{\\textbf{#1}}\n\\newcommand{\\my@helper}{x}\n";
        let a = run(&[("main.tex", main), ("mymacros.sty", sty)]);
        let mine: Vec<_> = a.uses.iter().filter(|u| u.name == "mine").collect();
        assert_eq!(mine.len(), 1);
        assert!(mine[0].in_body && matches!(mine[0].status, Status::Defined(_)), "{:?}", mine[0].status);
        assert!(a.uses.iter().any(|u| u.name == "section" && u.in_body));
    }

    /// The same with a local class and with the package as the last line before the body, where
    /// the token looked at is \usepackage of the next line.
    #[test]
    fn local_class_and_two_local_packages() {
        let main = "\\documentclass{mycls}\n\\usepackage{a}\n\\usepackage{b}\n\\begin{document}\n\\fromcls \\froma \\fromb\n\\end{document}\n";
        let a = run(&[
            ("main.tex", main),
            ("mycls.cls", "\\newcommand{\\fromcls}{c}\n"),
            ("a.sty", "\\newcommand{\\froma}{a}\n"),
            ("b.sty", "\\newcommand{\\fromb}{b}\n"),
        ]);
        for n in ["fromcls", "froma", "fromb"] {
            let u = a.uses.iter().find(|u| u.name == n).unwrap_or_else(|| panic!("no use of {n}"));
            assert!(u.in_body && matches!(u.status, Status::Defined(_)), "{n}: {:?} body={}", u.status, u.in_body);
        }
    }

    /// A local package that loads another local package and then defines more, followed by an
    /// \input in the main file: everything the files define exists in the body.
    #[test]
    fn nested_local_packages_and_input_after() {
        let main = "\\documentclass{article}\n\\usepackage{outer}\n\\input{defs}\n\\begin{document}\n\\fromouter \\frominner \\fromafter \\fromdefs\n\\end{document}\n";
        let a = run(&[
            ("main.tex", main),
            ("outer.sty", "\\newcommand{\\fromouter}{o}\n\\RequirePackage{inner}\n\\newcommand{\\fromafter}{a}\n"),
            ("inner.sty", "\\newcommand{\\frominner}{i}\n"),
            ("defs.tex", "\\newcommand{\\fromdefs}{d}\n"),
        ]);
        for n in ["fromouter", "frominner", "fromafter", "fromdefs"] {
            let u = a.uses.iter().find(|u| u.name == n).unwrap_or_else(|| panic!("no use of {n}"));
            assert!(u.in_body && matches!(u.status, Status::Defined(_)), "{n}: {:?} body={}", u.status, u.in_body);
        }
    }

    /// \newenvironment with a default for its first argument makes that argument optional: the
    /// token after \begin{pf} (here \begin of the next environment) is not read as the argument.
    #[test]
    fn environment_with_default_has_an_optional_first_argument() {
        let main = "\\documentclass{article}\n\\newenvironment{pf}[1][Proof]{#1}{}\n\\begin{document}\n\\begin{pf}\\begin{pf}[x]A\\end{pf}\\end{pf}\n\\end{document}\n";
        let a = run(&[("main.tex", main)]);
        assert_eq!(a.uses.iter().filter(|u| u.env && u.name == "pf").count(), 2);
    }

    /// File names are paths from the main file's folder, matched exactly; `.tex` is tried first.
    #[test]
    fn find_resolves_from_the_main_files_folder_exactly() {
        let names = ["paper/main.tex", "paper/sections/intro.tex", "other/sections/intro.tex", "paper/data", "paper/data.tex", "paper/mine.sty", "lib/deep.sty"];
        let p = Project { files: names.iter().map(|n| (n.to_string(), String::new())).collect() };
        assert_eq!(p.find(0, "sections/intro"), Some(1));
        assert_eq!(p.find(0, " ./sections/intro.tex "), Some(1));
        assert_eq!(p.find(0, "../other/sections/intro"), Some(2));
        assert_eq!(p.find(0, "intro"), None);
        assert_eq!(p.find(0, "data"), Some(4));
        assert_eq!(p.find(0, "mine.sty"), Some(5));
        assert_eq!(p.find(0, "deep.sty"), None);
        for n in ["", "sections/", "/paper/main", "../../x"] {
            assert_eq!(p.find(0, n), None, "{n:?}");
        }
    }

    /// An \input in a file of a subfolder is read from the main file's folder, as the engine does:
    /// a name that only matches from the subfolder is not found.
    #[test]
    fn input_from_a_subfolder_file_is_relative_to_the_main_file() {
        let main = "\\documentclass{article}\n\\input{parts/a}\n\\begin{document}\n\\fromb \\fromc\n\\end{document}\n";
        let a = run(&[
            ("main.tex", main),
            ("parts/a.tex", "\\input{parts/b}\n\\input{c}\n"),
            ("parts/b.tex", "\\newcommand{\\fromb}{b}\n"),
            ("parts/c.tex", "\\newcommand{\\fromc}{c}\n"),
        ]);
        let b = a.uses.iter().find(|u| u.name == "fromb").unwrap();
        assert!(matches!(b.status, Status::Defined(_)), "{:?}", b.status);
        let c = a.uses.iter().find(|u| u.name == "fromc").unwrap();
        assert_eq!(c.status, Status::Undefined);
    }

    /// A file input while it is being read (review 2026-12-11, product 1: `\input{a}\input{a}` in
    /// a.tex was read 2^20 times) is not read again: the engine may stop ("TeX capacity exceeded")
    /// or go on in a way we do not follow, so any citation key may be defined there. What came
    /// before is kept, and the reading goes on after it.
    #[test]
    fn a_file_input_again_while_read_is_not_read() {
        let latex = crate::contract::parse_toml(LATEX).unwrap();
        let db = Db { contracts: [("latex".to_string(), latex)].into_iter().collect() };
        let main = "\\documentclass{article}\n\\input{a}\n\\begin{document}\n\\froma \\nope\n\\input{main}\n\\end{document}\n";
        let project = Project { files: [("main.tex", main), ("a.tex", "\\newcommand{\\froma}{a}\n\\input{a}\\input{a}\n")].iter().map(|(p, t)| (p.to_string(), t.to_string())).collect() };
        let run = run_full(&project, &db, 0);
        assert!(run.steps < 1000, "{} steps", run.steps);
        let a = &run.analysis;
        assert!(matches!(a.uses.iter().find(|u| u.name == "froma").unwrap().status, Status::Defined(_)));
        assert_eq!(a.uses.iter().find(|u| u.name == "nope").unwrap().status, Status::Undefined);
        assert_eq!(a.marks.iter().filter(|m| m.kind == MarkKind::Def(Ns::Cite) && m.name == "#").count(), 3);
    }

    /// Groups nested deeper than the engine allows (255) stop the run past 1000 (review 2026-12-11, product 4: the cost of a token grows with the depth, 100,000 nested
    /// braces took 22 s).
    #[test]
    fn groups_nested_too_deep_stop_the_run() {
        let n = 100_000;
        let main = format!("\\documentclass{{article}}\n\\begin{{document}}\n{}\\nope{}\n\\end{{document}}\n", "{".repeat(n), "}".repeat(n));
        let t = std::time::Instant::now();
        let a = run(&[("main.tex", &main)]);
        assert!(t.elapsed().as_secs() < 2, "{:?}", t.elapsed());
        assert!(a.marks.iter().any(|m| m.kind == MarkKind::Def(Ns::Cite) && m.name == "#"));
        assert!(a.uses.iter().all(|u| u.name != "nope"));
    }

    /// The work of one run is capped (review 2026-12-11, product 1): past 5,000,000 steps (here a
    /// tree of distinct files, each input twice by the one above, 256 reads of a 20,000-token leaf)
    /// the run stops, and any citation key or label may be defined in what is left.
    #[test]
    fn a_run_stops_after_its_steps() {
        let mut files = vec![];
        for k in 1..9 {
            files.push((format!("f{k}.tex"), format!("\\input{{f{0}}}\\input{{f{0}}}\n", k + 1)));
        }
        files.push(("f9.tex".into(), "x ".repeat(10_000)));
        let steps = stopped(files);
        assert!(steps > MAX_STEPS, "{steps}");
    }

    /// The files one run reads are capped too (fix check of 2026-12-11: a tree of 12 files, each
    /// input four times by the one above, filled the product's 1 GiB of memory within the step
    /// cap): the run stops at the 1001st.
    #[test]
    fn a_run_stops_after_its_file_reads() {
        let mut files = vec![];
        for k in 1..12 {
            files.push((format!("f{k}.tex"), format!("\\input{{f{}}}", k + 1).repeat(4)));
        }
        files.push(("f12.tex".into(), "z\n".into()));
        let t = std::time::Instant::now();
        let steps = stopped(files);
        assert!(t.elapsed().as_secs() < 2, "{:?}", t.elapsed());
        assert!(steps < MAX_STEPS, "{steps}");
    }

    /// Runs main.tex, which inputs f1 in its preamble and uses `\nope` in its body, with `files`;
    /// asserts that any citation key or label may be defined in what is not read and that `\nope`
    /// is not read, and returns the steps the run took.
    fn stopped(files: Vec<(String, String)>) -> usize {
        let latex = crate::contract::parse_toml(LATEX).unwrap();
        let db = Db { contracts: [("latex".to_string(), latex)].into_iter().collect() };
        let main = ("main.tex".to_string(), "\\documentclass{article}\n\\input{f1}\n\\begin{document}\n\\nope\n\\end{document}\n".to_string());
        let project = Project { files: std::iter::once(main).chain(files).collect() };
        let run = run_full(&project, &db, 0);
        for ns in [Ns::Cite, Ns::Label] {
            assert!(run.analysis.marks.iter().any(|m| m.kind == MarkKind::Def(ns) && m.name == "#"), "{ns:?}");
        }
        assert!(run.analysis.uses.iter().all(|u| u.name != "nope"));
        run.steps
    }

    /// \input without braces reads the file name up to a space, as the engine does; \include
    /// without braces takes one character as its argument. A name ended by a command is not known.
    #[test]
    fn input_without_braces_reads_the_whole_name() {
        let main = "\\documentclass{article}\n\\input parts/defs \\input parts/more\n\\include ab\n\\input parts/defs\\relax\n\\begin{document}\n\\fromdefs \\frommore \\later\n\\end{document}\n";
        let a = run(&[
            ("main.tex", main),
            ("parts/defs.tex", "\\newcommand{\\fromdefs}{d}\n"),
            ("parts/more.tex", "\\newcommand{\\frommore}{m}\n"),
            ("a.tex", ""),
            ("ab.tex", "\\newcommand{\\later}{x}\n"),
        ]);
        for n in ["fromdefs", "frommore"] {
            let u = a.uses.iter().find(|u| u.name == n).unwrap();
            assert!(matches!(u.status, Status::Defined(_)), "{n}: {:?}", u.status);
        }
        let later = a.uses.iter().find(|u| u.name == "later").unwrap();
        assert_eq!(later.status, Status::Undefined, "the name ended by \\relax is not known");
    }

    /// `\font\x=…` and `\chardef\x=…` define `\x`; `\fontname\font` defines nothing.
    #[test]
    fn shorthand_definitions_define_their_name() {
        let main = "\\documentclass{article}\n\\font\\hv = phvb at 8pt\n\\chardef\\ch=`a\n\\countdef\\cnt=10\n\\begin{document}\n{\\hv x}\\ch\\cnt=1 \\fontname\\font\\textbf{y}\n\\end{document}\n";
        let a = run(&[("main.tex", main)]);
        for n in ["hv", "ch", "cnt"] {
            let u = a.uses.iter().find(|u| u.name == n && u.in_body).unwrap_or_else(|| panic!("no use of {n}"));
            assert!(matches!(u.status, Status::Defined(_)), "{n}: {:?}", u.status);
        }
        let defined: Vec<&str> = a.defs.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(defined, ["hv", "ch", "cnt"], "\\textbf after \\fontname\\font is run, not defined");
    }

    /// `\font\x{cmr10}` (a braced font name) defines `\x`, as both engines do.
    #[test]
    fn font_with_a_braced_name_defines_it() {
        let main = "\\documentclass{article}\n\\font\\hv{cmr10}\n\\begin{document}\n{\\hv x}\n\\end{document}\n";
        let a = run(&[("main.tex", main)]);
        let u = a.uses.iter().find(|u| u.name == "hv" && u.in_body).unwrap();
        assert!(matches!(u.status, Status::Defined(_)), "{:?}", u.status);
        assert_eq!(a.defs.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), ["hv"]);
    }

    /// `\usepackage{a,b}` reads a.sty, then b.sty, then what follows: b uses what a defines, and
    /// @ stays a letter in b after a ends.
    #[test]
    fn a_list_of_local_packages_is_read_in_order() {
        let main = "\\documentclass{article}\n\\usepackage{a,b}\n\\begin{document}\n\\froma \\fromb\n\\end{document}\n";
        let a = run(&[
            ("main.tex", main),
            ("a.sty", "\\newcommand{\\froma}{a}\n"),
            ("b.sty", "\\newcommand{\\b@x}{\\froma}\n\\b@x\n\\newcommand{\\fromb}{\\b@x}\n"),
        ]);
        for u in &a.uses {
            assert!(matches!(u.status, Status::Defined(_)), "{}: {:?}", u.name, u.status);
        }
        assert!(a.uses.iter().any(|u| u.name == "fromb" && u.in_body));
    }

    /// An unbraced `\input` name takes `_` and the other non-brace character categories, and is
    /// found from the main file even when it ends the main file with no final newline.
    #[test]
    fn input_without_braces_at_the_end_of_the_main_file() {
        let main = "\\documentclass{article}\n\\input my_defs\n\\begin{document}\n\\fromdefs\n\\input parts/tail";
        let a = run(&[
            ("main.tex", main),
            ("my_defs.tex", "\\newcommand{\\fromdefs}{d}\n"),
            ("parts/tail.tex", "\\end{document}\n"),
        ]);
        let u = a.uses.iter().find(|u| u.name == "fromdefs").unwrap();
        assert!(matches!(u.status, Status::Defined(_)), "{:?}", u.status);
    }

    /// An argument run in place with no group: what is opened in its braces stays open with its
    /// local names, and an end in its braces ends what was opened before them (LuaLaTeX accepts
    /// both documents).
    #[test]
    fn environments_across_argument_braces() {
        let pre = "\\documentclass{article}\n\\newcommand{\\keep}[1]{#1}\n\\newenvironment{x}{}{}\n\\begin{document}\n";
        for body in ["\\keep{\\begin{x}\\newcommand{\\inx}{}} \\inx \\end{x}", "\\begin{x}\\keep{\\end{x}}", "{\\begin{x}\\keep{\\end{x}}}"] {
            let a = run(&[("main.tex", &format!("{pre}{body}\n\\end{{document}}\n"))]);
            assert!(a.uses.iter().all(|u| !matches!(u.status, Status::Undefined)), "{body}");
        }
    }

    /// A verbatim argument read from the source keeps `%` and `#` as text, as hyperref's `\url`
    /// reads it; one already read as tokens (inside another argument) keeps its tokens.
    #[test]
    fn verbatim_argument_is_read_raw() {
        let main = "\\documentclass{article}\n\\begin{document}\n\\url{http://a.b/{c}#d%20e} \\zzz\n\\textbf{\\url{x}}\n\\end{document}\n";
        let a = run(&[("main.tex", main)]);
        assert!(a.uses.iter().any(|u| u.name == "zzz" && matches!(u.status, Status::Undefined)));
    }
}

#[cfg(test)]
mod arg_tests {
    use super::*;

    /// The names a one-file paper read with the repository's kernel contract uses where they are
    /// not defined.
    fn undefined_kernel(body: &str) -> Vec<String> {
        let latex = crate::contract::with_conditionals(crate::contract::parse_toml(include_str!("../contracts/latex.toml")).unwrap());
        let db = Db { contracts: [("latex".to_string(), latex)].into_iter().collect() };
        let text = format!("\\documentclass{{article}}\n{body}\n");
        let project = Project { files: vec![("main.tex".into(), text)] };
        let a = Analyzer::new(&project, &db).run(0);
        a.uses.iter().filter(|u| u.status == Status::Undefined).map(|u| u.name.clone()).collect()
    }

    /// A name that exists only inside environments (`only_in`: latex.toml's `\\columncolor`) is absent
    /// outside them: `\\providecommand` and `\\newcommand` define it there, also from a group that
    /// may run (`\\@ifundefined`).
    #[test]
    fn only_in_names_are_absent_outside_their_environments() {
        for body in [
            "\\providecommand\\columncolor[1]{#1}\\columncolor{x}",
            "\\newcommand\\columncolor[1]{#1}\\columncolor{x}",
            "\\makeatletter\\@ifundefined{columncolor}{\\def\\columncolor#1{#1}}{}\\makeatother\\columncolor{x}",
        ] {
            assert_eq!(undefined_kernel(body), Vec::<String>::new(), "{body}");
        }
        assert_eq!(undefined_kernel("\\columncolor{x}"), vec!["columncolor".to_string()]);
    }
}

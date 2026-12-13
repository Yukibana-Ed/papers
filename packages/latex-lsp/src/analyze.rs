//! A document-order abstract interpreter for LaTeX.
//!
//! It reads the project as TeX would, from the main file through `\input`s, keeping the set of
//! defined names in scopes. Each name is *definite* (defined on every run), *possible* (defined
//! on some reading, e.g. inside a group whose extent we could not be sure of) or absent. While every
//! package loaded has a complete contract and nothing opaque has run, the world is *closed*: an
//! absent name is then really undefined. The first opaque event opens the world for the rest of
//! the run, and absent names become *unknown*; we never report them.

use crate::contract::{Contract, Effect, Opt, Purity, Verb};
use crate::lex::{line_of, Cat, Catcodes, Lexer, Tok, Token};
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
    /// For a user macro: its body defines a name it computes (`\\newcommand#1`, `\\csname`): a probe
    /// call that showed no new name does not show that it defines nothing.
    pub computed_def: bool,
    /// For a user macro: its body runs a command that changes numbering (`\\section`, `\\caption`,
    /// `\\refstepcounter`, …): a call is a structure mark (see `Mark`).
    pub numbers: bool,
    /// For a user macro: what it runs, from which a call works out what it does then (see
    /// `Analyzer::call_body`). `None` when the body is not these tokens (`\\edef`, a body
    /// `\\expandafter` computes) or the definition has none.
    pub body: Option<Rc<MacroBody>>,
    /// For a user macro: made in a conditional over another definition, so either may be in force.
    pub ambiguous: bool,
}

/// What a macro runs: its body and, for an optional first argument, the default. Token spans are
/// not kept (they are 0..0): a body is compared by its tokens, and an expansion puts the call's
/// span on what it reads.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct MacroBody {
    pub toks: Vec<Token>,
    pub default: Option<Vec<Token>>,
    /// The parameters when they are plain (`#1#2`, or `[#1]#2` with `default`): the only body that
    /// is expanded (`Analyzer::will_expand`); `None` otherwise (delimited, an xparse definer's).
    pub params: Option<usize>,
}

impl Def {
    /// A definition with signature `sig`, `certainty`, `origin` and `purity`, and nothing else
    /// known: no `only_in`, body, body effects or conditional, not local, reading its signature.
    pub fn new(sig: Option<Signature>, certainty: Certainty, origin: Origin, purity: Purity) -> Def {
        Def { sig, certainty, origin, purity, only_in: vec![], effectful: false, body_defs: vec![], cond: 0, more: false, local: false, computed_def: false, numbers: false, body: None, ambiguous: false }
    }
}

impl MacroBody {
    /// A body of `toks` (spans dropped), with `default` and `params` as given.
    fn new(toks: &[Token], default: Option<&[Token]>, params: Option<usize>) -> MacroBody {
        let strip = |ts: &[Token]| ts.iter().map(|t| Token { tok: t.tok.clone(), span: 0..0 }).collect();
        MacroBody { toks: strip(toks), default: default.map(strip), params }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Defined(Certainty),
    Undefined,
    Unknown,
}

#[derive(Clone, Debug)]
pub struct Use {
    pub file: usize,
    pub span: Range<usize>,
    pub name: String,
    pub env: bool,
    pub status: Status,
    pub in_body: bool,
    /// Inside a definition's body: run later, not checked now.
    pub deferred: bool,
    pub sig_known: bool,
    /// The world was closed when this was read.
    pub closed: bool,
    /// Why not, when it was not.
    pub why: String,
}

#[derive(Clone, Debug)]
pub struct DefRec {
    pub name: String,
    pub env: bool,
    pub file: usize,
    pub span: Range<usize>,
    pub sig: Option<Signature>,
}

#[derive(Clone, Debug)]
pub struct Diag {
    pub file: usize,
    pub span: Range<usize>,
    pub message: String,
    /// The engine stops with an error here (it warns otherwise).
    pub error: bool,
}

/// What came where a mandatory argument was due.
#[derive(Clone, Copy, Debug, PartialEq)]
enum ArgEnd {
    Brace,
    Par,
    File,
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
    /// Read outside any TeX conditional: it is run whenever the document is.
    pub sure: bool,
    /// Read in the text an `\\iffalse` skips (up to its `\\else` or `\\fi`): never run.
    pub skipped: bool,
}

#[derive(Clone, Debug)]
pub struct Region {
    pub file: usize,
    pub span: Range<usize>,
    pub lang: Ty,
    /// The text is run here as written: outside conditionals, unknown environments and paragraphs
    /// after an active character, and in the body only while the world is closed (the names at
    /// `\\begin{document}` are a superset of the preamble's at any point of it).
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
    /// An environment that may define names inside which we do not know: nothing is "undefined" in it.
    opaque: bool,
    /// The names of this environment exist here although no `\begin` opened it (`\tikz ...;`,
    /// `\tikzpicture`); with `true`, only up to the end of the paragraph.
    as_env: Option<(String, bool)>,
    /// What made it opaque (for statistics).
    by: String,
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
    /// For braces right after `\\cmd\\a\\b` where `\\cmd` may take more arguments than we know:
    /// the names it may be given with the code in them (`Analyzer::maybe_cs`).
    code_for: Vec<String>,
}

/// A scope whose opening and end are on different sides of an argument's braces (`Scope::crossed`).
#[derive(Clone, PartialEq)]
struct Crossed {
    kind: GroupKind,
    /// Drained by the braces while still open, with its `opaque`: the text up to its `\end` is still in it.
    opaque: bool,
    /// Likewise with its `once`.
    once: bool,
}

impl Scope {
    /// What we do not follow may be defined here: it is opaque, or holds the rest of an opaque
    /// scope that an argument's closing brace drained (`\keep{\begin{algorithmic}}`).
    fn hides(&self) -> bool {
        self.opaque || self.crossed.iter().any(|c| c.opaque)
    }

    fn new(kind: GroupKind, open: (usize, Range<usize>)) -> Self {
        Scope { kind, cmds: HashMap::new(), envs: HashMap::new(), open, opaque: false, as_env: None, by: String::new(), after: After::Nothing, once: true, crossed: vec![], free: false, cond: false, code_for: vec![] }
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

#[derive(Default, Clone, Copy)]
pub struct Options<'a> {
    /// The engine's hash at `\begin{document}` from an earlier compile of the same preamble. The
    /// preamble is then not trusted to the analysis: at `\begin{document}` the names are exactly these
    /// and the world is closed.
    pub snapshot: Option<&'a crate::engine::Dump>,
    /// Treat commands whose effects nobody stated as pure (unsound; measured).
    pub assume_pure: bool,
    /// Do not derive "defines nothing" for snapshot macros from their bodies.
    pub no_snapshot_closure: bool,
    /// Load packages that have no contract as if they defined nothing (unsound; measured).
    pub ignore_unknown_packages: bool,
    /// Treat package and class options as not changing the names (unsound; measured).
    pub ignore_options: bool,
    /// What probes run in this document's own state at `\\begin{document}` measured (`oracle/docprobe.sh`):
    /// used with `snapshot` for commands whose effects no contract states.
    pub doc_purity: Option<&'a HashMap<String, Purity>>,
    /// The snapshot's names worked out once (`SnapIndex::new(snapshot)`); without it every run
    /// works them out again.
    pub index: Option<&'a SnapIndex>,
}

pub struct Analysis {
    pub uses: Vec<Use>,
    pub defs: Vec<DefRec>,
    pub marks: Vec<Mark>,
    pub diags: Vec<Diag>,
    pub regions: Vec<Region>,
    /// Arguments read with the type the engine or a contract gives them that hold one item of
    /// nothing but characters (`Analyzer::note_typed`): file and span, braces included. A word there
    /// is no key, and no wrapper of the document reads it.
    pub typed: Vec<(usize, Range<usize>)>,
    /// Where and why the world opened.
    pub opened: Option<(usize, usize, String)>,
    /// Every place the world opened: file, byte position, reason.
    pub opens: Vec<(usize, usize, String)>,
    pub loaded: Vec<String>,
    pub missing_contracts: Vec<String>,
    /// Commands run in the body, or called by macros run there, whose effects nobody stated: what a
    /// probe of this document should measure. With the signature we would call them with. And
    /// `env:name`, without one, for an environment begun in the body whose code (or hooks) may
    /// define what lives on after it: a probe `\\begin{name}\\end{name}` measures it.
    pub unknown_cmds: Vec<(String, Option<Signature>)>,
}

struct Source<'a> {
    file: usize,
    lex: Lexer<'a>,
    /// Tokens already read from the source below and put back (the token \usepackage looked at for
    /// its trailing `[`): TeX reads them after this file, not before it.
    after: Vec<Pushed>,
}

/// What `Analyzer::pushback` holds: a token to be read again, or the end of a macro expansion's
/// tokens (see `Analyzer::expand`).
enum Pushed {
    /// `body`: the token comes from a macro's body (see `Analyzer::from_body`).
    Tok { file: usize, tok: Token, body: bool },
    ExpEnd,
}

pub struct Analyzer<'a> {
    project: &'a Project,
    db: &'a Db,
    opts: Options<'a>,
    sources: Vec<Source<'a>>,
    pushback: Vec<Pushed>,
    /// Macro expansions whose tokens are still in `pushback` (`Pushed::ExpEnd` ends each).
    expanding: usize,
    /// The macro whose expansion began while none was open (`expanding` was 0), with its signature.
    exp_root: Option<(String, Option<Signature>)>,
    /// `body_reads` when the current source line began (`EXPANSION_READS` bounds each line).
    expansion_start: usize,
    /// The token read last comes from a macro's body (`Analyzer::expand`), whose span is the
    /// call's: a use there is not the source's, and nothing records its span.
    from_body: bool,
    /// How many tokens of macro bodies have been read: an argument read while it grew holds some
    /// (`ArgVal::synthetic`).
    body_reads: usize,
    /// `body_reads` when the argument being read began (`note_region` records nothing of an
    /// argument that holds body tokens).
    body_reads_at_arg: usize,
    /// While the arguments of a call to be expanded are read (`read_args`): every token read since
    /// (and `Pushed::ExpEnd` passed), less those put back, to give them all back if the call is
    /// not expanded after all.
    tape: Option<Vec<Pushed>>,
    scopes: Vec<Scope>,
    in_body: bool,
    open: bool,
    /// A `\\catcode` change the analysis does not follow was read: what the text lexes to is
    /// unknown from here on, so no structural diagnostic is sure.
    cat_unknown: bool,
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
    /// The body scanned last defines a name it computes; taken by the definition being made.
    last_computed: std::cell::Cell<bool>,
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
    /// The control sequences read since a command that may take more arguments than we know
    /// (`maybe_args`): `\\g@addto@macro\\@floatboxreset` before its code in braces.
    maybe_cs: Vec<String>,
    /// Names of the engine's commands and environments that may have been redefined by means the
    /// analysis does not follow, so that `runs_once` no longer trusts them: the words (runs of
    /// ASCII letters) written in the arguments of commands whose effects it does not know, of a
    /// document macro whose body defines something, and of deferred code; after a command it does
    /// not know where the world is open, and after a hook command; in the bodies of definitions
    /// that may define something (`scan_body`); the names a definition redefines, with the
    /// environment whose command it defines (`\\def\\endfigure`); and an environment made in the
    /// body.
    /// Known deviations: a name built from pieces, and what a class or package does with an
    /// environment internally, are not seen (so `abstract`, which classes store, is not in
    /// `RUNS_ONCE_ENVS`).
    mentioned: Rc<HashSet<String>>,
    /// Engine names and document macros whose meaning (in the snapshot) calls, directly or through
    /// others, a name the document redefined with code that may define something (`redefined`):
    /// what probes, contracts and the body's scan said about them no longer holds, so running one
    /// is running a command whose effects are unknown, and an environment's inside is unknown.
    /// Set at `\\begin{document}` (`taint_preamble`), by a change the document's probes ran with.
    tainted: Rc<HashSet<String>>,
    /// The snapshot's index when the options bring none (see `redefined`).
    own_index: Option<Rc<SnapIndex>>,
    /// The document defined an active character or a control sequence whose name is not letters
    /// (`\\def~`, `\\expandafter\\def\\csname a b\\endcsname`): a macro's code may run one where
    /// the body scan and the snapshot's meanings, which read text with the usual catcodes, see
    /// nothing (an active character in a body is then code we do not know, and the snapshot's
    /// closure is not used).
    odd_defs: bool,
    /// Names the preamble redefined with code that may define (see `redefined`), worked out at
    /// `\\begin{document}`, where the snapshot says what their code is.
    redefined_pre: Rc<Vec<(String, bool)>>,
    /// The preamble added hook code that may define to a hook the body runs that is not a command's
    /// or an environment's (`para/begin`): neither the snapshot nor the probes see what it defines.
    hooks_define: bool,
    /// Code that may define in the keys (or numbers, optional arguments) of the preamble's calls
    /// under a snapshot (`code_args`), which the body may run: judged at `\\begin{document}`.
    stored_code: Rc<Vec<Vec<Token>>>,
    /// Per file, the bytes that `mention_after` last read there, every word of them mentioned.
    /// Emptied on `restore`, which goes back to a `mentioned` from before them.
    scanned: Vec<Range<usize>>,
    /// Per file, the end of the furthest bytes `mention_after` read into `mentioned` (ahead of the
    /// position read): the state depends on the text up to there (`Checkpoint::unaffected`).
    reach: Vec<usize>,
    /// An active character was read in this paragraph: we do not know what it did with the text
    /// after it (a short verbatim, a shorthand), so nothing is reported up to the paragraph's end.
    quiet_par: bool,
    /// A document macro that may begin or end an environment or group (`may_unbalance`; `\\bfig`
    /// with `\\newcommand\\bfig{\\begin{figure}}`) ran without being expanded, or a copy of a
    /// command that does was made (`let_copy`): what it opens or ends is not seen, so no structural
    /// diagnostic is given from then on.
    loose: bool,
    /// Files that have been entered.
    visited: Vec<bool>,
    last_cp_step: usize,
    last_anchor_step: usize,
    /// Steps plus names loaded from contracts: what checkpoints are spaced by.
    work: usize,
    /// The body's first checkpoint has been taken.
    body_anchored: bool,
    /// The names an earlier run worked out at `\begin{document}`, to reuse what did not change.
    prev_body: Option<Rc<Base>>,
    /// How many times `\begin{document}` started the list of openings again (a file may hold a
    /// second document, read with `\input`).
    starts: usize,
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
    body: Option<Box<BodyInfo>>,
}

/// How the body's names came from the preamble's and the engine's (see `adopt_snapshot`).
struct BodyInfo {
    /// Preamble names that do not exist in the body (the engine does not hold them), or exist only
    /// inside an environment: looked up in the engine's names instead.
    hidden: HashSet<String>,
    hidden_envs: HashSet<String>,
    /// The engine's names as the analysis knows them when nothing else says more.
    prims: Rc<Base>,
    /// Definitions as the closure started from, where they differ from the layers below (certainty,
    /// what probes of this document measured).
    fixed: HashMap<String, Def>,
    fixed_envs: HashMap<String, Def>,
    /// Macros the closure proved to define nothing, and for those it could not, the first command
    /// that stopped it.
    pure: HashSet<String>,
    fail: HashMap<String, String>,
    env_info: Rc<HashMap<String, (Vec<String>, Vec<String>, bool)>>,
    /// Names this adoption added to the environment-only names (they exist only inside an environment
    /// in the preamble, and the engine holds a meaning of its own outside it).
    env_only_added: Vec<String>,
}

/// The engine's names at `\begin{document}`, worked out once per snapshot: their definitions when
/// no contract or source says more, and who calls whom in their bodies.
pub struct SnapIndex {
    prims: Rc<Base>,
    /// The environments and commands whose hooks hold code (`env/figure`, `cmd/footnote`; see `engine::hook_code`).
    hooked: HashSet<String>,
    callers: HashMap<String, Vec<String>>,
    /// Which snapshot names print without counting (`quiet_meaning`), as worked out so far.
    quiet: std::cell::RefCell<Memo>,
    /// What each snapshot macro runs (`engine_body`), as worked out so far.
    bodies: std::cell::RefCell<HashMap<String, Option<Rc<MacroBody>>>>,
}

impl SnapIndex {
    pub fn new(snap: &crate::engine::Dump) -> SnapIndex {
        let mut cmds = HashMap::new();
        let mut envs = HashMap::new();
        let mut callers: HashMap<String, Vec<String>> = HashMap::new();
        for (n, e) in snap {
            if e.c == "catcodes" {
                continue;
            }
            let is_macro = e.c.ends_with("call");
            let (sig, more) = match crate::engine::infer(snap, n) {
                Some(crate::engine::Inferred::Exact(s)) => (Some(Signature { exact: true, ..s }), false),
                Some(crate::engine::Inferred::Prefix(s)) => (Some(s), true),
                _ => (None, is_macro),
            };
            // `\\fi` closes a conditional (the contracts say so too; `dead` relies on it when only
            // the dump defines it).
            let cond = if e.c == "if_test" { 1 } else if e.c == "fi_or_else" && n == "fi" { -1 } else { 0 };
            cmds.insert(n.clone(), Def { cond, more, ..Def::new(sig, Certainty::Definite, Origin::Primitive, if is_macro || crate::contract::PRIM_DEFINERS.contains(&n.as_str()) { Purity::Unknown } else { Purity::Pure }) });
            if let Some(base) = n.strip_prefix("end") {
                if snap.contains_key(base) && snap[base].c.ends_with("call") {
                    // An environment nobody described whose \begin code starts a verbatim reader
                    // (\lstnewenvironment, \DefineVerbatimEnvironment, the comment package).
                    let m = &snap[base].m;
                    let verbatim = ["\\lst@", "\\FV@", "\\@verbatim", "\\verbatim", "\\Verbatim", "\\ProcessComment", "\\minted", "\\VerbatimEnvironment"].iter().any(|v| m.contains(v));
                    envs.insert(base.to_string(), Def::new(None, Certainty::Definite, Origin::Primitive, if verbatim { Purity::verbatim() } else { Purity::Pure }));
                }
            }
            // Every macro: a caller left out would keep a stale purity (`taint_callers`). A robust
            // command calls its inner command `\\name␣`, and a command of `\\NewDocumentCommand` its
            // code `\\name code`, which no body writes out whole.
            if is_macro {
                if let Some(arrow) = e.m.find("->") {
                    for callee in body_callees(&e.m[arrow + 2..]) {
                        callers.entry(callee.to_string()).or_default().push(n.clone());
                    }
                }
                if let Some(inner) = robust_inner(snap, n) {
                    callers.entry(inner).or_default().push(n.clone());
                }
                let code = format!("{n} code");
                if snap.get(&code).is_some_and(|c| c.c.ends_with("call")) {
                    callers.entry(code).or_default().push(n.clone());
                }
            }
        }
        let hooked: HashSet<String> = snap.keys().filter_map(|n| ["__hook ", "__hook_toplevel ", "__hook_next "].iter().find_map(|p| n.strip_prefix(p))).filter_map(|h| h.rsplit_once('/')).map(|(k, _)| k.to_string()).filter(|k| crate::engine::hook_code(snap, k)).collect();
        SnapIndex { prims: Rc::new(Base { cmds, envs, ..Default::default() }), hooked, callers, quiet: Default::default(), bodies: Default::default() }
    }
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

/// The control sequences a macro body runs with the meaning they have outside it, in order: not
/// one the body first assigns (`\\def \\reserved@a {..}\\reserved@a`), whose meaning at the
/// snapshot is a leftover the body does not use.
/// Known deviation: an assignment in a conditional branch that is not taken leaves the old meaning.
fn body_callees(body: &str) -> Vec<&str> {
    const ASSIGN: &[&str] = &["def", "edef", "gdef", "xdef", "let", "protected@edef", "protected@xdef"];
    let mut out = vec![];
    let mut seen: HashSet<&str> = HashSet::new();
    let mut assigned: HashSet<&str> = HashSet::new();
    let mut prev: &str = "";
    let mut it = body.char_indices().peekable();
    let is_letter = |c: char| c.is_alphabetic() || c == '@' || c == '_' || c == ':';
    while let Some((_, c)) = it.next() {
        if c != '\\' {
            if !c.is_whitespace() {
                prev = "";
            }
            continue;
        }
        let Some(&(j, first)) = it.peek() else { break };
        let mut end = j + first.len_utf8();
        it.next();
        if is_letter(first) {
            while let Some(&(k, c2)) = it.peek() {
                if !is_letter(c2) {
                    break;
                }
                end = k + c2.len_utf8();
                it.next();
            }
        }
        let name = &body[j..end];
        if ASSIGN.contains(&prev) && !seen.contains(name) {
            assigned.insert(name);
        } else if !assigned.contains(name) && seen.insert(name) {
            out.push(name);
        }
        prev = name;
    }
    out
}

/// Tokens as `\\meaning` prints them: a control word is followed by a space.
fn render(toks: &[Token]) -> String {
    let mut s = String::new();
    for t in toks {
        match &t.tok {
            Tok::Cs(n) => {
                s.push('\\');
                s.push_str(n);
                if n.chars().count() > 1 || n.chars().all(char::is_alphabetic) {
                    s.push(' ');
                }
            }
            Tok::Char(c, _) => s.push(*c),
            Tok::Par => s.push_str("\\par "),
        }
    }
    s
}

/// The tokens of a meaning the engine printed (`\\meaning`): every control word is followed by a
/// space, so `@`, `_` and `:` read as letters, and a `%` there is a character (the engine prints a
/// category-12 one as itself), not a comment. A name of more than one character, starting with one
/// of those, that a character other than a space follows is a control symbol and what follows it
/// (`a\\_b`, `\\@x`); at the end, where the engine may have cut the meaning, it stays a name.
fn lex_meaning(src: &str) -> Vec<Token> {
    let mut l = Lexer::new(src);
    for c in ['@', '_', ':'] {
        l.cat.set(c, Cat::Letter);
    }
    l.cat.set('%', Cat::Other);
    std::iter::from_fn(|| {
        let t = l.next()?;
        match &t.tok {
            Tok::Cs(n) if n.starts_with(['@', '_', ':']) && n.chars().nth(1).is_some() && src[t.span.end..].chars().next().is_some_and(|c| c != ' ') => {
                let c = n.chars().next()?;
                l.pos = t.span.start + 1 + c.len_utf8();
                Some(Token { tok: Tok::Cs(c.to_string()), span: t.span.start..l.pos })
            }
            _ => Some(t),
        }
    })
    .collect()
}

/// `#1#2…#n`: n; anything else (delimited parameters): `None`.
fn plain_params(p: &str) -> Option<usize> {
    let n = p.len() / 2;
    ((1..=n).map(|i| format!("#{i}")).collect::<String>() == p).then_some(n)
}

/// What macro `name` of the snapshot runs, read from its meaning `e`: through the inner macro of
/// an optional argument (`\\newcommand`'s `\\@protected@testopt`) or of a robust command. A command
/// that is not a macro runs nothing when it only stands for a character, a register or a
/// parameter; any other is `None`, as is a meaning in a form not read here or one the dump may
/// have cut (`engine::may_be_cut`).
fn engine_body(snap: &crate::engine::Dump, name: &str, e: &crate::engine::Entry, depth: u32) -> Option<MacroBody> {
    const PLAIN: &[&str] = &["relax", "char_given", "math_given", "other_char", "letter", "spacer", "math_comp", "assign_int", "assign_dimen", "assign_glue", "assign_mu_glue", "assign_toks", "set_math_param", "math_style"];
    if !e.c.ends_with("call") {
        return PLAIN.contains(&e.c.as_str()).then(MacroBody::default);
    }
    if crate::engine::may_be_cut(&e.m) {
        return None;
    }
    let (p, b) = e.m.split_once("->")?;
    if depth < 2 {
        for opt in ["\\@protected@testopt ", "\\@testopt "] {
            if let Some(d) = b.strip_prefix(&format!("{opt}\\{name} \\\\{name} ")).and_then(|r| r.strip_prefix('{')).and_then(|r| r.strip_suffix('}')) {
                let inner = snap.get(&format!("\\{name}")).filter(|i| !crate::engine::may_be_cut(&i.m))?;
                let (ip, ib) = inner.m.split_once("->")?;
                let params = ip.strip_prefix("[#1]").and_then(|r| plain_params(&format!("#1{r}")).filter(|_| inner.c.ends_with("call")));
                return Some(MacroBody { toks: lex_meaning(ib), default: Some(lex_meaning(d)), params });
            }
        }
        if b == format!("\\protect \\{name}  ") {
            let inner = format!("{name} ");
            return engine_body(snap, &inner, snap.get(&inner)?, depth + 1);
        }
    }
    Some(MacroBody { toks: lex_meaning(b), default: None, params: plain_params(p) })
}

/// What running a body defines (`Analyzer::effects_of`).
#[derive(Default, Clone)]
struct BodyEffects {
    /// It may define a name we cannot name from the body alone.
    opaque: bool,
    /// What it may define is a name it computes (from an argument, `\\csname`).
    computed: bool,
    /// The names it defines by writing them out.
    names: Vec<String>,
}

impl BodyEffects {
    fn add(&mut self, o: BodyEffects) {
        self.opaque |= o.opaque;
        self.computed |= o.computed;
        self.names.extend(o.names);
    }
}

impl Base {
    fn get(&self, name: &str, env: bool) -> Option<&Def> {
        if let Some(d) = if env { self.envs.get(name) } else { self.cmds.get(name) } {
            return Some(d);
        }
        if let Some(b) = &self.body {
            let hidden = if env { &b.hidden_envs } else { &b.hidden };
            if !hidden.contains(name) {
                if let Some(d) = self.parent.as_ref().and_then(|p| p.get(name, env)) {
                    return Some(d);
                }
            }
            return b.prims.get(name, env);
        }
        let mut p = self.parent.as_deref();
        while let Some(x) = p {
            if let Some(d) = if env { x.envs.get(name) } else { x.cmds.get(name) } {
                return Some(d);
            }
            if x.body.is_some() {
                return x.get(name, env);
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

    /// The layers, newest first (a body layer ends the list: what lies below it is its own).
    fn layers(&self) -> Vec<&Base> {
        let mut out = vec![];
        let mut b = Some(self);
        while let Some(x) = b {
            out.push(x);
            if x.body.is_some() {
                break;
            }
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
            if let Some(b) = &l.body {
                let hidden = if env { &b.hidden_envs } else { &b.hidden };
                if let Some(p) = &l.parent {
                    p.each(env, &mut |n, d| {
                        if !hidden.contains(n.as_str()) {
                            f(n, d)
                        }
                    });
                }
                b.prims.each(env, f);
            }
        }
    }

    /// The same names with the same definitions.
    /// (Sufficient, not necessary: the layers above the newest layer both share must hold the same.)
    fn same(a: &Rc<Base>, b: &Rc<Base>) -> bool {
        if Rc::ptr_eq(a, b) {
            return true;
        }
        match (&a.body, &b.body) {
            (Some(x), Some(y)) => {
                return a.cmds == b.cmds
                    && a.envs == b.envs
                    && x.hidden == y.hidden
                    && x.hidden_envs == y.hidden_envs
                    && Rc::ptr_eq(&x.prims, &y.prims)
                    && match (&a.parent, &b.parent) {
                        (Some(p), Some(q)) => Base::same(p, q),
                        (None, None) => true,
                        _ => false,
                    };
            }
            (None, None) => {}
            _ => return false,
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
        if x.iter().chain(&y).any(|l| l.body.is_some()) || (common.is_none() && (x.last().is_some_and(|l| l.parent.is_some()) || y.last().is_some_and(|l| l.parent.is_some()))) {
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

    /// The names that differ between two preamble chains: those defined in a layer above the newest
    /// layer both share. `None` when they share none.
    fn changed_names<'b>(a: &'b Base, b: &'b Base, env: bool) -> Option<HashSet<&'b str>> {
        let bl: Vec<*const Base> = b.layers().iter().map(|l| *l as *const Base).collect();
        let al = a.layers();
        let common = al.iter().map(|l| *l as *const Base).find(|p| bl.contains(p))?;
        let mut out = HashSet::new();
        for l in al.into_iter().take_while(|l| *l as *const Base != common).chain(b.layers().into_iter().take_while(|l| *l as *const Base != common)) {
            out.extend(if env { l.envs.keys() } else { l.cmds.keys() }.map(String::as_str));
        }
        Some(out)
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
        let fixed_after = self.body.as_ref().is_some_and(|b| b.fixed.values().chain(b.fixed_envs.values()).any(after));
        let out = if same_parent && !fixed_after && !self.cmds.values().chain(self.envs.values()).any(after) {
            self.clone()
        } else {
            let mut cmds = self.cmds.clone();
            let mut envs = self.envs.clone();
            for d in cmds.values_mut().chain(envs.values_mut()) {
                shift_def(d, e);
            }
            let body = self.body.as_ref().map(|b| {
                let mut fixed = b.fixed.clone();
                let mut fixed_envs = b.fixed_envs.clone();
                for d in fixed.values_mut().chain(fixed_envs.values_mut()) {
                    shift_def(d, e);
                }
                Box::new(BodyInfo { hidden: b.hidden.clone(), hidden_envs: b.hidden_envs.clone(), prims: b.prims.clone(), fixed, fixed_envs, pure: b.pure.clone(), fail: b.fail.clone(), env_info: b.env_info.clone(), env_only_added: b.env_only_added.clone() })
            });
            Rc::new(Base { cmds, envs, parent, depth: self.depth, body })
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
    /// The signature the engine reads, with the same arguments as `def`'s, when a missing mandatory
    /// argument is to be reported (see `exact_sig`).
    exact: Option<Signature>,
    /// The engine's or a contract's command, reading what follows it as written (not right after
    /// a command that `\\expandafter` or an unknown signature borrows): its arguments are read
    /// with their types (`Analyzer::note_typed`).
    typed: bool,
    /// How this call of a document macro runs in place (`Analyzer::will_expand`): its arguments
    /// are read as tokens to put in the body instead.
    expand: Option<Expansion>,
}

/// A call of a document macro that runs as TeX runs it (`Analyzer::will_expand`).
#[derive(Clone, PartialEq)]
struct Expansion {
    /// The body that runs in place of the call.
    body: Rc<MacroBody>,
    /// The names the body defines by writing them out (`BodyEffects::names`); it also defines
    /// what we cannot name (`BodyEffects::opaque`).
    names: Vec<String>,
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
    /// Some of its tokens come from a macro's body (`Analyzer::expand`): its text is the tokens',
    /// not the source's at `span`, and nothing records its span.
    synthetic: bool,
}

impl ArgVal {
    /// The argument's text, trimmed: the source's at `span`, or for a `synthetic` one its tokens
    /// as `\meaning` prints them.
    fn text(&self, project: &Project) -> String {
        if self.synthetic {
            return render(&self.tokens).trim().to_string();
        }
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

/// Body tokens read in the outermost expansion past which no call is expanded (`will_expand`):
/// expansion cost grows with fan-out, and nothing stops the run inside an expansion.
const EXPANSION_READS: usize = 20_000;

/// The kernel's scratch macros, set right before they are run (`\\@ifnextchar` sets `\\reserved@a`
/// for `\\@ifnch`): their meaning at the snapshot is a leftover that no caller runs. So are
/// expl3's (`\\use:x` sets `\\l__exp_internal_tl`, `\\__cmd_start_aux:NNnnnn` sets
/// `\\l__cmd_fn_code_tl` for `\\__cmd_run_code:`).
const SCRATCH: &[&str] = &["reserved@a", "reserved@b", "reserved@c", "reserved@d", "reserved@e", "reserved@f", "@tempa", "@tempb", "@tempc", "@tempd", "@tempe", "@tempf", "next", "@next", "l__exp_internal_tl", "kerneltmpDoNotUse", "l__hook_tmpa_tl", "l__hook_tmpb_tl", "l__cmd_tmpa_tl", "l__cmd_tmpb_tl", "l__cmd_fn_code_tl"];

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
    pub fn new(project: &'a Project, db: &'a Db, opts: Options<'a>) -> Self {
        let mut a = Self::bare(project, db, opts);
        // TeX's primitives and the LaTeX kernel are always there.
        for k in ["latex"] {
            a.load(k, 0, 0..0);
        }
        a
    }

    /// An analyzer that knows nothing yet: to be filled by `restore`.
    fn bare(project: &'a Project, db: &'a Db, opts: Options<'a>) -> Self {
        let a = Analyzer {
            project,
            db,
            opts,
            sources: vec![],
            pushback: vec![],
            expanding: 0,
            exp_root: None,
            expansion_start: 0,
            from_body: false,
            body_reads: 0,
            body_reads_at_arg: 0,
            tape: None,
            scopes: vec![Scope::new(GroupKind::Semi, (0, 0..0))],
            in_body: false,
            open: false,
            cat_unknown: false,
            expl: false,
            deferred: vec![],
            out: Analysis { uses: vec![], defs: vec![], marks: vec![], diags: vec![], regions: vec![], typed: vec![], opened: None, opens: vec![], loaded: vec![], missing_contracts: vec![], unknown_cmds: vec![] },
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
            last_computed: std::cell::Cell::new(false),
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
            maybe_cs: vec![],
            next_expanded: false,
            after_expandafter: false,
            mentioned: Rc::default(),
            tainted: Rc::default(),
            own_index: None,
            redefined_pre: Rc::default(),
            hooks_define: false,
            stored_code: Rc::default(),
            odd_defs: false,
            scanned: vec![0..0; project.files.len()],
            reach: vec![0; project.files.len()],
            quiet_par: false,
            loose: false,
            visited: vec![false; project.files.len()],
            last_cp_step: 0,
            last_anchor_step: 0,
            work: 0,
            body_anchored: false,
            prev_body: None,
            starts: 0,
        };
        a
    }

    /// The whole analysis of the document of `main`, at once.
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
            self.stop(format!("the analysis stopped after reading {MAX_FILE_READS} files"));
            return;
        }
        let mut lex = Lexer::new(&self.project.files[file].1);
        lex.cat = self.cat.clone();
        self.visited[file] = true;
        let after = std::mem::take(&mut self.pushback);
        self.sources.push(Source { file, lex, after });
    }

    fn next(&mut self) -> Option<(usize, Token)> {
        let t = self.next_untaped();
        if let (Some(tape), Some((file, tok))) = (self.tape.as_mut(), &t) {
            tape.push(Pushed::Tok { file: *file, tok: tok.clone(), body: self.from_body });
        }
        t
    }

    /// The next token and the file it is read from: from `pushback` first (`pop_pushed`), then from
    /// the innermost source, going back to the one that read it at a source's end. `None` once
    /// halted (`halt_at`) or at the end of every source. Sets `from_body` to the token's own; does
    /// not record it on `tape` (`next` does).
    fn next_untaped(&mut self) -> Option<(usize, Token)> {
        if self.halted {
            return None;
        }
        if let Some(t) = self.pop_pushed() {
            return Some(t);
        }
        self.from_body = false;
        loop {
            let s = self.sources.last_mut()?;
            if let Some((f, o)) = self.halt_at {
                if s.file == f && s.lex.pos >= o {
                    self.halted = true;
                    return None;
                }
            }
            s.lex.cat = self.cat.clone();
            if s.lex.at_line_start() {
                // The expansion budget is per source line, so a line of many calls is bounded too;
                // every checkpoint place is a line start, so the count stays deterministic.
                self.expansion_start = self.body_reads;
            }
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
                        self.pushback = s.after;
                        if let Some(t) = self.pop_pushed() {
                            return Some(t);
                        }
                        self.from_body = false;
                    }
                }
            }
        }
    }

    /// At `\\endinput` read from `file`: when it surely means the primitive and runs (outside
    /// conditionals, read from the file itself, in no argument that may not run: `runs_once`),
    /// TeX reads that file to the end of the line only.
    fn end_input(&mut self, file: usize) {
        let primitive = match self.opts.snapshot {
            Some(snap) => snap.get("endinput").is_some_and(|e| e.c == "input"),
            None => true,
        } && self.lookup("endinput", false).is_some_and(|d| !matches!(d.origin, Origin::Source { .. }));
        if !primitive || self.cond_depth > 0 || !self.pushback.is_empty() || !self.runs_once() {
            return;
        }
        if let Some(s) = self.sources.last_mut().filter(|s| s.file == file) {
            // Without the line's end: no line starts after it, so no checkpoint resumes past it.
            let end = s.lex.src[s.lex.pos..].find('\n').map_or(s.lex.src.len(), |k| s.lex.pos + k);
            s.lex.src = &s.lex.src[..end];
        }
    }

    /// The next token of `pushback`, past the ends of expansions, with `from_body` set to its own.
    fn pop_pushed(&mut self) -> Option<(usize, Token)> {
        while let Some(p) = self.pushback.pop() {
            match p {
                Pushed::ExpEnd => {
                    self.expanding -= 1;
                    if let Some(tape) = self.tape.as_mut() {
                        tape.push(Pushed::ExpEnd);
                    }
                }
                Pushed::Tok { file, tok, body } => {
                    self.from_body = body;
                    self.body_reads += usize::from(body);
                    return Some((file, tok));
                }
            }
        }
        None
    }

    /// Puts `t` back to be read next, as a body's token when the token read last was one.
    /// Requires: `t` is the token read last (else `unread_as`).
    fn unread(&mut self, t: (usize, Token)) {
        self.unread_as(t, self.from_body);
    }

    /// Puts `tok` of `file` back to be read next, a body's token when `body`.
    /// Requires: `tok` is a token read last, or one read and not yet given back, while taping:
    /// `tape` ends with it, past any `Pushed::ExpEnd` read after it; it is taken off `tape` with them,
    /// since reading it again tapes it again.
    fn unread_as(&mut self, (file, tok): (usize, Token), body: bool) {
        if let Some(tape) = self.tape.as_mut() {
            while let Some(Pushed::ExpEnd) = tape.pop() {}
        }
        self.pushback.push(Pushed::Tok { file, tok, body });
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

    /// Something may have happened that we did not follow: an absent name is unknown, not undefined.
    fn unsure(&self) -> bool {
        self.open || self.unfollowed()
    }

    /// `unsure` but for the world being open: inside a conditional, after an active character, or
    /// in an environment that may define names we do not know.
    fn unfollowed(&self) -> bool {
        self.cond_depth > 0 || self.quiet_par || self.scopes.iter().any(Scope::hides)
    }

    /// Why a use here is not checked, for statistics; empty when it is.
    pub fn why_unsure(&self) -> String {
        if self.open {
            // Which event opened it is in `Analysis::opens`.
            "world open".into()
        } else if self.cond_depth > 0 {
            "inside a conditional".into()
        } else if self.quiet_par {
            "after an active character".into()
        } else {
            self.scopes.iter().rev().find(|s| s.hides()).map(|s| if s.opaque { s.by.clone() } else { "environment opened in argument braces".into() }).unwrap_or_default()
        }
    }

    /// A name whose existence no contract promises (`\c@page`, `\l_my_tl`), or that engines read
    /// differently (letters outside ASCII are letters in LuaTeX and XeTeX only): never reported.
    fn unpromised(name: &str) -> bool {
        name.contains(['@', '_', ':']) || !name.is_ascii()
    }

    fn define(&mut self, name: String, env: bool, mut def: Def, global: bool) {
        // A redefinition, or a definition of a command an environment runs: one of
        // `RUNS_ONCE_ENVS` (`\\def\\figure`; in the preamble the engine's environments are not
        // known yet, the snapshot brings them at \\begin{document}), or one that exists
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
        // Document code (not a package's, which its probes ran with) that may define, put where a
        // name was: what calls the name now does what nobody measured. The same known effects
        // again (`\\let\\section\\oldsection`) change nothing.
        if !matches!(def.origin, Origin::Package(_)) && may_define(&def) && !self.unwritten_effects(&def) {
            let old = self.lookup(&name, env).or_else(|| if env { None } else { self.lookup(&base, true) });
            if old.is_some_and(|o| o.purity == Purity::Unknown || o.purity != def.purity) {
                self.redefined(&name, env);
            }
            // No caller of a name the kernel builds (`built_name`) is tainted: the world opens
            // instead; in the preamble under a snapshot, at \\begin{document} if the meaning in force
            // there may still define (`taint_preamble`).
            if !env && self.built_name(&name) {
                if self.opts.snapshot.is_some() && !self.in_body {
                    self.redefined(&name, env);
                } else {
                    let (file, pos) = self.sources.last().map(|s| (s.file, s.lex.pos)).unwrap_or((0, 0));
                    self.open_world(file, pos, format!("\\{name}, which the kernel runs by a built name, defined with code that may define"));
                }
            }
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

    /// The document gives the existing command or environment `name` code that may define
    /// something. What calls it by name in the snapshot's meanings, and what calls those, is
    /// `tainted` (with `name` itself for an environment, whose inside the engine was asked about
    /// with its old code, and for the environment whose command `name` is), worked out at
    /// `\\begin{document}` (`taint_preamble`), where the snapshot holds the code in force and the
    /// document's probes measured what runs with it. In the body (where a macro the document
    /// defined may call it, which the snapshot does not hold) and without a snapshot, nothing
    /// says what calls it: the world opens.
    /// Known deviation: a caller that builds the name (`\\csname b@#1\\endcsname` in `\\cite`,
    /// `\\csname the#1\\endcsname`) is not seen (soundness-holes.md, H1).
    fn redefined(&mut self, name: &str, env: bool) {
        if self.opts.snapshot.is_none() || self.in_body {
            let (file, pos) = self.sources.last().map(|s| (s.file, s.lex.pos)).unwrap_or((0, 0));
            return self.open_world(file, pos, format!("\\{name} redefined with code that may define"));
        }
        if !self.redefined_pre.iter().any(|(n, e)| n == name && *e == env) {
            Rc::make_mut(&mut self.redefined_pre).push((name.to_string(), env));
        }
    }

    /// At `\\begin{document}`, after the snapshot was adopted: taints what calls a name the
    /// preamble redefined whose code, as the snapshot has it, may still define (see `redefined`);
    /// a name the document's probes measured is known as it is.
    /// Returns the first such name the kernel builds (`built_name`), which no caller names: the
    /// world is to open.
    fn taint_preamble(&mut self) -> Option<String> {
        let pending = std::mem::take(&mut self.redefined_pre);
        let mut built = None;
        for (n, env) in pending.iter() {
            let base = n.strip_prefix("end").unwrap_or(n);
            let still = self.lookup(n, *env).is_some_and(may_define) || (*env && self.lookup(n, false).is_some_and(may_define));
            if still && !*env && built.is_none() && self.built_name(n) {
                built = Some(n.clone());
            }
            if still || (!*env && self.lookup(base, true).is_some() && self.lookup(n, false).is_some_and(may_define)) {
                self.taint_callers(n, *env);
            }
        }
        built
    }

    /// Whether the kernel runs command `name` by a name it builds, which no macro names: `\\cite`
    /// runs `\\b@KEY`, `\\ref` reads `\\r@KEY`, counter NAME prints with `\\theNAME`,
    /// `\\@startsection{NAME}` (`\\section`, whose counter is NAME) runs `\\NAMEmark`,
    /// `\\pagestyle{NAME}` runs `\\ps@NAME`, `\\caption` in a float of TYPE `\\fnum@TYPE`, a
    /// contents line of NAME `\\l@NAME`, `\\stepcounter{NAME}` `\\cl@NAME`, and a list at depth N
    /// `\\@listN`, `\\labelitemN` or `\\labelenumN` (N in roman numerals).
    /// Known deviation: in the body and without a snapshot, a counter made after the definition
    /// is not seen.
    fn built_name(&self, name: &str) -> bool {
        let counter = |c: Option<&str>| c.is_some_and(|c| self.lookup(&format!("c@{c}"), false).is_some());
        let depth = |p: &str| name.strip_prefix(p).is_some_and(|n| ["i", "ii", "iii", "iv", "v", "vi"].contains(&n));
        ["b@", "r@", "ps@", "fnum@", "l@", "cl@"].iter().any(|p| name.starts_with(p))
            || counter(name.strip_prefix("the"))
            || counter(name.strip_suffix("mark"))
            || ["@list", "labelitem", "labelenum"].iter().any(|p| depth(p))
    }

    /// Adds to `tainted` what calls `name` in the snapshot's meanings, through any chain of
    /// callers (see `redefined`), but the names the document's probes measured.
    /// Requires: a snapshot.
    fn taint_callers(&mut self, name: &str, env: bool) {
        let Some(snap) = self.opts.snapshot else { return };
        let own;
        let index: &SnapIndex = match self.opts.index {
            Some(i) => i,
            None => {
                own = self.own_index.get_or_insert_with(|| Rc::new(SnapIndex::new(snap))).clone();
                &own
            }
        };
        let base = name.strip_prefix("end").unwrap_or(name);
        let mut todo: Vec<&str> = vec![name];
        let mut reached: Vec<String> = vec![];
        if env || base != name || self.lookup(base, true).is_some() {
            reached.push(base.to_string());
        }
        // A caller of a scratch macro is not reached through it (`SCRATCH`): walked through, one
        // redefined `\\@begintheorem` reached `\\url`.
        // Known deviation: a macro that runs a scratch macro's leftover meaning is not reached.
        let mut seen: HashSet<&str> = HashSet::new();
        while let Some(n) = todo.pop() {
            for c in index.callers.get(n).into_iter().flatten() {
                if seen.insert(c.as_str()) {
                    if !SCRATCH.contains(&c.as_str()) {
                        todo.push(c.as_str());
                    }
                    reached.push(c.clone());
                }
            }
        }
        let dp = self.opts.doc_purity;
        reached.retain(|n| !self.tainted.contains(n) && !(dp.is_some_and(|d| d.contains_key(n)) && self.probe_stands(n)));
        if reached.is_empty() {
            return;
        }
        self.mention(&reached.join(" "));
        let t = Rc::make_mut(&mut self.tainted);
        t.extend(reached);
    }

    /// Whether `d` defines only names written out in its effects that no file of the project
    /// writes (`\\section`'s `GetTitleStringResult`): a caller that now defines them too defines
    /// nothing the document uses, so nothing it reports.
    fn unwritten_effects(&self, d: &Def) -> bool {
        let Purity::Effects(es) = &d.purity else { return false };
        es.iter().all(|e| {
            let cs = format!("\\{}", e.target);
            matches!(e.verb, Verb::Name | Verb::Def | Verb::Cmd) && !e.target.contains('#') && !self.project.files.iter().any(|(_, t)| t.contains(&cs))
        })
    }

    fn user_def(&self, sig: Option<Signature>, file: usize, span: Range<usize>, effectful: bool) -> Def {
        let sig_missing = sig.is_none();
        Def {
            effectful,
            body_defs: std::mem::take(&mut *self.last_body_defs.borrow_mut()),
            cond: self.last_opens.take().into(),
            more: sig_missing,
            computed_def: self.last_computed.take(),
            ..Def::new(sig, Certainty::Definite, Origin::Source { file, span }, Purity::Unknown)
        }
    }

    fn open_group(&mut self, kind: GroupKind, file: usize, span: Range<usize>) {
        let free = kind == GroupKind::Brace && span.len() == 1 && free_brace(&self.project.files[file].1, span.start);
        self.scopes.push(Scope { free, cond: self.cond_depth > 0, ..Scope::new(kind, (file, span)) });
        if self.scopes.len() > MAX_SCOPES {
            // Scopes are searched from the innermost out: deeper, each token would cost more.
            self.stop(format!("groups nested more than {MAX_SCOPES} deep"));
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
                let kinds: Vec<Crossed> = inner.iter().map(|s| Crossed { kind: s.kind.clone(), opaque: s.opaque, once: s.once }).collect();
                self.leave(inner, true);
                self.scopes[i].crossed.extend(kinds);
            }
            if self.scopes.len() > 1 && self.scopes.last().unwrap().kind == GroupKind::Brace {
                let mut s = self.scopes.pop().unwrap();
                let after = std::mem::replace(&mut s.after, After::Nothing);
                let open = s.open.clone();
                // Code that defines, given in braces with existing names to a command whose effects
                // we do not know (`\\g@addto@macro\\@floatboxreset{\\def\\x{}}`): it may have put the
                // code into them. Before the snapshot, which then holds what they do.
                let mut code_for = if !s.cmds.is_empty() && !self.in_body && self.opts.snapshot.is_some() { std::mem::take(&mut s.code_for) } else { vec![] };
                if let After::Args(p) = &after {
                    if !s.cmds.is_empty() && !self.in_body && self.opts.snapshot.is_some() && matches!(p.def.purity, Purity::Unknown) && !matches!(p.def.origin, Origin::Source { .. }) {
                        for a in p.args.iter().filter(|a| a.present) {
                            let t = a.text(self.project);
                            code_for.extend(t.split('\\').skip(1).map(|w| w.chars().take_while(|c| c.is_ascii_alphabetic() || *c == '@').collect::<String>()).filter(|w| !w.is_empty()));
                        }
                    }
                }
                self.leave(vec![s], true);
                {
                    for n in code_for {
                        if self.lookup(&n, false).is_some() {
                            self.redefined(&n, false);
                        }
                    }
                }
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
            } else if self.scopes.iter().any(|s| s.kind == GroupKind::Brace) {
                self.diag(file, span, "this } closes nothing: an environment or \\begingroup inside the braces is not ended".into());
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
                    self.scopes[j - 1].crossed.push(Crossed { kind: kind.clone(), opaque: false, once: true });
                }
                return;
            }
            if let Some((s, k)) = self.scopes.iter_mut().rev().find_map(|s| s.crossed.iter().position(|k| &k.kind == kind).map(|k| (s, k))) {
                s.crossed.remove(k);
                return;
            }
            self.diag(file, span, format!("{} without a matching opening", match kind {
                GroupKind::Env(n) => format!("\\end{{{n}}}"),
                _ => "\\endgroup".into(),
            }));
            return;
        };
        if i == 0 {
            return;
        }
        if i + 1 != self.scopes.len() && !self.scopes[self.scopes.len() - 1].cond {
            // Unclosed groups inside: TeX would report an error; recover by closing them too.
            let inner = &self.scopes[self.scopes.len() - 1];
            let msg = match &inner.kind {
                GroupKind::Env(n) => format!("\\begin{{{n}}} is not ended"),
                GroupKind::Brace => "unbalanced {".to_string(),
                GroupKind::Semi => "\\begingroup is not ended".to_string(),
            };
            let (f, s) = inner.open.clone();
            self.diag(f, s, msg);
        }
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
    /// neither may define (`may_define`), else of unknown effects; the environment's inside and
    /// code are unknown (`tainted`).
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
                        Some(_) if env => {
                            Rc::make_mut(&mut self.tainted).insert(n.clone());
                        }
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

    /// A problem with the structure of the text. Not reported where we may be reading text that is
    /// not TeX (inside an environment we do not know, after an active character), nor at a token of a
    /// macro's body (`expand`), whose span is the call's, nor inside a conditional, whose other
    /// branch may hold what makes it whole, nor after a call that may have opened or ended what we
    /// did not see (`loose`).
    fn diag(&mut self, file: usize, span: Range<usize>, message: String) {
        if !message.ends_with("is undefined") && (self.cond_depth > 0 || self.quiet_par || self.loose || self.cat_unknown || self.from_body || self.scopes.iter().any(Scope::hides)) {
            return;
        }
        self.out.diags.push(Diag { file, span, message, error: false });
    }

    /// Stops the run where it reads (no token is read after), with the world open for `why`: any
    /// citation key or label may be defined in what is not read.
    fn stop(&mut self, why: String) {
        if let Some((f, pos)) = self.sources.last().map(|s| (s.file, s.lex.pos)).filter(|_| !self.halted) {
            self.open_world(f, pos, why);
            for ns in [Ns::Cite, Ns::Label] {
                self.out.marks.push(Mark { kind: MarkKind::Def(ns), name: "#".into(), file: f, span: pos..pos, sure: false, skipped: false });
            }
        }
        self.halted = true;
    }

    fn open_world(&mut self, file: usize, pos: usize, why: String) {
        self.probe_root();
        if !self.open {
            self.open = true;
            self.out.opens.push((file, pos, why.clone()));
            let line = line_of(&self.project.files[file].1, pos);
            self.out.opened = Some((file, line, why));
        }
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
    /// copy. Where a contract describes another copy, the contract gives nothing (the project's copy
    /// may read other arguments, and load other packages): the world opens, a snapshot says what
    /// exists at `\\begin{document}` and what it reads (the engine's meanings), and the contract's
    /// environments' code is not known (`tainted`).
    fn load(&mut self, name: &str, file: usize, span: Range<usize>) -> Option<usize> {
        if self.out.loaded.iter().any(|l| l == name) {
            return None;
        }
        self.out.loaded.push(name.to_string());
        let local = match name.strip_prefix("class:") {
            Some(c) => self.find_file(&format!("{c}.cls")),
            None => self.find_file(&format!("{name}.sty")),
        };
        let Some(c) = self.db.contracts.get(name) else {
            if local.is_none() {
                self.out.missing_contracts.push(name.to_string());
                if !self.opts.ignore_unknown_packages {
                    self.open_world(file, span.start, format!("no contract for {name}"));
                }
            }
            return local;
        };
        if local.is_some() {
            self.open_world(file, span.start, format!("{name} is the project's own copy"));
            Rc::make_mut(&mut self.tainted).extend(c.envs.keys().cloned());
            return None;
        }
        if !c.complete {
            self.open_world(file, span.start, format!("contract for {name} is not complete"));
        }
        let locals: Vec<usize> = c.loads.iter().filter_map(|l| self.load(l, file, span.clone())).collect();
        self.read_packages(locals);
        // Loading a contract costs about as much per name as a step.
        self.work += c.cmds.len() + c.envs.len();
        for (n, cmd) in &c.cmds {
            let def = Def { only_in: cmd.only_in.clone(), cond: cmd.cond, more: cmd.more, ..Def::new(cmd.sig.clone(), Certainty::Definite, Origin::Package(name.to_string()), cmd.purity.clone()) };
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

    /// Loads the commands of the package `name`, which the engine loaded where the reading did not
    /// see it (in a hook, a conditional, a class, a local package): every command of its contract
    /// that nothing defines yet and that no other package of `late` (the packages loaded so, `name`
    /// among them) describes otherwise, with the contract's arguments but unknown effects; the
    /// package counts as loaded only when there is one.
    /// Promise: no definition of the document or of a package it loads is replaced, a name whose
    /// meaning at `\\begin{document}` may be another late package's is left to the snapshot, and
    /// what a command does is the snapshot's closure's or the document's probe's (`adopt_snapshot`):
    /// code the reading did not see may have redefined it since (`\\renewcommand\\urlstyle` in the
    /// hook that loaded url).
    fn load_late(&mut self, name: &str, late: &[String]) {
        let db = self.db;
        let Some(c) = db.contracts.get(name) else { return };
        // Which of two late packages loaded last is not known: where they describe a name
        // differently, either meaning may be the one in force.
        let same = |a: &crate::contract::Cmd, b: &crate::contract::Cmd| a.sig == b.sig && a.more == b.more && a.purity == b.purity && a.only_in == b.only_in && a.cond == b.cond;
        let disputed = |n: &String, cmd: &crate::contract::Cmd| late.iter().filter(|o| *o != name).filter_map(|o| db.contracts.get(o)).any(|o| o.cmds.get(n).is_some_and(|x| !same(x, cmd)));
        let new: Vec<(&String, Def)> = c.cmds.iter().filter(|(n, cmd)| self.lookup(n, false).is_none() && !disputed(n, cmd)).map(|(n, cmd)| {
            (n, Def { only_in: cmd.only_in.clone(), cond: cmd.cond, more: cmd.more, ..Def::new(cmd.sig.clone(), Certainty::Definite, Origin::Package(name.to_string()), Purity::Unknown) })
        }).collect();
        if new.is_empty() {
            return;
        }
        self.out.loaded.push(name.to_string());
        self.work += new.len();
        for (n, def) in new {
            self.scopes[0].cmds.insert(n.clone(), def);
        }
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
        self.diag(file, open.clone(), "this { is never closed".into());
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
    fn read_arg(&mut self, kind: &Kind, ty: &Ty) -> ArgVal {
        self.body_reads_at_arg = self.body_reads;
        let mut a = self.read_arg_raw(kind, ty);
        a.synthetic = self.body_reads != self.body_reads_at_arg;
        a
    }

    /// `read_arg` without `ArgVal::synthetic` (always `false` here): the argument of `kind`
    /// read as `ty` from the input, or one not `present` (with an empty span where it would start).
    fn read_arg_raw(&mut self, kind: &Kind, ty: &Ty) -> ArgVal {
        self.arg_opened = false;
        let file = self.file();
        let empty = |p: usize| ArgVal { file, tokens: vec![], span: p..p, present: false, synthetic: false };
        match kind {
            Kind::Flag(c) => {
                self.skip_spaces();
                match self.next() {
                    Some((f, t)) if t.is_char(*c) => ArgVal { file: f, span: t.span.clone(), tokens: vec![t], present: true, synthetic: false },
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
                                self.diag(f, t.span.clone(), format!("this {open} is never closed"));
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
                        ArgVal { file: f, tokens: toks, span: start..end, present: true, synthetic: false }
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
                            return ArgVal { file: f, tokens: vec![], span, present: true, synthetic: false };
                        }
                    }
                    if matches!(ty, Ty::Text | Ty::Math | Ty::Unknown) && matches!(kind, Kind::Mandatory) {
                        // Run it in place: the main loop reads it, and the caller continues when it closes.
                        self.open_group(GroupKind::Brace, f, t.span.clone());
                        // Nobody said this argument is run when the command is (\DeclareOption's code is
                        // not): what is in it may never run, so nothing in it is "undefined".
                        self.scopes.last_mut().unwrap().opaque = *ty == Ty::Unknown;
                        self.scopes.last_mut().unwrap().by = format!("argument of \\{}", self.cur_cmd);
                        self.arg_opened = true;
                        return ArgVal { file: f, tokens: vec![], span: t.span.clone(), present: true, synthetic: false };
                    }
                    let (toks, span) = self.read_group(f, t.span.clone());
                    self.note_region(f, span.clone(), ty);
                    ArgVal { file: f, tokens: toks, span, present: true, synthetic: false }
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
                    ArgVal { file: f, tokens: toks, span: start..end, present: true, synthetic: false }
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
                    ArgVal { file: f, tokens: vec![], span: start..end, present: known, synthetic: false }
                } else {
                    // A single token.
                    let span = t.span.clone();
                    if matches!(ty, Ty::Text | Ty::Math | Ty::Unknown) {
                        // One token as the argument. A command is looked up, not run: what it would
                        // read lies in the body of the command we are reading arguments for.
                        if let Tok::Cs(n) = &t.tok {
                            let unknown = *ty == Ty::Unknown;
                            let status = self.status(self.lookup(n, false).map(|d| d.certainty), self.from_body, unknown || Self::unpromised(n));
                            if status == Status::Undefined {
                                self.diag(f, span.clone(), format!("\\{n} is undefined"));
                            }
                            let why = if unknown && !self.unsure() { format!("argument of \\{}", self.cur_cmd) } else { self.why_unsure() };
                            self.push_use(self.from_body, Use { file: f, span: span.clone(), name: n.clone(), env: false, status, in_body: self.in_body, deferred: false, sig_known: false, closed: !unknown && !self.unsure(), why });
                        }
                        return ArgVal { file: f, tokens: vec![], span, present: true, synthetic: false };
                    }
                    ArgVal { file: f, tokens: vec![t], span, present: true, synthetic: false }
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
        if self.body_reads != self.body_reads_at_arg {
            return;
        }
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
                self.out.regions.push(Region { file, span, lang: ty.clone(), sure: !self.unfollowed() && (!self.open || !self.in_body) });
            }
            _ => {}
        }
    }

    /// Whether what is read here runs exactly once whenever the document does, conditionals aside:
    /// in no brace group but the arguments of `RUNS_ONCE` (an argument of `\\ifthenelse`,
    /// `\\iftoggle`, a document macro or a command whose signature is not known may run 0 or 2
    /// times), and in no environment that is not `Scope::once` (`\\excludecomment`, `\\NewEnviron`
    /// and `lrbox` may drop or store a body), nor the rest of one an argument's braces drained.
    /// An engine's command or environment that may have been redefined (`mentioned`, `hooked`) may
    /// no longer mean what `RUNS_ONCE` and `RUNS_ONCE_ENVS` say.
    fn runs_once(&self) -> bool {
        self.scopes.iter().all(|s| {
            s.crossed.iter().all(|c| c.once)
                && match (&s.kind, &s.after) {
                    (GroupKind::Brace, After::Args(p)) => RUNS_ONCE.contains(&p.name.as_str()) && !matches!(p.def.origin, Origin::Source { .. }) && !self.hooked(false, &p.name) && !self.mentioned.contains(&p.name),
                    (GroupKind::Brace, _) => false,
                    _ => s.once,
                }
        })
    }

    /// Whether the snapshot's hooks of the environment (`env`) or command `name`
    /// hold code that may drop or store what runs between them (`engine::hook_code`). False without a
    /// snapshot (see `mentioned`).
    fn hooked(&self, env: bool, name: &str) -> bool {
        let key = format!("{}/{name}", if env { "env" } else { "cmd" });
        match self.opts.index {
            Some(i) => i.hooked.contains(&key),
            None => self.opts.snapshot.is_some_and(|snap| crate::engine::hook_code(snap, &key)),
        }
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
            if !a.present || a.synthetic || !matches!(ty, Ty::Text | Ty::Math | Ty::Unknown | Ty::Number | Ty::Dimen | Ty::EnvName | Ty::Package) {
                continue;
            }
            let text = &self.project.files[a.file].1[a.span.clone()];
            let inner = text.strip_prefix('{').and_then(|t| t.strip_suffix('}')).unwrap_or(text);
            if !inner.trim().is_empty() && !inner.contains(['\\', '{', '}', '%', '#', '=', ',']) {
                self.out.typed.push((a.file, a.span.clone()));
            }
        }
    }

    /// Records a mark here. A definition, and a citation (reported missing from the source alone),
    /// is sure only where it is run exactly once whenever the document is: outside TeX
    /// conditionals, and only where `runs_once`.
    fn mark(&mut self, kind: MarkKind, name: String, file: usize, span: Range<usize>) {
        // A token of a macro's body has the call's span (`expand`).
        if self.from_body {
            return;
        }
        let sure = self.cond_depth == 0 && (!matches!(kind, MarkKind::Def(_) | MarkKind::Ref(Ns::Cite)) || self.runs_once());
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
                let status = match self.lookup(n, false) {
                    Some(d) => Status::Defined(d.certainty),
                    None => Status::Unknown,
                };
                self.out.uses.push(Use { file, span: t.span.clone(), name: n.clone(), env: false, status, in_body: self.in_body, deferred: true, sig_known: false, closed: !self.unsure(), why: self.why_unsure() });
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
        self.last_computed.set(e.computed);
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
        let computed = |e: &mut BodyEffects| {
            e.opaque = true;
            e.computed = true;
        };
        for (i, t) in toks.iter().enumerate() {
            // An active character the document defined may define anything, from its arguments too.
            if self.odd_defs && matches!(t.tok, Tok::Char(_, Cat::Active)) {
                computed(&mut e);
            }
            let Tok::Cs(n) = &t.tok else { continue };
            if CS_DEFINERS.contains(&n.as_str()) {
                // \def\name, \newcommand{\name}, \newcommand*\name: a name written out; #1 or \csname: computed,
                // as is a name that an `\expandafter` before the definer or a token in the name's place expands.
                let target = toks[i + 1..].iter().find(|u| !(u.cat() == Some(Cat::Space) || u.cat() == Some(Cat::BeginGroup) || u.is_char('*')));
                let after_expandafter = toks[..i].iter().rev().find(|u| u.cat() != Some(Cat::Space)).is_some_and(|u| u.is_cs("expandafter"));
                match target.map(|u| &u.tok) {
                    Some(Tok::Cs(name)) if !after_expandafter && !matches!(name.as_str(), "csname" | "expandafter" | "noexpand" | "unexpanded" | "string" | "the") => e.names.push(name.clone()),
                    _ => computed(&mut e),
                }
            } else if DEFINERS.contains(&n.as_str()) && n != "global" {
                computed(&mut e);
            } else if n == "begin" {
                // \begin{name}: what the environment binds inside is then bound where the macro is used.
                let name: String = toks[i + 1..].iter().skip_while(|u| u.cat() == Some(Cat::Space) || u.cat() == Some(Cat::BeginGroup)).map_while(|u| match &u.tok {
                    Tok::Char(c, cat) if *cat != Cat::EndGroup => Some(*c),
                    _ => None,
                }).collect();
                e.opaque |= self.env_defines(&name);
            } else if !HARMLESS.contains(&n.as_str()) {
                e.opaque |= self.tainted.contains(n);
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
                        Purity::Unknown if matches!(d.origin, Origin::Source { .. }) => match self.call_body(n, d) {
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
                                // what it computes is a name of its own call, not of this body's (a
                                // probe of this one call measures it).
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
            computed(&mut e);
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

    /// The body document macro `name`, defined by `def`, runs if called here; `None` when we
    /// cannot know it. In the body with the engine's snapshot, a macro the body has not defined runs
    /// the snapshot's meaning (ours may not be the one in force); elsewhere ours, unless made in a
    /// conditional over another definition. Never the snapshot's where the document defined an active character or an odd
    /// name (`odd_defs`): its meanings are lexed with the usual category codes.
    fn call_body(&self, name: &str, def: &Def) -> Option<Rc<MacroBody>> {
        if let Some(snap) = self.opts.snapshot.filter(|_| self.in_body && !self.scopes.iter().any(|s| s.cmds.contains_key(name))) {
            if let Some(e) = snap.get(name) {
                if self.odd_defs {
                    return None;
                }
                let Some(index) = self.opts.index else { return engine_body(snap, name, e, 0).map(Rc::new) };
                return index.bodies.borrow_mut().entry(name.to_string()).or_insert_with(|| engine_body(snap, name, e, 0).map(Rc::new)).clone();
            }
        }
        if def.ambiguous { None } else { def.body.clone() }
    }

    /// The body to run in place of a call of document macro `name` (defined by `def`): the body it
    /// runs here (`call_body`) defines what we cannot name without its arguments (`effects_of` is
    /// opaque), its parameters are the plain ones our signature reads (mandatory, or an optional
    /// first one with a default), it reads no source itself (`\\input`, `\\verb`, an
    /// environment that is not known or is a verbatim one), and it ends every group it begins
    /// (`\\begingroup`, `\\bgroup`, `\\begin`) and no other: one left open would be closed by a
    /// call that is not expanded. Every parameter is one our signature types as run in place
    /// (`Unknown`, `Text`, `Math`), so reading the arguments as tokens records nothing, and reading
    /// them again as typed (`read_args`, `untape`) records nothing twice. `None` past 8 nested
    /// expansions, past `EXPANSION_READS` body tokens read since the current source line began
    /// (so a line of many calls is bounded too), and for a command whose code the document changed
    /// or whose hooks hold code. Such a call is not expanded and opens the world, which is sound.
    fn will_expand(&self, name: &str, def: &Def) -> Option<Expansion> {
        if !matches!(def.origin, Origin::Source { .. })
            || def.purity != Purity::Unknown
            || self.expanding >= 8
            || self.body_reads - self.expansion_start > EXPANSION_READS
            || self.tainted.contains(name)
            || self.hooked(false, name)
        {
            return None;
        }
        let b = self.call_body(name, def)?;
        let kinds = &def.sig.as_ref()?.args;
        if b.params != Some(kinds.len())
            || !kinds.iter().enumerate().all(|(i, a)| {
                matches!(a.ty, Ty::Unknown | Ty::Text | Ty::Math)
                    && match a.kind {
                        Kind::Mandatory => !(i == 0 && b.default.is_some()),
                        Kind::Optional { .. } => i == 0 && b.default.is_some(),
                        _ => false,
                    }
            })
        {
            return None;
        }
        let verbatim = |d: &Def| d.purity.is_verbatim();
        let toks: Vec<&Token> = b.toks.iter().chain(b.default.iter().flatten()).collect();
        let reads_source = toks.iter().enumerate().any(|(i, t)| match &t.tok {
            // \begin{name} of an environment we know that is not a verbatim one.
            Tok::Cs(n) if n == "begin" => {
                let name: String = toks[i + 1..].iter().skip_while(|u| u.cat() == Some(Cat::BeginGroup)).map_while(|u| match &u.tok {
                    Tok::Char(c, cat) if *cat != Cat::EndGroup => Some(*c),
                    _ => None,
                }).collect();
                self.lookup(&name, true).is_none_or(verbatim)
            }
            Tok::Cs(n) => matches!(n.as_str(), "input" | "include" | "verb" | "Verb" | "lstinline" | "mintinline") || self.lookup(n, false).is_some_and(verbatim),
            _ => false,
        });
        if reads_source || !balanced(&toks) {
            return None;
        }
        let e = self.call_effects(&b, 0, &mut HashMap::new());
        e.opaque.then_some(Expansion { body: b, names: e.names })
    }

    /// Whether `toks` hold no command with a key or a database argument (`\\label`, `\\cite`,
    /// `\\bibitem`, `\\addbibresource`, a document macro whose parameter one of those takes). An
    /// expansion that drops such an argument, or stores it where no body scan reads it, would lose
    /// the keys that running it in place records; a command that changes a number needs no such
    /// care, since a definition that stores it is a `Heading` (`label_params`).
    fn names_no_keys(&self, toks: &[Token]) -> bool {
        toks.iter().all(|t| match &t.tok {
            Tok::Cs(n) => self.lookup(n, false).and_then(|d| d.sig.as_ref()).is_none_or(|s| s.args.iter().all(|a| a.ty.key().is_none() && a.ty != Ty::Bib)),
            _ => true,
        })
    }

    /// Puts the tokens of `b` back into the input, as TeX runs a call at `span` of `file`: with
    /// `args` in place of the parameters (`##` becomes `#`), each argument's tokens as read where
    /// it is first used (later uses, and an argument holding body tokens, are body tokens), and
    /// the default where an optional first argument is not given. Body tokens get the call's span.
    /// Returns `false`, and puts nothing back, when a parameter has no argument we can give (one
    /// read from another file, or not given and without a default).
    fn expand(&mut self, b: &MacroBody, args: &[ArgVal], file: usize, span: &Range<usize>) -> bool {
        let body_tok = |t: &Token| Pushed::Tok { file, tok: Token { tok: t.tok.clone(), span: span.clone() }, body: true };
        let mut out: Vec<Pushed> = vec![];
        let mut used = vec![false; args.len()];
        let mut i = 0;
        while i < b.toks.len() {
            let t = &b.toks[i];
            if t.cat() == Some(Cat::Param) {
                match b.toks.get(i + 1).map(|u| &u.tok) {
                    Some(Tok::Char(c, _)) if ('1'..='9').contains(c) => {
                        let k = *c as usize - '1' as usize;
                        let Some(a) = args.get(k) else { return false };
                        if a.present {
                            if a.file != file {
                                return false;
                            }
                            let body = used[k] || a.synthetic;
                            used[k] = true;
                            out.extend(a.tokens.iter().map(|u| Pushed::Tok { file, tok: u.clone(), body }));
                        } else {
                            let (0, Some(d)) = (k, &b.default) else { return false };
                            out.extend(d.iter().map(body_tok));
                        }
                    }
                    Some(Tok::Char(_, Cat::Param)) => out.push(body_tok(t)),
                    _ => return false,
                }
                i += 2;
                continue;
            }
            out.push(body_tok(t));
            i += 1;
        }
        self.pushback.push(Pushed::ExpEnd);
        self.pushback.extend(out.into_iter().rev());
        self.expanding += 1;
        true
    }

    /// Whether running document macro `name`, defined by `d`, may begin or end a group or an
    /// environment that the text around it ends or begins: the body it runs here (`call_body`) is
    /// one we do not hold, is not `balanced`, holds a conditional and a group command (one branch
    /// may hold the `\\begin`, the other the `\\end`), or names a document macro that may. False
    /// for any other command, and for a name in `seen` (already being looked at).
    fn may_unbalance(&self, name: &str, d: &Def, seen: &mut HashSet<String>) -> bool {
        if !matches!(d.origin, Origin::Source { .. }) || !seen.insert(name.to_string()) {
            return false;
        }
        let Some(b) = self.call_body(name, d) else { return true };
        let toks: Vec<&Token> = b.toks.iter().chain(b.default.iter().flatten()).collect();
        let names = || toks.iter().filter_map(|t| match &t.tok {
            Tok::Cs(n) => Some(n.as_str()),
            _ => None,
        });
        !balanced(&toks)
            || (names().any(|n| GROUP_CS.contains(&n)) && names().any(|n| self.may_be_conditional(n)))
            || names().any(|n| self.lookup(n, false).is_some_and(|e| self.may_unbalance(n, e, seen)))
    }

    /// Records `name`, run in the body, as one the document's probes are to measure
    /// (`Analysis::unknown_cmds`), and `probe_root`.
    fn unknown_cmd(&mut self, name: &str, sig: Option<Signature>) {
        self.probe_root();
        self.out.unknown_cmds.push((name.to_string(), sig));
    }

    /// Where an unknown command runs or the world opens in the body inside a macro's expansion:
    /// records the macro whose expansion it is (`exp_root`, which the document calls) as one the
    /// document's probes are to measure. Its probe measures what happens in the state it happens
    /// in, where the name inside may be one no probe can call (`\\@startsection` in a class's
    /// `\\section`, `\\def\\@makefnmark` in `\\maketitle`).
    fn probe_root(&mut self) {
        if let Some(r) = self.exp_root.as_ref().filter(|_| self.in_body && self.expanding > 0) {
            self.out.unknown_cmds.push(r.clone());
        }
    }

    /// Whether the document's one probe of command `name` stands for every call: not when `name` is
    /// a document macro, or the begin command of a document environment, whose effects may depend
    /// on what the call is given (`varies`).
    fn probe_stands(&self, name: &str) -> bool {
        !self.lookup(name, false).is_some_and(|d| self.varies(d)) && !self.lookup(name, true).is_some_and(|d| self.varies(d))
    }

    /// Whether what document macro `d` does may depend on what its call is given, which its probe
    /// does not pass: it has parameters (the probe passes fresh words, or none), or it peeks past
    /// its call (`\\@ifstar` in a macro without parameters; the probe passes no star): its body, or
    /// that of a document macro without parameters it runs, names a command that looks at the next
    /// token, or a copy of a package's command that may read past its signature (`more`). False for
    /// any other command.
    /// Known deviations: a body we do not hold (`\\edef`, `MacroBody`) is not looked at, nor is a
    /// command with arguments that ends a body and so reads them past the call (`\\zzp` with
    /// `\\newcommand\\zzp{\\zzq}`; such a call is usually expanded, `will_expand`).
    fn varies(&self, d: &Def) -> bool {
        const PEEKS: &[&str] = &["@ifstar", "@ifnextchar", "kernel@ifnextchar", "new@ifnextchar", "@ifnch", "futurelet"];
        let source = |d: &Def| matches!(d.origin, Origin::Source { .. });
        let params = |d: &Def| !d.sig.as_ref().is_some_and(|s| s.args.is_empty());
        // A package's command under a name its contract does not have: a copy (`\\let\\zzpeek\\@ifstar`).
        let copy = |n: &str, d: &Def| matches!(&d.origin, Origin::Package(p) if self.db.contracts.get(p).is_none_or(|k| !k.cmds.contains_key(n)));
        if !source(d) {
            return false;
        }
        let mut todo = vec![d];
        let mut seen: HashSet<&str> = HashSet::new();
        while let Some(d) = todo.pop() {
            if params(d) {
                return true;
            }
            let Some(b) = &d.body else { continue };
            for t in &b.toks {
                let Tok::Cs(n) = &t.tok else { continue };
                let c = self.lookup(n, false);
                if PEEKS.contains(&n.as_str()) || n.starts_with("peek_") || c.is_some_and(|c| c.more && copy(n, c)) {
                    return true;
                }
                if let Some(c) = c.filter(|c| source(c) && !params(c)) {
                    if seen.insert(n) {
                        todo.push(c);
                    }
                }
            }
        }
        false
    }

    /// What the document's probes found the begin command `name` and the end command `end` of an
    /// environment define, run outside a group: their effects together, and whether that is all
    /// the two do (`name` was probed, and `end` was too, or is absent, or is pure and untouched by
    /// the preamble: not `tainted`). `None` when neither was probed.
    fn code_probes(&self, name: &str, end: &str) -> Option<(Vec<Effect>, bool)> {
        let dp = self.opts.doc_purity?;
        let (b, e) = (dp.get(name).filter(|_| self.probe_stands(name)), dp.get(end).filter(|_| self.probe_stands(end)));
        if b.is_none() && e.is_none() {
            return None;
        }
        let end_known = e.is_some() || self.lookup(end, false).is_none_or(|d| d.purity == Purity::Pure && !self.tainted.contains(end));
        let es = [b, e].into_iter().flatten().flat_map(|p| if let Purity::Effects(e) = p { e.clone() } else { vec![] }).collect();
        Some((es, b.is_some() && end_known))
    }

    /// May names exist inside environment `name` that do not exist around it?
    fn env_defines(&self, name: &str) -> bool {
        env_defines_by(&self.env_info, name, || self.lookup(name, true))
    }

    /// Binds what environment `name` binds inside, in the current scope, and makes the scope opaque
    /// when that is not all we know. `user_opaque`: for an environment without engine facts, whether
    /// its inside is unknown.
    fn env_names(&mut self, name: &str, user_opaque: bool) {
        match self.env_info.get(name).cloned() {
            Some((binds, inner, closed)) => {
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
                if !closed && name != "document" {
                    self.scopes.last_mut().unwrap().opaque = true;
                    self.scopes.last_mut().unwrap().by = format!("inside {name}");
                }
            }
            None => {
                if user_opaque && name != "document" {
                    self.scopes.last_mut().unwrap().opaque = true;
                    self.scopes.last_mut().unwrap().by = format!("inside {name}");
                }
            }
        }
    }

    /// The names of environment `name` exist from here to the end of the group (`par`: or paragraph).
    fn enter_env(&mut self, name: &str, par: bool) {
        if !self.env_defines(name) {
            return;
        }
        self.scopes.last_mut().unwrap().as_env = Some((name.to_string(), par));
        self.env_names(name, true);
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
    /// other command except the closed family known to print without counting (`QUIET`, and the
    /// engine's characters, math symbols, glue and kerns by their meaning in the snapshot).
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
            Some(_) => match (self.opts.snapshot, self.opts.index) {
                (Some(snap), Some(index)) => !quiet_meaning(snap, &mut index.quiet.borrow_mut(), name, 0),
                (Some(snap), None) => !quiet_meaning(snap, &mut Memo::default(), name, 0),
                _ => QUIET.binary_search(&name).is_err(),
            },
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
                    self.out.regions.push(Region { file, span: group[0].span.start..group[group.len() - 1].span.end, lang: Ty::Bib, sure: !self.unfollowed() });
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
                    // robust command the snapshot hides): a reference whose name is built, so that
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
            self.stop(format!("the analysis stopped after {MAX_STEPS} steps"));
            return false;
        }
        let Some((file, t)) = self.next() else { return false };
        let code_for = if matches!(t.tok, Tok::Cs(_) | Tok::Char(_, Cat::Space)) { vec![] } else { std::mem::take(&mut self.maybe_cs) };
        match &t.tok {
            Tok::Char(_, Cat::BeginGroup) => {
                self.open_group(GroupKind::Brace, file, t.span.clone());
                self.scopes.last_mut().unwrap().code_for = code_for;
                if self.maybe_args {
                    // Possibly an argument of the command before it: run it for its definitions, but
                    // it may be stored, not run.
                    self.scopes.last_mut().unwrap().opaque = true;
                    self.scopes.last_mut().unwrap().by = format!("after \\{}", self.cur_cmd);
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
                if self.maybe_args {
                    self.maybe_cs.push(name.clone());
                } else {
                    self.maybe_cs.clear();
                }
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
        // A token of a macro's body (`expand`): its span is the call's.
        let from_body = self.from_body;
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
        // Hook code, which the snapshot holds too (`hooked`).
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
            "def" | "edef" | "gdef" | "xdef" => return self.tex_def(file, span, global || name.starts_with('g') || name.starts_with('x'), long, after_ea, matches!(name, "edef" | "xdef")),
            "global" => {
                self.global_next = true;
                return;
            }
            // `\\expandafter\\def\\csname NAME\\endcsname`: the parameters and body follow.
            "@namedef" => {
                let a = self.read_arg(&Kind::Mandatory, &Ty::Code);
                if !a.present || !a.tokens.iter().all(|t| matches!(t.tok, Tok::Char(..))) {
                    return self.open_world(file, span.start, "\\@namedef of a computed name".into());
                }
                let n = a.tokens.iter().filter_map(|t| match t.tok { Tok::Char(c, _) => Some(c), _ => None }).collect();
                self.unread((a.file, Token { tok: Tok::Cs(n), span: a.span.clone() }));
                return self.tex_def(file, span, global, long, false, false);
            }
            // etoolbox's, in the preamble: `\AddToHook{begindocument/end}` under the current label.
            "AfterEndPreamble" if !self.in_body && self.opts.snapshot.is_some() && self.lookup(name, false).is_some_and(|d| d.origin == Origin::Package("etoolbox".into())) => {
                self.use_cs(file, span.clone(), name, false);
                let a = self.read_arg(&Kind::Mandatory, &Ty::Code);
                return self.preamble_hook("AddToHook", "begindocument/end", false, vec![(a.file, a.tokens)], file, span);
            }
            "let" | "futurelet" => return self.tex_let(file, span, global, after_ea, name == "futurelet"),
            "NewCommandCopy" | "RenewCommandCopy" | "DeclareCommandCopy" | "NewEnvironmentCopy" | "RenewEnvironmentCopy" | "DeclareEnvironmentCopy" => return self.command_copy(file, span, name),
            "chardef" | "mathchardef" | "Umathchardef" | "Umathcharnumdef" | "countdef" | "dimendef" | "skipdef" | "muskipdef" | "toksdef" | "attributedef" | "luadef" | "font" => {
                return self.tex_shorthand(file, span, global, name == "font", after_ea);
            }
            "begin" => return self.begin(file, span),
            "end" => return self.end(file, span),
            "expandafter" | "relax" | "protect" | "long" | "outer" | "protected" => return,
            "catcode" => {
                // \catcode`\x=n with literals; anything else is opaque.
                self.cat_unknown = true;
                return self.open_world(file, span.start, "\\catcode".into());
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
        match def.as_ref().map(|d| d.cond) {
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
        let status = self.status(def.as_ref().filter(|_| only_in_ok).map(|d| d.certainty), from_body, Self::unpromised(name));
        if status == Status::Undefined {
            self.diag(file, span.clone(), format!("\\{name} is undefined"));
        }
        let sig_known = def.as_ref().map(|d| d.sig.is_some()).unwrap_or(false);
        self.push_use(from_body, Use { file, span: span.clone(), name: name.to_string(), env: false, status, in_body: self.in_body, deferred: false, sig_known, closed: !self.unsure(), why: self.why_unsure() });
        // Code given to a token register in the preamble under a snapshot is stored, not run:
        // judged at \\begin{document} (`stored_code`). In the body, and without a snapshot, it runs
        // in place, which only misses reports. `\toks` takes the register's number first, and the
        // kernel's `\addto@hook` the register.
        let numbered = name == "toks" || name == "addto@hook";
        if !self.in_body && !from_body && (self.toks_register(name) || (numbered && self.opts.snapshot.is_some())) {
            let mut read: Vec<(usize, Token)> = vec![];
            let mut ok = !numbered;
            if numbered {
                self.skip_spaces();
                let digit = |u: &Token| matches!(u.tok, Tok::Char(c, _) if c.is_ascii_digit());
                match self.next() {
                    // A register (`\toks\count@`, `\addto@hook\everypar`).
                    Some((f, u)) if matches!(&u.tok, Tok::Cs(r) if name == "toks" || self.toks_register(r)) => {
                        read.push((f, u));
                        ok = true;
                    }
                    Some((f, u)) if name == "toks" && digit(&u) => {
                        read.push((f, u));
                        while let Some((g, w)) = self.next() {
                            if !digit(&w) {
                                self.unread((g, w));
                                break;
                            }
                            read.push((g, w));
                        }
                        ok = true;
                    }
                    Some(t) => read.push(t),
                    None => {}
                }
            }
            if ok {
                self.skip_spaces();
                let mut next = self.next();
                while next.as_ref().is_some_and(|(_, u)| u.is_char('=') || u.is_cs("expandafter") || u.cat() == Some(Cat::Space)) {
                    next = self.next();
                }
                match next {
                    Some((f, u)) if u.cat() == Some(Cat::BeginGroup) => {
                        let (code, _) = self.read_group(f, u.span.clone());
                        Rc::make_mut(&mut self.stored_code).push(code);
                        return;
                    }
                    Some(u) => read.push(u),
                    None => {}
                }
            }
            for t in read.into_iter().rev() {
                self.unread(t);
            }
        }
        // A line break may number a row anywhere but in the closed family of environments that
        // number nothing (`labels::rows_quiet`) and outside every environment.
        let display = || self.scopes.iter().rev().find_map(|s| match &s.kind {
            GroupKind::Env(e) => Some(!crate::labels::rows_quiet(e)),
            _ => None,
        }) == Some(true);
        let steps = self.in_body && !from_body && self.steps(name, def.as_ref()) && (name != "\\" || display());
        if steps {
            self.mark(MarkKind::Heading, name.to_string(), file, span.clone());
        }
        // A name the analysis does not know, run where the world is open, may redefine what it names.
        if def.is_none() && self.open {
            self.mention_after(file, span.end);
        }
        let Some(def) = def.filter(|_| only_in_ok) else {
            self.maybe_args = true;
            return;
        };
        // `\\expandafter\\newcommand\\x…`: whatever a definer defines after `\\expandafter` is named
        // by what the token after it expands to.
        if after_ea && may_define(&def) {
            self.open_world(file, span.start, format!("\\{name} after \\expandafter, which computes what it defines"));
        }
        let exact = if borrowed || from_body || self.expanding > 0 { None } else { self.exact_sig(name, &def) };
        let typed = !borrowed && !expanded && !from_body && !matches!(def.origin, Origin::Source { .. });
        // Once the world is open nothing is checked: a call is not expanded to keep it closed.
        let expand = if borrowed || self.open { None } else { self.will_expand(name, &def) };
        if !self.loose && expand.is_none() && self.may_unbalance(name, &def, &mut HashSet::new()) {
            self.loose = true;
        }
        self.read_args(Pending { name: name.to_string(), def, args: vec![], next: 0, file, span, global, steps, exact, typed, expand });
    }

    /// Reads the arguments of the command in `p` from the one at `p.next` on, then runs its effects.
    /// When an argument is to be run in place, `p` is left in the scope opened for it and this
    /// continues when that scope closes.
    fn read_args(&mut self, mut p: Pending) {
        if p.expand.is_some() && p.next == 0 {
            self.tape = Some(vec![]);
        }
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
                if let Some(x) = p.exact.as_ref().filter(|_| a.kind == Kind::Mandatory && !self.unsure()) {
                    if let Some(end) = self.missing_arg(p.file, x.args[p.next - 1].long) {
                        let x = x.clone();
                        p.next -= 1;
                        self.report_missing(&p, &x, end);
                        break;
                    }
                }
                // An argument an effect names is data (a name being defined), not text to run now; so is
                // the preamble's hook code where a snapshot stands for the preamble (`finish` scans it).
                let hook = HOOK_CMDS.contains(&p.name.as_str()) && !self.in_body && self.opts.snapshot.is_some();
                let named = hook || matches!(&p.def.purity, Purity::Effects(es) if es.iter().any(|e| e.mentions(&format!("#{}", p.next))));
                // An argument the call would run in place goes into the body instead, when that
                // loses no key it records (`names_no_keys`); else every argument is read again as typed.
                let code = p.expand.is_some();
                let ty = if code || (named && matches!(a.ty, Ty::Unknown | Ty::Text)) { Ty::Code } else { a.ty.clone() };
                let v = self.read_arg(&a.kind, &ty);
                if code && !self.names_no_keys(&v.tokens) {
                    self.untape();
                    p = Pending { expand: None, next: 0, args: vec![], ..p };
                    continue;
                }
                p.args.push(v);
                if self.arg_opened {
                    self.arg_opened = false;
                    self.scopes.last_mut().unwrap().after = After::Args(Box::new(p));
                    return;
                }
            }
        }
        self.tape = None;
        self.finish(p);
    }

    /// Gives back every token `tape` holds, to be read again (see `tape`), and stops taping:
    /// the input is as it was when taping began, with the expansions those tokens had ended
    /// open again (`expanding`).
    /// Requires: what reading the taped tokens recorded may be recorded again, as reading an
    /// argument as `Ty::Code` records nothing (`will_expand` types every parameter so).
    fn untape(&mut self) {
        for t in self.tape.take().into_iter().flatten().rev() {
            self.expanding += usize::from(matches!(t, Pushed::ExpEnd));
            self.pushback.push(t);
        }
    }

    /// The signature the engine reads for `\\name` defined by `def`, when a missing mandatory
    /// argument of it is to be reported here.
    ///
    /// Requires: `\\name` reads what follows it here (see `next_borrowed`).
    /// Returns `Some` only when nothing is unsure here, `def` is definite, its signature is exact
    /// (for a package's command: the engine's own reading of it from the snapshot, with the same
    /// arguments), takes a mandatory argument, and has only `m`, `o`/`O`/`d`/`D` and `s`/`t`
    /// arguments.
    fn exact_sig(&self, name: &str, def: &Def) -> Option<Signature> {
        if self.unsure() || def.certainty != Certainty::Definite {
            return None;
        }
        let sig = def.sig.as_ref()?;
        let exact = match &def.origin {
            _ if sig.exact => sig,
            Origin::Package(_) => self.opts.index?.prims.cmds.get(name)?.sig.as_ref().filter(|s| s.exact && s.spec() == sig.spec())?,
            _ => return None,
        };
        let simple = exact.args.iter().all(|a| matches!(a.kind, Kind::Mandatory | Kind::Optional { .. } | Kind::Flag(_)));
        (simple && exact.mandatory_count() > 0).then(|| exact.clone())
    }

    /// What ends a command's arguments where a mandatory one of `file` is due, if it comes next: a
    /// `}` of a free brace group (`Scope::free`, not an argument), a `\\par` when the argument is
    /// not `long` and every enclosing brace group is free, or the end of the file. The token stays
    /// to be read.
    ///
    /// Promises: `None` where the `}` or `\\par` may be part of a macro's argument (or of a group a
    /// command with a misjudged signature reads as one), since a macro's body continues after it.
    fn missing_arg(&mut self, file: usize, long: bool) -> Option<ArgEnd> {
        self.skip_spaces();
        let Some((f, t)) = self.next() else { return (!self.halted).then_some(ArgEnd::File) };
        let end = if f != file {
            Some(ArgEnd::File)
        } else if t.cat() == Some(Cat::EndGroup) {
            self.scopes.last().is_some_and(|s| s.free && !s.is_arg()).then_some(ArgEnd::Brace)
        } else if !long && (t.tok == Tok::Par || t.is_cs("par")) && self.scopes.iter().all(|s| !s.is_arg() && (s.kind != GroupKind::Brace || s.free)) {
            Some(ArgEnd::Par)
        } else {
            None
        };
        self.unread((f, t));
        end
    }

    /// Reports the command of `p`, whose argument `p.next` of `sig` (mandatory) is missing before
    /// `end`, as an error at the command: `\\frac takes 2 arguments; 1 given · \\frac{#1}{#2} ·
    /// amsmath`, naming the file and line of a definition in the project.
    fn report_missing(&mut self, p: &Pending, sig: &Signature, end: ArgEnd) {
        let n = sig.mandatory_count();
        let given = sig.args[..p.next].iter().filter(|a| a.kind == Kind::Mandatory).count();
        let mut i = 0;
        let shape: String = sig.args.iter().map(|a| match a.kind {
            Kind::Flag(c) => c.to_string(),
            Kind::Optional { open, close, .. } => {
                i += 1;
                format!("{open}#{i}{close}")
            }
            _ => {
                i += 1;
                format!("{{#{i}}}")
            }
        }).collect();
        let site = match &p.def.origin {
            Origin::Source { file, span } => format!(" · {}:{}", self.project.files[*file].0, line_of(&self.project.files[*file].1, span.start) + 1),
            Origin::Package(n) if n != "latex" => format!(" · {n}"),
            _ => String::new(),
        };
        let at = match end {
            ArgEnd::Brace => "",
            ArgEnd::Par => " before \\par",
            ArgEnd::File => " before the end of the file",
        };
        let message = format!("\\{} takes {n} argument{}; {given} given{at} · \\{}{shape}{site}", p.name, if n == 1 { "" } else { "s" }, p.name);
        self.out.diags.push(Diag { file: p.file, span: p.span.clone(), message, error: true });
    }

    /// Runs the effects of a command whose arguments have all been read.
    fn finish(&mut self, p: Pending) {
        let Pending { name, def, args, file, span, global, steps, typed, expand, .. } = p;
        let name = name.as_str();
        if typed {
            self.note_typed(&def, &args);
        }
        if steps {
            // A document macro may use any argument as a number; the others' prose arguments are prose.
            let user = matches!(def.origin, Origin::Source { .. });
            let tys = def.sig.iter().flat_map(|s| s.args.iter().map(|a| &a.ty));
            for (a, ty) in args.iter().zip(tys) {
                if a.present && !a.synthetic && (user || !ty.is_prose()) {
                    let n = std::mem::take(&mut self.cur_cmd);
                    self.mark(MarkKind::Args, String::new(), a.file, a.span.clone());
                    self.cur_cmd = n;
                }
            }
        }
        let more = def.more || def.sig.is_none();
        self.maybe_args = more;
        // A command whose code the document changed (`tainted`), or whose hooks hold code, does
        // what nobody measured. One whose effects we model (`\\input`) still does those, and more.
        // The document's probe ran the command with the snapshot's hooks in force: it stands for them
        // when it is what we take the command to do (a contract's pure command keeps its purity).
        let measured = self.opts.doc_purity.and_then(|d| d.get(name)).is_some_and(|p| *p == def.purity);
        let code: Vec<Vec<Token>> = self.code_args(&def, &args).into_iter().map(|a| a.tokens.clone()).collect();
        let changed = self.tainted.contains(name) || (self.hooked(false, name) && !measured) || !code.is_empty();
        // Under a snapshot the preamble's key code may have been stored, not run (enumitem's
        // `\\setlist{before=..}`): what it defines where the body runs it is in no snapshot. Judged
        // again at \\begin{document}, with the snapshot's meanings (`\\small` is the class's there).
        if !code.is_empty() && !self.in_body && self.opts.snapshot.is_some() {
            Rc::make_mut(&mut self.stored_code).extend(code);
        }
        let more_effects = changed && matches!(def.purity, Purity::Effects(_));
        let def = if changed && !more_effects { Def { purity: Purity::Unknown, effectful: true, ..def } } else { def };
        if HOOK_CMDS.contains(&name) && !self.in_body && self.opts.snapshot.is_some() {
            let hook = args.first().map(|h| h.text(self.project)).unwrap_or_default();
            let label = name == "AddToHook" && args.get(1).is_some_and(|a| a.present);
            let code: Vec<(usize, Vec<Token>)> = args.iter().filter(|a| a.present).map(|a| (a.file, a.tokens.clone())).collect();
            self.preamble_hook(name, hook.trim(), label, code, file, span.clone());
        }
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
                if !user && self.in_body {
                    self.unknown_cmd(name, def.sig.clone());
                }
                if !user && !self.opts.assume_pure {
                    for a in args.iter().filter(|a| a.present) {
                        let t = a.text(self.project);
                        self.mention(&t);
                    }
                }
                // What a document macro's body does now (`effects_of`), for one whose body we know
                // while the world is closed (for a call to be expanded, `will_expand` worked it out
                // with the meanings in force at the call, which reading its arguments as tokens does
                // not change); what its definition's scan said otherwise.
                let (effectful, names) = if let Some(x) = &expand {
                    (true, x.names.clone())
                } else {
                    match def.body.as_ref().filter(|_| user && !changed && !self.open).map(|_| self.call_body(name, &def)) {
                        Some(Some(b)) => {
                            let e = self.call_effects(&b, 0, &mut HashMap::new());
                            (e.opaque, e.names)
                        }
                        Some(None) => (true, vec![]),
                        None => (def.effectful || def.ambiguous, def.body_defs.clone()),
                    }
                };
                // `\\hide{figure}` with `\\newcommand\\hide[1]{\\RenewEnviron{#1}{}}`.
                if user && (effectful || !names.is_empty()) {
                    for a in args.iter().filter(|a| a.present) {
                        let t = a.text(self.project);
                        self.mention(&t);
                    }
                }
                // A body that defines what we cannot name runs here as TeX runs it (`will_expand`).
                if let Some(x) = expand.filter(|_| user && effectful) {
                    if self.expanding == 0 {
                        self.exp_root = Some((name.to_string(), def.sig.clone()));
                    }
                    if self.expand(&x.body, &args, file, &span) {
                        self.maybe_args = false;
                        return;
                    }
                }
                if user {
                    // A body that runs nothing unknown (not `effectful`) gives them code that defines
                    // at most the names it writes out, each defined here as possible already; the
                    // meaning before, which may still be in force, must define nothing too.
                    for n in &names {
                        let pure = !effectful && self.lookup(n, false).is_none_or(|o| o.purity == Purity::Pure);
                        let purity = if pure { Purity::Pure } else { Purity::Unknown };
                        let d = Def { more: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, purity) };
                        self.define(n.clone(), false, d, true);
                    }
                    if effectful {
                        if self.in_body && !def.computed_def {
                            self.unknown_cmd(name, def.sig.clone());
                        }
                        self.open_world(file, span.start, format!("ran \\{name}, whose body defines something"));
                    }
                } else if def.sig.is_none() && !self.opts.assume_pure {
                    self.open_world(file, span.start, format!("ran \\{name}: arguments and effects unknown"));
                } else if !self.opts.assume_pure {
                    self.open_world(file, span.start, format!("ran \\{name}: effects unknown"));
                } else if self.in_body && self.opts.snapshot.is_some() && std::env::var("LSP_UNK").is_ok() {
                    eprintln!("UNK\t{name}\t{}\t{}\t{:?}\t{}", self.project.files[file].0, def.sig.is_none(), def.origin, self.scopes.iter().rev().find_map(|s| match &s.kind { GroupKind::Env(e) => Some(e.clone()), _ => None }).unwrap_or_default());
                }
            }
        }
        if more_effects {
            if self.in_body {
                self.unknown_cmd(name, def.sig.clone());
            }
            if !self.opts.assume_pure {
                self.open_world(file, span.start, format!("ran \\{name}, whose code the document changed"));
            }
        }
    }

    /// The preamble's hook code (`code`, with the other arguments of `\\name`, which adds it to hook
    /// `hook`, under the label given when `label`), where a snapshot stands for the preamble: the
    /// snapshot holds the code but not what it defines where the body runs it. A command's and an
    /// environment's hook code is theirs (`hooked`); the `begindocument…` hooks ran before the
    /// snapshot and the `enddocument…` ones run after the body; any other hook's code that may
    /// define opens the world at \\begin{document}. But `oracle/truth.sh` takes the snapshot in
    /// `begindocument/end` under the top-level label: that hook's code from the document's own files
    /// without a label (etoolbox's `\\AfterEndPreamble` too), and its next code, run after it, so
    /// they are read at \\begin{document} (`deferred`). Without a snapshot, hook code runs in place
    /// (`read_arg`): what it defines exists from here on, before the engine has it, which only
    /// misses reports.
    fn preamble_hook(&mut self, name: &str, hook: &str, label: bool, code: Vec<(usize, Vec<Token>)>, file: usize, span: Range<usize>) {
        let after = hook == "begindocument/end" && (name == "AddToHookNext" || (!label && self.local_pkg_depth.is_empty()));
        if after {
            self.deferred.extend(code.last().cloned());
            return;
        }
        let begin = !name.contains("Environment") && hook.starts_with("begindocument");
        for (f, toks) in code {
            let opaque = self.scan_body(f, &toks);
            if opaque || !self.last_body_defs.borrow().is_empty() {
                self.open_world(file, span.start, format!("\\{name} with code that may define"));
                self.hooks_define |= !name.contains("Environment") && !["cmd/", "env/", "begindocument", "enddocument"].iter().any(|p| hook.starts_with(p));
            }
            if begin {
                self.begin_hook_code(&toks);
            }
        }
    }

    /// The arguments of a call of an engine or package command whose effects are known (`def`)
    /// that may define what those effects leave out: a key list, a number or an optional argument,
    /// which the analyzer does not run, holding code that may define (`code_may_define`; not an
    /// argument an effect names). The command may run it (adjustbox's `execute=` key, siunitx's
    /// numbers with `parse-numbers=false`), there or later, from where it stored it (enumitem's
    /// `\\setlist{before=..}`).
    /// Known deviation: other arguments read as tokens (a dimension, a TikZ path's node texts, a
    /// column specification) are not looked at.
    fn code_args<'b>(&self, def: &Def, args: &'b [ArgVal]) -> Vec<&'b ArgVal> {
        if def.purity == Purity::Unknown || matches!(def.origin, Origin::Source { .. }) {
            return vec![];
        }
        let Some(sig) = &def.sig else { return vec![] };
        args.iter().zip(&sig.args).enumerate().filter(|(i, (a, spec))| {
            let named = matches!(&def.purity, Purity::Effects(es) if es.iter().any(|e| e.mentions(&format!("#{}", i + 1))));
            let unrun = matches!(spec.ty, Ty::Keys(_) | Ty::Number) || matches!(spec.kind, Kind::Optional { .. });
            a.present && unrun && !named && self.code_may_define(&a.tokens)
        }).map(|(_, (a, _))| a).collect()
    }

    /// Code that the `\\begin{document}` hooks run (`\\AtBeginDocument`, `\\AddToHook{begindocument…}`),
    /// given in the preamble under a snapshot, which is taken after it ran and holds what it did:
    /// it is not read. The names it writes out as definitions (`effects_of`) lose the meaning the
    /// reading gave them (`\\AtBeginDocument{\\renewcommand\\zzf[1]{#1}}` over a two-argument
    /// `\\zzf`): each is a command whose arguments we do not know and whose effects the snapshot's
    /// meaning decides (`adopt_snapshot`). What that meaning calls is tainted as for any
    /// redefinition (`define`). A scratch macro (`SCRATCH`) is set where it is run. Code it gives
    /// a hook may run after the snapshot (`preamble_hook`): the world opens at \\begin{document}.
    /// Known deviation: what code we cannot follow there (an unknown command, a computed name)
    /// redefines is not seen, as for such code anywhere in the preamble.
    fn begin_hook_code(&mut self, toks: &[Token]) {
        for n in self.effects_of(toks, 0, &mut HashMap::new()).names.into_iter().filter(|n| !SCRATCH.contains(&n.as_str())) {
            self.define(n, false, Def { more: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, Purity::Unknown) }, true);
        }
        // What it gives a token register runs in the body, after the snapshot (`\\everypar`), as
        // may what it gives a command that stores code (`code_args`: enumitem's `\\setlist`).
        let mut code = self.toks_code(toks);
        code.extend(self.stored_args(toks, 0));
        Rc::make_mut(&mut self.stored_code).extend(code);
        self.hooks_define |= toks.iter().any(|t| matches!(&t.tok, Tok::Cs(n) if HOOK_CMDS.contains(&n.as_str()) || n == "AfterEndPreamble"));
    }

    /// Whether the snapshot holds `name` as a token register (`\\everypar`, a `\\newtoks`).
    fn toks_register(&self, name: &str) -> bool {
        self.opts.snapshot.and_then(|s| s.get(name)).is_some_and(|e| e.c == "assign_toks")
    }

    /// The code `toks` gives token registers (`toks_register`), written out: the group after a
    /// register, an `=`, spaces and `\\expandafter`s (`\\everypar\\expandafter{\\the\\everypar..}`).
    /// `\\toks` with the register's number counts (`\\toks0={..}`), and so does the kernel's
    /// `\\addto@hook\\everypar{..}`, whose register and group are written out the same way.
    /// Known deviation: code another macro stores there is not seen.
    fn toks_code(&self, toks: &[Token]) -> Vec<Vec<Token>> {
        let mut out = vec![];
        for (i, t) in toks.iter().enumerate() {
            let numbered = t.is_cs("toks");
            if !matches!(&t.tok, Tok::Cs(n) if self.toks_register(n)) && !numbered {
                continue;
            }
            // `\\toks` takes the register's number first: digits, or a register (`\\count@`).
            let number = |j: usize, u: &Token| numbered && (matches!(u.tok, Tok::Char(c, _) if c.is_ascii_digit()) || (j == 0 && matches!(u.tok, Tok::Cs(_))));
            let Some(open) = toks[i + 1..].iter().enumerate().position(|(j, u)| !(number(j, u) || u.is_char('=') || u.is_cs("expandafter") || u.cat() == Some(Cat::Space))).map(|j| i + 1 + j) else { continue };
            if toks[open].cat() != Some(Cat::BeginGroup) {
                continue;
            }
            let mut depth = 0;
            let end = toks[open..].iter().position(|u| {
                depth += match u.cat() {
                    Some(Cat::BeginGroup) => 1,
                    Some(Cat::EndGroup) => -1,
                    _ => 0,
                };
                depth == 0
            });
            out.push(toks[open + 1..end.map_or(toks.len(), |e| open + e)].to_vec());
        }
        out
    }

    /// The arguments in `toks` (code not read: `begin_hook_code`) of each call of a command that may
    /// store code it is given (`code_args`), split as the command's signature reads them; where an
    /// argument's form is not one split here, every token after the command. The bodies of the
    /// document macros `toks` names are looked at too, to `depth` 8 (all their tokens past it).
    /// Known deviation: as in `effects_of`, a body we do not hold (`\\edef`) is not looked at.
    fn stored_args(&self, toks: &[Token], depth: u32) -> Vec<Vec<Token>> {
        let mut out = vec![];
        for (i, t) in toks.iter().enumerate() {
            let Tok::Cs(n) = &t.tok else { continue };
            let Some(d) = self.lookup(n, false) else { continue };
            if let Some(b) = d.body.as_ref().filter(|_| matches!(d.origin, Origin::Source { .. })) {
                if depth < 8 {
                    out.extend(self.stored_args(&b.toks, depth + 1));
                } else {
                    out.push(b.toks.clone());
                }
            }
            let Some(sig) = d.sig.as_ref().filter(|_| d.purity != Purity::Unknown && !matches!(d.origin, Origin::Source { .. })) else { continue };
            let mut args = vec![];
            let mut j = i + 1;
            for a in &sig.args {
                while toks.get(j).is_some_and(|u| u.cat() == Some(Cat::Space)) {
                    j += 1;
                }
                let (open, close) = match &a.kind {
                    Kind::Mandatory if toks.get(j).is_some_and(|u| u.cat() != Some(Cat::BeginGroup)) => {
                        args.push(ArgVal { file: 0, tokens: toks[j..j + 1].to_vec(), span: 0..0, present: true, synthetic: true });
                        j += 1;
                        continue;
                    }
                    Kind::Mandatory => ('{', '}'),
                    Kind::Optional { open, close, .. } => (*open, *close),
                    Kind::Flag(c) => {
                        let present = toks.get(j).is_some_and(|u| u.is_char(*c));
                        args.push(ArgVal { file: 0, tokens: vec![], span: 0..0, present, synthetic: true });
                        j += usize::from(present);
                        continue;
                    }
                    _ => {
                        args.clear();
                        out.push(toks[i + 1..].to_vec());
                        break;
                    }
                };
                if !toks.get(j).is_some_and(|u| u.is_char(open)) {
                    args.push(ArgVal { file: 0, tokens: vec![], span: 0..0, present: false, synthetic: true });
                    continue;
                }
                // To the `close` at brace depth 0 (the `}` that ends a braced one).
                let mut depth = 0i32;
                let Some(end) = toks[j..].iter().position(|u| {
                    depth += match u.cat() {
                        Some(Cat::BeginGroup) => 1,
                        Some(Cat::EndGroup) => -1,
                        _ => 0,
                    };
                    depth == 0 && (open == '{' || u.is_char(close))
                }) else {
                    args.clear();
                    out.push(toks[i + 1..].to_vec());
                    break;
                };
                args.push(ArgVal { file: 0, tokens: toks[j + 1..j + end].to_vec(), span: 0..0, present: true, synthetic: true });
                j += end + 1;
            }
            out.extend(self.code_args(d, &args).into_iter().map(|a| a.tokens.clone()));
        }
        out
    }

    /// Whether `toks`, run with the meanings in force here, may define (`effects_of`).
    fn code_may_define(&self, toks: &[Token]) -> bool {
        toks.iter().any(|t| matches!(t.tok, Tok::Cs(_))) && {
            let e = self.effects_of(toks, 0, &mut HashMap::new());
            e.opaque || !e.names.is_empty()
        }
    }

    fn use_cs(&mut self, file: usize, span: Range<usize>, name: &str, env: bool) {
        let status = self.status(self.lookup(name, env).map(|d| d.certainty), self.from_body, Self::unpromised(name));
        self.push_use(self.from_body, Use { file, span, name: name.to_string(), env, status, in_body: self.in_body, deferred: false, sig_known: true, closed: !self.unsure(), why: self.why_unsure() });
    }

    /// The status of a use: `Defined` with the certainty of the definition `found`; without one,
    /// `Unknown` where something here is unsure, for a token of a macro's body (`from_body`: its
    /// span is the call's, so nothing is reported there) or when `maybe` (the caller's reason the
    /// name may exist); else `Undefined`. The one rule every recorded use goes through.
    fn status(&self, found: Option<Certainty>, body: bool, maybe: bool) -> Status {
        match found {
            Some(c) => Status::Defined(c),
            None if maybe || body || self.unsure() => Status::Unknown,
            None => Status::Undefined,
        }
    }

    /// Records use `u`, unless it was read from a macro's body (`body`): a body token has the
    /// call's span (`expand`), where no use of its own is.
    fn push_use(&mut self, body: bool, u: Use) {
        if !body {
            self.out.uses.push(u);
        }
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
        self.last_computed.set(false);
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
                    Err(()) => return self.open_world(file, span.start, "definition of a computed name".into()),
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
                        let (computed, opens) = (self.last_computed.get(), self.last_opens.get());
                        let e2 = body_effectful(self, Some(b));
                        self.last_body_defs.borrow_mut().extend(names);
                        self.last_computed.set(computed || self.last_computed.get());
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
                        self.last_computed.set(false);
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
                    if let (true, Some(sig)) = (ef.verb == Verb::Cmd, &d.sig) {
                        d.body = Some(Rc::new(MacroBody::new(&body.tokens, default.map(|a| a.tokens.as_slice()), Some(sig.args.len()))));
                    }
                }
                // `short=#i`: the definition is exactly this one (`\\newcommand`), and not `\\long`
                // when argument i is given (`\\newcommand*`). Only for a name undefined before: the
                // engine keeps an existing definition where `\\newcommand` stops on it.
                let fresh = self.lookup(&n, false).is_none();
                if let (Some(short), Some(sig)) = (opt(Opt::Short).filter(|_| fresh).map(|r| Self::arg_ref(args, r).is_some_and(|a| a.present)), d.sig.as_mut()) {
                    sig.exact = true;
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
                    Err(()) => return self.open_world(file, span.start, "definition of a computed name".into()),
                };
                if self.kept(&n, false, ef, file, &span) {
                    return;
                }
                // `args=s|o|m:cite`: the signature is the contract's (`\\DeclareCiteCommand`), not an argument.
                let sig = match opt(Opt::Args) {
                    Some(a) => sig::parse_contract(&a.replace('|', " ")),
                    // `exact=1`: the specification is the definition, for a name undefined before (the
                    // engine keeps an existing one where `\\NewDocumentCommand` stops on it, and
                    // `exact` is not given where it always does, as with `\\ProvideDocumentCommand`).
                    None => {
                        let exact = opt(Opt::Exact).is_some() && self.lookup(&n, false).is_none();
                        opt(Opt::Spec).and_then(|r| Self::arg_ref(args, r)).and_then(|a| sig::parse(&a.text(self.project))).map(|s| Signature { exact, ..s })
                    }
                };
                let eff = body_effectful(self, opt(Opt::Body));
                let mut d = self.user_def(sig, file, span.clone(), eff);
                if let Some(body) = opt(Opt::Body).and_then(|r| Self::arg_ref(args, r)) {
                    if let Some(sig) = d.sig.as_mut() {
                        self.type_params(sig, &body.tokens);
                    }
                    d.numbers = self.label_params(d.sig.as_mut(), &body.tokens, file);
                    d.body = Some(Rc::new(MacroBody::new(&body.tokens, None, None)));
                }
                d.local = local;
                self.define(n, false, d, global);
            }
            Verb::Env | Verb::Xenv => {
                let n = match resolve(target, false) {
                    Ok(Some(n)) => n,
                    Ok(None) => return,
                    Err(()) => return self.open_world(file, span.start, "definition of a computed name".into()),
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
                    let (computed, opens) = (self.last_computed.get(), self.last_opens.get());
                    eff |= body_effectful(self, Some(e));
                    self.last_body_defs.borrow_mut().extend(names);
                    self.last_computed.set(computed || self.last_computed.get());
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
                    Err(()) => return self.open_world(file, span.start, "definition of a computed name".into()),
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
                // Options change what a package defines (mnras defines \\citep only with usenatbib); the
                // contracts describe the package without options.
                if let Some(o) = opt(Opt::Options).and_then(|r| Self::arg_ref(args, r)).filter(|o| o.present && !o.text(self.project).is_empty()) {
                    if !self.opts.ignore_options {
                        let why = format!("{names} loaded with options [{}]", o.text(self.project).chars().take(30).collect::<String>());
                        self.open_world(file, span.start, why);
                    }
                }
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
                        self.open_world(file, span.start, "package with a computed name".into());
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
                    // Read again inside itself: the engine stops when it runs out of input levels,
                    // or a conditional stops the recursion where we may not follow; each file is on
                    // the stack once, which bounds the reading (2^depth reads otherwise).
                    Some(f) if self.sources.iter().any(|s| s.file == f) => {
                        let why = format!("input of {} while it is being read", self.project.files[f].0);
                        self.open_world(file, span.start, why)
                    }
                    Some(f) => self.push_file(f),
                    None => {
                        // What the file holds may define any citation key (`\\bibitem`s): a built name.
                        self.out.marks.push(Mark { kind: MarkKind::Def(Ns::Cite), name: "#".into(), file, span: span.start..span.start, sure: false, skipped: self.dead != 0 });
                        self.open_world(file, span.start, format!("cannot find input {n}"))
                    }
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
                if self.cond_depth > 0 || self.scopes.iter().any(Scope::hides) {
                    // Deferred from code that may not run: we cannot say what \begin{document} will run.
                    self.open_world(file, span.start, "code deferred from a place that may not run".into());
                } else if let Some(a) = Self::arg_ref(args, target) {
                    // Without a snapshot the deferred code is read at \\begin{document}; with one it
                    // is not (`begin_hook_code`), but what it names may have been redefined there.
                    let t = a.text(self.project);
                    self.mention(&t);
                    let toks = a.tokens.clone();
                    if self.opts.snapshot.is_some() && !self.in_body {
                        self.begin_hook_code(&toks);
                    } else {
                        self.deferred.push((a.file, toks));
                    }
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
        } else {
            self.open_world(file, span.start, "\\csname with a computed name".into());
        }
    }

    /// The control sequence a definer defines, read as the engine reads it: `\\csname…\\endcsname`
    /// is the name it builds; `\\expandafter` there leaves the name after it as written and expands
    /// what follows that name (`Defined::then_expanded`). `borrowed`: the definer came after an
    /// `\\expandafter`, which expands the name's token first.
    /// Returns `None` at the end of the input or when the name is computed by means the analysis
    /// does not follow (then the world is open).
    fn read_defined_cs(&mut self, borrowed: bool, file: usize, at: usize) -> Option<Defined> {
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
            self.open_world(file, at, "definition of a name computed by \\expandafter".into());
            return None;
        }
        Some(Defined { file: f, tok: t, then_expanded: false })
    }

    /// `\\def` and its kin after the prefixes `global` and `long`; `borrowed`: after `\\expandafter`;
    /// `edef`: the body is expanded first (`\\edef`, `\\xdef`), so the definition keeps no body.
    fn tex_def(&mut self, file: usize, span: Range<usize>, global: bool, long: bool, borrowed: bool, edef: bool) {
        let Some(Defined { file: f, tok: t, then_expanded }) = self.read_defined_cs(borrowed, file, span.start) else { return };
        if matches!(&t.tok, Tok::Cs(n) if !n.chars().all(|c| c.is_alphabetic() || "@_:".contains(c)) && n.chars().count() > 1) {
            self.odd_defs = true;
        }
        let Tok::Cs(name) = t.tok.clone() else {
            self.odd_defs = true;
            self.open_world(file, span.start, "\\def of something that is not a name".into());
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
                    self.open_world(file, span.start, "definition whose parameters or body \\expandafter computes".into());
                    return;
                }
            }
            expand_in = expand_in.and_then(|k| k.checked_sub(1));
            if u.cat() == Some(Cat::BeginGroup) {
                let (body, _) = self.read_group(g, u.span.clone());
                let eff = self.scan_body(g, &body);
                let mut sig = crate::engine::sig_from_params(&params);
                // Undelimited parameters only (`#1#2`): what `sig_from_params` reads exactly.
                sig.exact = params.as_bytes().chunks(2).all(|c| c.len() == 2 && c[0] == b'#' && c[1].is_ascii_digit());
                for a in &mut sig.args {
                    a.long = long;
                }
                self.type_params(&mut sig, &body);
                let numbers = self.label_params(Some(&mut sig), &body, f);
                let mut d = self.user_def(Some(sig), f, t.span.clone(), eff);
                d.numbers = numbers;
                d.body = as_written.then(|| Rc::new(MacroBody::new(&body, None, plain_params(&params))));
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
                Tok::Par => {
                    self.diag(g, u.span.clone(), "\\def without a body".into());
                    return;
                }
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
    fn tex_let(&mut self, file: usize, span: Range<usize>, global: bool, borrowed: bool, future: bool) {
        let Some(Defined { file: f, tok: t, then_expanded }) = self.read_defined_cs(borrowed, file, span.start) else { return };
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
    /// `\\endb` so, and environment `a` gets `b`'s definition, its code not known (`tainted`): what
    /// the engine found inside `a` or `b` is about other code. A name not written out opens the world.
    fn command_copy(&mut self, file: usize, span: Range<usize>, cmd: &str) {
        self.use_cs(file, span.clone(), cmd, false);
        let env = cmd.contains("Environment");
        let (a, b) = (self.read_arg(&Kind::Mandatory, &Ty::Code), self.read_arg(&Kind::Mandatory, &Ty::Code));
        let name_of = |me: &Self, x: &ArgVal| if env { Some(x.text(me.project)).filter(|t| !t.is_empty() && !t.contains(['\\', '#', '{', '}', '~'])) } else { x.cs() };
        let (Some(name), Some(src)) = (name_of(self, &a), name_of(self, &b)) else {
            return self.open_world(file, span.start, "copy of a name not written out".into());
        };
        let pairs = if env { vec![(format!("end{name}"), format!("end{src}")), (name.clone(), src.clone())] } else { vec![(name.clone(), src.clone())] };
        if env {
            let d = self.lookup(&src, true).cloned().unwrap_or_else(|| Def::new(None, Certainty::Possible, Origin::Primitive, Purity::Unknown));
            Rc::make_mut(&mut self.tainted).insert(name.clone());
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
    /// A copy of a command that begins or ends a group (`\\let\\bc\\begin`) runs where we do not
    /// follow what it opens or ends (`loose`).
    fn let_copy(&mut self, src: &str, file: usize, span: &Range<usize>) -> Def {
        self.loose |= GROUP_CS.contains(&src);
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
            None if self.unsure() || self.lookup(src, true).is_some() || src.strip_prefix("end").is_some_and(|e| self.lookup(e, true).is_some()) => {
                Def { more: true, local: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, Purity::Unknown) }
            }
            None => Def { local: true, ..Def::new(Some(Signature::default()), Certainty::Possible, Origin::Primitive, Purity::Pure) },
        }
    }

    /// `\chardef\x=…`, the register definers (`\countdef\x=…`) and `\font\x=…`: `\x` becomes a
    /// token that takes no argument and defines nothing; the value after it is left to the main loop.
    /// `\font` not followed by a name (`\fontdimen2\font=…`) defines nothing; `\fontname` reads the
    /// `\font` after it, so it never gets here.
    fn tex_shorthand(&mut self, file: usize, span: Range<usize>, global: bool, font: bool, borrowed: bool) {
        let Some(Defined { file: f, tok: t, .. }) = self.read_defined_cs(borrowed, file, span.start) else { return };
        let Tok::Cs(name) = t.tok.clone() else {
            self.unread((f, t));
            if !font {
                self.open_world(file, span.start, "shorthand definition of something that is not a name".into());
            }
            return;
        };
        self.last_body_defs.borrow_mut().clear();
        self.last_computed.set(false);
        self.last_opens.set(false);
        let mut d = self.user_def(Some(Signature::default()), f, t.span.clone(), false);
        d.purity = Purity::Pure;
        // A register (`\\countdef\\x=…`) may be a counter.
        d.numbers = !font;
        d.local = !global;
        self.define(name, false, d, global);
    }

    /// Replaces what the preamble analysis believes by what the engine recorded. A name the analysis
    /// also knows keeps its contract (typed arguments, effects); a name only the engine knows gets the
    /// signature read from its meaning and unknown effects.
    /// At `\begin{document}` with the engine's snapshot: the names are exactly the engine's. The
    /// preamble's definitions stay where the engine holds the name (they know more: signatures,
    /// purity); the engine's own definitions fill in the rest; a macro only the engine knows defines
    /// nothing when its body names only commands that define nothing. What a previous run worked out
    /// here (`prev_body`) is reused for the names whose inputs did not change.
    fn adopt_snapshot(&mut self, snap: &crate::engine::Dump) {
        #[cfg(not(target_arch = "wasm32"))]
        let t0 = std::time::Instant::now();
        #[cfg(not(target_arch = "wasm32"))]
        macro_rules! lap { ($w:expr) => { if std::env::var("LSP_TIME").is_ok() { eprintln!("adopt {} {:.1} ms", $w, t0.elapsed().as_secs_f64() * 1e3); } } }
        #[cfg(target_arch = "wasm32")]
        macro_rules! lap { ($w:expr) => {} }
        let local;
        let index: &SnapIndex = match self.opts.index {
            Some(i) => i,
            None => {
                local = self.own_index.get_or_insert_with(|| Rc::new(SnapIndex::new(snap))).clone();
                &local
            }
        };
        // The open scopes become one more layer of the preamble.
        let mut top_c = HashMap::new();
        let mut top_e = HashMap::new();
        for sc in self.scopes.drain(..) {
            top_c.extend(sc.cmds);
            top_e.extend(sc.envs);
        }
        let below = if top_c.is_empty() && top_e.is_empty() { self.base.clone() } else { Rc::new(Base { cmds: top_c, envs: top_e, parent: Some(self.base.clone()), depth: self.base.depth + 1, body: None }) };
        // What `lookup` sees from here on (`probe_stands`): the whole preamble.
        self.base = below.clone();
        // With the previous run's names at \begin{document} and nothing changed in the environments,
        // only the preamble names that changed since are classified again.
        let fast = self.prev_body.clone().and_then(|pb| {
            let pi = pb.body.as_ref()?;
            if !Rc::ptr_eq(&pi.prims, &index.prims) || !(Rc::ptr_eq(&pi.env_info, &self.env_info) || *pi.env_info == *self.env_info) {
                return None;
            }
            let pbelow = pb.parent.as_ref()?;
            if !Base::changed_names(pbelow, &below, true)?.is_empty() {
                return None;
            }
            let changed: Vec<String> = Base::changed_names(pbelow, &below, false)?.into_iter().map(str::to_string).collect();
            Some((pb.clone(), changed))
        });
        let mut vis: HashMap<&str, &Def> = HashMap::new();
        let mut vis_e: HashMap<&str, &Def> = HashMap::new();
        let mut hidden = HashSet::new();
        let mut hidden_envs = HashSet::new();
        let mut fixed: HashMap<String, Def> = HashMap::new();
        let mut fixed_envs: HashMap<String, Def> = HashMap::new();
        let mut env_only_added: Vec<String> = vec![];
        if let Some((pb, changed)) = &fast {
            let pi = pb.body.as_ref().unwrap();
            hidden = pi.hidden.clone();
            hidden_envs = pi.hidden_envs.clone();
            fixed = pi.fixed.clone();
            fixed_envs = pi.fixed_envs.clone();
            let changed_set: HashSet<&str> = changed.iter().map(String::as_str).collect();
            for n in &pi.env_only_added {
                if !changed_set.contains(n.as_str()) {
                    if let Some(d) = below.get(n, false) {
                        Rc::make_mut(&mut self.env_only).insert(n.clone(), d.clone());
                        env_only_added.push(n.clone());
                    }
                }
            }
            for n in changed {
                hidden.remove(n);
                fixed.remove(n);
            }
        } else {
            for l in below.layers().into_iter().rev() {
                vis.extend(l.cmds.iter().map(|(n, d)| (n.as_str(), d)));
                vis_e.extend(l.envs.iter().map(|(n, d)| (n.as_str(), d)));
            }
            for (&n, &d) in &vis_e {
                if snap.contains_key(n) && snap.contains_key(&format!("end{n}")) {
                    if d.certainty != Certainty::Definite {
                        let mut d = d.clone();
                        d.certainty = Certainty::Definite;
                        fixed_envs.insert(n.to_string(), d);
                    }
                } else {
                    hidden_envs.insert(n.to_string());
                }
            }
        }
        // The preamble names classified against the snapshot: the changed ones in the fast case.
        let classify: Vec<(&str, &Def)> = match &fast {
            Some((_, changed)) => changed.iter().filter_map(|n| Some((n.as_str(), below.get(n, false)?))).collect(),
            None => vis.iter().map(|(&n, &d)| (n, d)).collect(),
        };
        for (n, d) in classify {
            let in_snap = snap.contains_key(n);
            if in_snap && !d.only_in.is_empty() {
                // The engine holds this name outside the environment too, with a meaning of its own.
                Rc::make_mut(&mut self.env_only).insert(n.to_string(), d.clone());
                env_only_added.push(n.to_string());
                hidden.insert(n.to_string());
            } else if in_snap {
                if d.certainty != Certainty::Definite {
                    let mut d = d.clone();
                    d.certainty = Certainty::Definite;
                    fixed.insert(n.to_string(), d);
                }
            } else if d.only_in.is_empty() {
                hidden.insert(n.to_string());
            }
        }
        // A preamble name as the body's closure reads it.
        let fast_on = fast.is_some();
        let look = |n: &str| -> Option<&Def> { if fast_on { below.get(n, false) } else { vis.get(n).copied() } };
        let look_e = |n: &str| -> Option<&Def> { if fast_on { below.get(n, true) } else { vis_e.get(n).copied() } };
        let prims = &index.prims;
        lap!(format!("visible ({} names, {} hidden)", vis.len(), hidden.len()));
        if let Some(dp) = self.opts.doc_purity {
            let changed: Option<HashSet<&str>> = fast.as_ref().map(|(_, c)| c.iter().map(String::as_str).collect());
            for (n, p) in dp {
                if changed.as_ref().is_some_and(|c| !c.contains(n.as_str())) {
                    continue;
                }
                let d = fixed.get(n).or_else(|| if hidden.contains(n) { None } else { look(n) }).or_else(|| prims.cmds.get(n));
                if let Some(d) = d.filter(|_| self.probe_stands(n)) {
                    // A macro that defines a name it computes is not known by one call. A contract's
                    // pure command is probed only where the preamble changed what it calls
                    // (`taint_callers`): a probe that saw it define tells.
                    let broken = d.purity == Purity::Pure && *p != Purity::Pure && matches!(d.origin, Origin::Package(_));
                    if broken || (d.purity == Purity::Unknown && !(d.computed_def && *p == Purity::Pure)) {
                        let mut d = d.clone();
                        d.purity = p.clone();
                        d.effectful = false;
                        d.body_defs.clear();
                        fixed.insert(n.clone(), d);
                    }
                }
            }
        }
        // A contract's command that defines nothing, whose meaning in the snapshot defines a public
        // name written out (`\\DeclareRobustCommand\\\\{\\gdef\\x{}..}` in a package without a
        // contract): the contract describes a meaning no longer in force. The document's probe of
        // it, which ran that meaning, tells instead.
        let mut broken: Vec<(String, Def)> = vec![];
        below.each(false, &mut |n, d| {
            let probed = self.opts.doc_purity.is_some_and(|dp| dp.contains_key(n.as_str()));
            if matches!(d.origin, Origin::Package(_)) && d.purity == Purity::Pure && !probed && !fixed.contains_key(n.as_str()) && snapshot_defines_public(snap, n) {
                broken.push((n.clone(), Def { purity: Purity::Unknown, ..d.clone() }));
            }
        });
        fixed.extend(broken);
        let input = |n: &str| -> Option<&Def> { fixed.get(n).or_else(|| if hidden.contains(n) { None } else { look(n) }).or_else(|| prims.cmds.get(n)) };
        let env_input = |n: &str| -> Option<&Def> { fixed_envs.get(n).or_else(|| if hidden_envs.contains(n) { None } else { look_e(n) }).or_else(|| prims.envs.get(n)) };
        let mut pure: HashSet<String> = HashSet::new();
        let mut fail: HashMap<String, String> = HashMap::new();
        // In the fast case, the names worked out again: the others keep the previous definitions.
        let mut redone: Option<HashSet<String>> = None;
        if !self.opts.no_snapshot_closure && !self.odd_defs {
            // A macro only the engine knows defines nothing when its whole body is in the snapshot and
            // names only commands that define nothing (\calR -> \mathcal {R}).
            let unknown = |d: &Def| d.purity == Purity::Unknown && d.body_defs.is_empty();
            let mut all: Vec<&str> = vec![];
            if !fast_on {
                for (n, d) in &fixed {
                    if unknown(d) {
                        all.push(n);
                    }
                }
                for (&n, &d) in &vis {
                    if !fixed.contains_key(n) && !hidden.contains(n) && unknown(d) {
                        all.push(n);
                    }
                }
                for (n, d) in &prims.cmds {
                    if !fixed.contains_key(n.as_str()) && (hidden.contains(n.as_str()) || !vis.contains_key(n.as_str())) && unknown(d) {
                        all.push(n);
                    }
                }
            }
            let info = self.env_info.clone();
            let env_defines = |name: &str| env_defines_by(&info, name, || env_input(name));
            // What changed since the previous run's `\begin{document}` (the names `fast` found, when
            // the environments settled are the same as then): only macros that reach a changed name
            // are worked out again.
            let affected: Option<HashSet<String>> = fast.as_ref().and_then(|(pb, changed)| {
                let (pi, pbelow) = (pb.body.as_ref()?, pb.parent.as_ref()?);
                if pi.fixed_envs != fixed_envs || pi.hidden_envs != hidden_envs {
                    return None;
                }
                let mut cand: HashSet<&str> = changed.iter().map(String::as_str).collect();
                cand.extend(fixed.keys().map(String::as_str));
                cand.extend(pi.fixed.keys().map(String::as_str));
                cand.extend(hidden.symmetric_difference(&pi.hidden).map(String::as_str));
                let prev_input = |n: &str| -> Option<&Def> { pi.fixed.get(n).or_else(|| if pi.hidden.contains(n) { None } else { pbelow.get(n, false) }).or_else(|| pi.prims.cmds.get(n)) };
                let mut todo: Vec<String> = cand.into_iter().filter(|n| input(n) != prev_input(n)).map(str::to_string).collect();
                let mut seen: HashSet<String> = todo.iter().cloned().collect();
                while let Some(n) = todo.pop() {
                    for c in index.callers.get(&n).into_iter().flatten() {
                        if seen.insert(c.clone()) {
                            todo.push(c.clone());
                        }
                    }
                }
                pure = pi.pure.iter().filter(|n| !seen.contains(*n)).cloned().collect();
                fail = pi.fail.iter().filter(|(n, _)| !seen.contains(*n)).map(|(a, b)| (a.clone(), b.clone())).collect();
                Some(seen)
            });
            let names_below: Vec<&str>;
            if fast_on {
                // Only the affected names are worked out again (see above); without that set, every name.
                all = match &affected {
                    Some(a) => a.iter().map(String::as_str).filter(|n| input(n).is_some_and(unknown)).collect(),
                    None => {
                        let mut v: Vec<&str> = fixed.keys().map(String::as_str).chain(prims.cmds.keys().map(String::as_str)).collect();
                        let mut b = vec![];
                        below.each(false, &mut |n, _| b.push(n.as_str()));
                        names_below = b;
                        v.extend(names_below.iter().copied());
                        v.sort_unstable();
                        v.dedup();
                        v.retain(|n| input(n).is_some_and(unknown));
                        v
                    }
                };
            }
            // In name order: `snapshot_pure` memoises a provisional answer and gives up past a depth,
            // so its results depend on the visit order, which hash-map order would make vary natively.
            all.sort_unstable();
            all.dedup();
            lap!(format!("affected {:?} of {}", affected.as_ref().map(|a| a.len()), all.len()));
            if fast_on {
                redone = affected.clone();
            }
            let prior_pure = pure.clone();
            let prior = |n: &str| -> Option<bool> {
                match &affected {
                    Some(a) if !a.contains(n) => Some(prior_pure.contains(n)),
                    _ => None,
                }
            };
            let mut memo: HashMap<String, bool> = HashMap::new();
            for n in all {
                if affected.as_ref().is_some_and(|a| !a.contains(n)) {
                    continue;
                }
                if snapshot_pure(snap, &input, &env_defines, &prior, n, &mut memo, 0, &mut fail) {
                    pure.insert(n.to_string());
                }
            }
            lap!("closure");
            // What stopped the closure, when it is a public command a probe can call.
            let mut blockers: Vec<&String> = fail.values().collect();
            blockers.sort();
            blockers.dedup();
            for b in blockers {
                if pure.contains(b) {
                    continue;
                }
                if let Some(d) = input(b).filter(|d| d.purity == Purity::Unknown && !d.computed_def) {
                    self.out.unknown_cmds.push((b.clone(), d.sig.clone()));
                }
            }
        }
        let mut cmds = fixed.clone();
        let prev_cmds = fast.as_ref().zip(redone.as_ref()).map(|((pb, _), a)| (&pb.cmds, a));
        for n in &pure {
            if let Some(d) = prev_cmds.and_then(|(c, a)| if a.contains(n) || fixed.contains_key(n) { None } else { c.get(n).filter(|d| d.purity == Purity::Pure) }) {
                cmds.insert(n.clone(), d.clone());
                continue;
            }
            if let Some(d) = input(n) {
                let mut d = d.clone();
                d.purity = Purity::Pure;
                cmds.insert(n.clone(), d);
            }
        }
        lap!(format!("overlay {} pure", pure.len()));
        let envs = fixed_envs.clone();
        let body = BodyInfo { hidden, hidden_envs, prims: prims.clone(), fixed, fixed_envs, pure, fail, env_info: self.env_info.clone(), env_only_added };
        drop(vis);
        drop(vis_e);
        self.base = Rc::new(Base { cmds, envs, parent: Some(below), depth: 0, body: Some(Box::new(body)) });
        self.scopes.push(Scope::new(GroupKind::Semi, (0, 0..0)));
        self.scopes.push(Scope::new(GroupKind::Env("document".into()), (0, 0..0)));
        self.open = false;
        self.cond_depth = 0;
        self.dead = 0;
        self.out.opened = None;
        self.out.opens.clear();
        // The category codes in force at \begin{document}: the preamble may have changed them.
        self.cat = match snap.get(" catcodes") {
            Some(e) => Catcodes::from_codes(&e.m.split_whitespace().filter_map(|c| c.parse().ok()).collect::<Vec<u8>>()),
            None => Catcodes::latex(),
        };
        self.expl = false;
        self.global_next = false;
        self.long_next = false;
        self.next_borrowed = false;
        self.next_expanded = false;
        self.after_expandafter = false;
        self.quiet_par = false;
    }

    fn read_env_name(&mut self) -> Option<(usize, String, Range<usize>)> {
        self.skip_spaces();
        let reads = self.body_reads;
        let (f, t) = self.next()?;
        if t.cat() != Some(Cat::BeginGroup) {
            self.unread((f, t));
            return None;
        }
        let (toks, span) = self.read_group(f, t.span.clone());
        // A name with tokens of a macro's body is not the source's text at their spans.
        let name = if self.body_reads != reads { render(&toks).trim().to_string() } else { self.project.files[f].1[span.clone()].trim().to_string() };
        Some((f, name, span))
    }

    fn begin(&mut self, file: usize, span: Range<usize>) {
        let Some((f, name, nspan)) = self.read_env_name() else { return };
        if name == "document" {
            self.in_body = true;
            if let Some(snap) = self.opts.snapshot {
                // Packages the engine loaded where the reading did not see it: their commands.
                let mut late: Vec<String> = self.db.contracts.keys().filter(|k| !k.contains(':') && !self.out.loaded.contains(k) && snap.contains_key(&format!("ver@{k}.sty"))).cloned().collect();
                late.sort();
                for k in &late {
                    self.load_late(k, &late);
                }
                self.starts += 1;
                self.adopt_snapshot(snap);
                if let Some(n) = self.taint_preamble() {
                    self.open_world(file, span.start, format!("\\{n}, which the kernel runs by a built name, defined in the preamble with code that may define"));
                }
                // The snapshot resets what the preamble opened; hook code the body runs is still to run.
                if self.hooks_define {
                    self.open_world(file, span.start, "hook code of the preamble that may define".into());
                }
                if self.stored_code.iter().any(|t| self.code_may_define(t)) {
                    self.open_world(file, span.start, "code in the preamble's keys that may define".into());
                }
                // The snapshot is taken after the \begin{document} hooks ran (what they defined is in
                // it), but for the code `deferred` holds (`preamble_hook`).
            }
            let deferred = std::mem::take(&mut self.deferred);
            for (df, toks) in deferred.into_iter().rev() {
                for t in toks.into_iter().rev() {
                    self.unread_as((df, t), false);
                }
            }
        }
        // LaTeX needs only \name for \begin{name}; \endname is optional (\begin{small}).
        let def = self.lookup(&name, true).cloned().or_else(|| {
            self.lookup(&name, false).map(|d| Def { sig: None, purity: Purity::Pure, body_defs: vec![], effectful: true, cond: 0, more: false, ..d.clone() })
        });
        let status = self.status(def.as_ref().map(|d| d.certainty), self.from_body, false);
        if status == Status::Undefined {
            self.diag(f, nspan.clone(), format!("environment {name} is undefined"));
        }
        self.push_use(self.from_body, Use { file: f, span: nspan.clone(), name: name.clone(), env: true, status, in_body: self.in_body, deferred: false, sig_known: def.as_ref().map(|d| d.sig.is_some()).unwrap_or(false), closed: !self.unsure(), why: self.why_unsure() });
        if self.in_body {
            self.cur_cmd.clear();
            self.cur_cmd.push_str("begin");
            self.mark(MarkKind::Begin, name.clone(), f, nspan.clone());
        }
        if !(name == "document" && self.opts.snapshot.is_some()) {
            self.open_group(GroupKind::Env(name.clone()), file, span.clone());
            let once = match self.lookup(&name, true) {
                _ if self.hooked(true, &name) || self.mentioned.contains(name.trim_end_matches('*')) => false,
                Some(e) if e.origin == Origin::Primitive => RUNS_ONCE_ENVS.contains(&name.as_str()),
                Some(e) => e.purity == Purity::Pure,
                None => false,
            };
            self.scopes.last_mut().unwrap().once = once;
        }
        // What exists only inside: known for environments the engine was asked about; a user's own
        // environment binds nothing when its \begin code only runs commands that define nothing;
        // any other makes the inside opaque.
        let user_opaque = match &def {
            Some(d) if matches!(d.origin, Origin::Source { .. }) => d.effectful,
            _ => true,
        };
        // The code of a document's environment, or of one whose code the document changed
        // (`tainted`), may define what lives on after the environment: the names it writes out
        // exist from here on, as possible; with code that may define others, the world opens.
        let source = def.as_ref().is_some_and(|d| matches!(d.origin, Origin::Source { .. }));
        if let Some(d) = def.as_ref().filter(|_| source) {
            for n in d.body_defs.clone() {
                let pure = !d.effectful && self.lookup(&n, false).is_none_or(|o| o.purity == Purity::Pure);
                let purity = if pure { Purity::Pure } else { Purity::Unknown };
                let u = Def { more: true, ..Def::new(None, Certainty::Possible, Origin::Primitive, purity) };
                self.define(n, false, u, true);
            }
        }
        // The snapshot's closure or the document's probes may have found its commands pure
        // (`adopt_snapshot`); otherwise they are what the document's probes are to measure.
        let pure_cmd = |a: &Self, n: &str| a.lookup(n, false).is_some_and(|d| d.purity == Purity::Pure);
        let end_name = format!("end{name}");
        let code_pure = pure_cmd(self, &name) && (self.lookup(&end_name, false).is_none() || pure_cmd(self, &end_name));
        // An environment whose code the document changed, or whose callees it changed
        // (`tainted`), or whose hooks hold code: what the engine found inside no longer holds.
        let tainted = self.tainted.contains(&name);
        let hooked = name != "document" && self.hooked(true, &name);
        // A document's environment runs its begin and end commands: one whose callees the preamble
        // changed may define, its purity being the closure's of meanings the taint made stale. The
        // document's probes of the two (`code_probes`; `taint_callers` leaves a measured one out
        // of `tainted`) tell what they define, run outside a group: what either defined lives on,
        // as far as we know. They do not run hook code.
        let code_tainted = tainted || self.tainted.contains(&end_name);
        let may_define = if source { (def.as_ref().is_some_and(|d| d.effectful) || code_tainted) && !(code_pure && !code_tainted) } else { (tainted && !code_pure) || hooked };
        // The document's probe of `\\begin{name}\\end{name}`, which ran its code and hooks as they
        // are at \\begin{document}: what it defined is all that lives on. Known hole (H3): for an
        // environment with parameters, what it defined may depend on its arguments.
        let env_probe = self.opts.doc_purity.and_then(|dp| dp.get(&format!("env:{name}"))).cloned();
        let code = if source && !hooked { self.code_probes(&name, &end_name) } else { None };
        let probed = env_probe.clone().or_else(|| code.clone().filter(|c| c.1).map(|(es, _)| if es.is_empty() { Purity::Pure } else { Purity::Effects(es) }));
        if !may_define && name != "document" {
            // What the probes saw it define, which the definition's scan may not show.
            let es = match (env_probe, code) {
                (Some(Purity::Effects(es)), _) | (None, Some((es, _))) => es,
                _ => vec![],
            };
            for e in es.iter().filter(|e| !e.mentions("#")) {
                self.effect(e, &[], f, nspan.clone(), true);
            }
        }
        if may_define && name != "document" {
            match probed {
                Some(Purity::Pure) => {}
                // Names made of the arguments are not known here.
                Some(Purity::Effects(es)) if es.iter().all(|e| !e.mentions("#")) => {
                    for e in es {
                        self.effect(&e, &[], f, nspan.clone(), true);
                    }
                }
                _ => {
                    if self.in_body {
                        self.unknown_cmd(&format!("env:{name}"), None);
                    }
                    self.open_world(f, nspan.start, format!("began {name}, whose code may define"));
                }
            }
        }
        if tainted || hooked {
            let s = self.scopes.last_mut().unwrap();
            s.opaque = true;
            s.by = format!("inside {name}, whose code or hooks may define");
        }
        self.env_names(&name, user_opaque);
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
            self.read_args(Pending { name, def: d, args: vec![], next: 0, file, span, global: false, steps, exact: None, typed, expand: None });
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
            self.expanding = 0;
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

/// Whether the snapshot's meaning of `name` (through `\\protect \\name ` of a robust command, or
/// that inner command alone where the dump leaves `name` out) defines, with a definer written
/// out, a public name (ASCII letters only) that the snapshot does not hold.
fn snapshot_defines_public(snap: &crate::engine::Dump, name: &str) -> bool {
    let body = |n: &str| snap.get(n).filter(|e| e.c.ends_with("call")).and_then(|e| e.m.find("->").map(|i| e.m[i + 2..].to_string()));
    // The dump leaves out one-character names (`\\\\`): their robust inner command tells.
    let Some(mut b) = body(name).or_else(|| body(&format!("{name} "))) else { return false };
    // `\\protect \\name `, or `\\x@protect \\name \\protect \\name ` (`\\DeclareRobustCommand`).
    if b.trim_end().ends_with(&format!("\\protect \\{name}")) {
        match body(&format!("{name} ")) {
            Some(inner) => b = inner,
            None => return false,
        }
    }
    ["\\def ", "\\gdef ", "\\edef ", "\\xdef ", "\\let "].iter().any(|d| {
        b.match_indices(d).any(|(i, _)| {
            let rest = &b[i + d.len()..];
            rest.strip_prefix('\\').is_some_and(|r| {
                let t: String = r.chars().take_while(|c| c.is_alphabetic() || *c == '@').collect();
                !t.is_empty() && t.chars().all(|c| c.is_ascii_alphabetic()) && !snap.contains_key(&t)
            })
        })
    })
}

/// May names exist inside environment `name` that do not exist around it? `info` holds the
/// engine's answers, and `def` gives the environment's definition where there is none.
fn env_defines_by<'a>(info: &HashMap<String, (Vec<String>, Vec<String>, bool)>, name: &str, def: impl FnOnce() -> Option<&'a Def>) -> bool {
    match info.get(name) {
        Some((binds, inner, closed)) => !closed || !binds.is_empty() || !inner.is_empty(),
        None => match def() {
            Some(d) if matches!(d.origin, Origin::Source { .. }) => d.effectful,
            _ => true,
        },
    }
}

/// Does the macro `name`, known only from the snapshot, define nothing when run?
///
/// True only when its meaning is whole (not cut by the dump, under 4000 bytes, at most 150 calls
/// deep; a recursive macro is not pure) and either
/// - it is a robust command (`\\protect \\name␣`, or `\\x@protect \\name␣\\protect \\name␣`, with no
///   parameters) whose inner command `\\name␣`, `\\protect` and `\\x@protect` define nothing: typeset,
///   it runs the inner command; written to a file, it runs nothing until read back as `\\name`; or
/// - every control sequence its body runs defines nothing (`callee_pure`), where the private
///   target of an assignment written out (`\\def\\@tempa`, `\\let\\@tempa`) is written to, not run, and
///   an assignment to any other name, or a `\\begin` of an environment that binds, is not pure.
///
/// `memo` holds the answers so far (`false` while one is being worked out), `prior` the answers
/// of a previous run that still hold; `fail` gets, for a macro found not pure, the public command
/// that stopped it.
#[allow(clippy::too_many_arguments)]
fn snapshot_pure<'k>(snap: &crate::engine::Dump, known: &dyn Fn(&str) -> Option<&'k Def>, env_defines: &dyn Fn(&str) -> bool, prior: &dyn Fn(&str) -> Option<bool>, name: &str, memo: &mut HashMap<String, bool>, depth: u32, fail: &mut HashMap<String, String>) -> bool {
    if let Some(&p) = memo.get(name) {
        return p;
    }
    if let Some(p) = prior(name) {
        return p;
    }
    memo.insert(name.to_string(), false);
    let Some(e) = snap.get(name) else { return false };
    if depth > 150 || e.m.len() >= 4000 || crate::engine::may_be_cut(&e.m) || !e.c.ends_with("call") {
        return false;
    }
    let Some(arrow) = e.m.find("->") else { return false };
    let body = &e.m[arrow + 2..];
    if let Some(inner) = robust_inner(snap, name) {
        let x = body.starts_with("\\x@");
        let pure = ["protect", "x@protect", inner.as_str()].iter().filter(|c| x || **c != "x@protect").all(|c| callee_pure(snap, known, env_defines, prior, c, memo, depth, fail));
        memo.insert(name.to_string(), pure);
        return pure;
    }
    let mut it = body.char_indices().peekable();
    let mut pure = true;
    while let Some((i, c)) = it.next() {
        if c != '\\' {
            continue;
        }
        let Some(&(j, first)) = it.peek() else { return false };
        let is_letter = |c: char| c.is_alphabetic() || c == '@' || c == '_' || c == ':';
        let mut end = j + first.len_utf8();
        it.next();
        if is_letter(first) {
            while let Some(&(k, c2)) = it.peek() {
                if !is_letter(c2) {
                    break;
                }
                end = k + c2.len_utf8();
                it.next();
            }
        }
        let callee = &body[j..end];
        let _ = i;
        // An assignment to a private name written out (\def\@svsec, \let\@tempa): no name we report.
        // The scan is lexical: in `\let\@tempa\gdef\@tempa\X` the `\gdef` is read as an assignment
        // of its own, not as the value `\let` copies.
        if matches!(callee, "def" | "edef" | "gdef" | "xdef" | "let" | "futurelet" | "chardef" | "mathchardef" | "countdef" | "dimendef" | "skipdef" | "toksdef" | "protected@edef" | "protected@xdef") {
            let rest = body[end..].trim_start();
            let target: String = rest.strip_prefix('\\').map(|r| r.chars().take_while(|c| is_letter(*c)).collect()).unwrap_or_default();
            if target.contains(['@', '_', ':']) {
                // Skip the target, which is written to, not run.
                let target_end = body.len() - rest.len() + 1 + target.len();
                while it.peek().is_some_and(|&(k, _)| k < target_end) {
                    it.next();
                }
                continue;
            }
            pure = false;
            break;
        }
        if matches!(callee, "global" | "long" | "protected" | "relax" | "expandafter" | "noexpand" | "begingroup" | "endgroup" | "bgroup" | "egroup") {
            continue;
        }
        let ok = if callee == "begin" {
            // \begin {name}: pure when the environment binds nothing inside.
            let rest = body[end..].trim_start();
            match rest.strip_prefix('{').and_then(|r| r.split_once('}')) {
                Some((env, _)) => !env_defines(env.trim()),
                None => false,
            }
        } else if callee == "end" {
            true
        } else if snap.contains_key(&format!("end{callee}")) && env_defines(callee) {
            false
        } else {
            callee_pure(snap, known, env_defines, prior, callee, memo, depth, fail)
        };
        if !ok {
            if callee.chars().all(|c| c.is_ascii_alphabetic()) {
                fail.insert(name.to_string(), callee.to_string());
            }
            pure = false;
            break;
        }
    }
    memo.insert(name.to_string(), pure);
    pure
}

/// The inner command `name␣` that the robust command `name` runs when typeset: `Some` only when
/// the snapshot holds both and `name`'s meaning, with no parameters, is `\\protect \\name␣` or
/// `\\x@protect \\name␣\\protect \\name␣` (`\\DeclareRobustCommand`).
fn robust_inner(snap: &crate::engine::Dump, name: &str) -> Option<String> {
    let inner = format!("{name} ");
    let body = snap.get(name)?.m.strip_prefix("->")?;
    (snap.contains_key(&inner) && (body == format!("\\protect \\{inner} ") || body == format!("\\x@protect \\{inner}\\protect \\{inner} "))).then_some(inner)
}

/// Whether the command `name`, run by a snapshot macro at `depth`, defines nothing: its contract
/// or closure answer says so, or its purity is unknown, it writes out no definition, and
/// `snapshot_pure` finds it pure one level deeper. A name nothing defines is not pure.
#[allow(clippy::too_many_arguments)]
fn callee_pure<'k>(snap: &crate::engine::Dump, known: &dyn Fn(&str) -> Option<&'k Def>, env_defines: &dyn Fn(&str) -> bool, prior: &dyn Fn(&str) -> Option<bool>, name: &str, memo: &mut HashMap<String, bool>, depth: u32, fail: &mut HashMap<String, String>) -> bool {
    match known(name) {
        Some(d) => match &d.purity {
            Purity::Pure => true,
            Purity::Effects(_) => false,
            Purity::Unknown => d.body_defs.is_empty() && snapshot_pure(snap, known, env_defines, prior, name, memo, depth + 1, fail),
        },
        None => false,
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
    open: bool,
    cat_unknown: bool,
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
    maybe_cs: Vec<String>,
    mentioned: Rc<HashSet<String>>,
    tainted: Rc<HashSet<String>>,
    redefined_pre: Rc<Vec<(String, bool)>>,
    hooks_define: bool,
    stored_code: Rc<Vec<Vec<Token>>>,
    odd_defs: bool,
    quiet_par: bool,
    loose: bool,
    cur_cmd: String,
    env_info: Rc<HashMap<String, (Vec<String>, Vec<String>, bool)>>,
    env_only: Rc<HashMap<String, Def>>,
}

#[derive(Clone, Copy, PartialEq, Default, Debug)]
struct Lens {
    uses: usize,
    defs: usize,
    marks: usize,
    diags: usize,
    regions: usize,
    typed: usize,
    opens: usize,
    loaded: usize,
    missing: usize,
    unknown: usize,
}

impl Lens {
    fn plus(self, now: Lens, then: Lens) -> Lens {
        macro_rules! f {
            ($($x:ident),*) => { Lens { $($x: self.$x + now.$x - then.$x),* } };
        }
        f!(uses, defs, marks, diags, regions, typed, opens, loaded, missing, unknown)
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
    opened: Option<(usize, usize, String)>,
    /// Where the world opened so far: the list as it stands here (`\begin{document}` starts it again).
    opens: Vec<(usize, usize, String)>,
    /// `Analyzer::starts` here.
    starts: usize,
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
    /// How many times a `\begin{document}` started the list of openings again.
    starts: usize,
    /// The run stopped before the end (`continue_run` goes on).
    pending: Option<Box<Unfinished>>,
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

/// Whether `\\name` prints without stepping or setting a counter, by its meaning in the snapshot:
/// a `QUIET` name, a primitive with a `QUIET_MEANINGS` meaning, or a macro without parameters
/// whose body runs only such commands (`\\bmk` = `\\bm{k}`). Depth-limited: what is not shown
/// quiet is not. `memo` holds the answers so far for this snapshot.
fn quiet_meaning(snap: &crate::engine::Dump, memo: &mut Memo, name: &str, depth: u32) -> bool {
    if let Some(&q) = memo.get(name) {
        return q;
    }
    if QUIET.binary_search(&name).is_ok() {
        memo.insert(name.to_string(), true);
        return true;
    }
    let Some(e) = snap.get(name) else { return false };
    let q = if e.c.ends_with("call") {
        depth < 6 && e.m.strip_prefix("->").is_some_and(|body| {
            // A name met again on its own path is not shown quiet.
            memo.insert(name.to_string(), false);
            meaning_callees(body).iter().all(|c| quiet_meaning(snap, memo, c, depth + 1))
        })
    } else {
        QUIET_MEANINGS.contains(&e.c.as_str())
    };
    memo.insert(name.to_string(), q);
    q
}

type Memo = HashMap<String, bool, std::hash::BuildHasherDefault<crate::names::Fx>>;

/// The control sequences of a meaning's body; `bm ` for the robust inner command printed `\bm  `.
fn meaning_callees(body: &str) -> Vec<&str> {
    let b = body.as_bytes();
    let mut out = vec![];
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'\\' {
            i += 1;
            continue;
        }
        let start = i + 1;
        let mut end = start;
        while end < b.len() && (b[end].is_ascii_alphabetic() || matches!(b[end], b'@' | b'_' | b':')) {
            end += 1;
        }
        if end == start {
            // One character, of any length in bytes.
            end = (start + 1..=b.len()).find(|&k| body.is_char_boundary(k)).unwrap_or(b.len());
        } else if b.get(end) == Some(&b' ') && b.get(end + 1) == Some(&b' ') {
            end += 1;
        }
        out.push(&body[start..end]);
        i = end.max(start + 1);
    }
    out
}

/// The engine's meanings (LuaTeX command names) of commands that print or space without counting.
const QUIET_MEANINGS: &[&str] = &[
    "char_given", "math_given", "relax", "math_comp", "above", "math_style", "radical", "left_right", "hskip", "vskip", "mskip", "kern", "mkern",
    "math_char_num", "char_num", "start_par", "limit_switch", "delim_num", "math_choice", "math_accent", "accent", "spacer", "ital_corr", "ex_space",
    "non_script", "hrule", "vrule", "break_penalty", "vcenter", "letter", "other_char", "math_shift", "ignore_spaces", "boundary", "if_test",
    "fi_or_else",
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
        for x in &mut c.opens {
            if x.0 == e.file && x.1 >= e.start + e.old_len {
                x.1 = x.1 + e.new_len - e.old_len;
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
            open: self.open,
            cat_unknown: self.cat_unknown,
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
            maybe_cs: self.maybe_cs.clone(),
            mentioned: self.mentioned.clone(),
            tainted: self.tainted.clone(),
            redefined_pre: self.redefined_pre.clone(),
            hooks_define: self.hooks_define,
            stored_code: self.stored_code.clone(),
            odd_defs: self.odd_defs,
            quiet_par: self.quiet_par,
            loose: self.loose,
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
            diags: o.diags.len(),
            regions: o.regions.len(),
            typed: o.typed.len(),
            opens: o.opens.len(),
            loaded: o.loaded.len(),
            missing: o.missing_contracts.len(),
            unknown: o.unknown_cmds.len(),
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
            opened: self.out.opened.clone(),
            opens: self.out.opens.clone(),
            starts: self.starts,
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
                Rc::new(Base { cmds, envs, parent: Some(self.base.clone()), depth, body: None })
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
        self.open = s.open;
        self.cat_unknown = s.cat_unknown;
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
        self.maybe_cs = s.maybe_cs;
        self.mentioned = s.mentioned;
        self.tainted = s.tainted;
        self.redefined_pre = s.redefined_pre;
        self.hooks_define = s.hooks_define;
        self.stored_code = s.stored_code;
        self.odd_defs = s.odd_defs;
        self.scanned.iter_mut().for_each(|r| *r = 0..0);
        self.reach = c.reach.clone();
        self.quiet_par = s.quiet_par;
        self.loose = s.loose;
        self.cur_cmd = s.cur_cmd.clone();
        self.env_info = s.env_info;
        self.env_only = s.env_only;
        self.base = c.base.clone();
        self.body_anchored = c.state.in_body;
        self.visited = c.visited.clone();
        // A checkpoint is never taken inside an expansion (`at_checkpoint_place`).
        self.pushback.clear();
        self.expanding = 0;
        self.from_body = false;
        self.deferred = c.deferred.clone();
        self.out.opened = c.opened.clone();
        self.starts = c.starts;
        {
            self.out.opens = c.opens.clone();
        }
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
                        && c.starts == self.starts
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
        if x.deferred.len() != y.deferred.len() || x.opens != y.opens {
            return Some(format!("checkpoint {i} at {:?}: deferred/opened differ: {:?} vs {:?}, {:?} vs {:?}", x.stack, x.opened, y.opened, x.opens, y.opens));
        }
    }
    None
}

/// One line per checkpoint (for tests): where, whether the world is open, how many openings.
#[cfg(test)]
pub fn checkpoint_lines(r: &Run) -> Vec<String> {
    r.checkpoints.iter().map(|c| format!("{:?} open {} opens {} body {}", c.at(), c.state.open, c.lens.opens, c.state.in_body)).collect()
}

/// Analyses the project from the start of `main`, taking checkpoints where `place` says.
#[cfg(test)]
pub fn run_full(project: &Project, db: &Db, opts: Options, main: usize) -> Run {
    run_full_at(project, db, opts, main, &Placement::default())
}

/// `run_full` with a placement of checkpoints.
pub fn run_full_at(project: &Project, db: &Db, opts: Options, main: usize, place: &Placement) -> Run {
    let mut a = Analyzer::new(project, db, opts);
    a.start(main);
    let mut cps = vec![];
    a.drive(&HashMap::new(), &[], &mut cps, place, usize::MAX);
    Run { checkpoint_count: cps.len(), checkpoints: cps, resumed_at: None, rejoined_at: None, steps: a.steps, body: a.in_body, starts: a.starts, analysis: a.out, pending: None }
}

/// Analyses `project`, which is the project of `prev` after `edit`, reusing what `prev` found.
/// The result equals `run_full` on the new text.
#[cfg(test)]
pub fn run_edit(prev: Run, project: &Project, db: &Db, opts: Options, main: usize, edit: Edit) -> Run {
    run_edit_at(prev, project, db, opts, main, edit, &Placement::default(), 0, usize::MAX)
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
    diags: Vec<Diag>,
    regions: Vec<Region>,
    typed: Vec<(usize, Range<usize>)>,
    /// All of the old run's openings (a short list): a run resumed in the preamble starts it again.
    opens: Vec<(usize, usize, String)>,
    loaded: Vec<String>,
    missing: Vec<String>,
    unknown: Vec<(String, Option<Signature>)>,
    /// The old run reached `\begin{document}` (and so started its list of openings again there).
    body: bool,
    starts: usize,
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
        for d in &mut self.diags {
            shift(d.file, &mut d.span, e);
        }
        for r in &mut self.regions {
            shift(r.file, &mut r.span, e);
        }
        for (f, span) in &mut self.typed {
            shift(*f, span, e);
        }
        for o in &mut self.opens {
            if o.0 == e.file && o.1 >= e.start + e.old_len {
                o.1 = o.1 + e.new_len - e.old_len;
            }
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
pub fn run_edit_at(prev: Run, project: &Project, db: &Db, opts: Options, main: usize, edit: Edit, place: &Placement, now: u64, budget: usize) -> Run {
    let Run { mut analysis, mut checkpoints, pending, steps, body, starts, .. } = prev;
    let (resume_i, tail) = match pending {
        Some(p) => {
            let Unfinished { resume, mut tail } = *p;
            tail.moved(&edit);
            if resume.unaffected(&edit) {
                // The edit lies in text not analysed yet: go on from where the run stopped.
                let run = Run { checkpoint_count: checkpoints.len(), analysis, checkpoints, resumed_at: None, rejoined_at: None, steps, body, starts, pending: Some(Box::new(Unfinished { resume, tail })) };
                return continue_run(run, project, db, opts, main, place, now, budget);
            }
            let Some(ri) = checkpoints.iter().rposition(|c| c.unaffected(&edit)) else {
                return run_full_budget(project, db, opts, main, place, budget);
            };
            (ri, tail)
        }
        None => {
            let Some(ri) = checkpoints.iter().rposition(|c| c.unaffected(&edit)) else {
                return run_full_budget(project, db, opts, main, place, budget);
            };
            let l = checkpoints[ri].lens;
            let tail_cps = checkpoints.split_off(ri + 1);
            let mut tail = Tail {
                cps: tail_cps.into_iter().map(Some).collect(),
                l,
                uses: analysis.uses.split_off(l.uses),
                defs: analysis.defs.split_off(l.defs),
                marks: analysis.marks.split_off(l.marks),
                diags: analysis.diags.split_off(l.diags),
                regions: analysis.regions.split_off(l.regions),
                typed: analysis.typed.split_off(l.typed),
                opens: analysis.opens.clone(),
                loaded: analysis.loaded.split_off(l.loaded),
                missing: analysis.missing_contracts.split_off(l.missing),
                unknown: analysis.unknown_cmds.split_off(l.unknown),
                body,
                starts,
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
    analysis.diags.truncate(l.diags);
    analysis.regions.truncate(l.regions);
    analysis.typed.truncate(l.typed);
    analysis.opens.truncate(l.opens);
    analysis.loaded.truncate(l.loaded);
    analysis.missing_contracts.truncate(l.missing);
    analysis.unknown_cmds.truncate(l.unknown);
    let resumed_at = Some(resume.at());
    let run = Run { checkpoint_count: checkpoints.len(), analysis, checkpoints, resumed_at, rejoined_at: None, steps: 0, body: tail.body, starts: tail.starts, pending: Some(Box::new(Unfinished { resume, tail })) };
    continue_run(run, project, db, opts, main, place, now, budget)
}

fn run_full_budget(project: &Project, db: &Db, opts: Options, main: usize, place: &Placement, budget: usize) -> Run {
    if budget == usize::MAX {
        return run_full_at(project, db, opts, main, place);
    }
    // A run from the start that may stop: the same as a resumed run with nothing to rejoin.
    let mut a = Analyzer::new(project, db, opts);
    a.start(main);
    let mut cps = vec![];
    let stop = a.drive(&HashMap::new(), &[], &mut cps, place, budget);
    finish(a, cps, stop, None, 0, None)
}

/// Goes on with a run that stopped before the end, for at most about `budget` work.
#[allow(clippy::too_many_arguments)]
pub fn continue_run(run: Run, project: &Project, db: &Db, opts: Options, main: usize, place: &Placement, now: u64, budget: usize) -> Run {
    let Run { analysis, checkpoints, pending, steps, resumed_at, starts, .. } = run;
    let Some(p) = pending else {
        return Run { checkpoint_count: checkpoints.len(), analysis, checkpoints, pending: None, steps, resumed_at, rejoined_at: None, body: true, starts };
    };
    let Unfinished { resume, tail } = *p;
    let mut index: HashMap<(usize, usize), usize> = HashMap::new();
    for (i, c) in tail.cps.iter().enumerate() {
        if let Some(c) = c {
            index.entry(c.at()).or_insert(i);
        }
    }
    let mut a = Analyzer::bare(project, db, opts);
    a.main = main;
    a.out = analysis;
    a.restore(&resume);
    a.prev_body = tail.cps.iter().flatten().find(|c| c.state.in_body).map(|c| c.base.clone());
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
    let project = a.project;
    let steps = steps + a.steps;
    let mut rejoined_at = None;
    let mut pending = None;
    let mut body = a.in_body;
    let mut starts = a.starts;
    match (stop, tail) {
        (Stop::Budget(c), Some(tail)) => pending = Some(Box::new(Unfinished { resume: c, tail })),
        (Stop::Budget(c), None) => {
            let empty = Tail { cps: vec![], l: Lens::default(), uses: vec![], defs: vec![], marks: vec![], diags: vec![], regions: vec![], typed: vec![], opens: vec![], loaded: vec![], missing: vec![], unknown: vec![], body: false, starts: 0 };
            pending = Some(Box::new(Unfinished { resume: c, tail: empty }));
        }
        (Stop::Rejoin(i), Some(mut t)) => {
            rejoined_at = a.sources.last().map(|s| (s.file, s.lex.pos));
            let at_cp = t.cps[i].take().unwrap();
            let at = at_cp.lens;
            let now_l = a.lens();
            // The old checkpoints' lists of openings start with the old run's; from here on they start
            // with this run's (up to a later \begin{document}, which starts the list again).
            let prefix: Vec<(usize, usize, String)> = a.out.opens.clone();
            let at_starts = at_cp.starts;
            let rebase = |c: &mut Checkpoint| {
                if c.starts == at_starts {
                    let rest = c.opens.split_off(at.opens.min(c.opens.len()));
                    c.opens = prefix.iter().cloned().chain(rest).collect();
                }
            };
            macro_rules! splice {
                ($t:ident, $f:ident, $lf:ident) => {{
                    let mut rest = t.$t.split_off(at.$lf - t.l.$lf);
                    a.out.$f.append(&mut rest);
                }};
            }
            splice!(uses, uses, uses);
            splice!(defs, defs, defs);
            splice!(marks, marks, marks);
            splice!(diags, diags, diags);
            splice!(regions, regions, regions);
            splice!(typed, typed, typed);
            splice!(loaded, loaded, loaded);
            splice!(missing, missing_contracts, missing);
            splice!(unknown, unknown_cmds, unknown);
            if t.starts > at_cp.starts {
                // From here on the run is the old one, which started its list of openings again at
                // a later \begin{document}: its list is the one that counts.
                a.out.opens = t.opens;
            } else {
                a.out.opens.extend(t.opens.into_iter().skip(at.opens));
            }
            body = t.body;
            starts = t.starts;
            let mut rest: Vec<Checkpoint> = t.cps.into_iter().skip(i + 1).flatten().collect();
            for c in &mut rest {
                // Checkpoints after the rejoin all lie after every edit since the old run.
                rebase(c);
                c.lens = c.lens.plus(now_l, at);
            }
            let mut at_cp = at_cp;
            rebase(&mut at_cp);
            at_cp.lens = at_cp.lens.plus(now_l, at);
            cps.push(at_cp);
            cps.extend(rest);
        }
        (Stop::Rejoin(_), None) | (Stop::End, _) => {}
    }
    // Where the world opened last is the last entry of `opens` (it is set with it and never closes
    // again before \begin{document} starts the list anew).
    a.out.opened = a.out.opens.last().map(|(f, p, why)| (*f, line_of(&project.files[*f].1, *p), why.clone()));
    Run { checkpoint_count: cps.len(), checkpoints: cps, resumed_at, rejoined_at, steps, analysis: a.out, body, starts, pending }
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
pub fn probe<'a>(run: &Run, project: &'a Project, db: &'a Db, opts: Options<'a>, main: usize, file: usize, offset: usize) -> Probe<'a> {
    probe_at(run, project, db, opts, main, file, offset, None, 0)
}

/// `probe`, also taking checkpoints on the way where `place` says (in `Probe::taken`), and
/// stamping the checkpoint it starts from as used at `now`.
#[allow(clippy::too_many_arguments)]
pub fn probe_at<'a>(run: &Run, project: &'a Project, db: &'a Db, opts: Options<'a>, main: usize, file: usize, offset: usize, place: Option<&Placement>, now: u64) -> Probe<'a> {
    let e = Edit { file, start: offset, old_len: 0, new_len: 0 };
    let from = run.checkpoints.iter().rposition(|c| c.before(&e));
    let (mut a, l0, cl) = match from {
        Some(i) => {
            let c = &run.checkpoints[i];
            c.used.set(now);
            let mut a = Analyzer::bare(project, db, opts);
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
            let mut a = Analyzer::new(project, db, opts);
            a.start(main);
            (a, Lens::default(), Lens::default())
        }
    };
    a.halt_at = Some((file, offset));
    if !a.in_body {
        a.prev_body = run.checkpoints.iter().find(|c| c.state.in_body).map(|c| c.base.clone());
    }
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
    /// Nothing here can be defined that the analysis does not know.
    pub fn closed(&self) -> bool {
        !self.a.open && self.a.cond_depth == 0 && !self.a.scopes.iter().any(Scope::hides)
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

/// The commands that begin or end a group or an environment (`balanced`).
const GROUP_CS: &[&str] = &["begingroup", "endgroup", "bgroup", "egroup", "begin", "end"];

/// Whether `toks` end every group they begin (`\\begingroup`, `\\bgroup`, `\\begin`), in order,
/// and end no other.
fn balanced(toks: &[&Token]) -> bool {
    let mut depth = [0i32; 3];
    toks.iter().all(|t| {
        let (k, d) = match &t.tok {
            Tok::Cs(n) => match n.as_str() {
                "begingroup" => (0, 1),
                "endgroup" => (0, -1),
                "bgroup" => (1, 1),
                "egroup" => (1, -1),
                "begin" => (2, 1),
                "end" => (2, -1),
                _ => return true,
            },
            _ => return true,
        };
        depth[k] += d;
        depth[k] >= 0
    }) && depth == [0; 3]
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
        let opts = Options { ignore_unknown_packages: true, ..Default::default() };
        Analyzer::new(&project, &db, opts).run(0)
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
        let msgs: Vec<&str> = a.diags.iter().map(|d| d.message.as_str()).collect();
        assert!(msgs.is_empty(), "diagnostics: {msgs:?}");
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
        let msgs: Vec<&str> = a.diags.iter().map(|d| d.message.as_str()).collect();
        assert!(msgs.is_empty(), "diagnostics: {msgs:?}");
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
        let msgs: Vec<&str> = a.diags.iter().map(|d| d.message.as_str()).collect();
        assert!(msgs.is_empty(), "diagnostics: {msgs:?}");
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
        let msgs: Vec<&str> = a.diags.iter().map(|d| d.message.as_str()).collect();
        assert!(msgs.is_empty(), "diagnostics: {msgs:?}");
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
    /// a name that only matches from the subfolder is not found, and the world opens there.
    #[test]
    fn input_from_a_subfolder_file_is_relative_to_the_main_file() {
        let main = "\\documentclass{article}\n\\input{parts/a}\n\\begin{document}\n\\fromb \\fromc\n\\end{document}\n";
        let a = run(&[
            ("main.tex", main),
            ("parts/a.tex", "\\input{parts/b}\n\\input{c}\n"),
            ("parts/b.tex", "\\newcommand{\\fromb}{b}\n"),
            ("parts/c.tex", "\\newcommand{\\fromc}{c}\n"),
        ]);
        assert!(a.diags.is_empty(), "{:?}", a.diags.iter().map(|d| &d.message).collect::<Vec<_>>());
        let b = a.uses.iter().find(|u| u.name == "fromb").unwrap();
        assert!(matches!(b.status, Status::Defined(_)), "{:?}", b.status);
        let c = a.uses.iter().find(|u| u.name == "fromc").unwrap();
        assert_eq!(c.status, Status::Unknown);
    }

    /// A file input while it is being read (review 2026-12-11, product 1: `\input{a}\input{a}` in
    /// a.tex was read 2^20 times) is not read again: the world opens there, as the engine may stop
    /// ("TeX capacity exceeded") or go on in a way we do not follow. What came before is kept.
    #[test]
    fn a_file_input_again_while_read_opens_the_world() {
        let latex = crate::contract::parse_toml(LATEX).unwrap();
        let db = Db { contracts: [("latex".to_string(), latex)].into_iter().collect() };
        let main = "\\documentclass{article}\n\\input{a}\n\\begin{document}\n\\froma \\nope\n\\input{main}\n\\end{document}\n";
        let project = Project { files: [("main.tex", main), ("a.tex", "\\newcommand{\\froma}{a}\n\\input{a}\\input{a}\n")].iter().map(|(p, t)| (p.to_string(), t.to_string())).collect() };
        let run = run_full(&project, &db, Options { ignore_unknown_packages: true, ..Default::default() }, 0);
        assert!(run.steps < 1000, "{} steps", run.steps);
        let a = &run.analysis;
        assert!(matches!(a.uses.iter().find(|u| u.name == "froma").unwrap().status, Status::Defined(_)));
        assert_eq!(a.uses.iter().find(|u| u.name == "nope").unwrap().status, Status::Unknown);
        let why: Vec<&str> = a.opens.iter().map(|o| o.2.as_str()).collect();
        assert_eq!(why, ["input of a.tex while it is being read"]);
    }

    /// Groups nested deeper than the engine allows (255) stop the run with the world open past
    /// 1000 (review 2026-12-11, product 4: the cost of a token grows with the depth, 100,000 nested
    /// braces took 22 s).
    #[test]
    fn groups_nested_too_deep_stop_the_run() {
        let n = 100_000;
        let main = format!("\\documentclass{{article}}\n\\begin{{document}}\n{}\\nope{}\n\\end{{document}}\n", "{".repeat(n), "}".repeat(n));
        let t = std::time::Instant::now();
        let a = run(&[("main.tex", &main)]);
        assert!(t.elapsed().as_secs() < 2, "{:?}", t.elapsed());
        let why: Vec<&str> = a.opens.iter().map(|o| o.2.as_str()).collect();
        assert_eq!(why, ["groups nested more than 1000 deep"]);
        assert!(a.uses.iter().all(|u| u.name != "nope" || u.status != Status::Undefined));
    }

    /// The work of one run is capped (review 2026-12-11, product 1): past 5,000,000 steps (here a
    /// tree of distinct files, each input twice by the one above, 256 reads of a 20,000-token leaf)
    /// the run stops, the world opens there with the reason, and any citation key or label may be
    /// defined in what is left.
    #[test]
    fn a_run_stops_after_its_steps_with_the_world_open() {
        let mut files = vec![];
        for k in 1..9 {
            files.push((format!("f{k}.tex"), format!("\\input{{f{0}}}\\input{{f{0}}}\n", k + 1)));
        }
        files.push(("f9.tex".into(), "x ".repeat(10_000)));
        let why = stop_reasons(files);
        assert_eq!(why, ["the analysis stopped after 5000000 steps"]);
    }

    /// The files one run reads are capped too (fix check of 2026-12-11: a tree of 12 files, each
    /// input four times by the one above, filled the product's 1 GiB of memory within the step
    /// cap): the run stops at the 1001st with the world open.
    #[test]
    fn a_run_stops_after_its_file_reads_with_the_world_open() {
        let mut files = vec![];
        for k in 1..12 {
            files.push((format!("f{k}.tex"), format!("\\input{{f{}}}", k + 1).repeat(4)));
        }
        files.push(("f12.tex".into(), "z\n".into()));
        let t = std::time::Instant::now();
        let why = stop_reasons(files);
        assert!(t.elapsed().as_secs() < 2, "{:?}", t.elapsed());
        assert_eq!(why, ["the analysis stopped after reading 1000 files"]);
    }

    /// Runs main.tex, which inputs f1 in its preamble and uses `\nope` in its body, with `files`;
    /// asserts that any citation key or label may be defined in what is not read and that `\nope`
    /// is not reported, and returns why the world opened.
    fn stop_reasons(files: Vec<(String, String)>) -> Vec<String> {
        let latex = crate::contract::parse_toml(LATEX).unwrap();
        let db = Db { contracts: [("latex".to_string(), latex)].into_iter().collect() };
        let main = ("main.tex".to_string(), "\\documentclass{article}\n\\input{f1}\n\\begin{document}\n\\nope\n\\end{document}\n".to_string());
        let project = Project { files: std::iter::once(main).chain(files).collect() };
        let a = run_full(&project, &db, Options { ignore_unknown_packages: true, ..Default::default() }, 0).analysis;
        for ns in [Ns::Cite, Ns::Label] {
            assert!(a.marks.iter().any(|m| m.kind == MarkKind::Def(ns) && m.name == "#"), "{ns:?}");
        }
        assert!(a.uses.iter().all(|u| u.name != "nope" || u.status != Status::Undefined));
        a.opens.into_iter().map(|o| o.2).collect()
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
        assert!(a.diags.is_empty(), "{:?}", a.diags.iter().map(|d| &d.message).collect::<Vec<_>>());
        for n in ["fromdefs", "frommore"] {
            let u = a.uses.iter().find(|u| u.name == n).unwrap();
            assert!(matches!(u.status, Status::Defined(_)), "{n}: {:?}", u.status);
        }
        let later = a.uses.iter().find(|u| u.name == "later").unwrap();
        assert_eq!(later.status, Status::Unknown, "the name ended by \\relax opens the world");
        let opened = a.opened.as_ref().map(|o| o.2.clone()).unwrap_or_default();
        assert!(opened.contains("parts/defs"), "{opened}");
    }

    /// `\font\x=…` and `\chardef\x=…` define `\x`; `\fontname\font` defines nothing.
    #[test]
    fn shorthand_definitions_define_their_name() {
        let main = "\\documentclass{article}\n\\font\\hv = phvb at 8pt\n\\chardef\\ch=`a\n\\countdef\\cnt=10\n\\begin{document}\n{\\hv x}\\ch\\cnt=1 \\fontname\\font\\textbf{y}\n\\end{document}\n";
        let a = run(&[("main.tex", main)]);
        assert!(a.diags.is_empty(), "{:?}", a.diags.iter().map(|d| &d.message).collect::<Vec<_>>());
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
        assert!(a.diags.is_empty(), "{:?}", a.diags.iter().map(|d| &d.message).collect::<Vec<_>>());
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
        assert!(a.diags.is_empty(), "{:?}", a.diags.iter().map(|d| &d.message).collect::<Vec<_>>());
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
        assert!(a.diags.is_empty(), "{:?}", a.diags.iter().map(|d| &d.message).collect::<Vec<_>>());
        assert!(a.opened.is_none(), "{:?}", a.opened);
        let u = a.uses.iter().find(|u| u.name == "fromdefs").unwrap();
        assert!(matches!(u.status, Status::Defined(_)), "{:?}", u.status);
    }

    /// Environments inside the braces of an argument are not balanced against the text around:
    /// the argument may be stored hook code. A plain group still is.
    #[test]
    fn environments_inside_argument_braces_are_not_balanced() {
        let main = "\\documentclass{article}\n\\newenvironment{x}{}{}\n\\begin{document}\n\\textbf{\\begin{x}}\\textbf{\\end{x}}\n\\end{document}\n";
        let a = run(&[("main.tex", main)]);
        assert!(a.diags.is_empty(), "{:?}", a.diags.iter().map(|d| &d.message).collect::<Vec<_>>());
        let plain = "\\documentclass{article}\n\\newenvironment{x}{}{}\n\\begin{document}\n{\\begin{x}}\n\\end{document}\n";
        assert!(!run(&[("main.tex", plain)]).diags.is_empty());
    }

    /// An argument run in place with no group: what is opened in its braces stays open with its
    /// local names, and an end in its braces ends what was opened before them (LuaLaTeX accepts
    /// both documents).
    #[test]
    fn environments_across_argument_braces() {
        let pre = "\\documentclass{article}\n\\newcommand{\\keep}[1]{#1}\n\\newenvironment{x}{}{}\n\\begin{document}\n";
        for body in ["\\keep{\\begin{x}\\newcommand{\\inx}{}} \\inx \\end{x}", "\\begin{x}\\keep{\\end{x}}", "{\\begin{x}\\keep{\\end{x}}}"] {
            let a = run(&[("main.tex", &format!("{pre}{body}\n\\end{{document}}\n"))]);
            assert!(a.diags.is_empty(), "{body}: {:?}", a.diags.iter().map(|d| &d.message).collect::<Vec<_>>());
            assert!(a.uses.iter().all(|u| !matches!(u.status, Status::Undefined)), "{body}");
        }
        // The rest of an environment whose inside we do not know stays unknown past the braces.
        let pre = "\\documentclass{article}\n\\newcommand{\\keep}[1]{#1}\n\\begin{document}\n";
        for body in ["\\keep{\\begin{y}}\n\\STATE a\n\\end{y}", "\\begin{y}\\STATE a\\keep{\\end{y}}"] {
            let a = run(&[("main.tex", &format!("{pre}{body}\n\\end{{document}}\n"))]);
            assert!(a.uses.iter().all(|u| u.name != "STATE" || matches!(u.status, Status::Unknown)), "{body}");
        }
    }

    /// A verbatim argument read from the source keeps `%` and `#` as text, as hyperref's `\url`
    /// reads it; one already read as tokens (inside another argument) keeps its tokens.
    #[test]
    fn verbatim_argument_is_read_raw() {
        let main = "\\documentclass{article}\n\\begin{document}\n\\url{http://a.b/{c}#d%20e} \\zzz\n\\textbf{\\url{x}}\n\\end{document}\n";
        let a = run(&[("main.tex", main)]);
        assert!(a.diags.iter().all(|d| d.message == "\\zzz is undefined"), "{:?}", a.diags.iter().map(|d| &d.message).collect::<Vec<_>>());
        assert!(a.uses.iter().any(|u| u.name == "zzz" && matches!(u.status, Status::Undefined)));
    }

    /// A package of the project, which the engine loads, is not the copy a contract of its name
    /// describes: with or without a snapshot, the contract's closed answer for algorithmic does not
    /// make the ICML template's `\\INPUT` (defined inside algorithmic) undefined.
    #[test]
    fn a_project_package_is_read_before_the_contract_of_its_name() {
        let alg = "[package]\nname = \"algorithmic\"\ncomplete = true\n[cmd.algcmd]\nargs = \"m:text\"\npure = true\n[env.algorithmic]\nclosed = true\nbinds = [\"STATE\"]\n";
        let db = Db { contracts: [("latex", LATEX), ("algorithmic", alg)].into_iter().map(|(k, t)| (k.to_string(), crate::contract::parse_toml(t).unwrap())).collect() };
        // The project's copy discards the argument that the contract's copy typesets.
        let sty = "\\newenvironment{algorithmic}{\\newcommand{\\STATE}{x}\\newcommand{\\INPUT}{y}}{}\\def\\algcmd#1{}\n";
        let main = "\\documentclass{article}\n\\usepackage{algorithmic}\n\\begin{document}\n\\algcmd{\\zzq}\n\\begin{algorithmic}\n\\INPUT \\STATE\n\\end{algorithmic}\n\\end{document}\n";
        let entry = |n: &str, m: &str| (n.to_string(), crate::engine::Entry { n: n.to_string(), c: "call".into(), p: false, m: m.to_string() });
        let snap: crate::engine::Dump = [
            entry("ver@algorithmic.sty", "->2026/01/01"),
            entry("algorithmic", "->\\def \\STATE {x}\\def \\INPUT {y}"),
            entry("endalgorithmic", "->"),
            entry("algcmd", "#1->"),
            entry("document", "->\\relax "),
            entry("enddocument", "->\\relax "),
        ]
        .into_iter()
        .collect();
        let undefined = |files: Vec<(String, String)>, snapshot: Option<&crate::engine::Dump>| {
            let project = Project { files };
            let a = Analyzer::new(&project, &db, Options { ignore_unknown_packages: true, snapshot, ..Default::default() }).run(0);
            a.uses.iter().filter(|u| u.status == Status::Undefined).map(|u| u.name.clone()).collect::<Vec<_>>()
        };
        for s in [None, Some(&snap)] {
            assert_eq!(undefined(vec![("main.tex".into(), main.into()), ("algorithmic.sty".into(), sty.into())], s), Vec::<String>::new());
            assert_eq!(undefined(vec![("main.tex".into(), main.into())], s), vec!["zzq".to_string(), "INPUT".to_string()]);
        }
    }

    /// A package the snapshot shows loaded that the reading did not load gives every command of its
    /// contract that nothing defines yet; a name the document defines keeps the document's
    /// definition, and a name two such packages describe differently keeps the snapshot's meaning.
    #[test]
    fn late_package_loads_its_whole_contract() {
        let pa = "[package]\nname = \"pa\"\ncomplete = true\n[cmd.pacmd]\nargs = \"m\"\npure = true\n[cmd.mine]\nargs = \"m\"\npure = true\n[cmd.shared]\nargs = \"m\"\npure = true\n";
        let pb = "[package]\nname = \"pb\"\ncomplete = true\n[cmd.shared]\nargs = \"m m\"\npure = true\n";
        let db = Db {
            contracts: [("latex", LATEX), ("pa", pa), ("pb", pb)].into_iter().map(|(k, t)| (k.to_string(), crate::contract::parse_toml(t).unwrap())).collect(),
        };
        let entry = |n: &str, c: &str, m: &str| (n.to_string(), crate::engine::Entry { n: n.to_string(), c: c.to_string(), p: false, m: m.to_string() });
        let snap: crate::engine::Dump = [
            entry("ver@pa.sty", "call", "->2026/01/01"),
            entry("ver@pb.sty", "call", "->2026/01/01"),
            entry("newcommand", "call", "->\\@star@or@long \\new@command "),
            entry("pacmd", "call", "->\\relax "),
            entry("mine", "call", "->x"),
            entry("shared", "call", "#1->#1"),
            entry("document", "call", "->\\relax "),
            entry("enddocument", "call", "->\\relax "),
        ]
        .into_iter()
        .collect();
        let main = "\\newcommand{\\mine}{x}\n\\begin{document}\n\\pacmd{a} \\mine \\shared{b}\n\\end{document}\n";
        let project = Project { files: vec![("main.tex".to_string(), main.to_string())] };
        let mut a = Analyzer::new(&project, &db, Options { snapshot: Some(&snap), ignore_unknown_packages: true, ..Default::default() });
        a.start(0);
        while a.step() {}
        let origin = |n: &str| a.lookup(n, false).map(|d| d.origin.clone());
        assert_eq!(origin("pacmd"), Some(Origin::Package("pa".into())));
        assert!(matches!(origin("mine"), Some(Origin::Source { .. })), "{:?}", origin("mine"));
        assert_eq!(origin("shared"), Some(Origin::Primitive));
        assert_eq!(a.out.loaded, vec!["latex".to_string(), "pa".to_string()]);
    }

    /// The preamble gives `\\zzinner`, which a package's pure `\\pkcmd` calls in the snapshot,
    /// code that defines `\\zzg`: `\\pkcmd` is tainted (`taint_callers`), so its use opens the
    /// world instead of leaving `\\zzg` undefined. In the body, `\\zzinner` let to a document
    /// macro whose probe saw it define `\\zzg`, which the document writes, opens the world
    /// (`unwritten_effects` is false); one whose probe saw it define only a name no file writes
    /// (a made-up probe answer here) changes nothing.
    #[test]
    fn redefined_callee_taints_its_callers() {
        let pa = "[package]\nname = \"pa\"\ncomplete = true\n[cmd.pkcmd]\nargs = \"\"\npure = true\n[cmd.zzinner]\nargs = \"\"\npure = true\n";
        let db = Db { contracts: [("latex", LATEX), ("pa", pa)].into_iter().map(|(k, t)| (k.to_string(), crate::contract::parse_toml(t).unwrap())).collect() };
        let entry = |n: &str, m: &str| (n.to_string(), crate::engine::Entry { n: n.to_string(), c: "call".into(), p: false, m: m.to_string() });
        let probes: HashMap<String, Purity> = [("zzdoc", "zzg"), ("zzother", "zzunseen")].into_iter().map(|(n, d)| (n.to_string(), Purity::Effects(vec![format!("def {d} global=1").parse().unwrap()]))).collect();
        let undefined = |pre: &str, body: &str| {
            let snap: crate::engine::Dump = [
                entry("ver@pa.sty", "->2026/01/01"),
                entry("pkcmd", "->\\zzinner "),
                entry("zzinner", if pre.is_empty() { "->" } else { "->\\gdef \\zzg {}" }),
                entry("zzdoc", "->\\gdef \\zzg {}"),
                entry("zzother", "->\\relax "),
                entry("document", "->\\relax "),
                entry("enddocument", "->\\relax "),
            ]
            .into_iter()
            .collect();
            let main = format!("\\usepackage{{pa}}\n\\def\\zzdoc{{\\gdef\\zzg{{}}}}\\def\\zzother{{\\relax}}\n{pre}\n\\begin{{document}}\n{body}\\pkcmd \\zzg\n\\end{{document}}\n");
            let project = Project { files: vec![("main.tex".to_string(), main)] };
            let a = Analyzer::new(&project, &db, Options { snapshot: Some(&snap), doc_purity: Some(&probes), ignore_unknown_packages: true, ..Default::default() }).run(0);
            a.uses.iter().filter(|u| u.status == Status::Undefined).map(|u| u.name.clone()).collect::<Vec<_>>()
        };
        assert_eq!(undefined("\\def\\zzinner{\\gdef\\zzg{}}", ""), Vec::<String>::new());
        assert_eq!(undefined("", "\\let\\zzinner\\zzdoc "), Vec::<String>::new());
        assert_eq!(undefined("", "\\let\\zzinner\\zzother "), vec!["zzg".to_string()]);
    }
}

#[cfg(test)]
mod arg_tests {
    use super::*;

    const LATEX: &str = r#"
[package]
name = "latex"
complete = true
[cmd.newcommand]
args = "s m:cs o:number o:code m:code"
effect = ["cmd #2 nargs=#3 default=#4 body=#5 local=1 short=#1"]
[cmd.providecommand]
args = "s m:cs o:number o:code m:code"
effect = ["cmd #2 nargs=#3 default=#4 body=#5 local=1"]
[cmd.DeclareMathOperator]
args = "s m:cs m:text"
effect = ["cmd #2"]
[cmd.NewDocumentCommand]
args = "m:cs m:code m:code"
effect = ["xcmd #1 spec=#2 body=#3 local=1 exact=1"]
[cmd.ProvideDocumentCommand]
args = "m:cs m:code m:code"
effect = ["xcmd #1 spec=#2 body=#3 local=1"]
[cmd.input]
args = "m:input-file"
effect = ["input #1"]
[cmd.fbox]
args = "m:text"
pure = true
[cmd.nosig]
args = ""
pure = true
[cmd.iffalse]
args = ""
pure = true
[cmd.fi]
args = ""
pure = true
"#;

    /// The errors read from `files` (main first): (file, byte offset, message).
    fn missing(files: &[(&str, &str)]) -> Vec<(String, usize, String)> {
        let mut latex = crate::contract::parse_toml(LATEX).unwrap();
        latex.cmds.get_mut("iffalse").unwrap().cond = 1;
        latex.cmds.get_mut("fi").unwrap().cond = -1;
        let db = Db { contracts: [("latex".to_string(), latex)].into_iter().collect() };
        let project = Project { files: files.iter().map(|(n, t)| (n.to_string(), t.to_string())).collect() };
        let a = Analyzer::new(&project, &db, Options::default()).run(0);
        a.diags.into_iter().filter(|d| d.error).map(|d| (project.files[d.file].0.clone(), d.span.start, d.message)).collect()
    }

    #[test]
    fn brace_par_and_end_of_file() {
        let defs = "\\newcommand*{\\n}[1]{#1}\\newcommand{\\l}[2]{#1}\\NewDocumentCommand{\\x}{+m m}{}\n";
        let got = missing(&[("main.tex", &format!("{defs}x {{\\n}}\\l{{a}}\\par \\n\n\n\\x\\par\n\n{{{{\\n}}}}\\l{{a}}"))]);
        let msgs: Vec<&str> = got.iter().map(|g| g.2.as_str()).collect();
        assert_eq!(msgs, vec![
            "\\n takes 1 argument; 0 given · \\n{#1} · main.tex:1",
            "\\n takes 1 argument; 0 given before \\par · \\n{#1} · main.tex:1",
            "\\x takes 2 arguments; 1 given before \\par · \\x{#1}{#2} · main.tex:1",
            "\\n takes 1 argument; 0 given · \\n{#1} · main.tex:1",
            "\\l takes 2 arguments; 1 given before the end of the file · \\l{#1}{#2} · main.tex:1",
        ]);
        assert_eq!(got[0].1, defs.len() + 3);
    }

    #[test]
    fn unclosed_optional_argument_ends_at_the_brace() {
        let got = missing(&[("main.tex", "\\newcommand*{\\o}[2][x]{#2}\nx {\\o[b}\n\nmore\n")]);
        let msgs: Vec<&str> = got.iter().map(|g| g.2.as_str()).filter(|m| m.contains("takes")).collect();
        assert_eq!(msgs, vec!["\\o takes 1 argument; 0 given · \\o[#1]{#2} · main.tex:1"]);
    }

    #[test]
    fn end_of_an_input_file() {
        let got = missing(&[("main.tex", "\\newcommand*{\\h}[2]{}\n\\input{sec}\nmore}\n"), ("sec.tex", "\\h{F}")]);
        assert_eq!(got.len(), 1);
        assert_eq!((got[0].0.as_str(), got[0].1), ("sec.tex", 0));
        assert!(got[0].2.contains("before the end of the file"));
    }

    #[test]
    fn never_reported() {
        let defs = "\\newcommand*{\\n}[1]{#1}\\newcommand*{\\o}[2][x]{#2}\\def\\u#1.{}\\def\\p x#1{}\\DeclareMathOperator{\\op}{op}\n";
        for body in [
            "\\n x \\n{a}{b} {\\o{a}} {\\o[b]{c}}",
            "{\\u}",
            "{\\p x}",
            "\\newcommand{\\b}{\\n}\\newcommand{\\c}{{\\n}}",
            "{\\expandafter\\n}",
            "{\\expandafter%\n\\n}",
            "\\iffalse{\\n}\\fi",
            "{\\op}",
            "\\fbox{\\n{\\fbox{a}}}",
            "\\n\r\n{a}\r\n\\n %\r\n{b}",
            "\\long%\n\\def\\ld#1{#1}\\ld\\par x",
            "\\providecommand*{\\n}[2]{}\\n{a}}",
            "\\NewDocumentCommand{\\y}{m}{}\\ProvideDocumentCommand{\\y}{mm}{}\\y{a}}",
            "\\let\\ea\\expandafter{\\ea\\n}",
            // A `}` or `\\par` that may end a macro's argument, whose body goes on after it.
            "\\fbox{\\n}",
            "\\fbox{\\n\\par}",
            "\\newcommand*\\wrap[1]{#1}\\wrap{\\n}",
            "\\nosig{\\n} \\nosig*{\\n} \\nosig[x]{\\n} \\nosig\n{\\n} \\nosig %\n{\\n} \\nosig{\\n\\par}",
            "\\fbox{x}{\\n}",
            // `\\newcommand*` of an existing command: the engine keeps the old one.
            "x {\\newcommand*{\\n}[2]{}\\n{a}}",
        ] {
            assert_eq!(missing(&[("main.tex", &format!("{defs}{body}\n"))]), vec![], "{body}");
        }
    }

    #[test]
    fn long_def_prefix() {
        let got = missing(&[("main.tex", "\\long\\def\\a#1{}\\def\\b#1{}\\global\\long\\def\\c#1{}\n{\\a\\par}x{\\b\\par}x{\\c\\par}\n")]);
        assert_eq!(got.len(), 1);
        assert!(got[0].2.starts_with("\\b takes 1 argument"));
    }

    /// Undefined reports of a one-file paper read with the repository's kernel contract, strict and
    /// without a snapshot.
    fn undefined_kernel(body: &str) -> Vec<String> {
        let latex = crate::contract::parse_toml(include_str!("../contracts/latex.toml")).unwrap();
        let db = Db { contracts: [("latex".to_string(), latex)].into_iter().collect() };
        let text = format!("\\documentclass{{article}}\n{body}\n");
        let project = Project { files: vec![("main.tex".into(), text)] };
        let a = Analyzer::new(&project, &db, Options { ignore_unknown_packages: true, ..Default::default() }).run(0);
        a.uses.iter().filter(|u| u.status == Status::Undefined).map(|u| u.name.clone()).collect()
    }

    /// The soundness holes of `adversarial/` (ucr-61 to ucr-76, ucr-43 to ucr-45, ucr-57): each
    /// name `\s…` below is defined by the engine where it is used, so none may be reported; and the
    /// closing `\nope` of the precision cases still is.
    #[test]
    fn definitions_reached_by_let_expandafter_computed_names_and_kept_names() {
        for body in [
            // \let copies a macro's effects, and a definer's.
            "\\newcommand\\uc{\\gdef\\ssw{}}\\let\\ub\\uc\\ub\\ssw",
            "\\newcommand\\mk[1]{\\def#1{}}\\let\\mkk\\mk\\mkk\\ssu\\ssu",
            "\\newcommand\\mk[1]{\\def#1{}}\\let\\oldmk\\mk\\renewcommand\\mk[1]{\\oldmk{#1}}\\mk\\sst\\sst",
            "\\newcommand\\ua{\\ub}\\newcommand\\ub{x}\\newcommand\\uc{\\gdef\\ssx{}}\\let\\ub\\uc\\ua\\ssx",
            "\\let\\mydef\\gdef\\mydef\\ssa{}\\ssa",
            "\\let\\mydef=\\newcommand\\mydef\\ssb{}\\ssb",
            "\\futurelet\\nx\\relax\\gdef\\ssz{}\\nx\\ssc{}\\ssc\\ssz",
            // \expandafter before a definer, and in the name's place.
            "\\expandafter\\gdef\\expandafter\\ssm\\expandafter{\\relax}\\ssm",
            "\\newcommand\\mkx{\\expandafter\\gdef\\expandafter\\ssn\\expandafter{\\relax}}\\mkx\\ssn",
            "\\def\\nm{\\ssd}\\expandafter\\def\\nm{}\\ssd",
            "\\def\\nm{\\ssd}\\newcommand\\mk{\\expandafter\\def\\nm{}}\\mk\\ssd",
            "\\def\\pp{{}}\\expandafter\\def\\expandafter\\x\\expandafter\\pp\\x\\sse",
            "\\edef\\mk#1{\\noexpand\\gdef\\noexpand#1{}}\\mk\\ssf\\ssf",
            // \expandafter before any definer, and before a parameter in a body (r-05 to r-12).
            "\\def\\nm{\\ssg}\\expandafter\\newcommand\\nm{}\\ssg",
            "\\def\\nm{\\ssh}\\expandafter\\providecommand\\nm{}\\ssh",
            "\\def\\nm{\\ssi}\\expandafter\\NewDocumentCommand\\nm{}{}\\ssi",
            "\\def\\nm{\\ssj}\\def\\ea#1#2{\\expandafter#1#2}\\ea\\def\\nm{}\\ssj",
            // A name built from a macro's text.
            "\\def\\envnm{zq}\\newenvironment{\\envnm}{}{}\\begin{document}\\begin{zq}\\end{zq}",
            "\\newcommand\\mkenv[1]{\\newenvironment{#1}{}{}}\\def\\envnm{zq}\\mkenv{\\envnm}\\begin{document}\\begin{zq}\\end{zq}",
            "\\def\\cn{zq}\\newcounter{\\cn}\\thezq",
            // \newcommand and \providecommand leave an existing name as it is.
            "\\newcommand\\mk[1]{\\def#1{}}\\newcommand\\mk[1]{}\\mk\\ssq\\ssq",
            "\\newcommand\\mk[1]{\\def#1{}}\\providecommand\\mk[1]{}\\mk\\ssp\\ssp",
        ] {
            assert_eq!(undefined_kernel(body), Vec::<String>::new(), "{body}");
        }
        for body in [
            // An environment's code that defines globally, at \begin and at \end.
            "\\newenvironment{foo}{\\gdef\\xa{}}{\\gdef\\xb{}}\\begin{foo}\\end{foo}\\xa\\xb",
            "\\newenvironment{foo}{}{}\\renewenvironment{foo}{\\gdef\\xa{}}{}\\begin{foo}\\end{foo}\\xa",
            // A macro that calls one the document redefines afterwards (no snapshot: the world opens).
            "\\newcommand\\lb{x}\\newcommand\\la{\\lb}\\renewcommand\\lb{\\def\\lc{y}}\\begin{document}\\la\\lc",
        ] {
            assert_eq!(undefined_kernel(body), Vec::<String>::new(), "{body}");
        }
        for body in [
            "\\newcommand\\a{x}\\let\\b\\a\\b\\nope",
            "\\def\\x{}\\expandafter\\def\\expandafter\\x\\expandafter{\\x y}\\x\\nope",
            "\\newcommand\\a{x}\\providecommand\\a{\\gdef\\y{}}\\a\\nope",
            "\\let\\b\\relax\\b\\nope",
        ] {
            assert_eq!(undefined_kernel(body), vec!["nope".to_string()], "{body}");
        }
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

    /// A document macro whose body defines what we cannot name runs as TeX runs it (`expand`): the
    /// world stays closed, so `\nope` is still reported, and what the body defines, also through
    /// a macro defined after it or an optional argument's default, is known. A body that leaves a
    /// group open is not expanded (the world opens), and an argument holding a key is run in place.
    #[test]
    fn expansion_of_bodies_that_define() {
        let an = |body: &str| {
            let latex = crate::contract::parse_toml(include_str!("../contracts/latex.toml")).unwrap();
            let db = Db { contracts: [("latex".to_string(), latex)].into_iter().collect() };
            let project = Project { files: vec![("main.tex".into(), format!("\\documentclass{{article}}\n{body}\n"))] };
            Analyzer::new(&project, &db, Options { ignore_unknown_packages: true, ..Default::default() }).run(0)
        };
        let undefined = |a: &Analysis| a.uses.iter().filter(|u| u.status == Status::Undefined && !u.env).map(|u| u.name.clone()).collect::<Vec<_>>();
        for body in [
            "\\newcommand\\mk[1]{\\def#1{}}\\begin{document}\\mk\\sa\\sa\\nope",
            "\\newcommand\\la{\\lb}\\newcommand\\lb{\\gdef\\sb{}}\\begin{document}\\la\\sb\\nope",
            "\\newcommand\\mko[2][\\gdef\\sc{}]{\\def#2{}#1}\\begin{document}\\mko\\sd\\sd\\sc\\nope",
            "\\newcommand\\mkc[1]{\\expandafter\\def\\csname s#1\\endcsname{}}\\begin{document}\\mkc{j}\\sj\\nope",
            "\\newcommand\\mkg[1]{\\begingroup\\gdef#1{}\\endgroup}\\begin{document}\\mkg\\sg\\sg\\nope",
        ] {
            let a = an(body);
            assert_eq!(undefined(&a), vec!["nope".to_string()], "{body} {:?}", a.opened);
        }
        let a = an("\\newcommand\\bg[1]{\\begingroup\\gdef#1{}}\\newcommand\\eg{\\endgroup}\\begin{document}\\bg\\sh\\eg\\sh\\nope");
        assert!(undefined(&a).is_empty() && a.opened.is_some(), "{:?}", a.opened);
        let a = an("\\newcommand\\keep[1]{\\gdef\\stored{#1}\\gdef\\si{}}\\begin{document}\\keep{\\label{x}}\\si\\nope");
        assert_eq!(undefined(&a), Vec::<String>::new(), "{:?}", a.opened);
        assert!(a.marks.iter().any(|m| m.kind == MarkKind::Def(Ns::Label) && m.name == "x"));
        // A key-typed parameter: the call is not expanded, so its arguments are read once as typed
        // (once as tokens and again as typed, the label would be recorded twice: "multiply defined").
        let a = an("\\newcommand\\lc[2]{\\label{#1}\\expandafter\\def\\csname c#1\\endcsname{}#2}\\begin{document}\\section{A}\\lc{a}{\\cite{k}}");
        assert_eq!(a.marks.iter().filter(|m| m.kind == MarkKind::Def(Ns::Label) && m.name == "a").count(), 1);
        assert!(crate::names::duplicates(&a.marks, Ns::Label).is_empty());
        // Fan-out: each level defines a computed name and calls the level below 6 times, 8 deep.
        // Past `EXPANSION_READS` body tokens a call is not expanded and opens the world.
        let mut defs = "\\newcommand\\lh[1]{\\expandafter\\def\\csname zh#1\\endcsname{}}".to_string();
        for (x, y) in "abcdefg".chars().zip("bcdefgh".chars()) {
            defs += &format!("\\newcommand\\l{x}[1]{{\\expandafter\\def\\csname z{x}#1\\endcsname{{}}{}}}", format!("\\l{y}{{#1}}").repeat(6));
        }
        let a = an(&format!("{defs}\\begin{{document}}\\la{{q}}\\nope"));
        assert!(a.opened.as_ref().is_some_and(|o| o.2.contains("whose body defines")), "{:?}", a.opened);
        // Many cheap calls on one line: the budget is per line, not per call, so it is reached too.
        let a = an(&format!("{defs}\\begin{{document}}{}\\nope", "\\le{q}".repeat(1000)));
        assert!(a.opened.as_ref().is_some_and(|o| o.2.contains("whose body defines")), "{:?}", a.opened);
    }

    /// The three forms of a snapshot meaning `engine_body` reads: `\\newcommand`'s optional
    /// argument (`\\@protected@testopt`), a robust command (`\\protect`), and plain parameters;
    /// and a meaning the dump may have cut is none, while a longer one is whole (`engine::may_be_cut`).
    #[test]
    fn engine_body_forms() {
        let entry = |n: &str, m: &str| (n.to_string(), crate::engine::Entry { n: n.into(), c: "call".into(), p: false, m: m.into() });
        let snap: crate::engine::Dump = [
            entry("opt", "->\\@protected@testopt \\opt \\\\opt {dflt}"),
            entry("\\opt", "[#1]#2->\\gdef #2{#1}"),
            entry("rob", "->\\protect \\rob  "),
            entry("rob ", "#1->\\textbf {#1}a\\_b{}"),
            entry("pl", "#1#2->\\@x#2#1"),
            entry("long", &format!("#1->{}", "x".repeat(crate::engine::MEANING_CUT - 4))),
            entry("cutchar", &format!("#1->{}\u{fffd}", "x".repeat(crate::engine::MEANING_CUT - 5))),
            entry("whole", &format!("#1->{}", "x".repeat(crate::engine::MEANING_CUT))),
        ]
        .into_iter()
        .collect();
        let body = |n: &str| engine_body(&snap, n, &snap[n], 0);
        let cs = |n: &str| Tok::Cs(n.into());
        let toks = |b: &MacroBody| b.toks.iter().map(|t| t.tok.clone()).collect::<Vec<_>>();
        let o = body("opt").unwrap();
        assert_eq!((o.params, o.default.as_ref().map(|d| d.len())), (Some(2), Some(4)));
        assert_eq!(toks(&o)[0], cs("gdef"));
        let r = body("rob").unwrap();
        assert_eq!(r.params, Some(1));
        assert_eq!(&toks(&r)[..1], &[cs("textbf")]);
        assert!(toks(&r).contains(&cs("_")) && !toks(&r).contains(&cs("_b")));
        let p = body("pl").unwrap();
        assert_eq!((p.params, toks(&p)[0].clone(), toks(&p)[1].clone()), (Some(2), cs("@"), Tok::Char('x', Cat::Letter)));
        assert!(body("long").is_none() && body("cutchar").is_none());
        assert_eq!(body("whole").map(|b| b.toks.len()), Some(crate::engine::MEANING_CUT));
    }

    /// The snapshot closure (`snapshot_pure`): a robust command is as pure as its inner command, in
    /// both forms `\\DeclareRobustCommand` gives it; `\\directlua` runs code and is not pure, behind a
    /// robust command or not; the private target of an assignment is written to, not run; a
    /// meaning the dump may have cut is not pure.
    #[test]
    fn snapshot_closure_robust_lua_and_assignments() {
        let entry = |n: &str, c: &str, m: &str| (n.to_string(), crate::engine::Entry { n: n.into(), c: c.into(), p: false, m: m.into() });
        let snap: crate::engine::Dump = [
            entry("rob", "call", "->\\protect \\rob  "),
            entry("rob ", "long_call", "#1->\\textbf {#1}"),
            entry("robx", "call", "->\\x@protect \\robx \\protect \\robx  "),
            entry("robx ", "long_call", "->x"),
            entry("x@protect", "call", "#1->\\ifx \\protect \\relax \\else \\@x@protect #1\\fi "),
            entry("@x@protect", "call", "#1\\fi #2#3->\\fi \\protect #1"),
            entry("roblua", "call", "->\\protect \\roblua  "),
            entry("roblua ", "long_call", "->\\directlua {token.set_macro('zz','','global')}"),
            entry("lua", "call", "->\\directlua {token.set_macro('zz','','global')}"),
            entry("directlua", "directlua", "\\directlua"),
            entry("@tempa", "call", "->\\gdef \\zz {}"),
            entry("asg", "call", "->\\def \\@tempa {x}\\textbf {y}"),
            entry("runs", "call", "->\\let \\@tempb \\relax \\@tempa "),
            entry("cut", "call", &format!("->{}", "x".repeat(crate::engine::MEANING_CUT - 2))),
        ]
        .into_iter()
        .collect();
        let pure = Def::new(None, Certainty::Definite, Origin::Primitive, Purity::Pure);
        let unknown = Def::new(None, Certainty::Definite, Origin::Primitive, Purity::Unknown);
        let known = |n: &str| -> Option<&Def> {
            match n {
                "protect" | "relax" | "textbf" | "ifx" | "else" | "fi" => Some(&pure),
                _ if snap.contains_key(n) => Some(&unknown),
                _ => None,
            }
        };
        let got = |n: &str| snapshot_pure(&snap, &known, &|_| false, &|_| None, n, &mut HashMap::new(), 0, &mut HashMap::new());
        for n in ["rob", "robx", "asg"] {
            assert!(got(n), "{n}");
        }
        for n in ["roblua", "lua", "runs", "cut", "@tempa"] {
            assert!(!got(n), "{n}");
        }
    }

    /// A command whose contract says it defines nothing, given an argument the analyzer does not
    /// run (keys, a number, an optional one) that holds code which may define, may define: the
    /// world opens there (`code_args`). Arguments without such code change nothing.
    #[test]
    fn code_in_arguments_that_are_not_run() {
        let extra = "[cmd.boxit]\nargs = \"o m:keys=boxit m:number m:text\"\npure = true\n";
        let latex = crate::contract::parse_toml(&format!("{}\n{extra}", include_str!("../contracts/latex.toml"))).unwrap();
        let db = Db { contracts: [("latex".to_string(), latex)].into_iter().collect() };
        let undefined = |body: &str| {
            let project = Project { files: vec![("main.tex".into(), format!("\\documentclass{{article}}\n{body}\n"))] };
            let a = Analyzer::new(&project, &db, Options { ignore_unknown_packages: true, ..Default::default() }).run(0);
            a.uses.iter().filter(|u| u.status == Status::Undefined).map(|u| u.name.clone()).collect::<Vec<_>>()
        };
        assert_eq!(undefined("\\boxit[a]{width=2cm}{1}{x}\\nope"), vec!["nope".to_string()]);
        for body in ["\\boxit{execute={\\gdef\\zz{}}}{1}{x}\\zz", "\\boxit{a}{\\gdef\\zz{}1}{x}\\zz", "\\boxit[\\gdef\\zz{}]{a}{1}{x}\\zz"] {
            assert_eq!(undefined(body), Vec::<String>::new(), "{body}");
        }
    }


    /// The kernel's built names (`\\cite` runs `\\b@KEY`), defined by the document with code that
    /// may define, open the world. Known hole H1 (soundness-holes.md): a package command that runs
    /// a name it builds with another prefix is not seen to call it. The second case states the
    /// hole; when it fails, the hole is closed: update soundness-holes.md and
    /// `adversarial/accepted-holes.tsv`.
    #[test]
    fn built_callees_kernel_prefixes_and_known_hole_h1() {
        let latex = crate::contract::parse_toml(include_str!("../contracts/latex.toml")).unwrap();
        let cite = crate::contract::parse_toml("[package]\nname = \"citetoy\"\ncomplete = true\n[cmd.cite]\nargs = \"o m:cite\"\npure = true\n[cmd.usekey]\nargs = \"m\"\npure = true\n").unwrap();
        let db = Db { contracts: [("latex".to_string(), latex), ("citetoy".to_string(), cite)].into_iter().collect() };
        for (body, want) in [
            ("\\def\\b@keya{\\gdef\\ssa{}}\\cite{keya}\\ssa", vec![]),
            ("\\def\\zk@keya{\\gdef\\ssa{}}\\usekey{keya}\\ssa", vec!["ssa"]),
        ] {
            let text = format!("\\documentclass{{article}}\n\\usepackage{{citetoy}}\n\\begin{{document}}\n\\makeatletter{body}\\makeatother\n\\end{{document}}\n");
            let project = Project { files: vec![("main.tex".into(), text)] };
            let a = Analyzer::new(&project, &db, Options { ignore_unknown_packages: true, ..Default::default() }).run(0);
            let got: Vec<&str> = a.uses.iter().filter(|u| u.status == Status::Undefined && !u.env).map(|u| u.name.as_str()).collect();
            assert_eq!(got, want, "{body} {:?}", a.opened);
        }
    }
}

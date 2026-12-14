//! The analysis core: one open project kept up to date across edits, and the questions an editor
//! asks about it, as a typed Rust API. It knows nothing of LSP, JSON-RPC or I/O: files come from a
//! `Host`, engine data is given to it (`PackageData` at `open`), positions are byte offsets, answers are plain structs. `lsp.rs` is the one place that
//! turns them into protocol messages; the drivers (`driver.rs`) move messages and give it idle time.

use crate::{bib, cite};
use crate::analyze::{self, Certainty, Db, Def, Edit, Origin, Placement, Project, Run};
use crate::contract::{Contract, Purity};
use crate::host::{Host, ReadError};
use crate::keys;
use crate::lex::line_of;
use crate::sig::{Arg, Ty};
use std::collections::{BTreeSet, HashMap, HashSet};

/// The package data an analysis needs: the contracts of the packages a project may load, a
/// release asset per engine and year. Required to open a project (`Core::open`): without it every
/// kernel command would read as undefined.
#[derive(Clone, Debug, Default)]
pub struct PackageData {
    contracts: Vec<Contract>,
}

impl PackageData {
    /// The contracts `contracts`, one per package (the last of a name wins).
    pub fn new(contracts: Vec<Contract>) -> PackageData {
        PackageData { contracts }
    }
}

/// Is `name` a file the bibliography code reads rather than the analysis (`.bib`, `.bbl`)?
pub fn is_bib(name: &str) -> bool {
    name.ends_with(".bib") || name.ends_with(".bbl")
}

/// Is `path` read as TeX source: what `\input`, `\include` and `\usepackage` bring in (`.tex`,
/// `.sty`, `.cls`, `.ltx`, TikZ code), and a `.bbl` (`\input{main.bbl}`). Other files are listed
/// only, for paths and links; `.bib` and `.bbl` files are databases too (`is_bib`).
pub fn is_source(path: &str) -> bool {
    [".tex", ".sty", ".cls", ".ltx", ".bbl", ".tikz", ".pgf"].iter().any(|e| path.ends_with(e))
}

/// The file the engine compiles, when nobody says: `main.tex` if it starts a document, else the
/// first `.tex` in the order given that does. `None` when no `.tex` has `\documentclass`.
pub fn find_main<'a>(texts: impl Iterator<Item = (&'a str, &'a str)>) -> Option<String> {
    let starts: Vec<&str> = texts.filter(|(p, t)| p.ends_with(".tex") && t.contains("\\documentclass")).map(|(p, _)| p).collect();
    starts.iter().find(|p| **p == "main.tex").or(starts.first()).map(|p| p.to_string())
}

/// Why a project could not be opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenError {
    /// No file to compile: none was named and no `.tex` has `\documentclass`.
    NoMain,
    /// The main file named is not a file the host can read as text.
    MainNotReadable(String, ReadError),
    /// The main file named is not TeX source (`is_source`).
    MainNotSource(String),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpenError::NoMain => write!(f, "no file starts a document (\\documentclass)"),
            OpenError::MainNotReadable(m, e) => write!(f, "the main file {m} cannot be read ({e:?})"),
            OpenError::MainNotSource(m) => write!(f, "the main file {m} is not TeX source"),
        }
    }
}

/// Why an edit was not made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditError {
    /// The project has no such source or database.
    NoFile,
    /// The range is outside the text or splits a character.
    Range,
}

/// One open project (`Core::open`) and its analysis. Invariants: the main file is one of the
/// project's sources and stays one; the sources and databases are the host's, except the files an
/// editor owns (`open_file` until `close_file`), whose text is the editor's; the analysis is of
/// the current texts once `pending` is false (`idle` finishes a stopped run).
pub struct Core {
    project: Project,
    main: usize,
    db: Db,
    run: Option<Run>,
    /// The standard sectioning commands, floats and theorem-like environments.
    tables: crate::structure::Tables,
    /// How checkpoints are placed, and where edits and requests happened lately.
    place: PlaceConfig,
    heat: Vec<Spot>,
    clock: u64,
    /// Every path of the project, sorted: the text files and the others (images, data), for paths
    /// that completion offers and links follow.
    paths: Vec<String>,
    /// Files whose text the editor owns now (opened): changes on the host leave them alone.
    owned: BTreeSet<String>,
    /// The bibliography databases (`.bib`) and `.bbl` files, parsed when their text changes. A
    /// `.bbl` is also a TeX file (`\input{main.bbl}`), kept the same.
    bibs: Vec<BibFile>,
    /// Counts changes of `bibs`: the key set is built again only when it moves.
    bib_gen: u64,
    /// The last key set, with what it was built from: (`bib_gen`, resource targets, `defines`).
    keyset: std::cell::RefCell<Option<KeySetFor>>,
}

type KeySetFor = (u64, Vec<Option<String>>, bool, std::rc::Rc<cite::KeySet>);

/// A `.bib` or `.bbl` file of the project, with what was read from it.
pub struct BibFile {
    pub name: String,
    pub text: String,
    pub parsed: bib::Parsed,
}

impl BibFile {
    fn new(name: &str, text: &str) -> BibFile {
        let parsed = if name.ends_with(".bbl") { bib::Parsed::from_bbl(text) } else { bib::Parsed::new(text) };
        BibFile { name: name.to_string(), text: text.to_string(), parsed }
    }
}

/// The checkpoint placement policy.
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(default)]
pub struct PlaceConfig {
    /// Work between checkpoints everywhere: bounds every replay.
    pub sparse: usize,
    /// Work between checkpoints where edits and requests are expected.
    pub dense: usize,
    /// Bytes around a recent edit or request that count as expected.
    pub radius: usize,
    /// How many recent places are remembered.
    pub spots: usize,
    /// At most this many checkpoints beyond the sparse ones; the least recently used go first.
    pub max_dense: usize,
    /// Probes (hover, completion) take dense checkpoints on their way.
    pub probe_densify: bool,
    /// Work an edit does before it answers; the rest is done by `idle`.
    pub budget: usize,
}

impl PlaceConfig {
    /// The editor's policy: a checkpoint at least every 20,000 work units (about 10 ms of replay in
    /// wasm), every 300 within 3 KB of the last 6 places worked on, at most 300 of those, and an
    /// edit answers after 60,000 units (about 30 ms) with the rest done in idle time.
    pub fn predictive() -> Self {
        PlaceConfig { sparse: 20000, dense: 300, radius: 3000, spots: 6, max_dense: 300, probe_densify: true, budget: 60000 }
    }
}

impl Default for PlaceConfig {
    fn default() -> Self {
        PlaceConfig { sparse: 400, dense: 400, radius: 0, spots: 0, max_dense: usize::MAX, probe_densify: false, budget: usize::MAX }
    }
}

/// A place where the writer worked lately.
#[derive(Clone, Copy, Debug)]
struct Spot {
    file: usize,
    offset: usize,
    time: u64,
}

/// Where a definition comes from.
#[derive(Clone, Debug, PartialEq)]
pub enum DefOrigin {
    /// A package's contract (`class:article` for a class).
    Package(String),
    /// The project's own text: file, 1-based line, byte span.
    Source { file: String, line: usize, start: usize, end: usize },
    /// An engine primitive.
    Engine,
}

/// What running a command defines.
#[derive(Clone, Debug, PartialEq)]
pub enum Effects {
    Nothing,
    Defines(Vec<String>),
    /// Nobody measured it: it may define anything.
    Unknown,
}

/// A command or environment as defined at some position.
#[derive(Clone, Debug)]
pub struct Described {
    pub name: String,
    pub env: bool,
    /// The signature's arguments, when it is known.
    pub args: Option<Vec<Arg>>,
    /// It may read more arguments than `args` says.
    pub more: bool,
    pub certainty: Certainty,
    pub origin: DefOrigin,
    pub effects: Effects,
    /// The environments outside which it does not exist.
    pub only_in: Vec<String>,
    /// An environment whose contract says its body starts with `\item`.
    pub needs_item: bool,
}

impl Described {
    /// Defined in the project's own text.
    pub fn is_own(&self) -> bool {
        matches!(self.origin, DefOrigin::Source { .. })
    }
}

/// What the analysis knows at a position.
#[derive(Clone, Debug)]
pub struct Lookup {
    /// The analysis read up to the position (false: the main file does not read it before its end).
    pub reached: bool,
    pub in_body: bool,
    /// The environments open there, outermost first.
    pub envs: Vec<String>,
    /// The definition asked about, if it is defined there.
    pub def: Option<Described>,
}

/// The names defined at a position that start with a prefix.
#[derive(Clone, Debug)]
pub struct Names {
    /// At most the limit asked: project definitions first, then shorter names.
    pub items: Vec<Described>,
    /// Whole environments to offer after a backslash, found by their own name or by `\beg`.
    pub snippets: Vec<Described>,
    /// How many names match in all.
    pub total: usize,
    /// The position itself (`def` is `None`).
    pub at: Lookup,
}

/// A key offered for a key list: a style the project defines (`name/.style` in a key list), with
/// its file and 1-based line.
#[derive(Clone, Debug)]
pub struct KeyItem {
    pub name: String,
    pub file: String,
    pub line: usize,
}

/// The keys a key list at a position takes.
#[derive(Clone, Debug)]
pub struct Keys {
    pub family: String,
    pub items: Vec<KeyItem>,
}

/// What a stretch of idle time did.
#[derive(Clone, Copy, Debug, Default)]
pub struct Idle {
    /// Work units spent.
    pub work: usize,
    /// Work is left: call again.
    pub pending: bool,
    /// An analysis that had stopped early is through: what it reports is new.
    pub finished: bool,
}

impl Core {
    /// Opens the project `host` holds, compiled from `main` (or the file `find_main` picks), with
    /// the package data `package`, and analyses it (within `place`'s budget; `idle` finishes).
    /// Reads every source (`is_source`) and database (`is_bib`) the host has as text.
    pub fn open(host: &dyn Host, package: PackageData, main: Option<&str>, place: PlaceConfig) -> Result<Core, OpenError> {
        let paths = host.paths();
        let mut files = vec![];
        let mut bibs = vec![];
        for p in paths.iter().filter(|p| is_source(p) || is_bib(p)) {
            let Ok(t) = host.read(p) else { continue };
            if is_bib(p) {
                bibs.push(BibFile::new(p, &t));
            }
            if is_source(p) {
                files.push((p.clone(), t));
            }
        }
        let main_name = match main {
            Some(m) => m.to_string(),
            None => find_main(files.iter().map(|(p, t)| (p.as_str(), t.as_str()))).ok_or(OpenError::NoMain)?,
        };
        let Some(main) = files.iter().position(|f| f.0 == main_name) else {
            return Err(match host.read(&main_name) {
                Err(why) => OpenError::MainNotReadable(main_name, why),
                Ok(_) => OpenError::MainNotSource(main_name),
            });
        };
        let mut c = Core {
            paths,
            project: Project { files },
            main,
            db: Db { contracts: package.contracts.into_iter().map(|c| (c.name.clone(), c)).collect() },
            tables: crate::structure::Tables::standard(),
            run: None,
            place,
            heat: vec![],
            clock: 0,
            owned: BTreeSet::new(),
            bibs,
            bib_gen: 0,
            keyset: Default::default(),
        };
        c.full();
        Ok(c)
    }

    /// The host's copy of the `changed` paths is new (added, changed or deleted): reads them
    /// again. Files the editor owns (`open_file`) keep the editor's text; the main file stays
    /// while it is gone from the host.
    pub fn files_changed(&mut self, host: &dyn Host, changed: &[String]) {
        let mut reshaped = false;
        for path in changed {
            let read = host.read(path);
            let exists = read != Err(ReadError::Missing);
            match self.paths.binary_search(path) {
                Err(i) if exists => self.paths.insert(i, path.clone()),
                Ok(i) if !exists && !self.owned.contains(path) && self.file_index(path).is_none_or(|f| f != self.main) => {
                    self.paths.remove(i);
                }
                _ => {}
            }
            if self.owned.contains(path) {
                continue;
            }
            let text = read.ok();
            if is_bib(path) {
                match &text {
                    Some(t) if self.bibs.iter().find(|b| &b.name == path).is_none_or(|b| &b.text != t) => self.set_bib(path, t),
                    Some(_) => {}
                    None => self.remove_bib(path),
                }
            }
            if is_source(path) {
                match (self.file_index(path), text) {
                    (Some(f), Some(t)) => {
                        if self.project.files[f].1 != t {
                            let len = self.project.files[f].1.len();
                            self.edit_tex(f, 0, len, &t);
                        }
                    }
                    (None, Some(t)) => {
                        self.project.files.push((path.clone(), t));
                        reshaped = true;
                    }
                    (Some(f), None) if f != self.main => {
                        self.project.files.remove(f);
                        if f < self.main {
                            self.main -= 1;
                        }
                        reshaped = true;
                    }
                    _ => {}
                }
            }
        }
        if reshaped {
            // File numbers moved: places remembered by number went with them.
            self.heat.clear();
            self.full();
        }
    }

    /// The editor opened `file` with `text`: from now on its text is the editor's (`edit`), until
    /// `close_file`. A source or database the project did not have joins it.
    pub fn open_file(&mut self, file: &str, text: &str) {
        self.owned.insert(file.to_string());
        if is_bib(file) && self.bibs.iter().find(|b| b.name == file).is_none_or(|b| b.text != text) {
            self.set_bib(file, text);
        }
        if !is_source(file) {
            return;
        }
        match self.file_index(file) {
            Some(f) => {
                if self.project.files[f].1 != text {
                    let len = self.project.files[f].1.len();
                    self.edit_tex(f, 0, len, text);
                }
            }
            None => {
                self.project.files.push((file.to_string(), text.to_string()));
                if let Err(i) = self.paths.binary_search_by(|p| p.as_str().cmp(file)) {
                    self.paths.insert(i, file.to_string());
                }
                self.heat.clear();
                self.full();
            }
        }
    }

    /// The editor closed `file`: its text is the host's again.
    pub fn close_file(&mut self, host: &dyn Host, file: &str) {
        if self.owned.remove(file) {
            self.files_changed(host, &[file.to_string()]);
        }
    }

    fn full(&mut self) {
        let run = analyze::run_full_at(&self.project, &self.db, self.main, &self.placement());
        self.run = Some(run);
    }

    fn run(&self) -> &Run {
        self.run.as_ref().expect("a core always holds a run")
    }

    /// The analysis stopped before the end of the text to answer sooner (`idle` goes on).
    pub fn pending(&self) -> bool {
        self.run.as_ref().is_some_and(|r| r.pending())
    }

    /// Where checkpoints go now: dense around the places worked on lately.
    fn placement(&self) -> Placement {
        let hot = self.heat.iter().map(|s| (s.file, s.offset.saturating_sub(self.place.radius), s.offset + self.place.radius)).collect();
        Placement { sparse: self.place.sparse, dense: self.place.dense, hot }
    }

    /// Remembers that the writer worked at `offset` of `file`.
    fn touch(&mut self, file: usize, offset: usize) {
        self.clock += 1;
        if self.place.spots == 0 {
            return;
        }
        let r = self.place.radius / 2;
        if let Some(s) = self.heat.iter_mut().find(|s| s.file == file && s.offset.abs_diff(offset) <= r) {
            s.offset = offset;
            s.time = self.clock;
        } else {
            self.heat.push(Spot { file, offset, time: self.clock });
        }
        self.heat.sort_by_key(|s| std::cmp::Reverse(s.time));
        self.heat.truncate(self.place.spots);
    }

    /// Adds checkpoints a probe took, and drops the least recently used ones beyond the budget.
    fn absorb(&mut self, from: Option<usize>, taken: Vec<analyze::Checkpoint>) {
        let run = self.run.as_mut().unwrap();
        if !taken.is_empty() {
            let at = from.map(|i| i + 1).unwrap_or(0);
            run.checkpoints.splice(at..at, taken);
        }
        self.evict();
    }

    fn evict(&mut self) {
        let run = self.run.as_mut().unwrap();
        let extra: Vec<(u64, usize)> = run.checkpoints.iter().enumerate().filter(|(_, c)| !c.anchor).map(|(i, c)| (c.used.get(), i)).collect();
        if extra.len() > self.place.max_dense {
            let mut by_age = extra;
            by_age.sort();
            let drop: HashSet<usize> = by_age[..by_age.len() - self.place.max_dense].iter().map(|x| x.1).collect();
            let mut i = 0;
            run.checkpoints.retain(|_| {
                i += 1;
                !drop.contains(&(i - 1))
            });
        }
        run.checkpoint_count = run.checkpoints.len();
    }

    /// A probe at a position, taking dense checkpoints on the way when the policy says so.
    fn probe_here(&self, f: usize, offset: usize) -> analyze::Probe<'_> {
        let place = self.placement();
        analyze::probe_at(self.run(), &self.project, &self.db, self.main, f, offset, self.place.probe_densify.then_some(&place), self.clock)
    }

    /// Takes dense checkpoints around the places worked on lately that have none yet, within about
    /// `budget` steps of work. Returns the work done.
    fn warm(&mut self, budget: usize) -> usize {
        let place = self.placement();
        let mut done = 0;
        for (f, a, b) in place.hot.clone() {
            if done >= budget {
                break;
            }
            let end = b.min(self.project.files[f].1.len());
            let run = self.run();
            // Dense already: some checkpoint (not an anchor) lies in the range.
            let have = run.checkpoints.iter().filter(|c| !c.anchor && c.at().0 == f && a <= c.at().1 && c.at().1 < end).count();
            if have > 0 {
                continue;
            }
            let p = analyze::probe_at(run, &self.project, &self.db, self.main, f, end, Some(&place), self.clock);
            done += p.steps;
            let (from, taken) = (p.from, p.taken);
            self.absorb(from, taken);
        }
        done
    }

    /// Time with nothing to answer, about `budget` work units: finishes the analysis first, then
    /// takes checkpoints where the next edits are expected.
    pub fn idle(&mut self, budget: usize) -> Idle {
        let mut work = 0;
        let was = self.pending();
        if was {
            let run = self.run.take().unwrap();
            let before = run.steps;
            let run = analyze::continue_run(run, &self.project, &self.db, self.main, &self.placement(), self.clock, budget);
            work = run.steps - before;
            self.run = Some(run);
            self.evict();
        }
        if !self.pending() && work < budget {
            work += self.warm(budget - work);
        }
        Idle { work, pending: self.pending(), finished: was && !self.pending() }
    }

    fn describe(&self, name: &str, env: bool, d: &Def) -> Described {
        let origin = match &d.origin {
            Origin::Package(p) => DefOrigin::Package(p.clone()),
            Origin::Source { file, span } => DefOrigin::Source { file: self.project.files[*file].0.clone(), line: line_of(&self.project.files[*file].1, span.start) + 1, start: span.start, end: span.end },
            Origin::Primitive => DefOrigin::Engine,
        };
        let effects = match &d.purity {
            Purity::Pure => Effects::Nothing,
            Purity::Effects(e) => Effects::Defines(e.iter().map(|x| x.to_string()).collect()),
            Purity::Unknown if matches!(d.origin, Origin::Source { .. }) && !d.effectful => Effects::Nothing,
            Purity::Unknown => Effects::Unknown,
        };
        Described {
            name: name.to_string(),
            env,
            args: d.sig.as_ref().map(|s| s.args.clone()),
            more: d.more,
            certainty: d.certainty,
            origin,
            effects,
            only_in: d.only_in.clone(),
            needs_item: env && self.db.contracts.values().any(|c| c.envs.get(name).is_some_and(|e| e.needs_item)),
        }
    }

    /// The project's source file names, in order.
    pub fn file_names(&self) -> Vec<&str> {
        self.project.files.iter().map(|f| f.0.as_str()).collect()
    }

    /// The main file's name: what the engine compiles, from its folder.
    pub fn main_name(&self) -> &str {
        &self.project.files[self.main].0
    }

    /// Every path of the project, sorted.
    pub fn paths(&self) -> &[String] {
        &self.paths
    }

    /// Replaces `old_len` bytes at `start` of the TeX file `f` with `text` and follows it in the
    /// analysis; false (and nothing changed) when that is not a range of character boundaries.
    fn edit_tex(&mut self, f: usize, start: usize, old_len: usize, text: &str) -> bool {
        let src = &mut self.project.files[f].1;
        if start + old_len > src.len() || !src.is_char_boundary(start) || !src.is_char_boundary(start + old_len) {
            return false;
        }
        src.replace_range(start..start + old_len, text);
        let edit = Edit { file: f, start, old_len, new_len: text.len() };
        for s in self.heat.iter_mut().filter(|s| s.file == f && s.offset >= start + old_len) {
            s.offset = s.offset + edit.new_len - old_len;
        }
        self.touch(f, start);
        let prev = self.run.take().unwrap();
        let run = analyze::run_edit_at(prev, &self.project, &self.db, self.main, edit, &self.placement(), self.clock, self.place.budget);
        self.run = Some(run);
        self.evict();
        true
    }

    /// Replaces `old_len` bytes at byte `start` of `file` (a source or a database) with `text`.
    /// A source's analysis follows (within the placement budget; `idle` finishes it); a
    /// database is parsed again where the edit touches it; a `.bbl` is both.
    pub fn edit(&mut self, file: &str, start: usize, old_len: usize, text: &str) -> Result<(), EditError> {
        if let Some(b) = self.bibs.iter().position(|b| b.name == file) {
            let f = &mut self.bibs[b];
            if start + old_len > f.text.len() || !f.text.is_char_boundary(start) || !f.text.is_char_boundary(start + old_len) {
                return Err(EditError::Range);
            }
            f.text.replace_range(start..start + old_len, text);
            if f.name.ends_with(".bbl") {
                f.parsed = bib::Parsed::from_bbl(&f.text);
            } else {
                f.parsed.edit(&f.text, start, old_len, text.len());
            }
            self.bib_gen += 1;
            if self.file_index(file).is_none() {
                return Ok(());
            }
        }
        let f = self.file_index(file).ok_or(EditError::NoFile)?;
        if self.edit_tex(f, start, old_len, text) { Ok(()) } else { Err(EditError::Range) }
    }

    /// The current text of a file (a source or a database), without copying it.
    pub fn file_text(&self, name: &str) -> Option<&str> {
        self.project.files.iter().find(|f| f.0 == name).map(|f| f.1.as_str()).or_else(|| self.bibs.iter().find(|b| b.name == name).map(|b| b.text.as_str()))
    }

    /// The `.bib` and `.bbl` files the project holds.
    pub fn bibs(&self) -> &[BibFile] {
        &self.bibs
    }

    /// Adds or replaces the database `name` (`is_bib`) with `text`, parsed whole.
    fn set_bib(&mut self, name: &str, text: &str) {
        let b = BibFile::new(name, text);
        match self.bibs.iter_mut().find(|x| x.name == name) {
            Some(x) => *x = b,
            None => self.bibs.push(b),
        }
        self.bib_gen += 1;
        if let Err(i) = self.paths.binary_search_by(|p| p.as_str().cmp(name)) {
            self.paths.insert(i, name.to_string());
        }
    }

    /// Forgets the database `name` (deleted).
    fn remove_bib(&mut self, name: &str) {
        if let Some(i) = self.bibs.iter().position(|b| b.name == name) {
            self.bibs.remove(i);
            self.bib_gen += 1;
        }
    }

    /// The databases for `cite`, in the project's order (indices into `bibs`).
    pub fn dbs(&self) -> Vec<cite::Db<'_>> {
        self.bibs.iter().map(|b| cite::Db { name: &b.name, text: &b.text, parsed: &b.parsed }).collect()
    }

    /// The databases the document names, from its analysis (finished first).
    pub fn resources(&mut self) -> Vec<cite::Resource> {
        self.settle();
        let a = &self.run().analysis;
        let loaded = |p: &str| a.loaded.iter().any(|l| l == p);
        cite::resources(&self.project.files, &a.regions, self.main_name(), &self.paths, &loaded)
    }

    /// The key set for the resources `res` and a source that defines keys itself when `defines`,
    /// built again only when the databases or these changed. A `.bbl` named after the main file
    /// stands in for databases that are missing, for completion only: the set stays open.
    pub fn keyset(&self, res: &[cite::Resource], defines: bool) -> std::rc::Rc<cite::KeySet> {
        let targets: Vec<Option<String>> = res.iter().map(|r| r.target.clone()).collect();
        if let Some((g, t, d, ks)) = self.keyset.borrow().as_ref() {
            if *g == self.bib_gen && *t == targets && *d == defines {
                return ks.clone();
            }
        }
        let dbs = self.dbs();
        let mut ks = cite::keyset(res, defines, &dbs);
        let stem = self.main_name().strip_suffix(".tex").unwrap_or(self.main_name());
        if !ks.closed && ks.read.is_empty() {
            if let Some(i) = self.bibs.iter().position(|b| b.name.strip_suffix(".bbl") == Some(stem)) {
                ks.read.push(i);
                for (k, it) in self.bibs[i].parsed.items.iter().enumerate() {
                    ks.keys.entry(it.key.clone()).or_insert((i, k));
                }
            }
        }
        let ks = std::rc::Rc::new(ks);
        *self.keyset.borrow_mut() = Some((self.bib_gen, targets, defines, ks.clone()));
        ks
    }

    /// The last key set built, while the databases have not changed since: for completion while
    /// the analysis of an edit is not finished.
    pub fn keyset_now(&self) -> Option<std::rc::Rc<cite::KeySet>> {
        self.keyset.borrow().as_ref().filter(|k| k.0 == self.bib_gen).map(|k| k.3.clone())
    }

    /// The analysis of the whole text (an analysis that stopped early is finished first), with the
    /// project's files it refers to by index.
    pub fn analysis(&mut self) -> (&analyze::Analysis, &[(String, String)]) {
        self.settle();
        (&self.run().analysis, &self.project.files)
    }

    /// The analysis as it stands, finished or not (see `Run::marks_now`).
    pub fn analysis_now(&self) -> (&analyze::Run, &[(String, String)]) {
        (self.run(), &self.project.files)
    }

    /// What `\\name` means at `offset` of file `f`: its definition there, if any. Finishes the
    /// analysis only when the run stopped before `offset` (what is defined there is final).
    pub fn def_at(&mut self, f: usize, offset: usize, name: &str) -> Option<Def> {
        self.settle_unless_at(f, offset);
        let p = self.probe_here(f, offset);
        let d = p.lookup(name, false).cloned();
        let (from, taken) = (p.from, p.taken);
        self.absorb(from, taken);
        d
    }

    /// What `name` (an environment when `env`) means at byte `offset` of `file`: hover, go to
    /// definition. `None` when the project has no such source.
    pub fn lookup(&mut self, file: &str, offset: usize, name: &str, env: bool) -> Option<Lookup> {
        let f = self.settle_for(file, offset)?;
        self.touch(f, offset);
        let mut p = self.probe_here(f, offset);
        let def = p.lookup(name, env).map(|d| self.describe(name, env, d));
        let out = Lookup { reached: p.reached(), in_body: p.in_body(), envs: p.envs(), def };
        let (from, taken) = (p.from, std::mem::take(&mut p.taken));
        drop(p);
        self.absorb(from, taken);
        Some(out)
    }

    /// The commands (environments when `env`) defined at byte `offset` of `file` that start with
    /// `prefix`, public ones only unless `prefix` has an `@`: at most `limit`; after a backslash
    /// also whole environments (`Names::snippets`): those the project defines, and those defined
    /// there that `offer` accepts.
    /// `None` when the project has no such source.
    pub fn names(&mut self, file: &str, offset: usize, prefix: &str, env: bool, limit: usize, offer: &dyn Fn(&str) -> bool) -> Option<Names> {
        let f = self.settle_for(file, offset)?;
        self.touch(f, offset);
        let mut p = self.probe_here(f, offset);
        let taken = (p.from, std::mem::take(&mut p.taken));
        let mut names = p.names(prefix, env);
        names.retain(|(n, _)| crate::engine::is_public(n) || prefix.contains('@'));
        // Project definitions first, then shorter names.
        names.sort_by_key(|(n, d)| (!matches!(d.origin, Origin::Source { .. }), n.len(), (*n).clone()));
        let total = names.len();
        let items: Vec<Described> = names.into_iter().take(limit).map(|(n, d)| self.describe(n, env, d)).collect();
        // After a backslash: whole environments too, found by their own name (`\\enum`) or by
        // `\\beg`.
        let mut snippets = vec![];
        if !env && !prefix.is_empty() {
            let by_begin = "begin".starts_with(prefix);
            let mut envs = p.names(if by_begin { "" } else { prefix }, true);
            envs.retain(|(n, d)| crate::engine::is_public(n) && (matches!(d.origin, Origin::Source { .. }) || offer(n)));
            envs.sort_by_key(|(n, _)| (!n.starts_with(prefix), n.len(), (*n).clone()));
            snippets = envs.into_iter().take((limit / 3).min(200)).map(|(n, d)| self.describe(n, true, d)).collect();
        }
        let at = Lookup { reached: p.reached(), in_body: p.in_body(), envs: p.envs(), def: None };
        drop(p);
        self.absorb(taken.0, taken.1);
        Some(Names { items, snippets, total, at })
    }

    /// The keys starting with `prefix` for the key list around byte `offset` of `file`: the styles
    /// the project defines. `None` outside a key list of known family.
    pub fn keys(&mut self, file: &str, offset: usize, prefix: &str) -> Option<Keys> {
        let f = self.settle_for(file, offset)?;
        let run = self.run();
        // The key list region around the position says which family is read there.
        let family = run.analysis.regions.iter().filter(|r| r.file == f && r.span.start <= offset && offset <= r.span.end).find_map(|r| match &r.lang {
            Ty::Keys(p) => Some(p.clone()),
            _ => None,
        })?;
        let mut items = vec![];
        // Styles the project defines itself: `name/.style` written in a key list.
        let mut own: HashMap<String, (usize, usize)> = HashMap::new();
        for r in run.analysis.regions.iter().filter(|r| matches!(&r.lang, Ty::Keys(p) if *p == family)) {
            let text = &self.project.files[r.file].1[r.span.clone()];
            for (_, k) in keys::items(text) {
                if let Some(n) = k.strip_suffix("/.style").filter(|n| n.starts_with(prefix)) {
                    own.entry(n.to_string()).or_insert((r.file, r.span.start));
                }
            }
        }
        for (n, (rf, ro)) in own {
            items.push(KeyItem { name: n, file: self.project.files[rf].0.clone(), line: line_of(&self.project.files[rf].1, ro) + 1 });
        }
        Some(Keys { family, items })
    }

    /// Every public command (environment when `env`) defined at byte `offset` of `file`; `None`
    /// when the project has no such source.
    pub fn names_at(&mut self, file: &str, offset: usize, env: bool) -> Option<Vec<String>> {
        let f = self.settle_for(file, offset)?;
        let p = self.probe_here(f, offset);
        let names = p.names("", env).into_iter().map(|(n, _)| n.clone()).filter(|n| crate::engine::is_public(n)).collect();
        let (from, taken) = (p.from, p.taken);
        self.absorb(from, taken);
        Some(names)
    }

    /// Which of `names` are commands defined at byte `offset` of `file`, in the order given.
    pub fn defined(&mut self, file: &str, offset: usize, names: &[&str]) -> Vec<String> {
        let Some(f) = self.settle_for(file, offset) else { return vec![] };
        let p = analyze::probe(self.run(), &self.project, &self.db, self.main, f, offset);
        names.iter().filter(|n| p.names(n, false).iter().any(|(m, _)| m == *n)).map(|n| n.to_string()).collect()
    }

    /// The standard sectioning commands, floats and theorem-like environments.
    pub fn tables(&self) -> &crate::structure::Tables {
        &self.tables
    }

    /// The environments whose body is not TeX, as the loaded contracts say.
    pub fn verbatim_envs(&self) -> Vec<&str> {
        self.db.contracts.values().flat_map(|c| c.envs.iter().filter(|e| e.1.verbatim).map(|e| e.0.as_str())).collect()
    }

    /// The index of a source by name.
    pub fn file_index(&self, name: &str) -> Option<usize> {
        self.project.files.iter().position(|f| f.0 == name)
    }

    /// Some package's contract defines `name`.
    pub fn outside_name(&self, name: &str) -> bool {
        self.db.contracts.values().any(|c| c.cmds.contains_key(name))
    }

    /// Finishes an analysis that stopped early, so that answers about any position hold.
    fn settle(&mut self) {
        if self.pending() {
            let run = self.run.take().unwrap();
            let run = analyze::continue_run(run, &self.project, &self.db, self.main, &self.placement(), self.clock, usize::MAX);
            self.run = Some(run);
            self.evict();
        }
    }

    /// Finishes the analysis unless what it holds at `offset` of source `f` is final.
    fn settle_unless_at(&mut self, f: usize, offset: usize) {
        if !self.run().holds_at(f, offset) {
            self.settle();
        }
    }

    /// The index of `file`, with the analysis made to hold at `offset` of it; `None` (and the
    /// analysis finished) when the project has no such source.
    fn settle_for(&mut self, file: &str, offset: usize) -> Option<usize> {
        match self.file_index(file) {
            Some(f) => {
                self.settle_unless_at(f, offset);
                Some(f)
            }
            None => {
                self.settle();
                None
            }
        }
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::MemHost;

    fn kernel() -> Contract {
        crate::contract::with_conditionals(crate::contract::parse_toml(include_str!("../contracts/latex.toml")).unwrap())
    }

    /// A core on `files` (path, text), compiled from `main.tex`, with the kernel's contract;
    /// `others` are the project's other paths.
    fn open(files: &[(&str, &str)], others: &[&str]) -> (MemHost, Core) {
        let host = MemHost::new(files.iter().map(|(p, t)| (rel(p), t.to_string())).collect(), others.iter().map(|p| rel(p)).collect());
        let core = Core::open(&host, PackageData::new(vec![kernel()]), Some("main.tex"), PlaceConfig::predictive()).unwrap();
        (host, core)
    }

    fn rel(p: &str) -> crate::host::RelPath {
        p.to_string().try_into().unwrap()
    }

    /// The uses in `file` of commands not defined where they are.
    fn undefined(c: &mut Core, file: &str) -> usize {
        let f = c.file_index(file).unwrap();
        c.analysis().0.uses.iter().filter(|u| u.file == f && u.status == crate::analyze::Status::Undefined).count()
    }

    /// A project is analysed from the package contracts: the commands its body uses are defined.
    #[test]
    fn the_package_contracts_define_the_kernel() {
        let main = "\\documentclass{article}\n\\begin{document}\n\\label{y}\\ref{y}\n\\end{document}\n";
        let (_, mut c) = open(&[("main.tex", main)], &[]);
        assert_eq!(undefined(&mut c, "main.tex"), 0);
    }

    #[test]
    fn opens_the_file_that_starts_a_document_and_says_why_it_cannot() {
        let host = MemHost::new(vec![(rel("a.tex"), "x".into()), (rel("doc.tex"), "\\documentclass{article}".into()), (rel("Main.TEX"), "x".into())], vec![rel("fig.pdf")]);
        let c = Core::open(&host, PackageData::new(vec![kernel()]), None, PlaceConfig::predictive()).unwrap();
        assert_eq!(c.main_name(), "doc.tex");
        assert_eq!(c.paths(), ["Main.TEX", "a.tex", "doc.tex", "fig.pdf"]);
        let e = |m| Core::open(&host, PackageData::new(vec![]), Some(m), PlaceConfig::predictive()).err();
        assert_eq!(e("fig.pdf"), Some(OpenError::MainNotReadable("fig.pdf".into(), ReadError::NotText)));
        assert_eq!(e("no.tex"), Some(OpenError::MainNotReadable("no.tex".into(), ReadError::Missing)));
        assert_eq!(e("Main.TEX"), Some(OpenError::MainNotSource("Main.TEX".into())));
        let empty = MemHost::new(vec![(rel("a.tex"), "x".into())], vec![]);
        assert_eq!(Core::open(&empty, PackageData::new(vec![]), None, PlaceConfig::predictive()).err(), Some(OpenError::NoMain));
    }

    /// The host's changes reach the core, except for a file the editor owns; closing it brings
    /// back the host's text. A new source joins the project and a deleted one leaves it; the main
    /// file stays.
    #[test]
    fn host_changes_leave_files_the_editor_owns_alone() {
        let main = "\\documentclass{article}\n\\begin{document}\n\\input{sec}\n\\end{document}\n";
        let (mut host, mut c) = open(&[("main.tex", main), ("sec.tex", "\\relax a\n")], &[]);
        c.idle(usize::MAX);
        assert_eq!(undefined(&mut c, "sec.tex"), 0);
        c.open_file("sec.tex", "\\nope\n");
        c.idle(usize::MAX);
        assert_eq!(undefined(&mut c, "sec.tex"), 1);
        let changed = host.apply(serde_json::from_str(r#"[{"text": ["sec.tex", "\\relax b\n"]}, {"text": ["new.tex", "x"]}, {"other": "fig.png"}]"#).unwrap());
        c.files_changed(&host, &changed);
        assert_eq!(c.file_text("sec.tex"), Some("\\nope\n"));
        assert_eq!(c.file_text("new.tex"), Some("x"));
        assert!(c.paths().iter().any(|p| p == "fig.png"));
        c.close_file(&host, "sec.tex");
        c.idle(usize::MAX);
        assert_eq!(c.file_text("sec.tex"), Some("\\relax b\n"));
        assert_eq!(undefined(&mut c, "sec.tex"), 0);
        let changed = host.apply(serde_json::from_str(r#"[{"gone": "new.tex"}, {"gone": "main.tex"}]"#).unwrap());
        c.files_changed(&host, &changed);
        assert_eq!(c.file_index("new.tex"), None);
        assert!(!c.paths().iter().any(|p| p == "new.tex"));
        assert_eq!(c.main_name(), "main.tex");
        assert_eq!(c.edit("main.tex", 0, 1000, ""), Err(EditError::Range));
        assert_eq!(c.edit("nope.tex", 0, 0, ""), Err(EditError::NoFile));
    }
}

//! Citations: the databases a document reads, the keys that exist for it, and whether those are
//! known completely. A cited key is reported missing only then.
//!
//! Cited keys and `\bibitem`s are the analysis' marks in the `Cite` namespace (an argument typed
//! `cite` or `cite-def`, whatever command takes it: `\cite`, natbib's and biblatex's commands, the
//! paper's own wrappers); databases are its regions typed `bib`. Nothing here knows a command by
//! name.
//!
//! Which backend runs (BibTeX or biber) is not known from the source, so a key exists when either
//! would find it: BibTeX matches keys in any letter case, biber resolves `ids` aliases. That reports
//! less, never falsely.

use crate::analyze::{Mark, MarkKind, Ns, Region};
use crate::bib::{self, Entry, Parsed};
use crate::names;
use crate::paths;
use crate::sig::Ty;
use std::collections::{HashMap, HashSet};
use std::ops::Range;

/// The hasher of the key maps: short keys looked up on every keystroke.
type FxBuild = std::hash::BuildHasherDefault<names::Fx>;

/// A source of keys the document names (`\bibliography{refs}`, `\addbibresource{refs.bib}`), or
/// a package loaded that keeps bibliographies of its own (`SEPARATE`, empty span).
#[derive(Clone, Debug, PartialEq)]
pub struct Resource {
    pub file: usize,
    pub span: Range<usize>,
    pub name: String,
    /// The project database it names; `None` for one the server cannot follow: computed, remote,
    /// a glob, not BibTeX data, a package's, or not in the project (TeX may find it elsewhere, as
    /// `IEEEabrv.bib` in TeX Live): the key set is then open.
    pub target: Option<String>,
}

/// Packages that read databases through commands of their own (`\putbib[extra]`, `btSect`), for
/// citations in parts of the document: while one is loaded, the key set is open.
const SEPARATE: &[&str] = &["bibtopic", "bibunits", "multibbl", "multibib", "splitbib"];

/// The names of a comma-separated list in `text[span]`, blanks around them and `%` comments
/// between them skipped: (name, span). A name that a comment interrupts keeps it (`a%x⏎b`), which
/// `names::valid` rejects.
pub fn split_list(text: &str, span: Range<usize>) -> Vec<(String, Range<usize>)> {
    let b = text.as_bytes();
    let mut out = vec![];
    let mut start = None::<usize>;
    let mut end = span.start;
    let mut i = span.start;
    while i < span.end {
        match b[i] {
            b'%' => {
                i = text[i..span.end].find('\n').map_or(span.end, |k| i + k);
                continue;
            }
            b',' => {
                if let Some(s) = start.take() {
                    out.push((text[s..end].to_string(), s..end));
                }
            }
            c if c.is_ascii_whitespace() => {}
            _ => {
                start.get_or_insert(i);
                end = i + 1;
            }
        }
        i += 1;
    }
    if let Some(s) = start {
        let end = (end..=text.len()).find(|&e| text.is_char_boundary(e)).unwrap_or(text.len());
        out.push((text[s..end].to_string(), s..end));
    }
    out
}

/// The databases the analysis' `bib` regions name, in document order, then a `SEPARATE` package
/// for which `loaded` holds. `files` are the project's TeX files, `main` the main file's name and
/// `paths` every project path (sorted): a name is looked up as BibTeX does, from the main file's
/// folder.
pub fn resources(files: &[(String, String)], regions: &[Region], main: &str, paths: &[String], loaded: &dyn Fn(&str) -> bool) -> Vec<Resource> {
    let main_dir = paths::folder_of(main).to_string();
    let mut out = vec![];
    for r in regions.iter().filter(|r| r.lang == Ty::Bib) {
        let text = &files[r.file].1;
        let options = options_before(text, r.span.start);
        let other = options.contains("remote") || options.contains("glob") || (options.contains("datatype") && !options.contains("datatype=bibtex"));
        for (name, span) in split_list(text, r.span.clone()) {
            let open = other || name.contains(['\\', '#', '*', '?', '[', '{']) || name.contains("://");
            let target = if open { None } else { paths::resolve(paths::Kind::Bib, std::slice::from_ref(&main_dir), &name, paths) };
            out.push(Resource { file: r.file, span, name, target });
        }
    }
    if let Some(p) = SEPARATE.iter().find(|p| loaded(p)) {
        out.push(Resource { file: 0, span: 0..0, name: p.to_string(), target: None });
    }
    out
}

/// The optional argument just before the brace that opens at `at - 1` (`\addbibresource[location=remote]{`).
fn options_before(text: &str, at: usize) -> String {
    let head = text[..at.saturating_sub(1)].trim_end();
    match head.strip_suffix(']').and_then(|h| h.rfind('[').map(|i| &h[i + 1..])) {
        Some(o) => o.replace(' ', ""),
        None => String::new(),
    }
}

/// A database of the session: its name, text and parse.
pub struct Db<'a> {
    pub name: &'a str,
    pub text: &'a str,
    pub parsed: &'a Parsed,
}

impl Db<'_> {
    /// The file name without its folder.
    fn base(&self) -> &str {
        self.name.rsplit('/').next().unwrap_or(self.name)
    }
}

/// The keys that exist for the document, where each is defined, and whether that is all of them.
#[derive(Default)]
pub struct KeySet {
    /// The databases read, as indices into the session's databases, in the document's order.
    pub read: Vec<usize>,
    /// Key to (database, item index); the first definition wins, as BibTeX's does.
    pub keys: HashMap<String, (usize, usize), FxBuild>,
    /// Every key and `ids` alias of the databases read, in lower case: what exists for one backend
    /// or the other.
    pub lower: HashSet<String, FxBuild>,
    /// Every key that exists is in `lower`: only then is a missing key reported.
    pub closed: bool,
}

/// The key set over `dbs` for a document that names the databases `res` and whose source may
/// define keys itself (`\bibitem`, an input not found) when `defines`: the databases the resources
/// name (every project `.bib` when it names none). Closed only when the document names at least
/// one database, every one it names is a project `.bib` that parsed without errors, the project
/// has no `.bbl` (which TeX reads in their place), and `defines` is false.
pub fn keyset(res: &[Resource], defines: bool, dbs: &[Db]) -> KeySet {
    let mut ks = KeySet::default();
    let mut closed = !res.is_empty() && !defines && !dbs.iter().any(|d| d.name.ends_with(".bbl"));
    for r in res {
        match r.target.as_deref().and_then(|t| dbs.iter().position(|d| d.name == t)) {
            Some(i) => {
                closed &= dbs[i].name.ends_with(".bib") && dbs[i].parsed.bib.errors.is_empty();
                if !ks.read.contains(&i) {
                    ks.read.push(i);
                }
            }
            None => closed = false,
        }
    }
    if res.is_empty() {
        // Nothing names a database (yet): offer every project database, report nothing missing.
        ks.read = (0..dbs.len()).filter(|&i| dbs[i].name.ends_with(".bib")).collect();
    }
    for &i in &ks.read {
        let p = dbs[i].parsed;
        for (k, it) in p.items.iter().enumerate() {
            ks.keys.entry(it.key.clone()).or_insert((i, k));
            ks.lower.insert(it.key.to_lowercase());
            if let Some(ids) = p.bib.entries[it.entry].get("ids") {
                ks.lower.extend(ids.split(',').map(|a| a.trim().to_lowercase()).filter(|a| !a.is_empty()));
            }
        }
    }
    ks.closed = closed;
    ks
}

/// The key `key` was probably meant to be: `keys::closest` among the known keys (the only one
/// nearest, within two edits), for keys of five characters or more.
pub fn near_miss(ks: &KeySet, key: &str) -> Option<String> {
    (key.chars().count() >= 5).then(|| crate::keys::closest(key, ks.keys.keys().map(String::as_str))).flatten().map(str::to_string)
}

/// A cited key that exists nowhere: where, the key, and the message.
pub struct Missing {
    pub file: usize,
    pub span: Range<usize>,
    pub key: String,
    pub message: String,
}

/// The cited keys that exist in no database, when that can be said: the key set is closed
/// (`keyset`), nothing cites every entry (`\nocite{*}`), the citation is run as written whenever the
/// document is, by a package's citation command (`Mark::sure`), its key is written out as one both
/// backends read (`names::valid`), and it is not at `typing` (file, byte offset of the last edit: a
/// key being typed). `marks` are the analysis' marks. Costs a hash lookup per citation: the key
/// meant (`near_miss`) is left to the quick fix.
/// Promise: LaTeX warns that each key returned is undefined, once BibTeX or biber has run.
pub fn missing(marks: &[Mark], ks: &KeySet, dbs: &[Db], typing: Option<(usize, usize)>) -> Vec<Missing> {
    if !ks.closed || marks.iter().any(|m| m.kind == MarkKind::Ref(Ns::Cite) && m.name == "*") {
        return vec![];
    }
    // Most keys are in a database as written: only the others are looked at further.
    let unknown: Vec<&Mark> = marks.iter().filter(|m| {
        let key = m.name.as_str();
        m.kind == MarkKind::Ref(Ns::Cite) && m.sure && !m.skipped && !ks.keys.contains_key(key) && names::valid(Ns::Cite, key) && !key.contains('$')
    }).collect();
    if unknown.is_empty() {
        return vec![];
    }
    let names: Vec<&str> = ks.read.iter().map(|&i| dbs[i].base()).collect();
    let place = match names.as_slice() {
        [a] => a.to_string(),
        [a, b] => format!("{a} or {b}"),
        _ => format!("any of {} databases", names.len()),
    };
    let mut out = vec![];
    for m in unknown {
        let key = m.name.as_str();
        if ks.lower.contains(&key.to_lowercase()) {
            continue;
        }
        if typing.is_some_and(|(f, o)| f == m.file && m.span.start <= o && o <= m.span.end) {
            continue;
        }
        out.push(Missing { file: m.file, span: m.span.clone(), key: key.to_string(), message: format!("{key} is not in {place}") });
    }
    out
}

/// The entry a key names in the databases read: (database index, entry).
pub fn entry<'a>(ks: &KeySet, dbs: &'a [Db], key: &str) -> Option<(usize, &'a Entry)> {
    let &(i, k) = ks.keys.get(key)?;
    let p = dbs[i].parsed;
    Some((i, &p.bib.entries[p.items[k].entry]))
}

/// The entry `key` names as Markdown, with where it is (`refs.bib:12`); its `crossref` and `xdata`
/// parents are looked up across the databases read.
pub fn hover(ks: &KeySet, dbs: &[Db], key: &str) -> Option<String> {
    let (i, e) = entry(ks, dbs, key)?;
    let look = |k: &str| entry(ks, dbs, k).map(|x| x.1);
    let md = bib::markdown(e, &look);
    let place = format!("`{}:{}`", dbs[i].name, crate::lex::line_of(dbs[i].text, e.key_span.start) + 1);
    Some(if md.is_empty() { place } else { format!("{md}\n\n{place}") })
}

/// Completion candidates for `typed` (best first, at most `limit`), leaving out `skip`, and how
/// many there are in all: entries whose key starts with it, then whose surname, year or title word
/// does, then that hold it.
pub fn candidates<'a>(ks: &KeySet, dbs: &'a [Db], typed: &str, skip: &[&str], limit: usize) -> (Vec<&'a bib::Item>, usize) {
    let t = bib::fold(typed);
    let mut found: Vec<(u8, usize, &bib::Item)> = vec![];
    for &i in &ks.read {
        for it in &dbs[i].parsed.items {
            if skip.contains(&it.key.as_str()) || ks.keys.get(&it.key).is_some_and(|&(j, _)| j != i) {
                continue;
            }
            let rank = if t.is_empty() || it.search.starts_with(&t) {
                0
            } else if it.search.match_indices(&t).any(|(k, _)| it.search.as_bytes()[k - 1] == b' ') {
                1
            } else if it.search.contains(&t) {
                2
            } else {
                continue;
            };
            found.push((rank, found.len(), it));
        }
    }
    let total = found.len();
    if found.len() > limit {
        found.select_nth_unstable_by_key(limit, |f| (f.0, f.1));
        found.truncate(limit);
    }
    found.sort_by_key(|f| (f.0, f.1));
    (found.into_iter().map(|f| f.2).collect(), total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_and_resources() {
        let t = "\\bibliography{a, b,% c,\n d}";
        let s = t.find('{').unwrap() + 1..t.len() - 1;
        let k: Vec<String> = split_list(t, s).into_iter().map(|x| x.0).collect();
        assert_eq!(k, ["a", "b", "d"]);
        let t = "\\addbibresource[location=remote]{http://x/r.bib}";
        assert_eq!(options_before(t, t.find('{').unwrap() + 1), "location=remote");
    }

    #[test]
    fn near_misses_and_aliases() {
        let p = Parsed::new("@article{Smith2019, title={x}}\n@article{vaswani2017attention, ids = {old1, Old2}, title={y}}\n");
        let dbs = [Db { name: "refs.bib", text: "", parsed: &p }];
        let res = [Resource { file: 0, span: 0..0, name: "refs".into(), target: Some("refs.bib".into()) }];
        let ks = keyset(&res, false, &dbs);
        assert!(ks.closed);
        assert_eq!(near_miss(&ks, "Smitt2019").as_deref(), Some("Smith2019"));
        assert_eq!(near_miss(&ks, "vaswani2017atention").as_deref(), Some("vaswani2017attention"));
        assert_eq!(near_miss(&ks, "jones2020"), None);
        let cite = |name: &str| Mark { kind: MarkKind::Ref(Ns::Cite), name: name.into(), file: 0, span: 0..1, sure: true, skipped: false };
        let marks = [cite("smith2019"), cite("old2"), cite("nope1")];
        let m: Vec<String> = missing(&marks, &ks, &dbs, None).into_iter().map(|m| m.message).collect();
        assert_eq!(m, ["nope1 is not in refs.bib"]);
        // `\nocite{*}`: nothing is reported.
        let mut all = marks.to_vec();
        all.push(cite("*"));
        assert!(missing(&all, &ks, &dbs, None).is_empty());
        // A source that may define keys (`\bibitem`, an input not found), a `.bbl`, a database
        // that did not parse, one outside the project: the set is open.
        assert!(!keyset(&res, true, &dbs).closed);
        let bbl = Parsed::from_bbl("");
        assert!(!keyset(&res, false, &[Db { name: "refs.bib", text: "", parsed: &p }, Db { name: "main.bbl", text: "", parsed: &bbl }]).closed);
        let bad = Parsed::new("@article{x, title={y}\n@article{z,");
        assert!(!keyset(&res, false, &[Db { name: "refs.bib", text: "", parsed: &bad }]).closed);
        let elsewhere = [Resource { target: None, ..res[0].clone() }];
        assert!(!keyset(&elsewhere, false, &dbs).closed);
        assert!(!keyset(&[], false, &dbs).closed);
    }
}

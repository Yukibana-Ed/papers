//! Key trees read from the engine. pgfkeys stores every key as control sequences named
//! `pgfk@<path>/.@cmd` (code), `pgfk@<path>/.@def` (default value) and `pgfk@<path>` (stored value),
//! so the keys a document can use are exactly enumerable from a hash dump. keyval's keys are too
//! (`KV@<family>@<key>`); they are kept under `<family>/<key>`, without a leading slash.

use crate::analyze::Analysis;
use crate::engine::Dump;
use crate::sig::Ty;
use std::collections::{BTreeMap, HashSet};

#[derive(Default, Debug, Clone)]
pub struct Key {
    /// Has code: can be used as `key` or `key=value`.
    pub code: bool,
    /// The default is "value required": `key` alone is an error.
    pub value_required: bool,
    pub has_default: bool,
    /// Stores a value (`/.initial`).
    pub stored: bool,
}

/// Every pgfkeys key in the dump, by full path (`/tikz/line width`).
pub fn tree(d: &Dump) -> BTreeMap<String, Key> {
    let mut t: BTreeMap<String, Key> = BTreeMap::new();
    for (n, e) in d {
        // keyval (graphicx, hyperref, caption): `KV@<family>@<key>` is the key's code, and
        // `KV@<family>@<key>@default` exists when the key may be written without a value.
        if let Some(rest) = n.strip_prefix("KV@") {
            let mut p = rest.split('@');
            if let (Some(fam), Some(key)) = (p.next(), p.next()) {
                let k = t.entry(format!("{fam}/{key}")).or_default();
                match p.next() {
                    None => k.code = true,
                    Some("default") => k.has_default = true,
                    Some(_) => {}
                }
            }
            continue;
        }
        let Some(path) = n.strip_prefix("pgfk@") else { continue };
        if let Some(p) = path.strip_suffix("/.@cmd") {
            t.entry(p.to_string()).or_default().code = true;
        } else if let Some(p) = path.strip_suffix("/.@def") {
            let k = t.entry(p.to_string()).or_default();
            if e.m.contains("pgfkeysvaluerequired") {
                k.value_required = true;
            } else {
                k.has_default = true;
            }
        } else if !path.contains("/.@") {
            t.entry(path.to_string()).or_default().stored = true;
        }
    }
    for (path, k) in t.iter_mut() {
        if !path.starts_with('/') && !k.has_default {
            k.value_required = true;
        }
    }
    t
}

/// The keys directly usable in a list read in `family` (`/tikz`), as completion would offer them:
/// name relative to the family, without handlers.
pub fn completions<'a>(t: &'a BTreeMap<String, Key>, family: &str, typed: &str) -> Vec<(&'a str, &'a Key)> {
    let prefix = format!("{family}/{typed}");
    t.range(prefix.clone()..).take_while(|(k, _)| k.starts_with(&prefix)).map(|(k, v)| (&k[family.len() + 1..], v)).collect()
}

/// The keys of a key=value list `text`: each key's byte range in `text` and its name, with the
/// spaces inside it made single. Commas and `=` inside braces belong to the value; a comment (`%`
/// up to the line's end) is read as spaces.
pub fn items(text: &str) -> Vec<(std::ops::Range<usize>, String)> {
    let mut blanked = String::with_capacity(text.len());
    let (mut comment, mut prev) = (false, ' ');
    for c in text.chars() {
        comment = (comment || (c == '%' && prev != '\\')) && c != '\n';
        if comment {
            blanked.extend(std::iter::repeat_n(' ', c.len_utf8()));
        } else {
            blanked.push(c);
        }
        prev = c;
    }
    let mut out = vec![];
    let (mut depth, mut start, mut eq) = (0i32, 0, None);
    for (i, c) in blanked.char_indices().chain(std::iter::once((blanked.len(), ','))) {
        match c {
            '{' => depth += 1,
            '}' => depth -= 1,
            '=' if depth == 0 && eq.is_none() => eq = Some(i),
            ',' if depth == 0 => {
                let raw = &blanked[start..eq.unwrap_or(i)];
                let lead = raw.len() - raw.trim_start().len();
                let name = raw.split_whitespace().collect::<Vec<_>>().join(" ");
                if !name.is_empty() {
                    out.push((start + lead..start + lead + raw.trim().len(), name));
                }
                (start, eq) = (i + 1, None);
            }
            _ => {}
        }
    }
    out
}

/// The candidate nearest to `name` by optimal string alignment distance (insertions, deletions,
/// substitutions and swaps of neighbours), when that is at most 2 and less than half of `name`'s
/// length.
///
/// Returns `None` on a tie for the nearest: a fix is offered only when one candidate is best.
/// Requires: `candidates` holds no duplicates.
pub fn closest<'a>(name: &str, candidates: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    let a: Vec<char> = name.chars().collect();
    let limit = 2.min(a.len().saturating_sub(1) / 2);
    // (distance, the candidate when it is the only one that near)
    let mut best: (usize, Option<&str>) = (limit + 1, None);
    for c in candidates {
        let b: Vec<char> = c.chars().collect();
        if b.len().abs_diff(a.len()) > limit {
            continue;
        }
        let mut d = vec![vec![0usize; b.len() + 1]; a.len() + 1];
        for (i, row) in d.iter_mut().enumerate() {
            row[0] = i;
        }
        for j in 0..=b.len() {
            d[0][j] = j;
        }
        for i in 1..=a.len() {
            for j in 1..=b.len() {
                let cost = usize::from(a[i - 1] != b[j - 1]);
                d[i][j] = (d[i - 1][j] + 1).min(d[i][j - 1] + 1).min(d[i - 1][j - 1] + cost);
                if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                    d[i][j] = d[i][j].min(d[i - 2][j - 2] + 1);
                }
            }
        }
        let dist = d[a.len()][b.len()];
        if dist < best.0 {
            best = (dist, Some(c));
        } else if dist == best.0 {
            best.1 = None;
        }
    }
    best.1
}

/// A key that the family reading it does not define (see `unknown`).
#[derive(Clone, Debug, PartialEq)]
pub struct UnknownKey {
    pub file: usize,
    pub span: std::ops::Range<usize>,
    pub name: String,
    pub family: String,
    /// The family's nearest key (`closest`): what a quick fix writes instead.
    pub nearest: Option<String>,
}

/// The keys of `analysis` (of the project `files`) that the family reading them does not define,
/// in the key lists run as written (`Region::sure`, closed by their `]` or `}`), where the family's
/// code stops with an error on such a key (`closed`), with the nearest key it defines.
///
/// Requires: `tree` is `tree(snapshot)`, and `snapshot` the engine's names at `\\begin{document}`
/// of a compile of the project (empty when it never compiled).
/// Promise: none while the snapshot may be stale for keys, that is unless every package and class
/// the analysis loaded is one the snapshot's compile loaded (a package added since may define
/// keys); none in a family the snapshot defines no key of. Keys holding `/ \\ # { } @` (pgf paths
/// and handlers, macros) are never reported; none in a family a project file names as the family
/// of a keyval definer (`defined_families`), since it may have keys the snapshot does not.
pub fn unknown(analysis: &Analysis, files: &[(String, String)], snapshot: &Dump, tree: &BTreeMap<String, Key>, closed: &HashSet<String>) -> Vec<UnknownKey> {
    let mut out = vec![];
    // The kernel is always there; a TikZ library defines no keyval keys.
    let compiled = |p: &String| match p.split_once(':') {
        _ if p == "latex" => true,
        Some(("class", c)) => snapshot.contains_key(&format!("ver@{c}.cls")),
        Some(_) => true,
        None => snapshot.contains_key(&format!("ver@{p}.sty")),
    };
    if !analysis.loaded.iter().all(compiled) {
        return out;
    }
    // Read only once a key would be reported: the project's text is scanned for it.
    let mut defined = None;
    for r in analysis.regions.iter().filter(|r| r.sure) {
        let Ty::Keys(family) = &r.lang else { continue };
        let text = &files[r.file].1;
        let known = || completions(tree, family, "").into_iter().filter(|(k, v)| v.code && !k.contains(['/', '@'])).map(|(k, _)| k);
        if !closed.contains(family) || !matches!(text.as_bytes().get(r.span.end), Some(b']' | b'}')) || known().next().is_none() {
            continue;
        }
        for (range, name) in items(&text[r.span.clone()]) {
            if name.contains(['/', '\\', '#', '{', '}', '@']) || tree.contains_key(&format!("{family}/{name}")) || defined.get_or_insert_with(|| defined_families(files)).contains(family.as_str()) {
                continue;
            }
            let nearest = closest(&name, known()).map(str::to_string);
            let span = r.span.start + range.start..r.span.start + range.end;
            out.push(UnknownKey { file: r.file, span, name, family: family.clone(), nearest });
        }
    }
    out
}

/// The families that `\\define@key`, `\\define@cmdkey`, `\\define@boolkey` or
/// `\\define@choicekey` (or xkeyval's `\\define@cmdkeys`, `\\define@boolkeys`) is given anywhere
/// in `files` as a braced literal (xkeyval's comma lists split), read from the source alone.
///
/// A family written with a macro or a parameter (`{\\@classname.cls}`, `{#1}`) is left out: it
/// would be a closed family (Gin, Gm, Hyp, caption) only by an indirection no package uses.
fn defined_families(files: &[(String, String)]) -> HashSet<&str> {
    let mut out = HashSet::new();
    for (_, text) in files {
        for (i, _) in text.match_indices("\\define@") {
            let rest = &text[i + 8..];
            let name = rest.split(|c: char| !c.is_ascii_alphabetic()).next().unwrap_or("");
            if !["key", "cmdkey", "cmdkeys", "boolkey", "boolkeys", "choicekey"].contains(&name) {
                continue;
            }
            // Skip `*`, `+`, spaces and an optional `[prefix]`; the family is the next group.
            let mut r = rest[name.len()..].trim_start_matches(['*', '+', ' ', '\n']);
            if let Some(after) = r.strip_prefix('[') {
                r = after.split_once(']').map_or("", |(_, a)| a).trim_start();
            }
            let Some((fam, _)) = r.strip_prefix('{').and_then(|g| g.split_once('}')) else { continue };
            if !fam.contains(['#', '\\', '{']) {
                out.extend(fam.split(',').map(str::trim));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn items_and_ranges() {
        let t = " width = 2cm, keepaspectratio,trim={1 2, 3},% clip,\n  line  width=1pt, a/.style={b=c} ";
        let got: Vec<(&str, String)> = items(t).into_iter().map(|(r, n)| (&t[r], n)).collect();
        assert_eq!(got, vec![("width", "width".into()), ("keepaspectratio", "keepaspectratio".into()), ("trim", "trim".into()), ("line  width", "line width".into()), ("a/.style", "a/.style".into())]);
    }
    #[test]
    fn nearest_key() {
        let keys = ["height", "width", "angle", "margin", "margins_x"];
        assert_eq!(closest("widht", keys.iter().copied()), Some("width"));
        assert_eq!(closest("margins", ["margin", "marginparsep"].into_iter()), Some("margin"));
        assert_eq!(closest("xyz", keys.iter().copied()), None);
        assert_eq!(closest("ab", ["a", "b"].into_iter()), None);
        assert_eq!(closest("colr", ["color", "colx", "col"].into_iter()), None);
    }
    #[test]
    fn definer_families() {
        let f = |t: &str| {
            let mut v: Vec<String> = defined_families(&[("a.sty".into(), t.into())]).into_iter().map(str::to_string).collect();
            v.sort();
            v
        };
        assert_eq!(f("\\define@key{Gm}{myopt}[]{}\\define@cmdkey [my]{Gin, Hyp}{x}{}\\define@choicekey*+{caption}{y}{a,b}{}\\define@keyword{x}"), vec!["Gin", "Gm", "Hyp", "caption"]);
        assert!(f("\\def\\k#1{\\define@key{#1}{a}{}}\\define@boolkey+{\\@classname.cls}{x}{}\\define@key\\fam{a}{}").is_empty());
    }
}

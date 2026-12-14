//! File path completion in LaTeX arguments that name files, as TeX finds them: relative to the main
//! file's folder (where the engine runs), one folder level at a time.
//!
//! What each command reads and how the name is written there:
//! - `\input`: `.tex` files without the extension (TeX adds it), and other TeX code (`.tikz`, `.pgf`,
//!   `.pdf_tex`) with it.
//! - `\include`, `\includeonly` (a list), `\subfile`: `.tex` files, never with the extension
//!   (`\include` adds it and refuses a name that has one).
//! - `\includegraphics`: what pdfTeX, LuaTeX and XeTeX place, with the extension (never ambiguous
//!   when `plot.pdf` and `plot.png` both exist); also from the folders `\graphicspath` names.
//! - `\bibliography` (a list): `.bib` without the extension; `\addbibresource`: with it.
//! - `\import{folder}{file}`: the folder from the main file's folder, then the file in it;
//!   `\subimport` and `\subfile` from the current file's folder. `\graphicspath{{…}}`: folders.
//!
//! Names TeX cannot read in an argument (braces, `%`, `#`, a backslash; a comma in a list) and hidden
//! entries are not offered. Nothing is offered for a path that leaves the project.

/// What an argument accepts.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Input,
    Include,
    Graphics,
    Bib,
    BibResource,
    Pdf,
    Any,
    Folder,
}

impl Kind {
    /// Whether a file named `name` fits, and how it is written: without the extension TeX adds back.
    fn written(self, name: &str) -> Option<&str> {
        let ext = name.rsplit_once('.').map_or("", |(_, e)| e);
        let lower = ext.to_ascii_lowercase();
        match self {
            Kind::Input if ext == "tex" => name.strip_suffix(".tex"),
            Kind::Input => matches!(ext, "tikz" | "pgf" | "pdf_tex").then_some(name),
            Kind::Include => name.strip_suffix(".tex"),
            Kind::Graphics => matches!(lower.as_str(), "pdf" | "png" | "jpg" | "jpeg" | "eps" | "mps" | "jbig2" | "jb2").then_some(name),
            Kind::Bib => name.strip_suffix(".bib"),
            Kind::BibResource => (ext == "bib").then_some(name),
            Kind::Pdf => (lower == "pdf").then_some(name),
            Kind::Any => Some(name),
            Kind::Folder => None,
        }
    }
}

/// Where an argument's path starts.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Base {
    /// The main file's folder (and, for graphics, the `\graphicspath` folders).
    Main,
    /// The current file's folder.
    Here,
    /// The folder the first argument names, from the main file's folder (`\import`).
    MainThenFirst,
    /// The folder the first argument names, from the current file's folder (`\subimport`).
    HereThenFirst,
}

/// The path arguments of a command, by position among its brace arguments: what each accepts,
/// where it starts, and whether it is a comma-separated list.
fn arguments(command: &str) -> &'static [Option<(Kind, Base, bool)>] {
    use Base::*;
    use Kind::*;
    match command {
        "input" => &[Some((Input, Main, false))],
        "include" => &[Some((Include, Main, false))],
        "includeonly" => &[Some((Include, Main, true))],
        "subfile" => &[Some((Include, Here, false))],
        "includegraphics" => &[Some((Graphics, Main, false))],
        "includepdf" => &[Some((Pdf, Main, false))],
        "bibliography" => &[Some((Bib, Main, true))],
        "addbibresource" => &[Some((BibResource, Main, false))],
        "lstinputlisting" | "verbatiminput" => &[Some((Any, Main, false))],
        "inputminted" => &[None, Some((Any, Main, false))],
        "import" => &[Some((Folder, Main, false)), Some((Input, MainThenFirst, false))],
        "subimport" => &[Some((Folder, Here, false)), Some((Input, HereThenFirst, false))],
        "graphicspath" => &[Some((Folder, Main, false))],
        _ => &[],
    }
}

/// The path argument the cursor is in.
#[derive(Debug, PartialEq)]
pub struct PathArg {
    pub kind: Kind,
    base: Base,
    /// A comma-separated list: a name with a comma cannot be written in it.
    list: bool,
    graphics: bool,
    /// The earlier brace arguments' text.
    earlier: Vec<String>,
    /// What is typed of the path (in a list, of its last item).
    pub typed: String,
}

/// The path argument that `before` (a line up to the cursor) ends in, or None. Optional arguments
/// may stand between the brace arguments; `\graphicspath{{a/}{b` is in a folder argument.
pub fn path_arg_at(before: &str) -> Option<PathArg> {
    let b = before.as_bytes();
    let open = before.rfind(['{', '}']).filter(|&i| b[i] == b'{')?;
    let inside = &before[open + 1..];
    let mut earlier = vec![];
    let mut k = open;
    // Complete groups before it, nearest first: `{…}` (kept) and `[…]` (skipped).
    loop {
        while k > 0 && b[k - 1].is_ascii_whitespace() {
            k -= 1;
        }
        if k == 0 {
            break;
        }
        let (close, opener) = match b[k - 1] {
            b'}' => (b'}', b'{'),
            b']' => (b']', b'['),
            _ => break,
        };
        let start = before[..k - 1].rfind(opener as char)?;
        if before[start + 1..k - 1].bytes().any(|c| c == b'{' || c == b'}') {
            return None;
        }
        if close == b'}' {
            earlier.insert(0, before[start + 1..k - 1].trim().to_string());
        }
        k = start;
    }
    // `\graphicspath{` and its folder groups before the open one.
    let mut name_end = k;
    let mut nested = false;
    if k > 0 && b[k - 1] == b'{' {
        name_end = k - 1;
        while name_end > 0 && b[name_end - 1].is_ascii_whitespace() {
            name_end -= 1;
        }
        nested = true;
    }
    if !nested && name_end > 0 && b[name_end - 1] == b'*' {
        name_end -= 1;
    }
    let mut name_start = name_end;
    while name_start > 0 && b[name_start - 1].is_ascii_alphabetic() {
        name_start -= 1;
    }
    if name_start == 0 || b[name_start - 1] != b'\\' || name_start == name_end {
        return None;
    }
    let command = &before[name_start..name_end];
    if nested != (command == "graphicspath") {
        return None;
    }
    let position = if nested { 0 } else { earlier.len() };
    let (kind, base, list) = (*arguments(command).get(position)?)?;
    let typed = if list { inside.rsplit(',').next().unwrap_or("").trim_start() } else { inside };
    Some(PathArg { kind, base, list, graphics: command == "includegraphics", earlier, typed: typed.to_string() })
}

/// `path`'s folder, with a trailing slash; empty at the project's top.
pub fn folder_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..=i])
}

/// The folder `rel` names from `folder` (both ending in `/` or empty), normalized; None when it
/// leaves the project or is absolute.
pub fn join(folder: &str, rel: &str) -> Option<String> {
    if rel.starts_with('/') || rel.starts_with('~') || rel.as_bytes().get(1) == Some(&b':') {
        return None;
    }
    let mut parts: Vec<&str> = folder.split('/').filter(|p| !p.is_empty()).collect();
    for p in rel.split('/').filter(|p| !p.is_empty() && *p != ".") {
        if p == ".." {
            parts.pop()?;
        } else {
            parts.push(p);
        }
    }
    Some(parts.iter().map(|p| format!("{p}/")).collect())
}

/// The folders `\graphicspath{{a/}{b/}}` names in `text` (comments left out), from `main_dir`.
pub fn graphics_folders(text: &str, main_dir: &str) -> Vec<String> {
    let mut out = vec![];
    for line in text.lines() {
        let code = uncommented(line);
        let Some(i) = code.find("\\graphicspath") else { continue };
        let rest = code[i + "\\graphicspath".len()..].trim_start();
        let Some(rest) = rest.strip_prefix('{') else { continue };
        for group in rest.split('}') {
            let Some(name) = group.trim_start().strip_prefix('{') else { break };
            let name = name.trim();
            let name = if name.ends_with('/') || name.is_empty() { name.to_string() } else { format!("{name}/") };
            if let Some(f) = join(main_dir, &name) {
                if !out.contains(&f) {
                    out.push(f);
                }
            }
        }
    }
    out
}

/// `line` up to its first `%` that is not escaped.
fn uncommented(line: &str) -> &str {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'%' => return &line[..i],
            _ => i += 1,
        }
    }
    line
}

/// A file or folder to offer; a folder's name ends in `/`.
#[derive(Debug, PartialEq)]
pub struct Offer {
    pub name: String,
    pub folder: bool,
}

/// Where the cursor's file sits in the project.
pub struct Place<'a> {
    /// The file being edited.
    pub file: &'a str,
    /// The main file (never offered: it is what reads the others).
    pub main: &'a str,
    /// The `\graphicspath` folders, resolved.
    pub graphics: &'a [String],
}

/// How well `typed` matches `name`, ignoring case, lower is better: 0 when `name` starts with it,
/// 1 when a word of it does (after `/`, `-`, `_`, `.` or a space), 2 when it holds it, 3 when it holds
/// its characters in order; None otherwise. An empty `typed` matches with 0.
fn closeness(typed: &str, name: &str) -> Option<u8> {
    let (t, n) = (typed.to_lowercase(), name.to_lowercase());
    if n.starts_with(&t) {
        return Some(0);
    }
    let found: Vec<usize> = n.match_indices(t.as_str()).map(|(i, _)| i).collect();
    if found.iter().any(|&i| n[..i].ends_with(['/', '-', '_', '.', ' '])) {
        return Some(1);
    }
    if !found.is_empty() {
        return Some(2);
    }
    let mut rest = n.chars();
    t.chars().all(|c| rest.any(|m| m == c)).then_some(3)
}

/// The entries to offer for `arg` among `paths` (every path of the project), relative to the folder
/// typed so far (the text up to its last `/`, which is kept), best first:
/// 1. that folder's own folders and files that match the name being typed (the text after the last
///    `/`), the closest first, folders before files;
/// 2. when a name is being typed, entries deeper inside that folder whose name, then whose path
///    below it, matches (at most 50), offered as their path from it (`sub/dir/file`).
///
/// Folders count only when they hold files the argument accepts (every folder, for a folder
/// argument); files are written as the command takes them. Each name once; the cursor's file and the
/// main file are left out; hidden and unwritable names are skipped.
pub fn offers(arg: &PathArg, at: &Place, paths: &[String]) -> Vec<Offer> {
    let typed_dir = folder_of(&arg.typed);
    let typing = &arg.typed[typed_dir.len()..];
    let main_dir = folder_of(at.main);
    let here = folder_of(at.file);
    let first = |from: &str| join(from, &format!("{}/", arg.earlier.first().map_or("", String::as_str)));
    let mut bases: Vec<Option<String>> = match arg.base {
        Base::Main => vec![Some(main_dir.to_string())],
        Base::Here => vec![Some(here.to_string())],
        Base::MainThenFirst => vec![first(main_dir)],
        Base::HereThenFirst => vec![first(here)],
    };
    if arg.graphics {
        bases.extend(at.graphics.iter().cloned().map(Some));
    }
    let readable = |n: &str| !n.split('/').any(|s| s.starts_with('.')) && !n.contains(['{', '}', '%', '#', '\\']) && !(arg.list && n.contains(','));
    // (depth > 1, closeness, is file, name, project path): sorting puts the current level first, then
    // the closest; an entry already offered (a graphics file both from a `\graphicspath` folder and
    // deeper inside the main folder) is offered once, its best-ranked way.
    let mut found: Vec<(bool, u8, bool, String, String)> = vec![];
    let mut add = |deep: bool, folder: bool, name: String, path: String| {
        let leaf = name.trim_end_matches('/').rsplit('/').next().unwrap_or("");
        // Deeper entries: a start of their name or of a word in it, then a start of a word of their
        // path below the folder, then a name holding what is typed, then the path holding it.
        let close = if !deep {
            closeness(typing, leaf)
        } else {
            match (closeness(typing, leaf), closeness(typing, &name)) {
                (Some(c @ (0 | 1)), _) => Some(c),
                (_, Some(0 | 1)) => Some(2),
                (Some(2), _) => Some(3),
                (l, p) => l.or(p).map(|_| 4),
            }
        };
        if let Some(c) = close.filter(|_| readable(&name)) {
            if !found.iter().any(|f| f.3 == name) {
                found.push((deep, c, !folder, name, path));
            }
        }
    };
    for dir in bases.into_iter().flatten().filter_map(|b| join(&b, typed_dir)) {
        for p in paths {
            let Some(rest) = p.strip_prefix(dir.as_str()) else { continue };
            if p == at.file || p == at.main {
                continue;
            }
            let leaf_ok = arg.kind == Kind::Folder || arg.kind.written(rest.rsplit('/').next().unwrap_or("")).is_some();
            // Every folder on the way to the file, then the file itself.
            for (i, _) in rest.match_indices('/') {
                if leaf_ok && (i == rest.find('/').unwrap_or(0) || !typing.is_empty()) {
                    add(i != rest.find('/').unwrap_or(0), true, format!("{}/", &rest[..i]), format!("{dir}{}/", &rest[..i]));
                }
            }
            let deep = rest.contains('/');
            if (!deep || !typing.is_empty()) && arg.kind != Kind::Folder {
                let (folder, leaf) = rest.split_at(rest.rfind('/').map_or(0, |i| i + 1));
                if let Some(w) = arg.kind.written(leaf) {
                    add(deep, false, format!("{folder}{w}"), p.clone());
                }
            }
        }
    }
    found.sort_by(|a, b| (a.0, a.1, a.2, a.3.matches('/').count(), &a.3).cmp(&(b.0, b.1, b.2, b.3.matches('/').count(), &b.3)));
    let mut seen: Vec<&str> = vec![];
    let once: Vec<&(bool, u8, bool, String, String)> = found.iter().filter(|f| if seen.contains(&f.4.as_str()) { false } else { seen.push(&f.4); true }).collect();
    let current = once.iter().filter(|f| !f.0).count();
    once.into_iter().take(current + 50).map(|f| Offer { name: f.3.clone(), folder: !f.2 }).collect()
}

/// The project file or folder (ending in `/`) that `name`, written in an argument of `kind`, names
/// from the folders `bases`: as TeX looks, `name` with the extension the command adds first. None
/// when no such entry exists.
pub fn resolve(kind: Kind, bases: &[String], name: &str, paths: &[String]) -> Option<String> {
    const GRAPHICS: [&str; 8] = ["pdf", "png", "jpg", "mps", "jpeg", "jbig2", "jb2", "eps"];
    let has_ext = |n: &str| n.rsplit('/').next().is_some_and(|l| l.contains('.'));
    let candidates: Vec<String> = match kind {
        Kind::Folder => vec![if name.ends_with('/') || name.is_empty() { name.to_string() } else { format!("{name}/") }],
        Kind::Input => vec![format!("{name}.tex"), name.to_string()],
        Kind::Include => vec![format!("{name}.tex")],
        Kind::Bib => vec![format!("{name}.bib"), name.to_string()],
        Kind::Graphics if !has_ext(name) => GRAPHICS.iter().map(|e| format!("{name}.{e}")).collect(),
        _ => vec![name.to_string()],
    };
    for base in bases {
        for c in &candidates {
            let Some(folder) = join(base, folder_of(c)) else { continue };
            let leaf = &c[folder_of(c).len()..];
            if kind == Kind::Folder {
                if !folder.is_empty() && paths.iter().any(|p| p.starts_with(folder.as_str())) {
                    return Some(folder);
                }
            } else if !leaf.is_empty() {
                let path = format!("{folder}{leaf}");
                if paths.contains(&path) {
                    return Some(path);
                }
            }
        }
    }
    None
}

/// A file or folder name in `text` that names an entry of the project: its byte range and the
/// entry's path (a folder's ends in `/`).
#[derive(Debug, PartialEq)]
pub struct Link {
    pub start: usize,
    pub end: usize,
    pub target: String,
}

/// The names in path arguments of `at.file`'s `text` that name project entries, resolved as
/// `offers` lists them (comments left out; an argument must close on its line).
pub fn links(text: &str, at: &Place, paths: &[String]) -> Vec<Link> {
    let main_dir = folder_of(at.main);
    let here = folder_of(at.file);
    let mut out = vec![];
    let mut line_start = 0;
    for line in text.split_inclusive('\n') {
        let code = uncommented(line);
        let b = code.as_bytes();
        let mut i = 0;
        while let Some(j) = code[i..].find('\\') {
            let s = i + j + 1;
            let mut e = s;
            while e < b.len() && b[e].is_ascii_alphabetic() {
                e += 1;
            }
            // After a control symbol, past its character (`\\` is not a command's start; `\é` is two bytes).
            i = if e > s { e } else { s + code[s..].chars().next().map_or(0, char::len_utf8) };
            let command = &code[s..e];
            let specs = arguments(command);
            if specs.is_empty() {
                continue;
            }
            if e < b.len() && b[e] == b'*' {
                e += 1;
            }
            // The brace groups (`[…]` skipped), with the byte range of each one's text.
            let mut groups: Vec<(usize, usize)> = vec![];
            let mut k = e;
            loop {
                while k < b.len() && b[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < b.len() && b[k] == b'[' {
                    match code[k..].find(']') {
                        Some(z) => k += z + 1,
                        None => break,
                    }
                } else if k < b.len() && b[k] == b'{' && groups.len() < specs.len() {
                    if command == "graphicspath" {
                        // `{{a/}{b/}}`: each inner group is a folder.
                        k += 1;
                        while let Some(o) = code[k..].find(|c: char| !c.is_whitespace()).filter(|&o| b[k + o] == b'{') {
                            let a = k + o + 1;
                            let Some(z) = code[a..].find('}') else { break };
                            groups.push((a, a + z));
                            k = a + z + 1;
                        }
                        for &(a, z) in &groups {
                            let name = code[a..z].trim();
                            if let Some(target) = resolve(Kind::Folder, &[main_dir.to_string()], name, paths) {
                                out.push(Link { start: line_start + a, end: line_start + z, target });
                            }
                        }
                        groups.clear();
                        break;
                    }
                    let Some(z) = code[k + 1..].find(['{', '}']).filter(|&z| b[k + 1 + z] == b'}') else { break };
                    groups.push((k + 1, k + 1 + z));
                    k += z + 2;
                } else {
                    break;
                }
            }
            for (n, &(a, z)) in groups.iter().enumerate() {
                let Some(Some((kind, base, list))) = specs.get(n).copied() else { continue };
                let first = groups.first().map(|&(a, z)| code[a..z].trim().trim_end_matches('/').to_string() + "/").unwrap_or_default();
                let mut bases: Vec<String> = match base {
                    Base::Main => vec![main_dir.to_string()],
                    Base::Here => vec![here.to_string()],
                    Base::MainThenFirst => join(main_dir, &first).into_iter().collect(),
                    Base::HereThenFirst => join(here, &first).into_iter().collect(),
                };
                if command == "includegraphics" {
                    bases.extend(at.graphics.iter().cloned());
                }
                let mut from = a;
                for item in if list { code[a..z].split(',').collect::<Vec<_>>() } else { vec![&code[a..z]] } {
                    let lead = item.len() - item.trim_start().len();
                    let name = item.trim();
                    if !name.is_empty() {
                        if let Some(target) = resolve(kind, &bases, name, paths) {
                            out.push(Link { start: line_start + from + lead, end: line_start + from + lead + name.len(), target });
                        }
                    }
                    from += item.len() + 1;
                }
            }
        }
        line_start += line.len();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths() -> Vec<String> {
        [
            "paper/main.tex",
            "paper/sections/intro.tex",
            "paper/sections/method.tex",
            "paper/parts/body.tex",
            "paper/figures/plot.pdf",
            "paper/figures/old/raw.png",
            "paper/figures/notes.txt",
            "paper/refs.bib",
            "paper/data/table.csv",
            "paper/.git/config",
            "shared/logo.png",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect()
    }

    fn names(before: &str, file: &str, graphics: &[String]) -> Vec<String> {
        let arg = path_arg_at(before).unwrap_or_else(|| panic!("no path argument in {before}"));
        offers(&arg, &Place { file, main: "paper/main.tex", graphics }, &paths()).into_iter().map(|o| o.name).collect()
    }

    #[test]
    fn finds_path_arguments() {
        assert_eq!(path_arg_at(r"\input{chap").unwrap().typed, "chap");
        assert_eq!(path_arg_at(r"\bibliography{a, b").unwrap().typed, "b");
        assert_eq!(path_arg_at(r"\includegraphics[width=\linewidth]{fig").unwrap().typed, "fig");
        assert_eq!(path_arg_at(r"\includegraphics*[1cm]{f").unwrap().kind, Kind::Graphics);
        assert_eq!(path_arg_at(r"\import{parts/}{bo").unwrap().earlier, vec!["parts/"]);
        assert_eq!(path_arg_at(r"\inputminted{python}{co").unwrap().kind, Kind::Any);
        assert_eq!(path_arg_at(r"\graphicspath{{figs/}{im").unwrap().kind, Kind::Folder);
        assert!(path_arg_at(r"\inputminted{py").is_none());
        assert!(path_arg_at(r"\section{Int").is_none());
        assert!(path_arg_at(r"\input{a} text").is_none());
        assert!(path_arg_at(r"\textbf{\input{").is_some());
        assert!(path_arg_at(r"\foo{{x}{").is_none());
    }

    #[test]
    fn paths_start_at_the_main_files_folder() {
        assert_eq!(names(r"\input{", "paper/sections/intro.tex", &[]), vec!["parts/", "sections/"]);
        assert_eq!(names(r"\input{sections/", "paper/sections/intro.tex", &[]), vec!["method"]);
        assert_eq!(names(r"\include{sections/", "paper/main.tex", &[]), vec!["intro", "method"]);
        assert_eq!(names(r"\includeonly{sections/intro,sections/", "paper/main.tex", &[]), vec!["intro", "method"]);
    }

    #[test]
    fn extensions_follow_the_command() {
        assert_eq!(names(r"\bibliography{", "paper/main.tex", &[]), vec!["refs"]);
        assert_eq!(names(r"\addbibresource{", "paper/main.tex", &[]), vec!["refs.bib"]);
        assert_eq!(names(r"\includegraphics{figures/", "paper/main.tex", &[]), vec!["old/", "plot.pdf"]);
        assert_eq!(names(r"\lstinputlisting{data/", "paper/main.tex", &[]), vec!["table.csv"]);
    }

    #[test]
    fn graphics_come_from_graphicspath_too() {
        let g = graphics_folders("\\graphicspath{{figures/}{../shared}} % \\graphicspath{{no/}}", "paper/");
        assert_eq!(g, vec!["paper/figures/", "shared/"]);
        assert_eq!(names(r"\includegraphics{", "paper/main.tex", &g), vec!["figures/", "old/", "logo.png", "plot.pdf"]);
        // Found through the graphics folder, so not again as `figures/plot.pdf`.
        assert_eq!(names(r"\includegraphics{plo", "paper/main.tex", &g), vec!["plot.pdf"]);
    }

    #[test]
    fn imports_and_folders() {
        assert_eq!(names(r"\import{parts/}{", "paper/main.tex", &[]), vec!["body"]);
        assert_eq!(names(r"\import{", "paper/main.tex", &[]), vec!["data/", "figures/", "parts/", "sections/"]);
        assert_eq!(names(r"\subimport{../parts}{", "paper/sections/intro.tex", &[]), vec!["body"]);
        assert_eq!(names(r"\subfile{", "paper/sections/intro.tex", &[]), vec!["method"]);
        assert_eq!(names(r"\graphicspath{{", "paper/main.tex", &[]), vec!["data/", "figures/", "parts/", "sections/"]);
    }

    #[test]
    fn links_name_files_and_folders() {
        let text = "\\documentclass{article}\n\\graphicspath{{figures/}}\n\\input{sections/intro} % \\input{sections/method}\n\\includegraphics[width=1cm]{plot} \\import{parts}{body}\n\\bibliography{refs, missing}\n";
        let g = graphics_folders(text, "paper/");
        let got: Vec<(String, String)> = links(text, &Place { file: "paper/main.tex", main: "paper/main.tex", graphics: &g }, &paths())
            .into_iter()
            .map(|l| (text[l.start..l.end].to_string(), l.target))
            .collect();
        let want = [("figures/", "paper/figures/"), ("sections/intro", "paper/sections/intro.tex"), ("plot", "paper/figures/plot.pdf"), ("parts", "paper/parts/"), ("body", "paper/parts/body.tex"), ("refs", "paper/refs.bib")];
        assert_eq!(got, want.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect::<Vec<_>>());
    }

    #[test]
    fn links_step_over_a_non_ascii_character_after_a_backslash() {
        // Review 2026-12-11 product 2: `\Über` sliced inside the `Ü`. `\\input` is no `\input`.
        let text = "Zeile \\Über zwei \\é\\input{sections/intro} \\\\input{sections/method}\n";
        let got: Vec<String> = links(text, &Place { file: "paper/main.tex", main: "paper/main.tex", graphics: &[] }, &paths()).into_iter().map(|l| l.target).collect();
        assert_eq!(got, vec!["paper/sections/intro.tex"]);
    }

    #[test]
    fn typing_matches_the_current_folder_first_then_deeper() {
        // The current folder's match first, then deeper names that start with, then hold, what is typed.
        assert_eq!(names(r"\input{p", "paper/main.tex", &[]), vec!["parts/", "parts/body"]);
        assert_eq!(names(r"\includegraphics{pl", "paper/main.tex", &[]), vec!["figures/plot.pdf"]);
        assert_eq!(names(r"\includegraphics{raw", "paper/main.tex", &[]), vec!["figures/old/raw.png"]);
        assert_eq!(names(r"\input{tro", "paper/main.tex", &[]), vec!["sections/intro"]);
        assert_eq!(names(r"\input{old", "paper/main.tex", &[]), Vec::<String>::new());
        assert_eq!(names(r"\includegraphics{old", "paper/main.tex", &[]), vec!["figures/old/", "figures/old/raw.png"]);
        // After a `/` the folder is fixed: only what is inside it.
        assert_eq!(names(r"\includegraphics{figures/r", "paper/main.tex", &[]), vec!["old/raw.png"]);
        assert_eq!(names(r"\input{sections/", "paper/main.tex", &[]), vec!["intro", "method"]);
        // Matching in order across the path below the folder.
        assert_eq!(names(r"\input{sm", "paper/main.tex", &[]), vec!["sections/method"]);
        // A word of the path that starts with what is typed beats a name that only holds it.
        assert_eq!(names(r"\includegraphics{ol", "paper/main.tex", &[]), vec!["figures/old/", "figures/old/raw.png"]);
        assert_eq!(names(r"\input{ethod", "paper/main.tex", &[]), vec!["sections/method"]);
        assert_eq!(names(r"\input{se", "paper/main.tex", &[]), vec!["sections/", "sections/intro", "sections/method"]);
    }

    #[test]
    fn never_leaves_the_project() {
        assert_eq!(names(r"\includegraphics{../shared/", "paper/main.tex", &[]), vec!["logo.png"]);
        assert!(names(r"\input{../../", "paper/main.tex", &[]).is_empty());
        assert!(names(r"\input{/etc/", "paper/main.tex", &[]).is_empty());
        assert_eq!(join("a/", "../b/"), Some("b/".into()));
        assert_eq!(join("", "../"), None);
    }
}

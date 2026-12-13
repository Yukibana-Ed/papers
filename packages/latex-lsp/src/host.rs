//! Where the core's files come from: a `Host` lists the project's paths and reads their stored text.
//!
//! The core never does I/O. A driver gives it a host and tells it which paths changed; the core
//! reads them again then (`Core::files_changed`). Reads are synchronous: in WebAssembly from what
//! the page handed over (`MemHost`), in the lab's stdio server from a folder (`DiskHost`). Engine
//! data is not the host's: package data is a parameter of `Core::open`, a snapshot is given with
//! `Core::set_snapshot`.

use std::collections::BTreeMap;

/// Why a file could not be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadError {
    /// The project has no such file.
    Missing,
    /// It exists but its content is not UTF-8 text (an image, or a text the host did not hand over).
    NotText,
}

/// Is `path` a project path: relative to the project's root, `/`-separated, with no empty, `.`
/// or `..` parts (so one file has one name, and no name leaves the root).
pub fn is_project_path(path: &str) -> bool {
    !path.is_empty() && path.split('/').all(|p| !p.is_empty() && p != "." && p != "..")
}

/// A project path (`is_project_path`), checked when it is made or read from JSON.
#[derive(serde::Deserialize, Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[serde(try_from = "String")]
pub struct RelPath(String);

impl TryFrom<String> for RelPath {
    type Error = String;
    fn try_from(p: String) -> Result<RelPath, String> {
        if is_project_path(&p) { Ok(RelPath(p)) } else { Err(format!("{p:?} is not a path relative to the project's root")) }
    }
}

impl RelPath {
    /// The path.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// The project as a driver holds it. Paths are project paths (`is_project_path`).
pub trait Host {
    /// Every file of the project, text or not, sorted and without duplicates.
    fn paths(&self) -> Vec<String>;
    /// The stored text of `path`: what the disk or the page holds, never an editor's unsaved text.
    /// Promise: `Ok` only for a path `paths` lists.
    fn read(&self, path: &str) -> Result<String, ReadError>;
}

/// A project held in memory: the WebAssembly driver's host, filled by the page, and the tests'.
#[derive(Default, Debug)]
pub struct MemHost {
    /// Every path; files with their text, the others (images, data the page did not send) with `None`.
    files: BTreeMap<String, Option<String>>,
}

/// One change of a `MemHost`; as JSON `{"text": [path, text]}`, `{"other": path}` or `{"gone": path}`.
#[derive(serde::Deserialize, Debug, Clone)]
#[serde(rename_all = "lowercase")]
pub enum FileChange {
    /// The file at the path now has this text.
    Text(RelPath, String),
    /// The file at the path is there and is not text (an image, data).
    Other(RelPath),
    /// The file at the path is gone.
    Gone(RelPath),
}

impl MemHost {
    /// A project of the files `texts` (path and text) and the other paths `others` (not text). A
    /// path in both is a text file.
    pub fn new(texts: Vec<(RelPath, String)>, others: Vec<RelPath>) -> MemHost {
        let mut files: BTreeMap<String, Option<String>> = others.into_iter().map(|p| (p.0, None)).collect();
        files.extend(texts.into_iter().map(|(p, t)| (p.0, Some(t))));
        MemHost { files }
    }

    /// Applies `changes` in order; returns their paths, for `Core::files_changed`.
    pub fn apply(&mut self, changes: Vec<FileChange>) -> Vec<String> {
        let mut out = Vec::with_capacity(changes.len());
        for c in changes {
            let path = match c {
                FileChange::Text(path, text) => {
                    self.files.insert(path.0.clone(), Some(text));
                    path.0
                }
                FileChange::Other(path) => {
                    self.files.insert(path.0.clone(), None);
                    path.0
                }
                FileChange::Gone(path) => {
                    self.files.remove(&path.0);
                    path.0
                }
            };
            out.push(path);
        }
        out
    }
}

impl Host for MemHost {
    fn paths(&self) -> Vec<String> {
        self.files.keys().cloned().collect()
    }

    fn read(&self, path: &str) -> Result<String, ReadError> {
        match self.files.get(path) {
            Some(Some(t)) => Ok(t.clone()),
            Some(None) => Err(ReadError::NotText),
            None => Err(ReadError::Missing),
        }
    }
}




#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mem_host_tells_text_from_other_files_and_follows_changes() {
        let p = |s: &str| RelPath::try_from(s.to_string()).unwrap();
        let mut h = MemHost::new(vec![(p("main.tex"), "x".into())], vec![p("fig.png"), p("main.tex")]);
        assert_eq!(h.paths(), vec!["fig.png", "main.tex"]);
        assert_eq!(h.read("main.tex"), Ok("x".into()));
        assert_eq!(h.read("fig.png"), Err(ReadError::NotText));
        assert_eq!(h.read("nope.tex"), Err(ReadError::Missing));
        let changes: Vec<FileChange> = serde_json::from_str(r#"[{"gone": "fig.png"}, {"text": ["a.tex", "y"]}, {"other": "b.pdf"}]"#).unwrap();
        assert_eq!(h.apply(changes), vec!["fig.png", "a.tex", "b.pdf"]);
        assert_eq!(h.paths(), vec!["a.tex", "b.pdf", "main.tex"]);
        assert_eq!(h.read("b.pdf"), Err(ReadError::NotText));
        for bad in ["../x.tex", "/abs.tex", "a//b.tex", "./a.tex", ""] {
            assert!(serde_json::from_str::<FileChange>(&format!(r#"{{"gone": "{bad}"}}"#)).is_err(), "{bad}");
        }
    }
}

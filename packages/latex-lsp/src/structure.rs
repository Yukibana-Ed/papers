//! Which commands section the document and which environments are floats and theorem-like (the
//! standard ones), and the outline's heads from the analyzer's marks in document order
//! (`analyze::Mark`: `Heading`, `Begin`, `End`).

use crate::analyze::{Mark, MarkKind};
use crate::outline::{self, Head, Kind};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq)]
pub struct Sect {
    /// A lower level is a higher heading (`part` -1, `chapter` 0, `section` 1).
    pub level: i8,
    /// Unnumbered whatever is typed, but in the table of contents (`\addsec`).
    pub add: bool,
}

/// The sectioning commands, the floats and the theorem-like environments, by name.
#[derive(Default, Debug)]
pub struct Tables {
    pub sects: HashMap<String, Sect>,
    pub floats: HashSet<String>,
    /// Environment to (name shown, the title is the first mandatory argument rather than the optional one).
    pub theorems: HashMap<String, (String, bool)>,
}

impl Tables {
    /// The standard sectioning commands (`outline::STANDARD`, KOMA's `\addsec` among them) and
    /// floats (`figure`, `table` and their starred forms); no theorem-like environment.
    pub fn standard() -> Tables {
        let mut t = Tables::default();
        for &(n, level) in outline::STANDARD {
            t.sects.insert(n.into(), Sect { level, add: n.starts_with("add") });
        }
        t.floats.extend(["figure", "figure*", "table", "table*"].map(String::from));
        t
    }
}

/// The outline's heads from the analyzer's marks of `files`, in document order, by the commands and
/// environments of `t`.
///
/// Marks need not be of the current text (the part of a run not read again yet): a mark whose
/// text no longer reads as what it records is passed over, so a head always points at its command.
pub fn heads(marks: &[&Mark], files: &[(String, String)], t: &Tables) -> Vec<Head> {
    let mut appendix = false;
    let mut out = vec![];
    for m in marks.iter().filter(|m| !m.skipped) {
        let text = files[m.file].1.as_str();
        let Some(at) = text.get(m.span.clone()) else { continue };
        match m.kind {
            MarkKind::Heading if at.strip_prefix('\\') == Some(m.name.as_str()) => {
                if m.name == "appendix" {
                    appendix = true;
                    out.push(Head { kind: Kind::Appendix, file: m.file, span: m.span.clone(), sel: m.span.clone(), name: "Appendix".into(), detail: String::new() });
                } else if let Some(s) = t.sects.get(&m.name) {
                    out.push(outline::section_head(text, m.file, m.span.clone(), s.level, s.add, appendix));
                }
            }
            MarkKind::End if m.name == "document" && at.trim() == m.name => {
                // `span` is the name: the head starts at the `\\end` before it.
                let Some(end) = text[..m.span.start].strip_suffix('{').map(str::trim_end).and_then(|b| b.strip_suffix("\\end")).map(str::len) else { continue };
                out.push(Head { kind: Kind::End, file: m.file, span: end..m.span.end, sel: end..m.span.end, name: m.name.clone(), detail: String::new() })
            }
            MarkKind::Begin if at.trim() == m.name && text.as_bytes().get(m.span.end) == Some(&b'}') => {
                let th = t.theorems.get(&m.name);
                if th.is_none() && !t.floats.contains(&m.name) {
                    continue;
                }
                // `span` is the name: `\begin{` before it.
                let Some(begin) = text[..m.span.start].strip_suffix('{').map(str::trim_end).and_then(|b| b.strip_suffix("\\begin")).map(str::len) else { continue };
                out.push(outline::env_head(text, m.file, begin, m.span.end + 1, &m.name, th.map(|x| (x.0.as_str(), x.1))));
            }
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_standard_tables_hold_the_standard_commands() {
        let t = Tables::standard();
        assert_eq!(t.sects["chapter"].level, 0);
        assert!(t.sects["addsec"].add);
        assert!(t.floats.contains("table*"));
        assert!(t.theorems.is_empty());
    }
}

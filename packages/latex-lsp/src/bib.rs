//! BibTeX and biblatex databases: a tolerant parser (a broken entry costs that entry only), the
//! entries as people read them (TeX accents as Unicode, `@string`s expanded, `crossref` and `xdata`
//! inherited) and the text a citation is found by (key, surnames, year, title, without accents).
//!
//! Also the keys of a `.bbl` (`\bibitem{key}` from BibTeX, `\entry{key}` from biber).

use std::collections::HashMap;
use std::ops::Range;

/// One `@type{key, field = value, ...}`.
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    /// The entry type, lower case (`article`).
    pub ty: String,
    pub key: String,
    pub key_span: Range<usize>,
    /// From the `@` to the closing brace (or to where the parser gave up on it).
    pub span: Range<usize>,
    /// Field names in lower case, values as TeX text with `@string`s and `#` resolved.
    pub fields: Vec<(String, String)>,
}

impl Entry {
    pub fn get(&self, name: &str) -> Option<&str> {
        self.fields.iter().find(|f| f.0 == name).map(|f| f.1.as_str())
    }
}

/// A parsed database: its entries in file order, and what could not be read (byte range, message).
#[derive(Clone, Debug, Default)]
pub struct Bib {
    pub entries: Vec<Entry>,
    pub errors: Vec<(Range<usize>, String)>,
    /// The `@string`s, with the months.
    pub strings: HashMap<String, String>,
    /// Where `@string`s are defined.
    pub string_spans: Vec<Range<usize>>,
}

/// What completion shows and searches for one entry.
#[derive(Clone, Debug)]
pub struct Item {
    pub key: String,
    /// Index into `Bib::entries`.
    pub entry: usize,
    /// `Vaswani et al. 2017 · Attention Is All You Need`.
    pub detail: String,
    /// Lower case, accents removed: key, surnames, year, title, separated by spaces.
    pub search: String,
}

/// A database with its completion items, built once per text of the file.
#[derive(Clone, Debug, Default)]
pub struct Parsed {
    pub bib: Bib,
    pub items: Vec<Item>,
}

impl Parsed {
    /// Parses `text` and builds the items (`crossref` within the file is followed for the year).
    pub fn new(text: &str) -> Parsed {
        let bib = parse(text);
        let by_key: HashMap<&str, &Entry> = bib.entries.iter().map(|e| (e.key.as_str(), e)).collect();
        let items = bib.entries.iter().enumerate().map(|(i, e)| item(e, i, &|k| by_key.get(k).copied())).collect();
        Parsed { bib, items }
    }

    /// The keys of a `.bbl`: `\bibitem[label]{key}` (BibTeX styles) and `\entry{key}{type}` (biber).
    pub fn from_bbl(text: &str) -> Parsed {
        let mut entries = vec![];
        for cmd in ["\\bibitem", "\\entry"] {
            let mut from = 0;
            while let Some(i) = text[from..].find(cmd) {
                let mut j = from + i + cmd.len();
                from = j;
                if text[j..].starts_with(|c: char| c.is_ascii_alphabetic()) {
                    continue;
                }
                let b = text.as_bytes();
                while j < b.len() && b[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < b.len() && b[j] == b'[' {
                    j = skip_group(text, j, b'[', b']');
                }
                // Blanks and a `%` that ends the line (ACM styles put one after the label).
                loop {
                    while j < b.len() && b[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if j < b.len() && b[j] == b'%' {
                        j = text[j..].find('\n').map_or(b.len(), |n| j + n);
                    } else {
                        break;
                    }
                }
                if j < b.len() && b[j] == b'{' {
                    if let Some(z) = text[j + 1..].find('}') {
                        let key = text[j + 1..j + 1 + z].trim();
                        if !key.is_empty() {
                            // The entry's text runs to the next item.
                            let end = text[j..].find("\n\n").map_or(text.len(), |k| j + k);
                            entries.push(Entry { ty: String::new(), key: key.to_string(), key_span: j + 1..j + 1 + z, span: from - cmd.len()..end, fields: vec![] });
                        }
                    }
                }
            }
        }
        entries.sort_by_key(|e| e.span.start);
        let items = entries.iter().enumerate().map(|(i, e)| Item { key: e.key.clone(), entry: i, detail: String::new(), search: fold(&e.key) }).collect();
        Parsed { bib: Bib { entries, ..Default::default() }, items }
    }

    /// Follows an edit of the text this was parsed from (`old_len` bytes at `start` replaced by
    /// `new_len`; `text` is the new text) by parsing again only the text between the entries before
    /// and after it. An edit that touches a `@string` parses the whole text again. Promises the
    /// result of `Parsed::new(text)`; returns how many bytes were parsed again.
    pub fn edit(&mut self, text: &str, start: usize, old_len: usize, new_len: usize) -> usize {
        let es = &self.bib.entries;
        let old_end = start + old_len;
        // Entries wholly before the edit stay; so do those that start on a line of their own after it.
        let mut lo = es.partition_point(|e| e.span.end < start);
        // An entry with an error ran to where reading resumed, which may be the edit (errors are
        // sorted by start). Past a few such entries, everything is parsed again.
        let mut upto = start;
        let errors = &self.bib.errors;
        let mut back = 0;
        while lo > 0 && errors.partition_point(|(r, _)| r.start <= upto).checked_sub(1).is_some_and(|k| errors[k].0.start >= es[lo - 1].span.start) {
            lo -= 1;
            upto = es[lo].span.start;
            back += 1;
            if back > 64 {
                *self = Parsed::new(text);
                return text.len();
            }
        }
        let mut hi = es.partition_point(|e| e.span.start <= old_end).max(lo);
        let line_start = |e: &Entry| e.span.start == 0 || self_line_start(text, e.span.start + new_len - old_len);
        while hi < es.len() && !line_start(&es[hi]) {
            hi += 1;
        }
        let a = if lo == 0 { 0 } else { es[lo - 1].span.end };
        let b_old = es.get(hi).map_or(text.len() + old_len - new_len, |e| e.span.start);
        let b = b_old + new_len - old_len;
        if text[a..b].to_ascii_lowercase().contains("@string") || self.touches_string(a, b_old) {
            *self = Parsed::new(text);
            return text.len();
        }
        let Some(part) = parse_part(text, a, b, self.bib.strings.clone()) else {
            *self = Parsed::new(text);
            return text.len();
        };
        // Keys whose entries were read again: entries that inherit from one (`crossref`, `xdata`)
        // get their items again too.
        let mut changed: std::collections::HashSet<String> = self.bib.entries[lo..hi].iter().map(|e| e.key.clone()).collect();
        changed.extend(part.entries.iter().map(|e| e.key.clone()));
        let shift = |r: &mut Range<usize>| {
            r.start = r.start + new_len - old_len;
            r.end = r.end + new_len - old_len;
        };
        let mut tail: Vec<Entry> = self.bib.entries.split_off(hi);
        for e in tail.iter_mut() {
            shift(&mut e.span);
            shift(&mut e.key_span);
        }
        self.bib.entries.truncate(lo);
        let n_new = part.entries.len();
        self.bib.entries.extend(part.entries);
        self.bib.entries.extend(tail);
        self.bib.errors.retain(|(r, _)| r.end <= a || r.start >= b_old);
        for (r, _) in self.bib.errors.iter_mut().filter(|(r, _)| r.start >= b_old) {
            shift(r);
        }
        for r in self.bib.string_spans.iter_mut().filter(|r| r.start >= b_old) {
            shift(r);
        }
        self.bib.errors.extend(part.errors);
        self.bib.errors.sort_by_key(|(r, _)| r.start);
        let entries = &self.bib.entries;
        let look = |k: &str| entries.iter().find(|e| e.key == k);
        let fresh: Vec<Item> = (lo..lo + n_new).map(|i| item(&entries[i], i, &look)).collect();
        let tail_items = self.items.split_off(hi);
        self.items.truncate(lo);
        self.items.extend(fresh);
        self.items.extend(tail_items);
        for (i, it) in self.items.iter_mut().enumerate() {
            it.entry = i;
            let e = &entries[i];
            if (i < lo || i >= lo + n_new) && ["crossref", "xdata"].iter().any(|f| e.get(f).is_some_and(|k| k.split(',').any(|k| changed.contains(k.trim())))) {
                *it = item(e, i, &look);
            }
        }
        b - a
    }

    /// Does an `@string` lie between the entries around `a..b` (old offsets)?
    fn touches_string(&self, a: usize, b: usize) -> bool {
        self.bib.string_spans.iter().any(|r| r.start < b && a < r.end)
    }
}

/// Is byte `j` of `text` the first non-blank of its line?
fn self_line_start(text: &str, j: usize) -> bool {
    j <= text.len() && line_blank_before(text.as_bytes(), j)
}

/// Is everything between the start of the line of byte `j` and `j` a blank (space or tab)? Looks
/// back over blanks only, so a long line costs nothing.
fn line_blank_before(b: &[u8], j: usize) -> bool {
    let blanks = b[..j].iter().rev().take_while(|c| **c == b' ' || **c == b'\t').count();
    j == blanks || b[j - blanks - 1] == b'\n'
}

/// Parses the entries that start in `text[a..b]` with the `@string`s known before it; `None` when
/// reading one of them ran past `b`, so the entries after it may have changed.
fn parse_part(text: &str, a: usize, b: usize, strings: HashMap<String, String>) -> Option<Bib> {
    let mut p = Parser { text, b: text.as_bytes(), i: a, strings, out: Bib::default() };
    while let Some(j) = p.text[p.i..b].find('@') {
        p.i += j;
        p.item();
        if p.i > b {
            return None;
        }
    }
    Some(p.out)
}

/// Past the group that opens at `i` (`text[i] == open`), nested groups of the same kind and braces
/// counted; the text's end when it does not close.
pub(crate) fn skip_group(text: &str, i: usize, open: u8, close: u8) -> usize {
    let b = text.as_bytes();
    let mut depth = 0;
    let mut j = i;
    while j < b.len() {
        if b[j] == open || (b[j] == b'{' && open != b'{') {
            depth += 1;
        } else if b[j] == close || (b[j] == b'}' && close != b'}') {
            depth -= 1;
            if depth == 0 {
                return j + 1;
            }
        }
        j += 1;
    }
    b.len()
}

const MONTHS: [(&str, &str); 12] = [("jan", "January"), ("feb", "February"), ("mar", "March"), ("apr", "April"), ("may", "May"), ("jun", "June"), ("jul", "July"), ("aug", "August"), ("sep", "September"), ("oct", "October"), ("nov", "November"), ("dec", "December")];

struct Parser<'a> {
    text: &'a str,
    b: &'a [u8],
    i: usize,
    strings: HashMap<String, String>,
    out: Bib,
}

/// Why reading an entry stopped early.
enum Stop {
    /// A syntax error at this byte range; the entry ends at the next line that starts an entry.
    Error(Range<usize>, String),
}

/// Parses a `.bib` text. Never fails: what cannot be read is in `errors`, and reading goes on at
/// the next line that starts with `@type{`, so one broken entry costs only itself. Text outside
/// entries is a comment, as BibTeX reads it.
pub fn parse(text: &str) -> Bib {
    let mut p = Parser { text, b: text.as_bytes(), i: 0, strings: MONTHS.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), out: Bib::default() };
    while let Some(j) = p.text[p.i..].find('@') {
        p.i += j;
        p.item();
    }
    p.out.strings = p.strings;
    p.out
}

fn is_name_byte(c: u8) -> bool {
    !c.is_ascii_whitespace() && !b"=,{}()\"#%'".contains(&c)
}

impl Parser<'_> {
    fn ws(&mut self) {
        while self.i < self.b.len() && self.b[self.i].is_ascii_whitespace() {
            self.i += 1;
        }
    }

    fn name(&mut self) -> &str {
        let s = self.i;
        while self.i < self.b.len() && is_name_byte(self.b[self.i]) {
            self.i += 1;
        }
        &self.text[s..self.i]
    }

    /// Does an entry start at byte `j` (`@word{` or `@word(`)?
    fn entry_start(&self, j: usize) -> bool {
        let b = self.b;
        if b.get(j) != Some(&b'@') {
            return false;
        }
        let mut k = j + 1;
        while k < b.len() && b[k].is_ascii_alphabetic() {
            k += 1;
        }
        while k < b.len() && (b[k] == b' ' || b[k] == b'\t') {
            k += 1;
        }
        k > j + 1 && matches!(b.get(k), Some(b'{') | Some(b'('))
    }

    /// Is byte `j` the first non-blank of its line, and does an entry start there?
    fn line_entry(&self, j: usize) -> bool {
        if self.b.get(j) != Some(&b'@') {
            return false;
        }
        line_blank_before(self.b, j) && self.entry_start(j)
    }

    /// The next entry start, from `j` on, anywhere in a line (or the end).
    fn resync_any(&self, j: usize) -> usize {
        let mut k = j;
        while let Some(n) = self.text[k..].find('@') {
            if self.entry_start(k + n) {
                return k + n;
            }
            k += n + 1;
        }
        self.b.len()
    }

    /// The next line that starts an entry, from `j` on (or the end).
    fn resync(&self, j: usize) -> usize {
        if j < self.b.len() && self.line_entry(j) {
            return j;
        }
        let mut k = j;
        while let Some(n) = self.text[k..].find('\n') {
            k += n + 1;
            let first = k + self.text[k..].bytes().take_while(|c| *c == b' ' || *c == b'\t').count();
            if self.entry_start(first) {
                return first;
            }
        }
        self.b.len()
    }

    /// Reads one `@...` at `self.i`.
    fn item(&mut self) {
        let at = self.i;
        // An entry on a line commented out with `%` is still one: BibTeX has no comment character.
        self.i += 1;
        // `@type{` or `@type(`; any other `@` is text outside entries.
        if !self.entry_start(at) {
            return;
        }
        let ts = self.i;
        while self.b[self.i].is_ascii_alphabetic() {
            self.i += 1;
        }
        let ty = self.text[ts..self.i].to_ascii_lowercase();
        self.ws();
        let (open, close) = if self.b[self.i] == b'{' { (b'{', b'}') } else { (b'(', b')') };
        self.i += 1;
        match ty.as_str() {
            // BibTeX skips the word only and reads entries in the group; biber skips the group. A
            // key either reads exists (`cite::keyset` takes the union), so the group is read.
            "comment" => self.i -= 1,
            "preamble" => {
                let end = skip_group(self.text, self.i - 1, open, close);
                if end == self.b.len() && self.b.last() != Some(&close) {
                    self.out.errors.push((at..self.i, "this entry is never closed".into()));
                }
                self.i = end;
            }
            "string" => {
                self.out.string_spans.push(at..self.resync(self.i));
                let mut fields = vec![];
                match self.fields(close, &mut fields) {
                    Ok(()) => {}
                    Err(Stop::Error(r, m)) => {
                        self.out.errors.push((r, m));
                        self.i = self.resync(self.i);
                    }
                }
                for (k, v) in fields {
                    self.strings.insert(k.to_ascii_lowercase(), v);
                }
            }
            _ => {
                self.ws();
                let ks = self.i;
                while self.i < self.b.len() && self.b[self.i] != b',' && self.b[self.i] != close && !self.b[self.i].is_ascii_whitespace() {
                    if self.b[self.i] == b'\n' || self.line_entry(self.i) {
                        break;
                    }
                    self.i += 1;
                }
                let key_span = ks..self.i;
                let key = self.text[key_span.clone()].to_string();
                self.ws();
                let mut fields = vec![];
                let r = match self.b.get(self.i) {
                    _ if key.is_empty() => Err(Stop::Error(at..self.i, format!("@{ty} has no key"))),
                    Some(b',') => {
                        self.i += 1;
                        self.fields(close, &mut fields)
                    }
                    Some(c) if *c == close => {
                        self.i += 1;
                        Ok(())
                    }
                    _ => Err(Stop::Error(key_span.clone(), format!("a comma must follow {key}"))),
                };
                let end = match r {
                    Ok(()) => self.i,
                    Err(Stop::Error(range, m)) => {
                        // An entry that runs into the next one is reported at its own head.
                        let runaway = m.contains("never closed");
                        let unclosed = range.start >= self.i && runaway;
                        if !m.is_empty() {
                            self.out.errors.push(if unclosed { (at..key_span.end, "this entry is never closed".into()) } else { (range, m) });
                        }
                        // A brace that never closes ends at the next line that starts an entry (BibTeX
                        // would read on); any other error at the next entry, as BibTeX resumes.
                        // Any other error ends the entry where it was found, so its span never
                        // depends on the text after it.
                        let stop = self.i.max(at + 1);
                        self.i = if runaway { self.resync(stop) } else { self.resync_any(stop) };
                        // The byte the error was found at belongs to the entry.
                        let past = (stop + 1..=self.b.len()).find(|&j| self.text.is_char_boundary(j)).unwrap_or(self.b.len());
                        let to = if runaway { self.i } else { past.min(self.i) };
                        // The entry ends before the blank lines that precede the next one.
                        at + self.text[at..to].trim_end().len()
                    }
                };
                if !key.is_empty() {
                    self.out.entries.push(Entry { ty, key, key_span, span: at..end, fields });
                }
            }
        }
    }

    /// Reads `name = value, ...` up to and including `close`.
    fn fields(&mut self, close: u8, out: &mut Vec<(String, String)>) -> Result<(), Stop> {
        loop {
            self.ws();
            match self.b.get(self.i) {
                None => return Err(Stop::Error(self.i..self.i, "this entry is never closed".into())),
                Some(c) if *c == close => {
                    self.i += 1;
                    return Ok(());
                }
                Some(b',') => {
                    self.i += 1;
                    continue;
                }
                _ => {}
            }
            if self.line_entry(self.i) {
                return Err(Stop::Error(self.i..self.i, "never closed".into()));
            }
            if self.b[self.i] == b'%' && line_blank_before(self.b, self.i) {
                // A line commented out for biber: BibTeX stops the entry here; no error for it.
                return Err(Stop::Error(self.i..self.i, String::new()));
            }
            let ns = self.i;
            let name = self.name().to_ascii_lowercase();
            if name.is_empty() {
                let c = self.text[self.i..].chars().next().unwrap_or(' ');
                return Err(Stop::Error(self.i..self.i + c.len_utf8(), format!("a field name was expected, not {c}")));
            }
            self.ws();
            if self.b.get(self.i) != Some(&b'=') {
                return Err(Stop::Error(ns..self.i, format!("= must follow {name}")));
            }
            self.i += 1;
            let v = self.value()?;
            out.push((name, v));
            self.ws();
            match self.b.get(self.i) {
                Some(b',') => self.i += 1,
                Some(c) if *c == close => {}
                None => {}
                Some(_) if self.line_entry(self.i) => {}
                Some(_) => return Err(Stop::Error(self.i..self.i + 1, "a comma must separate fields".into())),
            }
        }
    }

    /// One value: parts joined by `#`, each `{...}`, `"..."`, a number or a `@string` name.
    fn value(&mut self) -> Result<String, Stop> {
        let mut v = String::new();
        loop {
            self.ws();
            let s = self.i;
            if self.line_entry(s) {
                return Err(Stop::Error(s..s, "never closed".into()));
            }
            match self.b.get(self.i) {
                Some(b'{') | Some(b'"') => {
                    let quote = self.b[self.i] == b'"';
                    let mut depth = 0i32;
                    let mut j = self.i + 1;
                    loop {
                        let Some(&c) = self.b.get(j) else { return Err(Stop::Error(s..s + 1, "this value is never closed".into())) };
                        if c == b'\n' && self.line_entry(j + 1 + self.text[j + 1..].bytes().take_while(|c| *c == b' ' || *c == b'\t').count()) {
                            return Err(Stop::Error(s..s + 1, "this value is never closed".into()));
                        }
                        // Braces count whatever precedes them, as in BibTeX (`{\\}` is an open group).
                        match c {
                            b'{' => depth += 1,
                            b'}' if depth == 0 && !quote => break,
                            b'}' => depth -= 1,
                            b'"' if quote && depth == 0 => break,
                            _ => {}
                        }
                        j += 1;
                    }
                    v.push_str(&self.text[self.i + 1..j]);
                    self.i = j + 1;
                }
                Some(c) if c.is_ascii_digit() => {
                    while self.i < self.b.len() && self.b[self.i].is_ascii_alphanumeric() {
                        self.i += 1;
                    }
                    v.push_str(&self.text[s..self.i]);
                }
                Some(c) if is_name_byte(*c) => {
                    let n = self.name().to_string();
                    match self.strings.get(&n.to_ascii_lowercase()) {
                        Some(x) => v.push_str(x),
                        None => v.push_str(&n),
                    }
                }
                _ => return Err(Stop::Error(s..s + 1, "a value was expected".into())),
            }
            self.ws();
            if self.b.get(self.i) == Some(&b'#') {
                self.i += 1;
            } else {
                return Ok(v);
            }
        }
    }
}

// ----- TeX text as people read it -----

/// Precomposed letters for TeX's accent commands: accent, then pairs of base and result.
const COMPOSE: &[(char, &str)] = &[
    ('\'', "aáeéiíoóuúyýAÁEÉIÍOÓUÚYÝcćCĆnńNŃsśSŚzźZŹlĺLĹrŕRŔgǵ"),
    ('`', "aàeèiìoòuùAÀEÈIÌOÒUÙ"),
    ('^', "aâeêiîoôuûAÂEÊIÎOÔUÛcĉgĝhĥjĵsŝwŵyŷ"),
    ('"', "aäeëiïoöuüyÿAÄEËIÏOÖUÜYŸ"),
    ('~', "aãoõnñAÃOÕNÑiĩuũ"),
    ('=', "aāeēiīoōuūAĀEĒIĪOŌUŪ"),
    ('.', "zżZŻeėEĖgġIİcċ"),
    ('u', "aăAĂgğGĞuŭUŭ"),
    ('v', "cčCČsšSŠzžZŽrřRŘeěEĚnňNŇdďDĎtťTŤ"),
    ('H', "oőOŐuűUŰ"),
    ('c', "cçCÇsşSŞtţTŢ"),
    ('k', "aąAĄeęEĘ"),
    ('r', "aåAÅuůUŮ"),
];

/// Combining marks for an accent with no precomposed letter.
fn combining(accent: char) -> Option<char> {
    Some(match accent {
        '\'' => '\u{301}',
        '`' => '\u{300}',
        '^' => '\u{302}',
        '"' => '\u{308}',
        '~' => '\u{303}',
        '=' => '\u{304}',
        '.' => '\u{307}',
        'u' => '\u{306}',
        'v' => '\u{30C}',
        'H' => '\u{30B}',
        'c' => '\u{327}',
        'k' => '\u{328}',
        'r' => '\u{30A}',
        'd' => '\u{323}',
        'b' => '\u{331}',
        't' => '\u{361}',
        _ => return None,
    })
}

fn compose(accent: char, base: char) -> String {
    if let Some((_, pairs)) = COMPOSE.iter().find(|(a, _)| *a == accent) {
        let cs: Vec<char> = pairs.chars().collect();
        if let Some(k) = cs.chunks(2).find(|p| p[0] == base) {
            return k[1].to_string();
        }
    }
    match combining(accent) {
        Some(m) => format!("{base}{m}"),
        None => base.to_string(),
    }
}

/// Letters written as commands.
fn letter(name: &str) -> Option<&'static str> {
    Some(match name {
        "ss" => "ß",
        "o" => "ø",
        "O" => "Ø",
        "ae" => "æ",
        "AE" => "Æ",
        "oe" => "œ",
        "OE" => "Œ",
        "aa" => "å",
        "AA" => "Å",
        "l" => "ł",
        "L" => "Ł",
        "i" => "ı",
        "j" => "ȷ",
        "dh" => "ð",
        "DH" => "Ð",
        "th" => "þ",
        "TH" => "Þ",
        "ng" => "ŋ",
        "NG" => "Ŋ",
        "textendash" => "–",
        "textemdash" => "—",
        "ldots" | "dots" | "textellipsis" => "…",
        "textquoteright" => "’",
        "textquoteleft" => "‘",
        "textregistered" => "®",
        "texttrademark" => "™",
        "textcopyright" | "copyright" => "©",
        "S" => "§",
        "P" => "¶",
        "pounds" => "£",
        "euro" => "€",
        "textdegree" => "°",
        "LaTeX" => "LaTeX",
        "TeX" => "TeX",
        "BibTeX" => "BibTeX",
        "alpha" => "α",
        "beta" => "β",
        "gamma" => "γ",
        "delta" => "δ",
        "epsilon" => "ε",
        "lambda" => "λ",
        "mu" => "μ",
        "pi" => "π",
        "sigma" => "σ",
        "tau" => "τ",
        "phi" => "φ",
        "omega" => "ω",
        _ => return None,
    })
}

/// A TeX text as people read it: accents as Unicode letters, groups and font commands dropped,
/// `--` as a dash, white space collapsed. `{\"O}zt{\"u}rk` is `Öztürk`.
pub fn plain(s: &str) -> String {
    if !s.contains(['\\', '{', '}', '$', '~', '-', '`', '\'', '\n', '\t', '\r']) && !s.contains("  ") {
        return s.trim_end().to_string();
    }
    let cs: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    // The argument of an accent at `i`: one letter, `{x}`, `{\i}` or `\i`; (letter, next index).
    let arg = |mut i: usize| -> Option<(char, usize)> {
        while cs.get(i) == Some(&' ') {
            i += 1;
        }
        match cs.get(i)? {
            '{' => {
                let (c, j) = if cs.get(i + 1) == Some(&'\\') && matches!(cs.get(i + 2), Some('i') | Some('j')) && !cs.get(i + 3).is_some_and(|c| c.is_ascii_alphabetic()) {
                    (if cs[i + 2] == 'i' { 'ı' } else { 'ȷ' }, i + 3)
                } else {
                    (*cs.get(i + 1)?, i + 2)
                };
                let j = j + cs[j..].iter().take_while(|c| **c == ' ').count();
                (cs.get(j) == Some(&'}')).then_some((c, j + 1))
            }
            '\\' if matches!(cs.get(i + 1), Some('i') | Some('j')) => Some((if cs[i + 1] == 'i' { 'ı' } else { 'ȷ' }, i + 2)),
            c if c.is_alphanumeric() => Some((*c, i + 1)),
            _ => None,
        }
    };
    while i < cs.len() {
        let c = cs[i];
        match c {
            '\\' => {
                let Some(&n) = cs.get(i + 1) else { break };
                if n.is_ascii_alphabetic() {
                    let mut j = i + 1;
                    while j < cs.len() && cs[j].is_ascii_alphabetic() {
                        j += 1;
                    }
                    let name: String = cs[i + 1..j].iter().collect();
                    if name.len() == 1 && combining(n).is_some() && !matches!(n, 'i' | 'j') {
                        if let Some((base, k)) = arg(j) {
                            out.push_str(&compose(n, if base == 'ı' { 'i' } else { base }));
                            i = k;
                            continue;
                        }
                    }
                    if let Some(l) = letter(&name) {
                        out.push_str(l);
                        // A space after a command word is part of it (`\ss x`); `{}` too.
                        while cs.get(j) == Some(&' ') {
                            j += 1;
                        }
                        if cs.get(j) == Some(&'{') && cs.get(j + 1) == Some(&'}') {
                            j += 2;
                        }
                    } else {
                        // Font and other commands: their arguments are kept as text.
                        while cs.get(j) == Some(&' ') {
                            j += 1;
                        }
                    }
                    i = j;
                } else if combining(n).is_some() && !n.is_ascii_alphabetic() {
                    match arg(i + 2) {
                        Some((base, k)) => {
                            out.push_str(&compose(n, if base == 'ı' { 'i' } else { base }));
                            i = k;
                        }
                        None => i += 2,
                    }
                } else {
                    // `\&`, `\%`, `\_`, `\{`; `\\` and `\,` are spaces.
                    out.push(if matches!(n, '\\' | ',' | ' ' | ';') { ' ' } else { n });
                    i += 2;
                }
            }
            '{' | '}' | '$' => i += 1,
            '~' => {
                out.push(' ');
                i += 1;
            }
            '-' if cs.get(i + 1) == Some(&'-') => {
                if cs.get(i + 2) == Some(&'-') {
                    out.push('—');
                    i += 3;
                } else {
                    out.push('–');
                    i += 2;
                }
            }
            '`' if cs.get(i + 1) == Some(&'`') => {
                out.push('“');
                i += 2;
            }
            '\'' if cs.get(i + 1) == Some(&'\'') => {
                out.push('”');
                i += 2;
            }
            c if c.is_whitespace() => {
                if !out.ends_with(' ') && !out.is_empty() {
                    out.push(' ');
                }
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    out.trim_end().to_string()
}

/// A text for matching: lower case, Latin letters without their accents (`Öztürk` is `ozturk`).
pub fn fold(s: &str) -> String {
    const BASES: &str = "àaáaâaãaäaåaāaăaąaçcćcĉcċcčcďdèeéeêeëeēeėeęeěeĝgğgġgģgĥhìiíiîiïiĩiīiıiĵjķkĺlļlľlłlñnńnņnňnòoóoôoõoöoøoōoőoŕrřrśsŝsşsšsţtťtùuúuûuüuũuūuŭuůuűuųuŵwýyÿyŷyźzżzžz";
    let table: Vec<char> = BASES.chars().collect();
    let mut out = String::with_capacity(s.len());
    for c in s.chars().flat_map(char::to_lowercase) {
        if c.is_ascii() {
            out.push(c);
        } else if ('\u{300}'..='\u{36F}').contains(&c) {
            // A combining mark.
        } else if let Some(p) = table.chunks(2).find(|p| p[0] == c) {
            out.push(p[1]);
        } else {
            match c {
                'ß' => out.push_str("ss"),
                'æ' => out.push_str("ae"),
                'œ' => out.push_str("oe"),
                'ð' => out.push('d'),
                'þ' => out.push_str("th"),
                _ => out.push(c),
            }
        }
    }
    out
}

/// Splits `s` at ` and ` (any case) outside braces.
fn split_and(s: &str) -> Vec<&str> {
    let b = s.as_bytes();
    let mut out = vec![];
    let mut depth = 0;
    let mut start = 0;
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'{' => depth += 1,
            b'}' => depth -= 1,
            c if depth == 0 && c.is_ascii_whitespace() && i + 5 <= b.len() && b[i + 1..i + 4].eq_ignore_ascii_case(b"and") && b[i + 4].is_ascii_whitespace() => {
                out.push(s[start..i].trim());
                i += 4;
                start = i;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    out.push(s[start..].trim());
    out.into_iter().filter(|x| !x.is_empty()).collect()
}

/// The surnames of a name list (`Vaswani, Ashish and Noam Shazeer` is `Vaswani`, `Shazeer`);
/// `others` is `None` (BibTeX's "et al.").
pub fn surnames(field: &str) -> Vec<Option<String>> {
    split_and(field).into_iter().map(|n| {
        if n == "others" {
            return None;
        }
        // `von Last, Jr, First` or `First von Last`: the part before the first comma, or the last word.
        let b = n.as_bytes();
        let mut depth = 0;
        let mut comma = None;
        let mut last_space = None;
        for (i, &c) in b.iter().enumerate() {
            match c {
                b'{' => depth += 1,
                b'}' => depth -= 1,
                b',' if depth == 0 && comma.is_none() => comma = Some(i),
                c if depth == 0 && c.is_ascii_whitespace() => last_space = Some(i),
                _ => {}
            }
        }
        let last = match (comma, last_space) {
            (Some(c), _) => &n[..c],
            (None, Some(s)) => &n[s + 1..],
            (None, None) => n,
        };
        Some(plain(last.trim()))
    }).collect()
}

/// `Vaswani`, `Vaswani and Shazeer`, `Vaswani et al.`.
#[cfg(test)]
pub fn short_authors(field: &str) -> String {
    short_of(&surnames(field))
}

fn short_of(names: &[Option<String>]) -> String {
    match names {
        [] => String::new(),
        [Some(a)] => a.clone(),
        [Some(a), Some(b)] => format!("{a} and {b}"),
        [Some(a), ..] => format!("{a} et al."),
        [None, ..] => String::new(),
    }
}

/// The year of an entry: `year`, or the start of `date`.
pub fn year_of(get: &dyn Fn(&str) -> Option<String>) -> String {
    get("year").or_else(|| get("date").map(|d| d.chars().take(4).collect())).map(|y| plain(&y)).unwrap_or_default()
}

/// A field of `e`, inherited as biblatex and BibTeX do when `e` has none: from its `xdata` entries,
/// then its `crossref` parent (whose `title` is the child's `booktitle`).
pub fn field<'a>(e: &'a Entry, name: &str, lookup: &dyn Fn(&str) -> Option<&'a Entry>) -> Option<String> {
    field_depth(e, name, lookup, 0)
}

fn field_depth<'a>(e: &'a Entry, name: &str, lookup: &dyn Fn(&str) -> Option<&'a Entry>, depth: u8) -> Option<String> {
    if let Some(v) = e.get(name) {
        return Some(v.to_string());
    }
    if depth > 4 {
        return None;
    }
    for x in e.get("xdata").into_iter().flat_map(|x| x.split(',')) {
        if let Some(v) = lookup(x.trim()).and_then(|p| field_depth(p, name, lookup, depth + 1)) {
            return Some(v);
        }
    }
    let parent = lookup(e.get("crossref")?.trim())?;
    let from = match (name, parent.ty.as_str()) {
        ("booktitle", "proceedings" | "book" | "collection" | "mvbook" | "mvproceedings" | "mvcollection") if parent.get("booktitle").is_none() => "title",
        ("maintitle", _) if parent.get("maintitle").is_none() => "title",
        _ => name,
    };
    field_depth(parent, from, lookup, depth + 1)
}

fn item<'a>(e: &'a Entry, i: usize, lookup: &dyn Fn(&str) -> Option<&'a Entry>) -> Item {
    let get = |n: &str| field(e, n, lookup);
    let names: Vec<Option<String>> = get("author").or_else(|| get("editor")).map(|a| surnames(&a)).unwrap_or_default();
    let who = short_of(&names);
    let year = year_of(&get);
    let title = get("title").map(|t| plain(&t)).unwrap_or_default();
    let head = [who.as_str(), year.as_str()].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join(" ");
    let detail = [head.as_str(), title.as_str()].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join(" · ");
    let names: Vec<&str> = names.iter().flatten().map(String::as_str).collect();
    let search = fold(&format!("{} {} {year} {title}", e.key, names.join(" ")));
    Item { key: e.key.clone(), entry: i, detail, search }
}

/// The entry as Markdown: authors, title, venue, year, DOI and URL as links.
pub fn markdown<'a>(e: &'a Entry, lookup: &dyn Fn(&str) -> Option<&'a Entry>) -> String {
    let get = |n: &str| field(e, n, lookup).map(|v| plain(&v)).filter(|v| !v.is_empty());
    let mut out = vec![];
    let authors: Option<String> = field(e, "author", lookup).or_else(|| field(e, "editor", lookup)).map(|a| {
        let names: Vec<String> = split_and(&a).into_iter().map(|n| if n == "others" { "et al.".to_string() } else { md_escape(&display_name(n)) }).collect();
        names.join(", ")
    });
    if let Some(a) = authors {
        out.push(a);
    }
    if let Some(t) = get("title") {
        out.push(format!("**{}**", md_escape(&t)));
    }
    let venue = ["journaltitle", "journal", "booktitle", "publisher", "school", "institution", "howpublished", "eprinttype"].iter().find_map(|f| get(f));
    let mut line = vec![];
    if let Some(v) = venue {
        line.push(format!("*{}*", md_escape(&v)));
    }
    for f in ["volume", "number", "pages"] {
        if let Some(v) = get(f).map(|v| md_escape(&v)) {
            line.push(match f {
                "volume" => v,
                "number" => format!("({v})"),
                _ => format!("pp. {v}"),
            });
        }
    }
    let year = year_of(&|n: &str| field(e, n, lookup));
    if !year.is_empty() {
        line.push(year);
    }
    if !line.is_empty() {
        out.push(line.join(" "));
    }
    let mut links = vec![];
    if let Some(d) = field(e, "doi", lookup).map(|d| d.trim().trim_start_matches("https://doi.org/").trim_start_matches("http://dx.doi.org/").to_string()).filter(|d| !d.is_empty()) {
        links.push(format!("[doi:{}](https://doi.org/{})", md_escape(&d), url_escape(&d)));
    }
    if let Some(u) = field(e, "url", lookup).filter(|u| u.starts_with("http")) {
        links.push(format!("<{}>", url_escape(u.trim())));
    }
    if let (Some(p), Some(id)) = (field(e, "eprinttype", lookup).or_else(|| field(e, "archiveprefix", lookup)), field(e, "eprint", lookup)) {
        if p.eq_ignore_ascii_case("arxiv") {
            links.push(format!("[arXiv:{}](https://arxiv.org/abs/{})", md_escape(&id), url_escape(&id)));
        }
    }
    if !links.is_empty() {
        out.push(links.join(" · "));
    }
    out.join("\n\n")
}

/// `Vaswani, Ashish` and `Ashish Vaswani` as `Ashish Vaswani`.
fn display_name(n: &str) -> String {
    let b = n.as_bytes();
    let mut depth = 0;
    let commas: Vec<usize> = b.iter().enumerate().filter_map(|(i, &c)| {
        match c {
            b'{' => depth += 1,
            b'}' => depth -= 1,
            b',' if depth == 0 => return Some(i),
            _ => {}
        }
        None
    }).collect();
    let s = match commas.as_slice() {
        [c] => format!("{} {}", n[c + 1..].trim(), n[..*c].trim()),
        [c, d, ..] => format!("{} {}, {}", n[d + 1..].trim(), n[..*c].trim(), n[c + 1..*d].trim()),
        _ => n.to_string(),
    };
    plain(&s)
}

/// `s` as Markdown text: no character of it starts emphasis, code, a link or HTML.
fn md_escape(s: &str) -> String {
    s.chars().flat_map(|c| if matches!(c, '*' | '_' | '[' | ']' | '(' | ')' | '`' | '<' | '>' | '\\') { vec!['\\', c] } else { vec![c] }).collect()
}

/// `s` as the target of a Markdown link (`(…)` or `<…>`): blanks and the characters that could
/// end it percent-encoded.
fn url_escape(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_whitespace() || "<>()[]`\"\\".contains(c) { format!("%{:02X}", c as u32) } else { c.to_string() }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accents_become_letters() {
        assert_eq!(plain("{\\\"O}zt{\\\"u}rk"), "Öztürk");
        assert_eq!(plain("\\'{E}tale"), "Étale");
        assert_eq!(plain("Erd\\H{o}s and Ho\\v{r}ava, \\c{C}a\\u{g}lar, Pe\\~na, M\\o ller, Stra\\ss e"), "Erdős and Hořava, Çağlar, Peña, Møller, Straße");
        assert_eq!(plain("Na\\\"{\\i}ve {T}he {GPU} -- 2nd ed.~\\emph{x}"), "Naïve The GPU – 2nd ed. x");
        assert_eq!(plain("\\v{s}\\'{\\i}"), "ší");
        assert_eq!(fold("Hořava Ø"), "horava o");
        assert_eq!(fold("Öztürk"), "ozturk");
    }

    #[test]
    fn markdown_from_an_untrusted_database_makes_no_links() {
        let p = Parsed::new("@misc{k, author = {Evil [a](javascript:x)}, url = {http://x> [a](javascript:x) <}, eprinttype = {arxiv}, eprint = {1](javascript:x)}}\n");
        let md = markdown(&p.bib.entries[0], &|_| None);
        assert!(!md.contains("](javascript") && !md.contains("> ["), "{md}");
    }

    #[test]
    fn names() {
        assert_eq!(short_authors("Vaswani, Ashish and Shazeer, Noam and Parmar, Niki"), "Vaswani et al.");
        assert_eq!(short_authors("Ashish Vaswani and {Google Research}"), "Vaswani and Google Research");
        assert_eq!(short_authors("Knuth, Donald E."), "Knuth");
        assert_eq!(short_authors("A. Smith and others"), "Smith et al.");
        assert_eq!(display_name("van der Waals, Jr., J."), "J. van der Waals, Jr.");
    }

    const BIB: &str = r#"
@string{nips = "Advances in Neural Information Processing Systems"}
@comment{jabref-meta: databaseType:bibtex;}
Free text with an address me@example.org is a comment.
@inproceedings{vaswani2017attention,
  title = {Attention Is All You Need},
  author = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki},
  booktitle = nips # " 30",
  year = 2017, doi = {10.5555/3295222.3295349},
}
@article(ozturk,
  author = "{\"O}zt{\"u}rk, Ay{\c{s}}e",
  title = "A {\"U}ber Study", journal = {J}, month = jan, year = {2020})
@inproceedings{child, title = {Child}, crossref = {parent}, author = {Lee, K.}}
@proceedings{parent, title = {Proceedings of the Parent}, year = {2019}}
"#;

    #[test]
    fn parses_strings_concatenation_and_crossref() {
        let p = Parsed::new(BIB);
        assert!(p.bib.errors.is_empty(), "{:?}", p.bib.errors);
        let keys: Vec<&str> = p.bib.entries.iter().map(|e| e.key.as_str()).collect();
        assert_eq!(keys, ["vaswani2017attention", "ozturk", "child", "parent"]);
        let v = &p.bib.entries[0];
        assert_eq!(v.get("booktitle"), Some("Advances in Neural Information Processing Systems 30"));
        assert_eq!(&BIB[v.key_span.clone()], "vaswani2017attention");
        assert_eq!(p.items[0].detail, "Vaswani et al. 2017 · Attention Is All You Need");
        assert!(p.items[1].search.contains("ozturk"));
        assert_eq!(p.bib.entries[1].get("month"), Some("January"));
        let by: HashMap<&str, &Entry> = p.bib.entries.iter().map(|e| (e.key.as_str(), e)).collect();
        let look = |k: &str| by.get(k).copied();
        assert_eq!(field(&p.bib.entries[2], "booktitle", &look).as_deref(), Some("Proceedings of the Parent"));
        assert_eq!(p.items[2].detail, "Lee 2019 · Child");
        let md = markdown(&p.bib.entries[0], &look);
        assert!(md.contains("Ashish Vaswani, Noam Shazeer, Niki Parmar"), "{md}");
        assert!(md.contains("[doi:10.5555/3295222.3295349](https://doi.org/10.5555/3295222.3295349)"), "{md}");
        assert!(md.contains("*Advances in Neural Information Processing Systems 30*"), "{md}");
        assert!(markdown(&p.bib.entries[1], &look).contains("Ayşe Öztürk"));
    }

    #[test]
    fn a_broken_entry_costs_only_itself() {
        let mut text = String::new();
        for i in 0..2000 {
            if i == 1733 {
                text.push_str(&format!("@article{{k{i},\n  title = {{Unbalanced {{brace}},\n  year = {{2001}},\n}}\n\n"));
            } else {
                text.push_str(&format!("@article{{k{i},\n  title = {{Title {i}}},\n  year = {{2001}},\n}}\n\n"));
            }
        }
        let p = Parsed::new(&text);
        let missing: Vec<String> = (0..2000).map(|i| format!("k{i}")).filter(|k| !p.bib.entries.iter().any(|e| &e.key == k)).collect();
        assert_eq!(missing, Vec::<String>::new(), "{:?}", p.bib.errors);
        assert_eq!(p.bib.entries.len(), 2000);
        assert_eq!(p.bib.errors.len(), 1, "{:?}", p.bib.errors);
        let line = text[..p.bib.errors[0].0.start].matches('\n').count();
        let entry_line = text.find("@article{k1733,").map(|i| text[..i].matches('\n').count()).unwrap();
        assert!(line >= entry_line && line <= entry_line + 3, "{line} {entry_line}");
        assert_eq!(p.bib.entries[1734].get("title"), Some("Title 1734"));
        // Other damage: a missing comma, a missing `=`, an entry without key, an unclosed last entry.
        let bad = "@article{a, title = {A} year = {1}}\n@article{b, title {B}}\n@article{, title={C}}\n@article{d, title={D}}\n@article{e, title = {E}";
        let p = Parsed::new(bad);
        let keys: Vec<&str> = p.bib.entries.iter().map(|e| e.key.as_str()).collect();
        assert_eq!(keys, ["a", "b", "d", "e"]);
        assert_eq!(p.bib.errors.len(), 4, "{:?}", p.bib.errors);
        assert_eq!(p.bib.entries[0].get("title"), Some("A"));
        assert_eq!(p.bib.entries[2].get("title"), Some("D"));
        // BibTeX reads the entries in a `@comment` group (biber does not): the union is read.
        let p = Parsed::new("@comment{old @article{nope, title={x}} }\n@Comment{jabref-meta: x;}\n");
        assert_eq!(p.bib.entries.iter().map(|e| e.key.as_str()).collect::<Vec<_>>(), ["nope"]);
        // A long line of entry heads parses in linear time.
        let t = "@a{".repeat(300_000);
        let t0 = std::time::Instant::now();
        Parsed::new(&t);
        assert!(t0.elapsed().as_secs_f64() < 2.0, "{:?}", t0.elapsed());
    }

    #[test]
    fn an_edit_after_an_error_parses_little_again() {
        let mut text = String::new();
        for i in 0..2000 {
            let title = if i == 3 { "{Unbalanced {brace}".to_string() } else { format!("{{Title {i}}}") };
            text.push_str(&format!("@article{{k{i},\n  title = {title},\n  year = {{2001}},\n}}\n\n"));
        }
        let mut p = Parsed::new(&text);
        assert_eq!(p.bib.errors.len(), 1);
        // In an entry far after the error, then in that entry once it has an error of its own.
        let at = text.find("Title 1900").unwrap();
        for ins in ["x", "{"] {
            text.insert_str(at, ins);
            let n = p.edit(&text, at, 0, ins.len());
            assert!(n < 2000, "{ins}: {n} bytes parsed again");
            assert_eq!(p.bib.entries, Parsed::new(&text).bib.entries);
        }
        // Every entry broken, on one line: the walk back stops early, and the result is the same.
        let mut text = "@a(k, t={x".repeat(20_000);
        let mut p = Parsed::new(&text);
        let at = text.len() / 2;
        text.insert(at, 'z');
        let t0 = std::time::Instant::now();
        p.edit(&text, at, 0, 1);
        assert!(t0.elapsed().as_secs_f64() < 0.5, "{:?}", t0.elapsed());
        assert_eq!((p.bib.entries, p.bib.errors), (Parsed::new(&text).bib.entries, Parsed::new(&text).bib.errors));
    }

    #[test]
    fn edits_parse_what_they_touch_as_a_whole_parse_would() {
        let mut text = String::from("@string{j = {Journal}}\n");
        for i in 0..300 {
            // Some inherit from an entry after them, whose edits change their items.
            let parent = if i % 10 == 0 { format!(" crossref = {{k{}}},", i + 3) } else { format!(" year = {{{}}},", 2000 + i) };
            text.push_str(&format!("@article{{k{i},\n  title = {{Title {i}}}, journal = j,\n {parent}\n}}\n\n"));
        }
        let mut p = Parsed::new(&text);
        let mut seed: u64 = std::env::var("SEED").ok().and_then(|s| s.parse().ok()).unwrap_or(12345);
        let mut rnd = |n: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as usize % n.max(1)
        };
        for step in 0..std::env::var("STEPS").ok().and_then(|s| s.parse().ok()).unwrap_or(600) {
            let at = rnd(text.len());
            let at = (0..=at).rev().find(|&i| text.is_char_boundary(i)).unwrap();
            let del = if rnd(3) == 0 { rnd(20).min(text.len() - at) } else { 0 };
            let del = (0..=del).rev().find(|&d| text.is_char_boundary(at + d)).unwrap();
            let ins = ["{", "}", ",", "x", "@article{n", "\n@misc{m, title={T}}\n", "%", "\n", "\"", "=", "", "Ç", "@é{k"][rnd(13)];
            text.replace_range(at..at + del, ins);
            p.edit(&text, at, del, ins.len());
            let full = Parsed::new(&text);
            if p.bib.entries != full.bib.entries {
                let k = p.bib.entries.iter().zip(&full.bib.entries).position(|(x, y)| x != y).unwrap_or(p.bib.entries.len().min(full.bib.entries.len()));
                panic!("step {step}: {ins:?} at {at} del {del}\n{:?}\n{:?}\n{:?}\ntext {:?}", &p.bib.entries[k.saturating_sub(1)..(k + 3).min(p.bib.entries.len())], &full.bib.entries[k.saturating_sub(1)..(k + 3).min(full.bib.entries.len())], "", &text[full.bib.entries.get(k).map_or(0, |e| e.span.start.saturating_sub(100))..][..400.min(text.len() - full.bib.entries.get(k).map_or(0, |e| e.span.start.saturating_sub(100)))]);
            }
            if p.bib.errors != full.bib.errors {
                let d = full.bib.errors.iter().find(|e| !p.bib.errors.contains(e)).or(p.bib.errors.iter().find(|e| !full.bib.errors.contains(e))).unwrap().0.start;
                let near: Vec<_> = full.bib.entries.iter().filter(|e| e.span.end + 300 > d && e.span.start < d + 300).map(|e| (&e.key, &e.span)).collect();
                panic!("step {step}: {ins:?} at {at} del {del} diff at {d}\n{near:?}\n{:?}", &text[d.saturating_sub(250)..(d + 80).min(text.len())]);
            }
            assert_eq!(p.items.iter().map(|i| (&i.key, i.entry, &i.detail)).collect::<Vec<_>>(), full.items.iter().map(|i| (&i.key, i.entry, &i.detail)).collect::<Vec<_>>(), "step {step}");
        }
    }

    #[test]
    fn bbl_keys() {
        let bbl = "\\begin{thebibliography}{10}\n\\bibitem[Vaswani et~al.(2017)]{vaswani2017}\nA.~Vaswani.\n\\newblock Attention.\n\n\\bibitem{b2}\nB.\n\n\\bibitem[C(2020)]%\n  {c3}\nC.\n\\end{thebibliography}\n";
        let p = Parsed::from_bbl(bbl);
        assert_eq!(p.items.iter().map(|i| i.key.as_str()).collect::<Vec<_>>(), ["vaswani2017", "b2", "c3"]);
        let biber = "\\entry{smith}{article}{}\n\\name{author}{1}{}{}\n\\endentry\n";
        assert_eq!(Parsed::from_bbl(biber).items[0].key, "smith");
    }
}

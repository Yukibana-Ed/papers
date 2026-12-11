//! A tolerant TeX tokenizer whose category codes the analyzer may change between tokens.
//!
//! It follows TeX's reading rules (TeXbook ch. 7–8) for the parts that matter to an editor:
//! control words end at the first non-letter, a control word swallows the spaces after it,
//! `%` starts a comment, an empty line is `\par`, `^^` notation is not decoded.

use std::ops::Range;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Cat {
    Escape,
    BeginGroup,
    EndGroup,
    MathShift,
    AlignTab,
    EndLine,
    Param,
    Superscript,
    Subscript,
    Ignored,
    Space,
    Letter,
    Other,
    Active,
    Comment,
    Invalid,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Tok {
    /// A control sequence, without its escape character.
    Cs(String),
    Char(char, Cat),
    /// An empty line, read as `\par`.
    Par,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Token {
    pub tok: Tok,
    pub span: Range<usize>,
}

impl Token {
    pub fn is_cs(&self, name: &str) -> bool {
        matches!(&self.tok, Tok::Cs(n) if n == name)
    }
    pub fn is_char(&self, c: char) -> bool {
        matches!(&self.tok, Tok::Char(d, _) if *d == c)
    }
    pub fn cat(&self) -> Option<Cat> {
        match &self.tok {
            Tok::Char(_, c) => Some(*c),
            _ => None,
        }
    }
}

/// The category code table. Above U+007F, letters are letters and the rest is other, as in LuaTeX and
/// XeTeX (pdfTeX reads those bytes as active characters: a name that holds one is engine-dependent).
#[derive(Clone, PartialEq)]
pub struct Catcodes {
    ascii: [Cat; 128],
}

impl Catcodes {
    /// The table in force in a LaTeX document body (`@` is other).
    pub fn latex() -> Self {
        let mut ascii = [Cat::Other; 128];
        for c in b'a'..=b'z' {
            ascii[c as usize] = Cat::Letter;
        }
        for c in b'A'..=b'Z' {
            ascii[c as usize] = Cat::Letter;
        }
        ascii[b'\\' as usize] = Cat::Escape;
        ascii[b'{' as usize] = Cat::BeginGroup;
        ascii[b'}' as usize] = Cat::EndGroup;
        ascii[b'$' as usize] = Cat::MathShift;
        ascii[b'&' as usize] = Cat::AlignTab;
        ascii[b'\n' as usize] = Cat::EndLine;
        ascii[b'\r' as usize] = Cat::EndLine;
        ascii[b'#' as usize] = Cat::Param;
        ascii[b'^' as usize] = Cat::Superscript;
        ascii[b'_' as usize] = Cat::Subscript;
        ascii[0] = Cat::Ignored;
        ascii[b' ' as usize] = Cat::Space;
        ascii[b'\t' as usize] = Cat::Space;
        ascii[b'~' as usize] = Cat::Active;
        ascii[b'%' as usize] = Cat::Comment;
        ascii[127] = Cat::Invalid;
        Catcodes { ascii }
    }
    /// The table with TeX's category code numbers for characters 0 to 127 (missing ones as in `latex`).
    pub fn from_codes(codes: &[u8]) -> Self {
        const CATS: [Cat; 16] = [
            Cat::Escape, Cat::BeginGroup, Cat::EndGroup, Cat::MathShift, Cat::AlignTab, Cat::EndLine, Cat::Param, Cat::Superscript,
            Cat::Subscript, Cat::Ignored, Cat::Space, Cat::Letter, Cat::Other, Cat::Active, Cat::Comment, Cat::Invalid,
        ];
        let mut t = Self::latex();
        for (i, c) in codes.iter().take(128).enumerate() {
            // A line of the file ends in "\n" here; TeX reads it as its end-of-line character (13).
            if i == b'\n' as usize {
                continue;
            }
            if let Some(cat) = CATS.get(*c as usize) {
                t.ascii[i] = *cat;
            }
        }
        t
    }
    pub fn get(&self, c: char) -> Cat {
        if (c as u32) < 128 {
            self.ascii[c as usize]
        } else if c.is_alphabetic() {
            Cat::Letter
        } else {
            Cat::Other
        }
    }
    pub fn set(&mut self, c: char, cat: Cat) {
        if (c as u32) < 128 {
            self.ascii[c as usize] = cat;
        }
    }
}

#[derive(PartialEq, Clone, Copy, Debug)]
pub enum LineState {
    NewLine,
    MidLine,
    SkipBlanks,
}

/// Reads tokens one at a time from `src`; `cat` may be changed between calls.
pub struct Lexer<'a> {
    pub src: &'a str,
    pub pos: usize,
    pub cat: Catcodes,
    state: LineState,
}

impl<'a> Lexer<'a> {
    pub fn new(src: &'a str) -> Self {
        Lexer { src, pos: 0, cat: Catcodes::latex(), state: LineState::NewLine }
    }

    /// A lexer that continues in `src` at `pos`, as one that had read up to there in `state`.
    pub fn resume(src: &'a str, pos: usize, state: LineState) -> Self {
        Lexer { src, pos, cat: Catcodes::latex(), state }
    }

    pub fn line_state(&self) -> LineState {
        self.state
    }

    /// At the first character of a line, with nothing of the line read.
    /// At the start of a line, skips the lines that are whole comments: TeX reads nothing from them
    /// and stays at the start of a line, so this changes nothing but where the next token is found.
    pub fn skip_comment_lines(&mut self) {
        while self.at_line_start() {
            match self.peek_char() {
                Some(c) if self.cat.get(c) == Cat::Comment => match self.src[self.pos..].find('\n') {
                    Some(i) => self.pos += i + 1,
                    None => self.pos = self.src.len(),
                },
                _ => break,
            }
        }
    }

    pub fn at_line_start(&self) -> bool {
        self.state == LineState::NewLine && (self.pos == 0 || self.src.as_bytes()[self.pos - 1] == b'\n')
    }

    fn peek_char(&self) -> Option<char> {
        self.src[self.pos..].chars().next()
    }

    /// The next token, or `None` at the end of the input.
    pub fn next(&mut self) -> Option<Token> {
        loop {
            let start = self.pos;
            let c = self.peek_char()?;
            let cat = self.cat.get(c);
            self.pos += c.len_utf8();
            match cat {
                Cat::Escape => {
                    let name_start = self.pos;
                    match self.peek_char() {
                        None => {}
                        Some(d) if self.cat.get(d) == Cat::Letter => {
                            while let Some(d) = self.peek_char() {
                                if self.cat.get(d) != Cat::Letter {
                                    break;
                                }
                                self.pos += d.len_utf8();
                            }
                            self.state = LineState::SkipBlanks;
                        }
                        Some(d) => {
                            self.pos += d.len_utf8();
                            if d == '\r' && self.peek_char() == Some('\n') {
                                self.pos += 1;
                            }
                            self.state = if self.cat.get(d) == Cat::Space { LineState::SkipBlanks } else { LineState::MidLine };
                        }
                    }
                    // A backslash that ends a line (or the file) names the end-of-line character, ^^M, which LaTeX
                    // defines as control space (assumed not redefined); so with a tab.
                    let name = match &self.src[name_start..self.pos] {
                        "\n" | "\r" | "\r\n" | "\t" | "" => " ".to_string(),
                        n => n.to_string(),
                    };
                    return Some(Token { tok: Tok::Cs(name), span: start..self.pos });
                }
                Cat::EndLine => {
                    // A line ends with CR LF as with LF alone: TeX reads lines, not characters.
                    if c == '\r' && self.peek_char() == Some('\n') {
                        self.pos += 1;
                    }
                    let prev = self.state;
                    self.state = LineState::NewLine;
                    match prev {
                        LineState::NewLine => return Some(Token { tok: Tok::Par, span: start..self.pos }),
                        LineState::MidLine => return Some(Token { tok: Tok::Char(' ', Cat::Space), span: start..self.pos }),
                        LineState::SkipBlanks => continue,
                    }
                }
                Cat::Space => {
                    if self.state == LineState::MidLine {
                        self.state = LineState::SkipBlanks;
                        return Some(Token { tok: Tok::Char(' ', Cat::Space), span: start..self.pos });
                    }
                    continue;
                }
                Cat::Comment => {
                    while let Some(d) = self.peek_char() {
                        if d == '\n' {
                            break;
                        }
                        self.pos += d.len_utf8();
                    }
                    // TeX drops the rest of the line, end of line included.
                    if self.peek_char() == Some('\n') {
                        self.pos += 1;
                    }
                    self.state = LineState::NewLine;
                    continue;
                }
                Cat::Ignored | Cat::Invalid => continue,
                _ => {
                    self.state = LineState::MidLine;
                    return Some(Token { tok: Tok::Char(c, cat), span: start..self.pos });
                }
            }
        }
    }

    /// Skips raw text up to and including `end`, returning the skipped range, as `verbatim` does.
    /// When `end` never comes, everything up to the end of the input is skipped.
    pub fn skip_raw_until(&mut self, end: &str) -> Range<usize> {
        let start = self.pos;
        match self.src[self.pos..].find(end) {
            Some(i) => {
                self.pos += i + end.len();
                self.state = LineState::MidLine;
                start..self.pos - end.len()
            }
            None => {
                self.pos = self.src.len();
                start..self.pos
            }
        }
    }

    /// Just after a `{`: skips raw text up to its matching `}`, returning the range inside the
    /// braces, as `\url` reads its argument (every character but braces is other: `%` and `#`
    /// are text). `None`, with nothing read, when the braces are not balanced in the rest of the
    /// input.
    pub fn skip_raw_group(&mut self) -> Option<Range<usize>> {
        let start = self.pos;
        let mut depth = 1;
        for (i, b) in self.src.as_bytes()[start..].iter().enumerate() {
            match b {
                b'{' => depth += 1,
                b'}' => depth -= 1,
                _ => continue,
            }
            if depth == 0 {
                self.pos = start + i + 1;
                self.state = LineState::MidLine;
                return Some(start..start + i);
            }
        }
        None
    }

    /// Skips raw text up to the next `delim` character on this line (`\verb|...|`).
    pub fn skip_raw_char(&mut self) -> Range<usize> {
        let start = self.pos;
        let Some(delim) = self.peek_char() else { return start..start };
        self.pos += delim.len_utf8();
        let rest = &self.src[self.pos..];
        let line_end = rest.find('\n').unwrap_or(rest.len());
        match rest[..line_end].find(delim) {
            Some(i) => self.pos += i + delim.len_utf8(),
            None => self.pos += line_end,
        }
        self.state = LineState::MidLine;
        start..self.pos
    }
}

/// The 0-based line of byte offset `pos`.
pub fn line_of(src: &str, pos: usize) -> usize {
    src[..pos.min(src.len())].bytes().filter(|b| *b == b'\n').count()
}

/// The last character boundary of `text` at or before byte `i`: a cut there never splits a
/// character. Any `i` is allowed (past the end gives the length).
pub fn floor(text: &str, i: usize) -> usize {
    let mut i = i.min(text.len());
    while !text.is_char_boundary(i) {
        i -= 1;
    }
    i
}

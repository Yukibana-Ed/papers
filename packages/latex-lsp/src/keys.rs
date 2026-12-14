//! Key=value lists: the keys a list holds, and the name nearest to one that is not known.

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
}

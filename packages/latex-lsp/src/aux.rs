//! The `.aux` of the last compile: the labels LaTeX defined (`\newlabel`), with number, page,
//! title and type, and the `.aux` files it reads in turn (`\@input{chapter.aux}`).

#[cfg(test)]
use std::collections::HashMap;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AuxLabel {
    pub number: String,
    pub page: String,
    pub title: String,
    /// What it labels, from cleveref (`[table]`) or hyperref's anchor (`table.2`): `table`.
    pub kind: String,
}

/// The braced groups at the start of `s`, in order (stopping at the first character that does
/// not open one), each without its braces.
#[cfg(test)]
fn groups(s: &str) -> Vec<&str> {
    let b = s.as_bytes();
    let mut out = vec![];
    let mut i = 0;
    while i < b.len() && b[i] == b'{' {
        let Some(z) = crate::labels::group_end(b, i, b'{', b'}') else { break };
        out.push(&s[i + 1..z]);
        i = z + 1;
    }
    out
}

/// The labels an `.aux` defines, and the `.aux` files it inputs.
#[cfg(test)]
pub fn parse(text: &str) -> (HashMap<String, AuxLabel>, Vec<String>) {
    let mut labels: HashMap<String, AuxLabel> = HashMap::new();
    let mut cref: HashMap<String, String> = HashMap::new();
    let mut inputs = vec![];
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("\\@input{") {
            inputs.push(rest.trim_end_matches('}').to_string());
            continue;
        }
        let Some(rest) = line.strip_prefix("\\newlabel") else { continue };
        let g = groups(rest);
        let (Some(name), Some(value)) = (g.first(), g.get(1)) else { continue };
        let v = groups(value);
        if let Some(n) = name.strip_suffix("@cref") {
            // `{[type][counter][prefix]number}`
            if let Some(t) = v.first().and_then(|x| x.strip_prefix('[')).and_then(|x| x.split(']').next()) {
                cref.insert(n.to_string(), t.to_string());
            }
            continue;
        }
        let anchor = v.get(3).copied().unwrap_or("");
        let kind = anchor.split('.').next().filter(|k| !k.is_empty() && !anchor.starts_with("Doc-Start")).unwrap_or("").to_string();
        labels.insert(name.to_string(), AuxLabel { number: v.first().unwrap_or(&"").to_string(), page: v.get(1).unwrap_or(&"").to_string(), title: v.get(2).unwrap_or(&"").to_string(), kind });
    }
    for (n, t) in cref {
        if let Some(l) = labels.get_mut(&n) {
            l.kind = t;
        }
    }
    (labels, inputs)
}

/// How a reference to it reads: `Table 2`, `Equation (3)`, `Section 2.1`, or the bare number.
pub fn display(l: &AuxLabel) -> String {
    let kind = l.kind.trim_start_matches("sub").trim_end_matches('*');
    let mut c = kind.chars();
    let word: String = c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default();
    match kind {
        "" => l.number.clone(),
        "equation" | "AMS" => format!("Equation ({})", l.number),
        _ => format!("{word} {}", l.number),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_hyperref_and_cleveref_labels() {
        let aux = "\\relax\n\\@input{ch2.aux}\n\\newlabel{tab:main}{{2}{5}{Main results}{table.caption.4}{}}\n\\newlabel{tab:main@cref}{{[table][2][]2}{[1][5][]5}}\n\\newlabel{eq:a}{{3}{1}{}{equation.0.3}{}}\n\\newlabel{plain}{{1.2}{4}}\n";
        let (l, inputs) = parse(aux);
        assert_eq!(inputs, vec!["ch2.aux"]);
        assert_eq!(display(&l["tab:main"]), "Table 2");
        assert_eq!(l["tab:main"].title, "Main results");
        assert_eq!(display(&l["eq:a"]), "Equation (3)");
        assert_eq!(display(&l["plain"]), "1.2");
    }
}

//! What the engine's rules say about a name: the signature of TeX parameter text, and whether a
//! document can write a name as it is.

use crate::sig::{Arg, Kind, Signature, Ty};

/// Signature of TeX parameter text such as `#1#2`, `[#1]#2`, `#1.#2\par`.
pub fn sig_from_params(params: &str) -> Signature {
    let mut args = Vec::new();
    let mut rest = params;
    // Text before #1 is a required prefix; we ignore it (rare).
    if let Some(i) = rest.find('#') {
        rest = &rest[i..];
    } else {
        return Signature::default();
    }
    while let Some(stripped) = rest.strip_prefix('#') {
        let digit_len = stripped.chars().next().map(|c| c.len_utf8()).unwrap_or(0);
        let after = &stripped[digit_len..];
        let next = after.find('#').unwrap_or(after.len());
        let delim = after[..next].trim();
        let kind = if delim.is_empty() { Kind::Mandatory } else { Kind::Until(delim.to_string()) };
        args.push(Arg { kind, ty: Ty::Unknown, long: false });
        rest = &after[next..];
    }
    Signature { args }
}

/// Is this a name a document can write without `\makeatletter` or `\ExplSyntaxOn`?
pub fn is_public(name: &str) -> bool {
    let mut it = name.chars();
    match (it.next(), it.next()) {
        (Some(c), None) => !c.is_alphabetic() || c.is_ascii_alphabetic(),
        _ => name.chars().all(|c| c.is_alphabetic()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parameter_texts_and_public_names() {
        let kinds = |p: &str| sig_from_params(p).args.into_iter().map(|a| a.kind.to_string()).collect::<Vec<_>>();
        assert_eq!(kinds("#1#2"), ["m", "m"]);
        assert_eq!(kinds("#1.#2\\par "), ["u{.}", "u{\\par}"]);
        assert!(kinds("").is_empty());
        assert!(is_public("section") && is_public("$") && !is_public("@tempa") && !is_public("seq_new:N"));
    }
}

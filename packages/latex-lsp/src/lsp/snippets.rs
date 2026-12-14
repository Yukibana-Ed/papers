//! What completion inserts where a definition does not say it: the arguments writers give the
//! commands whose signature the package data leaves open (`\section` reads its title through
//! `\@startsection`), and the bodies of the environments papers use. Snippets in LSP's syntax; an
//! environment's body is in the form of a mined one (`Server::env_body_with`): what follows
//! `\begin{name}`, each line that starts with a command on a line of its own (`\t\\cmd`), so that a
//! line whose command is not defined is left out.

/// Environments offered whole after a backslash (`\itemize`, `\beg`), with their bodies; an empty
/// body is the default one: the mandatory arguments and an empty line.
const ENVS: &[(&str, &str)] = &[
    ("itemize", "\n\t\\\\item $0\n"),
    ("enumerate", "\n\t\\\\item $0\n"),
    ("description", "\n\t\\\\item[$1] $0\n"),
    ("figure", FIGURE),
    ("figure*", FIGURE),
    ("table", TABLE),
    ("table*", TABLE),
    ("tabular", "{${1:lcr}}\n\t$0\n"),
    ("tabular*", "{${1:\\\\linewidth}}{${2:lcr}}\n\t$0\n"),
    ("tabularx", "{${1:\\\\linewidth}}{${2:lXr}}\n\t$0\n"),
    ("longtable", "{${1:lcr}}\n\t$0\n"),
    ("array", "{${1:lcr}}\n\t$0\n"),
    ("minipage", "{${1:0.5\\\\linewidth}}\n\t$0\n"),
    ("thebibliography", "{${1:99}}\n\t\\\\bibitem{$2} $0\n"),
    ("alignat", "{${1:2}}\n\t$0\n"),
    ("alignat*", "{${1:2}}\n\t$0\n"),
    ("cases", "\n\t$1 & $2 \\\\\\\\\n\t$0\n"),
    ("subfigure", "{${1:0.5\\\\linewidth}}\n\t\\\\centering\n\t\\\\includegraphics[width=\\\\linewidth]{$2}\n\t\\\\caption{$3}\n"),
    ("multicols", "{${1:2}}\n\t$0\n"),
    ("frame", "{$1}\n\t$0\n"),
    ("block", "{$1}\n\t$0\n"),
    ("alertblock", "{$1}\n\t$0\n"),
    ("exampleblock", "{$1}\n\t$0\n"),
    ("column", "{${1:0.5\\\\textwidth}}\n\t$0\n"),
    ("minted", "{${1:python}}\n\t$0\n"),
    ("abstract", ""),
    ("document", ""),
    ("center", ""),
    ("flushleft", ""),
    ("flushright", ""),
    ("quote", ""),
    ("quotation", ""),
    ("verse", ""),
    ("verbatim", ""),
    ("titlepage", ""),
    ("equation", ""),
    ("equation*", ""),
    ("align", ""),
    ("align*", ""),
    ("gather", ""),
    ("gather*", ""),
    ("multline", ""),
    ("multline*", ""),
    ("flalign", ""),
    ("flalign*", ""),
    ("split", ""),
    ("aligned", ""),
    ("gathered", ""),
    ("subequations", ""),
    ("matrix", ""),
    ("pmatrix", ""),
    ("bmatrix", ""),
    ("Bmatrix", ""),
    ("vmatrix", ""),
    ("Vmatrix", ""),
    ("smallmatrix", ""),
    ("displaymath", ""),
    ("eqnarray", ""),
    ("proof", ""),
    ("tikzpicture", ""),
    ("axis", ""),
    ("algorithm", ""),
    ("algorithmic", ""),
    ("lstlisting", ""),
    ("columns", ""),
];

const FIGURE: &str = "[${1:htbp}]\n\t\\\\centering\n\t\\\\includegraphics[width=${2:\\\\linewidth}]{$3}\n\t\\\\caption{$4}\n\t\\\\label{fig:$5}\n";
const TABLE: &str = "[${1:htbp}]\n\t\\\\centering\n\t\\\\caption{$2}\n\t\\\\label{tab:$3}\n\t\\\\begin{tabular}{${4:lcr}}\n\t\t$0\n\t\\\\end{tabular}\n";

/// Commands whose arguments the package data does not give (read by a delegate such as
/// `\@startsection`, or by a primitive such as `\mathaccent`), and `\includegraphics`, with the
/// width papers give it: what follows the name.
const COMMANDS: &[(&str, &str)] = &[
    ("part", "{$1}"),
    ("chapter", "{$1}"),
    ("section", "{$1}"),
    ("subsection", "{$1}"),
    ("subsubsection", "{$1}"),
    ("paragraph", "{$1}"),
    ("subparagraph", "{$1}"),
    ("caption", "{$1}"),
    ("end", "{$1}"),
    ("item", " "),
    ("includegraphics", "[width=${1:\\\\linewidth}]{$2}"),
    ("sqrt", "{$1}"),
    ("overline", "{$1}"),
    ("ensuremath", "{$1}"),
    ("mathrm", "{$1}"),
    ("mathbf", "{$1}"),
    ("mathit", "{$1}"),
    ("mathcal", "{$1}"),
    ("mathsf", "{$1}"),
    ("mathtt", "{$1}"),
    ("mathnormal", "{$1}"),
    ("mathbb", "{$1}"),
    ("mathfrak", "{$1}"),
    ("hat", "{$1}"),
    ("widehat", "{$1}"),
    ("bar", "{$1}"),
    ("vec", "{$1}"),
    ("tilde", "{$1}"),
    ("widetilde", "{$1}"),
    ("dot", "{$1}"),
    ("ddot", "{$1}"),
    ("check", "{$1}"),
    ("breve", "{$1}"),
    ("acute", "{$1}"),
    ("grave", "{$1}"),
    ("tfrac", "{$1}{$2}"),
    ("binom", "{$1}{$2}"),
    ("dbinom", "{$1}{$2}"),
    ("tbinom", "{$1}{$2}"),
    ("pmb", "{$1}"),
    ("intertext", "{$1}"),
    ("shortintertext", "{$1}"),
    ("phantom", "{$1}"),
    ("hphantom", "{$1}"),
    ("vphantom", "{$1}"),
    ("marginpar", "{$1}"),
    ("parbox", "{$1}{$2}"),
    ("rule", "{$1}{$2}"),
    ("subcaption", "{$1}"),
    ("subref", "{$1}"),
    ("enquote", "{$1}"),
    ("selectlanguage", "{$1}"),
    ("foreignlanguage", "{$1}{$2}"),
];

/// Whether `name` is an environment completion offers whole after a backslash.
pub fn is_offered(name: &str) -> bool {
    ENVS.iter().any(|(n, _)| *n == name)
}

/// The body of environment `name` (see the module's description), when it has one of its own.
pub fn env_body(name: &str) -> Option<&'static str> {
    ENVS.iter().find(|(n, b)| *n == name && !b.is_empty()).map(|(_, b)| *b)
}

/// What follows command `name` when a package or the kernel defines it, if not its signature's
/// mandatory arguments.
pub fn command_tail(name: &str) -> Option<&'static str> {
    COMMANDS.iter().find(|(n, _)| *n == name).map(|(_, t)| *t)
}

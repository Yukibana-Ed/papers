#!/usr/bin/env bash
# Whether TeX Live changed an engine of its current year since the sources upstream.json pins: TeX Live keeps fixing
# the programs of a year on its branch `branch<year>` after the release, and rebuilds them for a serious bug.
#
#   newer.sh <package> <work>
#
# <package> is the engine's folder in packages/ (pdftex-wasm, luatex-wasm, xetex-wasm). For the newest year of its
# upstream.json, when the head of that year's branch is not the pinned commit, the engine is built from the head with
# everything else of the year's entry kept (the date too), and its modules are compared with the ones of the
# released build of that entry: the sources may have changed only in other programs. Prints `key=value` lines for
# $GITHUB_OUTPUT: `year`, `head`, `time` (the head's date) and `changed` (true when the modules differ), and `next`
# when TeX Live's next year has a branch. Changes upstream.json in place (run it on a checkout that is thrown away).
# Needs what build.sh needs, and gh with a token that can read the repository's releases.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
package="$1"
work="$(mkdir -p "$2" && cd "$2" && pwd)"
here="$root/$package"
git_url="https://github.com/TeX-Live/texlive-source.git"

year="$(node -e 'console.log(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).years).sort().pop())' "$here/upstream.json")"
# shellcheck source=sources.sh
. "$root/pdftex-wasm/sources.sh"
echo "year=$year"
if git ls-remote --exit-code "$git_url" "refs/heads/branch$((year + 1))" >/dev/null; then
    echo "next=$((year + 1))"
fi

head="$(git ls-remote --exit-code "$git_url" "refs/heads/branch$year" | cut -f1)"
echo "head=$head"
if [ "$(field source.commit 2>/dev/null || true)" = "$head" ]; then
    echo "changed=false"
    exit 0
fi

# The released build of the year's entry.
tag="$package-$(field version)-yb.$(field build)"
gh release download "$tag" --pattern BUILDINFO.json --dir "$work/released" --clobber >&2

# The same entry, from the head of the branch, in a directory of the pinned sources' name, which is in the modules.
directory="$(field source.directory 2>/dev/null || echo "texlive-source-$(field source.commit)")"
mkdir -p "$work/head"
git -C "$work/head" init -q
git -C "$work/head" fetch -q --depth 1 "$git_url" "$head"
echo "time=$(git -C "$work/head" log -1 --format=%ct FETCH_HEAD)"
rm -rf "$work/head"
node -e '
const fs = require("fs");
const [file, year, git, commit, directory] = process.argv.slice(1);
const u = JSON.parse(fs.readFileSync(file, "utf8"));
u.years[year].source = { git, commit, directory };
fs.writeFileSync(file, JSON.stringify(u, null, 2) + "\n");
' "$here/upstream.json" "$year" "$git_url" "$head" "$directory"
"$here/build.sh" "$year" "$work/build" "$work/out" >&2

node -e '
const fs = require("fs");
const [released, built] = process.argv.slice(1).map(f => JSON.parse(fs.readFileSync(f, "utf8")).files);
const same = JSON.stringify(released) === JSON.stringify(built);
if (!same) console.error(JSON.stringify({ released, built }, null, 2));
console.log(`changed=${!same}`);
' "$work/released/BUILDINFO.json" "$work/out/BUILDINFO.json"

# The part of each engine's build.sh (here, ../luatex-wasm, ../xetex-wasm) that reads upstream.json and fetches TeX
# Live's sources of one year. Sourced, with `here` set to the engine's folder and `year` to the year to build.
#
# upstream.json has `emscripten` and, under `years`, one entry per TeX Live year: the engine's version that year,
# `build` (the number of our build of that version), `time` (the sources' date, which the build is dated by) and
# `source`, either TeX Live's release archive (`url`, `sha256`, `directory`) or a commit of TeX Live's sources
# (`git`, `commit`, and `directory` when it is not `texlive-source-<commit>`), for a year whose engines TeX Live rebuilt
# after its release. The directory's name is in the modules (the paths of the sources' assertions).

shopt -s inherit_errexit

# field <path>: the value at <path> (dot separated) of the year's entry; `emscripten` is the one of the whole file.
field() {
    node -e '
const [file, year, path] = process.argv.slice(1);
const u = JSON.parse(require("fs").readFileSync(file, "utf8"));
const entry = path === "emscripten" ? u : u.years[year];
if (entry === undefined) { console.error(`upstream.json has no year ${year}`); process.exit(1); }
const v = path.split(".").reduce((o, k) => (o === undefined ? undefined : o[k]), entry);
if (v === undefined) process.exit(2);
console.log(typeof v === "object" ? JSON.stringify(v) : v);
' "$here/upstream.json" "$year" "$1"
}

# The year's entry, as it goes into BUILDINFO.json.
entry() { node -e 'const u = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(JSON.stringify({ year: Number(process.argv[2]), emscripten: u.emscripten, ...u.years[process.argv[2]] }))' "$here/upstream.json" "$year"; }

# sources <work>: TeX Live's sources of the year, checked, in a directory of <work> that the function prints. Files
# from a commit all get the sources' date, so that the build sees none of autotools' inputs newer than its outputs.
sources() {
    local work="$1" url commit dir archive
    # A work directory is one year's: the build's paths, which are in the modules, do not name the year.
    if [ -f "$work/year" ] && [ "$(cat "$work/year")" != "$year" ]; then
        echo "$work holds the build of $(cat "$work/year"), not of $year" >&2
        return 1
    fi
    echo "$year" >"$work/year"
    if url="$(field source.url)"; then
        archive="$work/$(basename "$url")"
        if [ ! -f "$archive" ]; then
            curl -fsSL --retry 3 -o "$archive.part" "$url"
            mv "$archive.part" "$archive"
        fi
        echo "$(field source.sha256)  $archive" | sha256sum -c - >&2
        dir="$work/$(field source.directory)"
        if [ ! -f "$dir/.patched" ]; then
            rm -rf "$dir"
            tar -xJf "$archive" -C "$work"
        fi
    else
        commit="$(field source.commit)"
        dir="$work/$(field source.directory || echo "texlive-source-$commit")"
        if [ ! -f "$dir/.patched" ]; then
            rm -rf "$dir"
            mkdir -p "$dir"
            git -C "$dir" init -q
            git -C "$dir" fetch -q --depth 1 "$(field source.git)" "$commit"
            git -C "$dir" -c advice.detachedHead=false checkout -q FETCH_HEAD
            [ "$(git -C "$dir" rev-parse HEAD)" = "$commit" ]
            rm -rf "$dir/.git"
            find "$dir" -exec touch -h -d "@$(field time)" {} +
        fi
    fi
    echo "$dir"
}

# patches_of <folder>: the engine's patches for the year: patches/0*.patch, where patches/<year>/ may hold its own
# version of one that does not apply to that year's sources.
patches_of() {
    local p
    for p in "$1"/patches/0*.patch; do
        if [ -f "$1/patches/$year/$(basename "$p")" ]; then echo "$1/patches/$year/$(basename "$p")"; else echo "$p"; fi
    done
}

#!/usr/bin/env bash
# Builds LuaHBTeX as a WebAssembly module whose run can pause and go on, from TeX Live's sources (the archive
# upstream.json pins) with patches/ and the kpathsea patch of ../pdftex-wasm applied, and packs it as an npm package.
#
#   build.sh <year> <work> <out>
#
# <work> is a directory for one year's sources, tools and build, kept between runs (a step whose result is there is
# not repeated); the paths in it are in the modules, so they are the same for every year. <out> receives luatex-wasm-<version>-yb.<build>.tgz and BUILDINFO.json. Needs a C and C++ compiler
# and make (TeX Live's own build makes its tools natively), git, node, python3 (emsdk), curl, patch and xz. Linux only.
# Run by .github/workflows/luatex-wasm.yml.
#
# Unlike pdfTeX's recipe, which compiles a list of files, this one lets TeX Live's own build make the libraries for
# WebAssembly (LuaTeX is Lua, HarfBuzz, MetaPost and more, each with a build of its own) and links them itself.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
shared="$here/../pdftex-wasm"
year="$1"
work="$(mkdir -p "$2" && cd "$2" && pwd)"
out="$(mkdir -p "$3" && cd "$3" && pwd)"
# shellcheck source=../pdftex-wasm/sources.sh
. "$shared/sources.sh"

version="$(field version)"
build="$(field build)"
export SOURCE_DATE_EPOCH="$(field time)"
name="luatex-wasm-$version-yb.$build"
jobs="$(nproc)"

# The sources: TeX Live's of the year, with the patches and inc.h.
mapfile -t own < <(patches_of "$here")
patches=("$shared/patches/0002-kpathsea-asks-the-host.patch" "${own[@]}")
stamp() { cat "${patches[@]}" "$shared/src/inc.h" | sha256sum; }
S="$(sources "$work")"
if [ ! -f "$S/.patched" ]; then
    for p in "${patches[@]}"; do
        patch -d "$S" -p1 --no-backup-if-mismatch <"$p"
    done
    cp "$shared/src/inc.h" "$S/texk/web2c/luatexdir/inc.h"
    stamp >"$S/.patched"
fi
if [ "$(stamp)" != "$(cat "$S/.patched")" ]; then
    echo "the patches changed since $S was made: remove it" >&2
    exit 1
fi

# The tools of TeX Live's build that run during it (ctangle makes MetaPost's C; tangle, tie and otangle are asked
# for by web2c's configure when cross-compiling, whatever the engines), natively: web2c with none of its engines is its configuration, kpathsea, and those tools.
others="$(printf -- '--disable-%s ' tex mf mf-nowin pdftex luatex luajittex luajithbtex mfluajit mfluajit-nowin mflua mflua-nowin xetex mp pmp upmp ptex eptex uptex euptex aleph hitex)"
N="$work/native"
if [ ! -x "$N/texk/web2c/otangle" ]; then
    mkdir -p "$N"
    # shellcheck disable=SC2086
    (
        cd "$N" &&
            "$S/configure" --disable-all-pkgs --enable-web2c $others --disable-luahbtex --disable-synctex --disable-native-texlive-build --without-x \
                --disable-shared --enable-static >configure.log 2>&1 &&
            make -j"$jobs" >make.log 2>&1 &&
            make -C texk/web2c -j"$jobs" tangle ctangle tie otangle >>make.log 2>&1
    ) || {
        tail -n 40 "$N/make.log" >&2
        exit 1
    }
fi
tools="$work/tools"
mkdir -p "$tools"
cp "$N/texk/web2c/tangle" "$N/texk/web2c/ctangle" "$N/texk/web2c/tie" "$N/texk/web2c/otangle" "$tools/"

# Emscripten, at the pinned version.
emsdk="$work/emsdk"
emscripten="$(field emscripten)"
if [ ! -f "$emsdk/upstream/emscripten/emscripten-version.txt" ] || [ "$(tr -d '"\n' <"$emsdk/upstream/emscripten/emscripten-version.txt")" != "$emscripten" ]; then
    rm -rf "$emsdk"
    git clone -q --depth 1 --branch "$emscripten" https://github.com/emscripten-core/emsdk.git "$emsdk"
    "$emsdk/emsdk" install "$emscripten" >/dev/null
    "$emsdk/emsdk" activate "$emscripten" >/dev/null
fi
# shellcheck disable=SC1091
source "$emsdk/emsdk_env.sh" >/dev/null 2>&1
export PATH="$tools:$PATH"

# TeX Live's build for WebAssembly, as far as the libraries LuaHBTeX is linked from. Paths of this machine are kept
# out of the objects. The programs of the build itself (kpsewhich, luahbtex with Emscripten's JavaScript) are not made.
W="$work/wasm"
# What LuaHBTeX is linked from, in the order of the link, of every year: a year's luahbtex is linked from the ones its
# Makefile names (luahbtex_LDADD). web2c's pplib library is there until 2020, HarfBuzz's subset library from 2026.
web2c_libs=(libluahbtexspecific.a libluatex.a libff.a libluamisc.a libluasocket.a libluaffi.a libluapplib.a libluaharfbuzz.a libluaharfbuzzsubset.a libmplibcore.a
    lib/lib.a libmputil.a libunilib.a libmd5.a)
# linked <paths...>: those of the paths whose file name luahbtex_LDADD of the configured web2c names (a libtool library
# by the name of its archive).
linked() {
    local named p
    named=" $(make -s --no-print-directory -C "$W/texk/web2c" -f Makefile -f <(printf 'named:\n\t@echo $(luahbtex_LDADD)\n') named | tr ' ' '\n' | sed 's,.*/,,; s,\.la$,.a,' | tr '\n' ' ') "
    for p in "$@"; do
        case "$named" in *" $(basename "$p") "*) echo "$p" ;; esac
    done
}
# Older years' configure scripts test for functions by calling them undeclared, and their C has implicit ints and
# conversions that today's Clang makes errors of: these stay warnings (which -w silences), as for the compilers of
# their time. Warnings do not change the code.
legacy="-Wno-error=implicit-function-declaration -Wno-error=implicit-int -Wno-error=int-conversion -Wno-error=incompatible-function-pointer-types"
flags="-O2 -w $legacy -sSUPPORT_LONGJMP=wasm -DINC_HOST -ffile-prefix-map=$work=."
# configure's scripts run with bash: zziplib of TeX Live 2020 to 2023 writes the sed script of its prefixed config
# header with echo, and the backslashes of "\\1" are octal escapes to dash's.
export CONFIG_SHELL=/bin/bash
if [ ! -f "$W/texk/web2c/libluatex.a" ]; then
    mkdir -p "$W"
    # shellcheck disable=SC2086
    (
        cd "$W" &&
            emconfigure "$S/configure" --host=wasm32-unknown-emscripten --build="$("$S/build-aux/config.guess")" --disable-all-pkgs --enable-web2c $others --enable-luahbtex \
                --disable-synctex --disable-native-texlive-build --without-x --disable-shared --enable-static BUILDCC=gcc BUILDCXX=g++ CFLAGS="$flags" CXXFLAGS="$flags" \
                >configure.log 2>&1 &&
            # TeX Live's make configures every directory of libs and texk on entering it, also the ones it will not
            # build (LuaJIT's configure fails here). So only the ones LuaHBTeX is made of are configured, with the
            # command TeX Live's make would use, and built: each library after the ones it looks for. Of kpathsea only
            # the library is made (its programs do not link without the host), of web2c what is linked below.
            # libs/pplib is there from TeX Live 2021: before, pplib was a library of web2c.
            # Until TeX Live 2024, web2c's configure looks for harfbuzz only for LuaTeX (luatex, or the luatex53 of
            # earlier years), not LuaHBTeX: its variable says so (later years do not read it).
            for d in libs/zlib libs/libpng libs/zziplib libs/pplib libs/graphite2 libs/harfbuzz libs/lua53 texk/kpathsea texk/web2c; do
                [ -d "$S/$d" ] || continue
                mkdir -p "$d" && (cd "$d" && enable_luatex53=yes && export enable_luatex53 && eval "emmake $SHELL $(sed "s,auxdir/auxsub,$d,g" "$W/subsubdir-conf.cmd") --silent") >>configure.log 2>&1 || exit 1
                case "$d" in
                libs/*) emmake make -j"$jobs" -C "$d" >>make.log 2>&1 || exit 1 ;;
                texk/kpathsea) emmake make -j"$jobs" -C "$d" libkpathsea.la >>make.log 2>&1 || exit 1 ;;
                esac
            done &&
            # web2c's rules name the build's own tangle, ctangle and tie for the target as prerequisites though the
            # native ones run ("We depend on ctangleboot, even though we might not use it"): they are not made (-o),
            # since a program for the target does not link without the host.
            emmake make -j"$jobs" -o ctangleboot -o ctangle -o tangleboot -o tangle -o tie -C texk/web2c luatexdir/luahbtex-luatex.o mplibdir/luahbtex-lmplib.o \
                $(linked "${web2c_libs[@]}") >>make.log 2>&1
    ) || {
        tail -n 20 "$W/configure.log" >&2
        [ ! -f "$W/make.log" ] || tail -n 60 "$W/make.log" >&2
        exit 1
    }
fi

# The module: no JavaScript of its own, the host gives its imports (host.c and inc.c say which). Then write
# tracking, so that the host copies only the pages a run wrote.
O="$work/link"
rm -rf "$O"
mkdir -p "$O"
opt="-O2 -w -sSUPPORT_LONGJMP=wasm -ffile-prefix-map=$work=."
emcc $opt -I"$S/texk/web2c" -c -o "$O/inc.o" "$here/src/inc.c"
emcc $opt -c -o "$O/host.o" "$shared/src/host.c"
L="$W/texk/web2c"
mapfile -t libs < <(linked "$L/libluahbtexspecific.a" "$L/libluatex.a" "$L/libff.a" "$L/libluamisc.a" "$L/libluasocket.a" "$L/libluaffi.a" "$L/libluapplib.a" \
    "$L/libluaharfbuzz.a" "$L/libluaharfbuzzsubset.a" "$W/libs/lua53/.libs/libtexlua53.a" "$L/libmplibcore.a" "$W/libs/zziplib/libzzip.a" "$W/libs/libpng/libpng.a" \
    "$W/libs/harfbuzz/libharfbuzz.a" "$W/libs/graphite2/libgraphite2.a" "$W/libs/pplib/libpplib.a" "$W/libs/zlib/libz.a" "$L/lib/lib.a" \
    "$W/texk/kpathsea/.libs/libkpathsea.a" "$L/libmputil.a" "$L/libunilib.a" "$L/libmd5.a")
em++ -O2 -o "$O/luahbtex.untracked.wasm" "$L/luatexdir/luahbtex-luatex.o" "$L/mplibdir/luahbtex-lmplib.o" "$O/inc.o" "$O/host.o" "${libs[@]}" \
    -sSTANDALONE_WASM --no-entry -sSUPPORT_LONGJMP=wasm -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB -sMAXIMUM_MEMORY=1GB -sSTACK_SIZE=8MB \
    -sEXPORTED_FUNCTIONS=_emscripten_stack_get_current,__emscripten_stack_restore -Wl,--export=inc_dirty
node "$shared/src/dirty.mjs" "$O/luahbtex.untracked.wasm" "$O/luahbtex.wasm"

# The check: the host library's tests on what was built. Its banner must name the version and the year.
ENGINE_VERSION="$version" ENGINE_YEAR="$year" LUAHBTEX_WASM="$O/luahbtex.wasm" pnpm --dir "$here/../tex-engine" exec vitest run

# The package.
stage="$work/package"
rm -rf "$stage"
mkdir -p "$stage/patches" "$stage/src"
cp "$O/luahbtex.wasm" "$stage/"
cp "${patches[@]}" "$stage/patches/"
cp "$here"/src/*.c "$shared/src/host.c" "$shared/src/inc.h" "$shared/src/dirty.mjs" "$stage/src/"
cp "$here/MODIFICATIONS.md" "$stage/MODIFICATIONS.md"
# GPL 2's text, as pdfTeX's folder has it (TeX Live 2020's has none: bibtex-x's is the same licence).
gpl2="$S/texk/web2c/pdftexdir/COPYINGv2"
[ -f "$gpl2" ] || gpl2="$S/texk/bibtex-x/COPYING"
cp "$gpl2" "$stage/LICENSE"
node -e '
const fs = require("fs");
const [to, version] = process.argv.slice(1);
fs.writeFileSync(to, JSON.stringify({ name: "@yukibana/luatex-wasm", version, description: "LuaHBTeX as a WebAssembly module whose run can pause and go on", license: "GPL-2.0-or-later", repository: "https://github.com/Yukibana-Ed/papers", type: "module", exports: { "./luahbtex.wasm": "./luahbtex.wasm", "./package.json": "./package.json" }, files: ["luahbtex.wasm", "LICENSE", "MODIFICATIONS.md", "patches", "src"] }, null, 2) + "\n");
' "$stage/package.json" "$version-yb.$build"

# One archive, the same bytes from the same input: sorted, dated by the sources, owned by nobody.
find "$stage" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
tar --sort=name --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner --transform 's,^\./,package/,' -cf - -C "$stage" . | gzip -n -9 >"$out/$name.tgz"
node -e '
const fs = require("fs"), crypto = require("crypto"), path = require("path");
const [upstream, stage, tgz, to] = process.argv.slice(1);
const sha = f => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
fs.writeFileSync(to, JSON.stringify({ upstream: JSON.parse(upstream), archive: { name: path.basename(tgz), sha256: sha(tgz) }, files: { "luahbtex.wasm": sha(path.join(stage, "luahbtex.wasm")) } }, null, 2) + "\n");
' "$(entry)" "$stage" "$out/$name.tgz" "$out/BUILDINFO.json"
cat "$out/BUILDINFO.json"

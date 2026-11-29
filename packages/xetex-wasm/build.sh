#!/usr/bin/env bash
# Builds XeTeX as a WebAssembly module whose run can pause and go on, and xdvipdfmx, which makes the PDF of what XeTeX
# wrote, from TeX Live's sources of one year (the ones upstream.json pins for it) with patches/ and the kpathsea patch of ../pdftex-wasm
# applied, and packs them as an npm package.
#
#   build.sh <year> <work> <out>
#
# <work> is a directory for one year's sources, tools and build, kept between runs (a step whose result is there is
# not repeated); the paths in it are in the modules, so they are the same for every year. <out> receives xetex-wasm-<version>-yb.<build>.tgz and BUILDINFO.json. Needs a C and C++ compiler
# and make (TeX Live's own build makes its tools natively), git, node, python3 (emsdk), curl, patch and xz. Linux only.
# Run by .github/workflows/xetex-wasm.yml.
#
# As LuaTeX's recipe, this one lets TeX Live's own build make the libraries for WebAssembly (ICU, FreeType,
# HarfBuzz, Graphite, TECkit and more) and links the programs itself. Fontconfig is not one of them: XeTeX finds
# fonts by name with src/fontconfig, which answers from an index of fonts.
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
name="xetex-wasm-$version-yb.$build"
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
    cp "$shared/src/inc.h" "$S/texk/web2c/xetexdir/inc.h"
    # ICU's configure takes its build rules from config/mh-<platform>, and has none for Emscripten: mh-unknown says
    # to copy mh-linux over it, which is what Emscripten's own port of ICU does.
    cp "$S/libs/icu/icu-src/source/config/mh-linux" "$S/libs/icu/icu-src/source/config/mh-unknown"
    stamp >"$S/.patched"
fi
if [ "$(stamp)" != "$(cat "$S/.patched")" ]; then
    echo "the patches changed since $S was made: remove it" >&2
    exit 1
fi

# The tools of TeX Live's build that run during it (tangle, ctangle, tie and otangle are asked for by web2c's
# configure when cross-compiling, whatever the engines), natively: web2c with none of its engines is its
# configuration, kpathsea, and those tools.
engines=(tex mf mf-nowin pdftex luatex luahbtex luajittex luajithbtex mfluajit mfluajit-nowin mflua mflua-nowin xetex mp pmp upmp ptex eptex uptex euptex aleph hitex)
disable() { for e in "${engines[@]}"; do [ "$e" = "${1:-}" ] || printf -- '--disable-%s ' "$e"; done; }
N="$work/native"
if [ ! -x "$N/texk/web2c/otangle" ]; then
    mkdir -p "$N"
    # shellcheck disable=SC2046
    (
        cd "$N" &&
            "$S/configure" --disable-all-pkgs --enable-web2c $(disable) --disable-synctex --disable-native-texlive-build --without-x \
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

# Older years' configure scripts test for functions by calling them undeclared, and their C has implicit ints and
# conversions that today's Clang makes errors of: these stay warnings (which -w silences), as for the compilers of
# their time. Warnings do not change the code.
legacy="-Wno-error=implicit-function-declaration -Wno-error=implicit-int -Wno-error=int-conversion -Wno-error=incompatible-function-pointer-types"
flags="-O2 -w $legacy -sSUPPORT_LONGJMP=wasm -DINC_HOST -ffile-prefix-map=$work=."

# Fontconfig as XeTeX sees it: src/fontconfig, as a library where TeX Live's configure looks for one.
F="$work/fontconfig"
rm -rf "$F"
mkdir -p "$F/lib"
emcc $flags -I"$here/src/fontconfig" -c -o "$F/fontconfig.o" "$here/src/fontconfig/fontconfig.c"
emar rcs "$F/lib/libfontconfig.a" "$F/fontconfig.o"

# TeX Live's build for WebAssembly, as far as the libraries XeTeX and xdvipdfmx are linked from. Paths of this
# machine are kept out of the objects. The programs of the build itself are not made.
W="$work/wasm"
# The objects of xdvipdfmx, as its Makefile in <dir> names them.
dpx_objects() { make -s -C "$1" -f Makefile -f <(printf 'objects:\n\t@printf "%%s\\n" $(am_xdvipdfmx_OBJECTS)\n') objects; }
if [ ! -f "$W/texk/web2c/libxetex.a" ] || [ ! -f "$W/texk/dvipdfm-x/xdvipdfmx.done" ]; then
    mkdir -p "$W"
    # shellcheck disable=SC2046
    (
        cd "$W" &&
            emconfigure "$S/configure" --host=wasm32-unknown-emscripten --build="$("$S/build-aux/config.guess")" --disable-all-pkgs --enable-web2c $(disable xetex) \
                --enable-dvipdfm-x --disable-synctex --disable-native-texlive-build --without-x --disable-shared --enable-static \
                --with-fontconfig-includes="$here/src/fontconfig" --with-fontconfig-libdir="$F/lib" BUILDCC=gcc BUILDCXX=g++ CFLAGS="$flags" CXXFLAGS="$flags" \
                >configure.log 2>&1 &&
            # As in LuaTeX's recipe: only the directories XeTeX and xdvipdfmx are made of are configured, with the
            # command TeX Live's make would use, and built, each after the ones it looks for.
            # XeTeX reads PDF images with pplib from TeX Live 2021, with Poppler before.
            for d in libs/zlib libs/libpng libs/libpaper libs/freetype2 libs/graphite2 libs/harfbuzz libs/teckit libs/pplib libs/poppler libs/icu texk/kpathsea texk/web2c texk/dvipdfm-x; do
                [ -d "$S/$d" ] || continue
                mkdir -p "$d" && (cd "$d" && eval "emmake $SHELL $(sed "s,auxdir/auxsub,$d,g" "$W/subsubdir-conf.cmd") --silent") >>configure.log 2>&1 || exit 1
                case "$d" in
                # ICU: its tools natively (icu-native), then its common library for the target; its data is linked
                # below, and its target's tools are not made.
                libs/icu)
                    emmake make -C "$d" icu-build/Makefile >>make.log 2>&1 &&
                        make -C "$d/icu-native" -j"$jobs" all >>make.log 2>&1 &&
                        mkdir -p "$d/icu-build/lib" &&
                        emmake make -C "$d/icu-build/stubdata" -j"$jobs" >>make.log 2>&1 &&
                        emmake make -C "$d/icu-build/common" -j"$jobs" >>make.log 2>&1 &&
                        emmake make -C "$d/include/unicode" >>make.log 2>&1 || exit 1
                    ;;
                # TECkit: its library and headers, not its compiler, which needs C++ exceptions and is not used.
                libs/teckit) emmake make -j"$jobs" -C "$d" libTECkit.a >>make.log 2>&1 && emmake make -C "$d/include/teckit" >>make.log 2>&1 || exit 1 ;;
                # FreeType: its own configure does not take TeX Live's CFLAGS; Emscripten adds them to each call.
                libs/freetype2) EMCC_CFLAGS="$flags" emmake make -j"$jobs" -C "$d" >>make.log 2>&1 || exit 1 ;;
                libs/*) emmake make -j"$jobs" -C "$d" >>make.log 2>&1 || exit 1 ;;
                texk/kpathsea) emmake make -j"$jobs" -C "$d" libkpathsea.la >>make.log 2>&1 || exit 1 ;;
                esac
            done &&
            # web2c's rules name the build's own tangle, ctangle, tie and otangle for the target as prerequisites
            # though the native ones run: they are not made (-o), since a program for the target does not link
            # without the host. Nor is ICU's data library, which is linked from the data below.
            emmake make -j"$jobs" -o ctangleboot -o ctangle -o tangleboot -o tangle -o tie -o otangle -o ../../libs/icu/icu-build/lib/libicudata.a -C texk/web2c \
                xetexdir/xetex-xetexextra.o synctexdir/xetex-synctex.o xetex-xetexini.o xetex-xetex0.o xetex-xetex-pool.o libxetex.a libmd5.a lib/lib.a >>make.log 2>&1 &&
            emmake make -j"$jobs" -C texk/dvipdfm-x $(dpx_objects texk/dvipdfm-x) >>make.log 2>&1 &&
            touch texk/dvipdfm-x/xdvipdfmx.done
    ) || {
        tail -n 20 "$W/configure.log" >&2
        [ ! -f "$W/make.log" ] || tail -n 60 "$W/make.log" >&2
        exit 1
    }
fi

# ICU's data: the archive of ICU's sources, without what neither program uses (see README.md, "ICU's data").
D="$work/icudata"
rm -rf "$D"
mkdir -p "$D"
icu_native="$W/libs/icu/icu-native"
icupkg() { LD_LIBRARY_PATH="$icu_native/lib" "$icu_native/bin/icupkg" "$@"; }
dat="$(ls "$S"/libs/icu/icu-src/source/data/in/icudt*l.dat)"
base="$(basename "$dat" .dat)"
# XeTeX opens ICU's converters (any, by the name a document gives), line break iterators (any locale's, with the
# dictionaries for scripts without spaces) and bidi; HarfBuzz and the rest of ICU's code have their character
# properties and normalization built in. So out go collation, transliteration, number spelling, units, the character
# names, confusables, the other normalizations, and the locales' own data at the top: of the top only what every
# tree's lookups go through stays (root, the index, the string pool, and the tables of locale ids and parents).
keep='^(root|res_index|pool|supplementalData|metadata|langInfo|keyTypeData|numberingSystems|icuver|icustd)\.res$'
icupkg -l "$dat" | grep -E '^(coll|translit|rbnf|unit)/|^[^/]*\.res$|^(unames\.icu|confusables\.cfu|uts46\.nrm|nfkc.*\.nrm)$' | grep -vE "$keep" >"$D/removed.txt"
icupkg -r "$D/removed.txt" "$dat" "$D/$base.dat"
emcc -O2 -std=c23 -c -o "$D/icudata.o" "$here/src/icudata.c" -DICU_DATA_SIZE="$(stat -c %s "$D/$base.dat")" -DICU_DATA_FILE="\"$D/$base.dat\"" \
    -DICU_DATA_SYMBOL="${base%l}_dat"

# The modules: no JavaScript of their own, the host gives their imports (host.c and inc.c say which). Then write
# tracking, so that the host copies only the pages a run wrote.
O="$work/link"
rm -rf "$O"
mkdir -p "$O"
opt="-O2 -w -sSUPPORT_LONGJMP=wasm -ffile-prefix-map=$work=."
# inc.c and facts.cpp are compiled as XeTeX's own C and C++ are, with the flags web2c's Makefile gives them.
L="$W/texk/web2c"
xetex_flags="$(make -s -C "$L" -f Makefile -f <(printf 'flags:\n\t@echo $(DEFS) $(DEFAULT_INCLUDES) $(INCLUDES) $(AM_CPPFLAGS) $(xetex_CPPFLAGS)\n') flags)"
# shellcheck disable=SC2086
(cd "$L" && emcc $opt $xetex_flags -c -o "$O/inc.o" "$here/src/inc.c")
(cd "$L" && em++ $opt $xetex_flags -c -o "$O/facts.o" "$here/src/facts.cpp")
emcc $opt -c -o "$O/drive.o" "$here/src/drive.c"
emcc $opt -c -o "$O/host.o" "$shared/src/host.c"
link() { # link <name> <objects and libraries...>
    local name="$1"
    shift
    em++ -O2 -o "$O/$name.untracked.wasm" "$@" -sSTANDALONE_WASM --no-entry -sSUPPORT_LONGJMP=wasm -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB \
        -sMAXIMUM_MEMORY=1GB -sSTACK_SIZE=8MB -sEXPORTED_FUNCTIONS=_emscripten_stack_get_current,__emscripten_stack_restore -Wl,--export=inc_dirty
    node "$shared/src/dirty.mjs" "$O/$name.untracked.wasm" "$O/$name.wasm"
}
pdf="$W/libs/pplib/libpplib.a"
[ -d "$S/libs/pplib" ] || pdf="$W/libs/poppler/libpoppler.a"
link xetex "$L/xetexdir/xetex-xetexextra.o" "$L/synctexdir/xetex-synctex.o" "$L/xetex-xetexini.o" "$L/xetex-xetex0.o" "$L/xetex-xetex-pool.o" "$O/inc.o" "$O/facts.o" "$O/host.o" "$L/libxetex.a" \
    "$W/libs/harfbuzz/libharfbuzz.a" "$W/libs/graphite2/libgraphite2.a" "$W/libs/icu/icu-build/lib/libicuuc.a" "$D/icudata.o" "$W/libs/teckit/libTECkit.a" \
    "$W/libs/libpng/libpng.a" "$W/libs/freetype2/libfreetype.a" "$pdf" "$W/libs/zlib/libz.a" "$L/libmd5.a" "$F/lib/libfontconfig.a" "$L/lib/lib.a" \
    "$W/texk/kpathsea/.libs/libkpathsea.a"
X="$W/texk/dvipdfm-x"
mapfile -t dpx < <(dpx_objects "$X")
link xdvipdfmx "${dpx[@]/#/$X/}" "$O/drive.o" "$O/host.o" "$W/libs/libpaper/libpaper.a" "$W/libs/libpng/libpng.a" "$W/libs/zlib/libz.a" "$W/texk/kpathsea/.libs/libkpathsea.a"

# The check: the host library's tests on what was built. Its banner must name the version and the year.
ENGINE_VERSION="$version" ENGINE_YEAR="$year" XETEX_WASM="$O/xetex.wasm" pnpm --dir "$here/../tex-engine" exec vitest run

# The package.
stage="$work/package"
rm -rf "$stage"
mkdir -p "$stage/patches" "$stage/src/fontconfig/fontconfig"
cp "$O/xetex.wasm" "$O/xdvipdfmx.wasm" "$stage/"
cp "${patches[@]}" "$stage/patches/"
cp "$here"/src/*.c "$here"/src/*.cpp "$shared/src/host.c" "$shared/src/inc.h" "$shared/src/dirty.mjs" "$stage/src/"
cp "$here"/src/fontconfig/*.c "$stage/src/fontconfig/"
cp "$here"/src/fontconfig/fontconfig/*.h "$stage/src/fontconfig/fontconfig/"
cp "$D/removed.txt" "$stage/src/icu-data-removed.txt"
cp "$here/MODIFICATIONS.md" "$stage/MODIFICATIONS.md"
cp "$S/texk/web2c/xetexdir/COPYING" "$stage/LICENSE"
cp "$S/texk/dvipdfm-x/COPYING" "$stage/LICENSE.xdvipdfmx"
node -e '
const fs = require("fs");
const [to, version] = process.argv.slice(1);
fs.writeFileSync(to, JSON.stringify({ name: "@yukibana/xetex-wasm", version, description: "XeTeX as a WebAssembly module whose run can pause and go on, and xdvipdfmx", license: "MIT AND GPL-2.0-or-later", repository: "https://github.com/Yukibana-Ed/papers", type: "module", exports: { "./xetex.wasm": "./xetex.wasm", "./xdvipdfmx.wasm": "./xdvipdfmx.wasm", "./package.json": "./package.json" }, files: ["xetex.wasm", "xdvipdfmx.wasm", "LICENSE", "LICENSE.xdvipdfmx", "MODIFICATIONS.md", "patches", "src"] }, null, 2) + "\n");
' "$stage/package.json" "$version-yb.$build"

# One archive, the same bytes from the same input: sorted, dated by the sources, owned by nobody.
find "$stage" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
tar --sort=name --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner --transform 's,^\./,package/,' -cf - -C "$stage" . | gzip -n -9 >"$out/$name.tgz"
node -e '
const fs = require("fs"), crypto = require("crypto"), path = require("path");
const [upstream, stage, tgz, to] = process.argv.slice(1);
const sha = f => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
fs.writeFileSync(to, JSON.stringify({ upstream: JSON.parse(upstream), archive: { name: path.basename(tgz), sha256: sha(tgz) }, files: { "xetex.wasm": sha(path.join(stage, "xetex.wasm")), "xdvipdfmx.wasm": sha(path.join(stage, "xdvipdfmx.wasm")) } }, null, 2) + "\n");
' "$(entry)" "$stage" "$out/$name.tgz" "$out/BUILDINFO.json"
cat "$out/BUILDINFO.json"

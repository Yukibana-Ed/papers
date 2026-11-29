/* list.c: the first fields of an index of fonts (see fontconfig.c): what fontconfig says of the outline fonts in the
   given folders, as XeTeX asks it (FcFontList, the same pattern and properties), in fontconfig's order. A program of
   the machine the index is made on, built with that machine's fontconfig:

     cc -O2 -o list list.c $(pkg-config --cflags --libs fontconfig)
     list <root> <prefix> <folder>...

   lists the fonts of the folders, given as TeX Live's own fontconfig configuration names them, and writes each font's
   path with <root> at its start replaced by <prefix>: the path the engine opens it at. Only these folders are looked
   at: not the machine's own fonts. The fonts are in the order of their paths, then of their faces: fontconfig's own
   order follows a hash of the paths, so it would be another for each place the fonts are installed at. Exits 1 when
   fontconfig cannot be set up, or a path is not under <root>. */
#include <fontconfig/fontconfig.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* A value, with the escapes of fontconfig.c. */
static void escaped(const char *s) {
    for (; *s != '\0'; ++s) {
        if (*s == '\t') fputs("\\t", stdout);
        else if (*s == '\n') fputs("\\n", stdout);
        else if (*s == '\x1f') fputs("\\u", stdout);
        else if (*s == '\\') fputs("\\\\", stdout);
        else putchar(*s);
    }
}

static void strings(FcPattern *p, const char *object) {
    FcChar8 *s;
    for (int i = 0; FcPatternGetString(p, object, i, &s) == FcResultMatch; ++i) {
        if (i > 0) putchar('\x1f');
        escaped((const char *)s);
    }
}

static void integer(FcPattern *p, const char *object) {
    int n;
    if (FcPatternGetInteger(p, object, 0, &n) == FcResultMatch) printf("%d", n);
}

static const char *file(FcPattern *p) {
    FcChar8 *s;
    return FcPatternGetString(p, FC_FILE, 0, &s) == FcResultMatch ? (const char *)s : "";
}

static int face(FcPattern *p) {
    int n;
    return FcPatternGetInteger(p, FC_INDEX, 0, &n) == FcResultMatch ? n : 0;
}

static int order(const void *a, const void *b) {
    FcPattern *p = *(FcPattern *const *)a, *q = *(FcPattern *const *)b;
    int c = strcmp(file(p), file(q));
    return c != 0 ? c : (face(p) > face(q)) - (face(p) < face(q));
}

int main(int argc, char **argv) {
    if (argc < 4) {
        fprintf(stderr, "usage: list <root> <prefix> <folder>...\n");
        return 1;
    }
    const char *root = argv[1], *prefix = argv[2];
    size_t rootLength = strlen(root);
    FcConfig *config = FcConfigCreate();
    // Where fontconfig keeps what it read of the folders, as a user's configuration has it.
    if (config == NULL || !FcConfigParseAndLoadFromMemory(config, (const FcChar8 *)"<fontconfig><cachedir prefix=\"xdg\">fontconfig</cachedir></fontconfig>", FcTrue)) return 1;
    for (int i = 3; i < argc; ++i)
        if (!FcConfigAppFontAddDir(config, (const FcChar8 *)argv[i])) {
            fprintf(stderr, "list: cannot read %s\n", argv[i]);
            return 1;
        }
    FcPattern *pat = FcNameParse((const FcChar8 *)":outline=true");
    FcObjectSet *os = FcObjectSetBuild(FC_FAMILY, FC_STYLE, FC_FILE, FC_INDEX, FC_FULLNAME, FC_WEIGHT, FC_WIDTH, FC_SLANT, FC_FONTFORMAT, NULL);
    FcFontSet *fonts = FcFontList(config, pat, os);
    if (fonts == NULL) return 1;
    qsort(fonts->fonts, (size_t)fonts->nfont, sizeof(FcPattern *), order);
    for (int f = 0; f < fonts->nfont; ++f) {
        FcPattern *p = fonts->fonts[f];
        FcChar8 *file;
        if (FcPatternGetString(p, FC_FILE, 0, &file) != FcResultMatch) continue;
        if (strncmp((const char *)file, root, rootLength) != 0) {
            fprintf(stderr, "list: %s is not under %s\n", (const char *)file, root);
            return 1;
        }
        escaped(prefix);
        escaped((const char *)file + rootLength);
        putchar('\t');
        integer(p, FC_INDEX);
        putchar('\t');
        strings(p, FC_FAMILY);
        putchar('\t');
        strings(p, FC_STYLE);
        putchar('\t');
        strings(p, FC_FULLNAME);
        putchar('\t');
        integer(p, FC_WEIGHT);
        putchar('\t');
        integer(p, FC_WIDTH);
        putchar('\t');
        integer(p, FC_SLANT);
        putchar('\t');
        strings(p, FC_FONTFORMAT);
        putchar('\n');
    }
    return ferror(stdout) ? 1 : 0;
}

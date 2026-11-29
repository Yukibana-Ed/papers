/* fontconfig.c: the fontconfig that XeTeX finds fonts by name with, answering from an index of fonts.

   XeTeX lists every outline font once (FcFontList) and then reads, of each font, the values of a few properties
   (FcPatternGet*). A system's fontconfig looks for the fonts in its folders; this one reads them from the index whose
   path is the environment's FONTCONFIG_INDEX, which the index was made for (the fonts of a TeX Live installation, as
   TeX Live's own fontconfig configuration names them). Without an index, or with one that cannot be read, there are no
   fonts by name, and fonts are still found by file name.

   The index is text, one font (a face of a file) on each line, its fields parted by tabs. First what fontconfig says
   of the font (src/fontconfig/list.c writes them):

     file  index  families  styles  full names  weight  width  slant  font format

   `file` is the font's path as the engine opens it; `index` its face in the file; `families`, `styles` and `full names`
   are each the property's values in fontconfig's order, parted by the byte 0x1F (none is empty); in a value a tab,
   a line's end, a 0x1F and a backslash are written \t, \n, \u and \\; `weight`, `width` and
   `slant` are fontconfig's numbers, or empty when fontconfig has none; `font format` is fontconfig's (for example
   "CFF", "TrueType", "Type 1"). The fonts are listed in the order of the lines.

   Then, on a line of an index made for the engine (by XeTeX itself, src/facts.cpp), what XeTeX reads of the font when
   it looks for a font by name, so that it need not open the font for it (patches/0004):

     PostScript name  families  styles  full names  design size  size range id  smallest size  largest size
     weight  width  slant  flags

   the names as XeTeX's readNames reads them (the PostScript name is empty when it has none); then what its
   getOpSizeRecAndStyleFlags reads: the optical size (design size in points; the id of the 'size' feature's range, 0
   when it has none, and the range, in points), weight, width and slant, and flags: 1 regular, 2 bold, 4 italic. A
   number is written so that it reads back exactly. */
#include <fontconfig/fontconfig.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* A property's values: strings, or one number. */
typedef struct {
    int count;
    char **strings;
    double number;
} Values;

typedef enum { STRINGS, INTEGER, DOUBLE } Kind;

enum {
    FILE_, INDEX, FAMILY, STYLE, FULLNAME, WEIGHT, WIDTH, SLANT, FONTFORMAT,
    PSNAME, XFAMILY, XSTYLE, XFULLNAME, DESIGNSIZE, OPSIZE_ID, OPSIZE_MIN, OPSIZE_MAX, XWEIGHT, XWIDTH, XSLANT, FLAGS,
    FIELDS,
    READ = FIELDS, /* not a field: 1 when the line has XeTeX's fields */
    PROPERTIES
};
static const char *const names[PROPERTIES] = {
    FC_FILE, FC_INDEX, FC_FAMILY, FC_STYLE, FC_FULLNAME, FC_WEIGHT, FC_WIDTH, FC_SLANT, FC_FONTFORMAT,
    YB_PSNAME, YB_FAMILY, YB_STYLE, YB_FULLNAME, YB_DESIGNSIZE, YB_OPSIZE_ID, YB_OPSIZE_MIN, YB_OPSIZE_MAX, YB_WEIGHT, YB_WIDTH, YB_SLANT, YB_FLAGS,
    YB_READ,
};
static const Kind kinds[PROPERTIES] = {
    STRINGS, INTEGER, STRINGS, STRINGS, STRINGS, INTEGER, INTEGER, INTEGER, STRINGS,
    STRINGS, STRINGS, STRINGS, STRINGS, DOUBLE, INTEGER, DOUBLE, DOUBLE, INTEGER, INTEGER, INTEGER, INTEGER,
    INTEGER,
};

struct _FcPattern {
    Values values[PROPERTIES];
};

static FcFontSet fonts;
static int loaded;

/* Undoes the escapes of a value in place (see above). */
static void unescape(char *text) {
    char *to = text;
    for (const char *c = text; *c != '\0'; ++c) {
        if (*c == '\\' && c[1] != '\0') {
            ++c;
            *to++ = *c == 't' ? '\t' : *c == 'n' ? '\n' : *c == 'u' ? '\x1f' : *c;
        } else
            *to++ = *c;
    }
    *to = '\0';
}

/* The field number `field` of a line, the text `text`, into `v`. */
static void parse(Values *v, int field, char *text) {
    if (*text == '\0') return;
    if (kinds[field] != STRINGS) {
        v->count = 1;
        v->number = kinds[field] == INTEGER ? (double)atoi(text) : strtod(text, NULL);
        return;
    }
    int n = 1;
    for (char *c = text; *c != '\0'; ++c)
        if (*c == '\x1f') ++n;
    v->strings = malloc(sizeof(char *) * (size_t)n);
    if (v->strings == NULL) return;
    v->count = n;
    for (int i = 0; i < n; ++i) {
        v->strings[i] = text;
        char *sep = strchr(text, '\x1f');
        if (sep != NULL) {
            *sep = '\0';
            text = sep + 1;
        }
        unescape(v->strings[i]);
    }
}

/* Reads the index, once; what it cannot read is left out. */
static void load(void) {
    if (loaded) return;
    loaded = 1;
    const char *path = getenv("FONTCONFIG_INDEX");
    if (path == NULL || *path == '\0') return;
    FILE *f = fopen(path, "rb");
    if (f == NULL) return;
    size_t size = 0, room = 1 << 16;
    char *text = malloc(room);
    while (text != NULL) {
        size += fread(text + size, 1, room - size, f);
        if (size < room) break;
        char *more = realloc(text, room *= 2);
        if (more == NULL) free(text);
        text = more;
    }
    fclose(f);
    if (text == NULL) return;
    text[size] = '\0';
    int lines = 0;
    for (size_t i = 0; i < size; ++i)
        if (text[i] == '\n') ++lines;
    fonts.fonts = calloc((size_t)lines, sizeof(FcPattern *));
    if (fonts.fonts == NULL) return;
    fonts.sfont = lines;
    for (char *line = text; *line != '\0';) {
        char *end = strchr(line, '\n');
        if (end == NULL) break;
        *end = '\0';
        FcPattern *p = calloc(1, sizeof(FcPattern));
        if (p == NULL) break;
        char *field = line;
        int i = 0;
        for (; i < FIELDS && field != NULL; ++i) {
            char *tab = strchr(field, '\t');
            if (tab != NULL) *tab = '\0';
            parse(&p->values[i], i, field);
            field = tab == NULL ? NULL : tab + 1;
        }
        if (i == FIELDS) {
            p->values[READ].count = 1;
            p->values[READ].number = 1;
        }
        if (p->values[FILE_].count == 1 && p->values[INDEX].count == 1) fonts.fonts[fonts.nfont++] = p;
        else free(p);
        line = end + 1;
    }
}

static const Values *property(const FcPattern *p, const char *object) {
    if (p == NULL) return NULL;
    for (int i = 0; i < PROPERTIES; ++i)
        if (strcmp(object, names[i]) == 0) return &p->values[i];
    return NULL;
}

FcBool FcInit(void) {
    load();
    return FcTrue;
}

int FcGetVersion(void) {
    return FC_VERSION;
}

/* The configuration is the index: there is one, and nothing asks it anything. */
FcConfig *FcConfigGetCurrent(void) {
    return NULL;
}

/* XeTeX asks only for outline fonts, which is what the index holds: the pattern says nothing more. */
FcPattern *FcNameParse(const FcChar8 *name) {
    (void)name;
    return NULL;
}

void FcPatternDestroy(FcPattern *p) {
    (void)p;
}

/* Every property of the index is in every font listed: the set of properties asked for says nothing more. */
FcObjectSet *FcObjectSetBuild(const char *first, ...) {
    (void)first;
    return NULL;
}

void FcObjectSetDestroy(FcObjectSet *os) {
    (void)os;
}

/* Every font of the index, whatever is asked: the list lives as long as the program. */
FcFontSet *FcFontList(FcConfig *config, FcPattern *p, FcObjectSet *os) {
    (void)config;
    (void)p;
    (void)os;
    load();
    return &fonts;
}

static FcResult get(const FcPattern *p, const char *object, int n, Kind kind, const Values **v) {
    *v = property(p, object);
    if (*v == NULL || n < 0 || n >= (*v)->count) return FcResultNoMatch;
    for (int i = 0; i < PROPERTIES; ++i)
        if (*v == &p->values[i]) return kinds[i] == kind ? FcResultMatch : FcResultTypeMismatch;
    return FcResultNoMatch;
}

FcResult FcPatternGetString(const FcPattern *p, const char *object, int n, FcChar8 **s) {
    const Values *v;
    FcResult r = get(p, object, n, STRINGS, &v);
    if (r == FcResultMatch) *s = (FcChar8 *)v->strings[n];
    return r;
}

FcResult FcPatternGetInteger(const FcPattern *p, const char *object, int n, int *i) {
    const Values *v;
    FcResult r = get(p, object, n, INTEGER, &v);
    if (r == FcResultMatch) *i = (int)v->number;
    return r;
}

FcResult FcPatternGetDouble(const FcPattern *p, const char *object, int n, double *d) {
    const Values *v;
    FcResult r = get(p, object, n, DOUBLE, &v);
    if (r == FcResultMatch) *d = v->number;
    return r;
}

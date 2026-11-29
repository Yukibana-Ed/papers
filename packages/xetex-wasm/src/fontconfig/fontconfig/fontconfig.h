/* fontconfig.h: the part of fontconfig's interface that XeTeX uses, for the library in ../fontconfig.c, which answers
   from an index of fonts instead of looking at the fonts of a system. The names and values are fontconfig's. */
#ifndef YB_FONTCONFIG_H
#define YB_FONTCONFIG_H

#ifdef __cplusplus
extern "C" {
#endif

typedef unsigned char FcChar8;
typedef int FcBool;
#define FcFalse 0
#define FcTrue 1

/* The fontconfig release whose behaviour the index stands for (what XeTeX prints with --version). */
#define FC_MAJOR 2
#define FC_MINOR 15
#define FC_REVISION 0
#define FC_VERSION ((FC_MAJOR * 10000) + (FC_MINOR * 100) + (FC_REVISION))

#define FC_FAMILY "family"
#define FC_STYLE "style"
#define FC_FULLNAME "fullname"
#define FC_FILE "file"
#define FC_INDEX "index"
#define FC_WEIGHT "weight"
#define FC_WIDTH "width"
#define FC_SLANT "slant"
#define FC_FONTFORMAT "fontformat"
/* Not fontconfig's: what XeTeX reads of a font itself, which the index holds too (see ../fontconfig.c). */
#define YB_READ "yb-read"
#define YB_PSNAME "yb-psname"
#define YB_FAMILY "yb-family"
#define YB_STYLE "yb-style"
#define YB_FULLNAME "yb-fullname"
#define YB_DESIGNSIZE "yb-designsize"
#define YB_OPSIZE_ID "yb-opsize-id"
#define YB_OPSIZE_MIN "yb-opsize-min"
#define YB_OPSIZE_MAX "yb-opsize-max"
#define YB_WEIGHT "yb-weight"
#define YB_WIDTH "yb-width"
#define YB_SLANT "yb-slant"
#define YB_FLAGS "yb-flags"

typedef enum _FcResult { FcResultMatch, FcResultNoMatch, FcResultTypeMismatch, FcResultNoId, FcResultOutOfMemory } FcResult;

typedef struct _FcPattern FcPattern;
typedef struct _FcObjectSet FcObjectSet;
typedef struct _FcConfig FcConfig;
typedef struct _FcFontSet {
    int nfont;
    int sfont;
    FcPattern **fonts;
} FcFontSet;

FcBool FcInit(void);
int FcGetVersion(void);
FcConfig *FcConfigGetCurrent(void);
FcPattern *FcNameParse(const FcChar8 *name);
void FcPatternDestroy(FcPattern *p);
FcObjectSet *FcObjectSetBuild(const char *first, ...);
void FcObjectSetDestroy(FcObjectSet *os);
FcFontSet *FcFontList(FcConfig *config, FcPattern *p, FcObjectSet *os);
FcResult FcPatternGetString(const FcPattern *p, const char *object, int n, FcChar8 **s);
FcResult FcPatternGetInteger(const FcPattern *p, const char *object, int n, int *i);
FcResult FcPatternGetDouble(const FcPattern *p, const char *object, int n, double *d);

#ifdef __cplusplus
}
#endif
#endif

/* facts.cpp: XeTeX reads, of each font of an index of fonts, what it reads when it looks for a font by name, and
   writes the index again with it (the fields fontconfig/fontconfig.c describes after fontconfig's). Then the engine
   finds a font by name without opening every font it looks at (patches/0004). It is XeTeX's own code that reads them
   here: readNames and getOpSizeRecAndStyleFlags, on an index that has none of them yet.

   The engine does this instead of a run of TeX when the environment's XETEX_FONT_FACTS names the file to write
   (src/inc.c). FONTCONFIG_INDEX names the index, as for a run. */
#define EXTERN extern
#include <w2c/config.h>
#include <xetexdir/XeTeXFontMgr_FC.h>

#include <cstdio>
#include <list>
#include <string>

extern "C" int xetex_font_facts(const char* out);

namespace {

class Facts : public XeTeXFontMgr_FC {
public:
    int write(FILE* out)
    {
        initialize();
        for (int f = 0; f < allFonts->nfont; ++f) {
            FcPattern* pat = allFonts->fonts[f];
            strings(out, pat, FC_FILE, '\0');
            integer(out, pat, FC_INDEX, '\t');
            strings(out, pat, FC_FAMILY, '\t');
            strings(out, pat, FC_STYLE, '\t');
            strings(out, pat, FC_FULLNAME, '\t');
            integer(out, pat, FC_WEIGHT, '\t');
            integer(out, pat, FC_WIDTH, '\t');
            integer(out, pat, FC_SLANT, '\t');
            strings(out, pat, FC_FONTFORMAT, '\t');

            NameCollection* names = readNames(pat);
            std::fputc('\t', out);
            escaped(out, names->m_psName.c_str());
            list(out, names->m_familyNames);
            list(out, names->m_styleNames);
            list(out, names->m_fullNames);
            delete names;

            Font font(pat);
            font.opSizeInfo.minSize = 0.0;
            font.opSizeInfo.maxSize = 0.0;
            getOpSizeRecAndStyleFlags(&font);
            std::fprintf(out, "\t%.17g\t%u\t%.17g\t%.17g\t%u\t%u\t%d\t%d\n", font.opSizeInfo.designSize, font.opSizeInfo.subFamilyID,
                font.opSizeInfo.subFamilyID != 0 ? font.opSizeInfo.minSize : 0.0, font.opSizeInfo.subFamilyID != 0 ? font.opSizeInfo.maxSize : 0.0,
                font.weight, font.width, font.slant, (font.isReg ? 1 : 0) | (font.isBold ? 2 : 0) | (font.isItalic ? 4 : 0));
        }
        return std::ferror(out) ? 1 : 0;
    }

private:
    /* A value, with the escapes of fontconfig.c. */
    static void escaped(FILE* out, const char* s)
    {
        for (; *s != '\0'; ++s) {
            if (*s == '\t')
                std::fputs("\\t", out);
            else if (*s == '\n')
                std::fputs("\\n", out);
            else if (*s == '\x1f')
                std::fputs("\\u", out);
            else if (*s == '\\')
                std::fputs("\\\\", out);
            else
                std::fputc(*s, out);
        }
    }

    /* A property's strings, parted by 0x1F, after `before` (none for '\0'). */
    static void strings(FILE* out, FcPattern* pat, const char* object, char before)
    {
        if (before != '\0')
            std::fputc(before, out);
        char* s;
        for (int i = 0; FcPatternGetString(pat, object, i, (FcChar8**)&s) == FcResultMatch; ++i) {
            if (i > 0)
                std::fputc('\x1f', out);
            escaped(out, s);
        }
    }

    static void integer(FILE* out, FcPattern* pat, const char* object, char before)
    {
        std::fputc(before, out);
        int n;
        if (FcPatternGetInteger(pat, object, 0, &n) == FcResultMatch)
            std::fprintf(out, "%d", n);
    }

    static void list(FILE* out, const std::list<std::string>& names)
    {
        std::fputc('\t', out);
        for (std::list<std::string>::const_iterator i = names.begin(); i != names.end(); ++i) {
            if (i != names.begin())
                std::fputc('\x1f', out);
            escaped(out, i->c_str());
        }
    }
};

}

/* Writes the index with XeTeX's fields to `out`. Returns 0, or 1 when it could not be written. */
int xetex_font_facts(const char* out)
{
    FILE* f = std::fopen(out, "wb");
    if (f == NULL)
        return 1;
    Facts facts;
    int status = facts.write(f);
    return std::fclose(f) == 0 ? status : 1;
}

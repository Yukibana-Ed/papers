/* icudata.c: ICU's data, linked into the module as ICU's own build would link it (the symbol its common library
   looks for), from the data file the build gives as ICU_DATA_FILE. */
#include <stdint.h>

const struct {
    double align;
    uint8_t bytes[ICU_DATA_SIZE];
} ICU_DATA_SYMBOL = {0.0, {
#embed ICU_DATA_FILE
}};

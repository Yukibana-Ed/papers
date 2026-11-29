/* drive.c: xdvipdfmx as a module of the host whose run can pause once, where it has read its configuration and font
   maps (patches/0003): what it did until there is the same for every DVI file, so the host keeps a copy of the
   memory there and starts each later run from it, as pdfTeX's runs go on from a snapshot (src/inc.c). Its files are in
   packages/pdftex-wasm/src/host.c. The program's main is the one of its sources, which Emscripten names
   __main_argc_argv; increst is the rest of it. */
#include <setjmp.h>
#include <stdlib.h>

#define IMPORT(name) __attribute__((import_module("inc"), import_name(#name)))
#define EXPORT(name) __attribute__((export_name(#name)))
IMPORT(tick) int inc_host_tick(void); /* nonzero: pause now */

extern int __main_argc_argv(int, char **);
int increst(int argc, char *argv[]);

static jmp_buf inc_host; /* where a pause returns to: inc_main or inc_resume */
static int inc_argc;
static char **inc_argv;

/* The configuration is read: pause if the host says so. The command line stays in the memory for the rest. */
void incready(int argc, char *argv[]) {
    inc_argc = argc;
    inc_argv = argv;
    if (inc_host_tick()) longjmp(inc_host, 1);
}

/* Starts a run. Returns 1 when it paused; when the run ends, the host sees proc_exit instead. */
EXPORT(inc_main) int inc_main(int argc, char **argv) {
    if (setjmp(inc_host)) return 1;
    exit(__main_argc_argv(argc, argv));
}

/* Goes on after the pause, with the command line of the run that paused. */
EXPORT(inc_resume) int inc_resume(void) {
    if (setjmp(inc_host)) return 1;
    exit(increst(inc_argc, inc_argv));
}

/* The password prompt of the C library, which Emscripten's has not: the program has no terminal, so it reads what
   getpass reads at the end of its input, an empty line. (xdvipdfmx asks for one only to encrypt a PDF with -S.) */
char *getpass(const char *prompt) {
    (void)prompt;
    static char empty[1];
    return empty;
}

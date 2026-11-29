/* inc.c: LuaTeX as a WebAssembly module whose run can pause and go on. See packages/pdftex-wasm/src/inc.c, whose
   design this is: the job's main loop asks the host, before it reads the next command, whether the run should
   pause, and nothing of the run lives on the call stack at that place.

   LuaTeX differs in one thing. Lua code can start a main loop of its own (tex.run, tex.runtoks, local control), and
   inside one Lua's frames are on the stack. So only the job's own loop asks (inc_outer, set by main_body around its
   call of main_control): a loop that Lua started runs to its end without a pause.

   The files of the run are in packages/pdftex-wasm/src/host.c. */
#include <luatexdir/inc.h>
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>

#define IMPORT(name) __attribute__((import_module("inc"), import_name(#name)))
#define EXPORT(name) __attribute__((export_name(#name)))
IMPORT(tick) int inc_host_tick(void);   /* nonzero: pause now */
IMPORT(page) void inc_host_page(int n); /* page n is shipped out */

#define INC_EVERY 256 /* main loop turns between two questions to the host */
int inc_countdown = 1;
int inc_paused;
extern int inc_outer;    /* maincontrol.c: the job's own main loop is running */
static jmp_buf inc_host; /* where a pause returns to: inc_main or inc_resume */

void inc_ask(void) {
  inc_countdown = INC_EVERY;
  if (inc_host_tick()) {
    inc_paused = 1;
    longjmp(inc_host, 1);
  }
}
/* A page is out: tell the host, and ask it at the next turn of the main loop whether to pause. */
void incpage(int page) {
  inc_host_page(page);
  inc_countdown = 1;
}

/* The engine's own, as ptexlib.h declares them. */
extern int __main_argc_argv(int, char **);
extern void main_control(void);
extern void flush_node(int p);
extern int text_dir_ptr;
extern void final_cleanup(void);
extern void close_files_and_terminate(void);
extern void do_final_end(void);

/* Starts a run. Returns 1 when it paused; when the run ends, the host sees proc_exit instead. */
EXPORT(inc_main) int inc_main(int argc, char **argv) {
  if (setjmp(inc_host)) return 1;
  exit(__main_argc_argv(argc, argv));
}
/* Goes on after a pause; as inc_main. What follows main_control is the end of main_body. */
EXPORT(inc_resume) int inc_resume(void) {
  if (setjmp(inc_host)) return 1;
  inc_outer = 1;
  main_control();
  inc_outer = 0;
  flush_node(text_dir_ptr);
  final_cleanup();
  close_files_and_terminate();
  do_final_end();
  return 0;
}
/* Ends the job where it stands, as \end does but without the document's own end code: the PDF gets its fonts,
   page tree and cross-reference table. For a copy of a paused run that the host then throws away. */
EXPORT(inc_finish) void inc_finish(void) {
  close_files_and_terminate();
  fflush(NULL);
}

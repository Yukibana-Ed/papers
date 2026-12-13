/** pdfTeX's names, read out of the memory of our pdfTeX build while it is paused: every control sequence with what it
 *  is (its command, and a macro's meaning), the category codes in force, and which names a stretch of the run defined.
 *  No engine change: the arrays are TeX's own (tex.web as web2c builds it), and where the build keeps them is found
 *  once per build (`locate`) and pinned (`PDFTEX_LAYOUTS`), which the tests check for the installed build.
 *
 *  - The string pool (`str_pool`, `str_start`): bytes, and where each string starts.
 *  - The hash (`two_halves`, 8 bytes: next, text): an entry p ≥ hash_base names the control sequence whose name is
 *    string text(p); entries chain by next from hash_base + h(name).
 *  - eqtb (`memory_word`, 8 bytes: level and type, equiv): what each control sequence is. Below hash_base are the
 *    active characters (1 to 256) and the control symbols (257 to 512), which have no hash entry.
 *  - mem (`memory_word`: info, link): a macro's token list. */
import type { MemoryImage } from './memory.ts';

/** Where one build of pdfTeX keeps its tables: the static addresses of the pointer variables that hold the arrays,
 *  and the constants of the build. */
export interface PdftexLayout {
    /** Addresses of the variables holding `str_start`, `str_pool`, `hash`, `eqtb` and `mem`. */
    readonly vars: { readonly strStart: number; readonly strPool: number; readonly hash: number; readonly eqtb: number; readonly mem: number };
    readonly hashPrime: number;
    readonly hashSize: number;
    /** pdfTeX's `max_command`: the command codes of expandable commands and macros come after it. */
    readonly maxCommand: number;
    /** The eqtb index of `cat_code_base`: the category code of character c is the equiv of entry `catCode + c`. */
    readonly catCode: number;
}

/** The layout of each build of `@yukibana/pdftex-wasm` the origin may serve, by its version: found by `locate`, which
 *  the tests run on the installed build. A new build is pinned here before it is served. */
export const PDFTEX_LAYOUTS: Readonly<Record<string, PdftexLayout>> = {
    '1.40.29-yb.2': { vars: { strStart: 349812, strPool: 349820, hash: 355380, eqtb: 354456, mem: 354328 }, hashPrime: 8501, hashSize: 15000, maxCommand: 103, catCode: 27741 },
};

const HASH_BASE = 514;
const SINGLE_BASE = 257;
const CS_TOKEN_FLAG = 4095;
/** The first token of a `\protected` macro's list: end_match, 1 (e-TeX). */
const PROTECTED_TOKEN = 14 * 256 + 1;

/** The arrays, where they are in one memory. */
interface Tables {
    readonly pool: number;
    readonly strStart: number;
    readonly hash: number;
    readonly eqtb: number;
    readonly mem: number;
}

function words(bytes: Uint8Array): Int32Array {
    return new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
}

function tables(w: Int32Array, layout: PdftexLayout): Tables {
    const v = layout.vars;
    const at = (address: number): number => w[address >> 2] ?? 0;
    return { pool: at(v.strPool), strStart: at(v.strStart), hash: at(v.hash), eqtb: at(v.eqtb), mem: at(v.mem) };
}

/** TeX's command names as LuaTeX calls the same commands (what the LaTeX language server reads, `engine.rs`), by
 *  pdfTeX's code: codes 0 to 100 are TeX82's; pdfTeX's own come after, up to `max_command`. */
const COMMANDS = [
    'relax',
    'left_brace',
    'right_brace',
    'math_shift',
    'tab_mark',
    'car_ret',
    'mac_param',
    'sup_mark',
    'sub_mark',
    'endv',
    'spacer',
    'letter',
    'other_char',
    'par_end',
    'stop',
    'delim_num',
    'char_num',
    'math_char_num',
    'mark',
    'xray',
    'make_box',
    'hmove',
    'vmove',
    'un_hbox',
    'un_vbox',
    'remove_item',
    'hskip',
    'vskip',
    'mskip',
    'kern',
    'mkern',
    'leader_ship',
    'halign',
    'valign',
    'no_align',
    'vrule',
    'hrule',
    'insert',
    'vadjust',
    'ignore_spaces',
    'after_assignment',
    'after_group',
    'break_penalty',
    'start_par',
    'ital_corr',
    'accent',
    'math_accent',
    'discretionary',
    'eq_no',
    'left_right',
    'math_comp',
    'limit_switch',
    'above',
    'math_style',
    'math_choice',
    'non_script',
    'vcenter',
    'case_shift',
    'message',
    'extension',
    'in_stream',
    'begin_group',
    'end_group',
    'omit',
    'ex_space',
    'no_boundary',
    'radical',
    'end_cs_name',
    'char_given',
    'math_given',
    'last_item',
    'toks_register',
    'assign_toks',
    'assign_int',
    'assign_dimen',
    'assign_glue',
    'assign_mu_glue',
    'assign_font_dimen',
    'assign_font_int',
    'set_aux',
    'set_prev_graf',
    'set_page_dimen',
    'set_page_int',
    'set_box_dimen',
    'set_shape',
    'def_code',
    'def_family',
    'set_font',
    'def_font',
    'register',
    'advance',
    'multiply',
    'divide',
    'prefix',
    'let',
    'shorthand_def',
    'read_to_cs',
    'def',
    'set_box',
    'hyph_data',
    'set_interaction',
];
/** The commands after `max_command`, in order from max_command + 1. */
const EXPANDABLE = [
    'undefined_cs',
    'expand_after',
    'no_expand',
    'input',
    'if_test',
    'fi_or_else',
    'cs_name',
    'convert',
    'the',
    'top_bot_mark',
    'call',
    'long_call',
    'outer_call',
    'long_outer_call',
];

function commandName(code: number, layout: PdftexLayout): string {
    if (code > layout.maxCommand) return EXPANDABLE[code - layout.maxCommand - 1] ?? `pdftex:${code}`;
    return COMMANDS[code] ?? `pdftex:${code}`;
}

/** One name as the LaTeX language server reads a snapshot (`engine::Entry`): `n` the name (a control symbol is its
 *  character, an active character U+FFFF and its character, as LuaTeX's dumps have them), `c` its command, `p` whether
 *  it is a `\protected` macro, `m` a macro's meaning as `\meaning` prints it after `macro:`, cut to 400 bytes. The
 *  pseudo name ` catcodes` holds the category codes of characters 0 to 127, separated by spaces. */
export interface NameEntry {
    readonly n: string;
    readonly c: string;
    readonly p: boolean;
    readonly m: string;
}

/** Bytes a meaning is cut to, as the server's dumps cut them (`engine::MEANING_CUT`). */
const MEANING_CUT = 400;

const utf8 = new TextDecoder();

/** A reader of the names in one memory of a paused pdfTeX of `layout`. The memory is read when asked, so a reader is
 *  good until the engine runs again. */
export class PdftexNames {
    readonly #bytes: Uint8Array;
    readonly #w: Int32Array;
    readonly #t: Tables;
    readonly #layout: PdftexLayout;

    /** Precondition: `bytes` is the memory of the pdfTeX build that `layout` is of, paused after its tables were made. */
    constructor(bytes: Uint8Array, layout: PdftexLayout) {
        this.#bytes = bytes;
        this.#w = words(bytes);
        this.#t = tables(this.#w, layout);
        this.#layout = layout;
    }

    #string(s: number): Uint8Array {
        const at = this.#t.strStart >> 2;
        return this.#bytes.subarray(this.#t.pool + (this.#w[at + s] ?? 0), this.#t.pool + (this.#w[at + s + 1] ?? 0));
    }

    #text(p: number): number {
        return this.#w[(this.#t.hash >> 2) + 2 * p + 1] ?? 0;
    }

    #next(p: number): number {
        return this.#w[(this.#t.hash >> 2) + 2 * p] ?? 0;
    }

    /** The command code of eqtb entry `p`. */
    type(p: number): number {
        return (this.#w[(this.#t.eqtb >> 2) + 2 * p] ?? 0) >>> 16;
    }

    #equiv(p: number): number {
        return this.#w[(this.#t.eqtb >> 2) + 2 * p + 1] ?? 0;
    }

    /** The category code of character `c` now. */
    catcode(c: number): number {
        return this.#equiv(this.#layout.catCode + c);
    }

    /** Whether eqtb entry `p` is a control sequence that is not defined. */
    undefined(p: number): boolean {
        return this.type(p) === this.#layout.maxCommand + 1;
    }

    /** The hash entry of the control sequence `name` (with letters only, or any name made with `\csname`), or -1 when
     *  the engine never met it: an entry stays once made, whatever the name means later. */
    entry(name: string): number {
        const bytes = new TextEncoder().encode(name);
        if (bytes.length === 0) return -1;
        let h = bytes[0] ?? 0;
        for (let k = 1; k < bytes.length; k++) h = (h + h + (bytes[k] ?? 0)) % this.#layout.hashPrime;
        for (let p = HASH_BASE + h, steps = 0; p > 0 && steps < 1_000_000; p = this.#next(p), steps++) {
            const t = this.#text(p);
            if (t > 0 && equal(this.#string(t), bytes)) return p;
        }
        return -1;
    }

    /** Whether the control sequence `name` is defined now. */
    defines(name: string): boolean {
        const p = this.entry(name);
        return p >= 0 && !this.undefined(p);
    }

    /** The hash entries that name a control sequence now: every entry with a name on a chain from a hash head. */
    named(): Set<number> {
        const out = new Set<number>();
        const seen = new Set<number>();
        for (let head = HASH_BASE; head < HASH_BASE + this.#layout.hashSize; head++) {
            for (let p = head; p > 0 && !seen.has(p); p = this.#next(p)) {
                seen.add(p);
                if (this.#text(p) > 0) out.add(p);
            }
        }
        return out;
    }

    /** The name of hash entry `p`. Precondition: `p` is in `named()`. */
    nameOf(p: number): string {
        return utf8.decode(this.#string(this.#text(p)));
    }

    /** Every control sequence defined now, with the category codes in force (`NameEntry`). Names come by following
     *  every chain of the hash, and the control symbols and active characters from eqtb. */
    entries(): NameEntry[] {
        const out: NameEntry[] = [];
        const cats: number[] = [];
        for (let c = 0; c < 128; c++) cats.push(this.catcode(c));
        out.push({ n: ' catcodes', c: 'catcodes', p: false, m: cats.join(' ') });
        const add = (p: number, n: string): void => {
            if (this.undefined(p)) return;
            const c = commandName(this.type(p), this.#layout);
            if (!c.endsWith('call')) return void out.push({ n, c, p: false, m: '' });
            const { meaning, isProtected } = this.#meaning(this.#equiv(p));
            out.push({ n, c, p: isProtected, m: meaning });
        };
        for (let c = 0; c < 256; c++) {
            add(1 + c, `￿${String.fromCharCode(c)}`);
            add(SINGLE_BASE + c, String.fromCharCode(c));
        }
        for (const p of this.named()) add(p, this.nameOf(p));
        return out;
    }

    /** How `\meaning` prints the control sequence of token value `q` (TeX's print_cs). */
    #cs(q: number): string {
        if (q < SINGLE_BASE) return String.fromCharCode(q - 1);
        if (q < HASH_BASE - 1) {
            const c = q - SINGLE_BASE;
            return `\\${String.fromCharCode(c)}${this.catcode(c) === 11 ? ' ' : ''}`;
        }
        if (q === HASH_BASE - 1) return '\\csname \\endcsname ';
        const t = this.#text(q);
        return t > 0 ? `\\${latin1(this.#string(t))} ` : '\\IMPOSSIBLE. ';
    }

    /** The meaning of the macro whose token list starts at `ref`, as `\meaning` prints it after `macro:` (TeX's
     *  show_token_list), cut to `MEANING_CUT` bytes; and whether the macro is `\protected`. */
    #meaning(ref: number): { meaning: string; isProtected: boolean } {
        const m = this.#t.mem >> 2;
        let s = '';
        let isProtected = false;
        let params = 0;
        let matchChar = '#';
        let p = this.#w[m + 2 * ref + 1] ?? 0;
        for (let first = true; p > 0 && s.length < MEANING_CUT + 64; first = false) {
            const t = this.#w[m + 2 * p] ?? 0;
            p = this.#w[m + 2 * p + 1] ?? 0;
            if (first && t === PROTECTED_TOKEN) {
                isProtected = true;
                continue;
            }
            if (t >= CS_TOKEN_FLAG) {
                s += this.#cs(t - CS_TOKEN_FLAG);
                continue;
            }
            const cmd = t >> 8;
            const chr = String.fromCharCode(t & 255);
            if (cmd === 13) {
                matchChar = chr;
                s += chr + String.fromCharCode(48 + ++params);
            } else if (cmd === 14) s += '->';
            else if (cmd === 5) s += matchChar + String.fromCharCode(48 + (t & 255));
            else if (cmd === 6) s += chr + chr;
            else s += chr;
        }
        // The bytes are UTF-8 as the engine read them; cut as the server's dumps are, in bytes.
        const bytes = Uint8Array.from(s, c => c.charCodeAt(0) & 255);
        return { meaning: utf8.decode(bytes.subarray(0, MEANING_CUT)), isProtected };
    }
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

function latin1(bytes: Uint8Array): string {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return s;
}

/** The names whose hash or eqtb entry differs between `before` and `after`, two images of one run of the build that
 *  `layout` is of, read in `after` (`names`, which must be of `after`'s memory): the names of the hash, and the control
 *  symbols and active characters, which have only their eqtb entry (named as `entries` names them; a one-letter name
 *  such as `\y` is a control symbol). Only the pages of the two tables that the images do not share are read. Each
 *  comes with whether it is defined in `after`. */
export function changedNames(before: MemoryImage, after: MemoryImage, names: PdftexNames, bytes: Uint8Array, layout: PdftexLayout): { name: string; defined: boolean }[] {
    const t = tables(words(bytes), layout);
    const named = names.named();
    let top = HASH_BASE;
    for (const p of named) top = Math.max(top, p);
    const out = new Map<string, boolean>();
    const page = (image: MemoryImage, p: number): Uint32Array | undefined => image.chunks[p >> 8]?.[p & 255];
    for (const base of [t.hash, t.eqtb]) {
        const start = base + 8 * (base === t.eqtb ? 1 : HASH_BASE);
        const end = base + 8 * (top + 1);
        for (let p = start >>> 12; p < Math.min(after.size, end + 4095) >>> 12; p++) {
            const a = page(before, p);
            const b = page(after, p);
            if (a === b || a === undefined || b === undefined) continue;
            for (let i = 0; i < 1024; i++) {
                if (a[i] === b[i]) continue;
                const address = p * 4096 + 4 * i;
                if (address < start || address >= end) continue;
                const entry = Math.floor((address - base) / 8);
                if (entry < SINGLE_BASE) out.set(`\uffff${String.fromCharCode(entry - 1)}`, !names.undefined(entry));
                else if (entry < SINGLE_BASE + 256) out.set(String.fromCharCode(entry - SINGLE_BASE), !names.undefined(entry));
                else if (named.has(entry)) out.set(names.nameOf(entry), !names.undefined(entry));
            }
        }
    }
    return [...out].map(([name, defined]) => ({ name, defined }));
}

/** Finds the layout of a build in `bytes`, its memory paused after the tables were made with `\@firstoftwo` defined as
 *  LaTeX defines it and the category codes of letters, digits, `\`, `%` and space as LaTeX has them. A search over the
 *  memory (seconds): for the tests, which pin what it finds. Throws when a step finds nothing. */
export function locate(bytes: Uint8Array): PdftexLayout {
    const w = words(bytes);
    const encoder = new TextEncoder();
    const find = (pattern: Uint8Array): number => {
        for (let i = bytes.indexOf(pattern[0] ?? 0); i >= 0 && i <= bytes.length - pattern.length; i = bytes.indexOf(pattern[0] ?? 0, i + 1)) {
            let k = 1;
            while (k < pattern.length && bytes[i + k] === pattern[k]) k++;
            if (k === pattern.length) return i;
        }
        return -1;
    };
    // The pool starts with the printable forms of the first strings; str_start with 0, 3, 6, ... (each ^^X is three).
    const pool = find(encoder.encode('^^@^^A^^B^^C^^D'));
    if (pool < 0) throw new Error('no string pool');
    let ss = -1;
    for (let i = 0; i < w.length - 5 && ss < 0; i++) if (w[i] === 0 && w[i + 1] === 3 && w[i + 2] === 6 && w[i + 3] === 9 && w[i + 4] === 12 && w[i + 5] === 15) ss = i;
    if (ss < 0) throw new Error('no str_start');
    const strings = new Map<string, number[]>();
    for (let k = 256; (w[ss + k + 1] ?? -1) >= (w[ss + k] ?? 0) && (w[ss + k + 1] ?? 0) - (w[ss + k] ?? 0) < 100_000; k++) {
        const s = utf8.decode(bytes.subarray(pool + (w[ss + k] ?? 0), pool + (w[ss + k + 1] ?? 0)));
        strings.set(s, [...(strings.get(s) ?? []), k]);
    }
    const hashOf = (name: string, prime: number): number => {
        const b = encoder.encode(name);
        let h = b[0] ?? 0;
        for (let k = 1; k < b.length; k++) h = (h + h + (b[k] ?? 0)) % prime;
        return h;
    };
    // The hash: primitives sit at hash_base + h(name) or in its chain; a vote on the array's place and the prime.
    const primitives = ['relax', 'def', 'hbox', 'vbox', 'expandafter', 'csname', 'endcsname', 'ifx', 'catcode', 'count', 'edef', 'noexpand', 'futurelet', 'afterassignment'];
    let best = { votes: 0, base: 0, prime: 0 };
    for (const prime of [8501, 1777, 2100, 6007, 10007, 55711, 32749, 45007]) {
        const votes = new Map<number, number>();
        for (const n of primitives) {
            const numbers = new Set(strings.get(n) ?? []);
            const h = hashOf(n, prime);
            for (let i = 1; i < w.length; i += 2) {
                if (!numbers.has(w[i] ?? 0)) continue;
                const base = (i - 1) * 4 - 8 * (HASH_BASE + h);
                votes.set(base, (votes.get(base) ?? 0) + 1);
            }
        }
        for (const [base, v] of votes) if (v > best.votes) best = { votes: v, base, prime };
    }
    if (best.votes < primitives.length / 2) throw new Error(`no hash (${best.votes} votes)`);
    const hash = best.base;
    const hashPrime = best.prime;
    const text = (p: number): number => w[(hash >> 2) + 2 * p + 1] ?? 0;
    const inaccessible = new Set(strings.get('inaccessible') ?? []);
    let hashSize = 0;
    for (let p = HASH_BASE + hashPrime; p < HASH_BASE + 200_000 && hashSize === 0; p++) if (inaccessible.has(text(p))) hashSize = p - HASH_BASE;
    if (hashSize === 0) throw new Error('no frozen_protection');
    const at = (n: string): number => {
        const numbers = new Set(strings.get(n));
        for (let p = HASH_BASE + hashOf(n, hashPrime); p > 0; p = w[(hash >> 2) + 2 * p] ?? 0) if (numbers.has(text(p))) return p;
        return -1;
    };
    // eqtb: \relax = (level 1, relax 0 | equiv 256), \def = (1, def 97 | 0), \hbox = (1, make_box 20 | ·).
    const [relax, def, hbox] = [at('relax'), at('def'), at('hbox')];
    let eqtb = -1;
    for (let i = 0; i < w.length - 1 && eqtb < 0; i++) {
        if (w[i] !== 1 || w[i + 1] !== 256) continue;
        const e = i - 2 * relax;
        if (e >= 0 && w[e + 2 * def] === ((97 << 16) | 1) && w[e + 2 * def + 1] === 0 && w[e + 2 * hbox] === ((20 << 16) | 1)) eqtb = e * 4;
    }
    if (eqtb < 0) throw new Error('no eqtb');
    // \hbox's equiv is vtop_code + hmode = 4 + max_command + 2.
    const maxCommand = (w[(eqtb >> 2) + 2 * hbox + 1] ?? 0) - 6;
    // mem: \@firstoftwo is #1#2->#1: match, match, end_match, out_param 1.
    const ref = w[(eqtb >> 2) + 2 * at('@firstoftwo') + 1] ?? 0;
    let mem = -1;
    for (let i = 0; i < (4 << 20) >> 2 && mem < 0; i++) {
        const base = w[i] ?? 0;
        if (base <= 0 || base % 8 !== 0 || base + 8 * ref + 8 > bytes.length) continue;
        const toks: number[] = [];
        let q = w[(base >> 2) + 2 * ref + 1] ?? 0;
        for (let k = 0; k < 4 && q > 0 && base + 8 * q + 8 <= bytes.length; k++) {
            toks.push(w[(base >> 2) + 2 * q] ?? 0);
            q = w[(base >> 2) + 2 * q + 1] ?? 0;
        }
        if (toks.join() === '3363,3363,3584,1281') mem = base;
    }
    if (mem < 0) throw new Error('no mem');
    // The category codes: letters 11, digits 12, \ 0, % 14, space 10.
    const cat = (c: number): number => (c === 92 ? 0 : c === 37 ? 14 : c === 32 ? 10 : (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ? 11 : c >= 48 && c <= 57 ? 12 : -1);
    let catCode = -1;
    for (let b = HASH_BASE + hashSize; b < HASH_BASE + hashSize + 200_000 && catCode < 0; b++) {
        let all = true;
        for (let c = 32; c < 123 && all; c++) if (cat(c) >= 0 && w[(eqtb >> 2) + 2 * (b + c) + 1] !== cat(c)) all = false;
        if (all) catCode = b;
    }
    if (catCode < 0) throw new Error('no category codes');
    const variable = (value: number): number => {
        for (let i = 0; i < (4 << 20) >> 2; i++) if (w[i] === value) return i * 4;
        throw new Error(`no variable holds ${value}`);
    };
    return {
        vars: { strStart: variable(ss * 4), strPool: variable(pool), hash: variable(hash), eqtb: variable(eqtb), mem: variable(mem) },
        hashPrime,
        hashSize,
        maxCommand,
        catCode,
    };
}

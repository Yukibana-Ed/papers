import { bindKey, languageOf, monaco } from '#lib/editor/monaco.ts';
import type { MergeFile } from './model.svelte.ts';
import { inlineDiff, type Span } from './inline.ts';
import { ignore, kindOf, mapLine, resolveSimple, resolved, shifted, take, takeAll, takeNonConflicting, type Change, type LineEdit, type Side } from './state.ts';

type Editor = ReturnType<typeof monaco.editor.create>;
type Model = ReturnType<typeof monaco.editor.createModel>;

/** The three panes of the merge editor, left to right. */
export type Pane = 'incoming' | 'result' | 'mine';

/** Where one change is in each pane, in pixels from the top of the panes (the editors' boxes line up); a place between
 *  two lines is as tall as its line is drawn (`GAP_LINE`). */
export interface Place {
    readonly index: number;
    readonly incoming: { readonly top: number; readonly bottom: number };
    readonly result: { readonly top: number; readonly bottom: number };
    readonly mine: { readonly top: number; readonly bottom: number };
}

export interface ThreeWayEvents {
    /** Where the changes are on screen now: after scrolling, typing, taking a side, or a new size. */
    places(places: readonly Place[]): void;
}

/** What one file's result was after each version of its text: so that undo and redo bring back what became of the
 *  changes along with the text. Keyed by the model's alternative version id, which undo and redo return to. */
interface FileView {
    readonly models: Record<Pane, Model>;
    readonly states: Map<number, Decided>;
    /** Steps that change no text (a side left out), in the order made, each at the version it was made at: the model's
     *  undo history cannot hold them. `done` are undone last first; `undone` are redone last first. */
    readonly done: Step[];
    readonly undone: Step[];
    views: Partial<Record<Pane, ReturnType<Editor['saveViewState']>>>;
}

/** What became of a file's changes. */
interface Decided {
    readonly changes: Change[];
    readonly whole: Side | null;
}

/** A step that changed what became of the changes but not the text: at version `at`, from `before` to `after`. */
interface Step {
    readonly at: number;
    readonly before: Decided;
    readonly after: Decided;
}

const URI_ROOT = 'merge:///';
/** How thick the line of a place between two lines is drawn, in pixels (`.mg-gap-above`, `.mg-gap-below`). */
export const GAP_LINE = 2;

/** The merge editor: the incoming text on the left, the result in the middle, mine on the right, as IntelliJ's merge
 *  editor lays them out. Only the result can be edited; each change is coloured in all three, and scrolling one pane
 *  scrolls the others to the same place. Taking a side, leaving it out, and typing in the result are all steps of the
 *  result's undo history: undo and redo work from any of the three panes and bring back what became of each change.
 *  Import it only in the browser. */
export class ThreeWay {
    readonly editors: Record<Pane, Editor>;
    private readonly files = new Map<string, FileView>();
    private file: MergeFile | null = null;
    private view: FileView | null = null;
    private decorations: Record<Pane, ReturnType<Editor['createDecorationsCollection']>>;
    private readonly disposables: { dispose(): void }[] = [];
    /** Set while an edit made here is applied: its result is known, so the change listener leaves the changes be. */
    private planned: { changes: Change[]; whole: Side | null } | null = null;
    /** Whether the result's text changed for `planned`. */
    private syncing = false;
    private frame = 0;
    /** The frame that moves to a newly shown file's first change. */
    private first = 0;

    constructor(
        hosts: Record<Pane, HTMLElement>,
        private readonly on: ThreeWayEvents,
    ) {
        const options = (pane: Pane): Parameters<typeof monaco.editor.create>[1] => ({
            theme: 'yk',
            readOnly: pane !== 'result',
            domReadOnly: pane !== 'result',
            fontFamily: "'JetBrains Mono', ui-monospace, monospace",
            fontLigatures: false,
            fontSize: 13,
            lineHeight: 20,
            wordWrap: 'on',
            wrappingIndent: 'same',
            minimap: { enabled: false },
            // The result's: a change's wand sits there.
            glyphMargin: pane === 'result',
            lineNumbersMinChars: 3,
            folding: false,
            renderLineHighlight: pane === 'result' ? 'line' : 'none',
            scrollBeyondLastLine: true,
            overviewRulerLanes: 0,
            hideCursorInOverviewRuler: true,
            overviewRulerBorder: false,
            scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8, useShadows: false, vertical: pane === 'mine' ? 'auto' : 'hidden' },
            padding: { top: 8, bottom: 8 },
            automaticLayout: true,
            unicodeHighlight: { ambiguousCharacters: false },
            quickSuggestions: false,
            contextmenu: pane === 'result',
            useShadowDOM: false,
            guides: { indentation: false },
            stickyScroll: { enabled: false },
            fixedOverflowWidgets: true,
            occurrencesHighlight: 'off',
            selectionHighlight: false,
        });
        this.editors = {
            incoming: monaco.editor.create(hosts.incoming, options('incoming')),
            result: monaco.editor.create(hosts.result, options('result')),
            mine: monaco.editor.create(hosts.mine, options('mine')),
        };
        this.decorations = {
            incoming: this.editors.incoming.createDecorationsCollection(),
            result: this.editors.result.createDecorationsCollection(),
            mine: this.editors.mine.createDecorationsCollection(),
        };
        const K = monaco.KeyMod;
        const C = monaco.KeyCode;
        for (const pane of ['incoming', 'result', 'mine'] as const) {
            const e = this.editors[pane];
            this.disposables.push(
                e.onDidScrollChange(ev => {
                    if (ev.scrollTopChanged) this.follow(pane);
                    this.schedule();
                }),
                e.onDidLayoutChange(() => this.schedule()),
            );
            // Undo and redo are the result's, whichever pane has focus, and take in the steps that change no text.
            this.disposables.push(
                bindKey(e, 'yk.mergeUndo', K.CtrlCmd | C.KeyZ, () => this.undo()),
                bindKey(e, 'yk.mergeRedo', K.CtrlCmd | C.KeyY, () => this.redo()),
                bindKey(e, 'yk.mergeRedoShift', K.CtrlCmd | K.Shift | C.KeyZ, () => this.redo()),
                bindKey(e, 'yk.mergeNext', C.F7, () => this.go(1)),
                bindKey(e, 'yk.mergePrevious', K.Shift | C.F7, () => this.go(-1)),
            );
        }
    }

    /** Shows `file`: its three texts, the result as it stands, and its changes. */
    show(file: MergeFile): void {
        if (this.file && this.view) for (const pane of ['incoming', 'result', 'mine'] as const) this.view.views[pane] = this.editors[pane].saveViewState();
        this.file = file;
        let view = this.files.get(file.path);
        if (!view) {
            const uri = (pane: Pane): ReturnType<typeof monaco.Uri.parse> => monaco.Uri.parse(`${URI_ROOT}${pane}/${file.path}`);
            const make = (pane: Pane, text: string): Model => {
                const m = monaco.editor.createModel(text, languageOf(file.path), uri(pane));
                m.setEOL(monaco.editor.EndOfLineSequence.LF);
                return m;
            };
            view = {
                models: { incoming: make('incoming', file.incoming ?? ''), result: make('result', file.result), mine: make('mine', file.mine ?? '') },
                states: new Map(),
                done: [],
                undone: [],
                views: {},
            };
            const v = view;
            const result = v.models.result;
            v.states.set(result.getAlternativeVersionId(), { changes: file.changes, whole: file.whole });
            this.disposables.push(
                result.onDidChangeContent(ev => {
                    const f = file;
                    const known = v.states.get(result.getAlternativeVersionId());
                    if (this.planned) {
                        f.changes = this.planned.changes;
                        f.whole = this.planned.whole;
                        v.undone.length = 0;
                    } else if (known) {
                        // Undo or redo: the changes as they were at that version.
                        f.changes = known.changes;
                        f.whole = known.whole;
                    } else {
                        let changes = f.changes;
                        for (const c of ev.changes.toSorted((a, b) => b.range.startLineNumber - a.range.startLineNumber)) {
                            const start = c.range.startLineNumber - 1;
                            const end = c.range.endLineNumber;
                            const count = c.text.split('\n').length;
                            changes = shifted(changes, start, end, count, true);
                        }
                        f.changes = changes;
                        f.whole = null;
                        v.undone.length = 0;
                    }
                    f.result = result.getValue(monaco.editor.EndOfLinePreference.LF);
                    v.states.set(result.getAlternativeVersionId(), { changes: f.changes, whole: f.whole });
                    if (f === this.file) this.decorate();
                }),
            );
            this.files.set(file.path, view);
        }
        this.view = view;
        for (const pane of ['incoming', 'result', 'mine'] as const) {
            this.editors[pane].setModel(view.models[pane]);
            const saved = view.views[pane];
            if (saved) this.editors[pane].restoreViewState(saved);
        }
        this.decorate();
        if (!view.views.result) {
            cancelAnimationFrame(this.first);
            this.first = requestAnimationFrame(() => this.go(1, true));
        }
    }

    /** Takes `side`'s part of change `i` into the result, as one step of its undo history. */
    take(i: number, side: Side): void {
        const f = this.file;
        if (!f) return;
        const t = take(f.changes, i, side, f.lines);
        if (t) this.apply([t.edit], { changes: t.changes, whole: null });
    }

    /** Leaves `side`'s part of change `i` out, as one step of the result's undo history (the text does not change). */
    ignore(i: number, side: Side): void {
        const f = this.file;
        const v = this.view;
        if (!f || !v || f.changes[i]?.sides[side] !== 'pending') return;
        const before = { changes: f.changes, whole: f.whole };
        const after = { changes: ignore(f.changes, i, side), whole: f.whole };
        v.done.push({ at: v.models.result.getAlternativeVersionId(), before, after });
        v.undone.length = 0;
        this.decide(after);
    }

    /** Makes `d` what became of the shown file's changes, at the result's version now. */
    private decide(d: Decided): void {
        const f = this.file;
        const v = this.view;
        if (!f || !v) return;
        f.changes = d.changes;
        f.whole = d.whole;
        v.states.set(v.models.result.getAlternativeVersionId(), d);
        this.decorate();
    }

    /** Takes every change that is not a conflict (only `from`'s, with `from`), as one step. */
    takeNonConflicting(from?: Side): void {
        const f = this.file;
        if (!f) return;
        const t = takeNonConflicting(f.changes, f.lines, from);
        if (t.edits.length) this.apply(t.edits, { changes: t.changes, whole: null });
    }

    /** Resolves every conflict whose sides changed different parts of its lines (only change `only`, when given), by
     *  taking both (`resolveSimple`), as one step. */
    resolveSimple(only?: number): void {
        const f = this.file;
        if (!f) return;
        const t = resolveSimple(f.changes, f.lines, only);
        if (t.edits.length) this.apply(t.edits, { changes: t.changes, whole: null });
    }

    /** Makes the whole result `side`'s text, as one step. */
    takeAll(side: Side): void {
        const f = this.file;
        const v = this.view;
        if (!f || !v) return;
        const lines = f.lines[side];
        this.apply([{ start: 0, end: v.models.result.getLineCount(), lines }], { changes: takeAll(f.changes, side), whole: side });
    }

    /** Undoes the last step of the shown file's result: a side left out, or a change of its text. */
    undo(): void {
        const v = this.view;
        if (!v) return;
        const m = v.models.result;
        const step = v.done.at(-1);
        if (step && step.at === m.getAlternativeVersionId()) {
            v.done.pop();
            v.undone.push(step);
            this.decide(step.before);
        } else void m.undo();
    }

    /** Redoes the last step undone. */
    redo(): void {
        const v = this.view;
        if (!v) return;
        const m = v.models.result;
        const step = v.undone.at(-1);
        if (step && step.at === m.getAlternativeVersionId()) {
            v.undone.pop();
            v.done.push(step);
            this.decide(step.after);
        } else void m.redo();
    }

    /** Moves the result's cursor to the next (`dir` 1) or previous (-1) change that waits for a decision (any change
     *  when none waits), and scrolls it into view. `first` starts from the top. */
    go(dir: 1 | -1, first = false): void {
        const f = this.file;
        const e = this.editors.result;
        if (!f || f.changes.length === 0) return;
        const at = first ? (dir === 1 ? -1 : Infinity) : (e.getPosition()?.lineNumber ?? 1) - 1;
        const open = f.changes.filter(c => !resolved(c));
        const list = open.length ? open : f.changes;
        const next = dir === 1 ? (list.find(c => c.result.start > at) ?? list[0]) : (list.findLast(c => c.result.start < at) ?? list.at(-1));
        if (!next) return;
        const line = Math.min(next.result.start + 1, e.getModel()?.getLineCount() ?? 1);
        e.setPosition({ lineNumber: line, column: 1 });
        e.revealLineInCenter(line);
    }

    /** Applies `edits` (each on the lines as they are after the ones before it) to the result as one step of its undo
     *  history, with `after` as what became of the changes. */
    private apply(edits: readonly LineEdit[], after: { changes: Change[]; whole: Side | null }): void {
        const v = this.view;
        if (!v) return;
        const m = v.models.result;
        const f = this.file;
        const before = f ? { changes: f.changes, whole: f.whole } : null;
        const version = m.getAlternativeVersionId();
        this.planned = after;
        try {
            m.pushStackElement();
            for (const e of edits) m.pushEditOperations([], [lineOperation(m, e)], () => null);
            m.pushStackElement();
        } finally {
            this.planned = null;
        }
        // Edits that leave the text as it was (taking a side that reads as the result does) still decide, as a step
        // of its own, as Ignore is.
        if (m.getAlternativeVersionId() === version && before) {
            v.done.push({ at: version, before, after });
            v.undone.length = 0;
            this.decide(after);
        }
        this.editors.result.focus();
    }

    /** Colours each change in all three panes, by what it is and whether it is decided. */
    private decorate(): void {
        const f = this.file;
        if (!f) return;
        const lines = (pane: Pane): number => this.editors[pane].getModel()?.getLineCount() ?? 1;
        const out: Record<Pane, Parameters<ReturnType<Editor['createDecorationsCollection']>['set']>[0][number][]> = { incoming: [], result: [], mine: [] };
        const mark = (pane: Pane, start: number, end: number, cls: string): void => {
            // The margin too, so that the colour runs from the band to the text without a gap.
            if (end > start) {
                out[pane].push({ range: new monaco.Range(start + 1, 1, end, 1), options: { isWholeLine: true, className: cls, marginClassName: cls } });
                return;
            }
            // An empty place: a line between two lines.
            const n = lines(pane);
            const gap = start < n ? { line: start + 1, cls: `${cls} mg-gap-above` } : { line: n, cls: `${cls} mg-gap-below` };
            out[pane].push({ range: new monaco.Range(gap.line, 1, gap.line, 1), options: { isWholeLine: true, className: gap.cls, marginClassName: gap.cls } });
        };
        // The characters a change's lines differ in, against the base's lines there.
        const inline = (pane: Pane, start: number, spans: readonly Span[], cls: string): void => {
            const m = this.editors[pane].getModel();
            if (!m) return;
            const offset = m.getOffsetAt({ lineNumber: start + 1, column: 1 });
            for (const sp of spans) {
                const a = m.getPositionAt(offset + sp.start);
                const b = m.getPositionAt(offset + sp.end);
                out[pane].push({ range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), options: { inlineClassName: cls } });
            }
        };
        const part = (text: readonly string[], r: { start: number; end: number }): string => text.slice(r.start, r.end).join('\n');
        const resultLines = f.result.split('\n');
        for (const c of f.changes) {
            const base = part(f.lines.base, c.base);
            const comparable = c.base.end > c.base.start;
            for (const side of ['incoming', 'mine'] as const) {
                if (c.sides[side] === 'none') continue;
                const open = c.sides[side] === 'pending' && !c.edited;
                const cls = `mg mg-${kindOf(c, side)}${open ? '' : ' mg-done'}`;
                mark(side, c[side].start, c[side].end, cls);
                if (comparable && c[side].end > c[side].start) {
                    const d = inlineDiff(base, part(f.lines[side], c[side]));
                    if (d) inline(side, c[side].start, d.added, `mg-in mg-in-${kindOf(c, side)}${open ? '' : ' mg-done'}`);
                }
            }
            const done = resolved(c);
            mark('result', c.result.start, c.result.end, `mg mg-${kindOf(c, 'result')}${done ? ' mg-done' : ''}`);
            if (!comparable || c.result.end <= c.result.start) continue;
            const now = part(resultLines, c.result);
            const cls = `mg-in mg-in-${kindOf(c, 'result')}${done ? ' mg-done' : ''}`;
            if (now === base) {
                // Still the base's lines: what either side changes in them.
                for (const side of ['incoming', 'mine'] as const) {
                    if (c.sides[side] !== 'pending' || c[side].end <= c[side].start) continue;
                    const d = inlineDiff(base, part(f.lines[side], c[side]));
                    if (d) inline('result', c.result.start, d.removed, cls);
                }
            } else {
                const d = inlineDiff(base, now);
                if (d) inline('result', c.result.start, d.added, cls);
            }
        }
        for (const pane of ['incoming', 'result', 'mine'] as const) this.decorations[pane].set(out[pane]);
        this.schedule();
    }

    /** Scrolls the other panes to where `from` shows, through the changes. */
    private follow(from: Pane): void {
        const f = this.file;
        if (!f || this.syncing) return;
        const e = this.editors[from];
        const line = lineAt(e, e.getScrollTop());
        const toResult =
            from === 'result'
                ? line
                : mapLine(
                      f.changes.map(c => ({ from: c[from], to: c.result })),
                      line,
                  );
        this.syncing = true;
        try {
            for (const pane of ['incoming', 'result', 'mine'] as const) {
                if (pane === from) continue;
                const target =
                    pane === 'result'
                        ? toResult
                        : mapLine(
                              f.changes.map(c => ({ from: c.result, to: c[pane] })),
                              toResult,
                          );
                this.editors[pane].setScrollTop(topAt(this.editors[pane], target));
            }
        } finally {
            this.syncing = false;
        }
    }

    private schedule(): void {
        if (this.frame) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            this.on.places(this.places());
        });
    }

    /** Where each change is in the three panes now. */
    private places(): Place[] {
        const f = this.file;
        if (!f) return [];
        const at = (pane: Pane, r: { start: number; end: number }): { top: number; bottom: number } => {
            const e = this.editors[pane];
            const scroll = e.getScrollTop();
            const n = e.getModel()?.getLineCount() ?? 1;
            if (r.end > r.start) return { top: e.getTopForLineNumber(r.start + 1) - scroll, bottom: e.getBottomForLineNumber(Math.min(r.end, n)) - scroll };
            // A place between two lines: where its line is drawn (`.mg-gap-above` and `.mg-gap-below`), as thick.
            if (r.start < n) {
                const top = e.getTopForLineNumber(r.start + 1) - scroll;
                return { top, bottom: top + GAP_LINE };
            }
            const bottom = e.getBottomForLineNumber(n) - scroll;
            return { top: bottom - GAP_LINE, bottom };
        };
        return f.changes.map((c, index) => ({ index, incoming: at('incoming', c.incoming), result: at('result', c.result), mine: at('mine', c.mine) }));
    }

    /** Releases the three editors, every file's models and the listeners; the instance is unusable afterwards. */
    dispose(): void {
        cancelAnimationFrame(this.frame);
        cancelAnimationFrame(this.first);
        for (const d of this.disposables) d.dispose();
        for (const e of Object.values(this.editors)) e.dispose();
        for (const v of this.files.values()) for (const m of Object.values(v.models)) m.dispose();
        this.files.clear();
    }
}

/** The model operation that makes lines `start` to `end` (exclusive, from 0) of `m` read `lines`. */
function lineOperation(m: Model, e: LineEdit): { range: InstanceType<typeof monaco.Range>; text: string; forceMoveMarkers: boolean } {
    const n = m.getLineCount();
    if (e.end < n) return { range: new monaco.Range(e.start + 1, 1, e.end + 1, 1), text: e.lines.map(l => `${l}\n`).join(''), forceMoveMarkers: true };
    if (e.start === 0) return { range: m.getFullModelRange(), text: e.lines.join('\n'), forceMoveMarkers: true };
    // To the end: with the line break before, which belongs to the line above.
    return {
        range: new monaco.Range(e.start, m.getLineMaxColumn(e.start), n, m.getLineMaxColumn(n)),
        text: e.lines.length ? `\n${e.lines.join('\n')}` : '',
        forceMoveMarkers: true,
    };
}

/** The line (from 0, with a fraction for how far into it) at `top` pixels into `e`'s content. */
function lineAt(e: Editor, top: number): number {
    const n = e.getModel()?.getLineCount() ?? 1;
    let lo = 1;
    let hi = n;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (e.getTopForLineNumber(mid) <= top) lo = mid;
        else hi = mid - 1;
    }
    const start = e.getTopForLineNumber(lo);
    const end = e.getBottomForLineNumber(lo);
    return lo - 1 + (end > start ? Math.max(0, Math.min(1, (top - start) / (end - start))) : 0);
}

/** The pixels into `e`'s content where line `line` (from 0, with a fraction) is. */
function topAt(e: Editor, line: number): number {
    const n = e.getModel()?.getLineCount() ?? 1;
    const whole = Math.floor(line);
    if (whole >= n) return e.getBottomForLineNumber(n) + (line - n) * 20;
    const start = e.getTopForLineNumber(whole + 1);
    return start + (line - whole) * (e.getBottomForLineNumber(whole + 1) - start);
}

<script lang="ts">
    import Icon from '#lib/ui/Icon.svelte';
    import { dialogFocus } from '#lib/ui/focus.ts';
    import { tip } from '#lib/ui/tooltip.ts';
    import type { Session } from '#lib/session.svelte.ts';
    import type { MergeFile, MergePlan } from './model.svelte.ts';
    import { kindOf, resolveSimple, resolved, simpleLines, type Change, type Side } from './state.ts';
    import type { Pane, Place, ThreeWay } from './three-way.ts';
    import type { WholeView } from './whole-view.ts';
    import BytesView from '#lib/ui/BytesView.svelte';

    /** The merge window: the files the branch's new head changed on the left, each to take from one side or to open,
     *  and the three-way merge editor of the open file on the right (incoming, result, mine). Apply makes the results
     *  the session's once every file is decided; closing keeps the merge as it is for later. A file that is not text shows
     *  both sides as what they are (an image, a PDF's pages) through the content frame. */
    let { session: s, plan, contentOrigin }: { session: Session; plan: MergePlan; contentOrigin: string } = $props();

    const SIDE = 300;
    const SIDE_MIN = 220;
    const SIDE_MAX = 560;
    /** The gap between two panes: the column of a change's buttons, beside the side's text, then the band's slope. */
    const GAP = 60;
    const ICONS = 34;
    /** How far a band's corners are rounded: the design system's small radius (`--yk-radius-sm`). */
    const ROUND = 6;
    let side = $state(clampSide(Number(readPref('papers.merge.side')) || SIDE));
    let hosts = $state<Partial<Record<Pane, HTMLElement>>>({});
    let editor = $state.raw<ThreeWay | null>(null);
    let places = $state.raw<readonly Place[]>([]);
    let panesHeight = $state(0);
    let wholeHost = $state<HTMLElement | null>(null);
    let whole = $state.raw<WholeView | null>(null);

    const file = $derived<MergeFile | undefined>(plan.file(plan.current));
    const short = (sha: string): string => sha.slice(0, 7);

    function readPref(key: string): string | null {
        try {
            return localStorage.getItem(key);
        } catch {
            return null;
        }
    }
    function writePref(key: string, value: string): void {
        try {
            localStorage.setItem(key, value);
        } catch {
            // A remembered width is a convenience.
        }
    }
    function clampSide(w: number): number {
        return Math.round(Math.max(SIDE_MIN, Math.min(SIDE_MAX, w)));
    }

    $effect(() => {
        const h = hosts;
        if (!h.incoming || !h.result || !h.mine) return;
        const els = { incoming: h.incoming, result: h.result, mine: h.mine };
        let gone = false;
        let made: ThreeWay | null = null;
        void import('./three-way.ts').then(({ ThreeWay }) => {
            if (gone) return;
            made = new ThreeWay(els, { places: (p) => (places = p) });
            editor = made;
        });
        return () => {
            gone = true;
            made?.dispose();
            editor = null;
        };
    });

    $effect(() => {
        const f = file;
        if (editor && f && !f.entire) editor.show(f);
    });

    $effect(() => {
        const host = wholeHost;
        if (!host) return;
        let gone = false;
        let made: WholeView | null = null;
        void import('./whole-view.ts').then(({ WholeView }) => {
            if (gone) return;
            made = new WholeView(host);
            whole = made;
        });
        return () => {
            gone = true;
            made?.dispose();
            whole = null;
        };
    });

    /** A side of the open file when it is not text: absent from that side, being read, read, or why it was not. */
    type Preview = 'absent' | 'loading' | { readonly bytes: Uint8Array; readonly why: undefined } | { readonly bytes: undefined; readonly why: string };
    let previews = $state.raw<{ readonly path: string; readonly incoming: Preview; readonly mine: Preview } | null>(null);
    $effect(() => {
        const f = file;
        if (!f || !f.binary) return;
        const path = f.path;
        const load = (sha: string | null): Promise<Preview> =>
            sha === null
                ? Promise.resolve('absent')
                : s.blobBytes(sha).then(
                      (bytes) => ({ bytes, why: undefined }),
                      (e: unknown) => ({ bytes: undefined, why: e instanceof Error && e.message !== '' ? e.message : 'GitHub did not give it' }),
                  );
        previews = { path, incoming: f.incoming === null ? 'absent' : 'loading', mine: f.mine === null ? 'absent' : 'loading' };
        void Promise.all([load(f.incoming), load(f.mine)]).then(([incoming, mine]) => {
            if (previews?.path === path) previews = { path, incoming, mine };
        });
    });

    /** The side a file taken whole shows: the one taken, else the one that has it, the new head's first. */
    const shown = (f: MergeFile): Side => f.whole ?? (f.incoming !== null ? 'incoming' : 'mine');
    $effect(() => {
        const f = file;
        if (!whole || !f || !f.entire || f.binary) return;
        const at = shown(f);
        whole.show(at === 'incoming' || f.from === null ? f.path : f.from, f[at] ?? f.base ?? '');
    });

    function open(path: string): void {
        plan.current = path;
    }
    function close(): void {
        s.mergeOpen = false;
    }
    function takeFile(f: MergeFile, from: Side): void {
        open(f.path);
        // `show` runs from the effect; the file's models must be shown before the whole result is replaced.
        if (!editor || f.entire) return f.takeWhole(from);
        editor.show(f);
        editor.takeAll(from);
    }

    function onKey(e: KeyboardEvent): void {
        const inEditor = e.target instanceof Element && e.target.closest('.monaco-editor') !== null;
        if (e.key === 'Escape' && !inEditor) {
            e.preventDefault();
            close();
        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void s.applyMerge();
        } else if (!inEditor && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
            e.preventDefault();
            if (e.shiftKey) editor?.redo();
            else editor?.undo();
        } else if (!inEditor && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
            e.preventDefault();
            editor?.redo();
        } else if (e.key === 'F7') {
            e.preventDefault();
            editor?.go(e.shiftKey ? -1 : 1);
        }
    }
    function onRowKey(e: KeyboardEvent, path: string): void {
        const row = e.currentTarget;
        if (!(row instanceof HTMLElement) || e.target !== row) return;
        const rows = [...(row.parentElement?.querySelectorAll<HTMLElement>('.row') ?? [])];
        const i = rows.indexOf(row);
        if (e.key === 'ArrowDown') rows[i + 1]?.focus();
        else if (e.key === 'ArrowUp') rows[i - 1]?.focus();
        else if (e.key === 'Enter') open(path);
        else return;
        e.preventDefault();
    }

    // --- the divider of the side list ----------------------------------------------------------------------------

    function setSide(w: number): void {
        side = clampSide(w);
        writePref('papers.merge.side', String(side));
    }
    function onResizeDown(e: PointerEvent): void {
        const handle = e.currentTarget;
        if (!(handle instanceof HTMLElement)) return;
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        const left = handle.previousElementSibling?.getBoundingClientRect().left ?? 0;
        const move = (ev: PointerEvent): void => setSide(ev.clientX - left);
        const up = (): void => {
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', up);
            document.body.classList.remove('resizing');
        };
        document.body.classList.add('resizing');
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
    }
    function onResizeKey(e: KeyboardEvent): void {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        setSide(side + (e.key === 'ArrowLeft' ? -16 : 16));
    }

    // --- the bands between the panes ---------------------------------------------------------------------------------

    /** The band joining a change's lines in two panes across the gap between them (`a` in the left pane, `b` in the
     *  right one): level beside the buttons on the `at` side, then a straight slope, its corners rounded. An end at a
     *  place between two lines is exactly as thick as that place's line (`Place`), so the two read as one. */
    function band(a: { top: number; bottom: number }, b: { top: number; bottom: number }, at: 'left' | 'right'): string {
        const l = a;
        const r = b;
        // Where the slope starts and ends: after the buttons, and short of the far edge so that the corner there rounds.
        const x0 = at === 'left' ? ICONS : ROUND;
        const x1 = at === 'left' ? GAP - ROUND : GAP - ICONS;
        const top = rounded([
            [0, l.top],
            [x0, l.top],
            [x1, r.top],
            [GAP, r.top],
        ]);
        const bottom = rounded([
            [GAP, r.bottom],
            [x1, r.bottom],
            [x0, l.bottom],
            [0, l.bottom],
        ]);
        return `${top} ${bottom.replace(/^M/, 'L')} Z`;
    }

    /** A path through `points` whose inner corners are rounded by `ROUND` pixels (less where a segment is shorter). */
    function rounded(points: readonly (readonly [number, number])[]): string {
        const first = points[0];
        if (!first) return '';
        let d = `M${first[0]} ${first[1]}`;
        for (let i = 1; i < points.length; i++) {
            const p = points[i];
            const prev = points[i - 1];
            const next = points[i + 1];
            if (!p || !prev) continue;
            if (!next) {
                d += ` L${p[0]} ${p[1]}`;
                continue;
            }
            const toward = (q: readonly [number, number]): [number, number] => {
                const dx = q[0] - p[0];
                const dy = q[1] - p[1];
                const len = Math.hypot(dx, dy);
                const k = len === 0 ? 0 : Math.min(ROUND, len / 2) / len;
                return [p[0] + dx * k, p[1] + dy * k];
            };
            const [ax, ay] = toward(prev);
            const [bx, by] = toward(next);
            d += ` L${ax} ${ay} Q${p[0]} ${p[1]} ${bx} ${by}`;
        }
        return d;
    }
    const visible = (y: number): boolean => y >= -4 && y <= panesHeight - 16;
    const changeAt = (i: number): Change | undefined => file?.changes[i];
    /** Whether the file has a non-conflicting change waiting (on `from`, or on either side for null). */
    const waiting = (from: Side | null): boolean => file?.changes.some((c) => !c.conflict && !resolved(c) && (from === null || c.sides[from] === 'pending')) ?? false;
    /** Whether the file has a conflict "Resolve simple conflicts" resolves. */
    const simple = $derived(file ? resolveSimple(file.changes, file.lines).edits.length > 0 : false);
    /** Whether "Resolve simple conflict" resolves change `c` of the open file. */
    const simpleAt = (c: Change): boolean => (file ? simpleLines(c, file.lines) !== null : false);

    const letter = (k: ReturnType<MergeFile['kind']>): string => (k === 'added' ? 'A' : k === 'deleted' ? 'D' : k === 'modified' ? 'M' : k === 'moved' ? 'R' : '');
    const kindName = (k: ReturnType<MergeFile['kind']>): string => (k === 'added' ? 'added' : k === 'deleted' ? 'deleted' : k === 'moved' ? 'renamed' : 'modified');
    /** What a side did to a file taken whole, in git's words; null when it left it as it was. */
    const did = (f: MergeFile, by: Side): string | null => {
        const k = f.kind(by);
        if (k === null) return null;
        if (k === 'moved') return f.incoming === f.base ? 'renamed' : 'renamed, modified';
        return kindName(k);
    };
    /** Whether the open file's merge editor works: a file merged by lines. */
    const lines = $derived(file !== undefined && !file.entire);
</script>

{#snippet path(f: string)}
    {@const i = f.lastIndexOf('/')}
    {#if i >= 0}<span class="dir">{f.slice(0, i + 1)}</span>{/if}<span class="name">{f.slice(i + 1)}</span>
{/snippet}

{#snippet sideActions(f: MergeFile, cls: string)}
    <span class={cls}>
        <button type="button" class="yk-btn yk-btn--ghost btn-xs" onclick={(e) => (e.stopPropagation(), takeFile(f, 'incoming'))} {...tip('Accept incoming', null, f.incoming === null ? 'deletes the file' : 'whole file')}
            >Accept incoming</button
        >
        <button type="button" class="yk-btn yk-btn--ghost btn-xs" onclick={(e) => (e.stopPropagation(), takeFile(f, 'mine'))} {...tip('Accept mine', null, f.mine === null ? 'leaves the file out' : 'whole file')}
            >Accept mine</button
        >
    </span>
{/snippet}

<div class="merge-scrim"></div>
<div class="popover merge-pop" role="dialog" aria-label="Merge" tabindex="-1" {@attach dialogFocus} onkeydown={onKey}>
    <div class="side" style:width="{side}px">
        <div class="list-head">
            <Icon name="update" size={14} />
            <span>Merge</span>
            <span class="mono" {...tip(`Incoming ${short(plan.to)}`, null, `${s.branch} on GitHub`)}>{short(plan.to)}</span>
            {#if plan.status !== 'ahead'}<span class="yk-chip yk-chip--yellow" {...tip('Rewritten', null, `merged from ${short(plan.from)}'s common commit`)}>rewritten</span>{/if}
            <span class="grow"></span>
            <span class="mono soft">{plan.files.length}</span>
        </div>
        <ul class="list" role="listbox" aria-label="Files">
            {#each plan.files as f (f.path)}
                {@const k = f.kind('incoming')}
                {@const mineChanged = f.kind('mine') !== null}
                <li
                    class="row"
                    class:yk-tint={plan.current === f.path}
                    class:deleted={f.incoming === null}
                    role="option"
                    tabindex="-1"
                    aria-selected={plan.current === f.path}
                    onclick={() => open(f.path)}
                    onkeydown={(e) => onRowKey(e, f.path)}
                    {...tip(f.from === null ? f.path : `${f.from} → ${f.path}`, 'Enter', mineChanged ? `${kindName(k)} in ${s.branch} and in the session` : `${kindName(k)} in ${s.branch}`)}
                >
                    <span class="st st-{letter(k)}">{letter(k)}</span>
                    <span class="path">{#if f.from !== null}<span class="dir">{`${f.from} → `}</span>{/if}{@render path(f.path)}</span>
                    {#if f.done}
                        <span class="ok"><Icon name="check" size={13} /></span>
                    {:else if f.entire}
                        <span class="nums"><span class={f.kind('mine') === null ? 'soft' : 'd'}>1</span></span>
                    {:else}
                        <span class="nums">
                            {#if f.conflicts}<span class="d">{f.conflicts}</span>{/if}
                            {#if f.left - f.conflicts}<span class="soft">{f.left - f.conflicts}</span>{/if}
                        </span>
                    {/if}
                    {@render sideActions(f, 'acts')}
                </li>
            {/each}
        </ul>
        <div class="foot">
            <span class="branch mono"><Icon name="branch" size={13} />{s.branch}</span>
            <span class="grow"></span>
            <button type="button" class="yk-btn yk-btn--ghost btn-sm" onclick={() => s.discardMerge()} {...tip('Abort', null, 'drops this merge')}>Abort</button>
            <button
                type="button"
                class="yk-btn yk-btn--primary btn-sm"
                disabled={plan.left > 0 || s.updating}
                onclick={() => void s.applyMerge()}
                {...tip('Apply', 'Ctrl+Enter', plan.left > 0 ? `${plan.left} change${plan.left === 1 ? '' : 's'} left` : `the session moves to ${short(plan.to)}`)}>Apply</button
            >
        </div>
    </div>
    <!-- A focusable separator is a widget: the arrow keys move it. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
        class="resizer"
        role="separator"
        aria-orientation="vertical"
        aria-valuenow={side}
        aria-valuemin={SIDE_MIN}
        aria-valuemax={SIDE_MAX}
        tabindex="0"
        onpointerdown={onResizeDown}
        ondblclick={() => setSide(SIDE)}
        onkeydown={onResizeKey}
        {...tip('Resize', '← →', 'double-click resets')}
    ></div>
    <div class="main">
        <div class="bar">
            {#if file}
                <span class="fname">{#if file.from !== null}<span class="dir">{`${file.from} → `}</span>{/if}{@render path(file.path)}</span>
                {#if file.left}<span class="soft mono">{file.left} left</span>{/if}
            {/if}
            <span class="grow"></span>
            <button type="button" class="yk-icon-btn mini" disabled={!lines} onclick={() => editor?.go(-1)} {...tip('Previous change', 'Shift+F7')}><Icon name="up" size={15} /></button>
            <button type="button" class="yk-icon-btn mini" disabled={!lines} onclick={() => editor?.go(1)} {...tip('Next change', 'F7')}><Icon name="down" size={15} /></button>
            <span class="sep"></span>
            <button type="button" class="yk-icon-btn mini" disabled={!lines || !waiting('incoming')} onclick={() => editor?.takeNonConflicting('incoming')} {...tip('Accept non-conflicting incoming')}
                ><Icon name="takeRight" size={15} /></button
            >
            <button type="button" class="yk-icon-btn mini" disabled={!lines || !waiting(null)} onclick={() => editor?.takeNonConflicting()} {...tip('Accept all non-conflicting changes')}
                ><Icon name="takeBoth" size={15} /></button
            >
            <button type="button" class="yk-icon-btn mini" disabled={!lines || !waiting('mine')} onclick={() => editor?.takeNonConflicting('mine')} {...tip('Accept non-conflicting mine')}
                ><Icon name="takeLeft" size={15} /></button
            >
            <button type="button" class="yk-icon-btn mini" disabled={!lines || !simple} onclick={() => editor?.resolveSimple()} {...tip('Resolve simple conflicts', null, 'both sides’ words')}
                ><Icon name="wand" size={15} /></button
            >
            <span class="sep"></span>
            <button type="button" class="yk-icon-btn mini" onclick={close} {...tip('Close', 'Esc', 'keeps the merge')}><Icon name="x" size={15} /></button>
        </div>
        <div class="stage">
        <div class="whole" class:hidden={!file?.entire}>
        {#if file?.entire}
            {@const f = file}
            <div class="whole-head">
                <span class="head" {...tip('Incoming', null, `${s.branch} at ${short(plan.to)}`)}
                    ><span>Incoming</span><span class="mono soft">{short(plan.to)}</span>{#if did(f, 'incoming')}<span class="yk-chip">{did(f, 'incoming')}</span>{/if}</span
                >
                <span class="head" {...tip('Mine', null, `${short(plan.from)} + uncommitted changes`)}
                    ><span>Mine</span><span class="soft">working tree</span>{#if f.mine === null}<span class="yk-chip">absent</span>{:else if did(f, 'mine')}<span class="yk-chip">{did(f, 'mine')}</span>{/if}</span
                >
                <span class="grow"></span>
                <span class="choice" role="group" aria-label="Take">
                    <button type="button" class="yk-btn btn-sm {f.whole === 'incoming' ? 'yk-btn--primary' : 'yk-btn--secondary'}" aria-pressed={f.whole === 'incoming'} onclick={() => takeFile(f, 'incoming')} {...tip('Accept incoming', null, f.incoming === null ? 'deletes the file' : f.from !== null ? `renames it to ${f.path}` : 'whole file')}
                        >Accept incoming</button
                    >
                    <button type="button" class="yk-btn btn-sm {f.whole === 'mine' ? 'yk-btn--primary' : 'yk-btn--secondary'}" aria-pressed={f.whole === 'mine'} onclick={() => takeFile(f, 'mine')} {...tip('Accept mine', null, f.mine === null ? 'leaves the file out' : f.from !== null ? `keeps it at ${f.from}` : 'whole file')}
                        >Accept mine</button
                    >
                </span>
            </div>
            {#if f.binary}
                {@const name = f.path.split('/').at(-1) ?? f.path}
                <div class="whole-sides">
                    {#each ['incoming', 'mine'] as const as at (at)}
                        {@const p = previews?.path === f.path ? previews[at] : undefined}
                        <div class="whole-side" class:taken={f.whole === at} data-side={at}>
                            {#if p === 'absent'}
                                <div class="whole-blob"><span class="yk-chip">{at === 'incoming' ? 'deleted' : 'absent'}</span></div>
                            {:else if p !== undefined}
                                {#key `${f.path}\0${at}`}
                                    <BytesView bytes={p === 'loading' ? undefined : p.bytes} {name} why={p === 'loading' ? undefined : p.why} dark={s.dark} {contentOrigin} />
                                {/key}
                            {/if}
                        </div>
                    {/each}
                </div>
            {/if}
        {/if}
        <div class="whole-body" class:hidden={!file?.entire || file.binary} bind:this={wholeHost}></div>
        </div>
        <div class="heads" class:covered={!lines}>
            <span class="head" {...tip('Incoming', null, `${s.branch} at ${short(plan.to)}`)}><span>Incoming</span><span class="mono soft">{short(plan.to)}</span>{#if file?.incoming === null}<span class="yk-chip">deleted</span>{/if}</span>
            <span class="gap"></span>
            <span class="head" {...tip('Result', null, 'what the session will hold')}><span>Result</span></span>
            <span class="gap"></span>
            <span class="head" {...tip('Mine', null, `${short(plan.from)} + uncommitted changes`)}><span>Mine</span><span class="soft">working tree</span>{#if file?.mine === null}<span class="yk-chip">absent</span>{/if}</span>
        </div>
        <div class="panes" class:covered={!lines} bind:clientHeight={panesHeight}>
            <div class="pane" bind:this={hosts.incoming}></div>
            <div class="gutter">
                <svg width={GAP} height={panesHeight} aria-hidden="true">
                    {#each places as p (p.index)}
                        {@const c = changeAt(p.index)}
                        {#if c && c.sides.incoming !== 'none'}
                            <path d={band(p.incoming, p.result, 'left')} class="band mg-{kindOf(c, 'incoming')}" class:done={c.sides.incoming !== 'pending' || c.edited} />
                        {/if}
                    {/each}
                </svg>
                {#each places as p (p.index)}
                    {@const c = changeAt(p.index)}
                    {#if c && c.sides.incoming === 'pending' && !c.edited && visible(p.incoming.top)}
                        <span class="acts-in" style:top="{p.incoming.top}px">
                            <button type="button" class="take" onclick={() => editor?.ignore(p.index, 'incoming')} {...tip('Ignore')}><Icon name="x" size={12} /></button>
                            <button type="button" class="take" onclick={() => editor?.take(p.index, 'incoming')} {...tip('Accept', null, c.sides.mine === 'applied' ? 'after mine' : null)}
                                ><Icon name="takeRight" size={13} /></button
                            >
                        </span>
                    {/if}
                {/each}
            </div>
            <div class="pane-wrap">
                <div class="pane" bind:this={hosts.result}></div>
                {#each places as p (p.index)}
                    {@const c = changeAt(p.index)}
                    {#if c && visible(p.result.top) && simpleAt(c)}
                        <button type="button" class="take wand" style:top="{p.result.top + 1}px" onclick={() => editor?.resolveSimple(p.index)} {...tip('Resolve simple conflict', null, 'both sides’ words')}
                            ><Icon name="wand" size={12} /></button
                        >
                    {/if}
                {/each}
            </div>
            <div class="gutter">
                <svg width={GAP} height={panesHeight} aria-hidden="true">
                    {#each places as p (p.index)}
                        {@const c = changeAt(p.index)}
                        {#if c && c.sides.mine !== 'none'}
                            <path d={band(p.result, p.mine, 'right')} class="band mg-{kindOf(c, 'mine')}" class:done={c.sides.mine !== 'pending' || c.edited} />
                        {/if}
                    {/each}
                </svg>
                {#each places as p (p.index)}
                    {@const c = changeAt(p.index)}
                    {#if c && c.sides.mine === 'pending' && !c.edited && visible(p.mine.top)}
                        <span class="acts-mine" style:top="{p.mine.top}px">
                            <button type="button" class="take" onclick={() => editor?.take(p.index, 'mine')} {...tip('Accept', null, c.sides.incoming === 'applied' ? 'after incoming' : null)}
                                ><Icon name="takeLeft" size={13} /></button
                            >
                            <button type="button" class="take" onclick={() => editor?.ignore(p.index, 'mine')} {...tip('Ignore')}><Icon name="x" size={12} /></button>
                        </span>
                    {/if}
                {/each}
            </div>
            <div class="pane" bind:this={hosts.mine}></div>
        </div>
        </div>
    </div>
</div>

<style>
    .merge-scrim {
        position: fixed;
        inset: 0;
        background: oklch(from var(--yk-ink) l c h / 0.16);
        z-index: 45;
        animation: fade-in var(--yk-motion-fast) var(--yk-motion-ease);
    }
    .merge-pop {
        position: fixed;
        inset: 0;
        margin: auto;
        width: min(1680px, calc(100vw - 64px));
        height: calc(100vh - 48px);
        padding: 0;
        display: flex;
        overflow: hidden;
        z-index: 50;
        border-radius: var(--yk-radius-lg);
    }
    .side {
        flex: none;
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 8px;
        min-height: 0;
        border-right: 1px solid var(--yk-line);
    }
    .grow {
        flex: 1;
    }
    .soft {
        color: var(--yk-soft);
    }
    .list-head {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 4px 8px;
        font-size: var(--yk-font-size-xs);
        color: var(--yk-soft);
    }
    .list-head > span:nth-child(2) {
        color: var(--yk-ink);
        font-weight: var(--yk-font-weight-bold);
    }
    .list {
        list-style: none;
        margin: 0;
        padding: 0;
        overflow: auto;
        min-height: 0;
        flex: 1;
    }
    .row {
        --row-bg: var(--yk-sunken);
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 0 6px 0 8px;
        height: 30px;
        border-radius: var(--yk-radius-sm);
        cursor: pointer;
        position: relative;
    }
    .row:hover {
        background: var(--yk-sunken);
    }
    .row.yk-tint {
        --row-bg: var(--yk-accent-bg);
    }
    .row:focus-visible {
        outline: var(--yk-focus-width) solid var(--yk-ink);
        outline-offset: -2px;
        background: var(--row-bg);
    }
    .path {
        font-family: var(--yk-font-family-mono);
        font-size: 12.5px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        min-width: 0;
        flex: 1;
    }
    .dir {
        color: var(--yk-soft);
    }
    .row.deleted .path .name {
        text-decoration: line-through;
    }
    .st {
        font-family: var(--yk-font-family-mono);
        font-size: 11px;
        font-weight: var(--yk-font-weight-bold);
        width: 14px;
        text-align: center;
        flex: none;
    }
    .st-M {
        color: var(--yk-info);
    }
    .st-A {
        color: var(--yk-ok);
    }
    .st-D {
        color: var(--yk-danger);
    }
    .st-R {
        color: var(--yk-info);
    }
    .hidden {
        display: none !important;
    }
    /* The merge editor stays laid out under a file taken whole, so that it is ready, at its size, for the next. */
    .stage {
        position: relative;
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
    }
    .covered {
        visibility: hidden;
    }
    .whole {
        position: absolute;
        inset: 0;
        z-index: 1;
        display: flex;
        flex-direction: column;
        background: var(--yk-surface);
    }
    .whole-head {
        display: flex;
        align-items: center;
        gap: 16px;
        padding: 8px 12px;
        border-bottom: 1px solid var(--yk-line);
        font-size: var(--yk-font-size-xs);
    }
    .whole-head .head {
        flex: none;
        padding: 0;
    }
    .choice {
        display: inline-flex;
        gap: 6px;
    }
    .whole-body {
        flex: 1;
        min-height: 0;
    }
    .whole-sides {
        flex: 1;
        min-height: 0;
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 1px;
        background: var(--yk-line);
    }
    .whole-side {
        position: relative;
        min-width: 0;
        background: var(--yk-surface);
        box-shadow: inset 0 0 0 2px transparent;
    }
    .whole-side.taken {
        box-shadow: inset 0 0 0 2px var(--yk-accent);
    }
    .whole-blob {
        height: 100%;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 8px;
        color: var(--yk-soft);
    }
    .nums {
        font-family: var(--yk-font-family-mono);
        font-size: var(--yk-font-size-xs);
        display: flex;
        gap: 6px;
        flex: none;
    }
    .d {
        color: var(--yk-danger);
    }
    .ok {
        color: var(--yk-ok);
        display: inline-flex;
        flex: none;
    }
    .acts {
        position: absolute;
        right: 2px;
        top: 0;
        bottom: 0;
        align-items: center;
        display: none;
        gap: 2px;
        padding-left: 18px;
        background: linear-gradient(to right, transparent, var(--row-bg) 16px);
    }
    .row:is(:hover, :focus-visible, :has(:focus-visible)) .acts {
        display: flex;
    }
    .mini {
        width: 24px;
        height: 24px;
    }
    .foot {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 2px 2px 0 6px;
    }
    .branch {
        display: inline-flex;
        gap: 5px;
        align-items: center;
        color: var(--yk-soft);
        font-size: var(--yk-font-size-xs);
    }
    .resizer {
        width: 9px;
        margin: 0 -5px 0 -4px;
        flex: none;
        cursor: col-resize;
        position: relative;
        z-index: 3;
        touch-action: none;
    }
    .resizer::after {
        content: '';
        position: absolute;
        top: 0;
        bottom: 0;
        left: 4px;
        width: 1px;
    }
    .resizer:hover::after,
    .resizer:focus-visible::after,
    :global(body.resizing) .resizer::after {
        background: var(--yk-ink);
        width: 2px;
        left: 3.5px;
    }
    .resizer:focus-visible {
        outline: none;
    }
    .main {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        min-height: 0;
    }
    .bar {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 10px 6px 14px;
        border-bottom: 1px solid var(--yk-line);
        min-height: 40px;
        box-sizing: border-box;
    }
    .fname {
        font-family: var(--yk-font-family-mono);
        font-size: 13px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        min-width: 0;
    }
    .sep {
        width: 1px;
        height: 18px;
        background: var(--yk-line);
        margin: 0 2px;
    }
    .heads {
        display: flex;
        align-items: center;
        height: 28px;
        border-bottom: 1px solid var(--yk-line);
        font-size: var(--yk-font-size-xs);
    }
    .head {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 0 12px;
    }
    .heads .gap {
        width: 60px;
        flex: none;
    }
    .panes {
        flex: 1;
        min-height: 0;
        display: flex;
        background: var(--yk-code-bg, var(--yk-surface));
    }
    .pane,
    .pane-wrap {
        flex: 1;
        min-width: 0;
        position: relative;
    }
    .pane-wrap {
        display: flex;
    }
    /* In the result's glyph margin, beside the conflict's first line. */
    .wand {
        position: absolute;
        left: 2px;
        z-index: 2;
    }
    .gutter {
        width: 60px;
        flex: none;
        position: relative;
        overflow: hidden;
    }
    .gutter svg {
        position: absolute;
        inset: 0;
    }
    /* The edges of the editors beside it, drawn over the bands that cross them. */
    .gutter::before,
    .gutter::after {
        content: '';
        position: absolute;
        top: 0;
        bottom: 0;
        width: 1px;
        background: var(--yk-line);
        z-index: 1;
        pointer-events: none;
    }
    .gutter::before {
        left: 0;
    }
    .gutter::after {
        right: 0;
    }
    /* A little stronger than the colour behind the text, which the band joins. */
    .band.mg-modified {
        fill: oklch(from var(--yk-info) l c h / 0.24);
    }
    .band.mg-added {
        fill: oklch(from var(--yk-ok) l c h / 0.24);
    }
    .band.mg-deleted {
        fill: oklch(from var(--yk-soft) l c h / 0.24);
    }
    .band.mg-conflict {
        fill: oklch(from var(--yk-danger) l c h / 0.22);
    }
    .band.done {
        fill: oklch(from var(--yk-soft) l c h / 0.1);
    }
    .acts-in,
    .acts-mine {
        position: absolute;
        display: flex;
        gap: 0;
        z-index: 2;
    }
    .acts-in {
        left: 1px;
    }
    .acts-mine {
        right: 1px;
    }
    .acts-in,
    .acts-mine {
        width: 32px;
        justify-content: center;
    }
    .take {
        width: 16px;
        height: 18px;
        display: grid;
        place-items: center;
        padding: 0;
        border: 0;
        border-radius: var(--yk-radius-sm);
        background: none;
        color: var(--yk-soft);
        cursor: pointer;
    }
    .take:hover {
        background: var(--yk-hover, var(--yk-sunken));
        color: var(--yk-ink);
    }
    .take:focus-visible {
        outline: var(--yk-focus-width) solid var(--yk-ink);
    }

    /* The changes in the three editors (Monaco's own elements: global). */
    :global(.mg.mg-modified) {
        background: oklch(from var(--yk-info) l c h / 0.14);
    }
    :global(.mg.mg-added) {
        background: oklch(from var(--yk-ok) l c h / 0.14);
    }
    :global(.mg.mg-deleted) {
        background: oklch(from var(--yk-soft) l c h / 0.14);
    }
    :global(.mg.mg-conflict) {
        background: oklch(from var(--yk-danger) l c h / 0.13);
    }
    :global(.mg.mg-done) {
        background: oklch(from var(--yk-soft) l c h / 0.05);
    }
    /* The characters a change differs in from the base, inside its lines. */
    :global(.mg-in.mg-in-modified) {
        background: oklch(from var(--yk-info) l c h / 0.3);
    }
    :global(.mg-in.mg-in-added) {
        background: oklch(from var(--yk-ok) l c h / 0.3);
    }
    :global(.mg-in.mg-in-deleted) {
        background: oklch(from var(--yk-soft) l c h / 0.3);
    }
    :global(.mg-in.mg-in-conflict) {
        background: oklch(from var(--yk-danger) l c h / 0.28);
    }
    :global(.mg-in.mg-done) {
        background: oklch(from var(--yk-soft) l c h / 0.14);
    }
    /* A place between two lines: a line exactly as thick as the band's end there (GAP_LINE), in the band's colour. */
    :global(.mg.mg-gap-above) {
        background: none;
        box-shadow: inset 0 2px 0 0 var(--gap);
    }
    :global(.mg.mg-gap-below) {
        background: none;
        box-shadow: inset 0 -2px 0 0 var(--gap);
    }
    :global(.mg-gap-above.mg-modified),
    :global(.mg-gap-below.mg-modified) {
        --gap: oklch(from var(--yk-info) l c h / 0.24);
    }
    :global(.mg-gap-above.mg-added),
    :global(.mg-gap-below.mg-added) {
        --gap: oklch(from var(--yk-ok) l c h / 0.24);
    }
    :global(.mg-gap-above.mg-deleted),
    :global(.mg-gap-below.mg-deleted) {
        --gap: oklch(from var(--yk-soft) l c h / 0.24);
    }
    :global(.mg-gap-above.mg-conflict),
    :global(.mg-gap-below.mg-conflict) {
        --gap: oklch(from var(--yk-danger) l c h / 0.22);
    }
    :global(.mg-gap-above.mg-done),
    :global(.mg-gap-below.mg-done) {
        --gap: oklch(from var(--yk-soft) l c h / 0.1);
    }
</style>

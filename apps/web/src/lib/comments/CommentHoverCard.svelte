<script lang="ts">
    import CommentNode from './CommentNode.svelte';
    import type { CommentHover } from './hover.svelte.ts';
    import type { CommentOps } from './ops.ts';
    import { ThreadView } from './thread-view.svelte.ts';

    /** The card over commented text: every thread of the marks under the pointer, the first already showing its
     *  replies, each a thread as the Comments panel shows it. It opens at the pointer, under the line (above when there
     *  is no room), then grows from the edge nearest the text, so nothing it showed moves. Loaded with the comment
     *  editor. */
    let { hover, ops }: { hover: CommentHover; ops: CommentOps } = $props();

    const threads = $derived(hover.ids.flatMap((id) => ops.session.visibleThreads.filter((t) => t.id === id && !t.draft)));
    const views = new Map<string, ThreadView>();
    let card = $state<HTMLDivElement | null>(null);
    let at = $state({ left: 0, top: 0 });
    /** The edge the card keeps once shown: its top below the text, or its bottom above it. */
    let edge: { top: number } | { bottom: number } | null = null;
    let shownFor = '';

    function viewOf(id: string, first: boolean): ThreadView {
        let v = views.get(id);
        if (!v) {
            v = new ThreadView();
            v.rootOpen = first;
            views.set(id, v);
        }
        return v;
    }

    function place(): void {
        if (!card) return;
        const a = hover.anchor;
        const w = card.offsetWidth;
        const h = card.offsetHeight;
        // At the pointer along the line (its left edge a little before it), never past the window's edges; vertically
        // by the line.
        const left = Math.max(8, Math.min(hover.x - 24, innerWidth - w - 8));
        let top: number;
        if (edge === null) {
            top = a.bottom + 4;
            if (top + h > innerHeight - 8 && a.top - h - 4 > 8) top = a.top - h - 4;
            top = Math.max(8, Math.min(top, innerHeight - h - 8));
            edge = top >= a.bottom ? { top } : { bottom: top + h };
        } else top = Math.max(8, Math.min('top' in edge ? edge.top : edge.bottom - h, innerHeight - h - 8));
        at = { left, top };
    }

    $effect(() => {
        const key = hover.ids.join(' ');
        if (key !== shownFor) {
            shownFor = key;
            edge = null;
            views.clear();
        }
        void hover.anchor;
        if (!card) return;
        place();
        const ro = new ResizeObserver(place);
        ro.observe(card);
        return () => ro.disconnect();
    });

    $effect(() => {
        if (hover.open && threads.length === 0) hover.hide();
    });

    // Opened from the keyboard (pinned at once): the keys go to the card, Tab reaches its buttons.
    $effect(() => {
        if (card && hover.pinned && !card.contains(document.activeElement)) card.focus();
    });
</script>

<svelte:window
    onpointerdown={(e) => {
        if (hover.pinned && e.target instanceof Element && !e.target.closest('.hv-card, .composer-tools, .tip')) hover.hide();
    }}
    onkeydown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented) hover.hide();
    }}
    onresize={() => hover.hide()}
/>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
    bind:this={card}
    class="hv-card"
    role="dialog"
    aria-label="Comments"
    tabindex="-1"
    style:left="{at.left}px"
    style:top="{at.top}px"
    onpointerenter={() => hover.pointerInside(true)}
    onpointerleave={() => hover.pointerInside(false)}
    onpointerdown={() => (hover.pinned = true)}
    onfocusin={() => (hover.pinned = true)}
>
    {#each threads as t, i (t.id)}
        {@const view = viewOf(t.id, i === 0)}
        <section class="hv-thread">
            <CommentNode c={t.root} depth={0} thread={t} {ops} {view} hover />
        </section>
    {/each}
</div>

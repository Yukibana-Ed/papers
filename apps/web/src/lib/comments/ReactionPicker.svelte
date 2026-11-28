<script lang="ts">
    import { reactionsFor } from '#lib/model/reactions.ts';
    import type { Comment, Thread } from '#lib/model/types.ts';
    import Icon from '#lib/ui/Icon.svelte';
    import { dialogFocus } from '#lib/ui/focus.ts';
    import { popup } from '#lib/ui/popup.ts';
    import { tip } from '#lib/ui/tooltip.ts';
    import type { CommentOps } from './ops.ts';

    /** The button that reacts to comment `c`, and the emoji it offers (the thread's: `reactionsFor`). Choosing one adds
     *  my reaction, or takes it back when I had it, and closes. */
    let { c, thread, ops }: { c: Comment; thread: Thread; ops: CommentOps } = $props();
    let btn = $state<HTMLButtonElement>();
    let open = $state(false);
    const me = $derived(ops.session.me);
</script>

<button
    type="button"
    class="yk-icon-btn icon-xs"
    aria-haspopup="menu"
    aria-expanded={open}
    bind:this={btn}
    onclick={(e) => {
        e.stopPropagation();
        open = !open;
    }}
    {...tip('React')}
>
    <Icon name="smile" size={14} />
</button>
{#if open && btn}
    <div class="react-pop" popover="manual" role="menu" aria-label="React" {@attach popup(btn, 'below', () => (open = false), 'inline')} {@attach dialogFocus}>
        {#each reactionsFor(thread.source) as r (r.emoji)}
            <button
                type="button"
                class="react-opt"
                role="menuitemcheckbox"
                aria-checked={c.reactions?.[r.emoji]?.includes(me) ?? false}
                onclick={(e) => {
                    e.stopPropagation();
                    open = false;
                    ops.session.react(thread.id, c.id, r.emoji);
                }}
                {...tip(r.name)}>{r.emoji}</button
            >
        {/each}
    </div>
{/if}

<script lang="ts">
    import type { Comment, Thread } from '#lib/model/types.ts';
    import Avatar from '#lib/ui/Avatar.svelte';
    import Icon from '#lib/ui/Icon.svelte';
    import { dialogFocus } from '#lib/ui/focus.ts';
    import { popup } from '#lib/ui/popup.ts';
    import { tip } from '#lib/ui/tooltip.ts';
    import { displayName, type CommentOps } from './ops.ts';
    import type { ThreadView } from './thread-view.svelte.ts';

    /** The ⋯ menu of comment `c`: Assign to (a team thread's open first comment), Open in Comments (in a hover card),
     *  then Edit and Delete comment (my own comment of a team thread). No button when it would be empty. */
    let { c, thread, ops, view, isRoot, hover }: { c: Comment; thread: Thread; ops: CommentOps; view: ThreadView; isRoot: boolean; hover: boolean } = $props();
    const s = $derived(ops.session);
    const canAssign = $derived(isRoot && thread.source === 'team' && !thread.root.resolved);
    const canOpen = $derived(isRoot && hover);
    const mine = $derived(c.author === s.me && thread.source === 'team' && c.deleted !== true);
    const people = $derived([s.me, ...Object.keys(s.users).filter((id) => id !== s.me)].filter((id) => id in s.users));
    let btn = $state<HTMLButtonElement>();
    let assignBtn = $state<HTMLButtonElement>();
    let open = $state(false);
    let sub = $state(false);

    function close(): void {
        sub = false;
        open = false;
    }

    /** Closes the menu, then does `act`. */
    function choose(e: Event, act: () => void): void {
        e.stopPropagation();
        close();
        act();
    }
</script>

{#if canAssign || canOpen || mine}
    <button
        type="button"
        class="yk-icon-btn icon-xs"
        aria-haspopup="menu"
        aria-expanded={open}
        bind:this={btn}
        onclick={(e) => {
            e.stopPropagation();
            if (open) close();
            else open = true;
        }}
        {...tip('More')}
    >
        <Icon name="more" size={14} />
    </button>
{/if}
{#if open && btn}
    <div class="ctx-menu cm-menu" popover="manual" role="menu" aria-label="Comment" {@attach popup(btn, 'below', close)} {@attach dialogFocus}>
        {#if canAssign}
            <button
                type="button"
                class="row-btn"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={sub}
                bind:this={assignBtn}
                onclick={(e) => {
                    e.stopPropagation();
                    sub = !sub;
                }}
                onpointerenter={() => (sub = true)}
                onkeydown={(e) => {
                    if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        sub = true;
                    }
                }}
            >
                Assign to
                <span class="grow"></span>
                <Icon name="chevronRight" size={14} />
            </button>
        {/if}
        {#if canOpen}
            <button type="button" class="row-btn" role="menuitem" onpointerenter={() => (sub = false)} onclick={(e) => choose(e, () => ops.focusItem(thread.id, { open: true }))}>
                Open in Comments
                <span class="grow"></span>
                <span class="tip-kbd">Ctrl+Shift+M</span>
            </button>
        {/if}
        {#if mine}
            <button type="button" class="row-btn" role="menuitem" onpointerenter={() => (sub = false)} onclick={(e) => choose(e, () => view.edit(c.id, c.body))}>Edit</button>
            <div class="pop-sep"></div>
            <button
                type="button"
                class="row-btn is-danger"
                role="menuitem"
                onpointerenter={() => (sub = false)}
                onclick={(e) =>
                    choose(e, () => {
                        if (view.compose === c.id) view.compose = null;
                        s.deleteComment(thread.id, c.id);
                    })}
            >
                Delete comment
            </button>
        {/if}
        {#if sub && assignBtn}
            <div
                class="ctx-menu cm-menu"
                popover="manual"
                role="menu"
                aria-label="Assign to"
                tabindex="-1"
                {@attach popup(
                    assignBtn,
                    'right',
                    () => {
                        sub = false;
                        assignBtn?.focus();
                    },
                )}
                {@attach dialogFocus}
                onkeydown={(e) => {
                    if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        e.stopPropagation();
                        sub = false;
                        assignBtn?.focus();
                    }
                }}
            >
                {#each people as id (id)}
                    <button type="button" class="row-btn" role="menuitemradio" aria-checked={thread.assignee === id} onclick={(e) => choose(e, () => s.assign(thread.id, id))}>
                        <Avatar user={s.users[id]} size={18} />
                        {id === s.me ? 'You' : (s.users[id]?.name ?? displayName(undefined))}
                        <span class="grow"></span>
                        {#if thread.assignee === id}<Icon name="check" size={14} />{/if}
                    </button>
                {/each}
                {#if thread.assignee !== undefined}
                    <div class="pop-sep"></div>
                    <button type="button" class="row-btn" role="menuitem" onclick={(e) => choose(e, () => s.assign(thread.id, null))}>Unassign</button>
                {/if}
            </div>
        {/if}
    </div>
{/if}

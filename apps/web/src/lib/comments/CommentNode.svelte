<script lang="ts">
    import { isShown, repliesUnder } from '#lib/model/threads.ts';
    import type { Comment, Thread } from '#lib/model/types.ts';
    import Avatar from '#lib/ui/Avatar.svelte';
    import Icon from '#lib/ui/Icon.svelte';
    import { tip } from '#lib/ui/tooltip.ts';
    import CommentBody from './CommentBody.svelte';
    import CommentNode from './CommentNode.svelte';
    import Composer from './Composer.svelte';
    import { plainText } from './markdown.ts';
    import { displayName, type CommentOps } from './ops.ts';
    import { replyTargets, type ThreadView } from './thread-view.svelte.ts';

    /** One comment, the same at every depth: who and when, its actions, its text, then its replies behind a count that
     *  folds them (the arrow at the left edge, the line beside the replies folds them too). Reply opens the thread's one
     *  box at the end of this comment's replies, where the reply will land. A deleted comment with replies shows as
     *  "Deleted comment" above them. A GitHub thread is flat: replies go under its first comment only. In a hover card
     *  (`hover`) the first comment can open the thread in the Comments panel. */
    let { c, depth, thread, ops, view, hover = false }: { c: Comment; depth: number; thread: Thread; ops: CommentOps; view: ThreadView; hover?: boolean } = $props();

    const s = $derived(ops.session);
    const isRoot = $derived(depth === 0);
    const flat = $derived(thread.source === 'github');
    const mine = $derived(c.author === s.me && !flat && c.deleted !== true);
    const kids = $derived(repliesUnder(c));
    const composing = $derived(view.compose === c.id);
    const open = $derived(composing || (isRoot ? view.rootOpen : (view.folds[c.id] ?? true)));
    const canReply = $derived(!thread.root.resolved && c.deleted !== true && (!flat || isRoot));
    const name = (id: string): string => (id === s.me ? 'You' : displayName(s.users[id]?.name));
    const last = $derived(kids.at(-1));
    const faces = $derived([...new Set(kids.map((k) => k.author))].slice(0, 4));

    function toggle(e: Event): void {
        e.stopPropagation();
        const next = !open;
        if (!next && composing) view.compose = null;
        if (isRoot) view.rootOpen = next;
        else view.folds[c.id] = next;
    }

    function reply(e: Event): void {
        e.stopPropagation();
        if (composing) view.compose = null;
        else {
            view.replyTo(c.id);
            // The first comment's replies open with the box, and stay open once the reply is sent.
            if (isRoot) view.rootOpen = true;
        }
    }

    function move(dir: -1 | 1): void {
        const list = replyTargets(thread);
        const i = list.indexOf(c.id);
        if (list.length < 2) return;
        const to = list[(i + dir + list.length) % list.length];
        if (to !== undefined) view.moveReply(to);
    }
</script>

{#if isShown(c)}
    {#if c.resolved && !isRoot && !view.shownResolved[c.id]}
        <div class="cm-node">
            <button
                type="button"
                class="cm-fold"
                onclick={(e) => {
                    e.stopPropagation();
                    view.shownResolved[c.id] = true;
                }}
                {...tip('Show', null, 'resolved')}
            >
                <Icon name="check" size={12} />
                <Avatar user={s.users[c.author]} size={16} />
                <span class="cm-fold-text">{plainText(c.body)}</span>
                {#if kids.length > 0}<span class="cm-fold-n">+{kids.length}</span>{/if}
            </button>
        </div>
    {:else}
        <div class="cm-node" class:is-target={composing} class:is-resolved={c.resolved}>
            {#if c.deleted}
                <div class="cm-head cm-tomb">
                    <span class="cm-tomb-icon"><Icon name="trash" size={12} /></span>
                    <span>Deleted comment</span>
                </div>
            {:else}
                <div class="cm-head">
                    <Avatar user={s.users[c.author]} />
                    <span class="cm-author">{name(c.author)}</span>
                    {#if flat && isRoot}<span class="gh-badge" {...tip('GitHub review thread', null, 'flat, resolved as a whole')}><Icon name="github" size={11} /></span>{/if}
                    <span class="cm-when">{c.when}</span>
                    {#if c.edited}<span class="cm-when" {...tip('Edited', null, c.edited)}>· edited</span>{/if}
                    <span class="grow"></span>
                    <span class="cm-acts">
                        {#if mine}
                            <button
                                type="button"
                                class="yk-icon-btn icon-xs"
                                onclick={(e) => {
                                    e.stopPropagation();
                                    view.edit(c.id, c.body);
                                }}
                                {...tip('Edit')}
                            >
                                <Icon name="edit" size={14} />
                            </button>
                            <button
                                type="button"
                                class="yk-icon-btn icon-xs"
                                onclick={(e) => {
                                    e.stopPropagation();
                                    if (view.compose === c.id) view.compose = null;
                                    ops.session.deleteComment(thread.id, c.id);
                                }}
                                {...tip('Delete', null, kids.length > 0 ? 'its replies stay' : isRoot ? 'removes the thread' : null)}
                            >
                                <Icon name="trash" size={14} />
                            </button>
                        {/if}
                        {#if !flat || isRoot}
                            <button
                                type="button"
                                class="yk-icon-btn icon-xs"
                                onclick={(e) => {
                                    e.stopPropagation();
                                    ops.session.resolve(thread.id, c.id, !c.resolved);
                                    view.shownResolved[c.id] = false;
                                }}
                                {...tip(c.resolved ? 'Reopen' : 'Resolve', null, flat ? 'on GitHub' : isRoot ? 'closes the whole thread' : 'closes this reply and its answers')}
                            >
                                <Icon name={c.resolved ? 'undo' : 'check'} size={14} />
                            </button>
                        {/if}
                        {#if isRoot && hover}
                            <button
                                type="button"
                                class="yk-icon-btn icon-xs"
                                onclick={(e) => {
                                    e.stopPropagation();
                                    ops.focusItem(thread.id, { open: true });
                                }}
                                {...tip('Open in Comments', 'Ctrl+Shift+M')}
                            >
                                <Icon name="open" size={14} />
                            </button>
                        {/if}
                    </span>
                </div>
                {#if view.editing === c.id}
                    <div class="cm-edit">
                        <Composer
                            autofocus
                            placeholder="Edit comment"
                            sendLabel="Save"
                            initial={view.drafts[`e:${c.id}`] ?? c.body}
                            onDraft={(m) => (view.drafts[`e:${c.id}`] = m)}
                            onCancel={() => (view.editing = null)}
                            onSend={(text) => {
                                ops.session.editComment(thread.id, c.id, text);
                                delete view.drafts[`e:${c.id}`];
                                view.editing = null;
                            }}
                        />
                    </div>
                {:else}
                    <div class="cm-text" class:clamp={isRoot && hover && !open && kids.length > 0}><CommentBody markdown={c.body} /></div>
                {/if}
                {#if c.replacement !== undefined}
                    <div class="cm-sugg">
                        <span class="sg-del-t">{thread.quote}</span>
                        <span class="sg-ins-t">{c.replacement}</span>
                        {#if !c.resolved}
                            <button
                                type="button"
                                class="yk-icon-btn icon-xs"
                                onclick={(e) => {
                                    e.stopPropagation();
                                    ops.acceptReplacement(thread.id, c.id);
                                }}
                                {...tip('Accept', null, 'applies it and resolves this reply')}
                            >
                                <Icon name="check" size={14} />
                            </button>
                        {/if}
                    </div>
                {/if}
            {/if}
            {#if kids.length > 0 || canReply}
                <div class="cm-foot" class:has-fold={kids.length > 0}>
                    {#if kids.length > 0 && last}
                        <button type="button" class="cm-more" aria-expanded={open} onclick={toggle} {...tip(open ? 'Hide replies' : 'Show replies')}>
                            <span class="cm-chev"><Icon name="chevron" size={12} /></span>
                            {#if !open}
                                <span class="cm-faces">
                                    {#each faces as f (f)}<Avatar user={s.users[f]} size={16} />{/each}
                                </span>
                            {/if}
                            <span>{kids.length} {kids.length === 1 ? 'reply' : 'replies'}</span>
                        </button>
                        {#if !open}<span class="cm-last">· {name(last.author)} {last.when}</span>{/if}
                    {/if}
                    {#if canReply}
                        <button type="button" class="cm-reply" aria-pressed={composing} onclick={reply} {...tip('Reply', null, flat ? 'on GitHub' : `to ${name(c.author)}`)}>Reply</button>
                    {/if}
                </div>
            {/if}
            {#if open && (kids.length > 0 || composing)}
                <div class="cm-kids">
                    {#if kids.length > 0}
                        <button type="button" class="cm-line" tabindex="-1" aria-label="Hide replies" onclick={toggle} {...tip('Hide replies')}></button>
                    {/if}
                    {#each c.replies as r (r.id)}
                        <CommentNode c={r} depth={depth + 1} {thread} {ops} {view} {hover} />
                    {/each}
                    {#if composing}
                        <div class="cm-compose">
                            <Avatar user={s.users[s.me]} />
                            <Composer
                                autofocus
                                placeholder={flat ? 'Reply on GitHub' : c.deleted ? 'Reply' : `Reply to ${name(c.author)}`}
                                sendLabel="Reply"
                                initial={view.drafts[`r:${c.id}`] ?? ''}
                                onDraft={(m) => (view.drafts[`r:${c.id}`] = m)}
                                onMove={move}
                                onCancel={() => (view.compose = null)}
                                onSend={(text) => {
                                    ops.session.reply(thread.id, c.id, text);
                                    delete view.drafts[`r:${c.id}`];
                                    view.compose = null;
                                }}
                            />
                        </div>
                    {/if}
                </div>
            {/if}
        </div>
    {/if}
{/if}

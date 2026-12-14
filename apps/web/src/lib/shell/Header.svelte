<script lang="ts">
    import AccountButton from '#lib/account/AccountButton.svelte';
    import type { Viewer } from '#lib/github/token.ts';
    import CommitReview from '#lib/review/CommitReview.svelte';
    import MergeWindow from '#lib/merge/MergeWindow.svelte';
    import { dialogFocus } from '#lib/ui/focus.ts';
    import { keepInView } from '#lib/ui/place.ts';
    import type { Session } from '#lib/session.svelte.ts';
    import Avatar from '#lib/ui/Avatar.svelte';
    import Icon from '#lib/ui/Icon.svelte';
    import { tip } from '#lib/ui/tooltip.ts';
    import BranchMenu from './BranchMenu.svelte';

    /** The one thin row at the top: project, branch, head commit, what is uncommitted, the pull request, and the
     *  actions: Suggest, Commit, Commands. */
    let {
        session: s,
        onOpenFile,
        onGoTo,
        onPalette,
        onShowReview,
        contentOrigin,
        account,
    }: {
        session: Session;
        onOpenFile: (f: string) => void;
        onGoTo: (file: string, line: number, column: number) => void;
        onPalette: () => void;
        onShowReview: () => void;
        contentOrigin: string;
        /** Who is signed in, for the account menu; null in the demo. */
        account: Viewer | null;
    } = $props();
</script>

<header class="bar">
    <h1 class="sr-only">{s.repo.name}</h1>
    <a class="brand" href="/" {...tip('Projects', null, 'back to all papers')}>
        <img src="/logo.svg" alt="" width="18" height="18" />
    </a>
    <span class="proj" {...tip(s.repo.name, null, `${s.repo.owner}/${s.repo.name}`)}>{s.repo.name}</span>
    {#if s.upstream && !s.readOnly}
        <button
            type="button"
            class="yk-icon-btn update"
            class:busy={s.updating}
            data-merging={s.merge ? '' : undefined}
            disabled={s.updating}
            onclick={() => void s.openMerge()}
            {...tip(s.merge ? 'Continue merge' : 'Update', null, s.upstream.status === 'ahead' ? `${s.branch} has new commits` : `${s.branch} was rewritten`)}
        >
            <Icon name="update" />
        </button>
    {/if}

    {#if s.branchNames.length > 1}
        <span class="anchor">
            <button type="button" class="chip-btn" class:is-open={s.popover === 'branch'} data-popover-anchor onclick={() => s.togglePopover('branch')} {...tip('Branch', null, `switches session · git switch ${s.branch}`)}>
                <Icon name="branch" size={14} />
                <span>{s.branch}</span>
                {#if s.others.length > 0}
                    <span class="avatars">
                        {#each s.others as u (u)}<Avatar user={s.users[u]} size={16} />{/each}
                    </span>
                {/if}
                <Icon name="chevron" size={12} />
            </button>
            {#if s.popover === 'branch'}<BranchMenu session={s} />{/if}
        </span>
    {/if}
    <span class="anchor hide-xs">
        <button type="button" class="chip-btn mono" class:is-open={s.popover === 'log'} data-popover-anchor onclick={() => s.togglePopover('log')} {...tip(`Head ${s.head.hash}`, null, 'on GitHub · git pull to get it')}>
            <Icon name="commit" size={14} />
            {s.head.hash}
        </button>
        {#if s.popover === 'log'}
            <div class="popover pop-log" role="dialog" {@attach keepInView} {@attach dialogFocus} aria-label="Log">
                {#each s.commits.slice(0, 8) as c, i (c.hash + i)}
                    <div class="log-row">
                        <span class="mono hash">{c.hash}</span>
                        <span class="log-msg">{c.msg}</span>
                        <Avatar user={s.users[c.author]} size={16} />
                        <span class="muted">{c.when}</span>
                    </div>
                {/each}
            </div>
        {/if}
    </span>
    {#if s.uncommitted > 0}
        <span class="yk-chip yk-chip--yellow pending hide-xs" {...tip(`${s.uncommitted} uncommitted`, null, 'session edits your clone cannot see')}>+{s.uncommitted}</span>
    {/if}
    {#if s.sync === 'paused'}
        <span class="yk-chip yk-chip--yellow" {...tip('Live sync paused', null, 'edits sync again tomorrow')}><Icon name="alert" />Paused</span>
    {:else if s.sync === 'offline'}
        <span class="yk-chip" {...tip('Offline', null, 'edits are kept and sent on reconnect')}><Icon name="alert" />Offline</span>
    {/if}
    {#if s.pr}
        <button type="button" class="chip-btn" onclick={onShowReview} {...tip(`PR #${s.pr.number}`, null, s.pr.title)}>
            <Icon name="pr" size={14} />#{s.pr.number}
            <span class="pr-ok"><Icon name="check" size={11} /></span>
        </button>
    {/if}

    <span class="grow"></span>

    {#if s.present.length > 0}
        <span class="present" role="group" aria-label="Here now">
            {#each s.present as u (u)}
                {@const theirs = s.presence.filter((p) => p.user === u)}
                {@const at = theirs.find((p) => !p.idle) ?? theirs[0]}
                {@const idle = theirs.every((p) => p.idle)}
                {@const where = `${idle ? 'idle · ' : ''}${at?.file ?? ''}:${at?.line ?? ''}`}
                <button
                    type="button"
                    class="present-one"
                    data-idle={idle ? '' : undefined}
                    onclick={() => at && onGoTo(at.file, at.line, at.column ?? 1)}
                    {...tip(u === s.me ? `${s.users[u]?.name ?? u} (you)` : (s.users[u]?.name ?? u), null, u === s.me ? `another window · ${where}` : where)}
                >
                    <Avatar user={s.users[u]} size={22} />
                </button>
            {/each}
        </span>
    {/if}

    <div class="yk-segmented seg-xs narrow-only" role="group" aria-label="Pane">
        <button type="button" aria-pressed={s.narrowPane === 'source'} onclick={() => (s.narrowPane = 'source')} {...tip('Source', 'Ctrl+J')}>Source</button>
        <button type="button" aria-pressed={s.narrowPane === 'preview'} onclick={() => (s.narrowPane = 'preview')} {...tip('Preview', 'Ctrl+J')}
            >Preview{#if s.buildErrors.length}<span class="seg-error" aria-label="{s.buildErrors.length} errors"></span>{/if}</button
        >
    </div>

    <button type="button" class="yk-btn yk-btn--ghost btn-sm" aria-pressed={s.suggestMode} disabled={s.readOnly} onclick={() => (s.suggestMode = !s.suggestMode)} {...tip(s.suggestMode ? 'Suggesting' : 'Suggest', 'Ctrl+Alt+S', 'edits become suggestions')}>
        <Icon name="suggest" size={14} />
        <span class="hide-sm">{s.suggestMode ? 'Suggesting' : 'Suggest'}</span>
    </button>
    <button
        type="button"
        class="yk-btn yk-btn--primary btn-sm"
        data-popover-anchor
        data-done={s.justCommitted ? '' : undefined}
        disabled={s.readOnly || (!s.uncommitted && !s.justCommitted)}
        onclick={() => s.togglePopover('commit')}
        {...tip('Commit', 'Ctrl+S', `commit the session's changes to ${s.branch}`)}
    >
        {s.justCommitted ? '✓ Committed' : 'Commit'}
    </button>
    <button type="button" class="yk-icon-btn" onclick={onPalette} {...tip('Commands', 'Ctrl+K')}>
        <Icon name="command" />
    </button>
    {#if account}<AccountButton login={account.login} name={account.name} />{/if}

    {#if s.popover === 'commit'}
        <CommitReview session={s} {onOpenFile} />
    {/if}
    {#if s.mergeOpen && s.merge}
        <MergeWindow session={s} plan={s.merge} {contentOrigin} />
    {/if}
</header>

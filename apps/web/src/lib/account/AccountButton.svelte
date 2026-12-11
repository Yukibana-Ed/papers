<script lang="ts">
    import { forget } from '#lib/github/cache.ts';
    import { githubUser } from '#lib/model/user.ts';
    import Avatar from '#lib/ui/Avatar.svelte';
    import Icon from '#lib/ui/Icon.svelte';
    import { dialogFocus } from '#lib/ui/focus.ts';
    import { popup } from '#lib/ui/popup.ts';
    import { tip } from '#lib/ui/tooltip.ts';

    /** The signed-in person's picture; it opens a menu with who they are on GitHub and Sign out. Signing out forgets what
     *  this browser kept of GitHub (blobs, file lists, the project list), then ends the sign-in. */
    let { login, name }: { login: string; name: string } = $props();
    const user = $derived(githubUser(login, name));
    let btn = $state<HTMLButtonElement>();
    let form = $state<HTMLFormElement>();
    let open = $state(false);
    let leaving = $state(false);

    async function signOut(e: SubmitEvent): Promise<void> {
        e.preventDefault();
        if (leaving) return;
        leaving = true;
        await forget();
        try {
            for (const key of Object.keys(localStorage)) if (key.startsWith('yukibana-papers/projects/')) localStorage.removeItem(key);
        } catch {
            // Storage switched off: nothing was kept.
        }
        form?.submit();
    }
</script>

<button type="button" class="account" aria-haspopup="menu" aria-expanded={open} bind:this={btn} onclick={() => (open = !open)} {...tip(name, null, `@${login}`)}>
    <Avatar {user} size={24} />
</button>
{#if open && btn}
    <div class="ctx-menu" popover="manual" role="menu" aria-label="Account" {@attach popup(btn, 'below', () => (open = false))} {@attach dialogFocus}>
        <a class="row-btn" role="menuitem" href="https://github.com/{login}" target="_blank" rel="noopener">
            <Avatar {user} size={16} />
            <span class="who">{name}</span>
            <span class="grow"></span>
            <span class="muted">@{login}</span>
        </a>
        <div class="pop-sep"></div>
        <form method="POST" action="/auth/logout" bind:this={form} onsubmit={(e) => void signOut(e)}>
            <button type="submit" class="row-btn" role="menuitem" disabled={leaving}>
                <Icon name="signout" size={14} />
                Sign out
            </button>
        </form>
    </div>
{/if}

<style>
    .account {
        display: inline-flex;
        padding: 0;
        border: 0;
        border-radius: 50%;
        background: none;
        cursor: pointer;
    }
    .account:focus-visible {
        outline: 1px solid var(--yk-ink);
        outline-offset: 2px;
    }
    .who {
        font-weight: var(--yk-font-weight-semibold);
    }
    a.row-btn {
        text-decoration: none;
    }
    .grow {
        flex: 1;
    }
</style>

<script lang="ts">
    import type { ViewportRect } from '@yukibana/papers-frame-protocol';
    import { untrack } from 'svelte';
    import { place } from '#lib/ui/place.ts';
    import Composer from './Composer.svelte';

    /** The comment box under selected text, `anchor` (in the preview, or in the source editor): it shows as soon as there
     *  is one, centred below it (above when there is no room), without taking the focus unless `autofocus`, so copying
     *  still works. Typing in the preview moves into it (`type`). It stays while it holds text or the focus, and goes on
     *  Escape and after posting (then `onClose`), or when the selection goes (`anchor` null) and it is empty. Each time it
     *  goes, for whichever reason, `onHide` is called after. With `follow`, it stands by that box instead, where the text
     *  it is on has moved to since (the editor scrolled). Every change to its text goes to `onDraft`. With `allowTarget`,
     *  it offers to post as a team note or to the pull request's review. Loaded with the comment editor. */
    let {
        anchor,
        onPost,
        onClose,
        onHide,
        onDraft,
        follow = null,
        autofocus = false,
        allowTarget = false,
    }: {
        anchor: ViewportRect | null;
        onPost: (markdown: string, target: 'team' | 'github') => void;
        onClose?: () => void;
        onHide?: () => void;
        onDraft?: (markdown: string) => void;
        follow?: ViewportRect | null;
        autofocus?: boolean;
        allowTarget?: boolean;
    } = $props();

    let draft = $state('');
    let focused = $state(false);
    // svelte-ignore state_referenced_locally
    let target = $state<'team' | 'github'>(allowTarget ? 'github' : 'team');
    /** Remounts the editor: with what was typed in the preview, and the focus. */
    let generation = $state(0);
    // svelte-ignore state_referenced_locally
    let focusNext = $state(autofocus);
    /** Closed (posted or Escape) until the preview's selection goes or moves. */
    let dismissed = $state(false);
    /** Where the box stands: the selection's last box, kept while the box has text. */
    let at = $state<ViewportRect | null>(null);
    let box = $state<HTMLDivElement | null>(null);
    let pos = $state({ left: 0, top: 0 });

    $effect(() => {
        if (anchor === null) {
            dismissed = false;
            if (draft === '' && !focused) at = null;
        } else if (!dismissed) at = anchor;
    });

    const shown = $derived(at !== null && !dismissed);

    let wasShown = false;
    $effect(() => {
        if (shown) wasShown = true;
        else if (wasShown) {
            wasShown = false;
            untrack(() => onHide?.());
        }
    });

    $effect(() => {
        const a = follow ?? at;
        if (!shown || !box || !a) return;
        const size = { width: box.offsetWidth, height: box.offsetHeight };
        const p = place({ left: a.left, top: a.top, width: a.right - a.left, height: a.bottom - a.top }, size, 'below', innerWidth, innerHeight);
        pos = { left: p.left, top: p.top };
    });

    /** Text typed in the preview ("" for Enter): it goes into the box, which takes the focus. */
    export function type(text: string): void {
        if (!shown) return;
        draft += text;
        focus();
    }

    /** Gives the box the focus, when it is shown. */
    export function focus(): void {
        if (!shown) return;
        focusNext = true;
        generation++;
    }

    function close(): void {
        dismissed = true;
        draft = '';
        focused = false;
        generation++;
        focusNext = false;
        onClose?.();
    }
</script>

{#if shown}
    <div
        bind:this={box}
        class="comment-box"
        style:left="{pos.left}px"
        style:top="{pos.top}px"
        onfocusin={() => (focused = true)}
        onfocusout={(e) => {
            if (!(e.relatedTarget instanceof Node && box?.contains(e.relatedTarget))) focused = false;
        }}
    >
        {#key generation}
            <Composer
                placeholder="Comment"
                sendLabel="Comment"
                initial={draft}
                autofocus={focusNext}
                {allowTarget}
                bind:target
                onDraft={(m) => {
                    draft = m;
                    onDraft?.(m);
                }}
                onCancel={close}
                onSend={(text) => {
                    onPost(text, target);
                    close();
                }}
            />
        {/key}
    </div>
{/if}

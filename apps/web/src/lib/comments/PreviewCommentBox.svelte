<script lang="ts">
    import type { ViewportRect } from '@yukibana/papers-frame-protocol';
    import { place } from '#lib/ui/place.ts';
    import Composer from './Composer.svelte';

    /** The comment box under text selected in the preview: it shows as soon as the selection is made, centred below it
     *  (above when there is no room), without taking the focus, so copying still works. Typing in the preview moves
     *  into it (`type`). It stays while it holds text or the focus, and goes on Escape, after posting, or when the
     *  selection goes and it is empty. Loaded with the comment editor. */
    let { anchor, onPost }: { anchor: ViewportRect | null; onPost: (markdown: string) => void } = $props();

    let draft = $state('');
    let focused = $state(false);
    /** Remounts the editor: with what was typed in the preview, and the focus. */
    let generation = $state(0);
    let focusNext = $state(false);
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

    $effect(() => {
        if (!shown || !box || !at) return;
        const a = at;
        const size = { width: box.offsetWidth, height: box.offsetHeight };
        const p = place({ left: a.left, top: a.top, width: a.right - a.left, height: a.bottom - a.top }, size, 'below', innerWidth, innerHeight);
        pos = { left: p.left, top: p.top };
    });

    /** Text typed in the preview ("" for Enter): it goes into the box, which takes the focus. */
    export function type(text: string): void {
        if (!shown) return;
        draft += text;
        focusNext = true;
        generation++;
    }

    function close(): void {
        dismissed = true;
        draft = '';
        focused = false;
        generation++;
        focusNext = false;
    }
</script>

{#if shown}
    <div
        bind:this={box}
        class="pv-comment"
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
                onDraft={(m) => (draft = m)}
                onCancel={close}
                onSend={(text) => {
                    onPost(text);
                    close();
                }}
            />
        {/key}
    </div>
{/if}

<script lang="ts">
    import { onDestroy, onMount } from 'svelte';
    import type { FrameMessage } from '@yukibana/papers-frame-protocol';
    import { FrameClient } from '#lib/preview/frame-client.ts';
    import type { Session } from '#lib/session.svelte.ts';
    import Icon from '#lib/ui/Icon.svelte';
    import { saveFile } from '#lib/ui/save.ts';
    import { tip } from '#lib/ui/tooltip.ts';

    /** A tab of a file that is not text: shown as what it is (a PDF's pages, an image) by the content frame at `/view`,
     *  which alone reads its bytes; its name and size, and Download, when it is neither. */
    let { session: s, path, contentOrigin }: { session: Session; path: string; contentOrigin: string } = $props();

    let frame: HTMLIFrameElement | undefined = $state();
    let client: FrameClient | null = null;
    /** What the frame showed the file as: `pending` until it said. */
    let kind = $state<'pdf' | 'image' | null | 'pending'>('pending');
    const bytes = $derived(s.assets[path]);
    const why = $derived(s.unread[path]);
    const name = $derived(path.split('/').at(-1) ?? path);

    function size(n: number): string {
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
        return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    }

    function fromFrame(m: FrameMessage): void {
        if (m.type === 'viewed') kind = m.kind;
        // The guard let only http, https and mailto through; the new tab gets no handle on this one.
        else if (m.type === 'open') window.open(m.url, '_blank', 'noopener,noreferrer');
    }

    /** Whether the frame has connected: until then nothing is sent, and on each connection everything is. */
    let connected = false;
    function send(): void {
        connected = true;
        client?.send({ type: 'theme', dark: s.dark });
        if (bytes !== undefined) client?.send({ type: 'view', bytes });
    }

    onMount(() => {
        if (!frame) return;
        client = new FrameClient(frame, contentOrigin, fromFrame, send);
    });
    onDestroy(() => client?.dispose());

    $effect(() => {
        const b = bytes;
        if (b === undefined || !connected) return;
        kind = 'pending';
        client?.send({ type: 'view', bytes: b });
    });
    $effect(() => {
        const dark = s.dark;
        if (connected) client?.send({ type: 'theme', dark });
    });
</script>

<div class="file-view" data-file-view={path}>
    <iframe
        bind:this={frame}
        class="fv-frame"
        class:is-shown={kind === 'pdf' || kind === 'image'}
        title={name}
        src="{contentOrigin}/view"
        allow="cross-origin-isolated"
        sandbox="allow-scripts allow-same-origin"
        referrerpolicy="no-referrer"
    ></iframe>
    {#if why !== undefined || kind === null}
        <div class="fv-file">
            <Icon name="files" size={32} />
            <span class="fv-name">{name}</span>
            {#if bytes !== undefined}<span class="fv-size">{size(bytes.length)}</span>{/if}
            {#if why !== undefined}<span class="fv-size">not loaded: {why}</span>{/if}
            {#if bytes !== undefined}
                <button type="button" class="yk-btn yk-btn--secondary" onclick={() => saveFile(bytes, name)} {...tip('Download')}>
                    <Icon name="download" size={14} />Download
                </button>
            {/if}
        </div>
    {/if}
</div>

<style>
    .file-view {
        position: absolute;
        inset: 0;
        z-index: 5;
        background: var(--yk-bg);
    }
    .fv-frame {
        width: 100%;
        height: 100%;
        border: 0;
        display: block;
        visibility: hidden;
    }
    .fv-frame.is-shown {
        visibility: visible;
    }
    .fv-file {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--yk-space-2);
        color: var(--yk-soft);
    }
    .fv-name {
        color: var(--yk-ink);
        font-weight: var(--yk-font-weight-semibold);
    }
    .fv-size {
        font-size: var(--yk-font-size-sm);
    }
</style>

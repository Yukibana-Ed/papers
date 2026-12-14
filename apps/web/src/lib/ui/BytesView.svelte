<script lang="ts">
    import { onDestroy, onMount } from 'svelte';
    import type { FrameMessage } from '@yukibana/papers-frame-protocol';
    import { FrameClient } from '#lib/preview/frame-client.ts';
    import Icon from '#lib/ui/Icon.svelte';
    import { saveFile } from '#lib/ui/save.ts';
    import { tip } from '#lib/ui/tooltip.ts';

    /** A file that is not text, shown as what it is (a PDF's pages, an image) by the content frame at `/view`, which
     *  alone reads its bytes; its name and size, and Download, when it is neither, or `why` it has no bytes. `bytes`
     *  undefined while they are on their way. */
    let {
        bytes,
        name,
        why,
        dark,
        contentOrigin,
    }: { bytes: Uint8Array | undefined; name: string; why: string | undefined; dark: boolean; contentOrigin: string } = $props();

    let frame: HTMLIFrameElement | undefined = $state();
    let client: FrameClient | null = null;
    /** What the frame showed the file as: `pending` until it said. */
    let kind = $state<'pdf' | 'image' | null | 'pending'>('pending');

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
    let connected = $state(false);
    function send(): void {
        connected = true;
        client?.send({ type: 'theme', dark });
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
        const d = dark;
        if (connected) client?.send({ type: 'theme', dark: d });
    });
</script>

<div class="bytes-view" data-bytes-view={name}>
    <iframe
        bind:this={frame}
        class="bv-frame"
        class:is-shown={kind === 'pdf' || kind === 'image'}
        title={name}
        src="{contentOrigin}/view"
        allow="cross-origin-isolated"
        sandbox="allow-scripts allow-same-origin"
        referrerpolicy="no-referrer"
    ></iframe>
    {#if why !== undefined || kind === null}
        <div class="bv-file">
            <Icon name="files" size={32} />
            <span class="bv-name">{name}</span>
            {#if bytes !== undefined}<span class="bv-size">{size(bytes.length)}</span>{/if}
            {#if why !== undefined}<button type="button" class="yk-icon-btn bv-why" aria-label="Not loaded: {why}" {...tip('Not loaded', null, why)}><Icon name="warning" size={14} /></button>{/if}
            {#if bytes !== undefined}
                <button type="button" class="yk-btn yk-btn--secondary" onclick={() => saveFile(bytes, name)} {...tip('Download')}>
                    <Icon name="download" size={14} />Download
                </button>
            {/if}
        </div>
    {/if}
</div>

<style>
    .bytes-view {
        position: absolute;
        inset: 0;
        background: var(--yk-bg);
    }
    .bv-frame {
        width: 100%;
        height: 100%;
        border: 0;
        display: block;
        visibility: hidden;
    }
    .bv-frame.is-shown {
        visibility: visible;
    }
    .bv-file {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--yk-space-2);
        color: var(--yk-soft);
    }
    .bv-name {
        color: var(--yk-ink);
        font-weight: var(--yk-font-weight-semibold);
    }
    .bv-size {
        font-size: var(--yk-font-size-sm);
    }
    .bv-why {
        display: inline-flex;
        color: var(--yk-soft);
    }
</style>

<script lang="ts">
    import '@yukibana/design/tokens.css';
    import '@yukibana/design/fonts.css';
    import '@yukibana/design/base.css';
    import '../frame/frame.css';
    import { onMount } from 'svelte';
    import { FileView } from '#lib/frame/file-view.ts';

    let { data }: { data: { appOrigin: string } } = $props();

    let pages: HTMLDivElement | undefined = $state();
    let image: HTMLImageElement | undefined = $state();

    onMount(() => {
        if (pages === undefined || image === undefined) return;
        const view = new FileView(pages, image, data.appOrigin);
        return () => view.dispose();
    });
</script>

<div class="pv-scroll" bind:this={pages} hidden></div>
<div class="fv-image">
    <img bind:this={image} alt="" hidden />
</div>

<style>
    .fv-image {
        position: absolute;
        inset: 0;
        display: grid;
        place-items: center;
        overflow: auto;
        padding: 20px;
        box-sizing: border-box;
        pointer-events: none;
    }
    .fv-image img {
        max-width: 100%;
        max-height: 100%;
        object-fit: contain;
        pointer-events: auto;
        /* A transparent image shows on a checkerboard, as image viewers do. */
        background: repeating-conic-gradient(var(--yk-line) 0 25%, transparent 0 50%) 0 0 / 16px 16px;
    }
    .fv-image img[hidden] {
        display: none;
    }
    .pv-scroll[hidden] {
        display: none;
    }
</style>

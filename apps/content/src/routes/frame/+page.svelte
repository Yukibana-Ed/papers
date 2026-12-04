<script lang="ts">
    import '@yukibana/design/tokens.css';
    import '@yukibana/design/fonts.css';
    import '@yukibana/design/base.css';
    import './frame.css';
    import '#lib/markdown/markdown.css';
    import { onMount } from 'svelte';
    import { Frame } from '#lib/frame/frame.ts';

    let { data }: { data: { appOrigin: string } } = $props();

    let scroller: HTMLDivElement | undefined = $state();
    let markdown: HTMLDivElement | undefined = $state();
    let frame: Frame | null = null;

    onMount(() => {
        if (scroller === undefined || markdown === undefined) return;
        frame = new Frame(scroller, markdown, data.appOrigin);
        return () => frame?.dispose();
    });
</script>

<div class="pv-scroll" bind:this={scroller} data-frame-ready>
</div>
<div class="md-scroll" bind:this={markdown} hidden></div>

<script lang="ts">
    import type { Session } from '#lib/session.svelte.ts';
    import BytesView from '#lib/ui/BytesView.svelte';

    /** A tab of a file that is not text: the session's bytes of it, shown as what they are (`BytesView`). */
    let { session: s, path, contentOrigin }: { session: Session; path: string; contentOrigin: string } = $props();
</script>

<div class="file-view" data-file-view={path}>
    <BytesView bytes={s.assets[path]} name={path.split('/').at(-1) ?? path} why={s.unread[path]} dark={s.dark} {contentOrigin} />
</div>

<style>
    .file-view {
        position: absolute;
        inset: 0;
        z-index: 5;
    }
</style>

<script lang="ts" module>
    /** One template as the browser shows it. */
    export interface BrowseItem {
        readonly id: string;
        readonly name: string;
        readonly version: string;
        readonly description: string;
        readonly format: 'latex' | 'typst';
        /** The kinds it is listed under; never empty. */
        readonly kinds: readonly string[];
        /** A picture of its first page, or `null` for `stand-in` text on a blank page. */
        readonly thumbnail: string | null;
        readonly standIn: string;
        /** The tooltip's clause: authors, licence. */
        readonly hint: string;
        /** Lower-case text that search matches. */
        readonly search: string;
    }
</script>

<script lang="ts">
    import Icon from '#lib/ui/Icon.svelte';
    import { tip } from '#lib/ui/tooltip.ts';

    /** A list of templates by kind: kinds with counts on the left, a search field, cards. `selected` is the chosen id
     *  (or text typed as one, shown above the cards when no card has it). `onopen` creates the paper (double click). */
    let {
        items,
        kinds,
        kindNames,
        selected,
        failed,
        searchHint,
        onselect,
        onopen,
        ontyped,
    }: {
        items: readonly BrowseItem[] | null;
        kinds: readonly string[];
        kindNames: Readonly<Record<string, string>>;
        selected: string | null;
        failed: boolean;
        searchHint: string | null;
        onselect: (id: string) => void;
        onopen: () => void;
        /** Enter in the search field, with what it shows: return true when the query itself was taken as a choice. */
        ontyped?: (query: string) => boolean;
    } = $props();

    let kind = $state<string | null>(null);
    let format = $state<'all' | 'latex' | 'typst'>('all');
    let query = $state('');

    const words = $derived(query.toLowerCase().split(/\s+/).filter(Boolean));
    const ofFormat = $derived((items ?? []).filter((t) => format === 'all' || t.format === format));
    const found = $derived(ofFormat.filter((t) => (kind === null || t.kinds.includes(kind)) && words.every((w) => t.search.includes(w))));
    const counts = $derived(new Map(kinds.map((k) => [k, ofFormat.filter((t) => t.kinds.includes(k)).length])));

    function enter(): void {
        if (ontyped?.(query)) return;
        if (found.length === 1 && found[0]) onselect(found[0].id);
    }
</script>

<div class="tb">
    <nav class="tb-kinds" aria-label="Kind">
        <button type="button" class="tb-kind" aria-pressed={kind === null} onclick={() => (kind = null)}>
            <span>All</span><span class="tb-count">{items ? ofFormat.length : ''}</span>
        </button>
        {#each kinds as k (k)}
            {#if (counts.get(k) ?? 0) > 0}
                <button type="button" class="tb-kind" aria-pressed={kind === k} onclick={() => (kind = k)}>
                    <span>{kindNames[k] ?? k}</span><span class="tb-count">{counts.get(k)}</span>
                </button>
            {/if}
        {/each}
    </nav>
    <div class="tb-main">
        <form
            class="tb-bar"
            onsubmit={(e) => {
                e.preventDefault();
                enter();
            }}
        >
            <!-- svelte-ignore a11y_autofocus -->
            <input autofocus class="yk-input tb-search" type="search" placeholder="Search" bind:value={query} spellcheck="false" {...tip('Search', null, searchHint)} />
            <div class="yk-segmented seg-xs" role="group" aria-label="Format">
                <button type="button" aria-pressed={format === 'all'} onclick={() => (format = 'all')} {...tip('All')}>All</button>
                <button type="button" aria-pressed={format === 'latex'} onclick={() => (format = 'latex')} {...tip('LaTeX')}>LaTeX</button>
                <button type="button" aria-pressed={format === 'typst'} onclick={() => (format = 'typst')} {...tip('Typst')}>Typst</button>
            </div>
        </form>
        {#if failed}
            <div class="tb-empty tb-failure" role="alert">Did not load</div>
        {:else if !items}
            <div class="tb-empty"><span class="yk-spinner" role="status" aria-label="Loading"></span></div>
        {:else}
            {#if selected && !items.some((t) => t.id === selected)}
                <div class="tb-typed">
                    <Icon name="doc" size={18} />
                    <span class="mono">{selected}</span>
                </div>
            {/if}
            <ul class="tb-grid" aria-label="Templates">
                {#each found as t (t.id)}
                    <li>
                        <button type="button" class="tb-card" aria-pressed={selected === t.id} onclick={() => onselect(t.id)} ondblclick={onopen} {...tip(t.name, null, t.hint)}>
                            <span class="tb-thumb">
                                {#if t.thumbnail}
                                    <img src={t.thumbnail} alt="" crossorigin="anonymous" loading="lazy" />
                                {:else}
                                    <span class="tb-page mono">{t.standIn}</span>
                                {/if}
                            </span>
                            <span class="tb-row">
                                <span class="tb-name">{t.name}</span>
                                <span class="mono muted tb-version">{t.version}</span>
                                <span class="yk-chip {t.format === 'typst' ? 'yk-chip--teal' : 'yk-chip--blue'}">{t.format === 'typst' ? 'Typst' : 'LaTeX'}</span>
                            </span>
                            <span class="tb-desc">{t.description}</span>
                        </button>
                    </li>
                {/each}
            </ul>
        {/if}
    </div>
</div>

<style>
    .tb {
        display: grid;
        grid-template-columns: 160px minmax(0, 1fr);
        gap: 20px;
        max-width: 1280px;
        margin: 0 auto;
    }
    .tb-kinds {
        display: flex;
        flex-direction: column;
        gap: 2px;
        position: sticky;
        top: 0;
        align-self: start;
    }
    .tb-kind {
        display: flex;
        justify-content: space-between;
        gap: 8px;
        padding: 5px 8px;
        border: 0;
        border-radius: var(--yk-radius-sm);
        background: none;
        color: var(--yk-soft);
        font: inherit;
        font-size: var(--yk-font-size-sm);
        text-align: left;
        cursor: pointer;
    }
    .tb-kind:hover,
    .tb-kind[aria-pressed='true'] {
        color: var(--yk-ink);
        background: var(--yk-sunken);
    }
    .tb-kind[aria-pressed='true'] {
        font-weight: var(--yk-font-weight-semibold);
    }
    .tb-count {
        color: var(--yk-soft);
        font-variant-numeric: tabular-nums;
        font-weight: normal;
    }
    .tb-main {
        display: grid;
        gap: 14px;
        align-content: start;
    }
    .tb-bar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 10px;
    }
    .tb-search {
        width: min(420px, 100%);
    }
    .tb-grid {
        list-style: none;
        margin: 0;
        padding: 0;
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
        gap: 16px;
    }
    .tb-card {
        display: grid;
        gap: 6px;
        width: 100%;
        padding: 8px;
        border: 1px solid var(--yk-line);
        border-radius: var(--yk-radius-md);
        background: var(--yk-surface);
        color: var(--yk-ink);
        text-align: left;
        cursor: pointer;
        transition:
            box-shadow var(--yk-motion-fast) var(--yk-motion-ease),
            border-color var(--yk-motion-fast) var(--yk-motion-ease);
    }
    .tb-card:hover {
        border-color: var(--yk-line-strong);
    }
    .tb-card[aria-pressed='true'] {
        border-color: var(--yk-ink);
        box-shadow: 0 0 0 1px var(--yk-ink);
    }
    .tb-thumb {
        display: grid;
        place-items: center;
        aspect-ratio: 4 / 3;
        overflow: hidden;
        border-radius: var(--yk-radius-sm);
        background: var(--yk-sunken);
    }
    /* The page's top, where the title is, filling the card. */
    .tb-thumb img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        object-position: top;
        background: #fff;
    }
    .tb-page {
        display: grid;
        place-items: center;
        width: 70%;
        height: 100%;
        margin-top: 18%;
        padding: 0 8px;
        background: #fff;
        color: #333;
        font-size: 11px;
        text-align: center;
        white-space: pre-line;
        overflow-wrap: anywhere;
        box-shadow: 0 1px 3px oklch(0% 0 0 / 0.15);
    }
    .tb-row {
        display: flex;
        align-items: center;
        gap: 6px;
    }
    .tb-name {
        flex: 1;
        font-weight: var(--yk-font-weight-semibold);
        font-size: var(--yk-font-size-sm);
    }
    .tb-version {
        font-size: var(--yk-font-size-xs);
    }
    .tb-desc {
        display: -webkit-box;
        -webkit-line-clamp: 3;
        line-clamp: 3;
        -webkit-box-orient: vertical;
        overflow: hidden;
        color: var(--yk-soft);
        font-size: var(--yk-font-size-xs);
        line-height: 1.35;
    }
    .tb-typed {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 12px;
        border: 1px solid var(--yk-line);
        border-radius: var(--yk-radius-md);
        background: var(--yk-surface);
    }
    .tb-empty {
        display: grid;
        place-items: center;
        min-height: 160px;
    }
    .tb-failure {
        color: var(--yk-danger);
        font-size: var(--yk-font-size-sm);
    }
    @media (max-width: 640px) {
        .tb {
            grid-template-columns: minmax(0, 1fr);
        }
        .tb-kinds {
            position: static;
            flex-direction: row;
            flex-wrap: wrap;
        }
    }
</style>

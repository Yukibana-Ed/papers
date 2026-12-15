<script lang="ts">
    import { tip } from '#lib/ui/tooltip.ts';
    import { wheelStepper } from '#lib/ui/wheel.ts';

    /** The preview's page: the page that fills most of the view, in a field that goes to the page typed into it (Enter,
     *  or leaving the field) or the next or previous one (Up and Down, or the wheel over it: down is the next), and
     *  beside it the count of pages. */
    let {
        page,
        pages,
        ms,
        onGo,
    }: {
        /** The page in view (from 1; 0 before the preview said). */
        page: number;
        /** The count of pages, at least 1. */
        pages: number;
        /** How long the build took, in ms. */
        ms: number;
        /** Go to page `page`, 1 to `pages`. */
        onGo: (page: number) => void;
    } = $props();

    /** What is typed into the field, until it is gone to or given up. */
    let draft = $state<string | null>(null);
    /** The page last stepped to, until the preview shows another: steps go on from it, so steps that come faster than
     *  the preview answers add up. */
    let stepped = $state<number | null>(null);
    const current = $derived(Math.min(Math.max(page, 1), pages));
    $effect(() => {
        void page;
        stepped = null;
    });

    /** Pixels a touchpad scrolls for each page; a mouse's notch is one page. */
    const WHEEL_PX = 40;

    /** Goes to the page `text` names, kept within the pages; nothing when it names none. */
    function go(text: string): void {
        const n = Number.parseInt(text.trim(), 10);
        if (Number.isFinite(n)) onGo(Math.min(Math.max(n, 1), pages));
    }

    /** Goes `by` pages on (back when negative) from the page in view, or from the one last stepped to. */
    function step(by: number): void {
        draft = null;
        const to = Math.min(Math.max((stepped ?? current) + by, 1), pages);
        stepped = to;
        onGo(to);
    }

    function onkeydown(e: KeyboardEvent & { currentTarget: HTMLInputElement }): void {
        if (e.key === 'Enter') {
            if (draft !== null) go(draft);
            draft = null;
            e.currentTarget.select();
        } else if (e.key === 'Escape') {
            draft = null;
            e.currentTarget.blur();
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            step(e.key === 'ArrowUp' ? -1 : 1);
        } else return;
        e.preventDefault();
    }
</script>

<span class="pv-pager">
    <input
        class="yk-input pv-page-in"
        type="text"
        inputmode="numeric"
        autocomplete="off"
        spellcheck="false"
        aria-label="Page"
        value={draft ?? String(current)}
        style:width="{String(pages).length + 2}ch"
        oninput={(e) => (draft = e.currentTarget.value)}
        onfocus={(e) => e.currentTarget.select()}
        onblur={() => {
            if (draft !== null) go(draft);
            draft = null;
        }}
        {onkeydown}
        {@attach wheelStepper(WHEEL_PX, (steps) => step(-steps))}
        {...tip('Page', null, 'type one or scroll to go there')}
    />
    <span class="muted pv-pages-n" {...tip(`${pages} ${pages === 1 ? 'page' : 'pages'}`, null, `built in ${(ms / 1000).toFixed(1)} s`)}>/ {pages}</span>
</span>

<script lang="ts">
    import type { Session } from '#lib/session.svelte.ts';
    import { tip } from '#lib/ui/tooltip.ts';

    /** The preview's zoom, in percent: a click opens the fits to choose from (the `zoom` popover); dragging it up or
     *  down, the wheel over it, or Up and Down while it has the keyboard change it in steps of 1%. */
    let { session }: { session: Session } = $props();

    /** Pixels the pointer moves up or down for each 1%. */
    const DRAG_PX = 2;
    /** Pixels a touchpad scrolls for each 1%; a mouse's notch is one step. */
    const WHEEL_PX = 10;

    /** A drag: where the pointer went down, the percent shown then, and whether it has moved far enough to be one. */
    let drag: { y: number; from: number; moved: boolean } | null = null;
    /** Whether the click that ends a drag is to be ignored. */
    let dragged = false;

    function onpointerdown(e: PointerEvent & { currentTarget: HTMLButtonElement }): void {
        if (e.button !== 0) return;
        drag = { y: e.clientY, from: Math.round(session.scale * 100), moved: false };
        dragged = false;
        e.currentTarget.setPointerCapture(e.pointerId);
    }

    function onpointermove(e: PointerEvent): void {
        if (drag === null) return;
        const up = drag.y - e.clientY;
        if (!drag.moved && Math.abs(up) < 4) return;
        drag.moved = true;
        session.zoomTo((drag.from + Math.trunc(up / DRAG_PX)) / 100);
    }

    function onpointerup(): void {
        dragged = drag?.moved ?? false;
        drag = null;
    }

    function onkeydown(e: KeyboardEvent): void {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        session.zoomStep(e.key === 'ArrowUp' ? 1 : -1, 0.01);
    }

    /** The wheel over the readout: not passive, or the page would scroll too. */
    function wheel(el: HTMLElement): () => void {
        let rest = 0;
        const on = (e: WheelEvent): void => {
            e.preventDefault();
            const px = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY : e.deltaY * 40;
            let steps: number;
            if (Math.abs(px) >= 50) {
                steps = -Math.sign(px);
                rest = 0;
            } else {
                rest -= px;
                steps = Math.trunc(rest / WHEEL_PX);
                rest -= steps * WHEEL_PX;
            }
            session.zoomStep(steps, 0.01);
        };
        el.addEventListener('wheel', on, { passive: false });
        return () => el.removeEventListener('wheel', on);
    }
</script>

<button
    type="button"
    class="zoom-n"
    class:is-open={session.popover === 'zoom'}
    data-popover-anchor
    aria-haspopup="true"
    aria-expanded={session.popover === 'zoom'}
    {onpointerdown}
    {onpointermove}
    {onpointerup}
    onpointercancel={onpointerup}
    onclick={() => {
        if (dragged) dragged = false;
        else session.togglePopover('zoom');
    }}
    {onkeydown}
    {@attach wheel}
    {...tip('Zoom', null, 'drag or scroll to change')}>{Math.round(session.scale * 100)}%</button
>

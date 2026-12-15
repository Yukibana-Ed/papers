import type { Rect } from './place.ts';

/** A tooltip the page's own pointer events cannot show: for something drawn inside the preview's frame, which says
 *  where the pointer is. `anchor` is in the page's viewport. */
export interface TipAt {
    readonly name: string;
    readonly hint: string | null;
    readonly anchor: Rect;
}

/** The tooltip asked for at a place (`TipAt`), or null: the page's `TooltipLayer` shows it as it shows its own, after
 *  the same pause, and hides it when this goes back to null. */
export const tipAt = $state<{ current: TipAt | null }>({ current: null });

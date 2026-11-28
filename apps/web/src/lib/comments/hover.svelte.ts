import type { ViewportRect } from '@yukibana/papers-frame-protocol';

/** How long the pointer rests on commented text before its card opens, and how long the card stays after the pointer
 *  leaves (time to reach it). */
export const HOVER_DELAY = 300;

/** The comment card that opens over commented text, in the editor or the preview. It opens after the pointer rests
 *  `HOVER_DELAY` on a mark and closes when the pointer leaves both mark and card, unless it is pinned: clicked in,
 *  focused, or opened with the keyboard. One card at a time; it shows every thread of the marks under the pointer. */
export class CommentHover {
    /** The threads shown, smallest mark first; empty when closed. */
    ids = $state<readonly string[]>([]);
    /** The mark's box on the line under the pointer, in the app's viewport. */
    anchor = $state<ViewportRect>({ left: 0, top: 0, right: 0, bottom: 0 });
    /** Where along the line the pointer was when the card opened (the app's viewport x): the card opens there. */
    x = $state(0);
    /** Clicked in, focused or opened from the keyboard: stays until Escape, a click elsewhere, or Open. */
    pinned = $state(false);
    /** Whether the pointer is over the card. */
    inside = false;
    #key = '';
    #pending = '';
    #showT: ReturnType<typeof setTimeout> | undefined;
    #hideT: ReturnType<typeof setTimeout> | undefined;

    get open(): boolean {
        return this.ids.length > 0;
    }

    /** The pointer is at `x` on the marks of `ids` (smallest first) at `anchor`, in `source` ('editor' or 'preview'). */
    over(ids: readonly string[], anchor: ViewportRect, source: string, x = anchor.left): void {
        if (ids.length === 0) return this.leave();
        const key = `${ids.join(' ')}@${source}`;
        clearTimeout(this.#hideT);
        this.#hideT = undefined;
        if (this.pinned) return;
        if (this.open && key === this.#key) {
            this.anchor = anchor;
            return;
        }
        if (this.#showT !== undefined && key === this.#pending) return;
        clearTimeout(this.#showT);
        this.#pending = key;
        this.#showT = setTimeout(() => {
            this.#showT = undefined;
            this.show(ids, anchor, key, x);
        }, HOVER_DELAY);
    }

    /** The pointer left the marks: the card closes unless the pointer reaches it first. */
    leave(): void {
        if (this.#showT !== undefined) {
            clearTimeout(this.#showT);
            this.#showT = undefined;
            this.#pending = '';
        }
        if (this.open && !this.pinned && this.#hideT === undefined) {
            this.#hideT = setTimeout(() => {
                this.#hideT = undefined;
                if (!this.inside && !this.pinned) this.hide();
            }, HOVER_DELAY);
        }
    }

    /** Opens the card on `ids` at `anchor` now, at `x` along the line. */
    show(ids: readonly string[], anchor: ViewportRect, key = ids.join(' '), x = anchor.left): void {
        this.#key = key;
        this.x = x;
        this.#pending = '';
        this.anchor = anchor;
        this.ids = ids;
    }

    hide(): void {
        clearTimeout(this.#showT);
        clearTimeout(this.#hideT);
        this.#showT = this.#hideT = undefined;
        this.#key = this.#pending = '';
        this.ids = [];
        this.pinned = false;
        this.inside = false;
    }

    /** The pointer entered (true) or left (false) the card. */
    pointerInside(on: boolean): void {
        this.inside = on;
        if (on) {
            clearTimeout(this.#hideT);
            this.#hideT = undefined;
        } else if (!this.pinned) this.leave();
    }
}

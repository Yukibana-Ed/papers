import type { Attachment } from 'svelte/attachments';
import { place, type Side } from './place.ts';

/** An attachment for a manual popover opened from `anchor` (a menu, a picker): shows it in the top layer on `prefer`'s
 *  side of the anchor, inside the viewport (`place`). The arrow keys along `axis` move the focus among its own items
 *  (its child buttons and menu items; a nested popup's are its own), Home and End to the ends. It asks to close (`onClose`) on Escape
 *  (handled here: a popup nested in it closes alone), on Tab, on a press outside it and the anchor, and when the window
 *  loses focus or resizes. Pair it with `dialogFocus` to move the focus in and back. */
export function popup(anchor: HTMLElement, prefer: Side, onClose: () => void, axis: 'block' | 'inline' = 'block'): Attachment<HTMLElement> {
    return el => {
        el.showPopover();
        const a = anchor.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        const at = place({ left: a.left, top: a.top, width: a.width, height: a.height }, { width: r.width, height: r.height }, prefer, window.innerWidth, window.innerHeight);
        el.style.left = `${at.left}px`;
        el.style.top = `${at.top}px`;

        const [next, prev] = axis === 'block' ? ['ArrowDown', 'ArrowUp'] : ['ArrowRight', 'ArrowLeft'];
        const onKey = (e: KeyboardEvent): void => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onClose();
                return;
            }
            if (e.key === 'Tab') return onClose();
            const items = [...el.querySelectorAll<HTMLElement>(':scope > :is(button, [role=menuitem]):not([disabled])')];
            const i = items.findIndex(x => x === document.activeElement);
            if (i < 0) return;
            const to = e.key === next ? i + 1 : e.key === prev ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : null;
            if (to === null) return;
            e.preventDefault();
            e.stopPropagation();
            items[(to + items.length) % items.length]?.focus();
        };
        const onDown = (e: PointerEvent): void => {
            if (e.target instanceof Node && !el.contains(e.target) && !anchor.contains(e.target)) onClose();
        };
        el.addEventListener('keydown', onKey);
        window.addEventListener('pointerdown', onDown, true);
        window.addEventListener('blur', onClose);
        window.addEventListener('resize', onClose);
        return () => {
            el.removeEventListener('keydown', onKey);
            window.removeEventListener('pointerdown', onDown, true);
            window.removeEventListener('blur', onClose);
            window.removeEventListener('resize', onClose);
        };
    };
}

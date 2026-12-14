/** Pixels a scroll must move at once to count as a mouse wheel's notch rather than a touchpad's glide. */
const NOTCH_PX = 50;

/** Turns the wheel's scrolls into whole steps up or down. A mouse's notch (`NOTCH_PX` or more in one event) is one step,
 *  whatever its size; a touchpad's small scrolls add up to a step for every `px` pixels, the remainder kept for the next.
 *  The function returned takes one event's `deltaY` and `deltaMode` and gives the steps it makes: positive up (towards
 *  the start), negative down, 0 while a touchpad has not yet moved a step's worth. `px` must be positive. */
export function wheelSteps(px: number): (e: Pick<WheelEvent, 'deltaY' | 'deltaMode'>) => number {
    let rest = 0;
    return e => {
        // Lines (Firefox with a mouse) as 40 pixels each; pages are as many lines.
        const dy = e.deltaMode === 0 ? e.deltaY : e.deltaY * 40;
        if (Math.abs(dy) >= NOTCH_PX) {
            rest = 0;
            return -Math.sign(dy);
        }
        rest -= dy;
        const steps = Math.trunc(rest / px);
        rest -= steps * px;
        return steps;
    };
}

/** An attachment that calls `onSteps` with the steps (from `wheelSteps(px)`) of each scroll of the wheel over the
 *  element, when they are not 0. The listener is not passive and takes every scroll over the element, so nothing
 *  under it scrolls too. */
export function wheelStepper(px: number, onSteps: (steps: number) => void): (el: HTMLElement) => () => void {
    return el => {
        const steps = wheelSteps(px);
        const on = (e: WheelEvent): void => {
            e.preventDefault();
            const n = steps(e);
            if (n !== 0) onSteps(n);
        };
        el.addEventListener('wheel', on, { passive: false });
        return () => el.removeEventListener('wheel', on);
    };
}

// @vitest-environment happy-dom
import { flushSync, mount, unmount } from 'svelte';
import { describe, expect, it } from 'vitest';
import PageField from '#lib/preview/PageField.svelte';
import { wheelSteps } from '#lib/ui/wheel.ts';

const PIXEL = 0;
const LINE = 1;

describe('wheelSteps', () => {
    it('makes a step of each notch, up positive, whatever its size', () => {
        const steps = wheelSteps(10);
        expect(steps({ deltaY: 100, deltaMode: PIXEL })).toBe(-1);
        expect(steps({ deltaY: -240, deltaMode: PIXEL })).toBe(1);
        // Firefox counts a notch in lines.
        expect(steps({ deltaY: 3, deltaMode: LINE })).toBe(-1);
    });

    it('adds a touchpad’s small scrolls up to a step every `px` pixels, keeping the rest', () => {
        const steps = wheelSteps(10);
        const got = [4, 4, 4, 4, 4].map(dy => steps({ deltaY: -dy, deltaMode: PIXEL }));
        expect(got).toEqual([0, 0, 1, 0, 1]);
        expect(steps({ deltaY: 25, deltaMode: PIXEL })).toBe(-2);
    });
});

describe('the page field', () => {
    function setup(page: number): { input: HTMLInputElement; went: number[]; props: { page: number }; dispose: () => void } {
        const target = document.createElement('div');
        document.body.append(target);
        const went: number[] = [];
        const props = $state({ page, pages: 4, ms: 100, onGo: (n: number) => went.push(n) });
        const instance = mount(PageField, { target, props });
        flushSync();
        const input = target.querySelector('input');
        if (input === null) throw new Error('no field');
        return { input, went, props, dispose: () => void unmount(instance) };
    }
    const wheel = (el: HTMLElement, deltaY: number): boolean => el.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));

    it('goes to the next page with the wheel down over it and the previous one up, within the pages, and scrolls nothing else', () => {
        const { input, went, dispose } = setup(2);
        expect(wheel(input, 100)).toBe(false);
        // Before the preview says it shows page 3, the next notch goes on from there.
        wheel(input, 100);
        wheel(input, 100);
        expect(went).toEqual([3, 4, 4]);
        wheel(input, -100);
        expect(went.at(-1)).toBe(3);
        dispose();
    });

    it('goes on from the page in view once the preview shows another, with the wheel and with Up and Down', () => {
        const { input, went, props, dispose } = setup(1);
        wheel(input, -100);
        wheel(input, 100);
        wheel(input, 100);
        expect(went).toEqual([1, 2, 3]);
        // The preview shows page 3, then is scrolled back to the first.
        props.page = 3;
        flushSync();
        props.page = 1;
        flushSync();
        expect(input.value).toBe('1');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        expect(went.at(-1)).toBe(2);
        dispose();
    });
});

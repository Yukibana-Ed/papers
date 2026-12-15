// @vitest-environment happy-dom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { githubUser, presenceTip } from '#lib/model/user.ts';
import TooltipLayer from '#lib/ui/TooltipLayer.svelte';
import { tipAt } from '#lib/ui/tip-at.svelte.ts';

describe('presenceTip', () => {
    const ada = githubUser('ada', 'Ada Lovelace');

    it('names them and says where they are, idle or not', () => {
        expect(presenceTip(ada, 'ada', false, { file: 'main.tex', line: 3 })).toEqual({ name: 'Ada Lovelace', hint: 'main.tex:3' });
        expect(presenceTip(ada, 'ada', false, { file: 'main.tex', line: 3, idle: true })).toEqual({ name: 'Ada Lovelace', hint: 'idle · main.tex:3' });
    });

    it('marks another window of mine, and names someone unknown by their id', () => {
        expect(presenceTip(ada, 'ada', true, { file: 'a.tex', line: 1 })).toEqual({ name: 'Ada Lovelace (you)', hint: 'another window · a.tex:1' });
        expect(presenceTip(undefined, 'bob', false, { file: 'a.tex', line: 1 })).toEqual({ name: 'bob', hint: 'a.tex:1' });
    });
});

describe('a tooltip asked for at a place', () => {
    afterEach(() => {
        tipAt.current = null;
        vi.useRealTimers();
    });

    it('shows after the tooltips’ pause, as the page’s own do, and goes when the place is given up', () => {
        vi.useFakeTimers();
        const target = document.createElement('div');
        document.body.append(target);
        const layer = mount(TooltipLayer, { target });
        tipAt.current = { name: 'Ada Lovelace', hint: 'main.tex:3', anchor: { left: 10, top: 10, width: 18, height: 18 } };
        flushSync();
        expect(target.querySelector('.tip')).toBeNull();
        vi.advanceTimersByTime(500);
        flushSync();
        expect(target.querySelector('.tip-name')?.textContent).toBe('Ada Lovelace');
        expect(target.querySelector('.tip-hint')?.textContent).toBe('main.tex:3');
        tipAt.current = null;
        flushSync();
        expect(target.querySelector('.tip')).toBeNull();
        void unmount(layer);
    });
});

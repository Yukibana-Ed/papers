import { describe, expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { Tabs, type TabChannel, type TabMessage } from '#lib/room/tabs.ts';

/** Channels of one browser: what one posts reaches every other one at once, as a structured clone would. */
function browser(): () => TabChannel {
    const all: ((e: MessageEvent<unknown>) => void)[][] = [];
    return () => {
        const mine: ((e: MessageEvent<unknown>) => void)[] = [];
        all.push(mine);
        return {
            postMessage(m: TabMessage): void {
                for (const other of all) if (other !== mine) for (const l of other) l(new MessageEvent('message', { data: structuredClone(m) }));
            },
            addEventListener: (_type, l) => void mine.push(l),
            removeEventListener: (_type, l) => void mine.splice(mine.indexOf(l), 1),
            close: () => void all.splice(all.indexOf(mine), 1),
        };
    };
}

function tab(channel: TabChannel, name: string): { awareness: Awareness; tabs: Tabs } {
    const text = new Y.Doc();
    const awareness = new Awareness(text);
    awareness.setLocalState(null);
    const tabs = new Tabs(channel, text, new Y.Doc(), awareness, null);
    awareness.setLocalState({ name });
    return { awareness, tabs };
}

describe('Tabs', () => {
    it('shows each tab to the others, and a tab that said it is gone stays gone though its presence still changes', () => {
        const channel = browser();
        const a = tab(channel(), 'a');
        const b = tab(channel(), 'b');
        expect(a.awareness.getStates().has(b.awareness.clientID)).toBe(true);
        expect(b.awareness.getStates().has(a.awareness.clientID)).toBe(true);

        b.tabs.announce(false);
        expect(a.awareness.getStates().has(b.awareness.clientID)).toBe(false);
        // A page being left turns idle after it said it is gone.
        b.awareness.setLocalState({ name: 'b', idle: true });
        expect(a.awareness.getStates().has(b.awareness.clientID)).toBe(false);

        b.tabs.announce(true);
        expect(a.awareness.getStates().get(b.awareness.clientID)).toEqual({ name: 'b', idle: true });
    });
});

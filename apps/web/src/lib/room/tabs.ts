import * as decoding from 'lib0/decoding';
import { applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates, type Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

/** What a page's tabs of one branch say to each other (structured clones on a `BroadcastChannel`):
 *  - `hello`: a tab has opened; the others answer with `state`.
 *  - `state`: everything a tab has: both documents whole, and its presence.
 *  - `update`: a change a person made in a tab, to one of the documents (`doc` 0: text, 1: review).
 *  - `presence`: an awareness update for the sending tab's own client id.
 *  - `gone`: the sending tab's presence (client id `id`) is gone: it closed, or left the room. */
export type TabMessage =
    | { readonly type: 'hello' }
    | { readonly type: 'state'; readonly text: Uint8Array; readonly review: Uint8Array; readonly presence: Uint8Array | null }
    | { readonly type: 'update'; readonly doc: 0 | 1; readonly update: Uint8Array }
    | { readonly type: 'presence'; readonly presence: Uint8Array }
    | { readonly type: 'gone'; readonly id: number };

/** The part of a `BroadcastChannel` the tabs use. (Its `postMessage` takes no target origin: a channel reaches only
 *  this origin's pages.) */
export interface TabChannel {
    postMessage(m: TabMessage): void;
    addEventListener(type: 'message', listener: (e: MessageEvent<unknown>) => void): void;
    removeEventListener(type: 'message', listener: (e: MessageEvent<unknown>) => void): void;
    close(): void;
}

function isBytes(x: unknown): x is Uint8Array {
    return x instanceof Uint8Array;
}

/** `m` as a tab message, or null when it is not one. */
export function parseTabMessage(m: unknown): TabMessage | null {
    if (typeof m !== 'object' || m === null) return null;
    const r = m as Record<string, unknown>;
    switch (r['type']) {
        case 'hello':
            return { type: 'hello' };
        case 'state':
            return isBytes(r['text']) && isBytes(r['review']) && (r['presence'] === null || isBytes(r['presence']))
                ? { type: 'state', text: r['text'], review: r['review'], presence: r['presence'] }
                : null;
        case 'update':
            return (r['doc'] === 0 || r['doc'] === 1) && isBytes(r['update']) ? { type: 'update', doc: r['doc'], update: r['update'] } : null;
        case 'presence':
            return isBytes(r['presence']) ? { type: 'presence', presence: r['presence'] } : null;
        case 'gone':
            return typeof r['id'] === 'number' && Number.isInteger(r['id']) ? { type: 'gone', id: r['id'] } : null;
        default:
            return null;
    }
}

/** Keeps the branch's two documents and presence the same across this browser's tabs of it, over `channel`, without
 *  the room: what one tab does shows in the others at once, whatever the room's sync mode. Changes from `ignore` (the
 *  room client: the room sends those to every tab itself) are not passed on. What a tab applies from the others has
 *  `this` as its origin.
 *
 *  `local` is the awareness client ids of this browser's other tabs: their presence comes to this tab directly, so
 *  someone with only those around is alone in the room. */
export class Tabs {
    readonly local = new Set<number>();
    /** Whether this tab told the others its presence is gone: until it is back, it tells them nothing more of it (a
     *  page being left still changes its presence, as hidden and so idle, after saying it is gone). */
    private out = false;
    private readonly listeners: [Y.Doc, (u: Uint8Array, origin: unknown) => void][] = [];

    constructor(
        private readonly channel: TabChannel,
        private readonly text: Y.Doc,
        private readonly review: Y.Doc,
        private readonly awareness: Awareness,
        ignore: unknown,
    ) {
        for (const [doc, id] of [
            [text, 0],
            [review, 1],
        ] as const) {
            const listener = (update: Uint8Array, origin: unknown): void => {
                if (origin !== this && origin !== ignore) this.post({ type: 'update', doc: id, update });
            };
            doc.on('update', listener);
            this.listeners.push([doc, listener]);
        }
        awareness.on('update', this.onAwareness);
        channel.addEventListener('message', this.onMessage);
        this.post({ type: 'hello' });
    }

    private post(m: TabMessage): void {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        this.channel.postMessage(m);
    }

    private readonly onAwareness = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown): void => {
        const me = this.awareness.clientID;
        if (this.out || origin === this || ![...added, ...updated, ...removed].includes(me)) return;
        this.post({ type: 'presence', presence: encodeAwarenessUpdate(this.awareness, [me]) });
    };

    private readonly onMessage = (e: MessageEvent<unknown>): void => {
        const m = parseTabMessage(e.data);
        if (m === null) return;
        try {
            switch (m.type) {
                case 'hello':
                    this.post({
                        type: 'state',
                        text: Y.encodeStateAsUpdate(this.text),
                        review: Y.encodeStateAsUpdate(this.review),
                        presence: this.out || this.awareness.getLocalState() === null ? null : encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]),
                    });
                    break;
                case 'state':
                    Y.applyUpdate(this.text, m.text, this);
                    Y.applyUpdate(this.review, m.review, this);
                    if (m.presence) this.presence(m.presence);
                    break;
                case 'update':
                    Y.applyUpdate(m.doc === 0 ? this.text : this.review, m.update, this);
                    break;
                case 'presence':
                    this.presence(m.presence);
                    break;
                case 'gone':
                    this.local.add(m.id);
                    if (m.id !== this.awareness.clientID) removeAwarenessStates(this.awareness, [m.id], this);
                    break;
            }
        } catch {
            // Not Yjs: another tab's words, dropped.
        }
    };

    /** Applies another tab's presence; the client ids it speaks for are local from now on. */
    private presence(update: Uint8Array): void {
        const dec = decoding.createDecoder(update);
        const n = decoding.readVarUint(dec);
        for (let i = 0; i < n; i++) {
            const id = decoding.readVarUint(dec);
            decoding.readVarUint(dec);
            decoding.readVarString(dec);
            if (id !== this.awareness.clientID) this.local.add(id);
        }
        applyAwarenessUpdate(this.awareness, update, this);
    }

    /** Tells the other tabs this one's presence is gone (`false`: it is out of the room) or back (`true`; its state
     *  is set again, so that its clock moves on past the one the others dropped). */
    announce(present: boolean): void {
        const me = this.awareness.clientID;
        this.out = !present;
        if (!present) {
            this.post({ type: 'gone', id: me });
            return;
        }
        const state = this.awareness.getLocalState();
        if (state !== null) this.awareness.setLocalState({ ...state });
    }

    /** Stops: tells the other tabs this one is gone, and releases the channel and every listener. */
    close(): void {
        this.announce(false);
        this.awareness.off('update', this.onAwareness);
        for (const [doc, listener] of this.listeners) doc.off('update', listener);
        this.channel.removeEventListener('message', this.onMessage);
        this.channel.close();
    }
}

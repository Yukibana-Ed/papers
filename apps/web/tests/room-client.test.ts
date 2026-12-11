import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeSyncStep1, writeSyncStep2 } from 'y-protocols/sync';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { DOC_REVIEW, DOC_TEXT, HEARTBEAT_MS, MSG_AWARENESS, MSG_SYNC, PING, PONG, SILENT_MS, type ServerMessage } from '@yukibana/papers-room-protocol';
import { OPEN_MS, PRESENCE_MS, RoomClient, SOLO_MS, TicketRefused, type RoomEvents } from '#lib/room/client.ts';
import type { TabChannel, TabMessage } from '#lib/room/tabs.ts';

/** A binary message the client sent, decoded far enough to tell them apart. */
interface Sent {
    readonly doc: number;
    readonly kind: 'step1' | 'step2' | 'update' | 'awareness';
    readonly payload: Uint8Array;
}

/** A WebSocket that records what is sent and opens, speaks and closes when the test says. It answers each `PING` with
 *  `PONG`, as the room does, while `answers` is set. */
class FakeSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    static all: FakeSocket[] = [];
    readyState = FakeSocket.CONNECTING;
    binaryType = 'blob';
    readonly sent: (string | Uint8Array)[] = [];
    answers = true;

    constructor(readonly url: string) {
        super();
        FakeSocket.all.push(this);
    }

    send(data: string | Uint8Array): void {
        if (this.readyState !== FakeSocket.OPEN) throw new Error('not open');
        this.sent.push(data);
        if (data === PING && this.answers) queueMicrotask(() => this.receive(PONG));
    }

    close(): void {
        if (this.readyState === FakeSocket.CLOSED) return;
        this.readyState = FakeSocket.CLOSED;
        this.dispatchEvent(new Event('close'));
    }

    open(): void {
        this.readyState = FakeSocket.OPEN;
        this.dispatchEvent(new Event('open'));
    }

    receive(data: string | Uint8Array): void {
        const payload = typeof data === 'string' ? data : data.slice().buffer;
        this.dispatchEvent(new MessageEvent('message', { data: payload }));
    }

    control(m: ServerMessage): void {
        this.receive(JSON.stringify(m));
    }

    /** The binary messages sent, decoded far enough to tell them apart. */
    binaries(): Sent[] {
        return this.sent.flatMap((d): Sent[] => {
            if (typeof d === 'string') return [];
            const dec = decoding.createDecoder(d);
            const doc = decoding.readUint8(dec);
            const kind = decoding.readVarUint(dec);
            if (kind === MSG_AWARENESS) return [{ doc, kind: 'awareness', payload: decoding.readVarUint8Array(dec) }];
            const sync = decoding.readVarUint(dec);
            return [{ doc, kind: (['step1', 'step2', 'update'] as const)[sync] ?? 'update', payload: decoding.readVarUint8Array(dec) }];
        });
    }
}

/** The room's answer to a step 1 for `doc` from `room` (its state, as a step 2), and its own step 1. */
function step(id: number, room: Y.Doc, which: 1 | 2): Uint8Array {
    const e = encoding.createEncoder();
    encoding.writeUint8(e, id);
    encoding.writeVarUint(e, MSG_SYNC);
    if (which === 1) writeSyncStep1(e, room);
    else writeSyncStep2(e, room);
    return encoding.toUint8Array(e);
}

function events(): RoomEvents & { log: string[] } {
    const log: string[] = [];
    return {
        log,
        welcome: () => log.push('welcome'),
        base: () => log.push('base'),
        opened: () => log.push('opened'),
        authors: () => log.push('authors'),
        sync: m => log.push(`sync:${m.mode}`),
        synced: () => log.push('synced'),
        backupDue: () => log.push('backup-due'),
        connection: s => log.push(`connection:${s}`),
        refused: r => log.push(`refused:${r}`),
        signedOut: () => log.push('signed-out'),
    };
}

const WELCOME: ServerMessage = {
    type: 'welcome',
    you: { login: 'me', name: 'Me', access: 'write' },
    base: null,
    files: [],
    sync: { mode: 'live' },
    authors: { writers: [], deleted: [] },
} as unknown as ServerMessage;

/** An awareness message from someone else in the room (a fresh client id each time), with `state`. */
function someone(state: Record<string, unknown> = { user: 'lena' }): { message: Uint8Array; id: number } {
    const other = new Awareness(new Y.Doc());
    other.setLocalState(state);
    const e = encoding.createEncoder();
    encoding.writeUint8(e, DOC_REVIEW);
    encoding.writeVarUint(e, MSG_AWARENESS);
    encoding.writeVarUint8Array(e, encodeAwarenessUpdate(other, [other.clientID]));
    other.destroy();
    return { message: encoding.toUint8Array(e), id: other.clientID };
}

/** A client whose first socket is open and synced with empty documents; unless `alone`, someone else is in the room. */
async function connected(on = events(), alone = false, tabs: TabChannel | null = null): Promise<{ client: RoomClient; ws: FakeSocket; on: ReturnType<typeof events> }> {
    const client = new RoomClient(async () => 'wss://app/room?ticket=t', on, tabs);
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeSocket.all.at(-1);
    if (!ws) throw new Error('no socket');
    ws.open();
    ws.control(WELCOME);
    const empty = new Y.Doc();
    ws.receive(step(DOC_TEXT, empty, 2));
    ws.receive(step(DOC_REVIEW, empty, 2));
    if (!alone) ws.receive(someone().message);
    return { client, ws, on };
}

beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('RoomClient', () => {
    it('opens with a step 1 per document and reports synced once both have the room state', async () => {
        const { client, ws, on } = await connected();
        expect(ws.url).toBe('wss://app/room?ticket=t');
        expect(ws.binaryType).toBe('arraybuffer');
        expect(
            ws
                .binaries()
                .filter(b => b.kind === 'step1')
                .map(b => b.doc),
        ).toEqual([DOC_TEXT, DOC_REVIEW]);
        expect(on.log).toEqual(['connection:connecting', 'connection:open', 'welcome', 'sync:live', 'synced']);
        client.close();
    });

    it('answers the room step 1 with what it lacks, and applies what the room sends', async () => {
        const { client, ws } = await connected();
        client.files.set('a.tex', new Y.Text('mine'));
        const room = new Y.Doc();
        ws.sent.length = 0;
        ws.receive(step(DOC_TEXT, room, 1));
        const reply = ws.binaries().find(b => b.kind === 'step2');
        if (!reply) throw new Error('no step 2');
        Y.applyUpdate(room, reply.payload);
        expect(room.getMap<Y.Text>('files').get('a.tex')?.toJSON()).toBe('mine');
        client.close();
    });

    it('sends edits at once while live, batches them, and holds them while paused until the room resumes', async () => {
        const { client, ws } = await connected();
        ws.sent.length = 0;
        client.files.set('a.tex', new Y.Text('1'));
        expect(ws.binaries().filter(b => b.kind === 'update')).toHaveLength(1);

        ws.control({ type: 'sync', sync: { mode: 'batched', intervalMs: 1000 } });
        ws.sent.length = 0;
        client.files.get('a.tex')?.insert(1, '2');
        client.files.get('a.tex')?.insert(2, '3');
        expect(ws.binaries()).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1000);
        expect(ws.binaries().filter(b => b.kind === 'update')).toHaveLength(1);

        ws.control({ type: 'sync', sync: { mode: 'paused', until: Date.now() + 60_000 } });
        ws.sent.length = 0;
        client.files.get('a.tex')?.insert(3, '4');
        client.awareness.setLocalState({ user: 'me', cursor: { file: 'a.tex', line: 1 } });
        await vi.advanceTimersByTimeAsync(PRESENCE_MS * 4);
        expect(ws.binaries()).toHaveLength(0);
        ws.control({ type: 'sync', sync: { mode: 'live' } });
        const kinds = ws.binaries().map(b => b.kind);
        expect(kinds).toContain('update');
        expect(kinds.filter(k => k === 'awareness')).toHaveLength(1);
        client.close();
    });

    it("sends only this client's presence, at most once per PRESENCE_MS, the latest state last", async () => {
        const { client, ws } = await connected();
        // Opening sent the presence it had: a window after it, the next change goes at once.
        await vi.advanceTimersByTimeAsync(PRESENCE_MS);
        ws.sent.length = 0;
        for (let line = 1; line <= 5; line++) client.awareness.setLocalState({ user: 'me', cursor: { file: 'a.tex', line } });
        await vi.advanceTimersByTimeAsync(0);
        expect(ws.binaries().filter(b => b.kind === 'awareness')).toHaveLength(1);
        // The next change waits for the end of the window.
        client.awareness.setLocalState({ user: 'me', cursor: { file: 'a.tex', line: 6 } });
        await vi.advanceTimersByTimeAsync(PRESENCE_MS / 2);
        expect(ws.binaries().filter(b => b.kind === 'awareness')).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(PRESENCE_MS / 2);
        const sent = ws.binaries().filter(b => b.kind === 'awareness');
        expect(sent).toHaveLength(2);
        const other = new Y.Doc();
        const seen = new Awareness(other);
        const last = sent.at(-1);
        if (!last) throw new Error('no presence');
        applyAwarenessUpdate(seen, last.payload, 'test');
        expect(seen.getStates().get(client.awareness.clientID)).toEqual({ user: 'me', cursor: { file: 'a.tex', line: 6 } });
        seen.destroy();
        client.close();
    });

    it('sends nothing while its user does nothing, and keeps the presence of others who say nothing', async () => {
        const { client, ws } = await connected();
        client.awareness.setLocalState({ user: 'me', cursor: { file: 'a.tex', line: 6 } });
        const other = new Awareness(new Y.Doc());
        other.setLocalState({ user: 'lena' });
        const e = encoding.createEncoder();
        encoding.writeUint8(e, DOC_REVIEW);
        encoding.writeVarUint(e, MSG_AWARENESS);
        encoding.writeVarUint8Array(e, encodeAwarenessUpdate(other, [other.clientID]));
        ws.receive(encoding.toUint8Array(e));
        other.destroy();
        await vi.advanceTimersByTimeAsync(PRESENCE_MS);
        const sent = ws.sent.length;
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        // Only the heartbeat, which the room answers without waking.
        expect(ws.sent.slice(sent).every(d => d === PING)).toBe(true);
        expect(ws.sent.length - sent).toBe(Math.floor((10 * 60 * 1000) / HEARTBEAT_MS));
        expect(client.awareness.getStates().get(other.clientID)).toEqual({ user: 'lena' });
        expect(vi.getTimerCount()).toBe(1);
        expect(FakeSocket.all).toHaveLength(1);
        client.close();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('takes a socket that hears nothing for SILENT_MS for gone, and connects again', async () => {
        const { client, ws, on } = await connected();
        ws.answers = false;
        await vi.advanceTimersByTimeAsync(SILENT_MS);
        expect(FakeSocket.all).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
        expect(on.log).toContain('connection:closed');
        expect(ws.readyState).toBe(FakeSocket.CLOSED);
        await vi.advanceTimersByTimeAsync(1000);
        expect(FakeSocket.all).toHaveLength(2);
        client.close();
    });

    it('leaves the room while away, sending what it held first, and comes back with a fresh sync', async () => {
        const { client, ws } = await connected();
        ws.control({ type: 'sync', sync: { mode: 'batched', intervalMs: 2000 } });
        client.files.set('a.tex', new Y.Text('held back'));
        const before = ws.binaries().length;
        client.away(true);
        expect(ws.binaries().filter(b => b.kind === 'update')).toHaveLength(
            ws
                .binaries()
                .slice(0, before)
                .filter(b => b.kind === 'update').length + 1,
        );
        expect(ws.readyState).toBe(FakeSocket.CLOSED);
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        expect(FakeSocket.all).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
        client.away(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(FakeSocket.all).toHaveLength(2);
        const again = FakeSocket.all[1];
        if (!again) throw new Error('no socket');
        again.open();
        expect(again.binaries().filter(b => b.kind === 'step1')).toHaveLength(2);
        client.close();
    });

    it('reconnects with backoff after the socket closes, syncing again rather than resending what was queued', async () => {
        const { client, ws, on } = await connected();
        ws.close();
        expect(on.log.at(-1)).toBe('connection:closed');
        client.files.set('offline.tex', new Y.Text('kept'));
        expect(FakeSocket.all).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(500);
        expect(FakeSocket.all).toHaveLength(2);
        const next = FakeSocket.all[1];
        if (!next) throw new Error('no second socket');
        next.open();
        // Only the two step 1s: the offline edit goes as the answer to the room's step 1, not as a queued update.
        expect(
            next
                .binaries()
                .filter(b => b.kind !== 'awareness')
                .map(b => b.kind),
        ).toEqual(['step1', 'step1']);
        next.receive(step(DOC_TEXT, new Y.Doc(), 1));
        const reply = next.binaries().find(b => b.kind === 'step2');
        const room = new Y.Doc();
        if (reply) Y.applyUpdate(room, reply.payload);
        expect(room.getMap<Y.Text>('files').get('offline.tex')?.toJSON()).toBe('kept');
        client.close();
    });

    it('is seen again after a reconnection by those who dropped its presence when the last connection went', async () => {
        const { client, ws } = await connected();
        const room = new Awareness(new Y.Doc());
        const take = (socket: FakeSocket): void => {
            for (const b of socket.binaries().filter(x => x.kind === 'awareness')) applyAwarenessUpdate(room, b.payload, 'client');
        };
        client.awareness.setLocalState({ user: 'me', cursor: { file: 'a.tex', line: 2 } });
        await vi.advanceTimersByTimeAsync(PRESENCE_MS);
        take(ws);
        expect(room.getStates().get(client.awareness.clientID)).toBeDefined();
        ws.close();
        removeAwarenessStates(room, [client.awareness.clientID], 'room');
        await vi.advanceTimersByTimeAsync(500);
        const next = FakeSocket.all[1];
        if (!next) throw new Error('no second socket');
        next.open();
        take(next);
        expect(room.getStates().get(client.awareness.clientID)).toEqual({ user: 'me', cursor: { file: 'a.tex', line: 2 } });
        room.destroy();
        client.close();
    });

    it('resyncs by reconnecting once the room takes messages again after refusing one while paused', async () => {
        const { client, ws, on } = await connected();
        ws.control({ type: 'sync', sync: { mode: 'paused', until: Date.now() + 5000 } });
        ws.control({ type: 'refused', reason: 'paused' });
        expect(on.log.at(-1)).toBe('refused:paused');
        ws.control({ type: 'sync', sync: { mode: 'live' } });
        expect(ws.readyState).toBe(FakeSocket.CLOSED);
        await vi.advanceTimersByTimeAsync(500);
        expect(FakeSocket.all).toHaveLength(2);
        client.close();
    });

    it('stops and reports signed out when the ticket is refused for the sign-in, and retries other failures', async () => {
        const on = events();
        let calls = 0;
        const client = new RoomClient(async () => {
            calls++;
            if (calls === 1) throw new Error('No ticket (500)');
            throw new TicketRefused(401);
        }, on);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(500);
        expect(calls).toBe(2);
        expect(on.log.slice(-2)).toEqual(['connection:closed', 'signed-out']);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(calls).toBe(2);
        expect(FakeSocket.all).toHaveLength(0);
        client.close();
    });

    it('reports nothing and leaves no timer after close, even with a ticket still on its way', async () => {
        const on = events();
        let resolve: (url: string) => void = () => {};
        const client = new RoomClient(() => new Promise<string>(r => (resolve = r)), on);
        client.awareness.setLocalState({ user: 'me' });
        client.close();
        resolve('wss://late');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(FakeSocket.all).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);

        const open = await connected();
        open.client.awareness.setLocalState({ user: 'me', cursor: null });
        const before = open.on.log.length;
        open.client.close();
        expect(open.ws.readyState).toBe(FakeSocket.CLOSED);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(open.on.log.length).toBe(before);
        expect(FakeSocket.all).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
    });
});

/** BroadcastChannels of one name in one browser: what one posts reaches the others, a task later. */
class Hub {
    private readonly members = new Set<FakeChannel>();
    channel(): FakeChannel {
        const c = new FakeChannel(this.members);
        this.members.add(c);
        return c;
    }
}

class FakeChannel implements TabChannel {
    private readonly listeners = new Set<(e: MessageEvent<unknown>) => void>();
    constructor(private readonly members: Set<FakeChannel>) {}
    postMessage(m: TabMessage): void {
        for (const c of this.members) if (c !== this) queueMicrotask(() => c.deliver(structuredClone(m)));
    }
    private deliver(data: unknown): void {
        for (const l of this.listeners) l(new MessageEvent('message', { data }));
    }
    addEventListener(_type: 'message', listener: (e: MessageEvent<unknown>) => void): void {
        this.listeners.add(listener);
    }
    removeEventListener(_type: 'message', listener: (e: MessageEvent<unknown>) => void): void {
        this.listeners.delete(listener);
    }
    close(): void {
        this.members.delete(this);
    }
}

describe('RoomClient alone in the room', () => {
    it('sends changes every SOLO_MS and only its first presence on a connection, and all at once when someone comes', async () => {
        const { client, ws } = await connected(events(), true);
        client.awareness.setLocalState({ user: 'me', cursor: { file: 'a.tex', line: 1 } });
        await vi.advanceTimersByTimeAsync(PRESENCE_MS);
        client.files.set('a.tex', new Y.Text('one'));
        client.awareness.setLocalState({ user: 'me', cursor: { file: 'a.tex', line: 2 } });
        await vi.advanceTimersByTimeAsync(SOLO_MS - 100);
        // The connection's first presence only.
        expect(ws.binaries().filter(b => b.kind === 'update')).toHaveLength(0);
        expect(ws.binaries().filter(b => b.kind === 'awareness')).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(100);
        expect(ws.binaries().filter(b => b.kind === 'update')).toHaveLength(1);
        expect(ws.binaries().filter(b => b.kind === 'awareness')).toHaveLength(1);

        client.files.set('b.tex', new Y.Text('two'));
        ws.receive(someone().message);
        await vi.advanceTimersByTimeAsync(0);
        expect(ws.binaries().filter(b => b.kind === 'update')).toHaveLength(2);
        expect(ws.binaries().filter(b => b.kind === 'awareness')).toHaveLength(2);
        // Live from then on.
        client.files.set('c.tex', new Y.Text('three'));
        expect(ws.binaries().filter(b => b.kind === 'update')).toHaveLength(3);
        client.close();
    });

    it('is still alone with only its own other tabs, which it keeps the same directly', async () => {
        const hub = new Hub();
        const a = await connected(events(), true, hub.channel());
        a.client.awareness.setLocalState({ user: 'me', cursor: { file: 'a.tex', line: 3 } });
        a.client.files.set('a.tex', new Y.Text('typed in a'));
        // A tab opened later gets what the first holds, unsent edits included.
        const b = await connected(events(), true, hub.channel());
        await vi.advanceTimersByTimeAsync(0);
        expect(b.client.files.get('a.tex')?.toJSON()).toBe('typed in a');
        expect(b.client.awareness.getStates().get(a.client.awareness.clientID)).toEqual({ user: 'me', cursor: { file: 'a.tex', line: 3 } });
        expect(b.client.solo).toBe(true);

        b.client.files.get('a.tex')?.insert(0, 'b: ');
        await vi.advanceTimersByTimeAsync(0);
        expect(a.client.files.get('a.tex')?.toJSON()).toBe('b: typed in a');
        // Each change goes to the room from the tab where it was made, once.
        await vi.advanceTimersByTimeAsync(SOLO_MS);
        expect(a.ws.binaries().filter(x => x.kind === 'update')).toHaveLength(1);
        expect(b.ws.binaries().filter(x => x.kind === 'update')).toHaveLength(1);

        // b's own connection going does not take a's presence from b, which hears a directly.
        const aId = a.client.awareness.clientID;
        b.ws.close();
        expect(b.client.awareness.getStates().has(aId)).toBe(true);
        await vi.advanceTimersByTimeAsync(1000);
        const again = FakeSocket.all.at(-1);
        if (!again || again === b.ws) throw new Error('no new socket');
        again.open();
        expect(b.client.awareness.getStates().has(aId)).toBe(true);
        // The room's word that a left does, though the room never heard a's latest clock.
        const e = encoding.createEncoder();
        encoding.writeUint8(e, DOC_REVIEW);
        encoding.writeVarUint(e, MSG_AWARENESS);
        const removal = encoding.createEncoder();
        encoding.writeVarUint(removal, 1);
        encoding.writeVarUint(removal, aId);
        encoding.writeVarUint(removal, 0);
        encoding.writeVarString(removal, 'null');
        encoding.writeVarUint8Array(e, encoding.toUint8Array(removal));
        again.receive(encoding.toUint8Array(e));
        expect(b.client.awareness.getStates().has(aId)).toBe(false);
        // And a's own word that it is back, or gone, comes directly.
        a.client.away(true);
        a.client.away(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(b.client.awareness.getStates().has(aId)).toBe(true);
        a.client.close();
        await vi.advanceTimersByTimeAsync(0);
        expect(b.client.awareness.getStates().has(aId)).toBe(false);
        b.client.close();
    });
});

describe('RoomClient.open', () => {
    const file = { path: 'notes.md', blob: 'b'.repeat(40), text: '# Notes\n', items: '' };
    const asks = (ws: FakeSocket): number => ws.sent.filter(d => typeof d === 'string' && d.includes('"type":"open"')).length;

    it('is sent once connected, and answered when the room says the file is in', async () => {
        const on = events();
        const client = new RoomClient(async () => 'wss://app/room?ticket=t', on);
        const answer = vi.fn();
        void client.open(file.path, file.blob, file.text, 'c'.repeat(40)).then(answer);
        await vi.advanceTimersByTimeAsync(0);
        const ws = FakeSocket.all.at(-1);
        if (!ws) throw new Error('no socket');
        ws.open();
        expect(asks(ws)).toBe(1);
        expect(answer).not.toHaveBeenCalled();
        ws.control({ type: 'opened', file });
        await vi.advanceTimersByTimeAsync(0);
        expect(answer).toHaveBeenCalledWith(true);
        client.close();
    });

    it('is answered when the file arrives from someone else, and asked once however often it is asked', async () => {
        const { client, ws } = await connected();
        const a = client.open(file.path, file.blob, file.text, 'c'.repeat(40));
        const b = client.open(file.path, file.blob, file.text, 'c'.repeat(40));
        expect(asks(ws)).toBe(1);
        const room = new Y.Doc();
        room.getMap<Y.Text>('files').set(file.path, new Y.Text(file.text));
        ws.receive(step(DOC_TEXT, room, 2));
        expect(await a).toBe(true);
        expect(await b).toBe(true);
        expect(await client.open(file.path, file.blob, file.text, 'c'.repeat(40))).toBe(true);
        expect(asks(ws)).toBe(1);
        client.close();
    });

    it('is answered no when the room refuses, does not answer in time, or the client closes', async () => {
        const { client, ws } = await connected();
        const refused = client.open('a.md', file.blob, file.text, 'c'.repeat(40));
        ws.control({ type: 'refused', reason: 'invalid' });
        expect(await refused).toBe(false);
        const late = client.open('b.md', file.blob, file.text, 'c'.repeat(40));
        await vi.advanceTimersByTimeAsync(OPEN_MS);
        expect(await late).toBe(false);
        const closing = client.open('c.md', file.blob, file.text, 'c'.repeat(40));
        client.close();
        expect(await closing).toBe(false);
        expect(await client.open('d.md', file.blob, file.text, 'c'.repeat(40))).toBe(false);
    });
});

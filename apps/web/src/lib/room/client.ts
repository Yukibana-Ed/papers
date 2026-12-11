import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import { readSyncMessage, writeSyncStep1, writeUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { Tabs, type TabChannel } from './tabs.ts';
import {
    DOC_REVIEW,
    DOC_TEXT,
    HEARTBEAT_MS,
    MSG_AWARENESS,
    MSG_SYNC,
    PING,
    PONG,
    SILENT_MS,
    type Authors,
    type BaseFile,
    type DocId,
    type Identity,
    type ServerMessage,
    type SyncMode,
} from '@yukibana/papers-room-protocol';

/** What the `url` callback throws when the app's Worker turned the ticket request down for the user's sign-in (401 or
 *  403): the client stops reconnecting and reports `signedOut`. */
export class TicketRefused extends Error {
    constructor(readonly status: number) {
        super(`No ticket (${status})`);
    }
}

/** The client ids an awareness `update` removes (those with a null state). */
function removedIn(update: Uint8Array): number[] {
    const dec = decoding.createDecoder(update);
    const ids: number[] = [];
    const n = decoding.readVarUint(dec);
    for (let i = 0; i < n; i++) {
        const id = decoding.readVarUint(dec);
        decoding.readVarUint(dec);
        if (decoding.readVarString(dec) === 'null') ids.push(id);
    }
    return ids;
}

/** At most one presence message per this many milliseconds: a cursor moves on every key. */
export const PRESENCE_MS = 150;

/** How often changes are sent while nobody else is in the room (this browser's other tabs get them at once): seldom
 *  enough that the room sleeps in between. */
export const SOLO_MS = 12_000;

/** How long a file asked to be opened (`RoomClient.open`) may take to be in the room before the ask is given up. */
export const OPEN_MS = 15_000;

export interface RoomEvents {
    welcome(you: Identity, base: string | null, files: readonly BaseFile[], authors: Authors): void;
    base(base: string, files: readonly BaseFile[]): void;
    /** A file joined the room, with its committed state. */
    opened(file: BaseFile): void;
    /** More about who wrote and deleted what. */
    authors(a: Authors): void;
    sync(mode: SyncMode): void;
    /** Both documents have the room's state (after every (re)connection). */
    synced(): void;
    backupDue(): void;
    connection(state: 'connecting' | 'open' | 'closed'): void;
    refused(reason: string): void;
    /** The ticket was refused for the user's sign-in: the client has stopped, and signing in again is the way back. */
    signedOut(): void;
}

/** The app's end of a room: the branch's two Yjs documents kept in sync with the room over one WebSocket, the
 *  user's presence, and the room's sync mode honoured (changes batched or held while paused, never dropped).
 *
 *  Reconnects with jittered backoff until `close`, or until the ticket is refused for the user's sign-in; after a
 *  reconnection both documents sync again from their state vectors, so edits made while offline are sent then. An
 *  update the room refused while paused is sent the same way: the client reconnects once the room takes messages again.
 *
 *  Presence: only this client's own state is sent, when it changes and at most once per `PRESENCE_MS`; while paused
 *  only the latest state is kept, to be sent on resume. Someone else's presence lasts until the room says they left
 *  or this client's connection closes.
 *
 *  A client whose user does nothing sends only the heartbeat (`PING`), which the room answers without waking: the
 *  room can sleep under an open tab. A connection that has heard nothing for `SILENT_MS` (a laptop that slept, a
 *  network that went) is closed and made again. While `away`, the client is out of the room, and the others no
 *  longer see this client's presence.
 *
 *  Solo: while nobody but this browser's other tabs is in the room (`Tabs`, which keeps the tabs the same directly),
 *  changes are sent at most every `SOLO_MS` and presence not at all, except the first on each connection, so that others
 *  who come find this client; when someone else's presence arrives, what is held back is sent at once. */
export class RoomClient {
    readonly text = new Y.Doc();
    readonly review = new Y.Doc();
    readonly awareness = new Awareness(this.review);
    private ws: WebSocket | null = null;
    private mode: SyncMode = { mode: 'live' };
    private readonly pending = new Map<DocId, Uint8Array[]>();
    private flushTimer: ReturnType<typeof setTimeout> | undefined;
    private retryTimer: ReturnType<typeof setTimeout> | undefined;
    private presenceTimer: ReturnType<typeof setTimeout> | undefined;
    private presenceDue = false;
    private presenceAt = Number.NEGATIVE_INFINITY;
    private heartbeat: ReturnType<typeof setInterval> | undefined;
    /** When the open socket last brought anything (epoch ms). */
    private heard = 0;
    private retry = 0;
    private closed = false;
    private isAway = false;
    /** Whether this client's presence went on the open connection. */
    private announced = false;
    /** An update was refused while paused: reconnect (a full resync) once the room takes messages again. */
    private resync = false;
    private readonly syncedDocs = new Set<DocId>();
    private readonly docListeners: [Y.Doc, (u: Uint8Array, origin: unknown) => void][] = [];
    /** Files asked to be opened (`open`) that are not in the room yet: path → the message, who waits for the answer,
     *  and when the ask is given up. */
    private readonly opening = new Map<string, { readonly message: string; readonly waiting: ((ok: boolean) => void)[]; readonly timer: ReturnType<typeof setTimeout> }>();
    /** Answers the asks of `opening` for the files the text document has now. */
    private readonly onFiles = (): void => {
        for (const path of this.opening.keys()) if (this.files.has(path)) this.answerOpen(path, true);
    };

    /** Precondition: `url` resolves to the room's WebSocket URL on the app's own origin, with a fresh ticket: it is
     *  called for every (re)connection, since tickets last a minute. It throws `TicketRefused` when the user's sign-in
     *  is what failed. With a null `url` the client is of no room: it never connects, its documents are this page's
     *  alone (what a project runs on while its room cannot be reached), and what it would tell a room goes nowhere.
     *  With a `tabs` channel (one per branch, shared by this browser's tabs of it), the tabs keep each other the same. */
    constructor(
        private readonly url: (() => Promise<string>) | null,
        private readonly on: RoomEvents,
        tabs: TabChannel | null = null,
    ) {
        for (const [id, doc] of [
            [DOC_TEXT, this.text],
            [DOC_REVIEW, this.review],
        ] as const) {
            const listener = (u: Uint8Array, origin: unknown): void => {
                // What another tab did is that tab's to send.
                if (origin !== this && (this.tabs === null || origin !== this.tabs) && this.url !== null) this.queue(id, u);
            };
            doc.on('update', listener);
            this.docListeners.push([doc, listener]);
        }
        // y-protocols renews the local state every 15 s and times others out after 30 s. Neither is wanted: a message
        // every 15 s from every open tab keeps the room awake all day (awake time is what the platform bills), and the
        // room says when someone left.
        // `destroy` is the one public way to stop that timer; it also clears the local state and the listeners (none
        // yet), and the awareness works as before otherwise.
        this.awareness.destroy();
        this.awareness.on('update', this.onAwareness);
        this.tabs = tabs === null ? null : new Tabs(tabs, this.text, this.review, this.awareness, this);
        this.files.observe(this.onFiles);
        this.connect();
    }

    private readonly tabs: Tabs | null;

    /** Whether this client holds changes back from the room (batched, paused, solo or away). */
    get holding(): boolean {
        for (const list of this.pending.values()) if (list.length) return true;
        return false;
    }

    /** Whether nobody but this browser's other tabs is in the room, as far as this client knows. */
    get solo(): boolean {
        for (const id of this.awareness.getStates().keys()) if (id !== this.awareness.clientID && !this.tabs?.local.has(id)) return false;
        return true;
    }

    private readonly onAwareness = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown): void => {
        // Remote states (applied here, or timed out by the awareness itself) are the room's to tell; only ours is sent.
        if (origin === this || ![...added, ...updated, ...removed].includes(this.awareness.clientID)) return;
        this.presenceDue = true;
        this.schedulePresence();
    };

    private schedulePresence(): void {
        if (this.presenceTimer !== undefined) return;
        this.presenceTimer = setTimeout(
            () => {
                this.presenceTimer = undefined;
                this.sendPresence();
            },
            Math.max(0, this.presenceAt + PRESENCE_MS - Date.now()),
        );
    }

    /** Sends this client's presence if it changed since the last send and the room takes messages now. */
    private sendPresence(): void {
        const ws = this.ws;
        // Alone, only a connection's first presence goes, so that others who come find this client.
        if (!this.presenceDue || ws?.readyState !== WebSocket.OPEN || this.mode.mode === 'paused' || (this.solo && this.announced)) return;
        this.announced = true;
        this.presenceDue = false;
        this.presenceAt = Date.now();
        const e = encoding.createEncoder();
        encoding.writeUint8(e, DOC_REVIEW);
        encoding.writeVarUint(e, MSG_AWARENESS);
        encoding.writeVarUint8Array(e, encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
        ws.send(encoding.toUint8Array(e));
    }

    private connect(): void {
        if (this.closed || this.isAway || this.url === null || this.ws !== null) return;
        this.on.connection('connecting');
        this.url().then(
            url => this.openSocket(url),
            (e: unknown) => {
                if (this.closed) return;
                if (e instanceof TicketRefused && (e.status === 401 || e.status === 403)) {
                    this.closed = true;
                    this.on.connection('closed');
                    this.on.signedOut();
                } else this.retryLater();
            },
        );
    }

    /** Connects again after 0.5 s, doubling up to 30 s, each wait jittered down by up to half, so that the clients a
     *  room restart dropped do not all come back at once. */
    private retryLater(): void {
        if (this.closed || this.isAway) return;
        const wait = Math.min(30_000, 500 * 2 ** this.retry++) * (0.5 + Math.random() / 2);
        this.retryTimer = setTimeout(() => this.connect(), wait);
    }

    private openSocket(url: string): void {
        if (this.closed || this.isAway || this.ws !== null) return;
        const ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
        this.ws = ws;
        ws.addEventListener('open', () => {
            if (this.ws !== ws) return;
            this.retry = 0;
            this.resync = false;
            this.heard = Date.now();
            this.announced = false;
            // A first beat at once: from it on, the room knows this connection keeps one.
            ws.send(PING);
            clearInterval(this.heartbeat);
            this.heartbeat = setInterval(() => {
                if (this.ws !== ws) return;
                // Also after a sleep of the whole computer: the first beat after it finds the socket long silent.
                if (Date.now() - this.heard > SILENT_MS) this.lost(ws);
                else if (ws.readyState === WebSocket.OPEN) ws.send(PING);
            }, HEARTBEAT_MS);
            this.syncedDocs.clear();
            // The room's step 1 on this connection gets everything it lacks as our step 2, queued updates included.
            this.pending.clear();
            clearTimeout(this.flushTimer);
            this.on.connection('open');
            for (const [id, doc] of [
                [DOC_TEXT, this.text],
                [DOC_REVIEW, this.review],
            ] as const) {
                const e = encoding.createEncoder();
                encoding.writeUint8(e, id);
                encoding.writeVarUint(e, MSG_SYNC);
                writeSyncStep1(e, doc);
                ws.send(encoding.toUint8Array(e));
            }
            for (const o of this.opening.values()) ws.send(o.message);
            const mine = this.awareness.getLocalState();
            if (mine !== null) {
                // Set again, so its clock moves on: the room and the others dropped this client's presence when the
                // last connection went, and keep its clock; the same state under the same clock would be ignored.
                this.awareness.setLocalState({ ...mine });
                this.presenceDue = true;
                this.sendPresence();
            }
        });
        ws.addEventListener('message', (m: MessageEvent) => {
            if (this.ws !== ws) return;
            this.heard = Date.now();
            if (m.data === PONG) return;
            if (typeof m.data === 'string') this.control(m.data);
            else if (m.data instanceof ArrayBuffer) this.binary(new Uint8Array(m.data));
        });
        ws.addEventListener('close', () => this.lost(ws));
    }

    /** `ws` closed, or is taken for gone: it is let go of, and the client connects again unless closed or away. */
    private lost(ws: WebSocket): void {
        if (this.ws !== ws) return;
        this.ws = null;
        clearInterval(this.heartbeat);
        this.heartbeat = undefined;
        // A close sent on a dead socket may never be answered: its events are no longer listened to.
        ws.close();
        this.on.connection('closed');
        // Others' presence is stale once we cannot hear them.
        removeAwarenessStates(
            this.awareness,
            // This browser's other tabs are heard directly.
            [...this.awareness.getStates().keys()].filter(id => id !== this.awareness.clientID && !this.tabs?.local.has(id)),
            this,
        );
        this.retryLater();
    }

    /** Takes the client out of the room (`true`: what it holds back is sent first, its socket closed, so the room
     *  drops its presence at once) or back in (`false`: it connects again and both documents sync). Edits made
     *  meanwhile are kept and sent on return. Does nothing for a client of no room, or after `close`. */
    away(away: boolean): void {
        if (this.closed || this.url === null || away === this.isAway) return;
        this.isAway = away;
        this.tabs?.announce(!away);
        if (away) {
            clearTimeout(this.retryTimer);
            this.flush();
            const ws = this.ws;
            if (ws) this.lost(ws);
        } else {
            this.retry = 0;
            this.connect();
        }
    }

    private control(data: string): void {
        let m: ServerMessage;
        try {
            m = JSON.parse(data) as ServerMessage;
        } catch {
            return;
        }
        switch (m.type) {
            case 'welcome':
                this.mode = m.sync;
                this.on.welcome(m.you, m.base, m.files, m.authors);
                this.on.sync(m.sync);
                break;
            case 'base':
                this.on.base(m.base, m.files);
                break;
            case 'sync':
                this.mode = m.sync;
                this.on.sync(m.sync);
                this.scheduleFlush();
                break;
            case 'opened':
                this.on.opened(m.file);
                this.answerOpen(m.file.path, true);
                break;
            case 'authors':
                this.on.authors({ writers: m.writers, deleted: m.deleted });
                break;
            case 'backup-due':
                this.on.backupDue();
                break;
            case 'refused':
                if (m.reason === 'paused') this.resync = true;
                // The room does not say which message it refused: an ask to open may have been, and is asked again later.
                for (const path of this.opening.keys()) this.answerOpen(path, false);
                this.on.refused(m.reason);
                break;
        }
    }

    private binary(data: Uint8Array): void {
        const dec = decoding.createDecoder(data);
        const id = decoding.readUint8(dec);
        const kind = decoding.readVarUint(dec);
        if (kind === MSG_AWARENESS) {
            const solo = this.solo;
            const update = decoding.readVarUint8Array(dec);
            applyAwarenessUpdate(this.awareness, update, this);
            // The room says another tab of this browser left: its clock here can be ahead of the room's (it told this
            // tab directly what it did not tell the room), so the removal is applied whatever the clock. A tab still
            // open sets its presence again when it reconnects, and the tabs hear it.
            const gone = removedIn(update).filter(c => this.tabs?.local.has(c) && this.awareness.getStates().has(c));
            if (gone.length) removeAwarenessStates(this.awareness, gone, this);
            // Someone came: they see what this client held back, and where it is, at once.
            if (solo && !this.solo) this.scheduleFlush();
            return;
        }
        if (kind !== MSG_SYNC || (id !== DOC_TEXT && id !== DOC_REVIEW)) return;
        const doc = id === DOC_TEXT ? this.text : this.review;
        const reply = encoding.createEncoder();
        encoding.writeUint8(reply, id);
        encoding.writeVarUint(reply, MSG_SYNC);
        const type = readSyncMessage(dec, reply, doc, this);
        if (encoding.length(reply) > 2) this.sendRaw(encoding.toUint8Array(reply));
        // A step 2 answers our step 1: that document now has everything the room had.
        if (type === 1 && !this.syncedDocs.has(id)) {
            this.syncedDocs.add(id);
            if (this.syncedDocs.size === 2) this.on.synced();
        }
    }

    private queue(id: DocId, update: Uint8Array): void {
        const list = this.pending.get(id) ?? [];
        list.push(update);
        this.pending.set(id, list);
        this.scheduleFlush();
    }

    private scheduleFlush(): void {
        clearTimeout(this.flushTimer);
        if (this.closed) return;
        const m: SyncMode = this.mode.mode === 'live' && this.solo ? { mode: 'batched', intervalMs: SOLO_MS } : this.mode;
        if (m.mode === 'live') return this.flush();
        const wait = m.mode === 'batched' ? m.intervalMs : Math.max(1000, m.until - Date.now());
        this.flushTimer = setTimeout(() => {
            if (this.mode.mode === 'paused' && Date.now() >= this.mode.until) this.mode = { mode: 'live' };
            this.flush();
        }, wait);
    }

    private flush(): void {
        const ws = this.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN || this.mode.mode === 'paused') return;
        if (this.resync) {
            // Reconnecting syncs both documents from their state vectors, the refused updates included.
            this.resync = false;
            ws.close();
            return;
        }
        this.sendPresence();
        for (const [id, list] of this.pending) {
            if (!list.length) continue;
            const e = encoding.createEncoder();
            encoding.writeUint8(e, id);
            encoding.writeVarUint(e, MSG_SYNC);
            writeUpdate(e, Y.mergeUpdates(list));
            ws.send(encoding.toUint8Array(e));
        }
        this.pending.clear();
    }

    private sendRaw(data: Uint8Array<ArrayBuffer> | string): void {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
    }

    /** Asks the room to put a file in as of `commit` (the room keeps it if it has it already): sent at once when
     *  connected, else on connecting. Resolves true once the file is in the text document (opened by this ask, or by
     *  anyone), false once the room refused, or `OPEN_MS` passed without it, or the client closed. Never rejects. */
    open(path: string, blob: string, text: string, commit: string): Promise<boolean> {
        if (this.files.has(path)) return Promise.resolve(true);
        if (this.closed || this.url === null) return Promise.resolve(false);
        return new Promise(resolve => {
            const asked = this.opening.get(path);
            if (asked) return void asked.waiting.push(resolve);
            const message = JSON.stringify({ type: 'open', path, blob, text, commit });
            this.opening.set(path, { message, waiting: [resolve], timer: setTimeout(() => this.answerOpen(path, false), OPEN_MS) });
            this.sendRaw(message);
        });
    }

    /** Answers everyone waiting for the ask to open `path` with `ok`, and forgets the ask. */
    private answerOpen(path: string, ok: boolean): void {
        const o = this.opening.get(path);
        if (!o) return;
        this.opening.delete(path);
        clearTimeout(o.timer);
        for (const resolve of o.waiting) resolve(ok);
    }

    /** Tells the room that `commit` now holds `files`: its new base. */
    committed(commit: string, files: readonly BaseFile[]): void {
        this.sendRaw(JSON.stringify({ type: 'committed', commit, files }));
    }

    /** Hands the room a push made outside it, merged into the session (`mergePush`): the room applies `update` and
     *  takes `to` as its base only if its base is still `from`, so one of several such merges is applied. */
    pulled(from: string, to: string, update: Uint8Array, files: readonly BaseFile[]): void {
        let binary = '';
        for (let i = 0; i < update.length; i += 0x8000) binary += String.fromCharCode(...update.subarray(i, i + 0x8000));
        this.sendRaw(JSON.stringify({ type: 'pulled', from, to, update: btoa(binary), files }));
    }

    /** Tells the room that a WIP backup of its changes was pushed as `commit`. */
    backedUp(commit: string): void {
        this.sendRaw(JSON.stringify({ type: 'backed-up', commit }));
    }

    /** The session text of every file the room has. */
    get files(): Y.Map<Y.Text> {
        return this.text.getMap<Y.Text>('files');
    }

    /** Leaves the room for good: closes the socket (the room drops this client's presence with it) and releases every
     *  timer and listener. Promises: no event is reported after it returns; calling it again does nothing. */
    close(): void {
        this.closed = true;
        this.awareness.off('update', this.onAwareness);
        clearTimeout(this.flushTimer);
        clearTimeout(this.retryTimer);
        clearTimeout(this.presenceTimer);
        clearInterval(this.heartbeat);
        this.presenceTimer = undefined;
        this.tabs?.close();
        this.awareness.destroy();
        for (const [doc, listener] of this.docListeners) doc.off('update', listener);
        this.files.unobserve(this.onFiles);
        for (const path of this.opening.keys()) this.answerOpen(path, false);
        const ws = this.ws;
        this.ws = null;
        ws?.close();
    }
}

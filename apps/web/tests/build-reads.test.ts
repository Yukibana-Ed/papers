import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { BuildReads } from '#lib/room/build-reads.ts';

describe('BuildReads', () => {
    it('keeps what two people add at once, and only the newest of each kind', () => {
        const a = new Y.Doc();
        const b = new Y.Doc();
        new BuildReads(a, 3).add('tex-live', ['x.sty', 'y.sty'], 1);
        new BuildReads(b, 3).add('tex-live', ['z.sty'], 2);
        Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
        Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
        const reads = new BuildReads(a, 3);
        expect(reads.list('tex-live')).toEqual(['x.sty', 'y.sty', 'z.sty']);
        expect(new BuildReads(b, 3).list('tex-live')).toEqual(['x.sty', 'y.sty', 'z.sty']);
        reads.add('tex-live', ['w.sty'], 3);
        expect(reads.list('tex-live')).toHaveLength(3);
        expect(reads.list('tex-live').at(-1)).toBe('w.sty');
        expect(reads.list('project')).toEqual([]);
    });
});

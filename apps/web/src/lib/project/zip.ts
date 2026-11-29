/** A file to put in a zip: its path inside the archive (`/`-separated, no leading `/`) and how to get its bytes. */
export interface ZipInput {
    readonly path: string;
    readonly bytes: () => Uint8Array | Promise<Uint8Array>;
}

/** Files whose bytes are compressed already: stored as they are, since deflating them again only costs time. */
const COMPRESSED = /\.(png|jpe?g|gif|webp|pdf|woff2?|zip|gz|bz2|xz|zst|7z|mp[34]|webm)$/i;

const CRC_TABLE = ((): Uint32Array => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();

/** The CRC-32 of `bytes`, as zip and gzip use it. */
export function crc32(bytes: Uint8Array): number {
    let c = 0xffffffff;
    for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

/** `bytes` as raw deflate, by the browser's own compressor. */
async function deflate(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface Packed {
    readonly name: Uint8Array;
    readonly crc: number;
    readonly method: 0 | 8;
    readonly data: Uint8Array<ArrayBuffer>;
    readonly size: number;
}

/** Packs `bytes`: deflated when that makes them smaller, stored otherwise. */
async function pack(path: string, bytes: Uint8Array): Promise<Packed> {
    const name = new TextEncoder().encode(path);
    const crc = crc32(bytes);
    if (!COMPRESSED.test(path) && bytes.length > 0) {
        const data = await deflate(bytes);
        if (data.length < bytes.length) return { name, crc, method: 8, data, size: bytes.length };
    }
    // A copy: a Blob takes only bytes of a plain ArrayBuffer, and the caller's stay the caller's.
    return { name, crc, method: 0, data: new Uint8Array(bytes), size: bytes.length };
}

/** `when` as MS-DOS time and date, in local time (zip's own clock), clamped to the years zip can say (1980 to 2107). */
function dosTime(when: Date): { time: number; date: number } {
    const year = Math.min(Math.max(when.getFullYear(), 1980), 2107);
    return {
        time: (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1),
        date: ((year - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
    };
}

/** The most entries and bytes a zip without the Zip64 extension holds. */
const MAX_ENTRIES = 0xffff;
const MAX_BYTES = 0xffffffff;

/** A zip archive of `files`, in their order, every entry dated `when`. Text-like files are deflated, compressed
 *  formats (images, PDFs, fonts) stored. Each file's bytes are read and packed `parallel` at a time; `onProgress`
 *  is told after each how many of the files are packed.
 *
 *  Requires: the paths are distinct, relative and `/`-separated; at most 65 535 files, and the archive under 4 GiB
 *  (no Zip64): throws `RangeError` otherwise. A failure to read a file rejects the whole archive. */
export async function zip(files: readonly ZipInput[], onProgress: (done: number, total: number) => void = () => {}, when = new Date(), parallel = 8): Promise<Blob> {
    if (files.length > MAX_ENTRIES) throw new RangeError('Too many files for a zip');
    const packed: Packed[] = [];
    let next = 0;
    let done = 0;
    onProgress(0, files.length);
    await Promise.all(
        Array.from({ length: Math.min(parallel, files.length) }, async () => {
            while (next < files.length) {
                const i = next++;
                const f = files[i];
                if (f === undefined) continue;
                packed[i] = await pack(f.path, await f.bytes());
                onProgress(++done, files.length);
            }
        }),
    );
    const { time, date } = dosTime(when);
    const parts: Uint8Array<ArrayBuffer>[] = [];
    const central: Uint8Array<ArrayBuffer>[] = [];
    let offset = 0;
    for (const p of packed) {
        // Bit 11: the name is UTF-8.
        const common = (v: DataView, at: number): void => {
            v.setUint16(at, 20, true);
            v.setUint16(at + 2, 0x0800, true);
            v.setUint16(at + 4, p.method, true);
            v.setUint16(at + 6, time, true);
            v.setUint16(at + 8, date, true);
            v.setUint32(at + 10, p.crc, true);
            v.setUint32(at + 14, p.data.length, true);
            v.setUint32(at + 18, p.size, true);
            v.setUint16(at + 22, p.name.length, true);
        };
        const local = new Uint8Array(30 + p.name.length);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        common(lv, 4);
        local.set(p.name, 30);
        const entry = new Uint8Array(46 + p.name.length);
        const cv = new DataView(entry.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        common(cv, 6);
        cv.setUint32(42, offset, true);
        entry.set(p.name, 46);
        parts.push(local, p.data);
        central.push(entry);
        offset += local.length + p.data.length;
        if (offset > MAX_BYTES) throw new RangeError('Too large for a zip');
    }
    const centralSize = central.reduce((n, c) => n + c.length, 0);
    if (offset + centralSize > MAX_BYTES) throw new RangeError('Too large for a zip');
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, packed.length, true);
    ev.setUint16(10, packed.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end], { type: 'application/zip' });
}

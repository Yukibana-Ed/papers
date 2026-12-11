/** The git blob SHA of `bytes`, as git computes it: SHA-1 of `blob <length>\0` and the bytes. */
export async function gitBlobSha(bytes: Uint8Array): Promise<string> {
    const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
    const all = new Uint8Array(head.length + bytes.length);
    all.set(head);
    all.set(bytes, head.length);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
    return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

import { imageResponse, imageTarget } from '#lib/web-image.ts';

/** `/image?url=<address>`: the web image at the address, for the Markdown preview (`#lib/web-image.ts`). No cookies or
 *  referrer go with it, and the body streams through. Cloudflare's cache keeps it for a day, so an image many readers
 *  see is fetched from its host about once a day. */
export async function GET({ url }: { url: URL }): Promise<Response> {
    const target = imageTarget(url.searchParams.get('url'));
    if (target === null) return new Response(null, { status: 400 });
    const init: RequestInit & { cf: { cacheEverything: boolean; cacheTtl: number } } = {
        headers: { Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8', 'User-Agent': 'Yukibana-Papers-Images' },
        cf: { cacheEverything: true, cacheTtl: 86400 },
    };
    try {
        const upstream = await fetch(target, init);
        return imageResponse(upstream);
    } catch {
        return new Response(null, { status: 502 });
    }
}

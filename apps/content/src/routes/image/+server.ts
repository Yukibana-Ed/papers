import { imageResponse, imageTarget } from '#lib/web-image.ts';

/** `/image?url=<address>`: the web image at the address, fetched by the Worker for the Markdown preview
 *  (`#lib/web-image.ts`). No cookies or referrer go with it. */
export async function GET({ url }: { url: URL }): Promise<Response> {
    const target = imageTarget(url.searchParams.get('url'));
    if (target === null) return new Response(null, { status: 400 });
    try {
        const upstream = await fetch(target, {
            headers: { Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8', 'User-Agent': 'Yukibana-Papers-Images' },
            redirect: 'follow',
        });
        return await imageResponse(upstream);
    } catch {
        return new Response(null, { status: 502 });
    }
}

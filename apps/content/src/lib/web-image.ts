/** Web images for the Markdown preview, served from this origin: the frame is cross-origin isolated (COEP
 *  `require-corp`, for the engines' threads) and loads images only from itself (CSP `img-src 'self'`), so an image on
 *  another site is fetched by this Worker and passed on, as GitHub's camo does. The reader's address and the document
 *  they read are not shown to the image's host either. */

/** The largest image passed on, in bytes, as the host states it. */
export const IMAGE_LIMIT = 10 * 1024 * 1024;

/** The path of this origin that serves the web image at `src`, or null when `src` is not an http or https address. */
export function webImagePath(src: string): string | null {
    return imageTarget(src) === null ? null : `/image?url=${encodeURIComponent(src)}`;
}

/** The address a `/image?url=` request may fetch: http or https, without credentials, at most 4096 characters; else
 *  null. */
export function imageTarget(url: string | null): URL | null {
    if (url === null || url.length > 4096 || !URL.canParse(url)) return null;
    const u = new URL(url);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username !== '' || u.password !== '') return null;
    return u;
}

/** The image types passed on: raster images, and SVG (shown only as an image: the response forbids it to run anything
 *  when opened directly). */
export function isImageType(type: string | null): boolean {
    const t = (type ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    return /^image\/(png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)$/.test(t);
}

/** The response for a fetched image: `upstream`'s body, streamed through untouched (no copy, almost no CPU), when it
 *  succeeded with an image type and does not say it is over `IMAGE_LIMIT` bytes; else an error (404 for the host's
 *  404, 415 for something not an image, 413 for too large, 502 otherwise). Browsers keep it for a day, and it can never
 *  run as a page. */
export function imageResponse(upstream: Response): Response {
    if (!upstream.ok) return new Response(null, { status: upstream.status === 404 ? 404 : 502 });
    const type = upstream.headers.get('Content-Type');
    if (!isImageType(type)) return new Response(null, { status: 415 });
    if (Number(upstream.headers.get('Content-Length') ?? '0') > IMAGE_LIMIT) return new Response(null, { status: 413 });
    return new Response(upstream.body, {
        headers: {
            'Content-Type': type ?? 'application/octet-stream',
            'Cache-Control': 'public, max-age=86400',
            // Opened by itself (an SVG), it runs nothing and is no page of this origin.
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        },
    });
}

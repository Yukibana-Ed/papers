import { describe, expect, it } from 'vitest';
import { IMAGE_LIMIT, imageResponse, imageTarget, isImageType, webImagePath } from '#lib/web-image.ts';

describe('web images', () => {
    it('serves only http and https addresses without credentials', () => {
        expect(webImagePath('https://img.shields.io/badge/a-b-green.svg')).toBe('/image?url=https%3A%2F%2Fimg.shields.io%2Fbadge%2Fa-b-green.svg');
        expect(imageTarget('http://example.org/a.png')?.href).toBe('http://example.org/a.png');
        expect(imageTarget('javascript:alert(1)')).toBe(null);
        expect(imageTarget('file:///etc/passwd')).toBe(null);
        expect(imageTarget('https://user:pw@example.org/a.png')).toBe(null);
        expect(imageTarget(`https://example.org/${'a'.repeat(4100)}`)).toBe(null);
        expect(imageTarget(null)).toBe(null);
    });

    it('passes on images only', () => {
        expect(isImageType('image/png')).toBe(true);
        expect(isImageType('image/svg+xml; charset=utf-8')).toBe(true);
        expect(isImageType('text/html')).toBe(false);
        expect(isImageType(null)).toBe(false);
    });

    it('answers with the image, cached, never runnable as a page', async () => {
        const r = await imageResponse(new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } }));
        expect(r.status).toBe(200);
        expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
        expect(r.headers.get('Content-Security-Policy')).toContain('sandbox');
        expect(r.headers.get('Cache-Control')).toBe('public, max-age=86400');
    });

    it('refuses what is not an image, too large, or missing', async () => {
        expect((await imageResponse(new Response('<html>', { headers: { 'Content-Type': 'text/html' } }))).status).toBe(415);
        expect((await imageResponse(new Response(new Uint8Array(IMAGE_LIMIT + 1), { headers: { 'Content-Type': 'image/png' } }))).status).toBe(413);
        expect((await imageResponse(new Response(null, { status: 404 }))).status).toBe(404);
        expect((await imageResponse(new Response(null, { status: 500 }))).status).toBe(502);
    });
});

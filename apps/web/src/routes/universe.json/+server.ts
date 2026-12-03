import { workerPlatform } from '#lib/server/platform.ts';
import type { RequestHandler } from './$types';

/** Where the Universe workflow puts the catalog in the bucket. */
const KEY = 'catalog/universe.json';

/** The Typst Universe templates the New paper page lists (`UniverseCatalog`), as the Universe workflow made them (daily,
 *  and when the catalog's code changes). 404 when there is none yet, or no bucket (a local server, a preview): the page
 *  then makes the catalog itself from Universe's index. The bytes are passed through, never parsed here. */
export const GET: RequestHandler = async () => {
    const object = await workerPlatform().env.CATALOG?.get(KEY);
    if (!object) return new Response('No catalog', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    return new Response(object.body, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', ETag: object.httpEtag },
    });
};

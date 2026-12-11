import { workerPlatform } from '#lib/server/platform.ts';
import type { RequestHandler } from './$types';

/** `/catalog/latex.json` and the template archives it names (`/catalog/latex/<package>-<hash>.tar.gz`): the LaTeX class
 *  templates the New paper page lists, as the Templates workflow put them in the bucket under `catalog/`. An archive's
 *  name holds its hash, so it is cached for good; the catalog for an hour. 404 when there is none (a local server, a
 *  preview). The bytes are passed through, never parsed here. */
export const GET: RequestHandler = async ({ params }) => {
    const path = params.path;
    const archive = /^latex\/[A-Za-z0-9_.-]+-[0-9a-f]{12}\.tar\.gz$/.test(path);
    if (path !== 'latex.json' && !archive) return new Response('Not found', { status: 404 });
    const object = await workerPlatform().env.CATALOG?.get(`catalog/${path}`);
    if (!object) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    return new Response(object.body, {
        headers: {
            'Content-Type': archive ? 'application/gzip' : 'application/json',
            'Cache-Control': archive ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
            ETag: object.httpEtag,
        },
    });
};

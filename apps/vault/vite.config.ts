import type { IncomingMessage, ServerResponse } from 'node:http';

import { defineConfig, type Plugin } from 'vite';

/** The header viaProxy sends; a page the browser navigates to, or a form, cannot send it. */
const PROXY_HEADER = 'x-vault-proxy';
const MAX_REDIRECTS = 5;

/** Fetches `target` with `init`, following up to MAX_REDIRECTS redirects that stay on https; null when one leaves. */
async function fetchHttps(target: string, init: RequestInit): Promise<Response | null> {
    let url = target;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (!url.startsWith('https://')) return null;
        const res = await fetch(url, { ...init, redirect: 'manual' });
        const location = res.headers.get('location');
        if (res.status < 300 || res.status >= 400 || location === null) return res;
        url = new URL(location, url).href;
        if (res.status === 303) init = { ...init, method: 'GET', body: null };
    }
    return null;
}

/**
 * `/proxy?url=…` on the dev and preview servers: fetches the URL server-side, so requestUrl and plugin downloads from
 * GitHub releases work despite CORS, as they do in Obsidian. Only GET and POST over https, sent by viaProxy (with
 * PROXY_HEADER), are passed on; answers are sandboxed, so a fetched page never runs as the app.
 */
function proxy(): Plugin {
    const handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname !== '/proxy') return next();
        res.setHeader('content-security-policy', 'sandbox');
        res.setHeader('x-content-type-options', 'nosniff');
        const target = url.searchParams.get('url') ?? '';
        if (req.headers[PROXY_HEADER] !== '1' || !target.startsWith('https://') || (req.method !== 'GET' && req.method !== 'POST')) {
            res.statusCode = 400;
            res.end('Only https GET and POST from the app are proxied.');
            return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
            const body = req.method === 'POST' ? Buffer.concat(chunks) : null;
            const headers: Record<string, string> = {};
            const type = req.headers['content-type'];
            if (type) headers['content-type'] = type;
            fetchHttps(target, { method: req.method ?? 'GET', headers, body })
                .then(async r => {
                    if (!r) {
                        res.statusCode = 502;
                        res.end('A redirect left https.');
                        return;
                    }
                    res.statusCode = r.status;
                    const ct = r.headers.get('content-type');
                    if (ct) res.setHeader('content-type', ct);
                    res.end(Buffer.from(await r.arrayBuffer()));
                })
                .catch((e: unknown) => {
                    res.statusCode = 502;
                    res.end(String(e));
                });
        });
    };
    return {
        name: 'vault-proxy',
        configureServer: server => void server.middlewares.use(handler),
        configurePreviewServer: server => void server.middlewares.use(handler),
    };
}

export default defineConfig({
    plugins: [proxy()],
    // One bundle: the engine with its icons, CodeMirror, KaTeX and markdown-it, all needed before a note shows.
    // The CSS target keeps light-dark() as it is: rewritten for older browsers, the tokens would take the page's colour
    // scheme and not the vault's, which the engine sets on the body.
    build: { target: 'es2024', cssTarget: ['chrome123', 'edge123', 'firefox120', 'safari17.5'], chunkSizeWarningLimit: 2500 },
});

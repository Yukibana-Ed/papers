import { defineConfig, type Plugin } from 'vite';

/**
 * `/proxy?url=…` on the dev and preview servers: fetches the URL server-side, so requestUrl and plugin downloads from
 * GitHub releases work despite CORS, as they do in Obsidian. Only GET and POST over https are passed on.
 */
function proxy(): Plugin {
    const handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, next: () => void) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname !== '/proxy') return next();
        const target = url.searchParams.get('url') ?? '';
        if (!target.startsWith('https://') || (req.method !== 'GET' && req.method !== 'POST')) {
            res.statusCode = 400;
            res.end('Only https GET and POST are proxied.');
            return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
            const body = req.method === 'POST' ? Buffer.concat(chunks) : null;
            const headers: Record<string, string> = {};
            const type = req.headers['content-type'];
            if (type) headers['content-type'] = type;
            fetch(target, { method: req.method ?? 'GET', headers, body, redirect: 'follow' })
                .then(async r => {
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
    build: { target: 'es2024', chunkSizeWarningLimit: 2500 },
});

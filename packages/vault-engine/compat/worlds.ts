// Where a check runs: the engine in a browser page. It takes a vault as files and returns a page whose `app` is ready,
// with the errors the page threw.

import { chromium, type Page } from '@playwright/test';

export type VaultFiles = Record<string, string>;

export interface Session {
    page: Page;
    /** Uncaught errors and console errors since the vault opened, in order. */
    errors: string[];
    /** The hosts outside the harness that the page tried to reach; the world is offline, so every such request failed. */
    offline: Set<string>;
    close(): Promise<void>;
}

export interface World {
    open(files: VaultFiles): Promise<Session>;
    dispose(): Promise<void>;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** How long a session waits after the layout is ready, for plugins' deferred work (onLayoutReady, timers). */
export const SETTLE_MS = 1500;

/** How long a vault may take to open, plugins loading included. */
export const OPEN_MS = 60_000;

function watchErrors(page: Page): string[] {
    const errors: string[] = [];
    // The first stack frame says where the error came from (a plugin's line or the engine's), which the message alone does not.
    page.on('pageerror', e => {
        // A request the offline world refused, left uncaught by the plugin: `offline` records it; when it lands is timing.
        if (e.message === 'Failed to fetch' && (e.stack ?? '').includes('viaProxy')) return;
        errors.push(`pageerror: ${e.message}${/\n\s+(at .*)/.exec(e.stack ?? '')?.[1]?.replace(/^at /, ' @ ') ?? ''}`);
    });
    page.on('console', m => {
        // The browser's own note on a request the offline world refused, and a plugin's report of it, are not failures; `offline` records it.
        if (m.type() === 'error' && !/ERR_INTERNET_DISCONNECTED|Failed to fetch/.test(m.text())) errors.push(`console: ${m.text().slice(0, 300)}`);
    });
    return errors;
}

/** The engine in `apps/vault`'s harness page at `url` (`?harness`), one browser page per vault. */
export async function engineWorld(url: string): Promise<World> {
    const executablePath = process.env['COMPAT_CHROMIUM'];
    const browser = await chromium.launch(executablePath ? { executablePath } : {});
    return {
        async open(files) {
            // Someone who runs a paste command allows the browser's clipboard prompt.
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
            // Offline: a run must not depend on other sites or on the network, so requests leaving the harness fail at once.
            const origin = new URL(url).origin;
            const offline = new Set<string>();
            // requestUrl goes through the harness's `/proxy?url=`, so those requests leave too.
            const leaves = (target: URL) => (/^(https?|wss?):$/.test(target.protocol) && target.origin !== origin) || (target.origin === origin && target.pathname === '/proxy');
            await context.route(leaves, route => {
                const target = new URL(route.request().url());
                const proxied = target.pathname === '/proxy' ? (target.searchParams.get('url') ?? '') : null;
                offline.add(proxied === null ? target.host : (URL.parse(proxied)?.host ?? proxied.slice(0, 80)));
                return route.abort('internetdisconnected');
            });
            const page = await context.newPage();
            const errors = watchErrors(page);
            await page.goto(url);
            await page.waitForFunction(() => 'harness' in window);
            const start = page.evaluate(async f => {
                await (window as unknown as { harness: { start(files: Record<string, string>): Promise<unknown> } }).harness.start(f);
            }, files);
            // A plugin whose onload never settles keeps the vault from opening; the session goes on, with that as an error.
            const opened = await Promise.race([start.then(() => true), sleep(OPEN_MS).then(() => false)]);
            if (!opened) errors.push(`vault did not open in ${OPEN_MS / 1000} s`);
            await sleep(SETTLE_MS);
            // A page stuck in a loop can keep its context from closing; it is left behind rather than waited for.
            return {
                page,
                errors,
                offline,
                close: async () => {
                    await Promise.race([context.close(), sleep(10_000)]);
                },
            };
        },
        async dispose() {
            await browser.close();
        },
    };
}

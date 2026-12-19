// Where a check runs: the engine in a browser page. It takes a vault as files and returns a page whose `app` is ready,
// with the errors the page threw.

import { chromium, type Page } from '@playwright/test';

export type VaultFiles = Record<string, string>;

export interface Session {
    page: Page;
    /** Uncaught errors and console errors since the vault opened, in order. */
    errors: string[];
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
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
    page.on('console', m => {
        if (m.type() === 'error') errors.push(`console: ${m.text().slice(0, 300)}`);
    });
    return errors;
}

/** The engine in `apps/vault`'s harness page at `url` (`?harness`), one browser page per vault. */
export async function engineWorld(url: string): Promise<World> {
    const executablePath = process.env['COMPAT_CHROMIUM'];
    const browser = await chromium.launch(executablePath ? { executablePath } : {});
    return {
        async open(files) {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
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

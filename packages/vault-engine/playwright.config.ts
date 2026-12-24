import { defineConfig, devices } from '@playwright/test';

/** Reading-view rendering checked in a real browser: `apps/vault`'s harness page, served by its Vite dev server.
 *  happy-dom cannot stand in here, as the sanitizer behaves differently there. COMPAT_CHROMIUM names a Chromium binary
 *  to use instead of Playwright's own; VAULT_URL a running dev server to use instead of starting one (Vite runs one dev
 *  server per project at a time). */
const PORT = 5196;
const BASE = process.env['VAULT_URL'];
const executablePath = process.env['COMPAT_CHROMIUM'];

export default defineConfig({
    testDir: './browser',
    forbidOnly: Boolean(process.env['CI']),
    reporter: 'list',
    use: { baseURL: BASE ?? `http://localhost:${PORT}`, trace: 'off' },
    projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], ...(executablePath ? { launchOptions: { executablePath } } : {}) } }],
    webServer: BASE
        ? []
        : { command: `pnpm --dir ../../apps/vault exec vite --port ${PORT} --strictPort`, url: `http://localhost:${PORT}/`, reuseExistingServer: !process.env['CI'] },
});

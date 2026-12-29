import { defineConfig } from 'vitest/config';

// Unit tests only; browser/ holds the Playwright specs (`pnpm test:browser`).
export default defineConfig({ test: { include: ['tests/**/*.test.ts'] } });

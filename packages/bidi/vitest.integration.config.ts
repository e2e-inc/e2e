import { defineConfig } from 'vitest/config';

/**
 * Integration tests drive real browsers, which the engine downloads on the
 * first run. Run by hand: `pnpm --filter @e2e-dev/bidi test:integration`.
 */
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 300_000,
    pool: 'forks',
  },
});

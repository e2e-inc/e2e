import { defineConfig } from 'vitest/config';

/**
 * Unit tests run offline and fully in parallel. Real browsers run through the
 * testbed (`pnpm --filter @e2e-dev/testbed test:bidi`) and the integration
 * tests (`vitest.integration.config.ts`).
 */
export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: 'forks',
  },
});

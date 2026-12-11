import { defineConfig } from 'vitest/config';

/**
 * Unit tests run offline and fully in parallel. Integration tests launch the
 * engine's pinned Chromium and Firefox builds (downloading each once into the
 * engine's cache), so their concurrency is bounded, as the web engine's is. The
 * testbed runs the rest on real browsers: `pnpm --filter @e2e-dev/testbed test:bidi`.
 */
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: 'forks',
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          pool: 'forks',
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          testTimeout: 60_000,
          hookTimeout: 300_000,
          pool: 'forks',
          maxWorkers: 3,
          minWorkers: 1,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});

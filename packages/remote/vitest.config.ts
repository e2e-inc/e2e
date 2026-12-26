import { defineConfig } from 'vitest/config';

/** Unit tests: host and runner talk over loopback, with scripted engines. */
export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    testTimeout: 30_000,
    pool: 'forks',
  },
});

import type { E2EConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

const host = defineEngine({ name: 'host', version: '1.0.0', platform: 'none' });

export default {
  tests: 'native.e2e.ts',
  targets: [
    { name: 'android', engine: host },
    { name: 'xcode', engine: host },
  ],
  workers: 1,
  retries: 0,
  timeout: 30 * 60_000,
} satisfies E2EConfig;

import { web } from '@e2e-dev/web';
import { server, type E2EConfig } from 'e2e';

export default {
  projectId: 'dev.e2e.testbed-fuzz',
  tests: 'tests-fuzz/**/*.e2e.ts',
  services: {
    shop: server({
      executable: 'node',
      args: ['app/server.mjs'],
      env: ({ port }) => ({ PORT: String(port), FUZZ_FIXED: process.env.FUZZ_FIXED ?? '0' }),
    }),
  },
  targets: [{ name: 'web', engine: web({ app: { service: 'shop' } }) }],
  workers: 1,
  assertionTimeout: 500,
  trace: 'off',
} satisfies E2EConfig;

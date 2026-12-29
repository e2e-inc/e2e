import type { E2EConfig } from 'e2e';
import { remote } from '@e2e-dev/remote';
import { web, type WebOptions } from '@e2e-dev/web';

const endpoint = process.env.E2E_REMOTE_ENDPOINT;
const token = process.env.E2E_REMOTE_TOKEN;
if (endpoint === undefined || token === undefined) {
  throw new Error('E2E_REMOTE_ENDPOINT and E2E_REMOTE_TOKEN are required; run this config through `pnpm test:remote`');
}

const skewed = (options: WebOptions) => {
  const engine = web(options);
  return Object.create(engine, { version: { value: `${engine.version}-skew`, enumerable: true } }) as typeof engine;
};

export default {
  projectId: 'dev.e2e.testbed-remote',
  tests: ['tests/**/*.e2e.ts', 'tests-remote/**/*.e2e.ts'],
  targets: [
    {
      name: 'web',
      engine: remote({
        endpoint,
        token,
        engine: process.env.E2E_REMOTE_SKEW === '1' ? skewed : web,
        options: { app: { url: 'http://127.0.0.1:4271' } },
      }),
    },
  ],
  credentials: {
    admin: {
      username: 'admin',
      password: 'admin-pass',
    },
  },
} satisfies E2EConfig;

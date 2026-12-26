import type { E2EConfig } from 'e2e';
import { electron } from '@e2e-dev/electron';
import { remote } from '@e2e-dev/remote';
import base from './e2e.config.ts';

const endpoint = process.env.E2E_REMOTE_ENDPOINT;
const token = process.env.E2E_REMOTE_TOKEN;
if (endpoint === undefined || token === undefined) {
  throw new Error('E2E_REMOTE_ENDPOINT and E2E_REMOTE_TOKEN are required; run this config through `pnpm --filter @e2e-dev/testbed test:remote`');
}
const upload = process.env.E2E_REMOTE_UPLOAD;

export default {
  ...base,
  projectId: 'dev.e2e.electron-testbed-remote',
  ...(upload !== undefined && { tests: 'tests-remote/**/*.e2e.ts' }),
  targets: [
    {
      name: 'electron',
      engine: remote({
        endpoint,
        token,
        engine: electron,
        options: {
          env: { E2E_ELECTRON_HIDDEN: '1' },
          app: { appPath: upload ?? '.', launchArguments: ['--greeting=Hello from e2e'] },
        },
        uploadApp: upload !== undefined,
      }),
    },
  ],
} satisfies E2EConfig;

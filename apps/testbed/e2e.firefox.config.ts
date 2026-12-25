import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import base, { TESTBED_APP } from './e2e.config.ts';

export default {
  ...base,
  targets: [{ name: 'web', engine: web({ browser: 'firefox', app: TESTBED_APP }) }],
} satisfies E2EConfig;

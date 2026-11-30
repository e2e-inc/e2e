import type { E2EConfig } from 'e2e';
import base from './e2e.config.ts';

export default {
  ...base,
  projectId: 'dev.e2e.testbed-stress',
  tests: ['tests-stress/**/*.e2e.ts'],
  services: {},
  targets: base.targets.map((target) => ({ ...target, app: { ...target.app, command: { ...target.app.command, env: { PORT: '4271' } } } })),
} satisfies E2EConfig;

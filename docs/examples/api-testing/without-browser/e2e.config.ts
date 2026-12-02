import type { E2EConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

const api = defineEngine({ name: 'empty', version: '1.0.0', spiVersion: 1, platform: 'api' });

export default {
  targets: [{ engine: api }],
} satisfies E2EConfig;

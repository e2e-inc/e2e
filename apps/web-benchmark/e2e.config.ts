import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { github } from '@e2e-dev/github';
import { htmlReport } from '@e2e-dev/html-reporter';

const devServerPort = process.env.E2E_WEB_BENCHMARK_PORT;

const start = {
  executable: 'pnpm',
  args: ({ port }: { port: number }) => ['exec', 'next', 'start', 'app', '--port', String(port)],
};

const app =
  devServerPort === undefined
    ? server(start)
    : server({ ...start, port: Number(devServerPort), reuseExisting: true });

export default {
  projectId: 'dev.e2e.web-benchmark',
  tests: 'tests/**/*.e2e.ts',
  services: { app },
  targets: [
    {
      name: 'web',
      engine: web({ app: { service: 'app' } }),
      needs: { app },
    },
  ],
  reporters: ['list', github({ key: 'web', artifact: htmlReport() })],
  credentials: {
    benchmark: {
      username: 'tester@tester.army',
      password: 'benchmark123',
    },
  },
} satisfies E2EConfig;

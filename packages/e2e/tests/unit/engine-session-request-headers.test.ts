import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { defineEngine, type EngineLaunchOptions, type EngineSessionHandle } from '@e2e-dev/core/lib/engine/index';
import type { AppRequest } from '@e2e-dev/core/lib/engine/surface';
import { createHandleSession } from '@e2e-dev/core/lib/engine/session';

const signal = new AbortController().signal;

/** The requests a session with `requestHeaders` reports for an engine that sends one request with `headers`, and the options the engine launched with. */
async function reportedRequests(headers: Record<string, string>, requestHeaders: readonly string[]) {
  const launches: EngineLaunchOptions[] = [];
  const engine = defineEngine({
    name: 'requests',
    version: '1.0.0',
    platform: 'fake',
    requests: true,
    async start() {
      return {
        async launch(options: EngineLaunchOptions): Promise<EngineSessionHandle> {
          launches.push(options);
          options.onEvent?.({ type: 'request', url: 'http://localhost:3000/blog', headers });

          return { dispose: async () => undefined };
        },
        async dispose() {},
      };
    },
  });

  if (engine.start === undefined) {
    throw new Error('the engine starts no worker');
  }

  const worker = await engine.start({ app: { declared: {} }, projectRoot: process.cwd(), headed: false, signal, onEvent: () => undefined });
  const requests: AppRequest[] = [];
  const { session, open } = createHandleSession({ engine, targetName: 'web', artifactsDir: tmpdir(), onRequest: (request) => requests.push(request), requestHeaders });
  await open(worker, { signal });
  await session.close({ signal, timeoutMs: 1_000, origin: 'test' });

  return { requests, launches };
}

describe('request headers a session reports', () => {
  it('reports only the headers the run asked for, so a credential in another never reaches the run', async () => {
    const { requests, launches } = await reportedRequests({ 'rsc': '1', 'next-router-prefetch': '1', 'cookie': 'session=secret' }, ['rsc', 'next-router-prefetch']);

    expect(launches.map((options) => options.requestHeaders)).toEqual([['rsc', 'next-router-prefetch']]);
    expect(requests.map((request) => ('untracked' in request ? undefined : request.headers))).toEqual([{ 'rsc': '1', 'next-router-prefetch': '1' }]);
  });

  it('reports no headers when the run asked for none, whatever the engine sends', async () => {
    const { requests, launches } = await reportedRequests({ cookie: 'session=secret' }, []);

    expect(launches.map((options) => options.requestHeaders)).toEqual([undefined]);
    expect(requests.map((request) => ('untracked' in request ? undefined : request.headers))).toEqual([{}]);
  });
});

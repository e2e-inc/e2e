import * as childProcess from 'node:child_process';
import { createServer } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { chromiumMapper } from '../../src/launch/launch.ts';
import { MAPPER_HEADERS_ENV, MAPPER_URL_ENV } from '../../src/launch/mapper-process.ts';

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

/** A loopback port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

describe('the chromium-bidi mapper process', () => {
  it('gets a hosted CDP URL through its environment, never its command line, and fails without echoing the key', async () => {
    const url = `ws://127.0.0.1:${await closedPort()}/devtools/browser/abc?accessKey=secret-key`;
    const failure = await chromiumMapper(url, 20_000, new AbortController().signal).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    const [, args, options] = vi.mocked(childProcess.spawn).mock.calls.at(-1) as unknown as [string, readonly string[], { env: NodeJS.ProcessEnv }];
    expect(args.join(' ')).not.toContain('secret-key');
    expect(args.join(' ')).not.toContain('127.0.0.1');
    expect(options.env[MAPPER_URL_ENV]).toBe(url);
    expect(failure).toMatchObject({ code: 'BROWSER_LAUNCH_FAILED' });
    expect((failure as Error).message).toContain('127.0.0.1');
    expect((failure as Error).message).not.toContain('secret-key');
  });

  it('clears any inherited E2E_BIDI_CDP_HEADERS from the parent environment when headers are omitted', async () => {
    const previous = process.env[MAPPER_HEADERS_ENV];
    process.env[MAPPER_HEADERS_ENV] = '{"x-leaked":"true"}';
    try {
      const url = `ws://127.0.0.1:${await closedPort()}/devtools/browser/abc`;
      await chromiumMapper(url, 20_000, new AbortController().signal).catch(() => undefined);
      const [, , options] = vi.mocked(childProcess.spawn).mock.calls.at(-1) as unknown as [string, readonly string[], { env: NodeJS.ProcessEnv }];
      expect(options.env[MAPPER_HEADERS_ENV]).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env[MAPPER_HEADERS_ENV];
      else process.env[MAPPER_HEADERS_ENV] = previous;
    }
  });
});

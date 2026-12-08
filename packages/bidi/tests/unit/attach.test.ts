/**
 * Attaching over an `http:` DevTools endpoint: the engine reads
 * `/json/version` and opens the WebSocket it names, on the endpoint's own
 * origin, so the handshake headers never reach a host the response names.
 */

import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachBrowser } from '../../src/launch/attach.ts';
import { chromiumMapper } from '../../src/launch/launch.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()),
  chromiumMapper: vi.fn(() => Promise.reject(new Error('stopped after the endpoint was resolved'))),
}));

let server: Server | undefined;

afterEach(async () => {
  vi.mocked(chromiumMapper).mockClear();
  await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())));
  server = undefined;
});

/** Serves `/json/version` naming `debuggerUrl`, and records each request's headers. */
async function versionServer(debuggerUrl: string): Promise<{ readonly origin: string; readonly requests: IncomingHttpHeaders[] }> {
  const requests: IncomingHttpHeaders[] = [];
  server = createServer((request, response) => {
    requests.push(request.headers);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ Browser: 'Chrome/158.0.0.0', webSocketDebuggerUrl: debuggerUrl }));
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

describe('attaching over an http: CDP endpoint', () => {
  it('opens the named path on the endpoint host, so the headers go to no other origin', async () => {
    const { origin, requests } = await versionServer('ws://localhost:9222/devtools/browser/abc?session=1');
    const attach = attachBrowser({ target: { endpoint: `${origin}/`, headers: { 'x-api-key': 'key' } }, source: 'test', timeoutMs: 5_000, signal: new AbortController().signal });
    await expect(attach).rejects.toThrow('stopped after the endpoint was resolved');
    expect(requests[0]?.['x-api-key']).toBe('key');
    expect(vi.mocked(chromiumMapper).mock.calls[0]?.[0]).toBe(`ws${origin.slice('http'.length)}/devtools/browser/abc?session=1`);
    expect(vi.mocked(chromiumMapper).mock.calls[0]?.[3]).toEqual({ 'x-api-key': 'key' });
  });
});

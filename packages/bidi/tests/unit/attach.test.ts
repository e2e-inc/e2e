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

  it('refuses a redirect from /json/version, so the headers reach no other host', async () => {
    const elsewhere: IncomingHttpHeaders[] = [];
    const other = createServer((request, response) => {
      elsewhere.push(request.headers);
      response.end('{}');
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    try {
      server = createServer((_request, response) => {
        response.statusCode = 302;
        response.setHeader('location', `http://localhost:${(other.address() as AddressInfo).port}/json/version`);
        response.end();
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const attach = attachBrowser({ target: { endpoint: `${origin}/?token=secret`, headers: { 'x-api-key': 'key' } }, source: 'test', timeoutMs: 5_000, signal: new AbortController().signal });
      await expect(attach).rejects.toThrow(`could not read ${origin}/json/version?…: HTTP 302 redirect`);
      await expect(attach).rejects.not.toThrow('secret');
      expect(elsewhere).toEqual([]);
      expect(chromiumMapper).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  it('preserves query credentials from the configured http endpoint when merging the debugger URL query', async () => {
    const { origin } = await versionServer('ws://localhost:9222/devtools/browser/abc?session=1');
    const attach = attachBrowser({ target: { endpoint: `${origin}/?token=secret` }, source: 'test', timeoutMs: 5_000, signal: new AbortController().signal });
    await expect(attach).rejects.toThrow('stopped after the endpoint was resolved');
    expect(vi.mocked(chromiumMapper).mock.calls[0]?.[0]).toBe(`ws${origin.slice('http'.length)}/devtools/browser/abc?token=secret&session=1`);
  });

  it('aborts /json/version discovery when the attach budget expires on an unfinished body', async () => {
    let closedByClient = false;
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"Browser":"Chrome/158.0.0.0"');
      response.on('close', () => {
        closedByClient = true;
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const attach = attachBrowser({ target: { endpoint: origin }, source: 'test', timeoutMs: 60, signal: new AbortController().signal });
    await expect(attach).rejects.toThrow(/did not answer within 60ms/);
    await expect.poll(() => closedByClient).toBe(true);
  });

  it('cancels and joins pending reconnect work before browser.close() resolves', async () => {
    const closeHandlers: ((reason?: string) => void)[] = [];
    let deliver: (message: string) => void = () => undefined;
    vi.mocked(chromiumMapper).mockResolvedValueOnce({
      child: { exitCode: 0, signalCode: null, once: () => undefined } as unknown as Awaited<ReturnType<typeof chromiumMapper>>['child'],
      transport: {
        send: (text) => {
          const parsed = JSON.parse(text) as { id: number; method: string };
          const result = parsed.method === 'session.new' ? { capabilities: { browserVersion: '158.0.0.0' } } : {};
          void Promise.resolve().then(() => deliver(JSON.stringify({ type: 'success', id: parsed.id, result })));
        },
        onMessage: (handler) => {
          deliver = handler;
        },
        onClose: (handler) => {
          closeHandlers.push(handler);
        },
        close: () => undefined,
      },
    });
    let reconnectSignal: AbortSignal | undefined;
    let releaseReconnect!: () => void;
    const browser = await attachBrowser({
      target: { endpoint: 'ws://127.0.0.1:9222/devtools/browser/1' },
      reconnect: (signal) => {
        reconnectSignal = signal;
        return new Promise((resolve) => {
          releaseReconnect = () => resolve({ endpoint: 'ws://127.0.0.1:9222/devtools/browser/2' });
        });
      },
      source: 'test',
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    for (const handler of closeHandlers) handler('mapper exited');
    const pending = browser.connection.send('browsingContext.getTree', {});
    await expect.poll(() => reconnectSignal).toBeDefined();
    const closing = browser.close();
    expect(reconnectSignal?.aborted).toBe(true);
    releaseReconnect();
    await closing;
    await expect(pending).rejects.toThrow();
    expect(vi.mocked(chromiumMapper)).toHaveBeenCalledTimes(1);
  });

  it('rejects plaintext http: and ws: endpoints carrying credentials to non-loopback hosts', async () => {
    await expect(
      attachBrowser({
        target: { endpoint: 'http://remote.example:9222', headers: { 'x-api-key': 'secret' } },
        source: 'test',
        timeoutMs: 5_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/refusing to send CDP credentials over plaintext http:/);
    await expect(
      attachBrowser({
        target: { endpoint: 'ws://remote.example:9222/devtools/browser/abc', headers: { authorization: 'Bearer token' } },
        source: 'test',
        timeoutMs: 5_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/refusing to send CDP credentials over plaintext ws:/);
    await expect(
      attachBrowser({
        target: { endpoint: 'http://user:pass@remote.example:9222' },
        source: 'test',
        timeoutMs: 5_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/must not contain a username or password/);
    const httpsFailure = await attachBrowser({
      target: { endpoint: 'https://user:super-secret@remote.example:9222' },
      source: 'test',
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(httpsFailure).toBeInstanceOf(Error);
    expect((httpsFailure as Error).message).toContain('must not contain a username or password');
    expect((httpsFailure as Error).message).not.toContain('super-secret');
    expect((httpsFailure as Error).message).not.toContain('remote.example');
    expect(chromiumMapper).not.toHaveBeenCalled();
  });

  it('rejects attachment when the BiDi connection closes during Browser.getVersion', async () => {
    const closeHandlers: ((reason?: string) => void)[] = [];
    let deliver: (message: string) => void = () => undefined;
    vi.mocked(chromiumMapper).mockResolvedValueOnce({
      child: { exitCode: 0, signalCode: null, once: () => undefined } as unknown as Awaited<ReturnType<typeof chromiumMapper>>['child'],
      transport: {
        send: (text) => {
          const parsed = JSON.parse(text) as { id: number; method: string };
          if (parsed.method === 'session.new') {
            void Promise.resolve().then(() => deliver(JSON.stringify({ type: 'success', id: parsed.id, result: { capabilities: { browserVersion: '158.0.0.0' } } })));
            return;
          }
          // Mapper exits before answering Browser.getVersion.
          void Promise.resolve().then(() => {
            for (const handler of closeHandlers) handler('mapper exited early');
          });
        },
        onMessage: (handler) => {
          deliver = handler;
        },
        onClose: (handler) => {
          closeHandlers.push(handler);
        },
        close: () => undefined,
      },
    });
    await expect(
      attachBrowser({
        target: { endpoint: 'ws://127.0.0.1:9222/devtools/browser/1' },
        source: 'test',
        timeoutMs: 5_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/mapper exited early/);
  });

  it('derives distinct instanceIds for query-distinguished endpoints and honors an explicit lease instanceId', async () => {
    const fakeMapper = () => {
      let deliver: (message: string) => void = () => undefined;
      return {
        child: { exitCode: 0, signalCode: null, once: () => undefined } as unknown as Awaited<ReturnType<typeof chromiumMapper>>['child'],
        transport: {
          send: (text: string) => {
            const parsed = JSON.parse(text) as { id: number; method: string };
            const result =
              parsed.method === 'session.new'
                ? { capabilities: { browserVersion: '158.0.0.0' } }
                : { result: { product: 'Chrome/158.0.0.0' } };
            void Promise.resolve().then(() => deliver(JSON.stringify({ type: 'success', id: parsed.id, result })));
          },
          onMessage: (handler: (message: string) => void) => {
            deliver = handler;
          },
          onClose: () => undefined,
          close: () => undefined,
        },
      };
    };
    vi.mocked(chromiumMapper).mockResolvedValueOnce(fakeMapper()).mockResolvedValueOnce(fakeMapper()).mockResolvedValueOnce(fakeMapper());
    const a = await attachBrowser({
      target: { endpoint: 'wss://hosted.example/cdp?session=alpha&token=secret-a' },
      source: 'test',
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    const b = await attachBrowser({
      target: { endpoint: 'wss://hosted.example/cdp?session=beta&token=secret-b' },
      source: 'test',
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    const leased = await attachBrowser({
      target: { endpoint: 'wss://hosted.example/cdp?session=alpha' },
      source: 'test',
      instanceId: 'lease:lease-1',
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(a.instanceId).toBeDefined();
    expect(b.instanceId).toBeDefined();
    expect(a.instanceId).not.toBe(b.instanceId);
    expect(a.instanceId).not.toContain('secret-a');
    expect(leased.instanceId).toBe('lease:lease-1');
    await Promise.all([a.close(), b.close(), leased.close()]);
  });
});

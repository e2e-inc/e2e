/**
 * Browsers the engine attaches to instead of launching: the config checks
 * of `bidi({ browser: provider })` and `bidi({ connect })`, and the
 * worker/surface lifecycle over a provider's leases and the `connect`
 * resolvers, with the attach itself replaced by a fake browser. A real
 * Chromium attach is in `remote-live.test.ts`.
 */

import type { BrowserLease, BrowserProvider, BrowserWorkerData, EngineCall, EngineDoctorOptions, EnginePrepareOptions, EngineStartOptions } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bidi } from '../../src/engine.ts';
import { attachBrowser } from '../../src/launch/attach.ts';
import type { LaunchedBrowser } from '../../src/launch/launch.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { ReconnectingTransport, type BidiLink } from '../../src/protocol/reconnect.ts';

vi.mock('../../src/launch/attach.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/launch/attach.ts')>()),
  attachBrowser: vi.fn(),
}));

/** A browser that answers every command; `running` can be turned off to stand for a dropped connection. */
function fakeBrowser() {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  let receive: (message: string) => void = () => undefined;
  let next = 0;
  const transport: BidiTransport = {
    send: (text) => {
      const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> };
      sent.push({ method, params });
      const result =
        method === 'browser.createUserContext'
          ? { userContext: `uc${(next += 1)}` }
          : method === 'browsingContext.create'
            ? { context: `tab${(next += 1)}` }
            : method === 'script.addPreloadScript'
              ? { script: 'preload' }
              : method === 'browsingContext.getTree'
                ? { contexts: [{ context: 'first', userContext: 'default', url: 'https://example.test/', children: null, parent: null, originalOpener: null, clientWindow: 'w' }] }
                : {};
      void Promise.resolve().then(() => receive(JSON.stringify({ type: 'success', id, result })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  const state = { running: true, closed: 0 };
  const browser: LaunchedBrowser = {
    name: 'chromium',
    version: '158.0.0.0',
    connection: new BidiConnection(transport),
    lostReason: undefined,
    get running() {
      return state.running;
    },
    close: () => {
      state.closed += 1;
      return Promise.resolve();
    },
  };
  return { browser, sent, state, calls: (method: string) => sent.filter((each) => each.method === method) };
}

/** A provider over numbered fake leases that records what it was asked. */
function provider(scope: 'worker' | 'attempt' = 'worker', extra: Partial<BrowserProvider> = {}) {
  const acquired: string[] = [];
  const released: string[] = [];
  let next = 0;
  const impl: BrowserProvider = {
    name: 'fake-cloud',
    scope,
    acquire: async (request) => {
      next += 1;
      const lease: BrowserLease = { id: `lease-${next}`, cdpEndpoint: `ws://127.0.0.1:9/${next}`, reconnectEndpoint: `ws://127.0.0.1:9/${next}/again` };
      acquired.push(`${lease.id}${request.attemptId === undefined ? '' : ' (attempt)'}`);
      return lease;
    },
    release: async (lease) => {
      released.push(lease.id);
    },
    ...extra,
  };
  return { impl, acquired, released };
}

const signal = new AbortController().signal;
const prepareOptions = (maxWorkers = 1): EnginePrepareOptions => ({
  runId: 'run',
  targetName: 'web',
  app: { declared: {} },
  projectRoot: process.cwd(),
  headed: false,
  maxWorkers,
  signal,
  onEvent: () => undefined,
});
const startOptions = (worker?: BrowserWorkerData): EngineStartOptions<BrowserWorkerData> => ({
  app: { declared: {} },
  projectRoot: process.cwd(),
  headed: false,
  signal,
  onEvent: () => undefined,
  ...(worker === undefined ? {} : { worker }),
});
const doctorOptions: EngineDoctorOptions = {
  app: { declared: {} },
  projectRoot: process.cwd(),
  headed: false,
  signal,
  onEvent: () => undefined,
};
const cleanup = { signal, timeoutMs: 5_000 };
const call = (timeoutMs = 5_000): EngineCall => ({ signal, timeoutMs, origin: 'test' });

afterEach(() => {
  vi.mocked(attachBrowser).mockReset();
});

describe('bidi({ browser: provider }) and bidi({ connect }) config', () => {
  const cloud = provider().impl;

  it('takes a provider in browser, and a connect resolver', () => {
    expect(resolveOptions({ browser: cloud }).remote).toEqual({ provider: cloud });
    expect(resolveOptions({ browser: cloud }).browser).toBe('chromium');
    const connect = { cdpEndpoint: () => 'ws://127.0.0.1:9222' };
    expect(resolveOptions({ connect }).remote).toEqual({ connect });
    expect(resolveOptions({}).remote).toBeUndefined();
  });

  it('refuses WebKit, naming web() as the engine for it', () => {
    expect(() => bidi({ browser: 'webkit' as never })).toThrow(/WebKit has no WebDriver BiDi endpoint.*web\(\{ browser: 'webkit' \}\) from @e2e-dev\/web/);
  });

  it('refuses two browser sources, Firefox over CDP, invalid browser with connect, and launch settings beside a remote browser', () => {
    expect(() => bidi({ browser: cloud, connect: { cdpEndpoint: () => 'ws://x' } })).toThrow(/two browser sources/);
    expect(() => bidi({ browser: 'firefox', connect: { cdpEndpoint: () => 'ws://x' } })).toThrow(/only Chromium speaks/);
    expect(() => bidi({ browser: 'chrome' as never, connect: { cdpEndpoint: () => 'ws://x' } })).toThrow(/is 'chromium' or 'firefox'.*not "chrome"/);
    expect(() => bidi({ browser: null as never, connect: { cdpEndpoint: () => 'ws://x' } })).toThrow(/is 'chromium' or 'firefox'.*not null/);
    expect(resolveOptions({ browser: 'chromium', connect: { cdpEndpoint: () => 'ws://x' } }).browser).toBe('chromium');
    expect(() => bidi({ browser: cloud, executablePath: '/bin/chrome' })).toThrow(/executablePath \}\) is a launch setting/);
    expect(() => bidi({ connect: { cdpEndpoint: () => 'ws://x' }, args: ['--mute-audio'] })).toThrow(/args \}\) is a launch setting/);
  });

  it('checks the provider and connect shapes, naming bidi', () => {
    expect(() => bidi({ browser: { name: '' } as never })).toThrow(/^bidi: a `browser` provider needs a non-empty `name`/);
    expect(() => bidi({ browser: { name: 'x', acquire: async () => ({}) } as never })).toThrow(/bidi: browser provider "x" must implement release\(\)/);
    expect(() => bidi({ browser: { ...cloud, scope: 'run' } as never })).toThrow(/use "worker" or "attempt"/);
    expect(() => bidi({ connect: 'ws://x' as never })).toThrow(/must be a plain object/);
    expect(() => bidi({ connect: {} as never })).toThrow(/requires cdpEndpoint/);
    expect(() => bidi({ connect: { cdpEndpoint: 'ws://secret-token' } as never })).toThrow(/got a string/);
    expect(() => bidi({ connect: { cdpEndpoint: 'ws://secret-token' } as never })).not.toThrow(/secret-token/);
    expect(() => bidi({ connect: { cdpEndpoint: () => 'ws://x', other: 1 } as never })).toThrow(/other/);
  });
});

describe('BidiWorker over remote browsers', () => {
  it('leases a browser per slot in prepare, attaches it in start, and releases it in prepare.dispose', async () => {
    const cloud = provider('worker');
    const fake = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValue(fake.browser);
    const engine = bidi({ browser: cloud.impl });
    const prepared = await engine.prepare!(prepareOptions(1));
    expect(prepared.workers).toHaveLength(1);
    expect(cloud.acquired).toEqual(['lease-1']);

    const worker = await engine.start(startOptions(prepared.workers![0]));
    expect(vi.mocked(attachBrowser)).toHaveBeenCalledWith(expect.objectContaining({ target: { endpoint: 'ws://127.0.0.1:9/1' }, reconnect: undefined, source: 'browser provider "fake-cloud"' }));
    const handle = await worker.open({ signal });
    expect(fake.calls('browser.createUserContext')).toHaveLength(1);
    expect(handle.storage).toBeDefined();
    await handle.dispose(cleanup);
    expect(fake.calls('browser.removeUserContext')).toHaveLength(1);
    await worker.dispose(cleanup);
    expect(fake.state.closed).toBe(1);
    expect(cloud.released).toEqual([]);

    await prepared.dispose!(cleanup);
    expect(cloud.released).toEqual(['lease-1']);
  });

  it('passes the provider handshake headers to the attach, resolved in the worker', async () => {
    const cloud = provider('worker', { cdpHeaders: () => ({ 'x-api-key': 'synthetic-key' }) });
    vi.mocked(attachBrowser).mockResolvedValue(fakeBrowser().browser);
    const engine = bidi({ browser: cloud.impl });
    const prepared = await engine.prepare!(prepareOptions(1));
    expect(JSON.stringify(prepared.workers)).not.toContain('synthetic-key');
    const worker = await engine.start(startOptions(prepared.workers![0]));
    expect(vi.mocked(attachBrowser)).toHaveBeenCalledWith(expect.objectContaining({ target: { endpoint: 'ws://127.0.0.1:9/1', headers: { 'x-api-key': 'synthetic-key' } } }));
    await worker.dispose(cleanup);
    await prepared.dispose!(cleanup);
  });

  it('replaces a worker browser that went away with a lease the worker takes itself, and releases that one at dispose', async () => {
    const cloud = provider('worker');
    const first = fakeBrowser();
    const second = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValueOnce(first.browser).mockResolvedValueOnce(second.browser);
    const engine = bidi({ browser: cloud.impl });
    const prepared = await engine.prepare!(prepareOptions(1));
    const worker = await engine.start(startOptions(prepared.workers![0]));
    const h1 = await worker.open({ signal });
    await h1.dispose(cleanup);
    first.state.running = false;
    const h2 = await worker.open({ signal });
    expect(cloud.acquired).toEqual(['lease-1', 'lease-2']);
    expect(vi.mocked(attachBrowser).mock.calls[1]?.[0]).toMatchObject({ target: { endpoint: 'ws://127.0.0.1:9/2' } });
    expect(second.calls('browser.createUserContext')).toHaveLength(1);
    await h2.dispose(cleanup);
    await worker.dispose(cleanup);
    expect(cloud.released).toEqual(['lease-2']);
    await prepared.dispose!(cleanup);
    expect(cloud.released).toEqual(['lease-2', 'lease-1']);
  });

  it('leases, attaches, and releases a browser per handle in attempt scope, reattaching through the lease', async () => {
    const cloud = provider('attempt');
    const browsers = [fakeBrowser(), fakeBrowser()];
    vi.mocked(attachBrowser).mockResolvedValueOnce(browsers[0]!.browser).mockResolvedValueOnce(browsers[1]!.browser);
    const engine = bidi({ browser: cloud.impl });
    const prepared = await engine.prepare!(prepareOptions(1));
    expect(prepared.workers).toHaveLength(1);
    expect(cloud.acquired).toEqual([]);
    const worker = await engine.start(startOptions(prepared.workers![0]));
    expect(vi.mocked(attachBrowser)).not.toHaveBeenCalled();
    for (const index of [0, 1]) {
      const handle = await worker.open({ signal });
      const attachCall = vi.mocked(attachBrowser).mock.calls[index]![0];
      expect(attachCall.target).toEqual({ endpoint: `ws://127.0.0.1:9/${index + 1}` });
      await expect(attachCall.reconnect!(signal)).resolves.toEqual({ endpoint: `ws://127.0.0.1:9/${index + 1}/again` });
      await handle.dispose(cleanup);
      expect(browsers[index]!.state.closed).toBe(1);
    }
    expect(cloud.acquired).toEqual(['lease-1 (attempt)', 'lease-2 (attempt)']);
    expect(cloud.released).toEqual(['lease-1', 'lease-2']);
    await worker.dispose(cleanup);
    await prepared.dispose!(cleanup);
  });

  it("runs a handle on its own browser in the default user context and first tab, and removes nothing of the browser's", async () => {
    const cloud = provider('attempt');
    const fake = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValueOnce(fake.browser);
    const engine = bidi({ browser: cloud.impl });
    const prepared = await engine.prepare!(prepareOptions(1));
    const worker = await engine.start(startOptions(prepared.workers![0]));
    const handle = await worker.open({ signal });
    expect(fake.calls('browser.createUserContext')).toEqual([]);
    expect(fake.calls('browsingContext.create')).toEqual([]);
    expect(fake.calls('script.addPreloadScript').every((c) => JSON.stringify(c.params['userContexts']) === '["default"]')).toBe(true);
    expect(fake.calls('browsingContext.navigate').map((c) => c.params)).toEqual([{ context: 'first', url: 'about:blank', wait: 'complete' }]);
    await expect(handle.reset!(call())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('app.clearState() is unavailable with browser provider "fake-cloud" with scope "attempt"'),
    });
    expect(handle.storage).toBeUndefined();
    await handle.dispose(cleanup);
    expect(fake.calls('browser.removeUserContext')).toEqual([]);
    expect(fake.calls('browsingContext.close')).toEqual([]);
    expect(fake.state.closed).toBe(1);
    await worker.dispose(cleanup);
    await prepared.dispose!(cleanup);
  });

  it('attaches connect.cdpEndpoint once per worker, and again for a handle that finds the browser gone', async () => {
    const resolved: string[] = [];
    const cdpEndpoint = vi.fn(async () => {
      resolved.push(`ws://127.0.0.1:9/${resolved.length + 1}`);
      return resolved.at(-1)!;
    });
    const first = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValueOnce(first.browser).mockResolvedValueOnce(fakeBrowser().browser);
    const engine = bidi({ connect: { cdpEndpoint } });
    await expect(engine.prepare!(prepareOptions(1))).resolves.toEqual({});
    await expect(engine.doctor!(doctorOptions)).resolves.toEqual([{ id: 'browser', status: 'skip', message: 'the browser is attached over CDP' }]);
    const worker = await engine.start(startOptions());
    const h1 = await worker.open({ signal });
    await h1.dispose(cleanup);
    expect(cdpEndpoint).toHaveBeenCalledTimes(1);
    first.state.running = false;
    const h2 = await worker.open({ signal });
    expect(cdpEndpoint).toHaveBeenCalledTimes(2);
    expect(vi.mocked(attachBrowser).mock.calls[1]?.[0]).toMatchObject({ target: { endpoint: 'ws://127.0.0.1:9/2' }, source: 'connect.cdpEndpoint' });
    await h2.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('refuses an empty endpoint from connect.cdpEndpoint without echoing it', async () => {
    const engine = bidi({ connect: { cdpEndpoint: () => ({ endpoint: ' ' }) } });
    await expect(engine.start(startOptions())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'connect.cdpEndpoint resolved to an empty CDP endpoint' });
    expect(vi.mocked(attachBrowser)).not.toHaveBeenCalled();
  });

  it('provisions a browser per handle with connect.reconnectEndpoint, reconnects through it, and refuses a second live handle', async () => {
    const cdpEndpoint = vi.fn(() => 'ws://127.0.0.1:9/fresh');
    const reconnectEndpoint = vi.fn(() => ({ endpoint: 'ws://127.0.0.1:9/same', headers: { authorization: 'synthetic' } }));
    const fake = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValue(fake.browser);
    const engine = bidi({ connect: { cdpEndpoint, reconnectEndpoint } });
    const worker = await engine.start(startOptions());
    expect(cdpEndpoint).not.toHaveBeenCalled();
    const handle = await worker.open({ signal });
    expect(handle.storage).toBeUndefined();
    const attachCall = vi.mocked(attachBrowser).mock.calls[0]![0];
    expect(attachCall.target).toEqual({ endpoint: 'ws://127.0.0.1:9/fresh' });
    await expect(attachCall.reconnect!(signal)).resolves.toEqual({ endpoint: 'ws://127.0.0.1:9/same', headers: { authorization: 'synthetic' } });
    await expect(worker.open({ signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await handle.dispose(cleanup);
    expect(fake.state.closed).toBe(1);
    await worker.dispose(cleanup);
  });

  it('rejects concurrent open() calls in connect.reconnectEndpoint mode by reserving the persistent slot before attach', async () => {
    let releaseAttach!: (browser: LaunchedBrowser) => void;
    const attachStarted = new Promise<void>((resolve) => {
      vi.mocked(attachBrowser).mockImplementationOnce(
        () =>
          new Promise<LaunchedBrowser>((r) => {
            releaseAttach = r;
            resolve();
          }),
      );
    });
    const fake = fakeBrowser();
    const engine = bidi({
      connect: {
        cdpEndpoint: () => 'ws://127.0.0.1:9/fresh',
        reconnectEndpoint: () => 'ws://127.0.0.1:9/same',
      },
    });
    const worker = await engine.start(startOptions());
    const first = worker.open({ signal });
    await attachStarted;
    await expect(worker.open({ signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    releaseAttach(fake.browser);
    const handle = await first;
    await handle.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('reports the owned browser identity through context.metadata on attempt-scoped and reconnectEndpoint handles', async () => {
    const fake = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValueOnce(fake.browser);
    const engine = bidi({
      connect: {
        cdpEndpoint: () => 'ws://127.0.0.1:9/fresh',
        reconnectEndpoint: () => 'ws://127.0.0.1:9/same',
      },
    });
    const worker = await engine.start(startOptions());
    const handle = await worker.open({ signal });
    const ext = handle.extend!(((_meta: unknown, fn: (c: EngineCall, ...a: unknown[]) => unknown) => (...a: unknown[]) => fn(call(), ...a)) as never, {} as never);
    expect(ext.metadata).toEqual({ browser: 'chromium', version: '158.0.0.0' });
    expect(ext.aliases?.browser).toBeDefined();
    await handle.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('cancels promptly when a connect.cdpEndpoint resolver ignores the abort signal', async () => {
    const controller = new AbortController();
    const engine = bidi({
      connect: {
        cdpEndpoint: () => new Promise<string>(() => undefined),
      },
    });
    const starting = engine.start({ ...startOptions(), signal: controller.signal });
    controller.abort();
    await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(vi.mocked(attachBrowser)).not.toHaveBeenCalled();
  });

  it('wires artifacts.startVideo and stopVideo when the provider records, and omits them otherwise', async () => {
    const recorded: string[] = [];
    const cloud = provider('attempt', {
      record: async (lease) => {
        recorded.push(lease.id);
        return { startedAt: '2026-12-08T00:00:00.000Z', stop: async () => ({ url: `https://recordings.example/${lease.id}`, mediaType: 'video/mp4' }) };
      },
    });
    vi.mocked(attachBrowser).mockResolvedValue(fakeBrowser().browser);
    const engine = bidi({ browser: cloud.impl });
    const prepared = await engine.prepare!(prepareOptions(1));
    const worker = await engine.start(startOptions(prepared.workers![0]));
    const handle = await worker.open({ signal });
    expect(handle.artifacts?.startVideo).toBeTypeOf('function');
    await handle.artifacts!.startVideo!(call());
    await expect(handle.artifacts!.stopVideo!(call())).resolves.toEqual([{ url: 'https://recordings.example/lease-1', mediaType: 'video/mp4', startedAt: '2026-12-08T00:00:00.000Z' }]);
    await expect(handle.artifacts!.stopVideo!(call())).resolves.toEqual([]);
    expect(recorded).toEqual(['lease-1']);
    await handle.dispose(cleanup);
    await worker.dispose(cleanup);
    await prepared.dispose!(cleanup);

    const plain = bidi({ browser: provider('worker').impl });
    const plainPrepared = await plain.prepare!(prepareOptions(1));
    const plainWorker = await plain.start(startOptions(plainPrepared.workers![0]));
    const plainHandle = await plainWorker.open({ signal });
    expect(plainHandle.artifacts?.startVideo).toBeUndefined();
    expect(plainHandle.artifacts?.stopVideo).toBeUndefined();
    await plainHandle.dispose(cleanup);
    await plainWorker.dispose(cleanup);
    await plainPrepared.dispose!(cleanup);
  });

  it('releases an attempt lease with a fresh non-aborted cleanup signal when acquire finishes after open cancels', async () => {
    let finishAcquire!: () => void;
    let releaseSignalAborted: boolean | undefined;
    const cloud = provider('attempt', {
      acquire: async () => {
        await new Promise<void>((resolve) => {
          finishAcquire = resolve;
        });
        return { id: 'late-lease', cdpEndpoint: 'ws://127.0.0.1:9/late' };
      },
      release: async (_lease, context) => {
        releaseSignalAborted = context.signal.aborted;
      },
    });
    const engine = bidi({ browser: cloud.impl });
    const prepared = await engine.prepare!(prepareOptions(1));
    const worker = await engine.start(startOptions(prepared.workers![0]));
    const controller = new AbortController();
    const opening = worker.open({ signal: controller.signal });
    await expect.poll(() => finishAcquire).toBeTypeOf('function');
    controller.abort();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    finishAcquire();
    await expect.poll(() => releaseSignalAborted).toBe(false);
    await worker.dispose(cleanup);
    await prepared.dispose!(cleanup);
  });

  it('still detaches the browser and releases the lease when video disposal fails, preserving the cleanup error', async () => {
    const cloud = provider('attempt', {
      record: async (lease) => ({
        startedAt: '2026-12-08T00:00:00.000Z',
        stop: async () => ({ url: `https://recordings.example/${lease.id}`, mediaType: 'video/mp4' }),
      }),
    });
    const fake = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValueOnce(fake.browser);
    const engine = bidi({ browser: cloud.impl });
    const prepared = await engine.prepare!(prepareOptions(1));
    const worker = await engine.start(startOptions(prepared.workers![0]));
    const handle = await worker.open({ signal });
    await handle.artifacts!.startVideo!(call());
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = '/nonexistent-e2e-bidi-tmpdir-for-dispose-test';
    try {
      await expect(handle.dispose(cleanup)).rejects.toThrow(/ENOENT/);
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
    }
    expect(fake.state.closed).toBe(1);
    expect(cloud.released).toEqual(['lease-1']);
    await worker.dispose(cleanup);
    await prepared.dispose!(cleanup);
  });

  it('retains pending user-context removals when reattaching to the same browser instance, and skips them on a replacement instance', async () => {
    const first = fakeBrowser();
    const sameChrome = fakeBrowser();
    const replacement = fakeBrowser();
    const withId = (b: LaunchedBrowser, instanceId: string): LaunchedBrowser => Object.assign(b, { instanceId });
    vi.mocked(attachBrowser)
      .mockResolvedValueOnce(withId(first.browser, 'ws://127.0.0.1:9222/devtools/browser/same-uuid'))
      .mockResolvedValueOnce(withId(sameChrome.browser, 'ws://127.0.0.1:9222/devtools/browser/same-uuid'))
      .mockResolvedValueOnce(withId(replacement.browser, 'ws://127.0.0.1:9222/devtools/browser/new-uuid'));
    const engine = bidi({ connect: { cdpEndpoint: () => 'http://127.0.0.1:9222' } });
    const worker = await engine.start(startOptions());
    const h1 = await worker.open({ signal });
    // Mapper drops before h1 disposes, so uc1 stays unremoved on same-uuid.
    first.state.running = false;
    await h1.dispose(cleanup);
    const h2 = await worker.open({ signal });
    expect(sameChrome.calls('browser.removeUserContext').map((c) => c.params)).toEqual([{ userContext: 'uc1' }]);
    // Now drop sameChrome before h2 disposes, then reattach to a different browser instance.
    sameChrome.state.running = false;
    await h2.dispose(cleanup);
    const h3 = await worker.open({ signal });
    expect(replacement.calls('browser.removeUserContext')).toEqual([]);
    await h3.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('applies the startup signal to session.subscribe so hung subscriptions abort and close the browser', async () => {
    const hanging = fakeBrowser();
    const transport: BidiTransport = {
      send: () => undefined,
      onMessage: () => undefined,
      onClose: () => undefined,
      close: () => undefined,
    };
    let closed = 0;
    vi.mocked(attachBrowser).mockResolvedValueOnce({
      ...hanging.browser,
      connection: new BidiConnection(transport),
      close: async () => {
        closed += 1;
      },
    });
    const controller = new AbortController();
    const engine = bidi({ connect: { cdpEndpoint: () => 'ws://127.0.0.1:9/1' } });
    const starting = engine.start({ ...startOptions(), signal: controller.signal });
    await expect.poll(() => vi.mocked(attachBrowser).mock.calls.length).toBe(1);
    controller.abort();
    await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(closed).toBe(1);
  });

  it('cancels a pending owned-browser open when worker.dispose() runs without aborting options.signal', async () => {
    let resolverSignal: AbortSignal | undefined;
    const engine = bidi({
      connect: {
        cdpEndpoint: (s) => {
          resolverSignal = s;
          return new Promise<string>(() => undefined);
        },
        reconnectEndpoint: () => 'ws://127.0.0.1:9/same',
      },
    });
    const worker = await engine.start(startOptions());
    const opening = worker.open({ signal });
    await expect.poll(() => resolverSignal).toBeDefined();
    await worker.dispose(cleanup);
    expect(resolverSignal?.aborted).toBe(true);
    await expect(opening).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('gates queued screens.close and screens.focus commands on their call budget while the link is down', async () => {
    const firstSent: string[] = [];
    const secondSent: string[] = [];
    const makeLink = (log: string[]): { link: BidiLink; drop: () => void } => {
      let receive: (m: string) => void = () => undefined;
      const closeHandlers: ((r?: string) => void)[] = [];
      const transport: BidiTransport = {
        send: (text) => {
          const { id, method } = JSON.parse(text) as { id: number; method: string };
          log.push(method);
          const result =
            method === 'browsingContext.getTree'
              ? { contexts: [{ context: 'first', userContext: 'default', url: 'https://example.test/', children: null, parent: null, originalOpener: null, clientWindow: 'w' }] }
              : method === 'script.addPreloadScript'
                ? { script: 'preload' }
                : {};
          void Promise.resolve().then(() => receive(JSON.stringify({ type: 'success', id, result })));
        },
        onMessage: (h) => {
          receive = h;
        },
        onClose: (h) => {
          closeHandlers.push(h);
        },
        close: () => undefined,
      };
      return {
        link: { transport, close: () => undefined },
        drop: () => {
          for (const h of closeHandlers) h('dropped');
        },
      };
    };
    const link1 = makeLink(firstSent);
    const link2 = makeLink(secondSent);
    let releaseReopen!: () => void;
    let connection!: BidiConnection;
    const reconnecting = new ReconnectingTransport(link1.link, {
      reopen: () =>
        new Promise<BidiLink>((resolve) => {
          releaseReopen = () => resolve(link2.link);
        }),
      timeoutMs: 5_000,
      onDrop: (r) => connection.rejectPending(r),
    });
    connection = new BidiConnection(reconnecting);
    vi.mocked(attachBrowser).mockResolvedValueOnce({
      name: 'chromium',
      version: '158.0.0.0',
      connection,
      lostReason: undefined,
      get running() {
        return !connection.closed;
      },
      close: async () => connection.close(),
    });
    const engine = bidi({ connect: { cdpEndpoint: () => 'ws://127.0.0.1:9/1', reconnectEndpoint: () => 'ws://127.0.0.1:9/1' } });
    const worker = await engine.start(startOptions());
    const handle = await worker.open({ signal });
    const screens = await handle.screens!.list(call());
    const id = screens[0]!.id;
    link1.drop();
    const closeController = new AbortController();
    const closing = handle.screens!.close({ id }, { signal: closeController.signal, timeoutMs: 5_000, origin: 'test' });
    const focusController = new AbortController();
    const focusing = handle.screens!.focus({ id }, { signal: focusController.signal, timeoutMs: 5_000, origin: 'test' });
    await expect.poll(() => releaseReopen).toBeTypeOf('function');
    closeController.abort();
    focusController.abort();
    await expect(closing).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(focusing).rejects.toMatchObject({ code: 'CANCELLED' });
    releaseReopen();
    await connection.send('browsingContext.getTree', {});
    expect(secondSent).not.toContain('browsingContext.close');
    expect(secondSent).not.toContain('browsingContext.activate');
    await handle.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('disposes open handles concurrently so a stalled video stop on one does not starve another', async () => {
    const released: string[] = [];
    let releaseFirstVideoStop!: () => void;
    const cloud = provider('attempt', {
      release: async (lease) => {
        released.push(lease.id);
      },
      record: async (lease) => ({
        startedAt: '2026-12-08T00:00:00.000Z',
        stop: async () => {
          if (lease.id === 'lease-1') {
            await new Promise<void>((resolve) => {
              releaseFirstVideoStop = resolve;
            });
          }
          return { url: `https://recordings.example/${lease.id}`, mediaType: 'video/mp4' };
        },
      }),
    });
    vi.mocked(attachBrowser).mockResolvedValueOnce(fakeBrowser().browser).mockResolvedValueOnce(fakeBrowser().browser);
    const engine = bidi({ browser: cloud.impl });
    const prepared = await engine.prepare!(prepareOptions(1));
    const worker = await engine.start(startOptions(prepared.workers![0]));
    const h1 = await worker.open({ signal });
    await worker.open({ signal });
    await h1.artifacts!.startVideo!(call());
    const disposing = worker.dispose(cleanup);
    // Handle 2 releases its lease while handle 1's video stop is still blocked.
    await expect.poll(() => released).toEqual(['lease-2']);
    await expect.poll(() => releaseFirstVideoStop).toBeTypeOf('function');
    releaseFirstVideoStop();
    await disposing;
    expect(released).toEqual(['lease-2', 'lease-1']);
    await prepared.dispose!(cleanup);
  });

  it('closes the storage seed tab with its own bounded cleanup even after the restore budget expires', async () => {
    const closedContexts: string[] = [];
    let releaseNavigate!: () => void;
    let nextContext = 0;
    let receive: (m: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (text) => {
        const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> };
        if (method === 'browsingContext.navigate' && params.url === 'https://seed.example/') {
          releaseNavigate = () => receive(JSON.stringify({ type: 'error', id, error: 'unknown error', message: 'aborted' }));
          return;
        }
        if (method === 'browsingContext.close') {
          closedContexts.push(String(params.context));
        }
        const result =
          method === 'browser.createUserContext'
            ? { userContext: `uc${(nextContext += 1)}` }
            : method === 'browsingContext.create'
              ? { context: `tab${(nextContext += 1)}` }
              : method === 'script.addPreloadScript'
                ? { script: 'preload' }
                : {};
        void Promise.resolve().then(() => receive(JSON.stringify({ type: 'success', id, result })));
      },
      onMessage: (h) => {
        receive = h;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const connection = new BidiConnection(transport);
    vi.mocked(attachBrowser).mockResolvedValueOnce({
      name: 'chromium',
      version: '158.0.0.0',
      connection,
      lostReason: undefined,
      running: true,
      close: async () => connection.close(),
    });
    const engine = bidi({ connect: { cdpEndpoint: () => 'ws://127.0.0.1:9/1' } });
    const worker = await engine.start(startOptions());
    const handle = await worker.open({ signal });
    const payload = new Blob([JSON.stringify({ format: 'e2e-bidi-storage', version: 1, data: { cookies: [], origins: [{ origin: 'https://seed.example', localStorage: [['k', 'v']] }] } })]);
    await expect(handle.storage!.set({ data: payload }, { signal, timeoutMs: 30, origin: 'test' })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    // Once the in-flight navigation finishes, restoreState's finally block still closes the seed tab despite the expired restore budget.
    releaseNavigate();
    await expect.poll(() => closedContexts).toHaveLength(1);
    await handle.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('does not report a successful storage restore when closing the seed tab never completes within the restore budget', async () => {
    let nextContext = 0;
    let receive: (m: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (text) => {
        const { id, method } = JSON.parse(text) as { id: number; method: string };
        if (method === 'browsingContext.close') return;
        const result =
          method === 'browser.createUserContext'
            ? { userContext: `uc${(nextContext += 1)}` }
            : method === 'browsingContext.create'
              ? { context: `tab${(nextContext += 1)}` }
              : method === 'script.addPreloadScript'
                ? { script: 'preload' }
                : method === 'script.callFunction'
                  ? { type: 'success', realm: 'r', result: { type: 'boolean', value: true } }
                  : {};
        void Promise.resolve().then(() => receive(JSON.stringify({ type: 'success', id, result })));
      },
      onMessage: (h) => {
        receive = h;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const connection = new BidiConnection(transport);
    vi.mocked(attachBrowser).mockResolvedValueOnce({
      name: 'chromium',
      version: '158.0.0.0',
      connection,
      lostReason: undefined,
      running: true,
      close: async () => connection.close(),
    });
    const engine = bidi({ connect: { cdpEndpoint: () => 'ws://127.0.0.1:9/1' } });
    const worker = await engine.start(startOptions());
    const handle = await worker.open({ signal });
    const payload = new Blob([JSON.stringify({ format: 'e2e-bidi-storage', version: 1, data: { cookies: [], origins: [{ origin: 'https://seed.example', localStorage: [['k', 'v']] }] } })]);
    await expect(handle.storage!.set({ data: payload }, { signal, timeoutMs: 40, origin: 'test' })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await handle.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('does not advertise setInputFiles on remote handles and refuses path uploads before dispatch', async () => {
    const sent: string[] = [];
    let nextContext = 0;
    let receive: (m: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (text) => {
        const { id, method } = JSON.parse(text) as { id: number; method: string };
        sent.push(method);
        const result =
          method === 'browser.createUserContext'
            ? { userContext: `uc${(nextContext += 1)}` }
            : method === 'browsingContext.create'
              ? { context: `tab${(nextContext += 1)}` }
              : method === 'script.addPreloadScript'
                ? { script: 'preload' }
                : {};
        void Promise.resolve().then(() => receive(JSON.stringify({ type: 'success', id, result })));
      },
      onMessage: (h) => {
        receive = h;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const connection = new BidiConnection(transport);
    vi.mocked(attachBrowser).mockResolvedValueOnce({
      name: 'chromium',
      version: '158.0.0.0',
      connection,
      lostReason: undefined,
      running: true,
      close: async () => connection.close(),
    });
    const engine = bidi({ connect: { cdpEndpoint: () => 'ws://127.0.0.1:9/1' } });
    const worker = await engine.start(startOptions());
    const handle = await worker.open({ signal });
    expect(handle.actions?.kinds).not.toContain('setInputFiles');
    await expect(
      handle.perform!({ id: 'root', revision: '' }, { kind: 'setInputFiles', paths: ['/etc/hosts'] }, { signal, timeoutMs: 1_000, origin: 'test' }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('setInputFiles') });
    expect(sent).not.toContain('input.setFiles');
    await handle.dispose(cleanup);
    await worker.dispose(cleanup);
  });
});

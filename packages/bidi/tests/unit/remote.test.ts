/**
 * Browsers the engine attaches to instead of launching: the config checks
 * of `bidi({ browser: provider })` and `bidi({ connect })`, and the
 * surface's lifecycle over a provider's leases and the `connect` resolvers,
 * with the attach itself replaced by a fake browser. A real Chromium attach
 * is in `remote-live.test.ts`.
 */

import type { BrowserLease, BrowserProvider, EngineAttemptContext, EngineInitInfo, EnginePrepareInfo } from '@e2e-dev/core/engine';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { bidi } from '../../src/engine.ts';
import { attachBrowser } from '../../src/launch/attach.ts';
import type { LaunchedBrowser } from '../../src/launch/launch.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { BidiSurface } from '../../src/surface.ts';

vi.mock('../../src/launch/attach.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/attach.ts')>()), attachBrowser: vi.fn() }));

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
      acquired.push(`${lease.id}${request.attemptId === undefined ? '' : ` for ${request.attemptId}`}`);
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
/** Where an attempt writes what it records (a provider's video, for one): never the package directory. */
const artifactsDir = mkdtempSync(path.join(tmpdir(), 'bidi-remote-'));
afterAll(() => {
  rmSync(artifactsDir, { recursive: true, force: true });
});
const log = (): void => undefined;
const prepareInfo = (env: Record<string, string | undefined> = {}): EnginePrepareInfo => ({ runId: 'run', targetName: 'web', projectRoot: process.cwd(), slots: 1, app: {}, env, headed: false, signal, log }) as unknown as EnginePrepareInfo;
const initInfo = (env: Record<string, string | undefined>): EngineInitInfo => ({ runId: 'run', targetName: 'web', projectRoot: process.cwd(), app: {}, env, headed: false, workerSlot: 0, signal, log });
const attempt = (attemptId = 'a1'): EngineAttemptContext => ({
  attemptId,
  artifactsDir,
  resolveSecret: () => Promise.reject(new Error('no secrets here')),
  signal,
  appLog: () => undefined,
  navigation: () => undefined,
  environment: () => undefined,
});
const cleanup = { signal, timeoutMs: 5_000 };
const finishInfo = { runId: 'run', targetName: 'web', projectRoot: process.cwd(), env: {}, signal, log, outcome: 'passed' } as never;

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

  it('refuses two browser sources, Firefox over CDP, and launch settings beside a remote browser', () => {
    expect(() => bidi({ browser: cloud, connect: { cdpEndpoint: () => 'ws://x' } })).toThrow(/two browser sources/);
    expect(() => bidi({ browser: 'firefox', connect: { cdpEndpoint: () => 'ws://x' } })).toThrow(/only Chromium speaks/);
    expect(() => bidi({ browser: 'chrome' as never, connect: { cdpEndpoint: () => 'ws://x' } })).toThrow(/is 'chromium' or 'firefox'.*not "chrome"/);
    expect(() => bidi({ browser: null as never, connect: { cdpEndpoint: () => 'ws://x' } })).toThrow(/is 'chromium' or 'firefox'.*not null/);
    expect(resolveOptions({ browser: 'chromium', connect: { cdpEndpoint: () => 'ws://x' } }).browser).toBe('chromium');
    expect(() => bidi({ browser: cloud, executablePath: '/bin/chrome' })).toThrow(/executablePath \}\) is a launch setting/);
    expect(() => bidi({ connect: { cdpEndpoint: () => 'ws://x' }, args: ['--mute-audio'] })).toThrow(/args \}\) is a launch setting/);
    expect(() => bidi({ browser: cloud, webmcp: true })).toThrow(/--enable-features=WebMCP/);
    expect(() => bidi({ webmcp: 'yes' as never })).toThrow(/webmcp \}\) must be true or false/);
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

describe('the surface over remote browsers', () => {
  it('leases a browser per slot in prepare, attaches it in init, and releases it in finish', async () => {
    const cloud = provider('worker');
    const fake = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValue(fake.browser);
    const runner = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    const prepared = await runner.prepare(prepareInfo());
    expect(prepared).toMatchObject({ workers: 1 });
    const env = (prepared as { env: Record<string, string> }).env;
    expect(Object.keys(env)).toEqual([expect.stringMatching(/^E2E_BIDI_BROWSERS_WEB_[0-9A-F]{8}$/)]);
    expect(cloud.acquired).toEqual(['lease-1']);

    const worker = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    await worker.init(initInfo(env));
    expect(vi.mocked(attachBrowser)).toHaveBeenCalledWith(expect.objectContaining({ target: { endpoint: 'ws://127.0.0.1:9/1' }, reconnect: undefined, source: 'browser provider "fake-cloud"' }));
    await worker.startAttempt(attempt());
    expect(fake.calls('browser.createUserContext')).toHaveLength(1);
    await worker.endAttempt(cleanup);
    expect(fake.calls('browser.removeUserContext')).toHaveLength(1);
    await worker.dispose(cleanup);
    expect(fake.state.closed).toBe(1);
    expect(cloud.released).toEqual([]);

    await runner.finish(finishInfo);
    expect(cloud.released).toEqual(['lease-1']);
  });

  it('passes the provider handshake headers to the attach, resolved in the worker', async () => {
    const cloud = provider('worker', { cdpHeaders: () => ({ 'x-api-key': 'synthetic-key' }) });
    vi.mocked(attachBrowser).mockResolvedValue(fakeBrowser().browser);
    const runner = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    const { env } = (await runner.prepare(prepareInfo())) as { env: Record<string, string> };
    expect(JSON.stringify(env)).not.toContain('synthetic-key');
    const worker = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    await worker.init(initInfo(env));
    expect(vi.mocked(attachBrowser)).toHaveBeenCalledWith(expect.objectContaining({ target: { endpoint: 'ws://127.0.0.1:9/1', headers: { 'x-api-key': 'synthetic-key' } } }));
    await worker.dispose(cleanup);
    await runner.finish(finishInfo);
  });

  it('replaces a worker browser that went away with a lease the worker takes itself, and releases that one at dispose', async () => {
    const cloud = provider('worker');
    const first = fakeBrowser();
    const second = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValueOnce(first.browser).mockResolvedValueOnce(second.browser);
    const runner = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    const { env } = (await runner.prepare(prepareInfo())) as { env: Record<string, string> };
    const worker = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    await worker.init(initInfo(env));
    await worker.startAttempt(attempt('a1'));
    await worker.endAttempt(cleanup);
    first.state.running = false;
    await worker.startAttempt(attempt('a2'));
    expect(cloud.acquired).toEqual(['lease-1', 'lease-2']);
    expect(vi.mocked(attachBrowser).mock.calls[1]?.[0]).toMatchObject({ target: { endpoint: 'ws://127.0.0.1:9/2' } });
    expect(second.calls('browser.createUserContext')).toHaveLength(1);
    await worker.endAttempt(cleanup);
    await worker.dispose(cleanup);
    expect(cloud.released).toEqual(['lease-2']);
    await runner.finish(finishInfo);
    expect(cloud.released).toEqual(['lease-2', 'lease-1']);
  });

  it('leases, attaches, and releases a browser per attempt in attempt scope, reattaching through the lease', async () => {
    const cloud = provider('attempt');
    const browsers = [fakeBrowser(), fakeBrowser()];
    vi.mocked(attachBrowser).mockResolvedValueOnce(browsers[0]!.browser).mockResolvedValueOnce(browsers[1]!.browser);
    const runner = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    const prepared = (await runner.prepare(prepareInfo())) as { env: Record<string, string>; workers?: number };
    expect(prepared.workers).toBeUndefined();
    expect(cloud.acquired).toEqual([]);
    const worker = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    await worker.init(initInfo(prepared.env));
    expect(vi.mocked(attachBrowser)).not.toHaveBeenCalled();
    for (const [index, id] of ['a1', 'a2'].entries()) {
      await worker.startAttempt(attempt(id));
      const call = vi.mocked(attachBrowser).mock.calls[index]![0];
      expect(call.target).toEqual({ endpoint: `ws://127.0.0.1:9/${index + 1}` });
      await expect(call.reconnect!(signal)).resolves.toEqual({ endpoint: `ws://127.0.0.1:9/${index + 1}/again` });
      await worker.endAttempt(cleanup);
      expect(browsers[index]!.state.closed).toBe(1);
    }
    expect(cloud.acquired).toEqual(['lease-1 for a1', 'lease-2 for a2']);
    expect(cloud.released).toEqual(['lease-1', 'lease-2']);
    await worker.dispose(cleanup);
    await runner.finish(finishInfo);
  });

  it("runs an attempt on its own browser in the default user context and first tab, and removes nothing of the browser's", async () => {
    const cloud = provider('attempt');
    const fake = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValueOnce(fake.browser);
    const worker = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    await worker.init(initInfo((await new BidiSurface(resolveOptions({ browser: cloud.impl })).prepare(prepareInfo()) as { env: Record<string, string> }).env));
    await worker.startAttempt(attempt('a1'));
    expect(fake.calls('browser.createUserContext')).toEqual([]);
    expect(fake.calls('browsingContext.create')).toEqual([]);
    expect(fake.calls('script.addPreloadScript').every((call) => JSON.stringify(call.params['userContexts']) === '["default"]')).toBe(true);
    expect(fake.calls('browsingContext.navigate').map((call) => call.params)).toEqual([{ context: 'first', url: 'about:blank', wait: 'complete' }]);
    expect(worker.shownTab().context).toBe('first');
    expect(worker.attemptUserContext()).toBe('default');
    await worker.endAttempt(cleanup);
    expect(fake.calls('browser.removeUserContext')).toEqual([]);
    expect(fake.calls('browsingContext.close')).toEqual([]);
    expect(fake.state.closed).toBe(1);
    await worker.dispose(cleanup);
  });

  it('refuses app.clearState() and saved sessions on a browser per attempt, as the web engine does', async () => {
    const cloud = provider('attempt');
    const engine = bidi({ browser: cloud.impl });
    await expect(engine.session?.reset?.({ signal, timeoutMs: 1_000 } as never)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('app.clearState() is unavailable with browser provider "fake-cloud" with scope "attempt"'),
    });
    expect(engine.state).toBeUndefined();
    const reconnecting = bidi({ connect: { cdpEndpoint: () => 'ws://127.0.0.1:9/', reconnectEndpoint: () => 'ws://127.0.0.1:9/' } });
    expect(reconnecting.state).toBeUndefined();
    expect(bidi({ browser: provider('worker').impl }).state).toBeDefined();
  });

  it('attaches connect.cdpEndpoint once per worker, and again for an attempt that finds the browser gone', async () => {
    const resolved: string[] = [];
    const cdpEndpoint = vi.fn(async () => {
      resolved.push(`ws://127.0.0.1:9/${resolved.length + 1}`);
      return resolved.at(-1)!;
    });
    const first = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValueOnce(first.browser).mockResolvedValueOnce(fakeBrowser().browser);
    const worker = new BidiSurface(resolveOptions({ connect: { cdpEndpoint } }));
    await expect(worker.prepare(prepareInfo())).resolves.toBeUndefined();
    await expect(worker.doctor({ projectRoot: process.cwd(), env: {}, headed: false } as never)).resolves.toEqual([{ id: 'browser', status: 'skip', message: 'the browser is attached over CDP' }]);
    await worker.init(initInfo({}));
    await worker.startAttempt(attempt('a1'));
    await worker.endAttempt(cleanup);
    expect(cdpEndpoint).toHaveBeenCalledTimes(1);
    first.state.running = false;
    await worker.startAttempt(attempt('a2'));
    expect(cdpEndpoint).toHaveBeenCalledTimes(2);
    expect(vi.mocked(attachBrowser).mock.calls[1]?.[0]).toMatchObject({ target: { endpoint: 'ws://127.0.0.1:9/2' }, source: 'connect.cdpEndpoint' });
    await worker.endAttempt(cleanup);
    await worker.dispose(cleanup);
  });

  it('refuses an empty endpoint from connect.cdpEndpoint without echoing it', async () => {
    const worker = new BidiSurface(resolveOptions({ connect: { cdpEndpoint: () => ({ endpoint: ' ' }) } }));
    await expect(worker.init(initInfo({}))).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'connect.cdpEndpoint resolved to an empty CDP endpoint' });
    expect(vi.mocked(attachBrowser)).not.toHaveBeenCalled();
  });

  it('provisions a browser per attempt with connect.reconnectEndpoint, and reconnects through it', async () => {
    const cdpEndpoint = vi.fn(() => 'ws://127.0.0.1:9/fresh');
    const reconnectEndpoint = vi.fn(() => ({ endpoint: 'ws://127.0.0.1:9/same', headers: { authorization: 'synthetic' } }));
    const fake = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValue(fake.browser);
    const worker = new BidiSurface(resolveOptions({ connect: { cdpEndpoint, reconnectEndpoint } }));
    await worker.init(initInfo({}));
    expect(cdpEndpoint).not.toHaveBeenCalled();
    await worker.startAttempt(attempt());
    const call = vi.mocked(attachBrowser).mock.calls[0]![0];
    expect(call.target).toEqual({ endpoint: 'ws://127.0.0.1:9/fresh' });
    await expect(call.reconnect!(signal)).resolves.toEqual({ endpoint: 'ws://127.0.0.1:9/same', headers: { authorization: 'synthetic' } });
    await worker.endAttempt(cleanup);
    expect(fake.state.closed).toBe(1);
    await worker.dispose(cleanup);
  });
});

describe('a provider that records its browsers', () => {
  it('records the attempt through the provider in place of the engine, as one segment linked from the service', async () => {
    const recorded: string[] = [];
    const cloud = provider('attempt', {
      record: async (lease, context) => {
        recorded.push(`${lease.id} ${context.attemptId}`);
        return { startedAt: '2026-12-08T00:00:00.000Z', stop: async () => ({ url: `https://recordings.example/${lease.id}`, mediaType: 'video/mp4' }) };
      },
    });
    vi.mocked(attachBrowser).mockResolvedValue(fakeBrowser().browser);
    const runner = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    const { env } = (await runner.prepare(prepareInfo())) as { env: Record<string, string> };
    const worker = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    const { providerVideo } = await import('../../src/provider-video.ts');
    const video = providerVideo(worker);
    expect(video.startVideo).toBeTypeOf('function');
    await worker.init(initInfo(env));
    await worker.startAttempt(attempt('a1'));
    const operation = { signal, timeoutMs: 5_000, runId: 'run', attemptId: 'a1', origin: 'test' as const };
    await video.startVideo!(operation);
    await expect(video.stopVideo!(operation)).resolves.toEqual([{ url: 'https://recordings.example/lease-1', mediaType: 'video/mp4', startedAt: '2026-12-08T00:00:00.000Z' }]);
    await expect(video.stopVideo!(operation)).resolves.toEqual([]);
    expect(recorded).toEqual(['lease-1 a1']);
    await worker.endAttempt(cleanup);
    await worker.dispose(cleanup);
    await runner.finish(finishInfo);
  });

  it('stops a recording whose start completes after the step gave up', async () => {
    let asked!: () => void;
    const askedToRecord = new Promise<void>((resolve) => {
      asked = resolve;
    });
    let arrive!: () => void;
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const stopped: string[] = [];
    const cloud = provider('attempt', {
      record: async (lease) => {
        asked();
        await arrived;
        return {
          startedAt: '2026-12-08T00:00:00.000Z',
          stop: async () => {
            stopped.push(lease.id);
            return { url: `https://recordings.example/${lease.id}`, mediaType: 'video/mp4' };
          },
        };
      },
    });
    vi.mocked(attachBrowser).mockResolvedValue(fakeBrowser().browser);
    const runner = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    const { env } = (await runner.prepare(prepareInfo())) as { env: Record<string, string> };
    const worker = new BidiSurface(resolveOptions({ browser: cloud.impl }));
    const { providerVideo } = await import('../../src/provider-video.ts');
    const video = providerVideo(worker);
    await worker.init(initInfo(env));
    await worker.startAttempt(attempt('a1'));
    const controller = new AbortController();
    const operation = { signal: controller.signal, timeoutMs: 5_000, runId: 'run', attemptId: 'a1', origin: 'test' as const };
    const starting = video.startVideo!(operation);
    await askedToRecord;
    controller.abort();
    await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(stopped).toEqual([]);
    arrive();
    await vi.waitFor(() => expect(stopped).toEqual(['lease-1']));
    await expect(video.stopVideo!({ ...operation, signal })).resolves.toEqual([]);
    await worker.endAttempt(cleanup);
    await worker.dispose(cleanup);
    await runner.finish(finishInfo);
  });

  it('declares no provider video for a provider that does not record, or a connect', async () => {
    const { providerVideo } = await import('../../src/provider-video.ts');
    expect(providerVideo(new BidiSurface(resolveOptions({ browser: provider().impl })))).toEqual({});
    expect(providerVideo(new BidiSurface(resolveOptions({ connect: { cdpEndpoint: () => 'ws://x' } })))).toEqual({});
  });
});

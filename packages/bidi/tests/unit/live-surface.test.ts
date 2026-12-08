/** `surfaceOf`: the live browser behind a `bidi()` handle, for out-of-band BiDi calls; nothing for any other handle. */

import type { EngineAttemptContext, EngineHandle, EngineInitInfo } from '@e2e-dev/core/engine';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { bidi } from '../../src/engine.ts';
import { attachBrowser } from '../../src/launch/attach.ts';
import type { LaunchedBrowser } from '../../src/launch/launch.ts';
import { registerSurface, surfaceOf } from '../../src/live-surface.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { BidiSurface } from '../../src/surface.ts';

vi.mock('../../src/launch/attach.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/attach.ts')>()), attachBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(attachBrowser).mockReset();
});

/** A browser that answers every command and records it; `emit` sends an event. */
function fakeBrowser() {
  const sent: string[] = [];
  let receive: (message: string) => void = () => undefined;
  let next = 0;
  const transport: BidiTransport = {
    send: (text) => {
      const { id, method } = JSON.parse(text) as { id: number; method: string };
      sent.push(method);
      const result = method === 'browser.createUserContext' ? { userContext: 'uc' } : method === 'browsingContext.create' ? { context: `tab${(next += 1)}` } : method === 'script.addPreloadScript' ? { script: 'p' } : { answered: method };
      void Promise.resolve().then(() => receive(JSON.stringify({ type: 'success', id, result })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  const browser: LaunchedBrowser = { name: 'chromium', version: '1', connection: new BidiConnection(transport), lostReason: undefined, running: true, close: () => Promise.resolve() };
  return { browser, sent, emit: (method: string, params: unknown) => receive(JSON.stringify({ type: 'event', method, params })) };
}

const signal = new AbortController().signal;
/** Where an attempt writes what it records (a provider's video, for one): never the package directory. */
const artifactsDir = mkdtempSync(path.join(tmpdir(), 'bidi-live-surface-'));
afterAll(() => {
  rmSync(artifactsDir, { recursive: true, force: true });
});
const initInfo: EngineInitInfo = { runId: 'run', targetName: 'web', projectRoot: process.cwd(), app: {}, env: {}, headed: false, workerSlot: 0, signal, log: () => undefined };
const attempt: EngineAttemptContext = {
  attemptId: 'a',
  artifactsDir,
  resolveSecret: () => Promise.reject(new Error('no secrets here')),
  signal,
  appLog: () => undefined,
  navigation: () => undefined,
  environment: () => undefined,
};
const cleanup = { signal, timeoutMs: 5_000 };

describe('surfaceOf', () => {
  it('is undefined for a handle bidi() did not make', () => {
    expect(surfaceOf({} as EngineHandle)).toBeUndefined();
  });

  it('is defined for a handle bidi() made', () => {
    expect(surfaceOf(bidi())).toBeDefined();
  });

  it("reads the attempt's tab and user context, and sends BiDi commands and takes events over the engine's session", async () => {
    const fake = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValue(fake.browser);
    const surface = new BidiSurface(resolveOptions({ connect: { cdpEndpoint: () => 'ws://127.0.0.1:9' } }));
    const handle = {} as EngineHandle;
    registerSurface(handle, surface);
    const live = surfaceOf(handle)!;
    expect(() => live.context()).toThrow();

    await surface.init(initInfo);
    await surface.startAttempt(attempt);
    expect(live.context()).toBe('tab1');
    expect(live.userContext()).toBe('uc');
    await expect(live.send('browsingContext.getTree', {})).resolves.toEqual({ answered: 'browsingContext.getTree' });
    const seen: unknown[] = [];
    const stop = live.on('script.message', (params) => seen.push(params));
    fake.emit('script.message', { channel: 'c' });
    stop();
    fake.emit('script.message', { channel: 'd' });
    expect(seen).toEqual([{ channel: 'c' }]);

    await surface.endAttempt(cleanup);
    expect(() => live.userContext()).toThrow();
    await surface.dispose(cleanup);
  });

  it('refuses commands and listeners once the attempt ended, and stops the listeners the attempt added', async () => {
    const fake = fakeBrowser();
    vi.mocked(attachBrowser).mockResolvedValue(fake.browser);
    const surface = new BidiSurface(resolveOptions({ connect: { cdpEndpoint: () => 'ws://127.0.0.1:9' } }));
    const handle = {} as EngineHandle;
    registerSurface(handle, surface);
    const live = surfaceOf(handle)!;
    await surface.init(initInfo);
    await surface.startAttempt(attempt);
    const seen: unknown[] = [];
    live.on('script.message', (params) => seen.push(params));

    await surface.endAttempt(cleanup);
    fake.emit('script.message', { channel: 'after' });
    expect(seen).toEqual([]);
    const sentBefore = fake.sent.length;
    expect(() => live.send('browsingContext.getTree', {})).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(() => live.on('script.message', () => undefined)).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(fake.sent.slice(sentBefore)).not.toContain('browsingContext.getTree');
    await surface.dispose(cleanup);
  });
});

/** `surfaceOf`: the live browser behind a `bidi()` handle, for out-of-band BiDi calls; nothing for any other handle. */

import { defineEngine, EngineError } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bidi, surfaceOf } from '../../src/index.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
import { cleanup, fakeBrowser, listening, signal } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', () => ({ launchBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
});

async function startEngine(fake: ReturnType<typeof fakeBrowser>, options = {}) {
  vi.mocked(launchBrowser).mockResolvedValue(fake.browser);
  const engine = bidi({ executablePath: '/opt/browser', ...options });
  const worker = await engine.start!({ projectRoot: process.cwd(), app: { declared: {} }, headed: false, signal, onEvent: () => undefined });
  return { engine, worker };
}

describe('surfaceOf', () => {
  it('returns undefined for a foreign engine or non-engine value, and a live surface for bidi()', () => {
    const other = defineEngine({
      name: 'other',
      version: '1',
      platform: 'other',
      start: async () => ({ open: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
    });
    expect(surfaceOf(other)).toBeUndefined();
    expect(surfaceOf({})).toBeUndefined();
    expect(surfaceOf(null)).toBeUndefined();
    expect(surfaceOf(bidi())).toBeDefined();
  });

  it('refuses accessors before any context is open, even once one opens later', async () => {
    const fake = fakeBrowser();
    const { engine, worker } = await startEngine(fake);
    const early = surfaceOf(engine)!;
    for (const read of [() => early.context(), () => early.userContext(), () => early.on('script.message', () => undefined)]) {
      try {
        read();
        throw new Error('expected INVALID_STATE');
      } catch (error) {
        expect(error).toBeInstanceOf(EngineError);
        expect((error as EngineError).code).toBe('INVALID_STATE');
        expect((error as EngineError).message).toContain('while a test runs on the target');
      }
    }
    await expect(early.send('browsingContext.getTree', {})).rejects.toMatchObject({
      code: 'INVALID_STATE',
      message: expect.stringContaining('while a test runs on the target'),
    });
    const handle = await worker.open(listening());
    const sentBefore = fake.sent.length;
    expect(() => early.context()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    await expect(early.send('browsingContext.getTree', {})).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(fake.sent.slice(sentBefore)).toEqual([]);
    await handle.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it("reads the open context's tab and user context, sends BiDi commands, and scopes listeners to that context", async () => {
    const fake = fakeBrowser();
    fake.answers.set('browsingContext.getTree', () => ({ result: { contexts: [] } }));
    const { engine, worker } = await startEngine(fake);
    const first = await worker.open(listening());
    const live = surfaceOf(engine)!;
    expect(live.context()).toBe('tab2');
    expect(live.userContext()).toBe('uc1');
    await expect(live.send('browsingContext.getTree', {})).resolves.toEqual({ contexts: [] });

    // A second context open beside the first keeps engine reading the first, while surfaceOf(handle) reads the second.
    const second = await worker.open(listening());
    expect(surfaceOf(engine)!.context()).toBe('tab2');
    expect(surfaceOf(second)!.context()).toBe('tab4');
    expect(surfaceOf(second)!.userContext()).toBe('uc3');

    const seen: unknown[] = [];
    const stop = live.on('script.message', (params) => seen.push(params));
    fake.emit('script.message', { channel: 'a' });
    stop();
    fake.emit('script.message', { channel: 'b' });
    expect(seen).toEqual([{ channel: 'a' }]);

    const autoStopped: unknown[] = [];
    live.on('script.message', (params) => autoStopped.push(params));

    await first.dispose(cleanup);
    fake.emit('script.message', { channel: 'after-close' });
    expect(autoStopped).toEqual([]);
    // Bound to the closed first context: does not jump to `second`.
    expect(() => live.context()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(() => live.userContext()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    await expect(live.send('browsingContext.getTree', {})).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(() => live.on('script.message', () => undefined)).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));

    // Reading the engine again now sees the remaining open context.
    expect(surfaceOf(engine)!.context()).toBe('tab4');

    await second.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('refuses tab and user context ids once the browser is gone', async () => {
    const fake = fakeBrowser();
    const { engine, worker } = await startEngine(fake);
    const handle = await worker.open(listening());
    const live = surfaceOf(engine)!;
    expect(live.context()).toBe('tab2');
    (fake.browser as { running: boolean }).running = false;
    expect(() => live.context()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(() => live.userContext()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    (fake.browser as { running: boolean }).running = true;
    await handle.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('keeps identical listener references isolated across handles', async () => {
    const fake = fakeBrowser();
    const { worker } = await startEngine(fake);
    const first = await worker.open(listening());
    const second = await worker.open(listening());
    const seen: unknown[] = [];
    const handler = (params: unknown): void => {
      seen.push(params);
    };
    surfaceOf(first)!.on('script.message', handler);
    surfaceOf(second)!.on('script.message', handler);

    await first.dispose(cleanup);
    fake.emit('script.message', { channel: 'only-second' });
    expect(seen).toEqual([{ channel: 'only-second' }]);
    await second.dispose(cleanup);
    await worker.dispose(cleanup);
  });

  it('selects a newly opened handle after a browser drop and relaunch instead of a stale dead handle', async () => {
    const firstFake = fakeBrowser();
    const secondFake = fakeBrowser();
    vi.mocked(launchBrowser).mockResolvedValueOnce(firstFake.browser).mockResolvedValueOnce(secondFake.browser);
    const engine = bidi({ executablePath: '/opt/browser' });
    const worker = await engine.start!({ projectRoot: process.cwd(), app: { declared: {} }, headed: false, signal, onEvent: () => undefined });
    const stale = await worker.open(listening());
    const staleLive = surfaceOf(engine)!;
    expect(staleLive.context()).toBe('tab2');

    // Browser connection closes before `stale` is disposed; worker relaunches for the next open.
    firstFake.browser.connection.close();
    Reflect.set(firstFake.browser, 'running', false);
    const fresh = await worker.open(listening());
    expect(surfaceOf(engine)!.context()).toBe('tab2');
    expect(() => staleLive.context()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    await expect(surfaceOf(engine)!.send('browsingContext.getTree', {})).resolves.toEqual({});
    expect(secondFake.sent.some((cmd) => cmd.method === 'browsingContext.getTree')).toBe(true);

    await stale.dispose(cleanup);
    await fresh.dispose(cleanup);
    await worker.dispose(cleanup);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { EngineError, type EngineCall, type EngineStepFactory } from '@e2e-dev/core/engine';
import { createChromiumBrowser } from '../../src/chromium/browser.ts';
import type { DownloadWait } from '../../src/chromium/downloads.ts';
import type { ChromiumSurface } from '../../src/chromium/surface.ts';
import { waitForUrlStep } from '../../src/page-reads.ts';

describe('context waits on Chromium', () => {
  it('preserves primitive throws like "Target closed" from Chromium user callbacks while translating transport disconnects', async () => {
    const step: EngineStepFactory = (options, run) => (...args) => {
      const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
      return run({ signal: new AbortController().signal, timeoutMs: typeof declared === 'number' ? declared : 30_000, origin: 'test' }, ...args);
    };
    const surface = {
      bindStep: () => undefined,
      guard: async <T>(call: EngineCall, label: string, fn: (c: EngineCall) => Promise<T>, translate?: (cause: unknown, label: string) => Error): Promise<T> => {
        try {
          return await fn(call);
        } catch (cause) {
          throw translate ? translate(cause, label) : cause;
        }
      },
      network: () => ({
        waitForRequest: async (pattern: unknown) => {
          if (typeof pattern === 'function') await (pattern as (req: unknown) => unknown)({});
          throw new Error('Target closed');
        },
        waitForResponse: async (pattern: unknown) => {
          if (typeof pattern === 'function') await (pattern as (res: unknown) => unknown)({});
          throw new Error('Target closed');
        },
      }),
      downloads: () => ({
        collectDownloads: async (trigger: () => Promise<void>, _count: number, _api: string, _call: EngineCall, _options: unknown, wait: DownloadWait) => {
          try {
            await trigger();
          } catch (cause) {
            wait.triggerFailure = { cause };
            throw cause;
          }
          return [];
        },
      }),
    } as unknown as ChromiumSurface;
    const { members } = createChromiumBrowser(surface, step, () => 'http://localhost:3000/');

    await expect(members.waitForRequest(() => { throw 'Target closed'; })).rejects.toBe('Target closed');
    await expect(members.waitForRequest(async () => Promise.reject('Target closed'))).rejects.toBe('Target closed');
    await expect(members.waitForResponse(() => { throw 'Target closed'; })).rejects.toBe('Target closed');
    await expect(members.waitForResponse(async () => Promise.reject('Target closed'))).rejects.toBe('Target closed');
    await expect(members.waitForDownload(async () => { throw 'Target closed'; })).rejects.toBe('Target closed');
    await expect(members.waitForRequest('**/api')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(members.waitForResponse('**/api')).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('waits on watchUrl events in waitForURL without polling until reset or timeout', async () => {
    vi.useFakeTimers();
    try {
      const step: EngineStepFactory = (options, run) => (...args) => {
        const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
        return run({ signal: new AbortController().signal, timeoutMs: typeof declared === 'number' ? declared : 5_000, origin: 'test' }, ...args);
      };
      let reads = 0;
      let emitUrl: ((url: string) => void) | undefined;
      let emitReset: (() => void) | undefined;
      let current = 'http://localhost/start';
      const waitForURL = waitForUrlStep(
        async () => {
          reads += 1;
          return current;
        },
        step,
        (raw) => new URL(raw, 'http://localhost/').href,
        (_call, seen, onReset) => {
          emitUrl = seen;
          emitReset = onReset;
          return () => undefined;
        },
      );

      const waiting = waitForURL('/done', { timeout: 2_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reads).toBe(1);
      emitUrl!('http://localhost/done');
      await expect(waiting).resolves.toBeUndefined();
      expect(reads).toBe(1);

      reads = 0;
      const fallback = waitForURL('/after-reset', { timeout: 2_000 });
      await vi.advanceTimersByTimeAsync(300);
      expect(reads).toBe(1);
      current = 'http://localhost/after-reset';
      emitReset!();
      await vi.advanceTimersByTimeAsync(50);
      await expect(fallback).resolves.toBeUndefined();
      expect(reads).toBe(2);

      reads = 0;
      const budget = new AbortController();
      const timedStep: EngineStepFactory = (_options, run) => (...args) =>
        run({ signal: budget.signal, timeoutMs: 2_000, origin: 'test' }, ...args);
      const waitTimed = waitForUrlStep(
        async () => {
          reads += 1;
          return 'http://localhost/still-here';
        },
        timedStep,
        (raw) => new URL(raw, 'http://localhost/').href,
        () => () => undefined,
      );
      const pendingTimeout = waitTimed('/never', { timeout: 2_000 });
      const rejection = expect(pendingTimeout).rejects.toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('URL http://localhost/still-here') });
      await vi.advanceTimersByTimeAsync(500);
      expect(reads).toBe(1);
      budget.abort(new EngineError('OPERATION_TIMEOUT', 'timed out', { retryable: false }));
      await rejection;

      reads = 0;
      const fatalWait = waitForUrlStep(
        async () => {
          reads += 1;
          throw new EngineError('INVALID_STATE', 'tab closed', { retryable: false });
        },
        step,
        (raw) => new URL(raw, 'http://localhost/').href,
        () => () => undefined,
      );
      await expect(fatalWait('/done', { timeout: 2_000 })).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(reads).toBe(1);

      let initialSignal: AbortSignal | undefined;
      let emitEarly!: (url: string) => void;
      const slowReadWait = waitForUrlStep(
        (readCall) => {
          initialSignal = readCall.signal;
          return new Promise<string>(() => undefined);
        },
        step,
        (raw) => new URL(raw, 'http://localhost/').href,
        (_call, seen) => {
          emitEarly = seen;
          return () => undefined;
        },
      );
      const earlyPending = slowReadWait('/early-match', { timeout: 2_000 });
      emitEarly('http://localhost/early-match');
      await expect(earlyPending).resolves.toBeUndefined();
      expect(initialSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

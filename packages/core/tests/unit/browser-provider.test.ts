/** `prepareLeases` and `WorkerLeases` rollback and disposal boundaries. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareLeases, WorkerLeases, type BrowserLease, type BrowserProvider } from '../../src/engine/browser-provider.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

function deferred<T = void>(): { readonly promise: Promise<T>; readonly resolve: (value: T | PromiseLike<T>) => void } {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function lease(id: string): BrowserLease {
  return { id, cdpEndpoint: `ws://127.0.0.1:9222/${id}` };
}

describe('prepareLeases', () => {
  it('bounds rollback and rethrows the acquisition error when release ignores abort', async () => {
    const rollback = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(rollback.signal);

    const releasing = deferred();
    const neverSettles = deferred();
    const released: string[] = [];

    const provider: BrowserProvider = {
      name: 'hanging-release',
      async acquire({ slot }) {
        if (slot === 0) return lease('lease-0');
        throw new Error('slot 1 quota exhausted');
      },
      async release(item) {
        released.push(item.id);
        releasing.resolve();
        // Deliberately ignore the abort signal and stay pending.
        return neverSettles.promise;
      },
    };

    const preparing = prepareLeases(provider, {
      runId: 'run-1',
      targetName: 'default',
      app: { declared: {} },
      projectRoot: '/tmp',
      headed: false,
      maxWorkers: 2,
      signal: new AbortController().signal,
      onEvent: () => undefined,
    });

    await releasing.promise;
    expect(released).toEqual(['lease-0']);
    rollback.abort();

    await expect(preparing).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('slot 1 quota exhausted'),
    });
  });
});

describe('WorkerLeases', () => {
  it('rejects a replacement endpoint without double-releasing when disposed while cdpHeaders is pending', async () => {
    let nextId = 1;
    const released: string[] = [];
    const headersStarted = deferred();
    const headersResult = deferred<Record<string, string>>();

    const provider: BrowserProvider = {
      name: 'slow-headers',
      async acquire() {
        return lease(`lease-${nextId++}`);
      },
      async release(item) {
        released.push(item.id);
      },
      async cdpHeaders(item) {
        if (item.id === 'lease-0') return { 'x-token': 'initial' };
        headersStarted.resolve();
        return headersResult.promise;
      },
    };

    const leases = new WorkerLeases(
      provider,
      { runId: 'run-1', targetName: 'default', slot: 0, slots: 1, lease: lease('lease-0') },
      () => undefined,
    );

    const first = await leases.endpoint(new AbortController().signal);
    expect(first).toEqual({ endpoint: 'ws://127.0.0.1:9222/lease-0', headers: { 'x-token': 'initial' } });

    const replacement = leases.endpoint(new AbortController().signal);
    await headersStarted.promise;

    // Dispose takes ownership of the committed replacement lease and releases it once.
    await leases.dispose({ signal: new AbortController().signal });
    expect(released).toEqual(['lease-1']);

    headersResult.resolve({ 'x-token': 'stale' });
    await expect(replacement).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(released).toEqual(['lease-1']);
  });

  it('rejects the initial endpoint when disposed while cdpHeaders is pending', async () => {
    const released: string[] = [];
    const headersStarted = deferred();
    const headersResult = deferred<Record<string, string>>();

    const provider: BrowserProvider = {
      name: 'slow-initial-headers',
      async acquire() {
        return lease('lease-unused');
      },
      async release(item) {
        released.push(item.id);
      },
      async cdpHeaders() {
        headersStarted.resolve();
        return headersResult.promise;
      },
    };

    const leases = new WorkerLeases(
      provider,
      { runId: 'run-1', targetName: 'default', slot: 0, slots: 1, lease: lease('lease-0') },
      () => undefined,
    );

    const initial = leases.endpoint(new AbortController().signal);
    await headersStarted.promise;
    await leases.dispose({ signal: new AbortController().signal });

    headersResult.resolve({ 'x-token': 'stale' });
    await expect(initial).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(released).toEqual([]);
  });

  it('releases a cancelled-in-flight replacement lease under a fresh cleanup signal', async () => {
    const caller = new AbortController();
    const cleanup = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(cleanup.signal);

    const acquired = deferred<BrowserLease>();
    let releaseSignal: AbortSignal | undefined;
    const released: string[] = [];

    const provider: BrowserProvider = {
      name: 'late-replacement',
      async acquire() {
        return acquired.promise;
      },
      async release(item, context) {
        releaseSignal = context.signal;
        released.push(item.id);
      },
    };

    const leases = new WorkerLeases(
      provider,
      { runId: 'run-1', targetName: 'default', slot: 0, slots: 1, lease: lease('lease-0') },
      () => undefined,
    );

    await leases.endpoint(new AbortController().signal);
    const pending = leases.endpoint(caller.signal);
    caller.abort();
    acquired.resolve(lease('lease-late'));

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(released).toEqual(['lease-late']);
    expect(releaseSignal).toBe(cleanup.signal);
    expect(releaseSignal?.aborted).toBe(false);
  });

  it('releases a cancelled-in-flight attempt lease under a fresh cleanup signal', async () => {
    const caller = new AbortController();
    const cleanup = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(cleanup.signal);

    const acquired = deferred<BrowserLease>();
    let releaseSignal: AbortSignal | undefined;
    const released: string[] = [];

    const provider: BrowserProvider = {
      name: 'late-attempt',
      scope: 'attempt',
      async acquire() {
        return acquired.promise;
      },
      async release(item, context) {
        releaseSignal = context.signal;
        released.push(item.id);
      },
    };

    const leases = new WorkerLeases(
      provider,
      { runId: 'run-1', targetName: 'default', slot: 0, slots: 1 },
      () => undefined,
    );

    const pending = leases.leaseFor('attempt-1', caller.signal);
    caller.abort();
    acquired.resolve(lease('lease-attempt'));

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(released).toEqual(['lease-attempt']);
    expect(releaseSignal).toBe(cleanup.signal);
    expect(releaseSignal?.aborted).toBe(false);
  });
});

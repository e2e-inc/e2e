import { describe, expect, it } from 'vitest';
import { CacheBypass } from '../../src/cache-behavior.ts';
import { BidiError, type BidiConnection } from '../../src/protocol/connection.ts';

/** A connection that records each cache behavior it is told, or refuses the command as `refusal` says. */
function fakeConnection(refusal?: string) {
  const told: string[] = [];
  const connection = {
    send: (_method: string, params: { cacheBehavior: string }) => {
      if (refusal !== undefined) return Promise.reject(new BidiError('network.setCacheBehavior', refusal, 'no'));
      told.push(params.cacheBehavior);
      return Promise.resolve({});
    },
  } as unknown as BidiConnection;
  return { told, connection };
}

describe('CacheBypass', () => {
  it('bypasses the cache while any reason holds it, and tells the browser only of a change', async () => {
    const { told, connection } = fakeConnection();
    const cache = new CacheBypass(() => connection);
    cache.require('headers');
    await cache.sync();
    await cache.hold('routes');
    await cache.release('routes');
    expect(told).toEqual(['bypass']);
    await cache.release('headers');
    expect(told).toEqual(['bypass', 'default']);
  });

  it('tracks independent handles by symbol so one handle releasing routes does not re-enable caching under another', async () => {
    const { told, connection } = fakeConnection();
    const cache = new CacheBypass(() => connection);
    const first = Symbol('routes');
    const second = Symbol('routes');
    await cache.hold(first);
    await cache.hold(second);
    await cache.release(first);
    await cache.release(first);
    expect(told).toEqual(['bypass']);
    await cache.release(second);
    expect(told).toEqual(['bypass', 'default']);
  });

  it('tells a new browser again', async () => {
    const { told, connection } = fakeConnection();
    const cache = new CacheBypass(() => connection);
    await cache.hold('routes');
    cache.browserStarted();
    await cache.sync();
    expect(told).toEqual(['bypass', 'bypass']);
  });

  it('leaves a browser without the command its cache, and fails on another error', async () => {
    await expect(new CacheBypass(() => fakeConnection('unknown command').connection).hold('headers')).resolves.toBeUndefined();
    await expect(new CacheBypass(() => fakeConnection('unknown error').connection).hold('headers')).rejects.toThrow('no');
  });
});

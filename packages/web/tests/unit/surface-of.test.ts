/**
 * `surfaceOf` hands code the live Playwright page and context explicitly bound
 * to a `web()` context or opened handle, and nothing for an engine factory,
 * a foreign context, or any other value. Closing one client never switches
 * accessors to another open client.
 */

import { describe, expect, it } from 'vitest';
import { EngineError, defineEngine } from '@e2e-dev/core/engine';
import { web, surfaceOf } from '../../src/index.ts';
import { openHandle, startWorker, testStep } from '../helpers/harness.ts';

/** Copies all own descriptors onto a new object, as core's `addMembers` + `compose` do for launched and test contexts. */
function composeLikeCore(members: object, extra: object = {}): object {
  const built = {};
  Object.defineProperties(built, Object.getOwnPropertyDescriptors(members));
  Object.defineProperties(built, Object.getOwnPropertyDescriptors(extra));
  return built;
}

describe('surfaceOf', () => {
  it('returns undefined for web() engine factories, foreign engines, and unbound objects', () => {
    const engine = web();
    expect(surfaceOf(engine)).toBeUndefined();
    const other = defineEngine({
      name: 'other',
      version: '1',
      platform: 'other',
      prepare: async () => ({ launch: async () => ({ close: async () => undefined }), close: async () => undefined }),
    });
    expect(surfaceOf(other)).toBeUndefined();
    expect(surfaceOf({})).toBeUndefined();
    expect(surfaceOf(null)).toBeUndefined();
    expect(surfaceOf(undefined)).toBeUndefined();
  });

  it('binds explicitly to each handle and composed context, and never switches clients after close', async () => {
    const engine = web();
    const { worker } = await startWorker(engine);
    try {
      const first = await openHandle(worker);
      const firstMembers = first.handle.extend(testStep()).context;
      const launchedFirst = Object.freeze(composeLikeCore(firstMembers, { platform: 'web' }));
      const testFirst = composeLikeCore(launchedFirst, { name: 'default', target: 'web' });

      // The engine factory itself is never bound, even while contexts are open on it.
      expect(surfaceOf(engine)).toBeUndefined();
      // Shallow spreads and prototype wrappers do not forge a binding.
      expect(surfaceOf({ ...firstMembers })).toBeUndefined();
      expect(surfaceOf(Object.create(launchedFirst))).toBeUndefined();
      expect(Object.keys(firstMembers)).not.toContain('surface');

      // Before a page is open, context() works and page() throws INVALID_STATE.
      const firstLive = surfaceOf(launchedFirst);
      expect(firstLive).toBeDefined();
      expect(firstLive!.context()).toBeDefined();
      expect(() => firstLive!.page()).toThrow(EngineError);
      expect(() => firstLive!.page()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));

      const firstPage = await first.handle.ensurePage();
      expect(firstLive!.page()).toBe(firstPage);
      expect(surfaceOf(testFirst)?.page()).toBe(firstPage);
      expect(surfaceOf(first.handle)?.context()).toBe(firstPage.context());

      const second = await openHandle(worker);
      const secondPage = await second.handle.ensurePage();
      const launchedSecond = Object.freeze(composeLikeCore(second.handle.extend(testStep()).context, { platform: 'web' }));
      expect(secondPage.context()).not.toBe(firstPage.context());
      expect(surfaceOf(launchedSecond)?.page()).toBe(secondPage);
      expect(surfaceOf(second.handle)?.page()).toBe(secondPage);

      // Closing the first client invalidates its surface without switching to the still-open second client.
      await first.close();
      for (const read of [
        () => firstLive!.page(),
        () => firstLive!.context(),
        () => surfaceOf(launchedFirst)!.page(),
        () => surfaceOf(testFirst)!.context(),
        () => surfaceOf(first.handle)!.page(),
        () => surfaceOf(first.handle)!.context(),
      ]) {
        expect(read).toThrow(EngineError);
        expect(read).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
      }
      expect(surfaceOf(launchedSecond)?.page()).toBe(secondPage);
      expect(surfaceOf(second.handle)?.context()).toBe(secondPage.context());

      await second.close();
      expect(() => surfaceOf(launchedSecond)!.page()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
      expect(() => surfaceOf(second.handle)!.context()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    } finally {
      await worker.close({ signal: AbortSignal.timeout(10_000) });
    }
  });
});

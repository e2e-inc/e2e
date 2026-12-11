/**
 * The replay cache of an agent on a context `launch()` opened, shared by
 * `context.agent` and `createAgent()` so the two key and settle recordings
 * alike: one cache context per `cacheKey`, each its own occurrence count.
 */

import { createAgentFixture } from '../agent/index.ts';
import type { AgentContext } from '../agent/invocation.ts';
import { createAgentCacheContext, settleStagedTraces, type AgentCacheContext, type AttemptSettlement } from '../cache/context.ts';
import { storedRecordingsFor, type StoredRecordings } from '../cache/rekeyed.ts';
import type { ResolvedCacheConfig, ResolvedTarget } from '../config/resolve.ts';
import { TestError } from '../internal/errors.ts';
import { isPlainObject } from '../internal/options.ts';
import { targetIdentity } from '../run/sessions.ts';
import type { Agent } from '../types.ts';

/**
 * What stands in a recording's key where a run puts its project and its
 * test. A program's recordings must be found from any directory and on any
 * machine, so a shared store works: the key is the instruction, its params,
 * the app, and the agent, as in a run, and `act`'s `cacheKey` when given.
 */
const CACHE_PROJECT_ID = '@e2e-dev/core';
const CACHE_TEST_ID = 'core';

/**
 * The file store's listing under `cache.strict`, one per cache
 * configuration: each agent and each key reading it would otherwise read
 * every entry again.
 */
const listings = new WeakMap<ResolvedCacheConfig, StoredRecordings | undefined>();

function listingOf(cache: ResolvedCacheConfig): StoredRecordings | undefined {
  if (!listings.has(cache)) listings.set(cache, storedRecordingsFor(cache));
  return listings.get(cache);
}

export interface KeyedCaches {
  /** The cache of the calls `cacheKey` names, or of every other call; undefined while the cache is off. */
  cacheFor(cacheKey: string | undefined): AgentCacheContext | undefined;
  /** Settles what every cache recorded, as the context's steps went. */
  settle(settlement: AttemptSettlement | undefined): Promise<void>;
}

/**
 * The caches of one agent's calls on a context of `target`; none when
 * `cache` is undefined or off. `unkeyed` names the agent's calls without a
 * `cacheKey` apart from another agent's on the same app: a call with one
 * is the key's, whichever agent makes it.
 */
export function keyedCaches(cache: ResolvedCacheConfig | undefined, projectRoot: string, target: ResolvedTarget, unkeyed?: string): KeyedCaches {
  const caches = new Map<string, AgentCacheContext>();
  return {
    cacheFor: (cacheKey) => {
      if (cache === undefined) return undefined;
      const testId = cacheKey === undefined ? CACHE_TEST_ID : `${CACHE_TEST_ID}:${cacheKey}`;
      let kept = caches.get(testId);
      if (kept === undefined) {
        kept = createAgentCacheContext({
          cache, projectRoot, projectId: CACHE_PROJECT_ID,
          testId, target: targetIdentity(target), attemptIndex: 0, recordings: listingOf(cache),
          ...(cacheKey === undefined && unkeyed !== undefined ? { actor: unkeyed } : {}),
        });
        if (kept !== undefined) caches.set(testId, kept);
      }
      return kept;
    },
    settle: async (settlement) => {
      // Each key at once: a store stalled on one holds up no other.
      const settled = await Promise.allSettled([...caches.values()].map((kept) => settleStagedTraces(kept, settlement)));
      const failed = settled.find((result) => result.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
    },
  };
}

/**
 * An agent over `runtime` whose `act` replays from the cache of its
 * `cacheKey`, or of every other call. Made per call, so a program naming a
 * key per request keeps no agent per key.
 */
export function keyedAgent(runtime: AgentContext, caches: Pick<KeyedCaches, 'cacheFor'>): Agent {
  const over = (cacheKey: string | undefined): Agent => {
    const cache = caches.cacheFor(cacheKey);
    return createAgentFixture(cache === undefined ? runtime : { ...runtime, cache });
  };
  const live = over(undefined);
  return {
    act: (instruction, options) => {
      if (options === undefined) return live.act(instruction);
      // Checked before `cacheKey` is taken off: an array or a string would otherwise become `{}`, which `act` takes.
      if (!isPlainObject(options)) return Promise.reject(new TestError('INVALID_ARGUMENT', 'agent.act options must be a plain object'));
      const { cacheKey, ...rest } = options;
      if (cacheKey === undefined) return live.act(instruction, rest);
      if (typeof cacheKey !== 'string' || cacheKey.trim() === '') return Promise.reject(new TestError('INVALID_ARGUMENT', 'act cacheKey must be a non-empty string'));
      return over(cacheKey).act(instruction, rest);
    },
    assert: (assertion, options) => live.assert(assertion, options),
    waitFor: (condition, options) => live.waitFor(condition, options),
    extract: (instruction, options) => live.extract(instruction, options),
  };
}

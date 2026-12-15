/** One replay cache per context. All use the same report's step indexes for verification. */

import { createAgentCacheContext, settleStagedTraces, type AgentCacheContext, type AttemptSettlement, type CacheWrite } from '@e2e-dev/core/lib/cache/context';

/** What keys the attempt's recordings: `createAgentCacheContext`'s options, but for the context's name. */
type AttemptCacheIdentity = Omit<Parameters<typeof createAgentCacheContext>[0], 'actor'>;

export class ContextRecordings {
  private readonly held: AgentCacheContext[] = [];

  constructor(private readonly identity: AttemptCacheIdentity) {}

  /** The primary context has no key. A reopened name gets a new key. */
  cache(key?: string, target = this.identity.target): AgentCacheContext | undefined {
    const cache = createAgentCacheContext({ ...this.identity, target, actor: key });
    if (cache !== undefined) this.held.push(cache);
    return cache;
  }

  /**
   * Settles what every context's agent steps recorded, by how the attempt
   * ended. Returns what became of each recording, by its step's index. Call it once the contexts are closed; `settlement` is
   * undefined for an interrupted attempt.
   */
  async settle(settlement: AttemptSettlement | undefined): Promise<ReadonlyMap<number, CacheWrite>> {
    const writes = new Map<number, CacheWrite>();
    for (const cache of this.held) {
      for (const [index, write] of await settleStagedTraces(cache, settlement)) writes.set(index, write);
    }
    return writes;
  }
}

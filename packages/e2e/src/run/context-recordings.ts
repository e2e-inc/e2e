/** One replay cache per context. All use the same report's step indexes for verification. */

import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import { replayIdentity } from '@e2e-dev/core/lib/run/sessions';
import type { ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { createAgentCacheContext, settleStagedTraces, type AgentCacheContext, type AttemptSettlement, type CacheWrite } from '@e2e-dev/core/lib/cache/context';
import { isFailedStatus, type AttemptStatus } from './records.ts';

/** What keys the attempt's recordings: `createAgentCacheContext`'s options, but for the context's name. */
type AttemptCacheIdentity = Omit<Parameters<typeof createAgentCacheContext>[0], 'actor'>;

export class ContextRecordings {
  private readonly held: AgentCacheContext[] = [];

  constructor(private readonly identity: AttemptCacheIdentity) {}

  /** A cross-target client keeps the destination visible, with the parent in its cache key. */
  cache(key?: string, destination?: ResolvedTarget, overrides?: object): AgentCacheContext | undefined {
    const parent = this.identity.target;
    const resolved = destination ? replayIdentity(destination, overrides) : parent;
    const target = resolved.targetId === parent.targetId ? resolved : {
      ...resolved,
      appIdentity: canonicalDigest({
        parent: { targetId: parent.targetId, appIdentity: parent.appIdentity },
        destination: resolved.appIdentity,
      }),
    };
    const cache = createAgentCacheContext({ ...this.identity, target, actor: key });
    if (cache !== undefined) this.held.push(cache);
    return cache;
  }

  /** Settle every context after the final verdict, retaining the first failure's verification boundary. */
  async settle(outcome: {
    status: AttemptStatus;
    lastVerifiedStepIndex: number;
    lastVerifiedAtFailure: number | undefined;
    implicatesUnconfirmed: boolean;
  }): Promise<ReadonlyMap<number, CacheWrite>> {
    // A marked test can fail despite a clean body, or pass despite a real failure.
    // Neither may replace a recording. An interrupt leaves the cache untouched.
    const { status, lastVerifiedAtFailure } = outcome;
    const settlement: AttemptSettlement | undefined = status === 'interrupted' ? undefined : {
      failed: lastVerifiedAtFailure !== undefined || isFailedStatus(status),
      lastVerifiedStepIndex: lastVerifiedAtFailure ?? outcome.lastVerifiedStepIndex,
      implicatesUnconfirmed: lastVerifiedAtFailure === undefined || outcome.implicatesUnconfirmed,
    };
    const writes = new Map<number, CacheWrite>();
    for (const cache of this.held) {
      for (const [index, write] of await settleStagedTraces(cache, settlement)) writes.set(index, write);
    }
    return writes;
  }
}

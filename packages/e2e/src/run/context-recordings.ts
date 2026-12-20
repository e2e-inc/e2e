import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import { replayIdentity } from '@e2e-dev/core/lib/run/sessions';
import type { ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { createAgentCacheContext, settleStagedTraces, type AgentCacheContext, type AttemptSettlement, type CacheWrite } from '@e2e-dev/core/lib/cache/context';
import { isFailedStatus, type AttemptRecord, type AttemptStatus } from './records.ts';

type AttemptCacheIdentity = Omit<Parameters<typeof createAgentCacheContext>[0], 'actor'>;

export class ContextRecordings {
  private readonly held: AgentCacheContext[] = [];

  constructor(private readonly identity: AttemptCacheIdentity) {}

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

  async settle(outcome: {
    status: AttemptStatus;
    lastVerifiedStepIndex: number;
    lastVerifiedAtFailure: number | undefined;
    implicatesUnconfirmed: boolean;
    steps?: AttemptRecord['steps'];
  }, cleanup?: AttemptRecord['cleanup']): Promise<void> {
    const { status, lastVerifiedAtFailure } = outcome;
    const settlement: AttemptSettlement | undefined = status === 'interrupted' ? undefined : {
      failed: lastVerifiedAtFailure !== undefined || isFailedStatus(status) || cleanup === 'failed',
      lastVerifiedStepIndex: lastVerifiedAtFailure ?? outcome.lastVerifiedStepIndex,
      implicatesUnconfirmed: lastVerifiedAtFailure === undefined || outcome.implicatesUnconfirmed,
    };
    const writes = new Map<number, CacheWrite>();
    for (const cache of this.held) {
      for (const [index, write] of await settleStagedTraces(cache, settlement)) writes.set(index, write);
    }
    for (const step of outcome.steps ?? []) {
      const write = writes.get(step.index);
      if (step.cache !== undefined && write !== undefined) step.cache.write = write;
    }
  }
}

import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import { replayIdentity } from '@e2e-dev/core/lib/run/sessions';
import type { ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { createAgentCacheContext, settleStagedTraces, type AgentCacheContext, type AttemptSettlement, type CacheWrite, type SurvivedFailure } from '@e2e-dev/core/lib/cache/context';
import { isFailedStatus, type AttemptRecord, type AttemptStatus } from './records.ts';

type AttemptCacheIdentity = Omit<Parameters<typeof createAgentCacheContext>[0], 'actor'>;

function reportWrites(steps: AttemptRecord['steps'], writes: ReadonlyMap<number, CacheWrite>): void {
  if (writes.size === 0) return;
  for (const step of steps) {
    const write = writes.get(step.index);
    if (step.cache !== undefined && write !== undefined) step.cache.write = write;
  }
}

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

  reportDecisions(steps: AttemptRecord['steps']): void {
    const writes = new Map<number, CacheWrite>();
    for (const cache of this.held) {
      for (const entry of cache.staged) {
        if (entry.kind === 'decided') writes.set(entry.step.index, entry.outcome);
      }
    }
    reportWrites(steps, writes);
  }

  async settle(outcome: {
    status: AttemptStatus;
    signal: AbortSignal;
    lastVerifiedStepIndex: number;
    lastVerifiedAtFailure: number | undefined;
    implicatesUnconfirmed: boolean;
    survived: readonly SurvivedFailure[];
    steps?: AttemptRecord['steps'];
  }, cleanup?: AttemptRecord['cleanup']): Promise<void> {
    const { status, lastVerifiedAtFailure } = outcome;
    const settlement: AttemptSettlement | undefined = status === 'interrupted' ? undefined : {
      signal: outcome.signal,
      passed: status === 'passed' && lastVerifiedAtFailure === undefined,
      failed: isFailedStatus(status) || cleanup === 'failed',
      lastVerifiedStepIndex: lastVerifiedAtFailure ?? outcome.lastVerifiedStepIndex,
      implicatesUnconfirmed: lastVerifiedAtFailure === undefined || outcome.implicatesUnconfirmed,
      survived: outcome.survived,
    };
    const writes = new Map<number, CacheWrite>();
    for (const cache of this.held) {
      for (const [index, write] of await settleStagedTraces(cache, settlement)) writes.set(index, write);
    }
    if (outcome.steps !== undefined) reportWrites(outcome.steps, writes);
  }
}

import type { CacheStrictSource, ResolvedCacheConfig } from '../config/resolve.ts';
import { errorMessage } from '../internal/errors.ts';
import { displayPath, insideProjectRoot } from '../internal/paths.ts';
import type { JsonValue } from '../types.ts';
import {
  buildReplayKey,
  callDigest,
  callSignature,
  createCallIndexer,
  keyFingerprint,
  replayKeyHash,
  type CacheAgentIdentity,
  type CacheTargetIdentity,
  type ReplayKind,
} from './identity.ts';
import type { KeyContext } from './provenance.ts';
import type { StoredRecordings } from './rekeyed.ts';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES, type CacheStore } from './store.ts';

export interface RecordedStep {
  readonly index: number;
  firstCheck: number;
  completionOrder: number;
  readonly reportWriteFailure?: (detail: string) => void;
}

/**
 * What became of a step's recording. `saved`: written for the next run.
 * `kept`: the entry it replayed, or one holding the same code, stays as it
 * is. `unconfirmed`: withheld because the attempt failed before confirmation.
 * `evicted`: the entry was deleted, since it replayed into a failure or no
 * longer reached its outcome. `superseded`: another worker changed the entry
 * after this step read it, so this step changed nothing. `not-recorded`: the
 * step passed but its code cannot be replayed on its own. `not-written`:
 * confirmed, but the store did not write it.
 */
export type CacheWrite = 'saved' | 'kept' | 'unconfirmed' | 'evicted' | 'superseded' | 'not-recorded' | 'not-written';

export type AttemptEvidence = 'confirmed' | 'implicated' | 'open';

export interface StagedReplay {
  readonly step: Readonly<RecordedStep>;
  readonly settle: (evidence: AttemptEvidence) => Promise<CacheWrite | undefined>;
}

export interface ClaimedKey {
  readonly key: string;
  readonly call: string;
  readonly callIn: (testId: string) => string;
  readonly context: KeyContext;
  readonly testId: string;
  readonly targetId: string;
}

export interface AgentCacheContext {
  readonly mode: 'read-only' | 'read-write';
  readonly store: CacheStore;
  readonly replayEligible: boolean;
  readonly strict: false | { readonly advice: string; readonly recordAdvice: string };
  readonly recordings?: StoredRecordings | undefined;
  claimKey(
    kind: ReplayKind,
    instruction: string,
    params: Readonly<Record<string, JsonValue>> | undefined,
    agent: CacheAgentIdentity,
  ): ClaimedKey;
  readonly staged: StagedReplay[];
  settledAlerts?: readonly string[];
}

export interface AttemptSettlement {
  readonly passed?: boolean;
  readonly lastVerifiedStepIndex: number;
  readonly implicatesUnconfirmed: boolean;
  readonly survived?: readonly SurvivedFailure[];
}

export interface SurvivedFailure {
  readonly lastVerifiedStepIndex: number;
  readonly completedAgents: number;
  readonly failedStepIndex: number;
  readonly implicates: boolean;
}

function recordingFailure(step: Readonly<RecordedStep>, failures: readonly SurvivedFailure[]): SurvivedFailure | undefined {
  let outage: SurvivedFailure | undefined;
  for (const failure of failures) {
    const unchecked = step.completionOrder <= failure.completedAgents && step.firstCheck > failure.lastVerifiedStepIndex;
    if (step.index !== failure.failedStepIndex && !unchecked) continue;
    if (failure.implicates) return failure;
    outage = failure;
  }
  return outage;
}

function evidenceFor(step: Readonly<RecordedStep>, settlement: AttemptSettlement): AttemptEvidence {
  const failure = settlement.survived && recordingFailure(step, settlement.survived);
  const checked = Number.isFinite(step.firstCheck) && (settlement.passed === true || step.firstCheck <= settlement.lastVerifiedStepIndex);
  if (failure === undefined && checked) return 'confirmed';
  return failure?.implicates ?? settlement.implicatesUnconfirmed ? 'implicated' : 'open';
}

export async function settleStagedReplays(
  context: AgentCacheContext,
  settlement: AttemptSettlement | undefined,
): Promise<ReadonlyMap<number, CacheWrite>> {
  const outcomes = new Map<number, CacheWrite>();
  const staged = context.staged.splice(0);
  if (settlement === undefined || context.mode !== 'read-write') return outcomes;
  for (const { step, settle } of staged) {
    const evidence = evidenceFor(step, settlement);
    try {
      const write = await settle(evidence);
      if (write !== undefined) outcomes.set(step.index, write);
    } catch (cause) {
      step.reportWriteFailure?.(errorMessage(cause));
      outcomes.set(step.index, evidence === 'confirmed' ? 'not-written' : 'unconfirmed');
    }
  }
  return outcomes;
}

export function createAgentCacheContext(options: {
  readonly cache: ResolvedCacheConfig;
  readonly projectRoot: string;
  readonly projectId: string;
  readonly testId: string;
  readonly target: CacheTargetIdentity;
  readonly replay?: boolean;
  readonly recordings?: StoredRecordings | undefined;
  readonly actor?: string | undefined;
}): AgentCacheContext | undefined {
  if (options.cache.mode === 'off') return undefined;
  const strict = options.cache.strict !== false;
  const mode = strict || options.cache.store?.writable === false ? 'read-only' : options.cache.mode;
  const store =
    options.cache.store ??
    new FileCacheStore({
      directory: options.cache.dir,
      maxBytes: MAX_CACHE_WIRE_BYTES,
      writable: mode === 'read-write',
    });
  let previousKey: string | undefined;
  const nextCallIndex = createCallIndexer();
  return {
    mode,
    store,
    replayEligible: strict || options.replay !== false,
    strict:
      options.cache.strict === false
        ? false
        : {
            advice: recordingAdvice(options.cache, options.cache.strict, options.projectRoot, 'stale'),
            recordAdvice: recordingAdvice(options.cache, options.cache.strict, options.projectRoot, 'missing'),
          },
    recordings: options.recordings,
    claimKey: (kind, instruction, params, agent) => {
      const signature = callSignature(kind, instruction, params);
      const parts = buildReplayKey({
        projectId: options.projectId,
        testId: options.testId,
        target: options.target,
        signature,
        callIndex: nextCallIndex(agent, signature),
        agent,
        actor: options.actor,
      });
      const key = replayKeyHash(parts, previousKey);
      if (kind === 'act') previousKey = key;
      options.recordings?.claim(key);
      return {
        key,
        call: callDigest(parts),
        callIn: (testId) => callDigest({ ...parts, testId }),
        context: keyFingerprint(parts),
        testId: options.testId,
        targetId: options.target.targetId,
      };
    },
    staged: [],
  };
}

function recordingAdvice(cache: ResolvedCacheConfig, source: CacheStrictSource, projectRoot: string, recording: 'stale' | 'missing'): string {
  const off = [
    ...(source.flag ? ['without --strict-cache'] : []),
    ...(source.config ? ['with cache.strict set to false'] : []),
  ].join(' and ');
  const run = `${recording === 'stale' ? 're-record' : 'record'} it with a read-write run ${off}`;
  if (cache.store !== undefined) return `${run}; the run writes the new entry to the configured cache.store`;
  const where = displayPath(projectRoot, cache.dir);
  return insideProjectRoot(projectRoot, cache.dir)
    ? `${run} and commit the ${recording === 'stale' ? 'changed' : 'new'} entry under ${where}`
    : `${run}; the run writes the new entry under ${where}`;
}

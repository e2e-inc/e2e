import { canonicalDigest, sha256Hex } from '../internal/ids.ts';
import type { JsonValue } from '../types.ts';
import { KEY_CONTEXT_FIELDS, type KeyContext } from './provenance.ts';
import { REPLAY_FORMAT } from './replay-file.ts';

export type ReplayKind = 'act' | 'extract';

const REPLAY_POLICY_VERSION = 'code-1';

interface ReplayKey extends KeyContext {
  readonly testId: string;
  readonly targetId: string;
  readonly kind: ReplayKind;
  readonly callIndex: number;
  readonly instructionDigest: string;
  readonly paramsDigest: string;
  readonly agent: string;
  readonly actor?: string;
}

export interface CacheAgentIdentity {
  readonly name: string;
  readonly context: string | undefined;
}

export interface CacheTargetIdentity {
  readonly targetId: string;
  readonly platform: string;
  readonly engineName: string;
  readonly appIdentity: string;
}

export function normalizeInstruction(instruction: string): string {
  return instruction.replace(/\r\n?/gu, '\n').normalize('NFC').trim();
}

export interface CallSignature {
  readonly kind: ReplayKind;
  readonly instructionDigest: string;
  readonly paramsDigest: string;
}

export function callSignature(
  kind: ReplayKind,
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
): CallSignature {
  return { kind, instructionDigest: sha256Hex(normalizeInstruction(instruction)), paramsDigest: canonicalDigest(params ?? {}) };
}

export function createCallIndexer(): (agent: CacheAgentIdentity, signature: CallSignature) => number {
  const seen = new Map<string, number>();
  return (agent, { kind, instructionDigest, paramsDigest }) => {
    const mapKey = JSON.stringify([agent.name, agent.context ?? '', kind, instructionDigest, paramsDigest]);
    const count = seen.get(mapKey) ?? 0;
    seen.set(mapKey, count + 1);
    return count;
  };
}

export function buildReplayKey(parts: {
  readonly projectId: string;
  readonly testId: string;
  readonly target: CacheTargetIdentity;
  readonly signature: CallSignature;
  readonly callIndex: number;
  readonly agent: CacheAgentIdentity;
  readonly actor?: string | undefined;
}): ReplayKey {
  return {
    cacheSchema: REPLAY_FORMAT,
    policyVersion: REPLAY_POLICY_VERSION,
    project: sha256Hex(parts.projectId),
    platform: parts.target.platform,
    engineName: parts.target.engineName,
    appIdentity: parts.target.appIdentity,
    agentContextDigest: sha256Hex(parts.agent.context ?? ''),
    testId: parts.testId,
    targetId: parts.target.targetId,
    kind: parts.signature.kind,
    callIndex: parts.callIndex,
    instructionDigest: parts.signature.instructionDigest,
    paramsDigest: parts.signature.paramsDigest,
    agent: parts.agent.name,
    ...(parts.actor === undefined ? {} : { actor: parts.actor }),
  };
}

export function replayKeyHash(key: ReplayKey, previousKey: string | undefined): string {
  return canonicalDigest(previousKey === undefined ? key : { ...key, previousKey });
}

export function callDigest(key: ReplayKey): string {
  const { testId, targetId, kind, callIndex, instructionDigest, paramsDigest, agent, actor } = key;
  return canonicalDigest([testId, targetId, kind, callIndex, instructionDigest, paramsDigest, agent, actor ?? null]);
}

export function keyFingerprint(key: KeyContext): KeyContext {
  return Object.fromEntries(KEY_CONTEXT_FIELDS.map((field) => [field, sha256Hex(key[field]).slice(0, 8)])) as KeyContext;
}

const KEY_CONTEXT_WORDS: Readonly<Record<keyof KeyContext, string>> = {
  cacheSchema: 'the cache format',
  policyVersion: 'the replay policy',
  project: 'the projectId',
  platform: 'the platform',
  engineName: 'the engine',
  appIdentity: "the app identity (the target's, else the engine's) or environment",
  agentContextDigest: "the agent's context (its context, or the test's agentContext)",
};

export function keyContextChanges(recorded: KeyContext, now: KeyContext): string[] {
  return KEY_CONTEXT_FIELDS.filter((field) => recorded[field] !== now[field]).map((field) => KEY_CONTEXT_WORDS[field]);
}

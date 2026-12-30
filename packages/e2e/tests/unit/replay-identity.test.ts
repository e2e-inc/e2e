import { describe, expect, it } from 'vitest';
import {
  buildReplayKey,
  createCallIndexer,
  keyContextChanges,
  keyFingerprint,
  normalizeInstruction,
  replayKeyHash,
  callSignature,
  type CacheTargetIdentity,
} from '@e2e-dev/core/lib/cache/identity';

const target: CacheTargetIdentity = {
  targetId: 'web',
  platform: 'web',
  engineName: 'playwright',
  appIdentity: 'a'.repeat(64),
};

const digest = (instruction: string) => callSignature('act', instruction, undefined).instructionDigest;
const paramsDigest = (params: Parameters<typeof callSignature>[2]) => callSignature('act', '', params).paramsDigest;

const parts = {
  projectId: 'billing-app',
  testId: 'billing upgrade',
  target,
  signature: callSignature('act', 'open billing', undefined),
  callIndex: 0,
  agent: { name: 'default', context: 'The billing period is Monthly.' },
};

describe('instruction identity', () => {
  it('normalizes line endings, NFC, and outer whitespace only', () => {
    expect(normalizeInstruction('  open billing\r\n')).toBe('open billing');
    expect(digest('open  billing')).not.toBe(digest('open billing'));
    expect(digest('café')).toBe(digest('café'));
  });
});

describe('params identity', () => {
  it('digests missing params as the empty object, independent of key order', () => {
    expect(paramsDigest(undefined)).toBe(paramsDigest({}));
    expect(paramsDigest({ a: 1, b: 2 })).toBe(paramsDigest({ b: 2, a: 1 }));
    expect(paramsDigest({ a: 1 })).not.toBe(paramsDigest({ a: 2 }));
  });
});

describe('createCallIndexer', () => {
  it('counts occurrences per signature, not per attempt', () => {
    const indexFor = createCallIndexer();
    const index = (signature: Parameters<typeof indexFor>[1]) => indexFor({ name: 'default', context: undefined }, signature);
    const open = callSignature('act', 'open billing', undefined);
    const upgrade = callSignature('act', 'upgrade the plan', undefined);
    expect(index(open)).toBe(0);
    expect(index(upgrade)).toBe(0);
    expect(index(open)).toBe(1);
    expect(index(callSignature('act', 'open billing', { fast: true }))).toBe(0);
    expect(index(upgrade)).toBe(1);
  });
});

describe('replayKeyHash', () => {
  const hashOf = (of: Parameters<typeof buildReplayKey>[0]) => replayKeyHash(buildReplayKey(of), undefined);

  it('is stable for identical parts', () => {
    const hash = hashOf(parts);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hashOf({ ...parts, target: { ...target } })).toBe(hash);
  });

  it.each([
    ['instruction', { signature: callSignature('act', 'close billing', undefined) }],
    ['params', { signature: callSignature('act', 'open billing', { fast: true }) }],
    ['call index', { callIndex: 1 }],
    ['test', { testId: 'other test' }],
    ['target', { target: { ...target, targetId: 'web-b' } }],
    ['engine name', { target: { ...target, engineName: 'other' } }],
    ['project', { projectId: 'other-app' }],
    ['kind', { signature: callSignature('extract', 'open billing', undefined) }],
    ['agent', { agent: { ...parts.agent, name: 'admin' } }],
    ['agent context', { agent: { ...parts.agent, context: 'The billing period is Daily.' } }],
    ['agent context, to none', { agent: { name: 'default', context: undefined } }],
  ])('changes when the %s changes', (_label, override) => {
    const hash = hashOf(parts);
    expect(hashOf({ ...parts, ...override })).not.toBe(hash);
  });

  it('hashes a fixed key to the same value across releases', () => {
    expect(hashOf(parts)).toBe('c438993eb36196a698ddc8f2db58563a597dda1b04ca5e44aa9a3feb6743f657');
  });

  it('keys the agent context by digest, never by its text', () => {
    const key = buildReplayKey({ ...parts, agent: { name: 'buyer', context: 'Pay with <secret:card>.' } });
    expect(key.agent).toBe('buyer');
    expect(key.agentContextDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(key)).not.toContain('Pay with');
  });
});

describe('keyContextChanges', () => {
  const context = keyFingerprint(buildReplayKey(parts));

  it('names what changed since the recording', () => {
    expect(keyContextChanges({ ...context, engineName: 'mobile', appIdentity: 'other' }, context)).toEqual([
      'the engine',
      "the app identity (the target's, else the engine's) or environment",
    ]);
  });

  it('says nothing for the same context', () => {
    expect(keyContextChanges(context, context)).toEqual([]);
  });
});

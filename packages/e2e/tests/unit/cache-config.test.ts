import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAgentCacheContext, settleStagedReplays, type AttemptEvidence, type AttemptSettlement } from '@e2e-dev/core/lib/cache/context';
import { web } from '@e2e-dev/web/engine';
import { replayIdentity, targetIdentity } from '@e2e-dev/core/lib/run/sessions';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import type { CacheStore } from '@e2e-dev/core/lib/types';
import type { E2EConfig } from '../../src/run-types.ts';
import { stubEngine } from '../helpers/fake-engine.ts';

const ROOT = path.resolve('/tmp/e2e-cache-config-tests');
const BASE_ENV = {} as NodeJS.ProcessEnv;

function resolve(
  raw: Partial<E2EConfig>,
  env: NodeJS.ProcessEnv = BASE_ENV,
  cli: Parameters<typeof resolveConfig>[1]['cli'] = {},
) {
  return resolveConfig({ targets: [{ name: 'web', engine: stubEngine('web') }], ...raw }, { projectRoot: ROOT, env, cli });
}

const APP = {};

it('keys web replays by effective settings and keeps saved storage independent of the profile', () => {
  const profile = { viewport: { width: 390, height: 844 }, locale: 'pl-PL', timezoneId: 'Europe/Warsaw' };
  const app = { url: 'https://shop.test' };
  const target = (engine: ReturnType<typeof web>) => resolve({ targets: [{ engine }] }).targets[0]!;
  const base = target(web({ app }));
  const narrow = target(web({ ...profile, app }));
  const key = replayIdentity(narrow);
  expect(replayIdentity(base, profile)).toEqual(key);
  expect(replayIdentity(base, { dedicatedProcess: true })).toEqual(replayIdentity(base));
  expect(replayIdentity(target(web({ ...profile, dedicatedProcess: true, app })))).toEqual(key);
  expect(replayIdentity(narrow, {})).toEqual(key);
  expect(replayIdentity(base, { viewport: { width: 1280, height: 720 } })).toEqual(replayIdentity(base));
  for (const change of [{ viewport: { width: 1280, height: 844 } }, { locale: 'de-DE' }, { timezoneId: 'UTC' }]) {
    expect(replayIdentity(narrow, change)).not.toEqual(key);
  }
  expect(targetIdentity(narrow)).toEqual(targetIdentity(base));
});

it('rejects non-JSON replay profiles instead of silently sharing the default recordings', () => {
  const target = resolve({ targets: [{ engine: web({ app: { url: 'https://shop.test' } }) }] }).targets[0]!;
  const engine = { ...target.engine, replayProfile: () => new Map([['locale', 'de-DE']]) };
  expect(() => replayIdentity({ ...target, engine })).toThrow(/replayProfile.*JSON-safe/u);
});

function memoryStore(): CacheStore {
  return { writable: true, read: async () => ({ status: 'miss' }), write: async () => true };
}

describe('cache config resolution', () => {
  it('defaults to read-write under .e2e/cache, honors config mode/dir, and lets --no-cache win over config and CI', () => {
    const resolved = resolve(APP).cache;
    expect(resolved.mode).toBe('read-write');
    expect(resolved.store).toBeUndefined();
    expect(resolved.dir).toBe(path.join(ROOT, '.e2e', 'cache'));
    expect(resolve({ ...APP, cache: { dir: 'shared' } }).cache.dir).toBe(path.join(ROOT, 'shared'));
    expect(resolve({ ...APP, cache: { mode: 'read-only' } }).cache.mode).toBe('read-only');
    expect(resolve({ ...APP, cache: { mode: 'off' } }).cache.mode).toBe('off');
    expect(resolve({ ...APP, cache: 'read-write' }, BASE_ENV, { cache: 'off' }).cache.mode).toBe('off');
    expect(resolve(APP, { ...BASE_ENV, CI: '1' }, { cache: 'off' }).cache.mode).toBe('off');
  });

  it('resolves directory precedence (--cache-dir > E2E_CACHE_DIR > cache.dir), keeps mode independent, and expands leading ~', () => {
    const configured = { ...APP, cache: { mode: 'read-only' as const, dir: 'configured' } };
    const env = { ...BASE_ENV, E2E_CACHE_DIR: '../shared/e2e' };
    expect(resolve(configured, env, { cacheDir: '/abs/flag' }).cache.dir).toBe(path.resolve('/abs/flag'));
    expect(resolve(configured, env).cache).toMatchObject({ mode: 'read-only', dir: path.resolve(ROOT, '../shared/e2e') });
    expect(resolve(configured, { ...BASE_ENV, E2E_CACHE_DIR: ' ' }).cache.dir).toBe(path.join(ROOT, 'configured'));
    expect(resolve(APP, env, { cache: 'off', cacheDir: 'flag' }).cache).toMatchObject({ mode: 'off', dir: path.join(ROOT, 'flag') });
    expect(resolve(APP, { ...env, CI: '1' }).cache.mode).toBe('read-only');
    expect(resolve(APP, { ...BASE_ENV, E2E_CACHE_DIR: '~/x' }).cache.dir).toBe(path.join(os.homedir(), 'x'));
    expect(resolve(APP, BASE_ENV, { cacheDir: '~' }).cache.dir).toBe(os.homedir());
    expect(resolve(APP, BASE_ENV, { cacheDir: '~x' }).cache.dir).toBe(path.join(ROOT, '~x'));
  });

  it('refuses --cache-dir beside cache.store, ignores E2E_CACHE_DIR there, and rejects blank or output-overlapping dirs', () => {
    const stored = { cache: { store: memoryStore() } };
    expect(() => resolve(stored, BASE_ENV, { cacheDir: 'shared' })).toThrow(
      '--cache-dir names a file store directory, but cache.store replaces the file store; drop one',
    );
    expect(resolve(stored, { ...BASE_ENV, E2E_CACHE_DIR: '.e2e' }).cache).toMatchObject({ store: stored.cache.store, dir: path.join(ROOT, '.e2e', 'cache') });
    expect(() => resolve(APP, BASE_ENV, { cacheDir: ' ' })).toThrow('--cache-dir must be a non-empty path');
    expect(() => resolve(APP, { ...BASE_ENV, E2E_CACHE_DIR: '.e2e' })).toThrow('output ".e2e" (the default) is the cache directory .e2e or inside it');
    expect(() => resolve(APP, BASE_ENV, { cacheDir: '.e2e/results/cache' })).toThrow(
      'output ".e2e" (the default) would hold --cache-dir .e2e/results/cache under results/, which the run owns; move --cache-dir or the output',
    );
  });

  it('demotes only an unset mode in CI, with a custom store too, and honors explicit modes', () => {
    const ci = { ...BASE_ENV, CI: '1' };
    const store = memoryStore();
    expect(resolve(APP, ci).cache.mode).toBe('read-only');
    expect(resolve({ ...APP, cache: { dir: 'shared' } }, ci).cache.mode).toBe('read-only');
    expect(resolve({ ...APP, cache: { store } }, ci).cache).toMatchObject({ mode: 'read-only', store });
    expect(resolve({ ...APP, cache: 'off' }, ci).cache.mode).toBe('off');
    expect(resolve({ ...APP, cache: 'read-write' }, ci).cache.mode).toBe('read-write');
    expect(resolve({ ...APP, cache: { mode: 'read-write' } }, ci).cache.mode).toBe('read-write');
    expect(resolve({ ...APP, cache: { mode: 'read-write', store } }, ci).cache).toMatchObject({ mode: 'read-write', store });
  });

  it('tracks strict sources and rejects strict with cache off unless overridden by --no-cache', () => {
    expect(resolve(APP).cache.strict).toBe(false);
    expect(resolve({ cache: { strict: true } }).cache).toMatchObject({ mode: 'read-write', strict: { config: true, flag: false } });
    expect(resolve({ cache: 'read-only' }, BASE_ENV, { cacheStrict: true }).cache).toMatchObject({ mode: 'read-only', strict: { config: false, flag: true } });
    expect(() => resolve({ cache: { mode: 'off', strict: true } })).toThrow("cache.strict replays recordings, so it needs the replay cache: cache mode is 'off'");
    expect(() => resolve({ cache: 'off' }, BASE_ENV, { cacheStrict: true })).toThrow("--strict-cache replays recordings, so it needs the replay cache: cache mode is 'off'");
    expect(() => resolve({}, BASE_ENV, { cacheStrict: true, cache: 'off' })).toThrow('--strict-cache replays recordings, so it needs the replay cache: drop --no-cache');
    expect(resolve({ cache: { strict: true } }, BASE_ENV, { cache: 'off' }).cache.mode).toBe('off');
  });

  it('rejects unknown modes, unknown keys, non-boolean strict, and non-store store values', () => {
    expect(() => resolve({ ...APP, cache: 'aggressive' as never })).toThrow(/cache mode/);
    expect(() => resolve({ ...APP, cache: { mode: 'off', ttl: 5 } as never })).toThrow(/unknown cache config key "ttl"/);
    expect(() => resolve({ cache: { strict: 'yes' as unknown as boolean } })).toThrow(/cache\.strict must be a boolean/);
    expect(() => resolve({ ...APP, cache: { store: { read: true } } as never })).toThrow(/cache.store must implement CacheStore/);
  });
});

describe('REPLAY_STALE advice', () => {
  const TARGET = {
    targetId: 'web',
    platform: 'web',
    engineName: 'playwright',
    appIdentity: 'a'.repeat(64),
  } as const;
  const adviceFor = (raw: Partial<E2EConfig>, cli: Parameters<typeof resolveConfig>[1]['cli'] = {}) => {
    const config = resolve(raw, BASE_ENV, cli);
    const context = createAgentCacheContext({
      cache: config.cache, projectRoot: config.projectRoot, projectId: 'p', testId: 't', target: TARGET,
    });
    return context?.strict === false || context?.strict === undefined ? undefined : context.strict.advice;
  };

  it('adapts strict advice to project-relative dirs, external dirs, and custom stores', () => {
    const relative = adviceFor({ cache: { strict: true, dir: 'recordings/replays' } }, { cacheStrict: true });
    expect(relative).toContain('without --strict-cache');
    expect(relative).toContain('with cache.strict set to false');
    expect(relative).toMatch(/commit .* under recordings\/replays$/u);

    const dir = path.resolve('/shared/e2e').split(path.sep).join('/');
    const external = adviceFor({}, { cacheStrict: true, cacheDir: dir });
    expect(external).toContain(dir);
    expect(external).not.toContain('commit');

    expect(adviceFor({ cache: { strict: true, store: memoryStore() } })).toContain('configured cache.store');
  });
});

const contextWith = (store: CacheStore) => createAgentCacheContext({
  cache: { mode: 'read-write', store, dir: '/unused', strict: false },
  projectRoot: ROOT,
  projectId: 'p',
  testId: 't',
  target: { targetId: 'web', platform: 'web', engineName: 'playwright', appIdentity: 'a'.repeat(64) },
})!;

describe('settleStagedReplays', () => {
  async function evidenceOf(settlement: AttemptSettlement, steps: readonly number[]) {
    const context = contextWith(memoryStore());
    const seen: [number, AttemptEvidence][] = [];
    for (const index of steps) {
      context.staged.push({
        step: { index, firstCheck: index + 1, completionOrder: index + 1 },
        settle: async (evidence) => {
          seen.push([index, evidence]);
          return 'kept';
        },
      });
    }
    await settleStagedReplays(context, settlement);
    expect(context.staged).toEqual([]);
    return Object.fromEntries(seen);
  }

  it('confirms only what a later passing check covered, and blames the rest only for a failure that implicates it', async () => {
    expect(await evidenceOf({ lastVerifiedStepIndex: 2, implicatesUnconfirmed: true }, [1, 3])).toEqual({ 1: 'confirmed', 3: 'implicated' });
    expect(await evidenceOf({ lastVerifiedStepIndex: 2, implicatesUnconfirmed: false }, [1, 3])).toEqual({ 1: 'confirmed', 3: 'open' });
    expect(await evidenceOf({ lastVerifiedStepIndex: -1, implicatesUnconfirmed: true, passed: true }, [1])).toEqual({ 1: 'confirmed' });
  });

  it('reports a store that rejects without failing the steps beside it', async () => {
    const context = contextWith(memoryStore());
    const failures: string[] = [];
    const step = (index: number) => ({ index, firstCheck: index + 1, completionOrder: index + 1, reportWriteFailure: (detail: string) => void failures.push(detail) });
    context.staged.push({ step: step(1), settle: () => Promise.reject(new Error('store unavailable')) });
    context.staged.push({ step: step(2), settle: () => Promise.resolve('saved') });
    context.staged.push({ step: step(5), settle: () => Promise.reject(new Error('store unavailable')) });

    const writes = await settleStagedReplays(context, { lastVerifiedStepIndex: 3, implicatesUnconfirmed: true });

    expect([...writes]).toEqual([[1, 'not-written'], [2, 'saved'], [5, 'unconfirmed']]);
    expect(failures).toEqual(['store unavailable', 'store unavailable']);
  });
});

describe('claimed keys', () => {
  it('invalidates later acts when an earlier prompt or parameter changes', () => {
    const payment = (instruction: string, quantity: number) => {
      const context = contextWith(memoryStore());
      const agent = { name: 'buyer', context: undefined };
      context.claimKey('act', instruction, { quantity }, agent);
      context.claimKey('act', 'open cart', undefined, agent);
      return context.claimKey('act', 'pay', undefined, agent).key;
    };
    expect(payment('add mugs', 3)).toBe(payment('add mugs', 3));
    expect(payment('add mugs', 3)).not.toBe(payment('add mugs', 4));
    expect(payment('add mugs', 3)).not.toBe(payment('add books', 3));
  });

  it('claims keys isolated by agent, agent context, occurrence, and params', () => {
    const fresh = () => contextWith(memoryStore());
    const buyer = fresh().claimKey('act', 'approve the order', undefined, { name: 'buyer', context: undefined }).key;
    const admin = fresh().claimKey('act', 'approve the order', undefined, { name: 'admin', context: undefined }).key;
    const monthly = fresh().claimKey('act', 'approve the order', undefined, { name: 'buyer', context: 'Monthly' }).key;
    expect(buyer).toMatch(/^[a-f0-9]{64}$/);
    expect(new Set([buyer, admin, monthly]).size).toBe(3);
    expect(fresh().claimKey('act', 'approve the order', undefined, { name: 'buyer', context: undefined }).key).toBe(buyer);

    const shared = fresh();
    shared.claimKey('act', 'approve the order', undefined, { name: 'admin', context: undefined });
    const following = shared.claimKey('act', 'approve the order', undefined, { name: 'buyer', context: undefined });
    expect(following.key).not.toBe(buyer);

    const repeat = shared.claimKey('act', 'approve the order', undefined, { name: 'buyer', context: undefined }).key;
    const withParams = shared.claimKey('act', 'approve the order', { fast: true }, { name: 'buyer', context: undefined }).key;
    expect(repeat).not.toBe(buyer);
    expect(withParams).not.toBe(buyer);
  });
});

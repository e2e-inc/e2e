/**
 * `@e2e-dev/core` contexts from launch to close: cancellation before and
 * during opening, a close an abort listener joins, cache flushes under one
 * deadline, cleanup failures, the agents and secrets `launch` takes, and
 * the cache `createAgent` resolves.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgent, defineTool } from '@e2e-dev/core/agent';
import { launch, secrets, type CoreContext } from '@e2e-dev/core';
import { z } from 'zod';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { scripted, shop } from '../helpers/core-shop.ts';

// Non-literal, as engine-runtime.ts loads the engine module: a literal import shares Vite's inlined copy with the unit project, a WeakMap `launch` never wrote to.
const internalsModule = '@e2e-dev/core/lib/core/internals';
const { contextInternals } = (await import(internalsModule)) as typeof import('@e2e-dev/core/lib/core/internals');

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

describe('@e2e-dev/core launch lifecycle', { timeout: 60_000 }, () => {
  let dir = '';
  let launched: { close(): Promise<void> }[] = [];

  beforeEach(() => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'core-lifecycle-'));
    launched = [];
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const opened of launched) await opened.close().catch(() => undefined);
  });

  async function host<Engine extends Parameters<typeof launch>[0]>(engine: Engine, options: Parameters<typeof launch>[1] = {}): Promise<CoreContext<Engine>> {
    const opened = await launch(engine, { cwd: dir, ...options });
    launched.push(opened);
    return opened;
  }

  const recordings = (cacheDir: string): string[] =>
    existsSync(cacheDir) ? readdirSync(cacheDir, { recursive: true }).map(String).filter((file) => file.endsWith('.json')) : [];

  it('refuses an aborted signal with CANCELLED before the engine prepares, in launch() and create()', async () => {
    const fake = createFakeEngine({ preparedWorkers: 1 });
    await expect(launch(fake.engine, { cwd: dir, app: FAKE_APP, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.events).toEqual([]);
    const context = await host(fake.engine, { app: FAKE_APP });
    await expect(context.create({ signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ opens: 1 });
  });

  it('refuses create() on a context whose signal aborted, and closes one whose signal aborts while its members are built', async () => {
    const aborting = new AbortController();
    const fake = createFakeEngine({
      extend: () => (handle) => {
        if (handle.index === 2) aborting.abort();
        return {};
      },
    });
    const context = await host(fake.engine, { app: FAKE_APP });
    const cancelled = new AbortController();
    const sibling = await context.create({ signal: cancelled.signal });
    cancelled.abort();
    await expect(sibling.create()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ opens: 2 });
    await expect(context.create({ signal: aborting.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ opens: 3, closes: 1 });
  });

  it('joins the close an abort listener starts while the close cancels a running call', async () => {
    const opened: { context?: CoreContext; joined?: Promise<void> | undefined } = {};
    let locating = false;
    const fake = createFakeEngine({
      locate: (_expression, call) => new Promise((_resolve, reject) => {
        locating = true;
        call.signal.addEventListener('abort', () => {
          opened.joined = opened.context?.close();
          reject(call.signal.reason);
        }, { once: true });
      }),
    });
    const context = await host(fake.engine, { app: FAKE_APP });
    opened.context = context;
    const running = context.screen.getByRole('button', 'Send').tap().catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(locating).toBe(true));
    const closing = context.close();
    await closing;
    expect(await running).toMatchObject({ code: 'CANCELLED' });
    expect(opened.joined).toBe(closing);
    expect(fake.stats()).toMatchObject({ closes: 1, disposes: 1 });
  });

  it('starts every cache flush at once when a context closes, so a stalled store holds up no other', async () => {
    const context = await host(createFakeEngine().engine, { app: FAKE_APP });
    const started: string[] = [];
    const releases: (() => void)[] = [];
    // Each stands in for an agent's cache store that does not answer.
    for (const name of ['first', 'second']) {
      contextInternals(context).closers.push(() => {
        started.push(name);
        return new Promise<void>((resolve) => releases.push(resolve));
      });
    }
    const closing = context.close();
    await vi.waitFor(() => expect(started).toEqual(['first', 'second']));
    for (const release of releases) release();
    await closing;
  });

  it('reports a cleanup that failed after a sibling failed to open, when the first context closes', async () => {
    const fake = createFakeEngine({
      extend: () => (handle) => {
        if (handle.index === 1) throw new Error('members refused');
        return {};
      },
      onClose: (index) => {
        if (index === 1) throw new Error('the handle did not close');
      },
    });
    const context = await launch(fake.engine, { cwd: dir, app: FAKE_APP });
    await expect(context.create()).rejects.toThrow('members refused');
    const closed: unknown = await context.close().then(() => undefined, (cause: unknown) => cause);
    expect(closed).toBeInstanceOf(AggregateError);
    expect((closed as AggregateError).message).toContain('the handle did not close');
  });

  it('keeps a caught model failure to its call: the close succeeds and another agent still runs', async () => {
    const cacheless = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: {}, working: { executor: scripted() } } });
    await cacheless.app.open('/');
    await expect(cacheless.agent.act('checkout')).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    await expect(cacheless.agent.act('checkout', { agent: 'working' })).resolves.toBeDefined();
    await expect(cacheless.close()).resolves.toBeUndefined();
  });

  it('refuses act options that are not a plain object before it reads cacheKey off them', async () => {
    const context = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, agents: { default: { executor: scripted() } } });
    for (const options of [[], 'checkout', null]) {
      await expect(context.agent.act('checkout', options as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  it('refuses a tool factory in launch({ agents }), since a program starts no services for one to read', async () => {
    const lookup = defineTool({ inputSchema: z.object({}), execute: async () => 'found' }, { mutates: false });
    await expect(launch(createFakeEngine().engine, { cwd: dir, app: FAKE_APP, agents: { default: { tools: { lookup: () => lookup } } } as never })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('agents.default'),
    });
  });

  it('takes a secret provider, prefers a value it was given over E2E_SECRET_<NAME>, and names launch({ secrets }) for one it lacks', async () => {
    vi.stubEnv('E2E_SECRET_TOKEN', 'from-the-environment');
    vi.stubEnv('E2E_SECRET_PIN', 'pin-from-the-environment');
    const fields = ['Token', 'Key', 'Pin'].map((name) => ({ id: name.toLowerCase(), role: 'textbox', name, value: '' }));
    const fake = createFakeEngine({ scene: () => fields });
    // An entry left undefined still reads its E2E_SECRET_<NAME>, beside ones given in code.
    const context = await host(fake.engine, { app: FAKE_APP, secrets: { TOKEN: 'given-in-code', KEY: () => 'from-a-provider', PIN: undefined } });
    await context.app.open('/');
    await context.screen.getByLabel('Token').fill(secrets.get('TOKEN'));
    await context.screen.getByLabel('Key').fill(secrets.get('KEY'));
    await context.screen.getByLabel('Pin').fill(secrets.get('PIN'));
    expect(fake.callsOf(0, 'perform').map((call) => call.action).filter((action) => action?.kind === 'fill')).toMatchObject([
      { kind: 'fill', value: 'given-in-code' },
      { kind: 'fill', value: 'from-a-provider' },
      { kind: 'fill', value: 'pin-from-the-environment' },
    ]);
    await expect(context.screen.getByLabel('Token').fill(secrets.get('MISSING'))).rejects.toMatchObject({
      code: 'SECRET_UNAVAILABLE',
      message: expect.stringContaining('launch({ secrets })'),
    });
  });

  it('refuses a storage Blob that expires while the engine prepares', async () => {
    const expiring = createFakeEngine({ storage: true, storageExpiresAt: new Date(Date.now() + 1_000).toISOString() });
    const storage = await (await host(expiring.engine, { app: FAKE_APP })).storage.get();
    const slow = createFakeEngine({ storage: true, preparedWorkers: 1, onPrepare: () => new Promise((resolve) => setTimeout(resolve, 1_500)) });
    await expect(launch(slow.engine, { cwd: dir, app: FAKE_APP, storage })).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
  });

  describe('createAgent cache', () => {
    const checkout = async (agent: ReturnType<typeof createAgent>, session: CoreContext, cacheKey?: string) => {
      const result = await agent.act('checkout with the coupon', cacheKey === undefined ? undefined : { cacheKey });
      // A check after the step confirms its recording.
      await session.screen.getByRole('status', 'Paid').waitFor();
      return result.cache?.mode;
    };

    it('records unkeyed calls of two agents configured apart under names of their own, and keyed calls under the key', async () => {
      const cacheDir = path.join(dir, 'cache');
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, cache: { dir: cacheDir, mode: 'read-write' } });
      const standard = scripted();
      const express = Object.assign(scripted(), { name: 'express' });
      const round = async (executor: typeof standard, cacheKey?: string) => {
        const session = await opened.create();
        await session.app.open('/');
        const mode = await checkout(createAgent(session, { executor }), session, cacheKey);
        await session.close();
        return mode;
      };
      expect(await round(standard)).toBe('missed');
      // Configured otherwise, the express agent never replays the standard one's recording.
      expect(await round(express)).toBe('missed');
      expect(await round(standard)).toBe('self-finalized');
      expect(await round(express)).toBe('self-finalized');
      // A cacheKey names the flow, whichever agent records or replays it.
      expect(await round(standard, 'shared')).toBe('missed');
      expect(await round(express, 'shared')).toBe('self-finalized');
      expect(recordings(cacheDir)).toHaveLength(3);
    });

    it('names unkeyed recordings after the agent context with its secrets redacted', async () => {
      const cacheDir = path.join(dir, 'cache');
      const round = async (TOKEN: string) => {
        const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, secrets: { TOKEN }, cache: { dir: cacheDir, mode: 'read-write' } });
        await opened.app.open('/');
        const mode = await checkout(createAgent(opened, { executor: scripted(), context: `Sign in with ${TOKEN}.` }), opened);
        await opened.close();
        return mode;
      };
      expect(await round('first-token-1234')).toBe('missed');
      // Another value under the same name is the same agent: the name was hashed from `<secret:TOKEN>`, never the value.
      expect(await round('second-token-5678')).toBe('self-finalized');
      expect(recordings(cacheDir)).toHaveLength(1);
    });

    it('inherits the cache of the launch, and takes a mode string or off', async () => {
      const cacheDir = path.join(dir, 'cache');
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP, cache: { dir: cacheDir, mode: 'read-write' } });
      const session = await opened.create();
      await session.app.open('/');
      expect(await checkout(createAgent(session, { executor: scripted() }), session)).toBe('missed');
      await session.app.open('/');
      expect(await checkout(createAgent(session, { executor: scripted(), cache: 'off' }), session)).toBeUndefined();
      await session.close();
      expect(recordings(cacheDir)).toHaveLength(1);

      const own = await opened.create();
      await own.app.open('/');
      expect(await checkout(createAgent(own, { executor: scripted(), cache: 'read-write' }), own)).toBe('missed');
      await own.close();
      expect(recordings(path.join(dir, '.e2e', 'cache'))).toHaveLength(1);
    });

    it('reads, and writes nothing, in CI unless its mode says so, and honors E2E_CACHE_DIR', async () => {
      vi.stubEnv('CI', 'true');
      const cacheDir = path.join(dir, 'from-env');
      vi.stubEnv('E2E_CACHE_DIR', cacheDir);
      const opened = await host(createFakeEngine({ scene: shop }).engine, { app: FAKE_APP });
      const session = await opened.create();
      await session.app.open('/');
      expect(await checkout(createAgent(session, { executor: scripted(), cache: {} }), session)).toBe('missed');
      await session.close();
      expect(recordings(cacheDir)).toEqual([]);

      const writing = await opened.create();
      await writing.app.open('/');
      expect(await checkout(createAgent(writing, { executor: scripted(), cache: { mode: 'read-write' } }), writing)).toBe('missed');
      await writing.close();
      expect(recordings(cacheDir)).toHaveLength(1);
    });
  });
});

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { defineTool } from '@e2e-dev/core/agent';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from '@e2e-dev/core/lib/cache/store';
import { expect as expectScreen } from 'e2e';
import { z } from 'zod';
import { launch, prepare, secrets, type Context, type Engine, type SessionEvent, type WindowContext } from '@e2e-dev/core';
import { defineEngine, type EngineExtension } from '@e2e-dev/core/engine';
import { localArtifacts } from '@e2e-dev/core/lib/run/artifacts';
import { launchSession, type SessionOutputOptions } from '@e2e-dev/core/lib/run/automation-session';
import { startHost } from '@e2e-dev/core/lib/run/standalone';
import { resolveProjectConfig } from '../../src/config/project.ts';
import { codingModel, conclude, runCode } from '../helpers/coding-model.ts';
import { createFakeEngine, FAKE_APP, FAKE_STORAGE, type FakeEngineHandle } from '../helpers/fake-engine.ts';

type FakeContext = Context<FakeEngineHandle['engine']>;
import { gate } from '../helpers/gate.ts';
import { scripted, shop } from '../helpers/core-shop.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';

const recordings = (directory: string): string[] => existsSync(directory) ? readdirSync(directory).filter((file) => file.endsWith('.replay.md')) : [];

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

describe('e2e/core', { timeout: 60_000 }, () => {
  let dir = '';
  let launched: { dispose(): Promise<void> }[] = [];

  beforeEach(() => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'core-'));
    launched = [];
  });

  afterEach(async () => {
    for (const opened of launched) await opened.dispose().catch(() => undefined);
  });

  async function host(engine: Engine, options: Parameters<typeof launch>[1] = {}): Promise<Context> {
    const opened = await launch(engine, { cwd: dir, ...options });
    launched.push(opened);
    return opened;
  }

  it('launches straight into a context with screen, storage, and engine members', async () => {
    const fake = createFakeEngine({ scene: shop, gadget: true });
    const context = await host(fake.engine);
    expect(context.platform).toBe('fake');
    await context.screen.navigate('/');
    expect(await context.screen.getByTestId('sale-price').textContent()).toBe('39,000');
    const gadget = 'gadget' in context ? context.gadget : undefined;
    if (!gadget || typeof gadget !== 'object' || !('describe' in gadget) || typeof gadget.describe !== 'function') throw new Error('missing gadget.describe');
    expect(gadget.describe()).toBe('gadget on handle 0');
    for (const member of ['create', 'name', 'target', 'newSession', 'saveState', 'setDefaultTimeout', 'secret', 'baseUrl', 'launch', 'close', 'restart']) expect(member in context, member).toBe(false);
    for (const member of ['restart', 'clearState', 'back', 'screenshot', 'baseUrl']) expect(member in context.app, member).toBe(false);
    await context.dispose();
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 1, closes: 1, disposes: 1 });
  });

  it('prepares lazily, shares a single start across concurrent launches and owns outstanding contexts', async () => {
    const fake = createFakeEngine({ scene: shop, preparedWorkers: 1 });
    await using runtime = prepare(fake.engine, { cwd: dir });
    expect(fake.events).toEqual([]);
    const [alice, bob] = await Promise.all([
      launch(runtime, { name: 'alice' }),
      launch(runtime, { name: 'bob' }),
    ]);
    expect(fake.events.filter((event) => event === 'prepare')).toHaveLength(1);
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 2 });
    await alice.dispose();
    await alice.dispose();
    await bob.app.open();
    expect(await bob.screen.getByTestId('sale-price').textContent()).toBe('39,000');
    await bob.dispose();
    expect(fake.stats()).toMatchObject({ closes: 2, disposes: 0 });
    const next = await launch(runtime);
    await next.app.open();
    const closing = runtime.dispose();
    expect(runtime.dispose()).toBe(closing);
    await closing;
    await expect(next.screen.getByTestId('sale-price').count()).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(launch(runtime)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 3, closes: 3, disposes: 1 });
    expect(fake.events.filter((event) => event === 'prepare.dispose')).toHaveLength(1);
  });

  it('rejects shared settings on a prepared launch before starting the runtime', async () => {
    const fake = createFakeEngine();
    await using runtime = prepare(fake.engine, { cwd: dir });
    await expect(launch(runtime, { appIdentity: 'shop' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(fake.events).toEqual([]);
    await launch(runtime);
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 1 });
  });

  it('snapshots overrides before startup and passes them to runtime.launch', async () => {
    const received: unknown[] = [];
    const engine = defineEngine<undefined, 'fake', EngineExtension, { viewport: { width: number } }>({
      name: 'overrides', platform: 'fake', version: '1', appIdentity: () => 'overrides',
      start: async () => ({
        launch: async ({ overrides }) => {
          received.push(overrides);
          return { dispose: async () => undefined };
        },
        dispose: async () => undefined,
      }),
    });
    await using runtime = prepare(engine, { cwd: dir });
    const options = { viewport: { width: 390, height: undefined }, locale: undefined };
    const opening = launch(runtime, { overrides: options });
    options.viewport.width = 1200;
    await opening;
    await launch(runtime, { overrides: options });
    const secret = { ...options, password: secrets.get('PASSWORD') };
    await expect(launch(runtime, { overrides: secret })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(received).toStrictEqual([{ viewport: { width: 390 } }, { viewport: { width: 1200 } }]);
  });

  it('starts independent runtimes for two ordinary launches of the same engine', async () => {
    const fake = createFakeEngine({ preparedWorkers: 1 });
    const first = await host(fake.engine);
    const second = await host(fake.engine);
    expect(fake.stats()).toMatchObject({ starts: 2, opens: 2, disposes: 0 });
    await first.dispose();
    expect(fake.stats()).toMatchObject({ starts: 2, opens: 2, closes: 1, disposes: 1 });
    await second.dispose();
    expect(fake.events.filter((event) => event === 'prepare' || event === 'prepare.dispose')).toEqual(['prepare', 'prepare', 'prepare.dispose', 'prepare.dispose']);
  });

  it('gives a context the engine\'s screens, acted on and read each by itself', async () => {
    const fake = createFakeEngine({ scene: shop, screens: {} });
    const context = (await host(fake.engine)) as FakeContext & WindowContext;
    expect([context.platform, context.metadata]).toEqual(['fake', {}]);
    await context.screen.navigate('/');
    fake.screens!.add('Popup');
    const [first, popup] = await context.screens();
    expect(await Promise.all([first!.title(), popup!.title()])).toEqual(['Main', 'Popup']);
    await popup!.getByRole('button', 'Add to cart').tap();
    expect([await popup!.getByRole('region', 'Cart').isVisible(), await context.screen.getByRole('region', 'Cart').isVisible()]).toEqual([true, false]);
  });

  it('refuses an engine\'s context member named as a core one, and opens nothing it would have shadowed', async () => {
    const fake = createFakeEngine({
      scene: shop,
      extend: () => () => ({ context: { dispose: async () => undefined } }),
    });
    await expect(host(fake.engine)).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('the engine\'s context member "dispose" would replace the core one') });
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
  });

  it('rejects a thenable context before a promise can adopt it', async () => {
    // oxlint-disable-next-line unicorn/no-thenable -- exercise promise assimilation at the engine boundary
    const fake = createFakeEngine({ extend: () => () => ({ context: { then: (resolve: (value: string) => void) => resolve('unexpected') } }) });
    await expect(host(fake.engine)).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('then') });
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
  });

  it('retires a runtime when a failed launch cannot dispose of its handle', async () => {
    const fake = createFakeEngine({ onClose: () => { throw new Error('isolation did not close'); }, platform: 'kiosk' });
    const resolved = resolveProjectConfig({ targets: [{ name: 'kiosk', engine: fake.engine }] }, { projectRoot: dir, env: {} });
    const worker = await startHost({ config: resolved, target: resolved.targets[0]!, headed: false, signal: new AbortController().signal });
    const output = ({ id }: SessionOutputOptions) => localArtifacts(path.join(dir, id), id);
    await expect(launchSession(worker, {
      output, signal: new AbortController().signal,
      createCache: () => { throw new Error('profile rejected'); },
    })).rejects.toThrow('profile rejected');
    const reuse = await launchSession(worker, { output, signal: new AbortController().signal }).then(() => 'opened', (cause: unknown) => cause);
    expect(reuse).toMatchObject({ code: 'ENGINE_FAILURE' });
    expect((await worker.close()).map((error) => error.message).join('\n')).toContain('isolation did not close');
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 1 });
  });

  it('has no deadline even when a context stays open past 24.9 days', async () => {
    const fake = createFakeEngine();
    const context = await host(fake.engine);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 2_147_483_648);
    try {
      await expect(context.dispose()).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('closes an e2e mcp test whose beforeAll hook failed with no close errors, and the engine opens again', async () => {
    const attemptModule = new URL('../../dist/session/standalone.js', import.meta.url).href;
    const standaloneTestModule = new URL('../../dist/run/standalone-test.js', import.meta.url).href;
    const resolveRunModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
    const { openStandaloneSession } = (await import(attemptModule)) as typeof import('../../src/session/standalone.ts');
    const { selectStandaloneTest } = (await import(standaloneTestModule)) as typeof import('../../src/run/standalone-test.ts');
    const { resolveConfig } = (await import(resolveRunModule)) as typeof import('../../src/config/resolve-run.ts');
    writeFileSync(path.join(dir, 'hooks.e2e.ts'), `import { beforeAll, test } from 'e2e';
beforeAll(() => { throw new Error('db down'); });
test('needs db', async () => {});
`);
    const fake = createFakeEngine({ platform: 'kiosk' });
    const resolved = resolveConfig({ targets: [{ name: 'kiosk', engine: fake.engine }], tests: ['hooks.e2e.ts'] }, { projectRoot: dir, env: {} });
    const selected = await selectStandaloneTest(resolved, resolved.targets[0]!, 'hooks.e2e.ts', 'before-all-test');
    const mcpSession = await openStandaloneSession({
      config: resolved, target: resolved.targets[0]!, headed: false, env: {}, signal: new AbortController().signal, timeoutMs: 60_000, test: selected,
    });
    let closeErrors: readonly unknown[];
    try {
      const outcome = await mcpSession.test!.run();
      expect(outcome.status).toBe('failed');
    } finally {
      closeErrors = await mcpSession.close();
    }
    expect(closeErrors).toEqual([]);

    const reopened = await host(fake.engine);
    expect(reopened.platform).toBe('kiosk');
  });

  it('only records the passing checkout when a standalone test unexpectedly passes', async () => {
    const attemptModule = new URL('../../dist/session/standalone.js', import.meta.url).href;
    const standaloneTestModule = new URL('../../dist/run/standalone-test.js', import.meta.url).href;
    const resolveRunModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
    const { openStandaloneSession } = (await import(attemptModule)) as typeof import('../../src/session/standalone.ts');
    const { selectStandaloneTest } = (await import(standaloneTestModule)) as typeof import('../../src/run/standalone-test.ts');
    const { resolveConfig } = (await import(resolveRunModule)) as typeof import('../../src/config/resolve-run.ts');
    const checkout = `async ({ screen, agent }) => {
  await screen.navigate('/');
  await agent.act('checkout with the coupon');
}`;
    const expectedFailure = `async ({ screen, agent }) => {
  await screen.navigate('/');
  await agent.act('checkout with the coupon');
  await screen.getByRole('button', 'Missing').waitFor({ timeout: 100 });
}`;
    writeFileSync(path.join(dir, 'unexpected.e2e.ts'), `import { test } from 'e2e';\ntest.fail('unexpected checkout', ${checkout});\n`);
    writeFileSync(path.join(dir, 'expected.e2e.ts'), `import { test } from 'e2e';\ntest.fail('expected failure checkout', ${expectedFailure});\n`);
    writeFileSync(path.join(dir, 'ordinary.e2e.ts'), `import { test } from 'e2e';\ntest('ordinary checkout', ${checkout});\n`);
    const cacheDir = path.join(dir, 'cache');
    const fake = createFakeEngine({ scene: shop });
    const resolved = resolveConfig({
      targets: [{ name: 'shop', engine: fake.engine }], tests: ['*.e2e.ts'],
      agents: { default: { executor: scripted() } }, cache: { dir: cacheDir, mode: 'read-write' },
    }, { projectRoot: dir, env: {} });
    for (const [file, status, code] of [
      ['unexpected.e2e.ts', 'failed', 'UNEXPECTED_PASS'],
      ['expected.e2e.ts', 'passed', undefined],
      ['ordinary.e2e.ts', 'passed', undefined],
    ] as const) {
      const selected = await selectStandaloneTest(resolved, resolved.targets[0]!, file, file);
      const session = await openStandaloneSession({
        config: resolved, target: resolved.targets[0]!, headed: false, env: {}, signal: new AbortController().signal, timeoutMs: 60_000, test: selected,
      });
      try {
        const outcome = await session.test!.run();
        expect(outcome.status, JSON.stringify(outcome.error)).toBe(status);
        expect(outcome.error?.code).toBe(code);
      } finally {
        await session.close();
      }
    }
    expect(recordings(cacheDir)).toEqual([expect.stringMatching(/^ordinary-ordinary-checkout\./)]);
  });

  it('runs past screen.pause() right away in a program', async () => {
    const fake = createFakeEngine({ scene: shop });
    const context = await host(fake.engine);
    await context.screen.navigate('/');
    await context.screen.pause();
    expect(await context.screen.getByTestId('sale-price').textContent()).toBe('39,000');
  });

  it('names a worker\'s artifact folders after its token, so a platform that is a secret\'s value never reaches a path', async () => {
    const secret = 'private-label';
    const artifactsDir = path.join(dir, 'kept');
    const context = await host(defineEngine({
      name: 'labelled', platform: secret, version: '1', appIdentity: () => 'labelled',
      start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
    }), {
      secrets: { LABEL: secret }, artifactsDir,
    });
    await context.dispose();
    const entries = readdirSync(artifactsDir, { recursive: true }).map(String);
    expect(entries.some((entry) => /(^|[\\/])core[\\/]host-[0-9a-f]{24}-[^\\/]+$/.test(entry))).toBe(true);
    expect(entries.filter((entry) => entry.includes(secret))).toEqual([]);
  });

  it('keeps the downloads a context reported before it was disposed of, and none the engine reports after', async () => {
    const fake = createFakeEngine();
    const artifactsDir = path.join(dir, 'kept');
    const tokens = { KEY: 'private-download-token' };
    await using runtime = prepare(fake.engine, { cwd: dir, artifactsDir, secrets: tokens });
    const context = await launch(runtime);
    const sibling = await launch(runtime);
    fake.emit(1, { type: 'download', data: new Blob([`before: ${tokens.KEY}`]), suggestedFilename: 'before.txt' });
    await sibling.dispose();
    fake.emit(1, { type: 'download', data: new Blob(['after.txt']), suggestedFilename: 'after.txt' });
    await context.dispose();
    const kept = readdirSync(artifactsDir, { recursive: true }).map(String).filter((entry) => /[\\/]downloads[\\/]/.test(entry));
    expect(kept.map((entry) => readFileSync(path.join(artifactsDir, entry), 'utf8'))).toEqual(['before: <secret:KEY>']);
  });

  it('hands onEvent the engine\'s notices, redacted, the app\'s events, and background failures, and ignores what it throws', async () => {
    const fake = createFakeEngine({
      onStart: (options) => options.onEvent({ type: 'notice', message: 'booting with launch-notice-token-1' }),
    });
    const heard: SessionEvent[] = [];
    const context = await launch(fake.engine, {
      cwd: dir,
      secrets: { NOTICE_TOKEN: 'launch-notice-token-1' },
      onEvent: (event) => {
        heard.push(event);
        throw new Error('the listener broke');
      },
    });
    fake.emit(0, { type: 'notice', message: 'leased launch-notice-token-1' });
    fake.emit(0, { type: 'console', level: 'error', text: 'boom' });
    fake.emit(0, { type: 'download', data: new Blob(['a']), suggestedFilename: 'a.txt' });
    fake.emit(0, { type: 'error', error: new Error('a route handler threw') });
    await expect(context.dispose()).rejects.toThrow(/a route handler threw/);
    expect(heard.map((event) => event.type)).toEqual(['notice', 'notice', 'console', 'error']);
    const notices = heard.flatMap((event) => (event.type === 'notice' ? [event.message] : []));
    expect(notices).toEqual(['booting with <secret:NOTICE_TOKEN>', 'leased <secret:NOTICE_TOKEN>']);
    expect(notices.join('\n')).not.toContain('launch-notice-token-1');
  });

  it('hands onEvent the app\'s events with every secret redacted, and ignores an async listener that rejects', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    onTestFinished(() => void process.off('unhandledRejection', record));
    const fake = createFakeEngine();
    const heard: SessionEvent[] = [];
    const context = await host(fake.engine, {
      secrets: { API_TOKEN: 'launch-event-token-1' },
      onEvent: async (event) => {
        heard.push(event);
        throw new Error('the async listener broke');
      },
    });
    fake.emit(0, { type: 'console', level: 'error', text: 'token launch-event-token-1' });
    fake.emit(0, { type: 'network', method: 'GET', url: 'https://app.test/?t=launch-event-token-1', status: 500 });
    fake.emit(0, { type: 'navigation', line: 'navigated to /?t=launch-event-token-1' });
    await context.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(heard.map((event) => event.type)).toEqual(['console', 'network', 'navigation']);
    expect(JSON.stringify(heard)).not.toContain('launch-event-token-1');
    expect(unhandled).toEqual([]);
  });

  it('refuses what is not an engine, an option or app key it does not take, and a relative artifactsDir resolves from cwd', async () => {
    const web = () => createFakeEngine().engine;
    await expect(launch(web(), { name: 'flow/private-token', secrets: { TOKEN: 'private-token' } })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: expect.not.stringContaining('private-token'),
    });
    await expect(launch(web as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('got a function') });
    await expect(launch(undefined as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('launch(web({ app: { url } }))') });
    await expect(launch({ name: 'toy', version: '1.0.0' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('engine "toy": platform must be a non-empty string') });
    for (const removed of [{ env: {} }, { handleSignals: false }]) {
      await expect(launch(web(), { cwd: dir, ...removed } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(`has no key "${Object.keys(removed)[0]}"`) });
    }
    await expect(launch(web(), { cwd: dir, storage: 'saved' as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('Blob') });
    await expect(launch(web(), { cwd: dir, app: FAKE_APP } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('has no key "app"') });
    for (const [field, value] of [['appIdentity', ''], ['environment', 'preview']] as const) {
      await expect(launch(web(), { cwd: dir, [field]: value } as never)).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining(`launch ${field} must be`) });
    }
    const validated: unknown[] = [];
    const flavored = defineEngine({ name: 'flavored', version: '1.0.0', platform: 'fake', appIdentity: () => 'flavored', start: createFakeEngine().engine.start!, validateOverrides: (overrides: { flavor?: string }) => {
      validated.push(overrides.flavor);
      if (overrides.flavor !== 'beta') throw new Error(`flavor must be beta, got ${String(overrides.flavor)}`);
    } });
    await expect(host(flavored, { overrides: { flavor: 'alpha' } } as never)).rejects.toMatchObject({ message: expect.stringContaining('flavor must be beta, got alpha') });
    await (await host(flavored, { overrides: { flavor: 'beta' } } as never)).dispose();
    expect(validated).toEqual(['alpha', 'beta']);
    const context = await host(createFakeEngine({ scene: shop, artifacts: true }).engine, { artifactsDir: 'shots' });
    await context.screen.navigate('/');
    expect(await context.screen.screenshot('product')).toContain(path.join(dir, 'shots'));
    expect(String(context)).toBe('[object Object]');
  });

  it('says a disposed context is disposed of, and redacts a secret from the error an operation throws', async () => {
    const fake = createFakeEngine({
      scene: shop,
      onNavigate: (url) => { if (url.endsWith('/broken')) throw new Error('the page printed hunter2-secret and stopped'); },
    });
    const context = await host(fake.engine, { secrets: { SHOP_PASSWORD: 'hunter2-secret' } });
    const failure = await context.screen.navigate('/broken').then(() => undefined, (cause: Error) => cause);
    expect(failure).toMatchObject({ code: expect.any(String), message: expect.stringContaining('the page printed') });
    expect(`${failure?.message} ${failure?.stack} ${String((failure?.cause as Error | undefined)?.message)}`).not.toContain('hunter2-secret');
    await context.dispose();
    await expect(context.screen.getByRole('button', 'Add to cart').tap()).rejects.toMatchObject({ code: 'CANCELLED', message: expect.stringContaining('the context is disposed of') });
    await expect(context.screen.navigate('/')).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(context.screen.getByTestId('sale-price').count()).rejects.toMatchObject({ code: 'CANCELLED', message: 'the context is disposed of' });
  });

  it('redacts the screenshot path of an agent error an operation throws', async () => {
    const fake = createFakeEngine({
      scene: shop,
      onNavigate: () => { throw new AgentError('ACTION_FAILED', 'the step failed', { screenshot: '/artifacts/hunter2-secret/failure.png' }); },
    });
    const context = await host(fake.engine, { secrets: { SHOP_PASSWORD: 'hunter2-secret' } });
    const failure = await context.screen.navigate('/broken').then(() => undefined, (cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'ACTION_FAILED', screenshot: '/artifacts/<secret:SHOP_PASSWORD>/failure.png' });
    await context.dispose();
  });

  it('cancels only the closing context\'s running calls, each by name at its own line', async () => {
    const slow = gate();
    const fake = createFakeEngine({ scene: shop, onNavigate: (url) => (url.endsWith('/slow') ? slow.promise : undefined) });
    await using runtime = prepare(fake.engine, { cwd: dir });
    const root = await launch(runtime);
    const sibling = await launch(runtime);
    await sibling.screen.navigate('/');
    const missing = sibling.screen.getByRole('button', 'Missing');
    const failed = (call: Promise<unknown>) => call.then(() => undefined, (cause: Error) => cause);
    const tap = failed(missing.tap());
    const wait = failed(missing.waitFor());
    await sibling.dispose();
    for (const [failure, api] of [[await tap, 'locator.tap'], [await wait, 'locator.waitFor']] as const) {
      expect(failure).toMatchObject({ code: 'CANCELLED' });
      expect(failure?.message.startsWith(`the context was disposed of while ${api} "`), failure?.message).toBe(true);
      expect(failure?.message.endsWith('" was running'), failure?.message).toBe(true);
      expect(failure?.stack).toContain(path.basename(import.meta.filename));
    }
    const next = await launch(runtime);
    const open = failed(next.screen.navigate('/slow'));
    const own = failed(root.screen.navigate('/slow'));
    await root.dispose();
    slow.open();
    expect(await own).toMatchObject({ code: 'CANCELLED', message: 'the context was disposed of while screen.navigate "/slow" was running' });
    expect(await open).toBeUndefined();
    await next.dispose();
    await expect(next.screen.navigate('/')).rejects.toMatchObject({ code: 'CANCELLED', message: 'the context is disposed of' });
  });

  it('restores a storage Blob across shared and independent runtimes', async () => {
    const fake = createFakeEngine({ scene: shop, storage: true });
    await using runtime = prepare(fake.engine, { cwd: dir });
    const context = await launch(runtime);
    const storage = await context.storage.get();
    expect(storage).toBeInstanceOf(Blob);
    expect(new Uint8Array(await storage.arrayBuffer())).toEqual(FAKE_STORAGE);

    const sibling = await launch(runtime, { storage });
    await sibling.storage.set(storage);
    await expect(sibling.storage.clear()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await sibling.dispose();
    await (await host(fake.engine, { storage })).dispose();
    expect(fake.restoredStates).toHaveLength(3);
    for (const restored of fake.restoredStates) expect(new Uint8Array(await restored.data.arrayBuffer())).toEqual(FAKE_STORAGE);
    await expect(context.storage.set('saved' as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(launch(runtime, { storage: {} as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(launch(runtime, { nmae: 'second' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('fails a storage read with the error classified and redacted, carrying no engine cause', async () => {
    const fake = createFakeEngine({
      storage: true,
      onCapture: () => { throw Object.assign(new Error('capture failed with capture-secret-123'), { leaked: 'capture-secret-123' }); },
    });
    const context = await host(fake.engine, { secrets: { CAPTURE: 'capture-secret-123' } });
    const failure: unknown = await context.storage.get().then(() => undefined, (cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE' });
    expect((failure as Error).message).not.toContain('capture-secret-123');
    expect((failure as Error).cause).toBeUndefined();
  });

  it('redacts in each context the values every other launch was given while it is open', async () => {
    const BROWSER = 'browser-only-secret-5511';
    const PHONE = 'phone-only-secret-8823';
    const showing = (text: string) => (): ScriptedNode[] => [{ id: 'echo', role: 'paragraph', name: '', text }];
    const browser = await host(createFakeEngine({ scene: showing(`the phone sent ${PHONE}`) }).engine, { secrets: { BROWSER }, timeout: 200 });
    await browser.screen.navigate('/');
    expect(await browser.screen.tree()).toContain(PHONE);

    await using runtime = prepare(createFakeEngine({ scene: showing(`the browser sent ${BROWSER}`) }).engine, { cwd: dir, secrets: { PHONE } });
    const phone = await launch(runtime);
    expect(await browser.screen.tree()).toContain('the phone sent <secret:PHONE>');
    await phone.screen.navigate('/');
    expect(await phone.screen.tree()).toContain('the browser sent <secret:BROWSER>');

    const failure = await browser.screen.getByText(PHONE).tap().then(() => undefined, (cause: Error) => cause);
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND', message: expect.stringContaining('<secret:PHONE>'), details: { locator: expect.stringContaining('<secret:PHONE>') } });
    expect(`${failure?.message} ${failure?.stack} ${JSON.stringify((failure as { details?: unknown }).details)}`).not.toContain(PHONE);

    const sibling = await launch(runtime);
    await phone.dispose();
    expect(await browser.screen.tree()).toContain('the phone sent <secret:PHONE>');
    await sibling.dispose();
    await runtime.dispose();
    expect(await browser.screen.tree()).toContain(PHONE);
  });

  it('hands secrets out by name and redacts their values from what the screen reads', async () => {
    const fake = createFakeEngine({ scene: () => [{ id: 'password', role: 'textbox', name: 'Password', value: '' }] });
    const context = await host(fake.engine, { secrets: { SHOP_PASSWORD: 'hunter2-secret' } });
    await context.screen.navigate('/');
    await expect(context.screen.getByLabel('Password').fill(secrets.get('NOPE'))).rejects.toMatchObject({ code: 'SECRET_UNAVAILABLE' });
    await context.screen.getByLabel('Password').fill(secrets.get('SHOP_PASSWORD'));
    expect(fake.callsOf(0, 'perform').map((call) => call.action).findLast((action) => action?.kind === 'fill')).toMatchObject({ kind: 'fill', value: 'hunter2-secret', sensitive: true });
    expect(await context.screen.tree()).not.toContain('hunter2-secret');
  });

  it('bounds each operation by the launch timeout, the agent\'s engine operations too, with no context deadline', async () => {
    const fake = createFakeEngine({ scene: shop });
    const observer = { name: 'observer', version: '1', runStep: async (step: StepExecutorContext) => { await step.observe(); return { status: 'passed' as const, summary: 'looked' }; } };
    const context = await host(fake.engine, { timeout: 200, agents: { default: { executor: observer } } });
    await context.screen.navigate('/');
    const started = Date.now();
    await expect(context.screen.getByRole('button', 'Missing').tap()).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(Date.now() - started).toBeLessThan(5_000);
    await expect(launch(fake.engine, { cwd: dir, timeout: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const before = fake.operations.length;
    await context.agent.act('look at the page');
    const observes = fake.operations.slice(before).filter((operation) => operation.method === 'observe');
    expect(observes.length).toBeGreaterThan(0);
    for (const operation of observes) expect(operation.timeoutMs).toBeLessThanOrEqual(200);
  });

  it('gives a navigation the long default until launch sets a timeout, which then bounds it too', async () => {
    const device = () => createFakeEngine({ device: true, links: true, scene: shop, app: { linkBase: 'shopapp://' } });
    const navigateTimeout = async (fake: ReturnType<typeof device>, context: FakeContext) => {
      const before = fake.operations.length;
      await context.screen.navigate('/cart');
      return fake.operations.slice(before).find((operation) => operation.method === 'navigate')!.timeoutMs;
    };
    const plain = device();
    expect(await navigateTimeout(plain, await host(plain.engine))).toBeGreaterThan(60_000);
    const bounded = device();
    expect(await navigateTimeout(bounded, await host(bounded.engine, { timeout: 5_000 }))).toBeLessThanOrEqual(5_000);
  });

  it('hands screen.navigate(path) to a device engine as written, for its navigate to resolve against its link base', async () => {
    const fake = createFakeEngine({ device: true, links: true, scene: shop, app: { linkBase: 'shopapp://' } });
    const context = await host(fake.engine);
    await context.screen.navigate('/products/A-1001');
    await context.screen.navigate('https://shop.example.com/orders/42');
    expect(fake.callsOf(0, 'session').filter((call) => call.method === 'navigate').map((call) => call.url)).toEqual([
      '/products/A-1001',
      'https://shop.example.com/orders/42',
    ]);
    const nowhere = await host(createFakeEngine({ device: true }).engine);
    await expect(nowhere.screen.navigate('/orders')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(nowhere.screen.back()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  describe('context.agent', () => {
    it('never shows the model a secret a tool returned as a number', async () => {
      const { calls, model } = codingModel({ 'read the pin': ({ results }) => [results.length === 0 ? runCode('return tools.pin({});') : conclude('passed', 'read it')] });
      await using session = await host(createFakeEngine({ scene: shop }).engine, { agents: { default: { model } }, secrets: { pin: '481516' } });
      await session.screen.navigate('/');
      await session.agent.act('read the pin', { tools: { pin: defineTool({ inputSchema: z.object({}), execute: async () => ({ pin: 481516 }) }, { mutates: false }) } });
      expect(calls.at(-1)?.results[0]).toContain('<secret:pin>');
      expect(JSON.stringify(calls)).not.toContain('481516');
    });

    it('records a flow under its context name and replays it with no model', async () => {
      const brain = scripted();
      const cacheDir = path.join(dir, 'cache');
      await using runtime = prepare(createFakeEngine({ scene: shop }).engine, { cwd: dir, agents: { default: { executor: brain } }, cache: { dir: cacheDir, mode: 'read-write' as const } });
      for (const round of [1, 2]) {
        const session = await launch(runtime, { name: 'checkout' });
        await session.screen.navigate('/');
        const { agent } = session;
        const result = await agent.act('checkout with the coupon');
        expect(await session.screen.getByRole('checkbox').isChecked()).toBe(true);
        await session.screen.getByRole('status', 'Paid').waitFor();
        expect(result.cache?.mode).toBe(round === 1 ? 'missed' : 'self-finalized');
        await session.dispose();
        expect(brain.calls).toBe(1);
      }
      expect(recordings(cacheDir)).toHaveLength(1);
    });

    it('replays a recording another host made, since a host\'s token is not part of the key', async () => {
      const brain = scripted();
      const cacheDir = path.join(dir, 'cache');
      for (const round of [1, 2]) {
        await using session = await host(createFakeEngine({ scene: shop }).engine, { name: 'checkout', agents: { default: { executor: brain } }, cache: { dir: cacheDir, mode: 'read-write' } });
        await session.screen.navigate('/');
        const { agent } = session;
        const result = await agent.act('checkout with the coupon');
        await session.screen.getByRole('status', 'Paid').waitFor();
        expect(result.cache?.mode).toBe(round === 1 ? 'missed' : 'self-finalized');
      }
      expect(brain.calls).toBe(1);
    });

    it('replays a local checkout on a preview host only in the same app environment', async () => {
      const brain = scripted();
      const agents = { default: { executor: brain } };
      const engine = createFakeEngine({ scene: shop }).engine;
      const local = await host(engine, { appIdentity: 'shop', agents, cache: 'read-write' });
      await local.screen.navigate('/');
      await local.agent.act('checkout with the coupon');
      await local.screen.getByRole('status', 'Paid').waitFor();
      await local.dispose();

      const previewEngine = createFakeEngine({ scene: shop, app: { url: 'https://preview.example.com' } }).engine;
      const cache = { mode: 'read-only', strict: true } as const;
      await using runtime = prepare(previewEngine, { cwd: dir, appIdentity: 'shop', environment: 'test', agents, cache });
      await using session = await launch(runtime);
      await session.screen.navigate('/');
      expect((await session.agent.act('checkout with the coupon')).cache?.mode).toBe('self-finalized');
      await session.screen.getByRole('status', 'Paid').waitFor();
      expect(brain.calls).toBe(1);

      await using production = await host(previewEngine, { appIdentity: 'shop', environment: 'production', agents, cache });
      await production.screen.navigate('/');
      await expect(production.agent.act('checkout with the coupon')).rejects.toMatchObject({
        code: 'REPLAY_STALE', message: expect.stringContaining('environment changed'),
      });
    });

    it.each([
      { api: 'assertion', code: 'ASSERTION_FAILED', verify: (session: Context) => expectScreen(session.screen.getByRole('status')).toHaveText('Refunded', { timeout: 100 }) },
      { api: 'locator.waitFor', code: 'LOCATOR_NOT_FOUND', verify: (session: Context) => session.screen.getByRole('status', 'Refunded').waitFor({ timeout: 100 }) },
    ])('withholds a new recording when standalone $api fails before close', async ({ verify, code }) => {
      const cacheDir = path.join(dir, 'cache');
      await using session = await host(createFakeEngine({ scene: shop }).engine, { name: 'checkout', agents: { default: { executor: scripted() } }, cache: { dir: cacheDir, mode: 'read-write' } });
      await session.screen.navigate('/');
      await session.agent.act('checkout with the coupon');
      await expect(verify(session)).rejects.toMatchObject({ code });
      await session.dispose();
      expect(recordings(cacheDir)).toHaveLength(0);
    });

    it('replays a read-only custom store without writing or evicting entries', async () => {
      const cacheDir = path.join(dir, 'cache');
      const files = new FileCacheStore({ directory: cacheDir, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true });
      const brain = scripted();
      const engine = createFakeEngine({ scene: shop }).engine;
      const agents = { default: { executor: brain } };
      const write = vi.fn(files.write.bind(files));
      const remove = vi.fn(files.delete.bind(files));
      const store = { writable: false, read: files.read.bind(files), write, delete: remove };

      const original = await host(engine, { name: 'checkout', agents, cache: { dir: cacheDir, mode: 'read-write' } });
      await original.screen.navigate('/');
      await original.agent.act('checkout with the coupon');
      await original.screen.getByRole('status', 'Paid').waitFor();
      await original.dispose();

      const replay = await host(engine, { name: 'checkout', agents, cache: { store } });
      await replay.screen.navigate('/');
      expect((await replay.agent.act('checkout with the coupon')).cache?.mode).toBe('self-finalized');
      await expect(replay.screen.getByRole('status', 'Refunded').waitFor({ timeout: 100 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      await replay.dispose();

      const fresh = await host(engine, { name: 'new-checkout', agents, cache: { store } });
      await fresh.screen.navigate('/');
      await fresh.agent.act('checkout with the coupon');
      await fresh.screen.getByRole('status', 'Paid').waitFor();
      await fresh.dispose();
      expect(write).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(recordings(cacheDir)).toHaveLength(1);
    });

    it('masks a secret that resolves after the step in its recording', async () => {
      const value = 'spring invoice token';
      const brain = scripted();
      const executor: StepExecutor = {
        ...brain,
        runStep: async (context) => ({ ...await brain.runStep(context), summary: `paid using ${value}` }),
      };
      const cacheDir = path.join(dir, 'cache');
      const engine = createFakeEngine({ scene: () => [
        ...shop(), { id: 'secret', role: 'textbox', name: 'Password', value: '' },
        { id: 'echo', role: 'paragraph', name: '', text: value },
      ] }).engine;
      const session = await host(engine, {
        agents: { default: { executor } }, cache: { dir: cacheDir, mode: 'read-write' },
        secrets: { INVOICE_TOKEN: () => value },
      });
      await session.screen.navigate('/');
      const result = await session.agent.act('checkout with the coupon');
      expect(result.summary).toContain(value);
      await session.screen.getByLabel('Password').fill(secrets.get('INVOICE_TOKEN'));
      const tree = await session.screen.tree();
      expect(tree).toContain('<secret:INVOICE_TOKEN>');
      expect(tree).not.toContain(value);
      await session.screen.getByRole('status', 'Paid').waitFor();
      await session.dispose();
      const [file] = recordings(cacheDir);
      const source = readFileSync(path.join(cacheDir, file!), 'utf8');
      expect(source).toContain('paid using <secret:INVOICE_TOKEN>');
      expect(source).not.toContain(value);
    });

    it('keeps a confirmed recording when the context closes after a failure the program caught', async () => {
      const brain = scripted();
      const cacheDir = path.join(dir, 'cache');
      await using session = await host(createFakeEngine({ scene: shop }).engine, { name: 'checkout', agents: { default: { executor: brain } }, cache: { dir: cacheDir, mode: 'read-write' } });
      await session.screen.navigate('/');
      const { agent } = session;
      await agent.act('checkout with the coupon');
      await session.screen.getByRole('button', 'Pay now').waitFor();
      await expect(session.screen.getByRole('button', 'Missing').waitFor({ timeout: 100 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      await session.dispose();
      expect(recordings(cacheDir)).toHaveLength(1);
    });

    it('drops only what a caught agent failure found unconfirmed, and evicts nothing when a session closes before its check', async () => {
      const brain = scripted();
      const flaky: StepExecutor = {
        name: 'scripted', version: '1',
        runStep: async (context) => context.step.instruction.startsWith('find')
          ? { status: 'failed' as const, summary: 'there is no sale' }
          : brain.runStep(context),
      };
      const cacheDir = path.join(dir, 'cache');
      await using runtime = prepare(createFakeEngine({ scene: shop }).engine, { cwd: dir, agents: { default: { executor: flaky } }, cache: { dir: cacheDir, mode: 'read-write' as const } });
      const round = async (steps: (agent: Context['agent'], session: Context) => Promise<void>, name = 'checkout') => {
        const session = await launch(runtime, { name });
        await session.screen.navigate('/');
        await steps(session.agent, session);
        await session.dispose();
      };
      const fails = (agent: Context['agent']) => expect(agent.act('find the sale')).rejects.toMatchObject({ code: 'ACTION_FAILED' });

      await round(async (agent, session) => {
        await fails(agent);
        expect((await agent.act('checkout with the coupon')).cache?.mode).toBe('missed');
        await session.screen.getByRole('button', 'Pay now').waitFor();
      });
      expect(recordings(cacheDir)).toHaveLength(1);
      await round(async (agent) => {
        await fails(agent);
        expect((await agent.act('checkout with the coupon')).cache?.mode).toBe('self-finalized');
      });
      expect(recordings(cacheDir)).toHaveLength(1);
      await round(async (agent, session) => {
        await fails(agent);
        expect((await agent.act('checkout with the coupon')).cache?.mode).toBe('self-finalized');
        await session.screen.getByRole('button', 'Pay now').waitFor();
      });
      expect(recordings(cacheDir)).toHaveLength(1);
      await round(async (agent, session) => {
        expect((await agent.act('checkout with the coupon')).cache?.mode).toBe('missed');
        await fails(agent);
        await session.screen.getByRole('button', 'Pay now').waitFor();
      }, 'again');
      expect(recordings(cacheDir)).toHaveLength(1);
      expect(brain.calls).toBe(2);
    });

    it('rejects removed act options and runs a named agent without a default model', async () => {
      const context = await host(createFakeEngine({ scene: shop }).engine, { agents: { checkout: { executor: scripted() } } });
      await context.screen.navigate('/');
      await expect(context.agent.act('checkout', { agent: 'checkout', cacheKey: 'old' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(context.agent.act('checkout', { agent: 'checkout', cache: false } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect((await context.agent.act('checkout', { agent: 'checkout' })).cache).toBeUndefined();
      await expect(context.agent.act('anything')).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    });
  });
});

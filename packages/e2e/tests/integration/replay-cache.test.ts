import { copyFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';
import type { StepCacheInfo } from '@e2e-dev/core/lib/run/steps';
import type { CacheStore, E2EConfig } from '../../src/index.ts';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';
import { codingModel, type StepScript } from '../helpers/coding-model.ts';
import { onlyReplay, replayFiles } from '../helpers/replay-files.ts';
import { counterTarget, createProject, runExisting, webTarget, type FixtureProject, type RunOutcome, type RunOptions } from '../helpers/run-project.ts';
import { createScriptedInstance } from '../helpers/scripted-model.ts';
import { startShopApp } from '../helpers/shop-app.ts';

const ACT = 'increment the counter twice';
const twoTaps: StepScript = {
  code: ["const button = screen.getByRole('button', 'Increment');\nawait button.tap();\nawait button.tap();"],
  check: "await expect(screen.getByRole('status')).toHaveText('2');",
};
const CLAIM = 'the counter in words';

const suite = (body: string, before = ''): string => `import { existsSync, rmSync } from 'node:fs';
import { test, expect } from 'e2e';
${before}
test('counts', async ({ app, agent, screen }) => {
  await app.open();
${body}
});`;
const acting = (after: string, before = ''): string => suite(`  await agent.act('${ACT}');\n${after}`, before);
const SHOWS_TWO = "  await expect(screen.getByRole('status')).toHaveText('2');";
const SHOWS_THREE = "  await expect(screen.getByRole('status')).toHaveText('3', { timeout: 100 });";

const offline = createScriptedInstance('fake', 'offline', async () => {
  throw new Error('401 Unauthorized: no API key was provided');
});

let project: FixtureProject | undefined;

afterEach(() => {
  project?.cleanup();
  project = undefined;
});

const write = (source: string): void => writeFileSync(path.join(project!.dir, 'tests/count.e2e.ts'), source);
const open = (source: string): void => {
  project = createProject({ 'tests/count.e2e.ts': source });
};

async function run({ scripts = { [ACT]: twoTaps }, config = {}, ...options }: { readonly scripts?: Record<string, StepScript>; readonly config?: Partial<E2EConfig> } & RunOptions = {}) {
  const { calls, model } = codingModel(scripts);
  const outcome = await runExisting(project!, {
    config: { targets: [counterTarget('counter')], cache: 'read-write', agents: { default: { model }, judge: { model: offline } }, ...config },
    runOptions: options,
  });
  return { calls: calls.length, outcome, exitCode: outcome.exitCode, caches: cachesOf(outcome) };
}

function cachesOf(outcome: RunOutcome): StepCacheInfo[][] {
  return outcome.results.flatMap(({ attempts }) => attempts.map(({ steps }) => steps.flatMap(({ cache }) => (cache === undefined ? [] : [cache]))));
}

describe('what the rest of the test says about a recording', () => {
  aroundEach(withAcceleratedClock);

  it.each([
    ['a failed check, although a hook passes after it', acting(SHOWS_THREE, "test.afterEach(async ({ screen }) => {\n  await expect(screen.getByRole('status')).toHaveText('2');\n});")],
    ['a failed soft check, although a later one passes', acting(`${SHOWS_THREE.replace('expect(', 'expect.soft(')}\n${SHOWS_TWO}`)],
  ])('drops a step that ran right before %s', async (_when, source) => {
    open(source);
    expect((await run()).exitCode).toBe(1);
    expect(replayFiles(project!)).toEqual([]);

    write(acting(SHOWS_TWO));
    expect((await run()).exitCode).toBe(0);
    expect(replayFiles(project!)).toHaveLength(1);
    write(source);
    const { calls, caches } = await run();
    expect(calls).toBe(0);
    expect(caches[0]).toMatchObject([{ mode: 'self-finalized', write: 'evicted' }]);
    expect(replayFiles(project!)).toEqual([]);
  });

  it.each([
    ['the soft check failed before it ran', suite(`  await expect.soft(screen.getByRole('status')).toHaveText('3', { timeout: 100 });\n  await agent.act('${ACT}');\n${SHOWS_TWO}`)],
    ['it was checked before the soft check failed', acting(`${SHOWS_TWO}\n${SHOWS_THREE.replace('expect(', 'expect.soft(')}`)],
  ])('saves a step of a failed test when %s', async (_when, source) => {
    open(source);
    const { caches, exitCode } = await run();
    expect(exitCode).toBe(1);
    expect(caches[0]).toMatchObject([{ write: 'saved' }]);
  });

  it('keeps a recording when a later judgment finds no model, and evicts it once a check on the app fails', async () => {
    open(acting(SHOWS_TWO));
    await run();
    const recorded = onlyReplay(project!);
    const judged = "  await agent.assert('the counter is right', { agent: 'judge' });";
    write(acting(judged));
    const { outcome } = await run();
    expect(outcome.results[0]?.attempts[0]?.error?.code).toBe('MODEL_PROVIDER_FAILED');
    expect(onlyReplay(project!)).toEqual(recorded);

    write(acting(judged, `test.afterEach(async ({ screen }) => {\n${SHOWS_THREE}\n});`));
    await run();
    expect(replayFiles(project!)).toEqual([]);
  });
});

describe('when the cache store fails', () => {
  aroundEach(withAcceleratedClock);

  const storing = (store: Pick<CacheStore, 'write'> & Partial<CacheStore>): Partial<E2EConfig> => ({ cache: { mode: 'read-write', store: { writable: true, read: async () => ({ status: 'miss' }), ...store } } });

  it('tells a write that failed from one another worker beat', async () => {
    open(acting(SHOWS_TWO));
    const failed = await run({ config: storing({ write: async () => { throw new Error('disk full'); } }) });
    expect(failed.caches[0]).toMatchObject([{ write: 'not-written', detail: expect.stringContaining('disk full') }]);
    const beaten = await run({ config: storing({ write: async () => false }) });
    expect(beaten.caches[0]).toMatchObject([{ write: 'superseded' }]);
  });

  it('says why a recording that broke its step is still there', async () => {
    open(acting(SHOWS_TWO));
    await run();
    const { source } = onlyReplay(project!);
    write(suite(`  await screen.getByRole('button').tap();\n  await agent.act('${ACT}');`));
    const { caches, exitCode } = await run({
      scripts: { [ACT]: () => [{ tool: 'complete_step', input: { status: 'failed', summary: 'stuck' } }] },
      config: storing({
        read: async () => ({ status: 'hit', source, version: '1' }),
        delete: async () => { throw new Error('store is read-only'); },
        write: async () => true,
      }),
    });
    expect(exitCode).toBe(1);
    expect(caches[0]).toMatchObject([{ write: 'kept', detail: expect.stringContaining('store is read-only') }]);
  });
});

describe('when a run reads and writes recordings', () => {
  aroundEach(withAcceleratedClock);

  it('leaves the cache alone with --no-cache, and only replays from it in CI', async () => {
    open(acting(SHOWS_TWO));
    expect(await run({ noCache: true })).toMatchObject({ exitCode: 0, caches: [[]] });
    expect(replayFiles(project!)).toEqual([]);

    await run();
    const recorded = onlyReplay(project!);
    expect(await run({ noCache: true })).toMatchObject({ exitCode: 0, caches: [[]] });
    const { calls, caches } = await run({ config: { cache: {} }, env: { ...process.env, CI: '1' } });
    expect(calls).toBe(0);
    expect(caches).toEqual([[{ mode: 'self-finalized', replayedActions: 2, totalActions: 2, entry: recorded.header['key'], recordedBy: { provider: 'scripted', model: 'coder' } }]]);
    expect(onlyReplay(project!)).toEqual(recorded);
    rmSync(recorded.file);
    expect((await run({ config: { cache: {} }, env: { ...process.env, CI: '1' } })).calls).toBeGreaterThan(0);
    expect(replayFiles(project!)).toEqual([]);
  });

  it('replays again on a retry under --strict-cache, and fails a step it never recorded once', async () => {
    open(acting(`  if (existsSync('fail-once')) {
    rmSync('fail-once');
    throw new Error('the first attempt fails');
  }
${SHOWS_TWO}`).replaceAll("'fail-once'", "new URL('../fail-once', import.meta.url)"));
    const strict = { strictCache: true, config: { retries: 1 } };
    const missing = await run(strict);
    expect(missing).toMatchObject({ calls: 0, exitCode: 2, caches: [[{ mode: 'missed', reason: 'no-entry' }]] });
    expect(missing.outcome.results[0]?.attempts[0]?.error?.code).toBe('REPLAY_MISSING');

    await run();
    const recorded = onlyReplay(project!);
    writeFileSync(path.join(project!.dir, 'fail-once'), '');
    const retried = await run(strict);
    expect(retried).toMatchObject({ calls: 0, exitCode: 0, caches: [[{ mode: 'self-finalized' }], [{ mode: 'self-finalized' }]] });
    expect(onlyReplay(project!)).toEqual(recorded);
  });

  it('names what changed when the key of a recording did, and records the step again', async () => {
    open(acting(SHOWS_TWO));
    await run();
    const { header } = onlyReplay(project!);
    const rekeyed = (scripts: Record<string, StepScript>): Partial<E2EConfig> => ({ agents: { default: { model: codingModel(scripts).model, context: 'The counter starts at zero.' } } });

    const stale = (await run({ strictCache: true, config: rekeyed({}) })).outcome.results[0]?.attempts[0]?.error;
    expect(stale?.code).toBe('REPLAY_STALE');
    expect(stale?.message).toContain(`key ${String(header['key'])}`);
    expect(stale?.message).toContain("the agent's context (its context, or the test's agentContext) changed");

    expect((await run({ config: rekeyed({ [ACT]: twoTaps }) })).exitCode).toBe(0);
    expect(replayFiles(project!)).toHaveLength(2);
    expect((await run({ strictCache: true, config: rekeyed({}) })).exitCode).toBe(0);
  });

  it('records each target apart, and serves the second repeat from the first', async () => {
    open(acting(SHOWS_TWO));
    const targets = [counterTarget('left'), counterTarget('right')];
    const { caches, exitCode } = await run({ repeatEach: 2, config: { targets } });
    expect(exitCode).toBe(0);
    expect(caches.flat().map(({ mode }) => mode).toSorted()).toEqual(['missed', 'missed', 'self-finalized', 'self-finalized']);
    expect(replayFiles(project!).map(({ header }) => String(header['target'])).toSorted((a, b) => a.localeCompare(b))).toEqual(['left', 'right']);
  });

  it('replays a navigation on the origin the app runs on now', async () => {
    project = createProject({ 'tests/count.e2e.ts': `import { test, expect } from 'e2e';
test('opens the cart', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('open the cart');
  await expect(screen.getByRole('heading', 'Your cart')).toBeVisible();
});` });
    const first = await startShopApp();
    const second = await startShopApp();
    try {
      const on = (url: string): Partial<E2EConfig> => ({ targets: [{ ...webTarget('web', url), appIdentity: 'shop' }] });
      const cart: StepScript = { code: ["await screen.navigate('/cart');"], check: "await expect(screen.getByRole('heading')).toHaveText('Your cart');" };
      expect((await run({ scripts: { 'open the cart': cart }, config: on(first.url) })).exitCode).toBe(0);
      const { file, header } = onlyReplay(project);
      expect(path.basename(file)).toMatch(/^count-opens-the-cart\.[a-f0-9]{16}\.replay\.md$/u);
      expect(header['test']).toBe('tests/count.e2e.ts::opens the cart');
      await first.close();
      const { calls, exitCode } = await run({ strictCache: true, config: on(second.url) });
      expect({ calls, exitCode }).toEqual({ calls: 0, exitCode: 0 });
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe('a recorded extraction', () => {
  const READ = 'the count';
  const extracting = (after: string): string => suite(`  const count = await agent.extract('${READ}', { schema: z.string() });\n${after}`).replace("import { test", "import { z } from 'zod';\nimport { test");
  const scripts: Record<string, StepScript> = { [READ]: { answer: '0', code: "return screen.getByRole('status').textContent();" } };

  it('is dropped once a check on what it read fails, and saved again after a run that passes', async () => {
    open(extracting("  expect(count).toBe('0');"));
    expect(await run({ scripts })).toMatchObject({ calls: 1, exitCode: 0, caches: [[{ write: 'saved' }]] });

    write(extracting("  expect(count).toBe('1');"));
    expect(await run({ scripts })).toMatchObject({ calls: 0, exitCode: 1, caches: [[{ mode: 'self-finalized', write: 'evicted' }]] });
    expect(replayFiles(project!)).toEqual([]);
  });

  it('is saved only when the run may write, and credits the judge, not the model that acts', async () => {
    open(extracting("  expect(count).toBe('0');"));
    const config = { agents: { default: { model: offline, judge: codingModel(scripts).model } } };
    expect(await run({ config: { ...config, cache: 'read-only' } })).toMatchObject({ exitCode: 0 });
    expect(replayFiles(project!)).toEqual([]);
    expect(await run({ config })).toMatchObject({ exitCode: 0 });
    expect(onlyReplay(project!).header).toMatchObject({ kind: 'extract', recordedBy: { provider: 'scripted', model: 'coder' } });
    expect(await run({ scripts, config: { cache: 'read-only' } })).toMatchObject({ calls: 0, exitCode: 0 });
  });

  it('keeps the secrets of its instruction out of its file', async () => {
    open(extracting("  expect(count).toBe('0');").replace(`'${READ}'`, "'the count of private-token-987'"));
    const secrets = { account: 'private-token-987' };
    await run({ scripts: { 'the count of <secret:account>': scripts[READ]! }, config: { secrets } });
    expect(onlyReplay(project!).source).not.toContain('private-token-987');
    expect(await run({ strictCache: true, config: { secrets } })).toMatchObject({ calls: 0, exitCode: 0 });
  });

  it.each(['read-write', 'read-only'] as const)('says why it asked the judge on a %s run', async (cache) => {
    open(extracting(''));
    await run({ scripts });
    const { file } = onlyReplay(project!);

    write(extracting("  if (existsSync('fail-once')) {\n    rmSync('fail-once');\n    throw new Error('flaky');\n  }").replaceAll("'fail-once'", "new URL('../fail-once', import.meta.url)"));
    writeFileSync(path.join(project!.dir, 'fail-once'), '');
    const retried = await run({ scripts, config: { cache, retries: 1 } });
    expect(retried.caches.map(([extraction]) => extraction?.reason)).toEqual([undefined, 'retry']);

    copyFileSync(file, path.join(path.dirname(file), `copy.${path.basename(file).split('.')[1]!}.replay.md`));
    const { caches } = await run({ scripts, config: { cache } });
    expect(caches[0]).toMatchObject([{ reason: 'invalid-entry', detail: expect.stringContaining(path.basename(file)) }]);
  });

  it('leaves the judge its time when the cache store never answers', async () => {
    open(extracting('').replace('{ schema', '{ timeout: 4000, schema'));
    const read = vi.fn(() => new Promise<never>(() => {}));
    const { calls, exitCode } = await run({ scripts, config: { cache: { mode: 'read-write', store: { writable: true, read, write: async () => true } } } });
    expect(read).toHaveBeenCalledOnce();
    expect({ calls, exitCode }).toEqual({ calls: 1, exitCode: 0 });
  });

  it('is never made or read for an agent whose executor keeps out of the cache', async () => {
    open(extracting("  expect(count).toBe('0');"));
    const uncached = (): { readonly config: Partial<E2EConfig>; readonly calls: readonly unknown[] } => {
      const { calls, model } = codingModel(scripts);
      return { calls, config: { agents: { default: { executor: { name: 'mine', version: '1', cache: 'off', model, runStep: async () => ({ status: 'passed', summary: 'done' }) } } } } };
    };
    await run({ scripts });
    const recorded = onlyReplay(project!);

    const { calls, config } = uncached();
    expect(await run({ config })).toMatchObject({ exitCode: 0, caches: [[]] });
    expect(calls).toHaveLength(1);
    expect(onlyReplay(project!)).toEqual(recorded);

    const strict = uncached();
    const { outcome } = await run({ config: strict.config, strictCache: true });
    expect(outcome.results[0]?.attempts[0]?.error?.code).toBe('REPLAY_MISSING');
    expect(strict.calls).toEqual([]);
  });
});

describe('a judgment whose code cannot be recorded', () => {
  aroundEach(withAcceleratedClock);

  it('keeps the answer of agent.extract when its code is still running at the timeout', async () => {
    open(suite(`  expect(await agent.extract('${CLAIM}', { timeout: 8000, schema: z.string() })).toBe('two');`).replace('import { test', "import { z } from 'zod';\nimport { test"));
    const stuck: StepScript = { answer: 'two', code: "await screen.getByRole('status').textContent();\nawait new Promise(() => undefined);" };
    const { caches, exitCode, outcome } = await run({ scripts: { [CLAIM]: stuck } });
    expect(outcome.results[0]?.attempts[0]?.error).toBeUndefined();
    expect(exitCode).toBe(0);
    expect(caches[0]).toMatchObject([{ write: 'not-recorded', detail: expect.stringContaining('did not finish') }]);
  });

  it.each([
    ['a source that is not text', { status: 'hit', source: { body: 'x' }, version: '1' }],
    ['no version', { status: 'hit', source: 'x' }],
    ['nothing at all', undefined],
  ])('asks the model when a cache store of the project answers with %s', async (_what, found) => {
    open(acting(SHOWS_TWO));
    const store = { writable: true, read: async () => found as never, write: async () => true };
    const { exitCode, caches } = await run({ config: { cache: { mode: 'read-write', store } } });
    expect(exitCode).toBe(0);
    expect(caches[0]).toMatchObject([{ mode: 'missed', reason: 'invalid-entry', detail: expect.stringContaining('cache.store.read()') }]);
  });
});

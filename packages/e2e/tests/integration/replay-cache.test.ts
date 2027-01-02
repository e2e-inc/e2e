import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';
import type { StepCacheInfo } from '@e2e-dev/core/lib/run/steps';
import type { CacheStore, E2EConfig } from '../../src/index.ts';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { editReplay, onlyReplay, replayFiles } from '../helpers/replay-files.ts';
import { counterTarget, createProject, runExisting, webTarget, type FixtureProject, type RunOutcome, type RunOptions } from '../helpers/run-project.ts';
import { createScriptedInstance } from '../helpers/scripted-model.ts';
import { startShopApp } from '../helpers/shop-app.ts';
import { conclude, stepModel, tap, use, type StepScript } from '../helpers/step-model.ts';

const ACT = 'increment the counter twice';
const twoTaps: StepScript = {
  turns: [[tap(/button "Increment"/u), tap(/button "Increment"/u)]],
  verify: [{ role: 'status', check: 'exact', expected: '2' }],
};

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
  const { calls, model } = stepModel(scripts);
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
      scripts: { [ACT]: () => [conclude('failed', 'stuck')] },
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
    expect(caches).toEqual([[{ mode: 'self-finalized', replayedActions: 2, totalActions: 2, entry: recorded.header['key'], recordedBy: { provider: 'scripted', model: 'steps' } }]]);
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
    const rekeyed = (scripts: Record<string, StepScript>): Partial<E2EConfig> => ({ agents: { default: { model: stepModel(scripts).model, context: 'The counter starts at zero.' } } });

    const stale = (await run({ strictCache: true, config: rekeyed({}) })).outcome.results[0]?.attempts[0]?.error;
    expect(stale?.code).toBe('REPLAY_STALE');
    expect(stale?.message).toContain(`key ${String(header['key'])}`);
    expect(stale?.message).toContain("the agent's context (its context, or the test's agentContext) changed");

    expect((await run({ config: rekeyed({ [ACT]: twoTaps }) })).exitCode).toBe(0);
    expect(replayFiles(project!)).toHaveLength(2);
    expect((await run({ strictCache: true, config: rekeyed({}) })).exitCode).toBe(0);
  });

  it.each([
    { left: 'another context', says: "the agent's context (its context, or the test's agentContext) changed", context: 'The counter starts at zero.' },
    { left: 'another title', says: 'the same step of "tests/count.e2e.ts::counts"', from: "test('counts'", to: "test('counts up'" },
    { left: 'another instruction', says: 'another instruction, params, or agent of this test', from: `agent.act('${ACT}')`, to: "agent.act('tap it twice')" },
  ])('says where hand edits are that were left behind under $left', async ({ says, context, from = '', to = '' }) => {
    open(acting(SHOWS_TWO));
    await run();
    editReplay(project!, '\n```\n', '\nawait app.open;\n```\n');
    const edited = onlyReplay(project!);
    expect((await run()).caches[0]?.[0]?.detail).toBeUndefined();

    write(acting(SHOWS_TWO).replace(from, to));
    const agents = () => ({ default: { model: stepModel({ [ACT]: twoTaps, 'tap it twice': twoTaps }).model, ...(context === undefined ? {} : { context }) } });
    const name = path.basename(edited.file);
    const strict = await run({ strictCache: true, config: { agents: agents() } });
    expect(strict.outcome.results[0]?.attempts[0]?.error?.message).toContain(name);

    const { caches, exitCode } = await run({ config: { agents: agents() } });
    expect(exitCode).toBe(0);
    expect(caches[0]).toMatchObject([{ mode: 'missed', reason: 'no-entry', write: 'saved', detail: expect.stringContaining(name) }]);
    expect(caches[0]?.[0]?.detail).toContain(says);
    expect(replayFiles(project!).find(({ file }) => file === edited.file)?.source).toBe(edited.source);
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
      const cart: StepScript = { turns: [[use('navigate', { url: '/cart' })]], verify: [{ role: 'heading', check: 'exact', expected: 'Your cart' }] };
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

it('uses the explicit act timeout for a late reply in strict replay without sending again', async () => {
  const REPLY_DELAY_MS = 22_000;
  const STEP_TIMEOUT_MS = 30_000;
  const SHORT_TIMEOUT_MS = 10_000;
  const SLOW_READ_MS = 1_200;
  const STALLED_READ_MS = 5_000;
  const CHAT = 'Send once and wait for a reply';
  const chat = (options: { readonly timeout?: number }): string => `import { test, expect } from 'e2e';
test('chat', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('${CHAT}', ${JSON.stringify(options)});
  await expect(screen.getByRole('status')).toHaveText('Received');
});`;
  const send = async (strictCache: boolean, reply: string | undefined, { readMs = 0, stallAfterMs }: { readonly readMs?: number; readonly stallAfterMs?: number } = {}) => {
    const sent = vi.fn();
    let stallAt = Number.POSITIVE_INFINITY;
    const aborted = vi.fn();
    const { engine } = createFakeEngine({
      async onLocate({ signal }) {
        const stalled = Date.now() >= stallAt;
        if (stalled) {
          stallAt = Number.POSITIVE_INFINITY;
          signal.addEventListener('abort', aborted, { once: true });
        }
        const ms = stalled ? STALLED_READ_MS : readMs;
        // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow screen read on the accelerated clock
        if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
      },
      scene(stage) {
        const status = { id: 'reply', role: 'status', name: 'Reply', text: 'Waiting' };
        const on = (): void => {
          sent();
          if (stallAfterMs !== undefined) stallAt = Date.now() + stallAfterMs;
          if (reply !== undefined) stage.after(strictCache ? REPLY_DELAY_MS : 0, () => { status.text = reply; });
        };
        return [{ id: 'send', role: 'button', name: 'Send', on }, status];
      },
    });
    const script: StepScript = { turns: [[tap(/button "Send"/u)]], verify: [{ role: 'status', name: 'Reply', check: 'exact', expected: 'Received' }] };
    const done = await run({ strictCache, scripts: { [CHAT]: script }, config: { retries: 1, targets: [{ name: 'chat', engine }] } });
    expect(aborted).toHaveBeenCalledTimes(stallAfterMs === undefined ? 0 : 1);
    return { ...done, sent: sent.mock.calls.length };
  };
  const ended = ({ calls, sent, outcome }: Awaited<ReturnType<typeof send>>) => ({ calls, sent, codes: outcome.results[0]?.attempts.map(({ error }) => error?.code) });
  const passed = { calls: 0, sent: 1, codes: [undefined] };
  const stale = { calls: 0, sent: 1, codes: ['REPLAY_STALE'] };

  await withAcceleratedClock(async () => {
    open(chat({ timeout: STEP_TIMEOUT_MS }));
    expect((await send(false, 'Received')).exitCode).toBe(0);
    expect(ended(await send(true, 'Received'))).toEqual(passed);
    expect(ended(await send(true, 'Rejected', { readMs: SLOW_READ_MS })), 'wrong reply').toEqual(stale);
    expect(ended(await send(true, 'Rejected', { stallAfterMs: 26_500 })), 'stalled read').toEqual(stale);
    const missing = await send(true, undefined);
    expect(ended(missing), 'no reply').toEqual(stale);
    expect(missing.outcome.results[0]?.attempts[0]?.error?.message).toContain('Waiting');
    write(chat({ timeout: SHORT_TIMEOUT_MS }));
    expect(ended(await send(true, undefined, { stallAfterMs: 6_000 })), 'early stalled read').toEqual(stale);
    write(chat({}));
    expect(ended(await send(true, 'Received')), 'no explicit timeout').toEqual(stale);
  });
}, 60_000);

describe('a cache store of the project', () => {
  aroundEach(withAcceleratedClock);

  it.each([
    ['a source that is not text', { status: 'hit', source: { body: 'x' }, version: '1' }],
    ['no version', { status: 'hit', source: 'x' }],
    ['nothing at all', undefined],
  ])('that answers with %s makes the step ask the model', async (_what, found) => {
    open(acting(SHOWS_TWO));
    const store = { writable: true, read: async () => found as never, write: async () => true };
    const { exitCode, caches } = await run({ config: { cache: { mode: 'read-write', store } } });
    expect(exitCode).toBe(0);
    expect(caches[0]).toMatchObject([{ mode: 'missed', reason: 'invalid-entry', detail: expect.stringContaining('cache.store.read()') }]);
  });
});

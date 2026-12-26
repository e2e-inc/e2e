import path from 'node:path';
import { EngineError, isTimeoutReason, type EngineCall } from '@e2e-dev/core/lib/engine/index';
import { describe, expect, it } from 'vitest';
import type { E2EConfig } from '../../src/index.ts';
import { createFakeEngine, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { createProject, resultByTitle, runProject } from '../helpers/run-project.ts';

const sessionModule = new URL('../../dist/session/host.js', import.meta.url).href;
const { SessionHost } = (await import(sessionModule)) as typeof import('../../src/session/host.ts');
const resolveModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');

function unanswered(_expression: unknown, call: EngineCall): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    call.signal.addEventListener(
      'abort',
      () => reject(isTimeoutReason(call.signal.reason) ? call.signal.reason : new EngineError('CANCELLED', 'locate cancelled', { retryable: false })),
      { once: true },
    );
  });
}

const hungEngine = (): FakeEngineHandle => createFakeEngine({ locate: unanswered });

const locateBudgets = (fake: FakeEngineHandle): number[] => fake.operations.filter((operation) => operation.method === 'locate').map((operation) => operation.timeoutMs);

const ROUNDS = 5;

const BODY = `import { test } from 'e2e';

for (let round = 1; round <= ${ROUNDS}; round++) {
  test(\`waits past its timeout, round \${round}\`, { timeout: 300 }, async ({ screen }) => {
    await test.step('Wait for a button', async () => {
      await screen.getByRole('button', { name: 'Never' }).waitFor({ timeout: 60_000 });
    });
  });
}
`;

const TRIGGERS = `import { expect, test } from 'e2e';
import { setTimeout as sleep } from 'node:timers/promises';

const cut = (wait) => expect(wait).rejects.toMatchObject({ code: 'ACTION_FAILED' });

test.describe('hook', () => {
  test.beforeEach(({ context, screen }) => cut(context.waitForScreen(async () => {
    await sleep(300);
    await screen.navigate('https://example.test/late');
  }, { timeout: 100 })));
  test('hook trigger', () => sleep(400));
});

test('late verdict', async ({ context }) => {
  await cut(context.waitForScreen(async () => { await sleep(200); test.fail(); }, { timeout: 60 }));
  await sleep(300);
  throw new Error('real failure');
});

test('launch', async ({ context, launch }) => {
  await cut(context.waitForScreen(() => launch({ name: 'guest', overrides: { hang: true } }), { timeout: 100 }));
});

test('extended', { timeout: 400 }, async ({ context }) => {
  let opened;
  await context.waitForScreen(async () => {
    test.setTimeout(5_000);
    await sleep(500);
    opened = sleep(300).then(() => context.newScreen());
  }, { timeout: 0 });
  await opened;
});

test.describe('teardown', () => {
  test.afterEach(({ screen }) => screen.navigate('https://example.test/cleanup'));
  test('sent input', ({ context, screen }) => cut(context.waitForScreen(() => screen.navigate('https://example.test/slow'), { timeout: 100 })));
});
`;

const ONE = `import { test } from 'e2e';

test('waits past its timeout', { timeout: 300 }, async ({ screen }) => {
  await screen.getByRole('button', { name: 'Never' }).waitFor({ timeout: 60_000 });
});
`;

const AFTER = `import { afterEach, test } from 'e2e';

afterEach(async ({ screen }) => {
  await screen.getByRole('button', { name: 'Never' }).waitFor({ timeout: 60_000 });
});

test('passes, then waits in afterEach', async () => {});
`;

describe('a step waiting on the engine at its deadline', () => {
  it('times the test out and cancels the step', async () => {
    const fake = hungEngine();
    const { outcome, project } = await runProject({ 'tests/body.e2e.ts': BODY }, { config: engineConfig(fake.engine, { retries: 0 }) });
    try {
      expect(locateBudgets(fake).length).toBeGreaterThanOrEqual(ROUNDS);
      for (const budget of locateBudgets(fake)) expect(budget).toBeLessThanOrEqual(300);
      for (let round = 1; round <= ROUNDS; round++) {
        const result = resultByTitle(outcome, `waits past its timeout, round ${round}`);
        const attempt = result.attempts[0]!;
        expect(result.status, JSON.stringify(attempt.error)).toBe('timed-out');
        expect(attempt.error).toMatchObject({ code: 'TEST_TIMEOUT' });
        expect(attempt.steps.map((step) => [step.api, step.status, step.error?.code])).toEqual([
          ['test.step', 'cancelled', undefined],
          ['locator.waitFor', 'cancelled', 'CANCELLED'],
        ]);
      }
    } finally {
      project.cleanup();
    }
  });

  it('times an afterEach hook out', async () => {
    const fake = hungEngine();
    const { outcome, project } = await runProject({ 'tests/after.e2e.ts': AFTER }, { config: engineConfig(fake.engine, { cleanupTimeout: 300, retries: 0 }) });
    try {
      for (const budget of locateBudgets(fake)) expect(budget).toBeLessThanOrEqual(300);
      const attempt = resultByTitle(outcome, 'passes, then waits in afterEach').attempts[0]!;
      expect(attempt.error).toMatchObject({ code: 'TEST_TIMEOUT', phase: 'afterEach', message: 'afterEach hook timed out' });
      expect(attempt.steps.map((step) => [step.api, step.status, step.error?.code])).toEqual([['locator.waitFor', 'cancelled', 'CANCELLED']]);
    } finally {
      project.cleanup();
    }
  });

  it('times out a test an e2e mcp session runs', async () => {
    const fake = hungEngine();
    const project = createProject({ 'tests/one.e2e.ts': ONE });
    const sessions = new SessionHost({
      locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
      loadConfig: async (configPath) => ({
        ...resolveConfig(engineConfig(fake.engine, { retries: 0 }) as E2EConfig as never, { projectRoot: project.dir, env: {}, configPath }),
        configPath,
      }),
      loadEngineConfig: () => Promise.reject(new Error('this session opens on the config')),
      env: {},
      headed: false,
      log: () => undefined,
    });
    try {
      const opened = await sessions.open({ test: 'tests/one.e2e.ts' });
      expect(opened.text).toMatch(/^Test "waits past its timeout" .* timed out after \S+; 1 step ran\.\nTEST_TIMEOUT: test timed out after 300 ms in phase body\n/);
      for (const budget of locateBudgets(fake)) expect(budget).toBeLessThanOrEqual(300);
    } finally {
      await sessions.close('done');
      project.cleanup();
    }
  });
});

it('cancels what a waitForScreen trigger left running, and waits for input already sent', async () => {
  const events: string[] = [];
  const fake = createFakeEngine({
    screens: { open: true },
    async onOpen({ overrides, signal }) {
      if (overrides === undefined || !('hang' in overrides)) return;
      await new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    },
    async onNavigate(url) {
      events.push(`start ${url}`);
      // oxlint-disable-next-line e2e/no-test-sleep -- input that outlasts the wait
      if (url.endsWith('/slow')) await new Promise((resolve) => { setTimeout(resolve, 400); });
      events.push(`end ${url}`);
    },
  });
  const { outcome, project } = await runProject({ 'tests/triggers.e2e.ts': TRIGGERS }, { config: engineConfig(fake.engine, { retries: 0, workers: 1 }) });
  try {
    const attempt = (name: string) => resultByTitle(outcome, name).attempts[0]!;
    for (const name of ['hook trigger', 'launch', 'extended', 'sent input']) expect(attempt(name).error, name).toBeUndefined();
    expect(attempt('late verdict')).toMatchObject({ status: 'failed', error: { message: 'real failure' } });
    expect(attempt('sent input').steps.map((step) => [step.api, step.status])).toContainEqual(['screen.navigate', 'cancelled']);
    expect(events).toEqual(['start https://example.test/slow', 'end https://example.test/slow', 'start https://example.test/cleanup', 'end https://example.test/cleanup']);
  } finally {
    project.cleanup();
  }
});

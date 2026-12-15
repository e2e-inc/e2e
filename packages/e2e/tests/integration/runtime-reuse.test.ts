import { expect, it } from 'vitest';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { resultByTitle, runProject } from '../helpers/run-project.ts';

it('retires the shared runtime if a second context fails to close', async () => {
  const fake = createFakeEngine({
    onClose: (index) => { if (index === 1) throw new Error('disposal refused'); },
  });
  const suite = `import { test, expect } from 'e2e';
    test('reuse', async ({ context }) => {
      const bob = await context.create({ name: 'bob' });
      await expect(bob.close()).rejects.toThrow('disposal refused');
      await expect(context.create({ name: 'carol' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    });`;
  const { outcome, project } = await runProject({ 'tests/reuse.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'reuse').attempts[0]!;
    expect(attempt.error).toBeUndefined();
    expect(attempt.cleanup).toBe('failed');
    expect(attempt.secondaryErrors.map((error) => error.message)).toEqual([expect.stringContaining('disposal refused')]);
    expect(fake.stats()).toMatchObject({ opens: 2, disposes: 1 });
  } finally {
    project.cleanup();
  }
});

it('replaces the runtime when a guest is still flushing at the cleanup deadline', async () => {
  const fake = createFakeEngine({ onFlush: (index) => index === 1 ? new Promise<void>(() => {}) : undefined });
  const { outcome, project } = await runProject({
    'tests/reuse.e2e.ts': `import { test } from 'e2e';
      test('first', async ({ context }) => { await context.create({ name: 'guest' }); });
      test('next', async () => {});`,
  }, { config: engineConfig(fake.engine, { cleanupTimeout: 200 }) });
  try {
    expect(resultByTitle(outcome, 'first').attempts[0]?.secondaryErrors).toContainEqual(expect.objectContaining({ code: 'CLEANUP_TIMEOUT' }));
    expect(resultByTitle(outcome, 'next').status).toBe('passed');
    expect(fake.stats().starts).toBe(2);
  } finally {
    project.cleanup();
  }
});

it('remembers a failed startup for all independent tests on this worker', async () => {
  const fake = createFakeEngine({ onStart: () => { throw new Error('startup refused'); } });
  const suite = `import { test } from 'e2e';
    for (const name of ['one', 'two', 'three']) test(name, async () => {});`;
  const { outcome, project } = await runProject({ 'tests/boot.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    for (const name of ['one', 'two', 'three']) {
      expect(resultByTitle(outcome, name).attempts[0]?.error?.message).toContain('startup refused');
    }
    expect(fake.stats()).toMatchObject({ starts: 1, opens: 0 });
  } finally {
    project.cleanup();
  }
});

it('retries a timed-out launch on a fresh runtime', async () => {
  const fake = createFakeEngine({
    onOpen: ({ signal }, index) => {
      if (index === 0) return new Promise<void>((resolve) => signal.addEventListener('abort', () => setTimeout(resolve, 5)));
    },
  });
  const { outcome, project } = await runProject({
    'tests/retry.e2e.ts': "import { test } from 'e2e'; test('launch', async () => {});",
  }, { config: engineConfig(fake.engine, { retries: 1, launchTimeout: 200 }) });
  try {
    const result = resultByTitle(outcome, 'launch');
    expect(result.attempts[0]?.error?.code).toBe('LAUNCH_TIMEOUT');
    expect(result.status).toBe('flaky');
    expect(fake.stats().starts).toBe(2);
  } finally {
    project.cleanup();
  }
});

it('reports a failed runtime close once and replaces it before the next test', async () => {
  const fake = createFakeEngine({
    storage: true,
    onClose: (index) => { if (index === 0) throw new Error('first disposal failed'); },
    onDispose: () => { if (fake.stats().disposes === 1) throw new Error('runtime close failed'); },
  });
  const suite = `import { test } from 'e2e';
    test('first', async ({ context }) => { await context.storage.get(); });
    test('next', async ({ context }) => { await context.storage.get(); });`;
  const { outcome, project } = await runProject({ 'tests/reuse.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    expect(resultByTitle(outcome, 'first').attempts[0]?.cleanup).toBe('failed');
    expect(resultByTitle(outcome, 'next').status).toBe('passed');
    expect(outcome.report.run.errors).toMatchObject([{ phase: 'cleanup', message: expect.stringContaining('runtime close failed') }]);
    expect(fake.stats()).toMatchObject({ starts: 2, opens: 2, disposes: 2 });
  } finally {
    project.cleanup();
  }
});

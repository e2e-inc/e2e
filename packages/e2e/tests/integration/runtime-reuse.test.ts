import { expect, it } from 'vitest';
import { defineEngine } from '../helpers/engine-runtime.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { resultByTitle, runProject } from '../helpers/run-project.ts';
import { shop } from '../helpers/core-shop.ts';

it.each(['restore', 'close', 'clean recovery'])('only reuses the runtime after a clean disposal (%s)', async (mode) => {
  const fake = createFakeEngine({
    storage: true,
    scene: shop,
    onRestore: () => { if (mode !== 'close') throw new Error('restore refused'); },
    onClose: (index) => { if (index === 1 && mode !== 'clean recovery') throw new Error('disposal refused'); },
  });
  const clean = mode === 'clean recovery';
  const suite = `import { test, expect } from 'e2e';
    test('reuse', async ({ context }) => {
      const storage = await context.storage.get();
      const open = context.create({ name: 'bob', storage });
      ${mode === 'close'
        ? "await expect((await open).close()).rejects.toThrow('disposal refused')"
        : "await expect(open).rejects.toThrow('restore refused')"}
      const next = context.create({ name: 'carol' });
      ${clean ? 'await (await next).close()' : "await expect(next).rejects.toMatchObject({ code: 'ENGINE_FAILURE' })"}
      await context.storage.get();
    });`;
  const { outcome, project } = await runProject({ 'tests/reuse.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'reuse').attempts[0]!;
    expect(attempt.error).toBeUndefined();
    expect(attempt.cleanup).toBe(clean ? 'complete' : 'failed');
    expect(attempt.secondaryErrors.map((error) => error.message)).toEqual(clean ? [] : [expect.stringContaining('disposal refused')]);
    expect(fake.stats()).toMatchObject({ opens: clean ? 3 : 2, disposes: 1 });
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

it('replaces a retired runtime before the next independent test', async () => {
  const fake = createFakeEngine({
    storage: true,
    onClose: (index) => { if (index === 0) throw new Error('first disposal failed'); },
  });
  const suite = `import { test } from 'e2e';
    test('first', async ({ context }) => { await context.storage.get(); });
    test('next', async ({ context }) => { await context.storage.get(); });`;
  const { outcome, project } = await runProject({ 'tests/reuse.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    expect(resultByTitle(outcome, 'first').attempts[0]?.cleanup).toBe('failed');
    expect(resultByTitle(outcome, 'next').status).toBe('passed');
    expect(fake.stats()).toMatchObject({ starts: 2, opens: 2, disposes: 2 });
  } finally {
    project.cleanup();
  }
});

it('keeps profile errors inside the test and closes its serial session', async () => {
  const fake = createFakeEngine();
  let first = true;
  const engine = defineEngine({
    ...fake.engine,
    replayProfile: () => {
      if (!first) return undefined;
      first = false;
      throw new Error('cannot resolve profile');
    },
  });
  const suite = `import { test } from 'e2e';
    test.describe('group', { serial: true }, () => {
      test('bad profile', async () => {});
    });
    test('independent', async () => {});`;
  const { outcome, project } = await runProject({ 'tests/profile.e2e.ts': suite }, {
    config: engineConfig(engine, { cache: 'read-only' }),
  });
  try {
    expect(outcome.report.run.serialGroups[0]?.attempts[0]?.members[0]?.error?.message).toContain('cannot resolve profile');
    expect(resultByTitle(outcome, 'independent').status).toBe('passed');
    expect(fake.stats()).toMatchObject({ opens: 2, closes: 2 });
  } finally {
    project.cleanup();
  }
});

/**
 * A context a test made with `context.create()` and closed: a value it
 * resolved from a provider stays redacted on the test's own screen, and out
 * of everything the run wrote, until the test ends. And `launch()` from
 * `@e2e-dev/core` opens no context inside a running test.
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { contentsUnder, resultByTitle, runProject } from '../helpers/run-project.ts';

const CODE_VALUE = 'one-time-code-558201';

const MADE = `import { test, expect, secrets } from 'e2e';

test('the test session shows a value only a context it closed resolved', async ({ app, screen, context }) => {
  await app.open();
  const guest = await context.create({ name: 'guest' });
  await guest.app.open('/');
  await guest.screen.getByLabel('Code').fill(secrets.get('CODE'));
  await guest.close();
  globalThis.madeContextSecretTree = await screen.tree();
  await expect(screen.getByText('never on the screen')).toBeVisible();
});
`;

describe('secrets of a context a test made and closed', { timeout: 60_000 }, () => {
  it('stay redacted on the test\'s own screen until the test ends', async () => {
    const fake = createFakeEngine({
      scene: () => [
        { id: 'sms', role: 'paragraph', name: '', text: `your code is ${CODE_VALUE}` },
        { id: 'code', role: 'textbox', name: 'Code', value: '' },
      ],
    });
    const { outcome, project } = await runProject(
      { 'tests/made.e2e.ts': MADE },
      { config: engineConfig(fake.engine, { secrets: { CODE: () => CODE_VALUE }, trace: 'on', actionTimeout: 300, assertionTimeout: 200 }) },
    );
    try {
      expect(resultByTitle(outcome, 'the test session shows a value only a context it closed resolved').attempts[0]?.error?.code).toBe('ASSERTION_FAILED');
      expect((globalThis as { madeContextSecretTree?: string }).madeContextSecretTree).toContain('your code is <secret:CODE>');
      expect(JSON.stringify(outcome)).not.toContain(CODE_VALUE);
      for (const [file, content] of contentsUnder(path.join(project.dir, '.e2e'))) expect(content, file).not.toContain(CODE_VALUE);
    } finally {
      delete (globalThis as { madeContextSecretTree?: string }).madeContextSecretTree;
      project.cleanup();
    }
  });
});

describe('launch() and a running e2e test', { timeout: 60_000 }, () => {
  it('refuses launch() inside the test with INVALID_CONFIG pointing to context.create()', async () => {
    const fake = createFakeEngine();
    const { outcome, project } = await runProject(
      {
        'tests/launch-refused.e2e.ts': `import { test } from 'e2e';
import { launch } from '@e2e-dev/core';
import { createFakeEngine, FAKE_APP } from '../../../helpers/fake-engine.ts';

test('cannot call launch inside a test', async () => {
  await launch(createFakeEngine().engine, { app: FAKE_APP });
});
`,
      },
      { config: engineConfig(fake.engine) },
    );
    try {
      const attempt = resultByTitle(outcome, 'cannot call launch inside a test').attempts[0]!;
      expect(attempt.status).toBe('failed');
      expect(attempt.error).toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('context.create()') });
    } finally {
      project.cleanup();
    }
  });

  it('allows launch() in a worker fixture and launch-1 as a context.create() name', async () => {
    const fake = createFakeEngine();
    const { outcome, project } = await runProject(
      {
        'tests/allowed.e2e.ts': `import { test as base, expect } from 'e2e';
import { launch } from '@e2e-dev/core';
import { createFakeEngine, FAKE_APP } from '../../../helpers/fake-engine.ts';

const test = base.extend<{}, { launchedPlatform: string }>({
  launchedPlatform: [async ({}, use) => {
    const launched = await launch(createFakeEngine().engine, { app: FAKE_APP });
    try {
      await use(launched.platform);
    } finally {
      await launched.close();
    }
  }, { scope: 'worker' }],
});

test('allows a launch-1 context and a worker fixture launch', async ({ app, context, launchedPlatform }) => {
  await app.open();
  expect(launchedPlatform).toBe('fake');
  const named = await context.create({ name: 'launch-1' });
  await named.app.open();
  await named.close();
});
`,
      },
      { config: engineConfig(fake.engine) },
    );
    try {
      const result = resultByTitle(outcome, 'allows a launch-1 context and a worker fixture launch');
      expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
      expect(result.attempts[0]!.steps.some((step) => step.actor === 'launch-1')).toBe(true);
    } finally {
      project.cleanup();
    }
  });
});

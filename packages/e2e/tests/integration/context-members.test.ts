/**
 * What an engine adds to `context` (`EngineExtension`): its members called
 * on context itself, its metadata and platform, its expectations through
 * `expect(context)`, the same on a `context.create()` child, and user
 * fixtures named after a platform.
 */

import { describe, expect, it } from 'vitest';
import { expectable } from '../helpers/engine-runtime.ts';
import { createFakeEngine, FAKE_APP_URL } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { resultByTitle, runProject } from '../helpers/run-project.ts';

const SUITE = `import { test, expect } from 'e2e';

const check = (what, actual, expected) => {
  if (actual !== expected) throw new Error(what + ': ' + JSON.stringify(actual) + ' is not ' + JSON.stringify(expected));
};

const custom = test.extend({
  device: async ({}, use) => { await use('mine'); },
  browser: async ({}, use) => { await use('also mine'); },
});

custom('calls the engine on context', async ({ app, context, device, browser }) => {
  await app.open();
  check('platform', context.platform, 'bell');
  check('metadata', context.metadata.handle, 0);
  check('no nested member', context.bell, undefined);
  await context.ring('context');
  check('device', device, 'mine');
  check('browser', browser, 'also mine');
  await expect(context).toHaveRung(1);
  const child = await context.create({ name: 'child' });
  check('child platform', child.platform, 'bell');
  check('child metadata', child.metadata.handle, 1);
  await child.ring('child');
  await expect(child).toHaveRung(2);
});
`;

describe('context members', () => {
  it('flattens what the engine adds onto context and its children, and leaves fixture names to test.extend', async () => {
    const fake = createFakeEngine({
      platform: 'bell',
      extend: (calls) => (handle, step) => {
        const members = expectable(
          {
            ring: step({ name: 'bell.ring', label: (who: string) => who }, async (_call, who: string) => {
              calls.push(`ring:${who}`);
            }),
          },
          () => ({
            toHaveRung: step({ name: 'expect.toHaveRung', kind: 'assertion' }, async (_call, times: number) => {
              const rung = calls.filter((call) => call.startsWith('ring:')).length;
              if (rung !== times) throw new Error(`rung ${rung} times, expected ${times}`);
            }),
          }),
        );
        return { context: members, metadata: { handle: handle.index } };
      },
    });
    const { outcome, project } = await runProject({ 'tests/bell.e2e.ts': SUITE }, {
      appUrl: FAKE_APP_URL,
      config: engineConfig(fake.engine),
    });
    const result = resultByTitle(outcome, 'calls the engine on context');
    expect(result.attempts[0]?.error).toBeUndefined();
    expect(result.status).toBe('passed');
    expect(fake.extensionCalls).toEqual(['ring:context', 'ring:child']);
    expect(result.attempts[0]!.steps.filter((step) => step.api === 'bell.ring').map((step) => step.label)).toEqual(['context', 'child']);
    assertValidReport(outcome.report);
    project.cleanup();
  }, 60_000);
});

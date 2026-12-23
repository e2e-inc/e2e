import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { judgment } from '../helpers/fake-model.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, runExisting } from '../helpers/run-project.ts';
import { createScriptedInstance, scriptedResult } from '../helpers/scripted-model.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { startWith } from '../helpers/fake-engine.ts';

describe('reported model usage', () => {
  it('blocks live judgments before dispatch even without a replay cache or on a retryable run', async () => {
    const project = createProject({ 'tests/usage.e2e.ts': `import { test } from 'e2e';
      test('assert', ({ agent }) => agent.assert('ready'));
      test('wait', ({ agent }) => agent.waitFor('ready'));
      test('extract', ({ agent }) => agent.extract('status', {
        schema: { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } },
      }));` });
    let dispatches = 0;
    const model = createScriptedInstance('test', 'usage', async () => {
      dispatches += 1;
      return scriptedResult([{ type: 'text', text: JSON.stringify(judgment(true, 'ready')) }], 'stop');
    });
    try {
      const outcome = await runExisting(project, {
        config: {
          targets: [{ name: 'fake', engine: defineEngine({ platform: 'custom',
            name: 'fake', version: '1', appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([]) }),
          }) }], agents: { default: { model } },
        },
        runOptions: { noModel: true, noCache: true, retries: 2 },
      });
      expect(dispatches).toBe(0);
      expect(outcome.exitCode).toBe(2);
      expect(outcome.results.map((result) => result.attempts.map((attempt) => attempt.error?.code)))
        .toEqual([['MODEL_DISALLOWED'], ['MODEL_DISALLOWED'], ['MODEL_DISALLOWED']]);
      expect(outcome.report.run.usage).toMatchObject({ noModel: true, strictCache: false, modelCalls: 0, maxObservationBytes: 0 });
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it('keeps run totals representable when separate steps overflow their sum', async () => {
    const project = createProject({ 'tests/usage.e2e.ts': `import { test } from 'e2e';
      test('judge twice', async ({ agent }) => {
        await agent.assert('ready');
        await agent.assert('still ready');
      });` });
    const model = createScriptedInstance('test', 'usage', async () => ({
      ...scriptedResult([{ type: 'text', text: JSON.stringify(judgment(true, 'ready')) }], 'stop'),
      usage: { inputTokens: { total: Number.MAX_SAFE_INTEGER }, outputTokens: { total: 0 } },
      providerMetadata: { gateway: { cost: String(Number.MAX_VALUE) } },
    }));
    try {
      const outcome = await runExisting(project, { appUrl: 'http://127.0.0.1:4599', config: {
        targets: [{ name: 'fake', engine: defineEngine({ platform: 'custom',
          name: 'fake', version: '1', appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([]) }),
        }) }], agents: { default: { model } }, cache: 'off',
      } });
      expect(outcome.status).toBe('passed');
      assertValidReport(outcome.report);
      assertValidReport(JSON.parse(readFileSync(path.join(project.dir, '.e2e/report.json'), 'utf8')));
      expect(outcome.report.run.usage).toMatchObject({ modelCalls: 2, pricedModelCalls: 2 });
      expect(outcome.report.run.usage.modelTokens).toBe(Number.MAX_SAFE_INTEGER);
      expect(outcome.report.run.usage).not.toHaveProperty('estimatedCostUsd');
      expect(outcome.results[0]!.attempts[0]!.steps.map((step) => step.model?.estimatedCostUsd))
        .toEqual([Number.MAX_VALUE, Number.MAX_VALUE]);
    } finally {
      project.cleanup();
    }
  });

  it.each([-1, 0.5, NaN])('sanitizes malformed judgment counters (%s) before recording events', async (invalid) => {
    const project = createProject({ 'tests/usage.e2e.ts': `import { test } from 'e2e';
      test('judge', async ({ agent }) => { await agent.assert('ready'); });` });
    const model = createScriptedInstance('test', 'usage', async () => ({
      ...scriptedResult([{ type: 'text', text: JSON.stringify(judgment(true, 'ready')) }], 'stop'),
      usage: { inputTokens: { total: invalid }, outputTokens: { total: 3 } },
      providerMetadata: { gateway: { cost: '0.25' } },
    }));
    try {
      const outcome = await runExisting(project, { appUrl: 'http://127.0.0.1:4599', config: {
        targets: [{ name: 'fake', engine: defineEngine({ platform: 'custom',
          name: 'fake', version: '1', appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([]) }),
        }) }], agents: { default: { model } }, cache: 'off',
      } });
      expect(outcome.status).toBe('passed');
      assertValidReport(outcome.report);
      assertValidReport(JSON.parse(readFileSync(path.join(project.dir, '.e2e/report.json'), 'utf8')));
      const step = outcome.results[0]!.attempts[0]!.steps[0]!;
      expect(step.events.find((event) => event.kind === 'model')?.count).toBe(3);
      expect(step.model).toMatchObject({ calls: 1, inputTokens: 0, outputTokens: 3, peakTokensPerCall: 3,
        tokenAccounting: 'adapter-upper-bound', estimatedCostUsd: 0.25 });
    } finally {
      project.cleanup();
    }
  });

  it('keeps the returned report apart from the usage a run-finished handler changes', async () => {
    const project = createProject({ 'tests/usage.e2e.ts': `import { test } from 'e2e';
      test('judge', async ({ agent }) => { await agent.assert('ready'); });` });
    const model = createScriptedInstance('test', 'usage', async () => ({
      ...scriptedResult([{ type: 'text', text: JSON.stringify(judgment(true, 'ready')) }], 'stop'),
      usage: { inputTokens: { total: 100 }, outputTokens: { total: 20 } },
      providerMetadata: { gateway: { cost: '0.25' } },
    }));
    const seen: unknown[] = [];
    try {
      const outcome = await runExisting(project, {
        appUrl: 'http://127.0.0.1:4599',
        config: {
          targets: [{ name: 'fake', engine: defineEngine({ platform: 'custom',
            name: 'fake', version: '1', appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([]) }),
          }) }], agents: { default: { model } }, cache: 'off',
        },
        runOptions: { onEvent: (event) => {
          if (event.type !== 'run-finished' || event.usage === undefined) return;
          seen.push(event.usage.estimatedCostUsd);
          event.usage.estimatedCostUsd = 25;
        } },
      });
      expect(seen).toEqual([0.25]);
      expect(outcome.report.run.usage.estimatedCostUsd).toBe(0.25);
      expect(JSON.parse(readFileSync(path.join(project.dir, '.e2e/report.json'), 'utf8')).run.usage.estimatedCostUsd).toBe(0.25);
    } finally {
      project.cleanup();
    }
  });
});

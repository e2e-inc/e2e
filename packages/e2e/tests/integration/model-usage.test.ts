import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { judgment } from '../helpers/fake-model.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, resultByTitle, runExisting } from '../helpers/run-project.ts';
import { createScriptedInstance, scriptedResult } from '../helpers/scripted-model.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { startWith } from '../helpers/fake-engine.ts';

const OVER_INPUT_LIMIT = 'x'.repeat(5_000);
const MAX_INPUT_TOKENS = 5_000;
const READY = 'ready';
const READY_ANSWER = JSON.stringify(judgment(true, READY));
const CALL_COST_USD = 0.25;
const CALL_TOKENS = { inputTokens: 100, outputTokens: 20 };

function fakeEngine() {
  return defineEngine({
    platform: 'custom',
    name: 'fake',
    version: '1',
    appIdentity: () => 'fake',
    start: startWith({ observe: async () => snapshot([]) }),
  });
}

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
        targets: [{ name: 'fake', engine: fakeEngine() }], agents: { default: { model } }, cache: 'off',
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
        targets: [{ name: 'fake', engine: fakeEngine() }], agents: { default: { model } }, cache: 'off',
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

  const pricedModel = (onCall: () => void) => createScriptedInstance('test', 'usage', async () => {
    onCall();
    return {
      ...scriptedResult([{ type: 'text', text: READY_ANSWER }], 'stop'),
      usage: { inputTokens: { total: CALL_TOKENS.inputTokens }, outputTokens: { total: CALL_TOKENS.outputTokens } },
      providerMetadata: { gateway: { cost: String(CALL_COST_USD) } },
    };
  });
  const answeringExecutor = (onCall: () => void): StepExecutor => ({
    name: 'house-brain',
    runStep: async () => ({ status: 'passed', summary: 'looked' }),
    async answer() {
      onCall();
      return { text: READY_ANSWER, ...CALL_TOKENS, estimatedCostUsd: CALL_COST_USD };
    },
  });

  it.each([
    { judge: 'a model', api: 'assert', agentWith: (onCall: () => void) => ({ model: pricedModel(onCall) }) },
    { judge: 'a custom executor', api: 'waitFor', agentWith: (onCall: () => void) => ({ executor: answeringExecutor(onCall) }) },
  ])('counts a judgment by $judge only once it is sent, not when maxInputTokens rejects it', async ({ api, agentWith }) => {
    const project = createProject({ 'tests/usage.e2e.ts': `import { test } from 'e2e';
      test('judge twice', async ({ agent }) => {
        await agent.${api}('${READY}');
        await agent.${api}('${OVER_INPUT_LIMIT}');
      });
      test('judge offline', ({ agent }) => agent.${api}('${READY}'));` });
    let requests = 0;
    const answerOnce = () => {
      requests += 1;
      if (requests > 1) throw new Error('provider unavailable');
    };
    try {
      const outcome = await runExisting(project, { config: {
        targets: [{ name: 'fake', engine: defineEngine({ platform: 'custom',
          name: 'fake', version: '1', appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([]) }),
        }) }],
        agents: { default: { ...agentWith(answerOnce), maxInputTokens: MAX_INPUT_TOKENS } },
        cache: 'off',
      } });
      const [, rejected] = outcome.results[0]!.attempts[0]!.steps;
      expect(rejected?.error?.code).toBe('STEP_BUDGET_EXHAUSTED');
      expect(rejected?.metrics?.modelCalls).toBe(0);
      const [failed] = outcome.results[1]!.attempts[0]!.steps;
      expect(failed?.error?.code).toBe('MODEL_PROVIDER_FAILED');
      expect(failed?.metrics?.modelCalls).toBe(1);
      expect(requests).toBe(2);
      expect(outcome.report.run.usage).toMatchObject({ modelCalls: requests, pricedModelCalls: 1, estimatedCostUsd: CALL_COST_USD });
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it('retains billed tokens, cost, and provider accounting across rejected-then-repaired and terminal MODEL_OUTPUT_INVALID judgments', async () => {
    const project = createProject({
      'tests/invalid-usage.e2e.ts': `import { test } from 'e2e';
      test('repaired assert', async ({ agent }) => {
        await agent.assert('repaired');
      });
      test('terminal assert', async ({ agent }) => {
        await agent.assert('terminal');
      });`,
    });
    const responses = [
      {
        text: JSON.stringify({ protocolVersion: 'agent-judgment-1', result: true }),
        input: 300,
        output: 60,
        cacheRead: 100,
        cacheWrite: 20,
        cost: '0.01',
      },
      {
        text: JSON.stringify(judgment(true, 'ready')),
        input: 200,
        output: 40,
        cacheRead: 50,
        cacheWrite: 0,
        cost: '0.005',
      },
      {
        text: 'not valid json',
        input: 120,
        output: 30,
        cacheRead: 0,
        cacheWrite: 0,
        cost: '0.003',
      },
      {
        text: JSON.stringify({ protocolVersion: 'agent-judgment-1', result: false }),
        input: 180,
        output: 25,
        cacheRead: 0,
        cacheWrite: 0,
        cost: '0.004',
      },
    ];
    let index = 0;
    const model = createScriptedInstance('test', 'usage', async () => {
      const next = responses[index++]!;
      return {
        ...scriptedResult([{ type: 'text', text: next.text }], 'stop'),
        usage: {
          inputTokens: {
            total: next.input,
            noCache: next.input - next.cacheRead,
            cacheRead: next.cacheRead,
            cacheWrite: next.cacheWrite,
          },
          outputTokens: { total: next.output, text: next.output, reasoning: 0 },
        },
        providerMetadata: { gateway: { cost: next.cost } },
      };
    });
    try {
      const outcome = await runExisting(project, {
        appUrl: 'http://127.0.0.1:4599',
        config: {
          targets: [{ name: 'fake', engine: fakeEngine() }],
          agents: { default: { model } },
          cache: 'off',
        },
      });
      assertValidReport(outcome.report);
      assertValidReport(JSON.parse(readFileSync(path.join(project.dir, '.e2e/report.json'), 'utf8')));

      expect(outcome.report.run.usage).toMatchObject({ modelCalls: responses.length, pricedModelCalls: responses.length });

      const repaired = resultByTitle(outcome, 'repaired assert');
      expect(repaired.status).toBe('passed');
      const repairedStep = repaired.attempts[0]!.steps[0]!;
      expect(repairedStep.model).toMatchObject({
        calls: 2,
        inputTokens: 500,
        outputTokens: 100,
        peakTokensPerCall: 360,
        cacheReadTokens: 150,
        cacheWriteTokens: 20,
        tokenAccounting: 'provider',
        estimatedCostUsd: 0.015,
      });
      expect(repairedStep.events.filter((event) => event.kind === 'model')).toMatchObject([
        { status: 'passed', count: 360, inputTokens: 300, outputTokens: 60 },
        { status: 'passed', count: 240, inputTokens: 200, outputTokens: 40 },
      ]);
      expect(repairedStep.events.filter((event) => event.kind === 'schema')).toHaveLength(1);

      const terminal = resultByTitle(outcome, 'terminal assert');
      expect(terminal.status).toBe('failed');
      expect(terminal.attempts[0]!.error?.code).toBe('MODEL_OUTPUT_INVALID');
      const terminalStep = terminal.attempts[0]!.steps[0]!;
      expect(terminalStep.model).toMatchObject({
        calls: 2,
        inputTokens: 300,
        outputTokens: 55,
        peakTokensPerCall: 205,
        tokenAccounting: 'provider',
        estimatedCostUsd: 0.007,
      });
      expect(terminalStep.events.filter((event) => event.kind === 'schema')).toHaveLength(2);
    } finally {
      project.cleanup();
    }
  });
});

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelInstance } from '@e2e-dev/core/lib/types';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { onlyReplay, type ReplayFile } from '../helpers/replay-files.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { contentsUnder, counterTarget, createProject, runExisting, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import { stepModel, tap } from '../helpers/step-model.ts';
import { ListReporter } from '../../src/report/list.ts';

const SUITE = `import { test, expect } from 'e2e';
test('model provenance', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice');
  await expect(screen.getByRole('status', 'Counter')).toHaveText('2');
});
`;
const INCREMENT = /button "Increment"/u;
const SHOWS_TWO = [{ role: 'status', name: 'Counter', check: 'exact', expected: '2' }] as const;

function counterModel(modelId: string): { readonly model: ModelInstance; readonly calls: readonly unknown[] } {
  return stepModel({ 'increment the counter twice': { turns: [[tap(INCREMENT)], [tap(INCREMENT)]], verify: SHOWS_TWO } }, modelId);
}

function actStep(outcome: RunOutcome) {
  const step = outcome.results[0]?.attempts[0]?.steps.find(({ api }) => api === 'agent.act');
  if (step === undefined) throw new Error(`no act step ran: ${JSON.stringify(outcome.report.run.errors)}`);
  return step;
}

describe('model attribution on replay', () => {
  let project: FixtureProject;
  let recording: ReplayFile;
  const source = { provider: 'scripted', model: 'model-A' };

  beforeAll(async () => {
    project = createProject({ 'tests/provenance.e2e.ts': SUITE });
    const recorded = await runExisting(project, { config: { targets: [counterTarget('counter')], agents: { default: { model: counterModel('model-A').model } } } });
    expect(recorded.exitCode).toBe(0);
    recording = onlyReplay(project);
    expect(recording.header['recordedBy']).toEqual(source);
  }, 120_000);

  afterAll(() => {
    project?.cleanup();
  });

  it('replays a recording without a model and fails before replay with --no-cache', async () => {
    const config = { targets: [counterTarget('counter')] };
    const replayed = await runExisting(project, { config });
    expect(replayed.exitCode).toBe(0);
    expect(actStep(replayed).cache?.mode).toBe('self-finalized');

    const missed = await runExisting(project, { config, runOptions: { cacheDir: 'empty-cache' } });
    expect(missed.report.run.errors).toEqual([
      expect.objectContaining({ code: 'MODEL_UNAVAILABLE', message: expect.stringContaining('agent.act') }),
    ]);

    const uncached = await runExisting(project, { config, runOptions: { noCache: true } });
    expect(uncached.report.run.errors.map((error) => error.code)).toEqual(['MODEL_UNAVAILABLE']);
    expect(uncached.results[0]?.attempts[0]?.steps.some((step) => step.api === 'agent.act')).toBe(false);
  });

  it.each(['same', 'different', 'absent'])('names the model that recorded the step only when it is another one: %s', async (mode) => {
    const { file, source: original } = recording;
    const before = mode === 'absent' ? original.replace(/^(?:provider|model): .*\n/gmu, '') : original;
    writeFileSync(file, before);
    const lines: string[] = [];
    const list = new ListReporter({ write: (line) => lines.push(line) }, { live: false, colors: false });
    const { model, calls } = counterModel(mode === 'same' ? 'model-A' : 'model-B');
    const replayed = await runExisting(project, {
      config: {
        targets: [counterTarget('counter')],
        agents: { default: { model } }, cache: { mode: 'read-write', strict: true }, trace: 'on',
        reporters: [{ name: 'capture', onEvent: (event) => list.handle(event) }],
      },
    });
    expect(replayed.exitCode).toBe(0);
    expect(calls).toHaveLength(0);
    const step = actStep(replayed);
    expect(step.cache?.mode).toBe('self-finalized');
    expect(step.cache?.recordedBy).toEqual(mode === 'absent' ? undefined : source);
    expect(step.model).toBeUndefined();
    const replayLine = expect.stringContaining('replayed · recorded with scripted/model-A');
    expect(lines.filter((line) => line.includes('recorded with'))).toEqual(mode === 'different' ? [replayLine] : []);
    expect(readFileSync(file, 'utf8')).toBe(before);
    const traces = contentsUnder(path.join(project.dir, '.e2e/results')).filter(([name]) => name.endsWith('trace.md'));
    expect(traces.some(([, text]) => text.includes('recorded with `scripted/model-A`'))).toBe(mode !== 'absent');
    assertValidReport(replayed.report);
  });
});

it.each([true, false])('attributes an executor to its configured model only, configured=%s', async (configured) => {
  const project = createProject({ 'tests/provenance.e2e.ts': SUITE });
  let runs = 0;
  const executor: StepExecutor = {
    name: 'mixed-model', version: '1', cache: 'inherit',
    ...(configured ? { model: counterModel('text-model').model } : {}),
    async runStep({ budgets, actions, observe }) {
      runs += 1;
      budgets.recordModelCall(configured ? { provider: 'scripted', modelId: 'text-model' } : undefined);
      await actions.tap({ id: nodeIdFor((await observe()).text, INCREMENT) });
      budgets.recordModelCall(configured ? { provider: 'decision-provider', modelId: 'decision-model' } : undefined);
      await actions.tap({ id: nodeIdFor((await observe()).text, INCREMENT) });
      return { status: 'passed', summary: 'the counter shows 2', verify: SHOWS_TWO };
    },
  };
  const lines: string[] = [];
  const list = new ListReporter({ write: (line) => lines.push(line) }, { live: false, colors: false });
  const config = { targets: [counterTarget('counter')], agents: { default: { executor } }, reporters: [{ name: 'capture', onEvent: (event: Parameters<ListReporter['handle']>[0]) => list.handle(event) }] };
  try {
    const recorded = await runExisting(project, { config });
    expect(recorded.exitCode).toBe(0);
    const { recordedBy } = onlyReplay(project).header;
    expect(recordedBy).toEqual(configured ? { provider: 'scripted', model: 'text-model' } : undefined);
    expect(actStep(recorded).model).toMatchObject(configured ? { provider: 'decision-provider', model: 'decision-model', calls: 2 } : { provider: 'mixed-model', model: 'mixed-model', calls: 2 });
    lines.length = 0;
    const replayed = await runExisting(project, { config });
    expect(replayed.exitCode).toBe(0);
    expect(runs).toBe(1);
    expect(actStep(replayed).cache?.recordedBy).toEqual(recordedBy);
    expect(lines.filter((line) => line.includes('recorded with'))).toEqual([]);
    assertValidReport(replayed.report);
  } finally {
    project.cleanup();
  }
});

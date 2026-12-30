import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { codingModel } from '../helpers/coding-model.ts';
import { installFakeLoopModel } from '../helpers/fake-loop-model.ts';
import { grammarAgent } from '../helpers/grammar-agent.ts';
import { replayFiles } from '../helpers/replay-files.ts';
import { createProject, resultByTitle, runExisting, runProject, type RunOutcome } from '../helpers/run-project.ts';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';

const TITLE = 'captures before incrementing';
const SUITE = `import { test, expect } from 'e2e';
test(${JSON.stringify(TITLE)}, async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment twice', {
    onBeforeAction: async ({ index, source }) => {
      await expect(screen.getByRole('status')).toHaveText(String(index - 1));
      await screen.screenshot(\`before \${index} \${source}\`);
    },
    onAction: async ({ index }) => {
      await expect(screen.getByRole('status')).toHaveText(String(index));
    },
  });
  await expect(screen.getByRole('status')).toHaveText('2');
});
`;

const INCREMENT = "await screen.getByRole('button', 'Increment').tap();";

function twoTaps(withChecks = true) {
  return codingModel({
    'increment twice': { code: [INCREMENT, INCREMENT], ...(withChecks ? { check: "await expect(screen.getByRole('status')).toHaveText('2');" } : {}) },
  });
}

function labels(outcome: RunOutcome, title = TITLE): string[] {
  return resultByTitle(outcome, title).attempts[0]!.steps
    .filter(step => step.api === 'screen.screenshot').map(step => step.label);
}

describe('agent.act onBeforeAction', () => {
  let app: FixtureApp;
  beforeAll(async () => { app = await startFixtureApp(); });
  afterAll(async () => { await app?.close(); });

  it('captures the starting screens in the built-in loop and verified replay, with no after-images', async () => {
    const project = createProject({ 'tests/before.e2e.ts': SUITE });
    const run = () => {
      const { calls, model } = twoTaps();
      return runExisting(project, { appUrl: app.url, config: { agents: { default: { model } }, cache: 'read-write' } }).then((outcome) => ({ calls, outcome }));
    };
    try {
      const { outcome: recorded } = await run();
      expect(resultByTitle(recorded, TITLE).status).toBe('passed');
      expect(labels(recorded)).toEqual(['before 1 model', 'before 2 model']);
      expect(replayFiles(project)).toHaveLength(1);
      const { calls, outcome: replayed } = await run();
      expect(resultByTitle(replayed, TITLE).status).toBe('passed');
      expect(labels(replayed)).toEqual(['before 1 replay', 'before 2 replay']);
      expect(calls).toEqual([]);
    } finally { project.cleanup(); }
  }, 120_000);

  it('stops before mutation when the observer throws', async () => {
    const suite = `import { test, expect } from 'e2e';
test('observer fails', async ({ app, agent, screen }) => {
  await app.open();
  let failure;
  try {
    await agent.act('increment twice', { onBeforeAction: () => { throw new Error('before broke'); } });
  } catch (error) { failure = error; }
  await expect(screen.getByRole('status')).toHaveText('0');
  throw failure;
});`;
    const { outcome, project } = await runProject({ 'tests/before.e2e.ts': suite }, { appUrl: app.url, config: { agents: { default: { model: twoTaps().model } } } });
    try {
      const attempt = resultByTitle(outcome, 'observer fails').attempts[0]!;
      expect(attempt.error).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('onBeforeAction failed: before broke') });
      expect(attempt.steps.some(step => step.api === 'expect.toHaveText' && step.status === 'passed')).toBe(true);
      expect(attempt.steps.find(step => step.api === 'agent.act')?.metrics?.actionSteps).toBe(1);
    } finally { project.cleanup(); }
  });

  it('preserves a verified recording when a replay observer fails before dispatch', async () => {
    const project = createProject({ 'tests/before.e2e.ts': SUITE });
    const run = () => {
      const { calls, model } = twoTaps();
      return runExisting(project, { appUrl: app.url, config: { agents: { default: { model } }, cache: 'read-write' } }).then((outcome) => ({ calls, outcome }));
    };
    try {
      const { outcome: recorded } = await run();
      expect(resultByTitle(recorded, TITLE).status).toBe('passed');
      const files = replayFiles(project);
      expect(files).toHaveLength(1);
      writeFileSync(path.join(project.dir, 'tests/before.e2e.ts'), SUITE.replace(
        "onBeforeAction: async ({ index, source }) => {",
        "onBeforeAction: async ({ index, source }) => { if (source === 'replay') throw new Error('replay observer broke');",
      ));
      const { calls, outcome: replayed } = await run();
      expect(resultByTitle(replayed, TITLE).attempts[0]!.error?.message).toContain('onBeforeAction failed: replay observer broke');
      expect(calls).toEqual([]);
      expect(replayFiles(project)).toEqual(files);
    } finally { project.cleanup(); }
  }, 120_000);

  it('does not substitute observer assertions for missing replay checks', async () => {
    const suite = SUITE.replace("  await expect(screen.getByRole('status')).toHaveText('2');", '');
    const { outcome, project } = await runProject({ 'tests/before.e2e.ts': suite }, { appUrl: app.url, config: { agents: { default: { model: twoTaps(false).model } }, cache: 'read-write' } });
    try {
      expect(resultByTitle(outcome, TITLE).status).toBe('passed');
      expect(replayFiles(project)).toEqual([]);
    } finally { project.cleanup(); }
  });

  it('observes mutating project tools, not read-only tools', async () => {
    const executor: StepExecutor = { name: 'tool-fixture', async runStep(context) {
      await context.budgets.runTool({ name: 'read', mutates: false }, async () => undefined);
      await context.budgets.runTool({ name: 'write', mutates: true }, async () => undefined);
      return { status: 'passed', summary: 'ran tools' };
    } };
    const suite = `import { test } from 'e2e';
test('tool observer', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('run tools', { onBeforeAction: async ({ index, source }) => { await screen.screenshot(\`before \${index} \${source}\`); } });
});`;
    const { outcome, project } = await runProject({ 'tests/before.e2e.ts': suite }, { appUrl: app.url, config: { agents: { default: { executor } } } });
    try {
      expect(resultByTitle(outcome, 'tool observer').status).toBe('passed');
      expect(labels(outcome, 'tool observer')).toEqual(['before 1 model']);
    } finally { project.cleanup(); }
  });

  it('records a failed dispatch attempt without a completion notification', async () => {
    const model = installFakeLoopModel(call => call.turn === 1
      ? [{ toolName: 'tap', input: { target: 'n99999' } }]
      : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'observed the refused attempt' } }]);
    const suite = `import { test, expect } from 'e2e';
test('failed dispatch', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('attempt a missing target', {
    onBeforeAction: async ({ index }) => { await screen.screenshot(\`before \${index}\`); },
    onAction: () => { throw new Error('must not complete'); },
  });
  await expect(screen.getByRole('status')).toHaveText('0');
});`;
    const { outcome, project } = await runProject({ 'tests/before.e2e.ts': suite }, { appUrl: app.url, config: { agents: { default: grammarAgent(model) } } });
    try {
      expect(resultByTitle(outcome, 'failed dispatch').status).toBe('passed');
      expect(labels(outcome, 'failed dispatch')).toEqual(['before 1']);
    } finally { project.cleanup(); }
  });
});

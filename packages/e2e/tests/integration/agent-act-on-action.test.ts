import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { codingModel } from '../helpers/coding-model.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, resultByTitle, runExisting, runProject, type RunOutcome } from '../helpers/run-project.ts';
import { replayFiles } from '../helpers/replay-files.ts';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';
import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';

const TITLE = 'screenshots every action';

const SUITE = `import { test, expect } from 'e2e';

test(${JSON.stringify(TITLE)}, async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice', {
    onAction: async (event) => {
      const { index, action, source, summary } = event;
      for (const field of ['point', 'from', 'to']) expect(event).not.toHaveProperty(field);
      await screen.screenshot(\`\${index} \${source} \${action}: \${summary}\`);
    },
  });
  await expect(screen.getByRole('status')).toHaveText('2');
});
`;

const IN_HOOK_CHECK_SUITE = `import { test, expect } from 'e2e';

test('checks only inside the hook', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice', {
    onAction: async ({ index }) => {
      await expect(screen.getByRole('status')).toHaveText(String(index));
    },
  });
});
`;

const DELAYED_SUITE = `import { test } from 'e2e';

test('the hook sees a change that lands after the tap', async ({ agent, screen }) => {
  await screen.navigate('/delayed');
  await agent.act('continue to the second view', {
    onAction: async () => {
      const arrived = await screen.getByRole('heading', { name: 'Second view' }).isVisible();
      await screen.screenshot(arrived ? 'arrived' : 'not yet');
    },
  });
});
`;

const TOOL_SUITE = `import { test } from 'e2e';

test('a mutating tool reaches the hook', async ({ app, screen, agent }) => {
  await app.open();
  await agent.act('seed the data', {
    onAction: ({ index, action, summary }) => screen.screenshot(\`\${index} \${action}: \${summary}\`),
  });
});
`;

const THROWING_SUITE = `import { test } from 'e2e';

test('a throwing hook fails the step', async ({ app, agent }) => {
  await app.open();
  await agent.act('increment the counter twice', {
    onAction: () => {
      throw new Error('hook broke');
    },
  });
});
`;

const INCREMENT = "await screen.getByRole('button', 'Increment').tap();";

const twoTaps = () => codingModel({
  'increment the counter twice': { code: [INCREMENT, INCREMENT], check: "await expect(screen.getByRole('status')).toHaveText('2');" },
});

const continueExecutor: StepExecutor = {
  name: 'continue-executor',
  async runStep(context: StepExecutorContext) {
    const observation = await context.observe();
    await context.actions.tap({ id: nodeIdFor(observation.text, /button "Continue"/) });
    return { status: 'passed' as const, summary: 'tapped Continue' };
  },
};

const toolExecutor: StepExecutor = {
  name: 'tool-executor',
  async runStep(context: StepExecutorContext) {
    await context.budgets.runTool({ name: 'seed', mutates: true }, async () => undefined);
    return { status: 'passed' as const, summary: 'seeded' };
  },
};

function screenshotLabels(outcome: RunOutcome, title: string): string[] {
  const attempt = resultByTitle(outcome, title).attempts.at(-1)!;
  return attempt.steps.filter((step) => step.api === 'screen.screenshot').map((step) => step.label);
}

async function recordThenReplay(app: FixtureApp, suite: string, script = twoTaps) {
  const project = createProject({ 'tests/act.e2e.ts': suite });
  const run = async () => {
    const { calls, model } = script();
    const outcome = await runExisting(project, {
      appUrl: app.url,
      config: { tests: 'tests/**/*.e2e.ts', agents: { default: { model } }, cache: 'read-write' },
    });
    return { calls, outcome };
  };
  const { outcome: recorded } = await run();
  const { calls, outcome: replayed } = await run();
  return { project, recorded, replayed, calls };
}

describe('agent.act onAction', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('runs after each model action, then for each replayed one, marked as the replay', async () => {
    const { project, recorded, replayed, calls } = await recordThenReplay(app, SUITE);
    try {
      expect(resultByTitle(recorded, TITLE).status).toBe('passed');
      expect(screenshotLabels(recorded, TITLE)).toEqual([
        expect.stringMatching(/^1 model tap: /),
        expect.stringMatching(/^2 model tap: /),
      ]);
      const attempt = resultByTitle(recorded, TITLE).attempts.at(-1)!;
      for (const step of attempt.steps.filter((candidate) => candidate.api === 'screen.screenshot')) {
        expect(step.artifacts).toHaveLength(1);
      }
      expect(resultByTitle(replayed, TITLE).status).toBe('passed');
      expect(calls).toEqual([]);
      expect(screenshotLabels(replayed, TITLE)).toEqual([
        expect.stringMatching(/^1 replay tap: /),
        expect.stringMatching(/^2 replay tap: /),
      ]);
    } finally {
      project.cleanup();
    }
  }, 240_000);

  it('exposes dispatched viewport points and isolates hook mutations from replay', async () => {
    const suite = `import { test, expect } from 'e2e';

test('captures point geometry', async ({ agent, screen }) => {
  await screen.navigate('/canvas');
  const events = [];
  await agent.act('tap the red pin and swipe it to 200,100', {
    onAction: (event) => {
      events.push(structuredClone(event));
      for (const point of [event.point, event.from, event.to]) {
        if (point) Object.assign(point, { x: 50, y: 50 });
      }
    },
  });
  expect(events.map(({ action, point, from, to }) => ({ action, point, from, to }))).toEqual([
    { action: 'tapAt', point: { x: 300, y: 60 }, from: undefined, to: undefined },
    { action: 'swipeAt', point: undefined, from: { x: 300, y: 60 }, to: { x: 200, y: 100 } },
    { action: 'tapAt', point: { x: 1279, y: 30 }, from: undefined, to: undefined },
  ]);
  await expect(screen.getByRole('status')).toHaveText('moved red to 200,100');
});
`;
    const { project, recorded, replayed, calls } = await withAcceleratedClock(() => recordThenReplay(app, suite, () => codingModel({
      'tap the red pin and swipe it to 200,100': {
        code: [`await screen.tapAt({ x: 300, y: 60 });
await screen.swipe({ from: { x: 300, y: 60 }, to: { x: 200, y: 100 } });
await screen.tapAt({ x: 1280, y: 30 });`],
        check: "await expect(screen.getByRole('status')).toHaveText('moved red to 200,100');",
      },
    })));
    try {
      for (const outcome of [recorded, replayed]) expect(resultByTitle(outcome, 'captures point geometry').attempts.at(-1)?.error).toBeUndefined();
      expect(calls).toEqual([]);
    } finally {
      project.cleanup();
    }
  }, 240_000);

  it('replays a verified step when the only assertions run inside the hook', async () => {
    const { project, recorded, replayed, calls } = await recordThenReplay(app, IN_HOOK_CHECK_SUITE);
    try {
      expect(resultByTitle(recorded, 'checks only inside the hook').status).toBe('passed');
      expect(resultByTitle(replayed, 'checks only inside the hook').status).toBe('passed');
      expect(replayFiles(project)).toHaveLength(1);
      expect(calls).toEqual([]);
    } finally {
      project.cleanup();
    }
  }, 240_000);

  it('fails the replay when the final hook rejects a visible success, without trying the action again', async () => {
    const suite = `import { test, expect } from 'e2e';
test('checks the committed count', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('increment the counter twice', {
    onAction: async ({ index, source }) => {
      if (index !== 2) return;
      await expect(screen.getByRole('status')).toHaveText('2');
      if (source === 'replay') throw new Error('Server committed three increments');
    },
  });
});`;
    const { project, recorded, replayed, calls } = await recordThenReplay(app, suite);
    try {
      expect(recorded.exitCode).toBe(0);
      const result = resultByTitle(replayed, 'checks the committed count');
      expect(result.status).toBe('failed');
      expect(result.attempts[0]?.error?.message).toContain('Server committed three increments');
      expect(calls).toEqual([]);
    } finally {
      project.cleanup();
    }
  });

  it('waits for the screen the action left before calling the hook', async () => {
    const { outcome, project } = await runProject(
      { 'tests/delayed.e2e.ts': DELAYED_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', agents: { default: { executor: continueExecutor } } } },
    );
    try {
      expect(screenshotLabels(outcome, 'the hook sees a change that lands after the tap')).toEqual(['arrived']);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('runs after a mutating project tool', async () => {
    const { outcome, project } = await runProject(
      { 'tests/tool.e2e.ts': TOOL_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', agents: { default: { executor: toolExecutor } } } },
    );
    try {
      expect(screenshotLabels(outcome, 'a mutating tool reaches the hook')).toEqual(['1 tool:seed: ran seed']);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('fails the step with the hook error after the first action', async () => {
    const { outcome, project } = await runProject(
      { 'tests/throwing.e2e.ts': THROWING_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', agents: { default: { model: twoTaps().model } } } },
    );
    try {
      const attempt = resultByTitle(outcome, 'a throwing hook fails the step').attempts.at(-1)!;
      expect(attempt.error?.code).toBe('ACTION_FAILED');
      expect(attempt.error?.message).toContain('agent.act onAction failed: hook broke');
      const step = attempt.steps.find((candidate) => candidate.api === 'agent.act')!;
      expect(step.status).toBe('failed');
      expect(step.metrics?.actionSteps).toBe(1);
    } finally {
      project.cleanup();
    }
  }, 120_000);
});

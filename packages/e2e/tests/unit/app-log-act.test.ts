/**
 * The app log as a read-only project tool reads it through the real act
 * path: the fixture graph's agent, `createProjectTools`, and the dispatch's
 * `appLog`, which redacts each recorded line again with the ledger as it is
 * when the tool runs, not as it was when the line was recorded.
 */

import type { ToolExecutionOptions } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineTool, getToolContext } from '@e2e-dev/core/lib/agent/tool';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { createEngineSession } from '@e2e-dev/core/lib/engine/session';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { createFixtures } from '@e2e-dev/core/lib/run/fixtures';
import { sessionLedger } from '@e2e-dev/core/lib/run/secrecy';
import { MAX_EVENT_DETAIL_CHARS, StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { WorkerModels } from '@e2e-dev/core/lib/run/worker-models';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { installFakeLoopModel } from '../helpers/fake-loop-model.ts';
import { snapshot } from '../helpers/snapshot.ts';

runAgentStepsOnFakeTime();

const TOKEN = 'tok-9f3a7c2e1b5d4a6f';

describe('the app log through the act path', () => {
  it('redacts a value registered after its line was recorded, a whole one and the head a cut left', async () => {
    const engine = defineEngine({ name: 'fake', version: '1', spiVersion: 1, platform: 'custom', observe: async () => snapshot([]) });
    const read: string[] = [];
    const peekLog = defineTool(
      {
        inputSchema: z.object({}),
        execute: async (_input: object, options: ToolExecutionOptions<unknown>) => {
          const text = getToolContext(options).appLog().map((entry) => entry.text).join('\n');
          read.push(text);
          return text;
        },
      },
      { mutates: false },
    );
    const model = installFakeLoopModel(({ turn }) =>
      turn === 1 ? [{ toolName: 'peekLog', input: {} }] : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read the log' } }],
    );
    const config = resolveConfig({ targets: [{ name: 'fake', engine }], cache: 'off', agents: { default: { tools: { peekLog }, model } } }, { projectRoot: process.cwd(), env: {} });
    const session = createEngineSession({ engine, targetName: 'fake' });
    const steps = new StepRecorder('attempt');
    const signal = new AbortController().signal;
    const { fixtures } = createFixtures({
      config,
      target: config.targets[0]!,
      session,
      steps,
      budget: new AttemptBudget(signal, new Deadline(10_000)),
      runId: 'run',
      attemptId: 'attempt',
      attempt: { testId: 'test', attemptId: 'attempt', titlePath: [], index: 0, signal, memory: new Map() },
      artifacts: { dir: '/tmp', register: () => 'artifact', link: () => 'artifact' },
      priorSteps: () => steps.completed(),
      agentContext: undefined,
      saveSession: undefined,
      models: new WorkerModels(() => {}),
      contextOwner: { kind: 'none' },
    });

    // Recorded before the value is known, so the recorder kept it as the app wrote it.
    steps.recordAppEvent({ kind: 'log', entry: { source: 'network', level: 'error', text: `GET /api/me?token=${TOKEN} 500` } });
    const cutAt = MAX_EVENT_DETAIL_CHARS - 10;
    steps.recordAppEvent({ kind: 'log', entry: { source: 'console', level: 'error', text: `${'x'.repeat(cutAt - 1)} ${TOKEN} trailing words` } });
    expect(steps.appLog().map((entry) => entry.text).join('\n')).toContain(TOKEN.slice(0, 8));

    // A provider's value, learned since: the ledger knows it, the recorded lines do not.
    sessionLedger(session, config.allSecrets).register('API_TOKEN', TOKEN);
    await fixtures.agent.act('read the app log');

    expect(read).toHaveLength(1);
    const [whole, cut] = read[0]!.split('\n');
    expect(whole).toBe('GET /api/me?token=<secret:API_TOKEN> 500');
    // The cut stopped inside the value: its head, spelled as written, reads as the value's marker.
    expect(cut).toBe(`${'x'.repeat(cutAt - 1)} <secret:API_TOKEN>…`);
    expect(read[0]).not.toContain(TOKEN.slice(0, 4));
  });
});

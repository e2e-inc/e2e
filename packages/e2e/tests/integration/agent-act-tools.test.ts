import { aroundAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { resultByTitle, runProject } from '../helpers/run-project.ts';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';

const TOOLS_SOURCE = `
  import { defineTool } from 'e2e/agent';
  import { z } from 'zod';
  const text = (value: string) => defineTool({ inputSchema: z.object({}), execute: async () => value }, { mutates: false });
`;

aroundAll(withAcceleratedClock);

describe('agent.act tools', () => {
  it('offers a tool to its own call, over a configured one of the same name', async () => {
    const model = installFakeLoopModel(({ prompt, lastToolResult }) => lastToolResult === '' && !prompt.includes('test step: finish')
      ? [{ toolName: 'run_code', input: { code: 'return await tools.lookup({});' } }]
      : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }]);
    const configured = defineTool({ inputSchema: z.object({}), execute: async () => 'from config' }, { mutates: false });
    const { project, outcome } = await runProject({ 'tests/tools.e2e.ts': `
      import { test } from 'e2e';
      ${TOOLS_SOURCE}
      test('passes tools per call', async ({ app, agent }) => {
        await app.open();
        await agent.act('find the order', { tools: { lookup: text('from the call'), skipped: undefined } });
        await agent.act('seed the order', { tools: { seed: text('seeded') } });
        await agent.act('finish');
      });
    ` }, { config: { cache: 'off', agents: { default: { model, tools: { lookup: configured } } } } });
    try {
      expect(outcome.exitCode).toBe(0);
      const byStep = (instruction: string) => loopCalls.filter((call) => call.prompt.includes(`test step: ${instruction}`));
      expect(byStep('find the order').at(-1)?.lastToolResult).toContain('from the call');
      expect(byStep('seed the order').at(-1)?.lastToolResult).toContain('from config');
      expect(byStep('seed the order')[0]?.prompt).toContain('tools.seed(');
      const last = byStep('finish')[0]?.prompt;
      expect(last).toContain('tools.lookup(');
      expect(last).not.toContain('tools.seed(');
      expect(last).not.toContain('tools.skipped(');
    } finally { project.cleanup(); }
  });

  it('hands the tools to a custom executor that declares tools: true', async () => {
    const taking: StepExecutor = {
      name: 'takes-tools',
      tools: true,
      runStep: async (ctx) => ({ status: 'passed', summary: `got ${Object.keys(ctx.step.tools ?? {}).join(',')}` }),
    };
    const { project, outcome } = await runProject({ 'tests/taking.e2e.ts': `
      import { test, expect } from 'e2e';
      ${TOOLS_SOURCE}
      test('custom executor takes tools', async ({ agent }) => {
        const result = await agent.act('go', { tools: { lookup: text('x'), skipped: undefined } });
        expect(result.summary).toBe('got lookup');
      });
    ` }, { config: { cache: 'off', agents: { default: { executor: taking } } } });
    try {
      expect(resultByTitle(outcome, 'custom executor takes tools').attempts[0]?.error).toBeUndefined();
      expect(outcome.exitCode).toBe(0);
    } finally { project.cleanup(); }
  });

  it('refuses a tool defineTool did not make, and an executor that takes none', async () => {
    const own: StepExecutor = { name: 'own-tools', runStep: async () => ({ status: 'passed', summary: 'done' }) };
    const { project, outcome } = await runProject({ 'tests/refused.e2e.ts': `
      import { test } from 'e2e';
      ${TOOLS_SOURCE}
      test('bare tool', async ({ agent }) => {
        await agent.act('go', { tools: { bare: { execute: async () => 'x' } as never } });
      });
      test('proto name', async ({ agent }) => {
        await agent.act('go', { tools: { ['__proto__']: text('x') } });
      });
      test('reserved name', async ({ agent }) => {
        await agent.act('go', { tools: { tap: text('x') } });
      });
      test('custom executor', async ({ agent }) => {
        await agent.act('go', { agent: 'own', tools: { lookup: text('x') } });
      });
    ` }, { config: { cache: 'off', agents: { default: { model: installFakeLoopModel(() => []) }, own: { executor: own } } } });
    try {
      const error = (title: string) => resultByTitle(outcome, title).attempts[0]?.error;
      expect(error('bare tool')).toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: 'agent.act options.tools.bare was not created with defineTool; undeclared semantics are not trusted',
      });
      expect(error('proto name')).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('__proto__') });
      expect(error('reserved name')).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('options.tools.tap: the tap tool name is reserved') });
      expect(error('custom executor')).toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: 'agent.act tools (options.tools) are not supported with the executor "own-tools": an executor takes them by declaring tools: true',
      });
    } finally { project.cleanup(); }
  });
});

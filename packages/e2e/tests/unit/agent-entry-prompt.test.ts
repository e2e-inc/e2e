import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import type { E2EConfig } from '../../src/run-types.ts';
import { attemptFixtures, type AttemptFixturesOptions } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { extracted, fakeCalls, installFakeModel, judgment } from '../helpers/fake-model.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { startWith } from '../helpers/fake-engine.ts';

runAgentStepsOnFakeTime();

async function runtime(config: Partial<E2EConfig>, options: Omit<AttemptFixturesOptions, 'config'> = {}) {
  const engine = defineEngine({ name: 'fake', version: '1', platform: 'custom', appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([]) }) });
  return (await attemptFixtures(engine, { config, ...options })).fixtures;
}

const conclude = [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }];

describe('the built-in agent from its agents entry', () => {
  it('puts system and context in the act prompt', async () => {
    const model = installFakeLoopModel(() => conclude);
    const fixtures = await runtime({ agents: { default: { model, system: 'Be careful.', context: 'Plans are called tiers.' } } });
    await fixtures.agent.act('open billing');
    const system = loopCalls[0]!.system;
    expect(system).toContain('Be careful.');
    expect(system).toContain('Project context:\nPlans are called tiers.');
  });

  it('joins the context with the test-level agentContext', async () => {
    const model = installFakeLoopModel(() => conclude);
    const fixtures = await runtime({ agents: { default: { model, context: 'Plans are called tiers.' } } }, { agentContext: 'Billing lives under Settings.' });
    await fixtures.agent.act('open billing');
    expect(loopCalls[0]!.system).toContain('Project context:\nPlans are called tiers.\nBilling lives under Settings.');
  });

  it("opens the act prompt with the test's title path and keeps the system message the same across tests", async () => {
    const model = installFakeLoopModel(() => conclude);
    const config = { agents: { default: { model, context: 'Plans are called tiers.' } } };
    await (await runtime(config, { agentContext: 'Billing lives under Settings.', titlePath: ['billing', 'upgrades the plan'] })).agent.act('open billing');
    await (await runtime(config, { agentContext: 'Billing lives under Settings.', titlePath: ['billing', 'downgrades the plan'] })).agent.act('open billing');
    expect(loopCalls[0]!.prompt).toMatch(/^Test: billing > upgrades the plan\n\nExecute this test step: open billing/u);
    expect(loopCalls[1]!.prompt).toMatch(/^Test: billing > downgrades the plan\n/u);
    expect(loopCalls[0]!.system).toContain('Project context:\nPlans are called tiers.\nBilling lives under Settings.');
    expect(loopCalls[0]!.system).not.toContain('Test:');
    expect(loopCalls[1]!.system).toBe(loopCalls[0]!.system);
  });

  it('redacts the title per step, so a secret the collection missed never reaches the act prompt', async () => {
    const model = installFakeLoopModel(() => conclude);
    const fixtures = await runtime({ agents: { default: { model } }, secrets: { probe: 'hunter2-probe-value' } }, { titlePath: ['uses hunter2-probe-value'] });
    await fixtures.agent.act('open billing');
    expect(loopCalls[0]!.prompt).toMatch(/^Test: uses <secret:probe>\n/u);
    expect(JSON.stringify(loopCalls)).not.toContain('hunter2-probe-value');
  });

  it('omits the test title path from assert, waitFor, and extract judgment prompts', async () => {
    const judge = installFakeModel((call) =>
      call.instruction === 'the total' ? extracted({ total: 42 }) : judgment(true, 'shown'),
    );
    const config = { agents: { default: { model: judge } } };
    const titlePath = ['card disputes', 'shows error banner when card fails'];
    const first = await runtime(config, { titlePath });
    await first.agent.assert('the plan is upgraded');
    await first.agent.waitFor('the plan is upgraded');
    await first.agent.extract('the total', { schema: z.object({ total: z.number() }) });
    const second = await runtime(config, { titlePath: ['billing', 'different title'] });
    await second.agent.assert('the plan is upgraded');
    expect(fakeCalls).toHaveLength(4);
    for (const call of fakeCalls) {
      expect(call.prompt).toContain('<instruction>');
      expect([call.prompt, call.system].join('\n')).not.toMatch(/Test:|card disputes|shows error banner when card fails|different title/u);
    }
    expect(fakeCalls[3]!.prompt).toBe(fakeCalls[0]!.prompt);
  });

  it('omits the test title path from an exploring assert loop while keeping it on act', async () => {
    const model = installFakeLoopModel(() => conclude);
    const config = { agents: { default: { model } } };
    const fixtures = await runtime(config, { titlePath: ['billing', 'shows error banner when card fails'] });
    await fixtures.agent.assert('the footer lists SOC 2', { explore: true });
    await fixtures.agent.act('open billing');
    expect(loopCalls).toHaveLength(2);
    expect(loopCalls[0]!.prompt).not.toContain('Test:');
    expect(loopCalls[0]!.prompt).not.toContain('shows error banner when card fails');
    expect(loopCalls[0]!.prompt).toMatch(/^Judge whether this assertion holds: the footer lists SOC 2/u);
    expect(loopCalls[1]!.prompt).toMatch(/^Test: billing > shows error banner when card fails\n\nExecute this test step: open billing/u);
  });

  it("builds each agent from its own entry: another agent's system never leaks in", async () => {
    const model = installFakeLoopModel(() => conclude);
    const fixtures = await runtime({ agents: { default: { model, system: 'Be careful.' }, ux: { model, system: 'Review the layout.' } } });
    await fixtures.agent.act('open billing', { agent: 'ux' });
    expect(loopCalls[0]!.system).toContain('Review the layout.');
    expect(loopCalls[0]!.system).not.toContain('Be careful.');
  });
});

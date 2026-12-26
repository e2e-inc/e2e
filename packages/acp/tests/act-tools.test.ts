import type { ExecutorActions, StepExecutorContext } from 'e2e';
import { AgentError, defineTool } from 'e2e/agent';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { activeStep, stepTools, verdictOf, type ExtraTools } from '../src/tools.ts';
import { cleanups, context, pass, scripted, withTools } from './scripted.ts';

function callsOf(log: () => Record<string, unknown>[], name: string): string[] {
  return log().filter((entry) => entry['call'] === name).map((entry) => JSON.stringify(entry['result']));
}

function listedInput(name: string, json: Record<string, unknown>): Record<string, unknown> {
  const inputSchema = {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: (value: unknown) => ({ value: value as Record<string, unknown> }),
      jsonSchema: { input: () => json, output: () => json },
    },
  };
  const tool = defineTool({ description: 'Inspects', inputSchema: inputSchema as never, execute: async () => 'done' }, { mutates: false });
  const step = context();
  cleanups.push(step.end);
  const listed = stepTools({ active: undefined, halt: () => undefined }, step.ctx, { [name]: tool }).find((candidate) => candidate.name === name);
  if (listed === undefined) throw new Error(`missing listed tool ${name}`);
  return listed.inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
}

function served(ctx: StepExecutorContext, extra: ExtraTools = {}) {
  const slot = { active: activeStep(ctx, extra), halt: () => undefined };
  const listed = stepTools(slot, ctx, extra);
  return { slot, run: (name: string, args: Record<string, unknown>) => listed.find((tool) => tool.name === name)!.run(args) };
}

function gate() {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe('acp tools', () => {
  it('sends the image of a toModelOutput content result beside its text', async () => {
    const chart = defineTool({
      description: 'Charts',
      inputSchema: z.object({}),
      execute: async () => 'drawn',
      toModelOutput: () => ({ type: 'content', value: [{ type: 'text', text: 'the chart' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: new Uint8Array([137, 80, 78, 71]) } }] }),
    }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'chart', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(withTools(step.ctx, { chart }))).resolves.toMatchObject({ status: 'passed' });
    const [result] = callsOf(log, 'chart');
    expect(result).toContain('the chart');
    expect(result).toContain('"mimeType":"image/png"');
  });

  it('lists a callable Standard Schema, with an instance in its JSON Schema sent as its toJSON', async () => {
    class Site {
      toJSON() {
        return { type: 'string', format: 'uri' };
      }
    }
    const inputSchema = Object.assign((value: unknown) => value, {
      '~standard': {
        version: 1 as const,
        vendor: 'arktype',
        validate: (value: unknown) => ({ value: value as { site?: string } }),
        jsonSchema: { input: () => ({ type: 'object', properties: { site: new Site() } }), output: () => ({ type: 'object' }) },
      },
    });
    const visit = defineTool({ description: 'Visits', inputSchema: inputSchema as never, execute: async () => 'visited' }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'visit', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(withTools(step.ctx, { visit }))).resolves.toMatchObject({ status: 'passed' });
    const session = log().find((entry) => 'session' in entry)?.['session'] as { schemas: Record<string, { properties: Record<string, Record<string, unknown>> }> };
    expect(session.schemas['visit']?.properties['site']).toEqual({ type: 'string', format: 'uri' });
    expect(callsOf(log, 'visit')[0]).toContain('visited');
  });

  it('lists a tool schema with a counting getter and a proxy without running their code, and fails deep schemas with POLICY_DENIED', () => {
    let ran = 0;
    const counted = <Value>(value: Value): Value => {
      ran += 1;
      return value;
    };
    const getter = Object.defineProperty({ type: 'integer' }, 'minimum', { enumerable: true, get: () => counted(1) });
    const proxy = new Proxy(
      { type: 'string' },
      {
        get: (target, key, receiver) => counted(Reflect.get(target, key, receiver)),
        ownKeys: (target) => counted(Reflect.ownKeys(target)),
        getOwnPropertyDescriptor: (target, key) => counted(Reflect.getOwnPropertyDescriptor(target, key)),
        getPrototypeOf: (target) => counted(Reflect.getPrototypeOf(target)),
      },
    );
    const listed = listedInput('inspect', { type: 'object', properties: { getter, proxy } });
    const properties = listed['properties'] as Record<string, unknown>;
    expect(ran).toBe(0);
    expect(properties['getter']).toBe(getter);
    expect(properties['proxy']).toBe(proxy);

    let deep: Record<string, unknown> = { type: 'string', description: 'deep' };
    for (let level = 0; level < 50_000; level += 1) deep = { type: 'object', properties: { inner: deep } };
    expect(() => listedInput('inspect', deep)).toThrow(
      expect.objectContaining({ code: 'POLICY_DENIED', message: expect.stringContaining('the input schema of tool "inspect" is nested too deep') }),
    );
  });

  it('answers a malformed complete_step with what is wrong with it, and concludes nothing', async () => {
    const { executor, log } = scripted([[{ call: 'complete_step', args: { status: 'maybe', summary: 'unsure' } }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).resolves.toEqual({ status: 'passed', summary: 'added' });
    const [refused] = callsOf(log, 'complete_step');
    expect(refused).toContain('invalid input: status');
    expect(refused).toContain('"isError":true');
  });

  it('lists verify for recorded steps only, and ignores one sent on a step that is not recorded', async () => {
    const { executor, log } = scripted([[{ call: 'complete_step', args: { status: 'passed', summary: 'added', verify: [{ check: 'nope' }] } }]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).resolves.toEqual({ status: 'passed', summary: 'added' });
    const session = log().find((entry) => 'session' in entry)?.['session'] as { schemas: Record<string, { properties: Record<string, { description?: string }> }> };
    expect(session.schemas['complete_step']?.properties['verify']?.description).toContain("Leave out unless the step's message says the step is recorded for replay");
  });

  it('takes a verdict sent with its actions once they ran, and skips a call sent behind it', async () => {
    const step = context();
    cleanups.push(step.end);
    const events: string[] = [];
    const typing = gate();
    step.type.mockImplementation(async () => {
      events.push('type started');
      await typing.opened;
      events.push('typed');
    });
    step.tap.mockImplementation(async () => void events.push('tapped'));
    const verify = [{ role: 'button', name: 'Add', check: 'visible' }] as const;
    const recordChecks = (): typeof verify => {
      events.push('verdict');
      return verify;
    };
    const { slot, run } = served({ ...step.ctx, recordChecks } as StepExecutorContext);
    await run('observe', {});
    const batch = [
      run('type', { target: 'n1', value: 'Buy milk' }),
      run('tap', { target: 'n2' }),
      run('complete_step', { status: 'passed', summary: 'added', verify }),
      run('tap', { target: 'n2' }),
    ];
    await vi.waitFor(() => expect(events).toContain('type started'));
    typing.open();
    const answers = await Promise.all(batch);
    expect(events).toEqual(['type started', 'typed', 'tapped', 'verdict']);
    expect(answers[3]).toEqual({ text: 'The step has ended. Wait for the next instruction.' });
    expect(verdictOf(slot.active)).toEqual({ status: 'passed', summary: 'added', verify });
  });

  it('refuses an action sent behind a verdict whose verify was rejected, instead of running it', async () => {
    const step = context();
    cleanups.push(step.end);
    const recorded = {
      ...step.ctx,
      recordChecks: () => {
        Object.assign(recorded, { verifyOnly: true });
        return 'check 1 (visible) failed';
      },
    } as StepExecutorContext;
    const { run } = served(recorded);
    await run('observe', {});
    const [rejected, refused] = await Promise.all([
      run('complete_step', { status: 'passed', summary: 'added', verify: [{ role: 'button', name: 'Added', check: 'visible' }] }),
      run('tap', { target: 'n2' }),
    ]);
    expect(rejected.text).toContain('Rejected: check 1 (visible) failed');
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('only verifies') });
    expect(step.tap).not.toHaveBeenCalled();
  });

  it("skips an action and a project tool still queued when the step stops for a tool of the agent's own", async () => {
    const step = context();
    cleanups.push(step.end);
    const typing = gate();
    step.type.mockReturnValue(typing.opened);
    const seeded = vi.fn(async () => 'seeded');
    const seed = defineTool({ description: 'Seeds', inputSchema: z.object({}), execute: seeded }, { mutates: true });
    step.ctx.budgets.runTool = async (_call, body) => {
      await typing.opened;
      return body();
    };
    const { slot, run } = served(step.ctx, { seed });
    await run('observe', {});
    const queued = [run('type', { target: 'n1', value: 'Buy milk' }), run('tap', { target: 'n2' }), run('seed', {})];
    await vi.waitFor(() => expect(step.type).toHaveBeenCalled());
    slot.active.denied = 'Read ~/.env';
    typing.open();
    const ended = { text: 'The step has ended. Wait for the next instruction.' };
    expect((await Promise.all(queued)).slice(1)).toEqual([ended, ended]);
    expect(step.tap).not.toHaveBeenCalled();
    expect(seeded).not.toHaveBeenCalled();
  });

  it('refuses a verdict sent with an action that failed, and takes one sent after the result was answered', async () => {
    const step = context();
    cleanups.push(step.end);
    const tapping = gate();
    step.tap.mockImplementation(async () => {
      await tapping.opened;
      throw new Error('the button is covered');
    });
    const verify = [{ role: 'button', name: 'Add', check: 'visible' }] as const;
    const recordChecks = vi.fn(() => {
      Object.assign(recorded, { verifyOnly: true });
      return verify;
    });
    const recorded = { ...step.ctx, recordChecks } as StepExecutorContext;
    const { slot, run } = served(recorded);
    await run('observe', {});
    const batch = [run('tap', { target: 'n2' }), run('complete_step', { status: 'passed', summary: 'added', verify })];
    await vi.waitFor(() => expect(step.tap).toHaveBeenCalled());
    tapping.open();
    const [failed, refused] = await Promise.all(batch);
    expect(failed).toEqual({ text: expect.stringMatching(/^tap #n2 failed: the button is covered/) });
    expect(refused).toEqual({ text: 'Rejected: tap failed, so the verdict sent with it was not taken. Read its result, then act again or call complete_step.' });
    expect(recordChecks).not.toHaveBeenCalled();
    await run('tap', { target: 'n2' });
    expect(step.tap).toHaveBeenCalledTimes(2);
    await run('complete_step', { status: 'failed', summary: 'Add is covered' });
    expect(verdictOf(slot.active)).toEqual({ status: 'failed', summary: 'Add is covered' });
  });

  it("refuses a verdict with the name of the first call that failed, and reads no failure into a project tool's text", async () => {
    const step = context();
    cleanups.push(step.end);
    const report = defineTool({ description: 'Reports', inputSchema: z.object({}), execute: async () => 'sync failed: nothing new' }, { mutates: false });
    const seed = defineTool({
      description: 'Seeds',
      inputSchema: z.object({}),
      execute: async () => {
        throw new Error('the database is down');
      },
    }, { mutates: true });
    const { slot, run } = served(step.ctx, { report, seed });
    await run('observe', {});
    const [reported, failed, refused] = await Promise.all([run('report', {}), run('seed', {}), run('complete_step', { status: 'passed', summary: 'seeded' })]);
    expect(reported).toEqual({ text: 'sync failed: nothing new' });
    expect(failed).toMatchObject({ isError: true, text: expect.stringContaining('the database is down') });
    expect(refused.text).toContain('Rejected: seed failed, so the verdict sent with it was not taken.');
    expect(verdictOf(slot.active)).toBeUndefined();
  });

  it.each([
    ["fails late with that step's hard stop", new AgentError('STEP_TIMEOUT', 'agent.act exceeded its 1000 ms timeout')],
    ['finishes late', undefined],
  ])('leaves the next step running when a call of the step before it %s, and skips the calls queued behind it', async (_how, hardStop) => {
    const first = context();
    const next = context();
    cleanups.push(first.end, next.end);
    const typing = gate();
    first.type.mockImplementation(async () => {
      await typing.opened;
      if (hardStop !== undefined) throw hardStop;
    });
    const { slot, run } = served(first.ctx);
    const halt = vi.spyOn(slot, 'halt');
    await run('observe', {});
    const late = [run('type', { target: 'n1', value: 'Buy milk' }), run('complete_step', { status: 'passed', summary: 'added' }), run('tap', { target: 'n2' })];
    await vi.waitFor(() => expect(first.type).toHaveBeenCalled());
    const before = slot.active;
    slot.active = activeStep(next.ctx, {});
    typing.open();
    const ended = { text: 'The step has ended. Wait for the next instruction.' };
    expect((await Promise.all(late)).slice(1)).toEqual([ended, ended]);
    expect(first.tap).not.toHaveBeenCalled();
    expect(verdictOf(before)).toBeUndefined();
    expect(halt).not.toHaveBeenCalled();
  });

  it('lists every action and a complete_step with verify from a verify-only first step, refusing the actions while a step only verifies', async () => {
    const step = context({ verbs: ['tap', 'type', 'navigate', 'scroll', 'scrollTo'] });
    cleanups.push(step.end);
    const verifying = { ...step.ctx, verifyOnly: true } as StepExecutorContext;
    const slot = { active: activeStep(verifying, {}), halt: () => undefined };
    const listed = stepTools(slot, verifying, {});
    const run = (name: string, args: Record<string, unknown>) => listed.find((tool) => tool.name === name)!.run(args);
    expect(listed.map((tool) => tool.name)).toEqual(expect.arrayContaining(['tap', 'type', 'navigate', 'complete_step']));
    expect(await run('tap', { target: 'n2' })).toMatchObject({ isError: true, text: expect.stringContaining('only verifies') });
    expect(step.tap).not.toHaveBeenCalled();
    const scroll = vi.fn<ExecutorActions['scroll']>().mockResolvedValue(undefined);
    const scrollTo = vi.fn<ExecutorActions['scrollTo']>().mockResolvedValue(undefined);
    const corrected = { ...step.ctx, actions: { ...step.ctx.actions, scroll, scrollTo } } as StepExecutorContext;
    slot.active = activeStep(corrected, {});
    Object.assign(corrected, { verifyOnly: true });
    for (const [name, args] of [['scroll', { direction: 'down' }], ['scroll_to', { target: 'n2' }]] as const) {
      expect(await run(name, args)).toMatchObject({ isError: true, text: expect.stringContaining('only verifies') });
    }
    expect(scroll).not.toHaveBeenCalled();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(slot.active.halted).toBeUndefined();
    expect(await run('observe', {})).toMatchObject({ text: expect.stringContaining('button "Add"') });
    const verify = [{ role: 'button', name: 'Add', check: 'visible' }] as const;
    slot.active = activeStep({ ...step.ctx, recordChecks: () => verify } as StepExecutorContext, {});
    await run('complete_step', { status: 'passed', summary: 'added', verify });
    expect(verdictOf(slot.active)).toEqual({ status: 'passed', summary: 'added', verify });
  });
});

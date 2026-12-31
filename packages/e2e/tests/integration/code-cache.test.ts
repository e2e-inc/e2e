import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tool } from 'ai';
import { z } from 'zod';
import { parseReplay, serializeReplay, type ReplayRecording } from '@e2e-dev/core/lib/cache/replay-file';
import { EngineError } from '@e2e-dev/core/engine';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import type { StepCacheInfo } from '@e2e-dev/core/lib/run/steps';
import { builtInAgent, defineTool } from '../../src/agent/public.ts';
import { defineService, expect as e2eExpect, test, type E2EConfig, type ReplayCheck } from '../../src/index.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { editReplay, onlyReplay, replayFiles, rewriteReplay } from '../helpers/replay-files.ts';
import { ReplayTraces } from '../helpers/replay-trace.ts';
import { createProject, runExisting, webTarget, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';
import { startShopApp, type ShopApp } from '../helpers/shop-app.ts';
import { conclude, stepModel, tap, type, typeParam, use, type StepScript, type ToolUse } from '../helpers/step-model.ts';

let app: ShopApp;
let project: FixtureProject | undefined;
let traces: ReplayTraces;

beforeAll(async () => {
  app = await startShopApp();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  traces = new ReplayTraces();
  Object.assign(app.state, { payLabel: 'Pay now', payAnswer: 'confirmed', discount: 0 });
});

afterEach(({ task }) => {
  traces.close(task.name);
  project?.cleanup();
  project = undefined;
});

const PASSWORD = 'correct-horse-battery-staple';

const fetchOtp = defineTool(tool({
  description: 'The last code texted to the phone',
  inputSchema: z.object({}),
  execute: async () => app.codes.at(-1) ?? 'none',
}), { mutates: false });

const stepsOf = (outcome: RunOutcome) => outcome.results.flatMap(({ attempts }) => attempts.at(-1)?.steps ?? []);
const cacheOf = (outcome: RunOutcome): (StepCacheInfo | undefined)[] => stepsOf(outcome).filter(({ kind }) => kind === 'agent').map(({ cache }) => cache);
const codeOf = (outcome: RunOutcome): string | undefined => outcome.results[0]?.attempts.at(-1)?.error?.code;
const failureOf = (outcome: RunOutcome): string | undefined => outcome.results[0]?.attempts.at(-1)?.error?.message;

function parsed(source: string): ReplayRecording {
  const replay = parseReplay(source);
  if (replay.status === 'invalid') throw new Error(replay.reason);
  return replay.recording;
}

function suite(body: string): Record<string, string> {
  return { 'tests/shop.e2e.ts': `import { test, expect, credentials, unique } from 'e2e';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
test('shop', async ({ app, agent, screen }) => {
${body}
});` };
}

interface RunWith {
  readonly strict?: boolean;
  readonly target?: ReturnType<typeof webTarget>;
  readonly tools?: Record<string, ReturnType<typeof defineTool>>;
  readonly executor?: StepExecutor;
  readonly interrupt?: AbortSignal;
  readonly services?: E2EConfig['services'];
}

function start(scripts: Readonly<Record<string, StepScript>>, { strict = false, target = webTarget('web', app.url), tools = {}, executor, interrupt, services = {} }: RunWith = {}) {
  const { calls, model } = stepModel(scripts);
  const outcome = runExisting(project!, {
    config: {
      targets: [target],
      services,
      actionTimeout: 2_000,
      expect: { timeout: 2_000 },
      credentials: { member: { username: 'member@shop.test', password: PASSWORD } },
      agents: { default: executor === undefined ? { model, tools: { fetchOtp, ...tools } } : { model, executor } },
    },
    runOptions: { strictCache: strict, ...(interrupt === undefined ? {} : { interruptSignal: interrupt }) },
  });
  return { calls, outcome };
}

async function run(scripts: Readonly<Record<string, StepScript>>, options: RunWith = {}) {
  const { calls, outcome } = start(scripts, options);
  return { calls, outcome: await outcome };
}

async function record(scripts: Readonly<Record<string, StepScript>>, options: RunWith = {}): Promise<void> {
  const { outcome } = await run(scripts, options);
  expect(failureOf(outcome)).toBeUndefined();
  expect(replayFiles(project!)).toHaveLength(1);
}

const bodyOf = (): string => parsed(onlyReplay(project!).source).body;

const says = (expected: string): ReplayCheck[] => [{ role: 'status', check: 'exact', expected }];

function withBody(body: string): void {
  rewriteReplay(project!, (recording) => ({ ...recording, body }));
}

async function recordThenReplay(scripts: Readonly<Record<string, StepScript>>, options: RunWith = {}): Promise<void> {
  await record(scripts, options);
  const { calls, outcome } = await run({}, { ...options, strict: true });
  expect(failureOf(outcome)).toBeUndefined();
  expect(calls).toEqual([]);
  expect(cacheOf(outcome).map((cache) => cache?.mode)).toEqual(['self-finalized']);
}

describe('the tool calls of a step are recorded as code, which runs again with no model against fresh data', () => {
  it('signs up a new company with an opaque password', async () => {
    project = createProject(suite(`
  const id = randomUUID().slice(0, 8);
  await screen.navigate('/signup');
  await agent.act('sign up {company} with {email} and accept the terms', {
    params: { company: unique('Acme ' + id), email: unique('ops+' + id + '@shop.test'), password: credentials.user('member').password },
  });
  await expect(screen.getByRole('heading', 'Welcome, Acme ' + id)).toBeVisible();`));
    const before = app.signups.length;

    await recordThenReplay({
      'sign up {company} with {email} and accept the terms': ({ prompt, results }) => {
        const company = /"company":"([^"]+)"/u.exec(prompt)![1]!;
        if (results.length > 0) return [conclude('passed', 'signed up', [{ role: 'heading', name: `Welcome, ${company}`, check: 'visible' }])];
        return [
          typeParam(/textbox "Work email"/u, '/email'),
          { tool: 'type_secret', on: /textbox "Password"/u, input: { name: 'member.password' } },
          type(/textbox "Company"/u, company),
          { tool: 'check', on: /checkbox "I accept the terms"/u },
          tap(/button "Create workspace"/u),
        ];
      },
    });

    expect(bodyOf()).toBe(`await screen.getByRole('textbox', 'Work email').fill(params.email);
await screen.getByRole('textbox', 'Password').fill(secrets['member.password']);
await screen.getByRole('textbox', 'Company').fill(params.company);
await screen.getByRole('checkbox', 'I accept the terms').check();
await screen.getByRole('button', 'Create workspace').tap();
await expect(screen.getByRole('heading', \`Welcome, \${params.company}\`)).toBeVisible();`);
    const signups = app.signups.slice(before);
    expect(signups.map(({ password }) => password)).toEqual([PASSWORD, PASSWORD]);
    expect(new Set(signups.map(({ email }) => email)).size).toBe(2);
    const { source } = onlyReplay(project);
    for (const { email, company } of signups) {
      expect(source).not.toContain(email);
      expect(source).not.toContain(company);
    }
  });

  it.each([
    { from: 'the screen', reads: undefined, reason: 'which was made during this run' },
    { from: 'a tool of the agents entry', reads: 'fetchOtp', reason: 'which the screen or a tool showed' },
    { from: 'a tool of builtInAgent()', reads: 'fetchOtp', reason: 'which the screen or a tool showed', executor: builtInAgent({ tools: { fetchOtp } }) },
  ])('records nothing when the agent typed a value from $from', async ({ reads, reason, ...options }) => {
    const step = reads === undefined ? 'pay the invoice of this order' : 'verify the phone with the texted code';
    project = createProject(suite(reads === undefined
      ? `\n  await screen.navigate('/orders/new');\n  await screen.getByRole('button', 'Place order').tap();\n  await screen.getByTestId('invoice').waitFor();\n  await agent.act('${step}');`
      : `\n  await screen.navigate('/phone');\n  await agent.act('${step}');`));
    const paying: StepScript = ({ prompt, results }) => [
      [tap(/link "Invoices"/u)],
      [type(/"Search invoices"/u, /INV-\d+/u.exec(prompt)![0])],
      [tap(/button "Pay"/u)],
    ][results.length] ?? [conclude('passed', 'paid', [{ role: 'status', check: 'contains', expected: 'Paid INV-' }])];
    const verifying: StepScript = ({ results }) => [
      [tap(/button "Send code"/u)],
      [use('fetchOtp')],
      [type(/textbox "Code"/u, String(results[1])), tap(/button "Verify"/u)],
    ][results.length] ?? [conclude('passed', 'verified', says('Phone verified'))];

    const { outcome } = await run({ [step]: reads === undefined ? paying : verifying }, options);

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining(reason) });
    expect(replayFiles(project)).toEqual([]);
  });

  it('calls the project tools again with the same input, params in place', async () => {
    const seeded: unknown[] = [];
    const seed = defineTool(tool({
      description: 'Seed an order',
      inputSchema: z.object({ order: z.string(), lines: z.array(z.object({ sku: z.string(), count: z.number() })) }),
      execute: async (input) => {
        seeded.push(input);
        return { seeded: input.lines.length };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: `${String(output.seeded)} lines` }),
    }), { mutates: true });
    project = createProject(suite(`
  await screen.navigate('/checkout');
  await agent.act('seed {order}, then review it', { params: { order: unique('order-' + randomUUID()) } });`));

    await recordThenReplay({
      'seed {order}, then review it': ({ prompt, results }) => [
        [use('seed-order', { order: /"order":"([^"]+)"/u.exec(prompt)![1], lines: [{ sku: "Ada's mug", count: 2 }] })],
        [tap(/button "Review order"/u)],
      ][results.length] ?? [conclude('passed', 'reviewed', [{ role: 'button', name: 'Pay now', check: 'visible' }])],
    }, { tools: { 'seed-order': seed } });

    expect(bodyOf()).toBe(`await tools['seed-order']({ order: params.order, lines: [{ sku: "Ada's mug", count: 2 }] });
await screen.getByRole('button', 'Review order').tap();
await expect(screen.getByRole('button', 'Pay now')).toBeVisible();`);
    expect(seeded).toMatchObject([{ lines: [{ sku: "Ada's mug" }] }, { lines: [{ sku: "Ada's mug" }] }]);
    expect(new Set(seeded.map((input) => (input as { order: string }).order)).size).toBe(2);
  });

  it.each([
    { tool: 'that returned a secret', execute: async () => PASSWORD, options: {}, detail: 'was given or returned a secret' },
    { tool: 'a person approves', execute: async () => 'done', options: { needsApproval: async () => false }, detail: 'a replay cannot call the tool lookup' },
  ])('records nothing for a step that called a tool $tool', async ({ execute, options, detail }) => {
    const lookup = defineTool({ ...tool({ description: 'Look up', inputSchema: z.object({}), execute }), ...options }, { mutates: false });
    project = createProject(suite("\n  await screen.navigate('/checkout');\n  await agent.act('review the order', { params: { password: credentials.user('member').password } });"));

    const { outcome } = await run({
      'review the order': { turns: [[use('lookup')], [tap(/button "Review order"/u)]], verify: [{ role: 'button', name: 'Pay now', check: 'visible' }] },
    }, { tools: { lookup } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining(detail) });
  });

  it.each([
    { api: 'agent.assert', call: "agent.assert('the items and shipping add up to the total')", instruction: 'the items and shipping add up to the total', answers: [true, true, false] },
    { api: 'agent.extract', call: "agent.extract('the number of items', { schema: z.number() })", instruction: 'the number of items', answers: [3, 3, 'three'] },
  ])('asks the model for every $api, strict or not, and records nothing', async ({ call, instruction, answers }) => {
    project = createProject(suite(`\n  await screen.navigate('/cart');\n  await ${call};`));
    for (const [index, answer] of answers.entries()) {
      const { calls, outcome } = await run({ [instruction]: { answer } }, { strict: index === 1 });
      expect(calls).not.toHaveLength(0);
      expect(outcome.exitCode).toBe(index < 2 ? 0 : 1);
      expect(cacheOf(outcome)).toEqual([undefined]);
      expect(replayFiles(project)).toEqual([]);
    }
  });

  it.each([
    { does: 'opens a row', step: 'open the chat with contact 11', opensRow: true, title: 'Chat with Contact 11', opens: ['Contact 11', 'Contact 11'], actions: 2 },
    { does: 'only scrolls', step: 'scroll to contact 11', opensRow: false, title: 'Contacts', opens: [], actions: 1 },
  ])('$does in a native-style list, past the rows on screen', async ({ step, opensRow, title: shown, opens, actions }) => {
    let page = 0;
    const opened: string[] = [];
    const rows = (): ScriptedNode[] => Array.from({ length: 3 }, (_unused, at) => {
      const text = `Contact ${String(page * 3 + at + 1)}`;
      return { id: `row-${text.replace(' ', '-')}`, role: 'button', name: text, rect: { x: 0, y: 20 + at * 40, width: 100, height: 40 }, on: ({ kind }) => {
        if (kind !== 'tap') return;
        opened.push(text);
        title.text = `Chat with ${text}`;
      } };
    });
    const list: ScriptedNode = { id: 'list', role: 'list', name: 'Contacts', rect: { x: 0, y: 20, width: 100, height: 120 }, children: rows() };
    const title: ScriptedNode = { id: 'title', role: 'heading', text: 'Contacts', rect: { x: 0, y: 0, width: 100, height: 20 } };
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap', 'swipe'],
      scene: () => {
        page = 0;
        list.children = rows();
        title.text = 'Contacts';
        return [title, list];
      },
      perform: (_ref, { kind }) => {
        if (kind !== 'swipe') return;
        page += 1;
        list.children = rows();
      },
    });
    project = createProject(suite(`
  await app.open();
  await agent.act('${step}');`));

    await recordThenReplay({
      [step]: {
        turns: [[use('scroll_to', { text: 'Contact 11' })], ...(opensRow ? [[tap(/button "Contact 11"/u)]] : [])],
        verify: [{ role: 'heading', check: 'exact', expected: shown }, { role: 'button', name: 'Contact 11', check: 'visible' }],
      },
    }, { target: { name: 'phone', engine } });

    expect(opened).toEqual(opens);
    expect(bodyOf()).toContain("await screen.scrollUntilVisible(screen.getByRole('button', 'Contact 11'));");
    expect(onlyReplay(project).header['actions']).toBe(actions);
    expect(traces.last.state).toMatchObject({ phase: 'passed', replayHit: true, effect: 'confirmed' });
  });

  it('finds the locators of a plain screen in the tree the agent saw, with no lookup in the app', async () => {
    const row = (name: string, y: number): ScriptedNode => ({
      id: name, role: 'listitem', name, rect: { x: 0, y, width: 100, height: 40 },
      children: [{ id: `${name}-title`, role: 'heading', text: name, rect: { x: 0, y, width: 50, height: 20 } }, {
        id: `${name}-pay`, role: 'button', name: 'Pay', rect: { x: 50, y, width: 50, height: 20 }, on: () => {
          said.text = `Paid ${name}`;
        },
      }],
    });
    const said: ScriptedNode = { id: 'said', role: 'status', text: 'Unpaid', rect: { x: 0, y: 200, width: 100, height: 20 } };
    const fake = createFakeEngine({ platform: 'ios', actions: ['tap'], scene: () => [row('Rent', 0), row('Power', 50), said] });
    project = createProject(suite("\n  await app.open();\n  await agent.act('pay for power');"));
    const seen: number[] = [];

    await record({
      'pay for power': ({ results }) => {
        seen.push(fake.operations.filter(({ method }) => method === 'locate').length);
        return [results.length > 0 ? conclude('passed', 'paid', says('Paid Power')) : use('tap', { target: 'Power-pay' })];
      },
    }, { target: { name: 'phone', engine: fake.engine } });

    expect(seen).toEqual([0, 0]);
    expect(bodyOf()).toBe(`await screen.getByRole('listitem', 'Power').getByRole('button', 'Pay').tap();
await expect(screen.getByRole('status')).toHaveText('Paid Power');`);
  });
});

const PAY = 'pay for the order';
const PAID = "await expect(screen.getByRole('status')).toHaveText('Payment received');";
const REVIEWED = suite(`
  await screen.navigate('/checkout');
  await screen.getByRole('button', 'Review order').tap();
  await agent.act('${PAY}');`);
const WHOLE_CHECKOUT = suite(`
  await screen.navigate('/checkout');
  await agent.act('${PAY}');`);
const press = (button: string): ToolUse => tap(new RegExp(`button "${button}"`, 'u'));
const payWith = (button: string, said = 'Payment received'): StepScript => ({ turns: [[press(button)]], verify: says(said) });
const reviewAndPay: StepScript = { turns: [[press('Review order')], [press('Pay now')]], verify: says('Payment received') };
const payAgain: StepScript = ({ results }) => [results.length === 0 ? press('Pay now') : conclude('passed', 'paid')];

function refunding(rendered = false) {
  const state = { breaks: false, calls: 0 };
  const refund = defineTool(tool({
    description: 'Refund the order',
    inputSchema: z.object({}),
    execute: async (): Promise<string> => {
      state.calls += 1;
      if (state.breaks) throw new Error('gateway timeout');
      return 'done';
    },
    ...(rendered ? { toModelOutput: ({ output }: { output: string }) => ({ type: 'text' as const, value: output }) } : {}),
  }), { mutates: true });
  return { state, tool: refund };
}

describe('a replay that goes wrong never repeats an action', () => {
  it('hands the step to the agent when nothing was done yet, and records the new way', async () => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    app.state.payLabel = 'Complete purchase';
    const before = app.charges.length;

    const { calls, outcome } = await run({ [PAY]: payWith('Complete purchase') });

    expect(failureOf(outcome)).toBeUndefined();
    expect(calls[0]?.tools).toContain('tap');
    expect(app.charges.slice(before)).toEqual(['Complete purchase']);
    expect(onlyReplay(project).source).toContain("screen.getByRole('button', 'Complete purchase').tap()");
  });

  it('hands the rest of the step to the agent when a control after an action was renamed, and repairs the recording', async () => {
    project = createProject(WHOLE_CHECKOUT);
    await record({ [PAY]: reviewAndPay });
    app.state.payLabel = 'Complete purchase';
    const before = app.charges.length;

    const { calls, outcome } = await run({ [PAY]: payWith('Complete purchase') });

    expect(failureOf(outcome)).toBeUndefined();
    expect(calls[0]?.tools).toContain('tap');
    expect(calls[0]?.prompt).toMatch(/sent no action: await screen\.getByRole\('button', 'Pay now'\)\.tap\(\);\nThese actions of it went through\. Never repeat them:\n1\. locator\.tap .*Review order.*\n(?!2\.)/u);
    expect(app.charges.slice(before)).toEqual(['Complete purchase']);
    expect(cacheOf(outcome)[0]).toMatchObject({ mode: 'agent-concluded', reason: 'action-failed', replayedActions: 1, totalActions: 2, write: 'saved' });
    expect(traces.last.events).toContain('takeOver');
    expect(parsed(onlyReplay(project).source)).toMatchObject({
      actions: 2,
      body: `await screen.getByRole('button', 'Review order').tap();\nawait screen.getByRole('button', 'Complete purchase').tap();\n${PAID}`,
    });

    const strict = await run({}, { strict: true });
    expect(failureOf(strict.outcome)).toBeUndefined();
    expect(strict.calls).toEqual([]);
  });

  it('drops the recording when the agent that took over left nothing to save', async () => {
    project = createProject(WHOLE_CHECKOUT);
    await record({ [PAY]: reviewAndPay });
    app.state.payLabel = 'Complete purchase';

    const { outcome } = await run({ [PAY]: { turns: [[press('Complete purchase')]] } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'evicted', detail: expect.stringContaining('Not recorded') });
    expect(replayFiles(project)).toEqual([]);
  });

  const REVIEW_IF_SHOWN = "if (await screen.getByRole('button', 'Review order').isVisible()) await screen.getByRole('button', 'Review order').tap();";
  const PRESS_PAY = "await screen.getByRole('button', 'Pay now').tap();";
  it.each([
    { stops: 'at the last check, after fewer actions than recorded', code: `await expect(screen.getByRole('heading')).toBeVisible();\n${REVIEW_IF_SHOWN}\n${PRESS_PAY}`, now: REVIEWED, payAnswer: 'already-paid', charged: ['Pay now'], keeps: 0 },
    { stops: 'after an action and a line that used services', code: `services.audit.note('paying');\nawait screen.getByRole('button', 'Review order').tap();\n${PRESS_PAY}`, charged: [], keeps: 0 },
    { stops: 'before any action, after a line that used services', code: `services.audit.note('paying');\n${REVIEW_IF_SHOWN}\n${PRESS_PAY}`, now: REVIEWED, charged: [], keeps: 0 },
    { stops: 'inside a loop that already acted', code: "for (const name of ['Review order', 'Pay now']) await screen.getByRole('button', name).tap();", charged: [], keeps: 0 },
    { stops: 'while an earlier line was not awaited yet', code: `const reviewing = screen.getByRole('button', 'Review order').tap();\n${PRESS_PAY}\nawait reviewing;`, charged: [], keeps: 0 },
    { stops: 'in a file edited by hand', code: `await screen.getByRole('button', 'Review order').tap();\n${PRESS_PAY}`, edit: true, charged: [], keeps: 1 },
  ] as const)('only looks when the replay stops $stops', async ({ code, charged, keeps, ...row }) => {
    const notes: string[] = [];
    const services = { audit: defineService({ async *start() { yield { note: (text: string) => void notes.push(text) }; } }) };
    project = createProject(WHOLE_CHECKOUT);
    await record({ [PAY]: reviewAndPay }, { services });
    withBody(`${code}\n${PAID}`);
    if ('edit' in row) editReplay(project, PRESS_PAY, `${PRESS_PAY};`);
    if ('now' in row) writeFileSync(path.join(project.dir, 'tests/shop.e2e.ts'), Object.values(row.now)[0]!);
    if ('payAnswer' in row) app.state.payAnswer = row.payAnswer;
    else app.state.payLabel = 'Complete purchase';
    const before = app.charges.length;

    const { calls, outcome } = await run({ [PAY]: () => [conclude('passed', 'paid')] }, { services });

    expect(calls.map(({ tools }) => tools.includes('tap'))).toEqual([false]);
    expect(app.charges.slice(before)).toEqual(charged);
    expect(outcome.exitCode).toBe(1);
    expect(failureOf(outcome)).toContain('stopped partway');
    expect(replayFiles(project)).toHaveLength(keeps);
  });

  it('charges once when the payment went through but its confirmation reads differently', async () => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    app.state.payAnswer = 'already-paid';
    const before = app.charges.length;

    const { calls, outcome } = await run({ [PAY]: payAgain });

    expect(calls.every(({ tools }) => !tools.includes('tap'))).toBe(true);
    expect(app.charges.slice(before)).toEqual(['Pay now']);
    expect(outcome.exitCode).toBe(1);
    expect(cacheOf(outcome)[0]).toMatchObject({ mode: 'agent-concluded', reason: 'action-failed', replayedActions: 1, write: 'evicted' });
    expect(replayFiles(project)).toEqual([]);
  });

  it('does not pass a replay that ran as many actions as were recorded but never reached its last one', async () => {
    const rows = ['A'];
    let save = 'Save';
    const tapped: string[] = [];
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => {
        const said: ScriptedNode = { id: 'said', role: 'status', text: 'Unsaved', rect: { x: 0, y: 0, width: 100, height: 20 } };
        return [said, ...[...rows.map((row) => `Remove ${row}`), save].map((name, at): ScriptedNode => ({
          id: `button-${String(at)}`, role: 'button', name, rect: { x: 0, y: 40 * (at + 1), width: 100, height: 30 },
          on: () => {
            tapped.push(name);
            if (name === 'Save') said.text = 'Saved';
          },
        }))];
      },
    });
    const target = { name: 'phone', engine };
    project = createProject(suite("\n  await app.open();\n  await agent.act('empty the list and save');"));
    const code = `const more = await screen.getByRole('button', 'Remove B').isVisible();
await screen.getByRole('button', 'Remove A').tap();
if (more) await screen.getByRole('button', 'Remove B').tap();
await screen.getByRole('button', 'Save').tap();`;
    await record({ 'empty the list and save': { turns: [[press('Remove A')], [press('Save')]], verify: says('Saved') } }, { target });
    withBody(`${code}\nawait expect(screen.getByRole('status')).toHaveText('Saved');`);
    rows.push('B');
    save = 'Store';
    tapped.length = 0;

    const { outcome } = await run({ 'empty the list and save': () => [conclude('passed', 'the list looks empty')] }, { target });

    expect(tapped).toEqual(['Remove A', 'Remove B']);
    expect(outcome.exitCode).toBe(1);
    expect(cacheOf(outcome)[0]).toMatchObject({ reason: 'action-failed', replayedActions: 2, totalActions: 2, write: 'evicted' });
  });

  it.each(['ACTION_MAY_HAVE_COMMITTED', 'ENGINE_FAILURE'] as const)('fails a step of a grammar executor after %s, without pressing Pay again', async (code) => {
    let charges = 0;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => [{ id: 'pay', role: 'button', name: 'Pay now', rect: { x: 0, y: 0, width: 100, height: 40 } }],
      perform: () => {
        charges += 1;
        throw new EngineError(code, 'the device stopped answering', { retryable: false });
      },
    });
    const refusals: string[] = [];
    const executor: StepExecutor = {
      name: 'grammar', version: '1',
      runStep: async (context) => {
        const { text } = await context.observe();
        const id = /(\S+) button "Pay now"/u.exec(text)?.[1] ?? 'missing';
        await context.actions.tap({ id }).catch(() => undefined);
        await context.actions.tap({ id }).catch((cause: unknown) => refusals.push(String(cause)));
        return { status: 'passed', summary: context.verifyOnly === true ? 'paid, by the looks of it' : 'paid' };
      },
    };
    project = createProject(suite(`\n  await app.open();\n  await agent.act('${PAY}');`));

    const { outcome } = await run({}, { target: { name: 'phone', engine }, executor });

    expect(charges).toBe(1);
    expect(refusals).toEqual([expect.stringContaining('may already have gone through')]);
    expect(outcome.exitCode).toBe(1);
    expect(failureOf(outcome)).toContain('may or may not have gone through');
  });

  it.each(['live', 'replayed'] as const)('fails a %s step whose Pay press never answered, without pressing it again', async (when) => {
    let hangs = when === 'live';
    let charges = 0;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => {
        const said: ScriptedNode = { id: 'said', role: 'status', text: 'Unpaid', rect: { x: 0, y: 60, width: 100, height: 20 } };
        return [{
          id: 'pay', role: 'button', name: 'Pay now', rect: { x: 0, y: 0, width: 100, height: 40 },
          on: () => {
            charges += 1;
            said.text = 'Payment received';
          },
        }, said];
      },
      perform: () => {
        if (hangs) throw new Error('the device stopped answering');
      },
    });
    const target = { name: 'phone', engine };
    project = createProject(suite(`
  await app.open();
  await agent.act('${PAY}');`));
    if (when === 'replayed') await record({ [PAY]: payWith('Pay now') }, { target });
    hangs = true;
    charges = 0;

    const attempts = when === 'live' ? 2 : 1;
    const { calls, outcome } = await run({ [PAY]: ({ results }) => [results.length < attempts ? press('Pay now') : conclude('passed', 'the screen says it is paid')] }, { target });

    expect(calls.at(-1)?.tools).not.toContain('tap');
    expect(charges).toBe(1);
    expect(outcome.exitCode).toBe(1);
    expect(failureOf(outcome)).toContain('may or may not have gone through');
    expect(replayFiles(project)).toEqual([]);
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true, doubleMutated: false, mutatingDispatches: 1 });
  });

  it.each([
    { handles: 'catches the error and tries again', code: 'try { await tools.refund({}); } catch { await tools.refund({}); }' },
    { handles: 'swallows the errors of two calls', code: 'await Promise.allSettled([tools.refund({}), tools.refund({})]);' },
  ])('calls a project tool that threw only once when the recorded code $handles', async ({ code }) => {
    const refund = refunding();
    project = createProject(REVIEWED);
    await record({ [PAY]: { turns: [[use('refund')]], verify: [{ role: 'button', name: 'Pay now', check: 'visible' }] } }, { tools: { refund: refund.tool } });
    withBody(`${code}\nawait expect(screen.getByRole('button', 'Pay now')).toBeVisible();`);
    refund.state.breaks = true;

    const { outcome } = await run({ [PAY]: () => [conclude('passed', 'refunded')] }, { tools: { refund: refund.tool } });

    expect(refund.state.calls).toBe(2);
    expect(outcome.exitCode).toBe(1);
    expect(cacheOf(outcome)[0]?.reason).toBe('action-uncertain');
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true, mutatingDispatches: 1 });
  });

  it.each([true, false])('only looks after a tool the agent called threw partway, with toModelOutput=%s', async (rendered) => {
    const refund = refunding(rendered);
    refund.state.breaks = true;
    project = createProject(REVIEWED);

    const { calls, outcome } = await run({ [PAY]: ({ results }) => (results.length === 0 ? [use('refund'), use('refund')] : [conclude('passed', 'refunded')]) }, { tools: { refund: refund.tool } });

    expect(refund.state.calls).toBe(1);
    expect(calls.at(-1)?.tools).toEqual(['complete_step', 'observe', 'screenshot']);
    expect(outcome.exitCode).toBe(1);
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true, mutatingDispatches: 1 });
  });

  it('lets the agent send again what the engine proves it never sent', async () => {
    const said: ScriptedNode = { id: 'said', role: 'status', text: 'Unpaid', rect: { x: 0, y: 60, width: 100, height: 20 } };
    let covered = true;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => {
        said.text = 'Unpaid';
        return [{ id: 'pay', role: 'button', name: 'Pay now', rect: { x: 0, y: 0, width: 100, height: 40 } }, said];
      },
      perform: () => {
        if (covered) throw new EngineError('NOT_ACTIONABLE', 'a dialog covers the button', { retryable: false });
        said.text = 'Payment received';
      },
    });
    project = createProject(suite(`
  await app.open();
  await agent.act('${PAY}');`));

    await record({
      [PAY]: ({ results }) => {
        if (results.length === 1) covered = false;
        return [results.length < 2 ? press('Pay now') : conclude('passed', 'paid', says('Payment received'))];
      },
    }, { target: { name: 'phone', engine } });

    expect(bodyOf()).toBe(`await screen.getByRole('button', 'Pay now').tap();\n${PAID}`);
    expect(traces.last.state).toMatchObject({ phase: 'passed', staged: true, mutatingDispatches: 2, unsentDispatches: 1 });
  });

  it.each([
    { stop: 'the step times out', timeout: 3_000, interrupts: false, ends: 'deadline' },
    { stop: 'the run is interrupted', timeout: 60_000, interrupts: true, ends: 'cancel' },
  ])('leaves a press in flight uncertain when $stop', async ({ timeout, interrupts, ends }) => {
    const interrupt = new AbortController();
    let presses = 0;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => [{ id: 'pay', role: 'button', name: 'Pay now', rect: { x: 0, y: 0, width: 100, height: 40 } }],
      perform: () => {
        presses += 1;
        if (interrupts) interrupt.abort();
        return new Promise<void>(() => undefined);
      },
    });
    project = createProject(suite(`
  await app.open();
  await agent.act('${PAY}', { timeout: ${String(timeout)} });`));

    const { outcome } = await run({ [PAY]: payAgain }, { target: { name: 'phone', engine }, interrupt: interrupt.signal });

    expect(outcome.exitCode).toBe(interrupts ? 130 : 1);
    expect(presses).toBe(1);
    expect(replayFiles(project)).toEqual([]);
    expect(traces.last.events).toContain(ends);
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true, mutatingDispatches: 1 });
  });

  it('does not call a project tool again after it threw partway', async () => {
    const refund = refunding();
    project = createProject(suite(`
  await screen.navigate('/checkout');
  await agent.act('refund the order');`));
    await record({ 'refund the order': { turns: [[use('refund')], [press('Review order')]], verify: [{ role: 'button', name: 'Pay now', check: 'visible' }] } }, { tools: { refund: refund.tool } });
    refund.state.breaks = true;

    const { calls, outcome } = await run({ 'refund the order': () => [conclude('passed', 'refunded')] }, { tools: { refund: refund.tool } });

    expect(refund.state.calls).toBe(2);
    expect(calls[0]?.tools).not.toContain('refund');
    expect(outcome.exitCode).toBe(1);
    expect(cacheOf(outcome)[0]?.reason).toBe('action-uncertain');
  });
});

it('does not repeat a swipe that may have gone through', async () => {
  const swipes: string[] = [];
  const { engine } = createFakeEngine({
    platform: 'ios',
    actions: ['tap', 'swipe'],
    scene: () => [{ id: 'row', role: 'button', name: 'Invoice from Acme', rect: { x: 0, y: 0, width: 100, height: 40 } }],
    perform: (_ref, { kind }) => {
      swipes.push(kind);
      throw new Error('the device stopped answering');
    },
  });
  project = createProject(suite("\n  await app.open();\n  await agent.act('archive the message');"));
  const swipe = use('scroll', { direction: 'right' });

  const { outcome } = await run({ 'archive the message': ({ results }) => (results.length === 0 ? [swipe, swipe] : [conclude('passed', 'archived')]) }, { target: { name: 'phone', engine } });

  expect(swipes).toEqual(['swipe']);
  expect(outcome.exitCode).toBe(1);
  expect(traces.last.state).toMatchObject({ effect: 'unknown', fenced: true });
});

describe('what a run may do to the recordings', () => {
  it('refuses a step of an executor with cache off under --strict-cache before it runs', async () => {
    let steps = 0;
    const executor: StepExecutor = {
      name: 'live', version: '1', cache: 'off',
      runStep: async () => {
        steps += 1;
        return { status: 'passed', summary: 'paid' };
      },
    };
    project = createProject(REVIEWED);

    const { outcome } = await run({}, { strict: true, executor });

    expect(codeOf(outcome)).toBe('REPLAY_MISSING');
    expect(steps).toBe(0);
  });

  it('records nothing when the agent names no check of the outcome', async () => {
    project = createProject(REVIEWED);

    const { outcome } = await run({ [PAY]: { turns: [[press('Pay now')]] } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining('the agent named no check of its outcome') });
    expect(replayFiles(project)).toEqual([]);
  });

  it('records nothing when the check the agent named fails on the screen the step ended on', async () => {
    const said: ScriptedNode = { id: 'said', role: 'status', text: 'Unpaid', rect: { x: 0, y: 60, width: 100, height: 20 } };
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => [{ id: 'pay', role: 'button', name: 'Pay now', rect: { x: 0, y: 0, width: 100, height: 40 }, on: () => { said.text = 'Payment received'; } }, said],
      locate: () => [],
    });
    project = createProject(suite(`\n  await app.open();\n  await agent.act('${PAY}');`));

    const { outcome } = await run({ [PAY]: payWith('Pay now') }, { target: { name: 'phone', engine } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining('its check did not pass') });
    expect(replayFiles(project)).toEqual([]);
  });

  it('calls no model and writes nothing under --strict-cache', async () => {
    project = createProject(REVIEWED);
    const missing = await run({}, { strict: true });
    expect(missing.calls).toEqual([]);
    expect(missing.outcome.results[0]?.attempts.at(-1)?.error?.code).toBe('REPLAY_MISSING');
    expect(replayFiles(project)).toEqual([]);

    await record({ [PAY]: payWith('Pay now') });
    const { source } = onlyReplay(project);
    app.state.payAnswer = 'lost';
    const stale = await run({}, { strict: true });

    expect(stale.calls).toEqual([]);
    expect(stale.outcome.results[0]?.attempts.at(-1)?.error?.code).toBe('REPLAY_STALE');
    expect(onlyReplay(project).source).toBe(source);
  });

  it('runs a recording as edited by hand, and never overwrites or evicts it', async () => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    editReplay(project, "'Pay now').tap()", "/^Pay/).tap()");
    const edited = onlyReplay(project).source;
    app.state.payLabel = 'Pay $20';
    expect(failureOf((await run({}, { strict: true })).outcome)).toBeUndefined();

    app.state.payLabel = 'Complete purchase';
    expect(failureOf((await run({ [PAY]: payWith('Complete purchase') })).outcome)).toBeUndefined();
    expect(onlyReplay(project).source).toBe(edited);

    app.state.payLabel = 'Pay $20';
    app.state.payAnswer = 'lost';
    expect((await run({ [PAY]: () => [conclude('failed', 'not paid')] })).outcome.exitCode).toBe(1);
    expect(onlyReplay(project).source).toBe(edited);
  });

  it('names the line of the file where a recording failed', async () => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    editReplay(project, '\n---\n\n```js\n', "\n---\n\n```js\nconst label = 'Pay';\n\nthrow new Error(label);\n");
    const line = onlyReplay(project).source.split('\n').indexOf('throw new Error(label);') + 1;
    expect(failureOf((await run({}, { strict: true })).outcome)).toContain(`Error: Pay (line ${String(line)})`);
  });

  it.each(['passed', 'failed'] as const)('keeps the recording another worker stored while this one %s', async (status) => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    app.state.payLabel = 'Complete purchase';
    let newer = '';

    const { outcome } = await run({
      [PAY]: (call) => {
        if (newer === '') {
          const { file, source } = onlyReplay(project!);
          newer = serializeReplay({ ...parsed(source), body: parsed(source).body.replace('Pay now', 'Complete purchase') });
          writeFileSync(file, newer);
        }
        if (status === 'failed') return [conclude('failed', 'gave up')];
        return [call.results.length === 0 ? press('Complete purchase') : conclude('passed', 'paid', says('Payment received'))];
      },
    });

    expect(outcome.exitCode).toBe(status === 'passed' ? 0 : 1);
    expect(onlyReplay(project).source).toBe(newer);
  });
});

describe('what the code of a recording can reach', () => {
  it('fills a declared secret, but finds its text nowhere behind the screen, a locator, or the handle', async () => {
    project = createProject(suite(`
  await screen.navigate('/signup');
  await agent.act('fill the password', { params: { password: credentials.user('member').password } });`));
    const reached: string[] = [];
    Reflect.set(globalThis, 'reached', reached);
    onTestFinished(() => void Reflect.deleteProperty(globalThis, 'reached'));

    await record({
      'fill the password': { turns: [[{ tool: 'type_secret', on: /textbox "Password"/u, input: { name: 'member.password' } }]], verify: [{ role: 'heading', check: 'exact', expected: 'Create your workspace' }] },
    });
    withBody(`const handle = secrets['member.password'];
const field = screen.getByLabel('Password');
await field.fill(handle);
const seen = new Set();
const visit = async (value, owner, key) => {
  if (typeof value === 'string') reached.push(value);
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null || seen.has(value)) return;
  seen.add(value);
  if (typeof value === 'function' && /resolve|authorize|unseal/u.test(String(key))) {
    reached.push(String(await Promise.resolve().then(() => Reflect.apply(value, owner, [handle])).catch((cause) => cause.message)));
  }
  for (const name of Reflect.ownKeys(value)) {
    let member;
    try { member = value[name]; } catch { continue; }
    await visit(member, value, name);
  }
};
for (const [name, root] of Object.entries({ screen, field, handle })) await visit(root, undefined, name);
await expect(screen.getByRole('heading')).toBeVisible();`);

    const { outcome } = await run({}, { strict: true });

    expect(failureOf(outcome)).toBeUndefined();
    expect(reached.some((text) => text.startsWith('sealed:'))).toBe(true);
    expect(reached.filter((text) => text.includes(PASSWORD))).toEqual([]);
  });

  it('looks up no secret for a fill it refuses', async () => {
    project = createProject(suite(`
  await screen.navigate('/signup');
  await agent.act('fill the password', { maxSteps: 1, params: { password: credentials.user('member').password } });`));

    const { outcome } = await run({ 'fill the password': { turns: [[type(/textbox "Company"/u, 'Acme'), { tool: 'type_secret', on: /textbox "Password"/u, input: { name: 'member.password' } }]] } });

    expect(codeOf(outcome)).toBe('STEP_BUDGET_EXHAUSTED');
    expect(stepsOf(outcome).flatMap(({ events }) => events).filter(({ kind, name }) => kind === 'policy' && name?.startsWith('secret.'))).toEqual([]);
  });

  it('gets the app, context, and services of the test, without the members that run code in the page or read its requests', async () => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    withBody(`throw new Error([typeof app.open, typeof context.cookies, typeof services, ...['evaluate', 'webMcp', 'mouse'].filter((name) => name in screen), ...['addInitScript', 'route', 'trackRequests', 'waitForRequest', 'waitForResponse', 'waitForDownload'].filter((name) => name in context)].join());`);
    expect(failureOf((await run({}, { strict: true })).outcome)).toContain('function,function,object,mouse,waitForDownload');
  });

});

describe('every way recorded code acts goes through one fence', () => {
  const button = (id: string, name: string, on?: () => void): ScriptedNode => ({ id, role: 'button', name, rect: { x: 0, y: 0, width: 100, height: 40 }, ...(on === undefined ? {} : { on }) });

  it('counts a step of the engine as an action unless it only reads', async () => {
    const said: ScriptedNode = { id: 'said', role: 'status', text: 'Open', rect: { x: 0, y: 60, width: 100, height: 20 } };
    const { engine } = createFakeEngine({
      platform: 'ios',
      scene: () => [button('pay', 'Pay now', () => { said.text = 'Payment received'; }), said],
      extend: () => (_handle, step) => ({
        context: {
          viewport: step({ name: 'context.viewport', reads: true }, async () => 390),
          lock: step({ name: 'context.lock' }, async () => true),
        },
      }),
    });
    const target = { name: 'phone', engine };
    project = createProject(suite(`\n  await app.open();\n  await agent.act('${PAY}');`));
    await record({ [PAY]: payWith('Pay now') }, { target });

    withBody("await context.lock();\nawait expect(screen.getByRole('status')).toBeVisible();");
    expect(failureOf((await run({}, { strict: true, target })).outcome)).toBeUndefined();
    withBody("await context.viewport();\nawait expect(screen.getByRole('status')).toBeVisible();");
    expect(failureOf((await run({}, { strict: true, target })).outcome)).toContain('the recorded code changed nothing');
  });

  it('counts two taps inside waitForScreen as two actions, each with its hooks', async () => {
    const opened: string[] = [];
    const fake = createFakeEngine({
      platform: 'ios',
      screens: {},
      scene: () => ['Accept', 'Open receipt'].map((name) => button(name.replace(' ', '-'), name, () => {
        opened.push(name);
        if (name === 'Open receipt') fake.screens!.add('Receipt');
      })),
    });
    const target = { name: 'phone', engine: fake.engine };
    project = createProject(suite(`
  await app.open();
  const heard = [];
  await agent.act('open the receipt', { onBeforeAction: () => { heard.push('before'); }, onAction: ({ summary }) => { heard.push(summary); } });
  expect(heard).toEqual(['Accept', 'Open receipt'].flatMap((name) => ['before', expect.stringContaining(name)]));`));
    await record({ 'open the receipt': { turns: [[press('Accept')], [press('Open receipt')]], verify: [{ role: 'button', name: 'Accept', check: 'visible' }] } }, { target });
    withBody(`await context.waitForScreen(async () => {
  await screen.getByRole('button', 'Accept').tap();
  await screen.getByRole('button', 'Open receipt').tap();
});
expect((await context.screens()).length).toBeGreaterThan(1);`);

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toBeUndefined();
    expect(opened).toHaveLength(4);
  });

  it.each([
    { member: 'switchTab', turns: [[use('switch_tab', { tab: 2 })], [use('switch_tab', { tab: 1 })]], actions: ['switchTab', 'switchTab'] },
    { member: 'closeTab', turns: [[use('close_tab', { tab: 2 })]], actions: ['closeTab'] },
  ])('reports $member as an action to the hooks and the recording', async ({ turns, actions }) => {
    const fake = createFakeEngine({ platform: 'ios', scene: () => [button('pay', 'Pay now')], screens: {} });
    fake.screens!.add('Receipt');
    project = createProject(suite(`
  await app.open();
  const reported = [];
  await agent.act('${PAY}', { onBeforeAction: () => { reported.push('before'); }, onAction: ({ action }) => { reported.push(action); } });
  expect(reported).toEqual(${JSON.stringify(actions.flatMap((action) => ['before', action]))});`));

    await record({ [PAY]: { turns, verify: [{ role: 'button', name: 'Pay now', check: 'visible' }] } }, { target: { name: 'phone', engine: fake.engine } });

    expect(onlyReplay(project).header['actions']).toBe(actions.length);
  });

  it('only looks after a swipe of scroll_to that may have gone through', async () => {
    const swipes: string[] = [];
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap', 'swipe'],
      scene: () => [{ id: 'list', role: 'list', name: 'Contacts', rect: { x: 0, y: 0, width: 100, height: 100 }, children: [button('row', 'Contact 1')] }],
      perform: (_ref, { kind }) => {
        swipes.push(kind);
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the device stopped answering', { retryable: false });
      },
    });
    project = createProject(suite("\n  await app.open();\n  await agent.act('find contact 11');"));

    const { calls, outcome } = await run({ 'find contact 11': ({ results }) => [results.length === 0 ? use('scroll_to', { text: 'Contact 11' }) : conclude('passed', 'found')] }, { target: { name: 'phone', engine } });

    expect(swipes).toEqual(['swipe']);
    expect(calls.at(-1)?.tools).not.toContain('tap');
    expect(outcome.exitCode).toBe(1);
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true });
  });

  it.each([
    { read: 'textContent() of a missing element', code: "screen.getByRole('heading', 'Receipt').textContent();", said: '1 call(s) were not awaited' },
    { read: 'isVisible() that decides about a tap', code: "if (screen.getByRole('button', 'Refund').isVisible()) await screen.getByRole('button', 'Pay now').tap();", said: 'a read before it was not awaited' },
  ])('fails recorded code for an un-awaited $read', async ({ code, said }) => {
    project = createProject(REVIEWED);
    await record({ [PAY]: payWith('Pay now') });
    const before = app.charges.length;
    withBody(`${code}\nawait expect(screen.getByRole('button', 'Pay now')).toBeVisible();`);

    expect(failureOf((await run({}, { strict: true })).outcome)).toContain(said);
    expect(app.charges.slice(before)).toEqual([]);
  });

  it.each(['the agent', 'an executor'])('runs the body of a project tool that %s calls inside the test attempt', async (caller) => {
    const seed = async (): Promise<string> => test.step('seed the order', async () => {
      e2eExpect.soft(app.state.payLabel).toBe('Pay now');
      await e2eExpect.poll(() => app.state.payAnswer).toBe('confirmed');
      return 'seeded';
    });
    const seeds = defineTool(tool({ description: 'Seed the order', inputSchema: z.object({}), execute: seed }), { mutates: true });
    const executor: StepExecutor = {
      name: 'seeding-executor',
      runStep: async ({ budgets }) => ({ status: 'passed', summary: await budgets.runTool({ name: 'seeds', mutates: true }, seed) }),
    };
    project = createProject(REVIEWED);

    const { calls, outcome } = await run(
      { [PAY]: ({ results }) => [results.length === 0 ? use('seeds') : conclude('passed', 'seeded')] },
      caller === 'the agent' ? { tools: { seeds } } : { executor },
    );

    expect(failureOf(outcome), calls.at(-1)?.results.join('\n')).toBeUndefined();
    expect(stepsOf(outcome)).toContainEqual(expect.objectContaining({ label: 'seed the order', status: 'passed' }));
  });

  it('runs calls sent together one after another, each with its hooks', async () => {
    const pressed: string[] = [];
    const { engine } = createFakeEngine({ platform: 'ios', scene: () => ['One', 'Two', 'Three'].map((name) => button(name, name, () => void pressed.push(name))) });
    project = createProject(suite(`
  await app.open();
  const heard = [];
  await agent.act('press all', {
    onBeforeAction: async () => { heard.push('before'); await screen.getByRole('button', 'One').waitFor(); heard.push('ready'); },
    onAction: async ({ summary }) => { heard.push('after'); await screen.getByRole('button', 'One').waitFor(); heard.push('done'); },
  });
  expect(heard).toEqual(Array(3).fill(['before', 'ready', 'after', 'done']).flat());`));

    const target = { name: 'phone', engine };
    await record({ 'press all': { turns: [[press('One'), press('Two'), press('Three')]], verify: [{ role: 'button', name: 'One', check: 'visible' }] } }, { target });
    expect(pressed).toEqual(['One', 'Two', 'Three']);
    withBody(`await Promise.all(['One', 'Two', 'Three'].map((name) => screen.getByRole('button', name).tap()));
await expect(screen.getByRole('button', 'One')).toBeVisible();`);

    expect(failureOf((await run({}, { strict: true, target })).outcome)).toBeUndefined();
    expect(pressed.slice(3).toSorted()).toEqual(['One', 'Three', 'Two']);
  });
});

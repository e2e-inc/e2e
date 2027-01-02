import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { tool } from 'ai';
import { z } from 'zod';
import { parseReplay, serializeReplay, type ReplayRecording } from '@e2e-dev/core/lib/cache/replay-file';
import { alertDigest } from '@e2e-dev/core/lib/agent/alert-watch';
import { EngineError } from '@e2e-dev/core/engine';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import type { StepCacheInfo } from '@e2e-dev/core/lib/run/steps';
import { builtInAgent, createProjectTools, defineTool } from '../../src/agent/public.ts';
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
  Object.assign(app.state, { payLabel: 'Pay now', payAnswer: 'confirmed', discount: 0, rows: [], billPaid: false });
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
      inputSchema: z.object({ order: z.string(), dollars: z.number().transform((dollars) => dollars * 100), lines: z.array(z.object({ sku: z.string(), count: z.number() })) }),
      execute: async (input) => {
        seeded.push(structuredClone(input));
        return { seeded: input.lines.splice(0).length };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: `${String(output.seeded)} lines` }),
    }), { mutates: true });
    project = createProject(suite(`
  await screen.navigate('/checkout');
  await agent.act('seed {order}, then review it', { params: { order: unique('order-' + randomUUID()) } });`));

    await recordThenReplay({
      'seed {order}, then review it': ({ prompt, results }) => [
        [use('seed-order', { order: /"order":"([^"]+)"/u.exec(prompt)![1], dollars: 5, lines: [{ sku: "Ada's mug", count: 2 }] })],
        [tap(/button "Review order"/u)],
      ][results.length] ?? [conclude('passed', 'reviewed', [{ role: 'button', name: 'Pay now', check: 'visible' }])],
    }, { tools: { 'seed-order': seed } });

    expect(bodyOf()).toBe(`await tools['seed-order']({ order: params.order, dollars: 5, lines: [{ sku: "Ada's mug", count: 2 }] });
await screen.getByRole('button', 'Review order').tap();
await expect(screen.getByRole('button', 'Pay now')).toBeVisible();`);
    expect(seeded).toMatchObject([{ dollars: 500, lines: [{ sku: "Ada's mug" }] }, { dollars: 500, lines: [{ sku: "Ada's mug" }] }]);
    expect(new Set(seeded.map((input) => (input as { order: string }).order)).size).toBe(2);
    expect(parsed(onlyReplay(project).source).summary).toMatch(/^step passed; .* what "seed-order" returned is not in it$/u);
  });

  it.each([
    { value: 'is also a fixed param', fixed: ", recipient: 'billing@shop.test'", input: { to: 'billing@shop.test' }, detail: 'params.sender is also fixed text or another param' },
    { value: 'went into two arguments', fixed: '', input: { from: 'billing@shop.test', to: 'billing@shop.test' }, detail: 'the value of params.sender twice' },
  ])('records nothing when the value of a unique param $value', async ({ fixed, input, detail }) => {
    const send = defineTool(tool({ description: 'Send', inputSchema: z.object({ from: z.string().optional(), to: z.string() }), execute: async () => 'sent' }), { mutates: true });
    project = createProject(suite(`\n  await screen.navigate('/checkout');\n  await agent.act('send it from {sender}', { params: { sender: unique('billing@shop.test')${fixed} } });`));

    const { outcome } = await run({
      'send it from {sender}': { turns: [[use('send', input)], [press('Review order')]], verify: [{ role: 'button', name: 'Pay now', check: 'visible' }] },
    }, { tools: { send } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining(detail) });
  });

  it('keeps a fixed param whose text holds the value of a unique one', async () => {
    const sent: unknown[] = [];
    const send = defineTool(tool({ description: 'Send', inputSchema: z.object({ from: z.string(), to: z.string() }), execute: async (input) => { sent.push(input); return 'sent'; } }), { mutates: true });
    const from = (sender: string) => suite(`\n  await screen.navigate('/checkout');\n  await agent.act('send it from {sender}', { params: { sender: unique('${sender}'), recipient: 'alexsmith2@example.com' } });`);
    project = createProject(from('alexsmith'));
    await record({ 'send it from {sender}': {
      turns: [[use('send', { from: 'alexsmith', to: 'alexsmith2@example.com' })], [press('Review order')]], verify: [{ role: 'button', name: 'Pay now', check: 'visible' }],
    } }, { tools: { send } });
    writeFileSync(path.join(project.dir, 'tests/shop.e2e.ts'), Object.values(from('bobsmith'))[0]!);

    expect(failureOf((await run({}, { tools: { send }, strict: true })).outcome)).toBeUndefined();
    expect(sent).toEqual([{ from: 'alexsmith', to: 'alexsmith2@example.com' }, { from: 'bobsmith', to: 'alexsmith2@example.com' }]);
  });

  it('records nothing for a tool whose schema changed the input before the runner saw it', async () => {
    const paid: number[] = [];
    const pay = defineTool(tool({
      description: 'Pay', inputSchema: z.object({ dollars: z.number().transform((dollars) => dollars * 100) }), execute: async ({ dollars }) => void paid.push(dollars),
    }), { mutates: true });
    const executor: StepExecutor = {
      name: 'own-loop', tools: true,
      runStep: async (context) => {
        await context.observe({ tree: true });
        await createProjectTools(context, context.step.tools ?? {})['pay']!.execute!({ dollars: 500 } as never, { toolCallId: 'pay', messages: [], context: undefined as never });
        const observation = await context.observe({ tree: true });
        const id = /#?(\S+) button "Review order"/u.exec(observation.text)?.[1] ?? 'missing';
        await context.actions.tap({ id: id.replace('#', '') });
        const verify = context.recordChecks?.([{ role: 'button', name: 'Pay now', check: 'visible' }]);
        return { status: 'passed', summary: 'paid', ...(typeof verify === 'object' ? { verify } : {}) };
      },
    };
    Reflect.set(globalThis, 'payTool', pay);
    onTestFinished(() => void Reflect.deleteProperty(globalThis, 'payTool'));
    project = createProject(suite("\n  await screen.navigate('/checkout');\n  await agent.act('pay and review', { tools: { pay: globalThis.payTool } });"));

    const { outcome } = await run({}, { executor });

    expect(failureOf(outcome)).toBeUndefined();
    expect(paid).toEqual([500]);
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining('the schema of pay changed its input') });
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
    let startsAt = 0;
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
        page = startsAt;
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

    startsAt = 3;
    const alreadyShown = await run({}, { strict: true, target: { name: 'phone', engine } });
    expect(failureOf(alreadyShown.outcome)).toBeUndefined();
  });

  const deleting = (row: string, verify: readonly ReplayCheck[] = says(`Deleted ${row}`)): StepScript => ({ prompt, results }) => {
    if (results.length > 0) return [conclude('passed', 'deleted', verify)];
    const lines = prompt.split('\n');
    const button = lines.slice(lines.findIndex((line) => line.includes(`"${row} Delete"`))).find((line) => line.includes('button "Delete"'));
    return [use('tap', { target: /#(\S+)/u.exec(button ?? '')?.[1] })];
  };

  it.each([
    { row: 'Rent', rows: ['Rent deposit', 'Rent'], later: ['Rent deposit'] },
    { row: 'Bravo', rows: ['Alpha', 'Bravo'], later: ['Alpha'] },
    { row: 'Solo', rows: ['Solo'], later: ['Other'] },
  ])('presses the button of the row $row, and never the one of another row once it is gone', async ({ row, rows, later }) => {
    app.state.rows = rows;
    app.deleted.length = 0;
    project = createProject(suite("\n  await screen.navigate('/budget');\n  await agent.act('delete the row');"));

    await recordThenReplay({ 'delete the row': deleting(row) });
    app.state.rows = later;
    const gone = await run({}, { strict: true });

    expect(app.deleted).toEqual([row, row]);
    expect(codeOf(gone.outcome)).toBe('REPLAY_STALE');
  });

  it('records nothing when only its position tells the control apart', async () => {
    app.state.rows = ['Rent', 'Rent'];
    project = createProject(suite("\n  await screen.navigate('/budget');\n  await agent.act('delete the row');"));

    const { outcome } = await run({ 'delete the row': deleting('Rent') });

    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded' });
  });

  it('finds a control by a name longer than the tree shows, and a text that shares its element with another', async () => {
    project = createProject(suite("\n  await screen.navigate('/addresses');\n  await agent.act('save the address');"));

    await recordThenReplay({ 'save the address': { turns: [[tap(/button "Save this address/u)]], verify: [{ text: '\u00b7 7 Pine Way, Bend', check: 'visible' }] } });

    expect(bodyOf()).not.toMatch(/\.nth\(|\.first\(/u);
  });

  it.each([
    { frame: 'its title', name: 'card', locates: 'css:light=[title="Card form"]' },
    { frame: 'its id', name: 'chat', locates: 'css:light=[id="chat"]' },
  ])('records a tap in an iframe told apart by $frame', async ({ name, locates }) => {
    project = createProject(suite(`\n  await screen.navigate('/widgets');\n  await agent.act('open the widget');`));

    await recordThenReplay({ 'open the widget': { turns: [[press(`Go to ${name}`)]], verify: says(`Went to ${name}`) } });

    expect(bodyOf()).toContain(`screen.frameLocator('${locates}').getByRole('button', 'Go to ${name}').tap();`);
  });

  it('records nothing for a tap in an iframe only its position tells apart', async () => {
    project = createProject(suite("\n  await screen.navigate('/widgets');\n  await agent.act('open the widget');"));

    const { outcome } = await run({ 'open the widget': { turns: [[press('Go to ads')]], verify: says('Went to ads') } });

    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining('only its position tells its frame apart') });
  });

  it('records nothing for an option the screen made up during the run', async () => {
    const { engine } = createFakeEngine({
      platform: 'ios', actions: ['selectOption'],
      scene: () => {
        const said: ScriptedNode = { id: 'said', role: 'status', text: 'Your slot is SL-48213', rect: { x: 0, y: 60, width: 100, height: 20 } };
        return [{ id: 'slot', role: 'combobox', name: 'Slot', rect: { x: 0, y: 0, width: 100, height: 40 }, options: [{ label: 'Slot SL-48213', value: '1' }], on: () => { said.text = 'Booked'; } }, said];
      },
    });
    project = createProject(suite("\n  await app.open();\n  await agent.act('book my slot');"));

    const { outcome } = await run({ 'book my slot': { turns: [[{ tool: 'select', on: /combobox "Slot"/u, input: { value: 'Slot SL-48213' } }]], verify: says('Booked') } }, { target: { name: 'phone', engine } });

    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining('which was made during this run') });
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

describe('rows told apart by a count such as "Row 1 of 2"', () => {
  const ORDERS = ['Alpha', 'Beta'];
  const opening = (rowIds: boolean) => {
    const opened: string[] = [];
    const state = { order: ORDERS };
    const { engine } = createFakeEngine({ platform: 'ios', actions: ['tap'], scene: () => {
      const said: ScriptedNode = { id: 'said', role: 'status', text: 'Nothing open' };
      return [...state.order.map((key, at): ScriptedNode => ({
        id: key, role: 'listitem', name: `Row ${String(at + 1)} of 2`, ...(rowIds ? { testId: `order-${key}` } : {}),
        children: [{ id: `${key}-count`, role: 'text', text: `Row ${String(at + 1)} of 2` }, { id: `${key}-open`, role: 'button', name: 'Open', testId: 'open', on: () => {
          opened.push(key);
          said.text = 'Opened';
        } }],
      })), said];
    } });
    const script: StepScript = ({ results }) => [results.length > 0 ? conclude('passed', 'opened', says('Opened')) : use('tap', { target: 'Alpha-open' })];
    return { opened, state, target: { name: 'phone', engine }, scripts: { 'open order Alpha': script } };
  };

  beforeEach(() => {
    project = createProject(suite("\n  await app.open();\n  await agent.act('open order Alpha');"));
  });

  it("follows the row's test ID when the rows trade places", async () => {
    const { opened, state, target, scripts } = opening(true);
    await record(scripts, { target });
    state.order = ORDERS.toReversed();
    const { outcome } = await run({}, { target, strict: true });
    expect(failureOf(outcome)).toBeUndefined();
    expect(opened).toEqual(['Alpha', 'Alpha']);
  });

  it('records nothing when only the count tells the rows apart', async () => {
    const { opened, target, scripts } = opening(false);
    const { outcome } = await run(scripts, { target });
    expect(opened).toEqual(['Alpha']);
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded' });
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

describe('a replay stops on an alert the recording does not know', () => {
  const ORDER = 'order the mug';
  const ordering = () => {
    const state = { onReview: '', beside: '', whileSaving: '', toast: '', flicker: '' };
    const taps: string[] = [];
    let showing: ScriptedNode | undefined;
    let save = (): void => undefined;
    let seen = 0;
    const { engine } = createFakeEngine({ platform: 'ios', actions: ['tap'],
      observe: () => {
        if (showing?.states?.hidden !== false) return;
        seen += 1;
        if (state.whileSaving !== '' && seen === 2) setImmediate(() => save());
        if (state.flicker !== '') setImmediate(() => { showing!.states = { hidden: true }; });
      },
      scene: () => {
        const alert: ScriptedNode = { id: 'alert', role: 'alert', text: '', states: { hidden: true } };
        const said: ScriptedNode = { id: 'said', role: 'status', text: 'Draft' };
        const show = (text: string): void => {
          alert.text = text;
          alert.states = { hidden: text === '' };
        };
        showing = alert;
        save = () => {
          show('');
          said.text = 'Ordered';
        };
        const on = (name: string, act: () => void) => () => {
          taps.push(name);
          act();
        };
        return [
          { id: 'review', role: 'button', name: 'Review', on: on('Review', () => show(state.onReview || state.flicker)) },
          { id: 'order', role: 'button', name: 'Order', on: on('Order', () => {
            if (state.whileSaving !== '') return show(state.whileSaving);
            said.text = 'Ordered';
            show(state.beside || state.toast);
          }) },
          alert, said,
        ];
      } });
    return { state, taps, target: { name: 'phone', engine } };
  };
  const script: StepScript = { turns: [[press('Review')], [press('Order')]], verify: says('Ordered') };

  beforeEach(() => {
    project = createProject(suite(`\n  await app.open();\n  await agent.act('${ORDER}');`));
  });

  it.each([
    { when: 'between two actions', shows: 'onReview', sent: ['Review'] },
    { when: 'beside the expected result', shows: 'beside', sent: ['Review', 'Order'] },
    { when: 'only until the expected result', shows: 'whileSaving', sent: ['Review', 'Order'] },
  ] as const)('fails under --strict-cache when it shows $when', async ({ shows, sent }) => {
    const { state, taps, target } = ordering();
    await record({ [ORDER]: script }, { target });
    taps.length = 0;
    state[shows] = 'Payment failed';

    const { calls, outcome } = await run({}, { target, strict: true });

    expect(codeOf(outcome)).toBe('REPLAY_STALE');
    expect(failureOf(outcome)).toContain('"Payment failed"');
    expect(taps).toEqual(sent);
    expect(calls).toEqual([]);
  });

  it('replays past an alert the recording saw, whatever number it holds', async () => {
    const { state, target } = ordering();
    state.toast = 'Order 12 placed';
    await record({ [ORDER]: script }, { target });
    state.toast = 'Order 13 placed';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toBeUndefined();
  });

  it('replays past an alert that is gone before the screen settles', async () => {
    const { state, target } = ordering();
    await record({ [ORDER]: script }, { target });
    state.flicker = 'Updating total';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toBeUndefined();
  });

  it('sends nothing more once one of two calls made together saw the alert', async () => {
    const { state, taps, target } = ordering();
    await record({ [ORDER]: script }, { target });
    withBody(`await screen.getByRole('button', 'Review').tap();
await Promise.allSettled([screen.getByRole('button', 'Order').tap(), screen.getByRole('button', 'Order').tap()]);
await expect(screen.getByRole('status')).toHaveText('Ordered');`);
    taps.length = 0;
    state.beside = 'Payment failed';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toContain('"Payment failed"');
    expect(taps).toEqual(['Review', 'Order']);
  });

  it('does not send an action whose control came after the alert', async () => {
    const state = { fails: false };
    const taps: string[] = [];
    const { engine } = createFakeEngine({ platform: 'ios', actions: ['tap'], scene: (stage) => {
      const alert: ScriptedNode = { id: 'alert', role: 'alert', text: 'Payment failed', states: { hidden: true } };
      const said: ScriptedNode = { id: 'said', role: 'status', text: 'Draft' };
      const order: ScriptedNode = { id: 'order', role: 'button', name: 'Loading', on: () => {
        taps.push('Order');
        alert.states = { hidden: true };
        said.text = 'Ordered';
      } };
      const review: ScriptedNode = { id: 'review', role: 'button', name: 'Review', on: () => {
        taps.push('Review');
        if (state.fails) stage.after(100, () => { alert.states = { hidden: false }; });
        stage.after(state.fails ? 1_250 : 0, () => { order.name = 'Order'; });
      } };
      return [review, order, alert, said];
    } });
    const target = { name: 'phone', engine };
    await record({ [ORDER]: script }, { target });
    taps.length = 0;
    state.fails = true;

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toContain('"Payment failed"');
    expect(taps).toEqual(['Review']);
  });

  const slowShop = () => {
    const state: { onReview: 'alert' | 'unreadable' | 'slow' | 'covered' | 'stale' | 'gone' | 'unreachable' | '' } = { onReview: '' };
    const taps: string[] = [];
    let after: typeof state.onReview = '';
    let readSince = false;
    const stale = () => new EngineError('NODE_STALE', 'the control changed since it was located', { retryable: true });
    const { engine, callsOf } = createFakeEngine({ platform: 'ios', actions: ['tap', 'swipe', 'scrollIntoView'],
      onLocate: () => { readSince = false; },
      observe: async () => {
        readSince = true;
        // oxlint-disable-next-line e2e/no-test-sleep -- fakes an engine that reads the screen slowly
        if (after === 'slow') await new Promise((resolve) => { setTimeout(resolve, 600); });
        if (after !== 'unreadable') return;
        after = '';
        throw new EngineError('ENGINE_FAILURE', 'the screen could not be read', { retryable: false });
      },
      scene: (stage) => {
        const alert: ScriptedNode = { id: 'alert', role: 'alert', text: 'Payment failed', states: { hidden: true } };
        const said: ScriptedNode = { id: 'said', role: 'status', text: 'Draft' };
        const order: ScriptedNode = { id: 'order', role: 'button', name: 'Order', testId: 'order', on: ({ kind }) => {
          if (kind === 'scrollIntoView' && after === 'unreachable') {
            alert.states = { hidden: false };
            order.states = { hidden: true };
            throw new EngineError('NOT_ACTIONABLE', 'the control cannot be scrolled into view', { retryable: false });
          }
          if (kind !== 'tap') return;
          if (after === 'stale' && readSince) throw stale();
          if (after === 'gone') {
            after = '';
            order.testId = 'loading';
            stage.after(100, () => { alert.states = { hidden: false }; });
            stage.after(500, () => { order.testId = 'order'; });
            throw stale();
          }
          taps.push('Order');
          order.text = 'Ordered';
          said.text = 'Ordered';
        } };
        return [{ id: 'review', role: 'button', name: 'Review', on: () => {
          taps.push('Review');
          after = taps.length > 1 ? '' : state.onReview;
          if (after === 'alert') stage.after(150, () => { alert.states = { hidden: false }; });
          if (after !== 'covered') return;
          alert.states = { hidden: false };
          order.name = 'Order, covered';
        } }, order, alert, said];
      } });
    const sentInReplay = () => callsOf(1, 'perform').map(({ action }) => action.kind);
    return { state, taps, sentInReplay, target: { name: 'phone', engine } };
  };

  it('does not send an action when the alert came while onBeforeAction ran', async () => {
    const { state, taps, target } = slowShop();
    project = createProject(suite(`
  await app.open();
  await agent.act('${ORDER}', { onBeforeAction: () => new Promise((resolve) => setTimeout(resolve, 400)) });`));
    await record({ [ORDER]: script }, { target });
    taps.length = 0;
    state.onReview = 'alert';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toContain('"Payment failed"');
    expect(taps).toEqual(['Review']);
  });

  it('names the alert when it hides the control the next action needs', async () => {
    const { state, taps, target } = slowShop();
    await record({ [ORDER]: script }, { target });
    withBody(`await screen.getByRole('button', 'Review').tap();
await screen.getByRole('button', 'Order').tap({ timeout: 500 });
await expect(screen.getByRole('status')).toHaveText('Ordered');`);
    taps.length = 0;
    state.onReview = 'covered';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toContain('"Payment failed"');
    expect(taps).toEqual(['Review']);
  });

  it('replays past a screen that could not be read once', async () => {
    const { state, target } = slowShop();
    await record({ [ORDER]: script }, { target });
    state.onReview = 'unreadable';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toBeUndefined();
  });

  it('does not send an action after its own timeout', async () => {
    const { state, taps, target } = slowShop();
    await record({ [ORDER]: script }, { target });
    withBody(`await screen.getByRole('button', 'Review').tap();
await screen.getByRole('button', 'Order').tap({ timeout: 300 });
await expect(screen.getByRole('status')).toHaveText('Ordered');`);
    taps.length = 0;
    state.onReview = 'slow';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toContain('timed out before');
    expect(taps).toEqual(['Review']);
  });

  it('does not send an action whose timeout passed behind another action', async () => {
    const { state, taps, target } = slowShop();
    await record({ [ORDER]: script }, { target });
    withBody(`await screen.getByRole('button', 'Review').tap();
await Promise.all([screen.getByRole('button', 'Review').tap(), screen.getByRole('button', 'Order').tap({ timeout: 300 })]);
await expect(screen.getByRole('status')).toHaveText('Ordered');`);
    taps.length = 0;
    state.onReview = 'slow';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toContain('timed out before');
    expect(taps).not.toContain('Order');
  });

  it('sends an action on an engine where reading the screen makes the located control stale', async () => {
    const { state, taps, target } = slowShop();
    await record({ [ORDER]: script }, { target });
    taps.length = 0;
    state.onReview = 'stale';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toBeUndefined();
    expect(taps).toEqual(['Review', 'Order']);
  });

  it('looks again when a stale control has to come back first', async () => {
    const { state, taps, target } = slowShop();
    await record({ [ORDER]: script }, { target });
    taps.length = 0;
    state.onReview = 'gone';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toContain('"Payment failed"');
    expect(taps).toEqual(['Review']);
  });

  it('looks again before the swipe that follows a failed scroll to the control', async () => {
    const { state, taps, sentInReplay, target } = slowShop();
    await record({ [ORDER]: script }, { target });
    withBody(`await screen.getByRole('button', 'Review').tap();
await screen.scrollUntilVisible(screen.getByTestId('order'), { timeout: 2000 });
await screen.getByTestId('order').tap();
await expect(screen.getByRole('status')).toHaveText('Ordered');`);
    taps.length = 0;
    state.onReview = 'unreachable';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toContain('"Payment failed"');
    expect(sentInReplay()).toEqual(['tap', 'scrollIntoView']);
  });

  it('sends an action while a check keeps reading the same control', async () => {
    const { state, taps, target } = slowShop();
    await record({ [ORDER]: script }, { target });
    withBody(`await screen.getByRole('button', 'Review').tap();
await Promise.all([expect(screen.getByTestId('order')).toHaveText('Ordered'), screen.getByTestId('order').tap({ timeout: 2500 })]);
await expect(screen.getByRole('status')).toHaveText('Ordered');`);
    taps.length = 0;
    state.onReview = 'slow';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toBeUndefined();
    expect(taps).toEqual(['Review', 'Order']);
  });

  it('records nothing when the screen was too long to list an alert', async () => {
    const { engine } = createFakeEngine({ platform: 'ios', actions: ['tap'], scene: () => {
      const said: ScriptedNode = { id: 'said', role: 'status', text: 'Draft' };
      return [
        { id: 'order', role: 'button', name: 'Order', on: () => { said.text = 'Ordered'; } }, said,
        ...Array.from({ length: 2_000 }, (_, at): ScriptedNode => ({ id: `line-${String(at)}`, role: 'text', text: `A line of the terms that fills the listing, number ${String(at)}` })),
        { id: 'alert', role: 'alert', text: 'Payment failed' },
      ];
    } });

    const { calls, outcome } = await run({ [ORDER]: { turns: [[press('Order')]], verify: says('Ordered') } }, { target: { name: 'phone', engine } });

    expect(JSON.stringify(calls)).not.toContain('Payment failed');
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining('"Payment failed"') });
  });

  it('hands the rest of the step to the agent, and replays once the agent accepted the alert', async () => {
    const { state, taps, target } = ordering();
    await record({ [ORDER]: script }, { target });
    taps.length = 0;
    state.onReview = 'Prices changed';

    const { calls, outcome } = await run({ [ORDER]: { turns: [[press('Order')]], verify: says('Ordered') } }, { target });

    expect(failureOf(outcome)).toBeUndefined();
    expect(calls[0]?.prompt).toContain('Prices changed');
    expect(taps).toEqual(['Review', 'Order']);
    expect(failureOf((await run({}, { target, strict: true })).outcome)).toBeUndefined();
  });

  it('fails the step when it shows after the last action, whatever the agent makes of the screen', async () => {
    const { state, taps, target } = ordering();
    await record({ [ORDER]: script }, { target });
    taps.length = 0;
    state.beside = 'Payment failed';

    const { calls, outcome } = await run({ [ORDER]: () => [conclude('passed', 'ordered')] }, { target });

    expect(calls.map(({ tools }) => tools.includes('tap'))).toEqual([false]);
    expect(taps).toEqual(['Review', 'Order']);
    expect(outcome.exitCode).toBe(1);
    expect(cacheOf(outcome)[0]).toMatchObject({ reason: 'end-mismatch', detail: expect.stringContaining('"Payment failed"'), write: 'evicted' });
  });

  it('accepts an alert the step before it left on the screen', async () => {
    const { state, target } = ordering();
    const again = 'order it again';
    writeFileSync(path.join(project!.dir, 'tests/shop.e2e.ts'), Object.values(suite(`
  await app.open();
  await agent.act('${ORDER}');
  await screen.getByRole('status').waitFor();
  await agent.act('${again}');`))[0]!);
    const reviewAgain: StepScript = { turns: [[press('Review')]], verify: [{ role: 'alert', check: 'exact', expected: 'Basket open' }] };
    state.onReview = 'Basket open';
    expect(failureOf((await run({ [ORDER]: script, [again]: reviewAgain }, { target })).outcome)).toBeUndefined();
    for (const { file, source } of replayFiles(project!)) {
      if (source.includes("'Order'")) writeFileSync(file, source.replace(/^alerts: .*$/mu, (line) => `${line} ${alertDigest('Out of stock soon', [])}`));
    }
    state.toast = 'Out of stock soon';

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toBeUndefined();
  });
});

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

  it('hands the rest of the step to the agent when a tool it recorded was renamed', async () => {
    const refund = refunding();
    const verify: ReplayCheck[] = [{ role: 'button', name: 'Pay now', check: 'visible' }];
    project = createProject(WHOLE_CHECKOUT);
    await record({ [PAY]: { turns: [[press('Review order')], [use('refund')]], verify } }, { tools: { refund: refund.tool } });

    const { outcome } = await run({ [PAY]: { turns: [[use('reimburse')]], verify } }, { tools: { reimburse: refund.tool } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(refund.state.calls).toBe(2);
    expect(bodyOf()).toBe(`await screen.getByRole('button', 'Review order').tap();\nawait tools.reimburse();\nawait expect(screen.getByRole('button', 'Pay now')).toBeVisible();`);
  });

  it('keeps the scroll of a recording it repairs', async () => {
    let send = 'Send';
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap', 'swipe'],
      scene: () => {
        const box = (y: number) => ({ x: 0, y, width: 100, height: 40 });
        const said: ScriptedNode = { id: 'said', role: 'status', text: 'Nothing sent', rect: box(200) };
        return [
          { id: 'terms', role: 'heading', text: 'Terms', rect: box(0) },
          { id: 'end', role: 'heading', text: 'Signature', rect: box(40), appearsAfterSwipes: 1 },
          { id: 'send', role: 'button', name: send, rect: box(80), appearsAfterSwipes: 1, on: () => { said.text = 'Sent'; } },
          said,
        ];
      },
    });
    const target = { name: 'phone', engine };
    project = createProject(suite("\n  await app.open();\n  await agent.act('sign the terms');"));
    await record({ 'sign the terms': { turns: [[use('scroll_to', { text: 'Signature' })], [press('Send')]], verify: says('Sent') } }, { target });
    send = 'Submit';

    const { outcome } = await run({ 'sign the terms': { turns: [[press('Submit')]], verify: says('Sent') } }, { target });

    expect(failureOf(outcome)).toBeUndefined();
    expect(bodyOf()).toBe(`await screen.scrollUntilVisible(screen.getByText('Signature'));\nawait screen.getByRole('button', 'Submit').tap();\nawait expect(screen.getByRole('status')).toHaveText('Sent');`);
    expect(failureOf((await run({}, { target, strict: true })).outcome)).toBeUndefined();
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
    if ('edit' in row) editReplay(project, PRESS_PAY, `${PRESS_PAY} // pays once`);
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

  it.each(['ACTION_MAY_HAVE_COMMITTED', 'ENGINE_FAILURE'] as const)('lets a live grammar executor recover after %s without saving a recording', async (code) => {
    let attempts = 0;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      scene: () => [
        { id: 'pay', role: 'button', name: 'Pay now', rect: { x: 0, y: 0, width: 100, height: 40 } },
        { id: 'said', role: 'status', text: attempts > 1 ? 'Payment received' : 'Unpaid', rect: { x: 0, y: 60, width: 100, height: 20 } },
      ],
      perform: () => {
        attempts += 1;
        if (attempts === 1) throw new EngineError(code, 'the device stopped answering', { retryable: false });
      },
    });
    const executor: StepExecutor = {
      name: 'grammar', version: '1',
      runStep: async (context) => {
        const { text } = await context.observe();
        const id = /(\S+) button "Pay now"/u.exec(text)?.[1] ?? 'missing';
        await context.actions.tap({ id }).catch(() => undefined);
        await context.actions.tap({ id });
        return { status: 'passed', summary: 'paid', verify: says('Payment received') };
      },
    };
    project = createProject(suite(`\n  await app.open();\n  await agent.act('${PAY}');`));

    const { outcome } = await run({}, { target: { name: 'phone', engine }, executor });

    expect(attempts).toBe(2);
    expect(outcome.exitCode).toBe(0);
    expect(replayFiles(project)).toEqual([]);
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded' });
  });

  it('fails a replayed step whose Pay press never answered, without pressing it again', async () => {
    let hangs = false;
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
    await record({ [PAY]: payWith('Pay now') }, { target });
    hangs = true;
    charges = 0;

    const { calls, outcome } = await run({ [PAY]: ({ results }) => [results.length < 1 ? press('Pay now') : conclude('passed', 'the screen says it is paid')] }, { target });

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
    project = createProject(WHOLE_CHECKOUT);
    await record({ [PAY]: { turns: [[use('refund')], [press('Review order')], [press('Pay now')]], verify: says('Payment received') } }, { tools: { refund: refund.tool } });
    withBody(`await screen.getByRole('button', 'Review order').tap();\n${code}\nawait expect(screen.getByRole('button', 'Pay now')).toBeVisible();`);
    refund.state.breaks = true;

    const { outcome } = await run({ [PAY]: () => [conclude('passed', 'refunded')] }, { tools: { refund: refund.tool } });

    expect(refund.state.calls).toBe(2);
    expect(outcome.exitCode).toBe(1);
    expect(cacheOf(outcome)[0]?.reason).toBe('action-uncertain');
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true, mutatingDispatches: 2 });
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

it('does not repeat a replayed swipe that may have gone through', async () => {
  let breaks = false;
  const swipes: string[] = [];
  let done: ScriptedNode | undefined;
  const { engine } = createFakeEngine({
    platform: 'ios',
    actions: ['tap', 'swipe'],
    scene: () => {
      done = { id: 'done', role: 'status', text: 'Inbox', rect: { x: 0, y: 60, width: 100, height: 20 } };
      return [{ id: 'row', role: 'button', name: 'Invoice from Acme', rect: { x: 0, y: 0, width: 100, height: 40 } }, done];
    },
    perform: (_ref, { kind }) => {
      swipes.push(kind);
      if (breaks) throw new Error('the device stopped answering');
      if (done !== undefined) done.text = 'Archived';
    },
  });
  const target = { name: 'phone', engine };
  project = createProject(suite("\n  await app.open();\n  await agent.act('archive the message');"));
  const swipe = use('scroll', { direction: 'right' });
  await record({ 'archive the message': { turns: [[swipe]], verify: says('Archived') } }, { target });
  breaks = true;
  swipes.length = 0;

  const { calls, outcome } = await run({ 'archive the message': () => [conclude('passed', 'archived')] }, { target });

  expect(swipes).toEqual(['swipe']);
  expect(calls.at(-1)?.tools).not.toContain('scroll');
  expect(outcome.exitCode).toBe(1);
  expect(traces.last.state).toMatchObject({ effect: 'unknown', fenced: true });
});

describe('a replay sends nothing when the step starts somewhere else', () => {
  const BILL = 'pay the bill';
  const billAt = (route: string) => suite(`\n  await screen.navigate('${route}');\n  await agent.act('${BILL}');`);
  const payBill: StepScript = { turns: [[press('Pay')]], verify: says('Paid') };

  beforeEach(() => {
    app.charges.length = 0;
    project = createProject(billAt('/invoices/A'));
  });

  it('refuses another route, and replays a recording that names none', async () => {
    await record({ [BILL]: { ...payBill, verify: [{ withinTestId: 'summary', role: 'status', name: 'Paid', check: 'count', expected: '1' }] } });
    expect(onlyReplay(project!).header['route']).toBe('/invoices/A');
    expect(bodyOf()).toContain("expect(screen.getByTestId('summary').getByRole('status')).toHaveText('Paid');");
    const startAt = (route: string): void => writeFileSync(path.join(project!.dir, 'tests/shop.e2e.ts'), Object.values(billAt(route))[0]!);

    startAt('/drafts/B');
    const elsewhere = await run({}, { strict: true });
    expect(codeOf(elsewhere.outcome)).toBe('REPLAY_STALE');
    expect(failureOf(elsewhere.outcome)).toContain('starts on /invoices/A, and the step started on /drafts/B');
    expect(app.charges).toEqual(['/invoices/A']);

    startAt('/invoices/A');
    editReplay(project!, 'route: "/invoices/A"\n', '');
    expect(failureOf((await run({}, { strict: true })).outcome)).toBeUndefined();
    expect(app.charges).toEqual(['/invoices/A', '/invoices/A']);
  });

  it('refuses a screen that already shows the outcome, even one that loads after the page', async () => {
    await record({ [BILL]: payBill });
    app.state.billPaid = true;

    const { outcome } = await run({}, { strict: true });

    expect(failureOf(outcome)).toContain('already on the screen before its first action');
    expect(app.charges).toEqual(['/invoices/A']);
  });

  it('runs a recording edited by hand on a screen that already shows its outcome', async () => {
    await record({ [BILL]: payBill });
    app.state.billPaid = true;
    editReplay(project!, '.tap();', '.click();');

    expect(failureOf((await run({}, { strict: true })).outcome)).toBeUndefined();
    expect(app.charges).toEqual(['/invoices/A', '/invoices/A']);
  });

  it('sends nothing when the engine fails while it looks for the outcome', async () => {
    const taps: string[] = [];
    let broken = false;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap'],
      onLocate: (_call, expression) => {
        if (!broken || !JSON.stringify(expression).includes('status')) return;
        broken = false;
        throw new EngineError('ENGINE_FAILURE', 'the device went away', { retryable: false });
      },
      scene: () => {
        const said: ScriptedNode = { id: 'said', role: 'status', text: 'Unpaid' };
        return [{ id: 'pay', role: 'button', name: 'Pay', on: () => { taps.push('Pay'); said.text = 'Paid'; } }, said];
      },
    });
    const target = { name: 'phone', engine };
    project = createProject(suite(`\n  await app.open();\n  await agent.act('${BILL}');`));
    await record({ [BILL]: payBill }, { target });
    broken = true;

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toContain('the device went away');
    expect(taps).toEqual(['Pay']);
  });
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

  it('records nothing when the checks an executor returns only show that something is gone', async () => {
    const executor: StepExecutor = {
      name: 'own-checks', version: '1',
      runStep: async (context) => {
        const { text } = await context.observe();
        await context.actions.tap({ id: /(\S+) button "Review order"/u.exec(text)?.[1] ?? 'missing' });
        await context.observe();
        return { status: 'passed', summary: 'reviewed', verify: [{ role: 'button', name: 'Review order', check: 'hidden' }] };
      },
    };
    project = createProject(WHOLE_CHECKOUT);

    const { outcome } = await run({}, { executor });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining('a blank screen passes them too') });
  });

  it('records nothing when every check already held before the step acted', async () => {
    project = createProject(REVIEWED);

    const { outcome } = await run({ [PAY]: { turns: [[press('Pay now')]], verify: [{ role: 'heading', name: 'Checkout', check: 'visible' }, { text: 'Card declined', check: 'hidden' }] } });

    expect(failureOf(outcome)).toBeUndefined();
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded', detail: expect.stringContaining('its checks already held before the step acted') });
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
      'fill the password': { turns: [[{ tool: 'type_secret', on: /textbox "Password"/u, input: { name: 'member.password' } }, { tool: 'check', on: /checkbox "I accept the terms"/u }]], verify: [{ role: 'checkbox', name: 'I accept the terms', check: 'checked' }] },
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

  const status = (text: string): ScriptedNode => ({ id: 'said', role: 'status', text, rect: { x: 0, y: 200, width: 100, height: 20 } });
  const payable = (): ScriptedNode[] => {
    const said = status('Unpaid');
    return [button('pay', 'Pay now', () => { said.text = 'Payment received'; }), said];
  };

  it('counts a step of the engine as an action unless it only reads', async () => {
    const said: ScriptedNode = { id: 'said', role: 'status', text: 'Open', rect: { x: 0, y: 60, width: 100, height: 20 } };
    const { engine } = createFakeEngine({
      platform: 'ios',
      scene: () => [button('pay', 'Pay now', () => { said.text = 'Payment received'; }), said],
      extend: () => (_handle, step) => ({
        context: {
          viewport: step({ name: 'context.viewport', reads: true }, async () => 390),
          lock: step({ name: 'context.lock' }, async () => { said.text = 'Locked'; }),
        },
      }),
    });
    const target = { name: 'phone', engine };
    project = createProject(suite(`\n  await app.open();\n  await agent.act('${PAY}');`));
    await record({ [PAY]: payWith('Pay now') }, { target });

    withBody("await context.lock();\nawait expect(screen.getByRole('status')).toHaveText('Locked');");
    expect(failureOf((await run({}, { strict: true, target })).outcome)).toBeUndefined();
    withBody("await context.viewport();\nawait expect(screen.getByRole('status')).toBeVisible();");
    expect(failureOf((await run({}, { strict: true, target })).outcome)).toContain('the recorded code changed nothing');
  });

  it('counts two taps inside waitForScreen as two actions, each with its hooks', async () => {
    const opened: string[] = [];
    const fake = createFakeEngine({
      platform: 'ios',
      screens: {},
      scene: () => {
        const said = status('Closed');
        return [...['Accept', 'Open receipt'].map((name) => button(name.replace(' ', '-'), name, () => {
          opened.push(name);
          said.text = `Pressed ${name}`;
          if (name === 'Open receipt') fake.screens!.add('Receipt');
        })), said];
      },
    });
    const target = { name: 'phone', engine: fake.engine };
    project = createProject(suite(`
  await app.open();
  const heard = [];
  await agent.act('open the receipt', { onBeforeAction: () => { heard.push('before'); }, onAction: ({ summary }) => { heard.push(summary); } });
  expect(heard).toEqual(['Accept', 'Open receipt'].flatMap((name) => ['before', expect.stringContaining(name)]));`));
    await record({ 'open the receipt': { turns: [[press('Accept')], [press('Open receipt')]], verify: says('Pressed Open receipt') } }, { target });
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
    { member: 'switchTab', turns: [[use('switch_tab', { tab: 2 })], [use('switch_tab', { tab: 1 })]], actions: ['switchTab', 'switchTab', 'tap'] },
    { member: 'closeTab', turns: [[use('close_tab', { tab: 2 })]], actions: ['closeTab', 'tap'] },
  ])('reports $member as an action to the hooks and the recording', async ({ turns, actions }) => {
    const fake = createFakeEngine({ platform: 'ios', scene: payable, screens: {} });
    fake.screens!.add('Receipt');
    project = createProject(suite(`
  await app.open();
  const reported = [];
  await agent.act('${PAY}', { onBeforeAction: () => { reported.push('before'); }, onAction: ({ action }) => { reported.push(action); } });
  expect(reported).toEqual(${JSON.stringify(actions.flatMap((action) => ['before', action]))});`));

    await record({ [PAY]: { turns: [...turns, [press('Pay now')]], verify: says('Payment received') } }, { target: { name: 'phone', engine: fake.engine } });

    expect(onlyReplay(project).header['actions']).toBe(actions.length);
  });

  it('sends the agent back to work after a tab it named is not open', async () => {
    const fake = createFakeEngine({ platform: 'ios', scene: payable, screens: {} });
    project = createProject(suite(`\n  await app.open();\n  await agent.act('${PAY}');`));

    await record({ [PAY]: ({ results }) => [[use('switch_tab', { tab: 2 }), use('close_tab', { tab: 1 })], [], [press('Pay now')]][results.length] ?? [conclude('passed', 'paid', says('Payment received'))] }, { target: { name: 'phone', engine: fake.engine } });

    expect(bodyOf()).toBe(`await screen.getByRole('button', 'Pay now').tap();\n${PAID}`);
  });

  it('waits for the tab a press opened before it switches to it', async () => {
    const fake = createFakeEngine({ platform: 'ios', scene: payable, screens: {} });
    fake.screens!.add('Receipt');
    const target = { name: 'phone', engine: fake.engine };
    project = createProject(suite(`\n  await app.open();\n  await agent.act('${PAY}');`));
    await record({ [PAY]: { turns: [[press('Pay now')], [use('switch_tab', { tab: 2 })], [press('Pay now')]], verify: says('Payment received') } }, { target });
    let looks = 0;
    fake.screens!.relist((open) => ((looks += 1) > 3 ? open : open.slice(0, 1)));

    const { outcome } = await run({}, { target, strict: true });

    expect(failureOf(outcome)).toBeUndefined();
    expect(bodyOf()).toContain('await screen.switchTab(2);');
  });

  it('only looks after a replayed search whose swipe may have gone through', async () => {
    let breaks = false;
    let swipes = 0;
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions: ['tap', 'swipe'],
      scene: () => [status('Contacts'), { ...button('row', 'Contact 11'), appearsAfterSwipes: 1 }],
      perform: () => {
        swipes += 1;
        if (breaks) throw new EngineError('ENGINE_FAILURE', 'the device stopped answering', { retryable: false });
      },
    });
    const target = { name: 'phone', engine };
    project = createProject(suite("\n  await app.open();\n  await agent.act('find contact 11');"));
    await record({ 'find contact 11': { turns: [[use('scroll_to', { text: 'Contact 11' })]], verify: [{ role: 'button', name: 'Contact 11', check: 'visible' }] } }, { target });
    breaks = true;
    swipes = 0;

    const { calls, outcome } = await run({ 'find contact 11': () => [conclude('passed', 'found')] }, { target });

    expect(swipes).toBe(1);
    expect(calls.at(-1)?.tools).not.toContain('tap');
    expect(outcome.exitCode).toBe(1);
    expect(traces.last.state).toMatchObject({ phase: 'failed', effect: 'unknown', fenced: true });
  });

  it.each([
    { when: 'a swipe of scroll_to may have gone through', code: 'ACTION_MAY_HAVE_COMMITTED', actions: ['tap', 'swipe'], text: 'Contact 11', sent: 'swipe' },
    { when: 'a swipe of scroll_to failed in the engine', code: 'ENGINE_FAILURE', actions: ['tap', 'swipe'], text: 'Contact 11', sent: 'swipe' },
    { when: 'a drag into view ran out of time and may have gone through', code: 'ACTION_MAY_HAVE_COMMITTED', actions: ['tap', 'swipe', 'scrollIntoView'], text: 'Contact 1', sent: 'scrollIntoView' },
  ] as const)('skips recording a live step after $when while keeping tools available', async ({ code, actions, text, sent }) => {
    const swipes: string[] = [];
    const { engine } = createFakeEngine({
      platform: 'ios',
      actions,
      scene: () => [{ id: 'list', role: 'list', name: 'Contacts', rect: { x: 0, y: 0, width: 100, height: 100 }, children: [button('row', 'Contact 1')] }],
      perform: (_ref, { kind }) => {
        swipes.push(kind);
        if (swipes.length === 1) {
          throw new EngineError(code, 'the device stopped answering', { retryable: false, cause: new EngineError('OPERATION_TIMEOUT', 'the drags took too long', { retryable: false }) });
        }
      },
    });
    project = createProject(suite("\n  await app.open();\n  await agent.act('find contact 11');"));

    const { calls, outcome } = await run(
      {
        'find contact 11': ({ results }) => {
          if (results.length === 0) return [use('scroll_to', { text })];
          if (results.length === 1) return [press('Contact 1')];
          return [conclude('passed', 'found', [{ role: 'button', name: 'Contact 1', check: 'visible' }])];
        },
      },
      { target: { name: 'phone', engine } },
    );

    expect(swipes[0]).toBe(sent);
    expect(calls.at(-1)?.tools).toContain('tap');
    expect(outcome.exitCode).toBe(0);
    expect(replayFiles(project)).toEqual([]);
    expect(cacheOf(outcome)[0]).toMatchObject({ write: 'not-recorded' });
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
    const { engine } = createFakeEngine({ platform: 'ios', scene: () => {
      const said = status('Nothing pressed');
      return [...['One', 'Two', 'Three'].map((name) => button(name, name, () => {
        pressed.push(name);
        said.text = 'Pressed';
      })), said];
    } });
    project = createProject(suite(`
  await app.open();
  const heard = [];
  await agent.act('press all', {
    onBeforeAction: async () => { heard.push('before'); await screen.getByRole('button', 'One').waitFor(); heard.push('ready'); },
    onAction: async ({ summary }) => { heard.push('after'); await screen.getByRole('button', 'One').waitFor(); heard.push('done'); },
  });
  expect(heard).toEqual(Array(3).fill(['before', 'ready', 'after', 'done']).flat());`));

    const target = { name: 'phone', engine };
    await record({ 'press all': { turns: [[press('One'), press('Two'), press('Three')]], verify: says('Pressed') } }, { target });
    expect(pressed).toEqual(['One', 'Two', 'Three']);
    withBody(`await Promise.all(['One', 'Two', 'Three'].map((name) => screen.getByRole('button', name).tap()));
await expect(screen.getByRole('status')).toHaveText('Pressed');`);

    expect(failureOf((await run({}, { strict: true, target })).outcome)).toBeUndefined();
    expect(pressed.slice(3).toSorted()).toEqual(['One', 'Three', 'Two']);
  });
});
